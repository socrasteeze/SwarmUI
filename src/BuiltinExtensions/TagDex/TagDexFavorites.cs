using FreneticUtilities.FreneticExtensions;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Core;
using SwarmUI.Utils;
using SwarmUI.WebAPI;
using System.Text.Json;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Per-user TagDex favorites, stored as canonical <c>source:name</c> keys in one generic-data blob.
/// <para>The booru slug is the identity on both TagDex and AnimaDex. Filenames are deliberately excluded: their
/// sanitization rules are a storage detail and cannot be a stable join key.</para></summary>
public static class TagDexFavorites
{
    /// <summary>Generic-data namespace shared with the TagDex preferences blob.</summary>
    public const string DataName = "tagdex";

    /// <summary>Generic-data item name for the favorites array.</summary>
    public const string StoreName = "favorites";

    /// <summary>Generic-data item name for explicitly removed favorites.</summary>
    internal const string RemovalsStoreName = "favorite_removals";

    /// <summary>Invalidates the read-time character strip after favorite changes.</summary>
    internal static int Revision;

    /// <summary>Read stored favorites even for users without a live session.</summary>
    internal static HashSet<string> CharacterNames()
    {
        HashSet<string> names = new(StringComparer.Ordinal);
        SessionHandler sessions = Program.Sessions;
        if (sessions?.GenericData is null)
        {
            return names;
        }
        string suffix = $"///${DataName}///{StoreName}";
        lock (sessions.DBLock)
        {
            foreach (SessionHandler.GenericDataStore row in sessions.GenericData.Find(item => item.ID.EndsWith(suffix)))
            {
                try
                {
                    names.UnionWith(ForSource(Parse(row.Data), TagDexOverrides.SourceId));
                }
                catch (JsonException)
                {
                    Logs.Warning("[TagDex] Ignoring a malformed favorites list.");
                }
            }
        }
        return names;
    }

    /// <summary>Builds the canonical stored key for one entry.</summary>
    public static string Key(string source, string name)
    {
        return $"{source}:{name}";
    }

    /// <summary>Loads a user's favorites. Missing or malformed data is treated as an empty set.</summary>
    public static HashSet<string> For(Session session)
    {
        try
        {
            return Read(session.User);
        }
        catch (JsonException)
        {
            return [];
        }
        catch (Exception ex)
        {
            Logs.Error($"[TagDex] Could not read favorites for display ({ex.GetType().Name}).");
            return [];
        }
    }

    /// <summary>Reads stored favorites without hiding read or format errors from sync callers.</summary>
    internal static HashSet<string> Read(User user) => Read(user, StoreName);

    /// <summary>Reads both stored sets before any favorite mutation.</summary>
    internal static (HashSet<string> Favorites, HashSet<string> Removals) ReadForWrite(User user)
    {
        return (Read(user), Read(user, RemovalsStoreName));
    }

    /// <summary>Reports a malformed stored item without logging its contents.</summary>
    private static HashSet<string> Read(User user, string item)
    {
        string raw = user.GetGenericData(DataName, item);
        try
        {
            return Parse(raw);
        }
        catch (JsonException ex)
        {
            string error = $"Stored TagDex {item} is malformed. Favorites cannot be updated.";
            Logs.Error($"[TagDex] {error}");
            throw new JsonException(error, ex);
        }
    }

    /// <summary>Decode one user's stored keys.</summary>
    private static HashSet<string> Parse(string raw)
    {
        if (raw is null)
        {
            return new(StringComparer.Ordinal);
        }
        using JsonDocument data = JsonDocument.Parse(raw);
        HashSet<string> keys = ParseNames(data.RootElement);
        foreach (string key in keys)
        {
            int separator = key.IndexOf(':');
            if (separator <= 0 || separator == key.Length - 1)
            {
                throw new JsonException("Expected a source:name favorite key.");
            }
        }
        return keys;
    }

    /// <summary>Parses a favorites array without coercing invalid elements into names.</summary>
    internal static HashSet<string> ParseNames(JsonElement array)
    {
        if (array.ValueKind != JsonValueKind.Array)
        {
            throw new JsonException("Expected a favorites array.");
        }
        string[] names = array.Deserialize<string[]>();
        if (names.Any(string.IsNullOrWhiteSpace))
        {
            throw new JsonException("Expected nonempty favorite names.");
        }
        return names.ToHashSet(StringComparer.Ordinal);
    }

    /// <summary>Returns the favorited entry names belonging to one source.</summary>
    public static HashSet<string> ForSource(HashSet<string> favorites, string source)
    {
        HashSet<string> names = new(StringComparer.Ordinal);
        string prefix = $"{source}:";
        foreach (string key in favorites)
        {
            if (key.StartsWithFast(prefix) && key.Length > prefix.Length)
            {
                names.Add(key[prefix.Length..]);
            }
        }
        return names;
    }

    /// <summary>Saves a user's complete favorites set in deterministic order.</summary>
    public static void Save(Session session, HashSet<string> favorites)
    {
        Save(session.User, favorites);
    }

    /// <summary>Saves favorites and invalidates the read-time character strip without any outbound relay.</summary>
    internal static void Save(User user, HashSet<string> favorites)
    {
        user.SaveGenericData(DataName, StoreName, Serialize(favorites));
        Interlocked.Increment(ref Revision);
    }

    /// <summary>Serializes keys in deterministic order.</summary>
    private static string Serialize(HashSet<string> keys)
    {
        return new JArray(keys.OrderBy(key => key, StringComparer.Ordinal)).ToString(Newtonsoft.Json.Formatting.None);
    }

    /// <summary>Returns whether one canonical entry is favorited in a preloaded set.</summary>
    public static bool IsFavorite(HashSet<string> favorites, string source, string name)
    {
        return favorites.Contains(Key(source, name));
    }

    /// <summary>Atomically toggles one favorite for a user and returns the new state.</summary>
    public static bool Toggle(Session session, string source, string name)
    {
        return Change(session.User, Key(source, name), null).Favorited;
    }

    /// <summary>Atomically sets one favorite to a desired state. Returns whether stored state changed.</summary>
    public static bool Set(Session session, string source, string name, bool favorited)
    {
        return Change(session.User, Key(source, name), favorited).Changed;
    }

    /// <summary>Applies the desired state, or toggles when no state is supplied.</summary>
    private static (bool Favorited, bool Changed) Change(User user, string key, bool? desired)
    {
        lock (user)
        {
            (HashSet<string> favorites, HashSet<string> removals) = ReadForWrite(user);
            bool favorited = desired ?? !favorites.Contains(key);
            bool changed = favorited ? favorites.Add(key) : favorites.Remove(key);
            bool removalChanged = favorited ? removals.Remove(key) : removals.Add(key);
            if (changed || removalChanged)
            {
                SaveChange(user, favorites, removals);
            }
            return (favorited, changed);
        }
    }

    /// <summary>Persists favorites and tombstones in one LiteDB bulk write.</summary>
    private static void SaveChange(User user, HashSet<string> favorites, HashSet<string> removals)
    {
        SessionHandler sessions = user.SessionHandlerSource;
        lock (sessions.DBLock)
        {
            if (Program.NoPersist || !user.MayCreateSessions)
            {
                return;
            }
            string prefix = $"{user.UserID}///${DataName}///";
            sessions.GenericData.Upsert(new SessionHandler.GenericDataStore[]
            {
                new() { ID = prefix + StoreName, Data = Serialize(favorites) },
                new() { ID = prefix + RemovalsStoreName, Data = Serialize(removals) }
            });
            Interlocked.Increment(ref Revision);
        }
    }
}

public partial class TagDexExtension
{
    /// <summary>API route: sets one per-user favorite to an explicit state.</summary>
    [API.APIDescription("Sets one TagDex favorite for the caller and relays the state to AnimaDex by default.", "\"success\": true, \"favorited\": true")]
    public Task<JObject> TagDexSetFavorite(Session session,
        [API.APIParameter("Dataset ID.")] string source,
        [API.APIParameter("Canonical booru entry slug.")] string name,
        [API.APIParameter("True to add the favorite, false to remove it.")] bool favorited,
        [API.APIParameter("Set false for inbound updates to prevent echoing the state to AnimaDex.")] bool syncBack = true)
    {
        return TagDexToggleFavorite(session, source, name, favorited.ToString(), syncBack);
    }

    /// <summary>API route: sets or toggles one per-user favorite and optionally relays the new state to AnimaDex.</summary>
    [API.APIDescription("Sets or toggles one TagDex favorite for the caller and relays the state to AnimaDex by default.", "\"success\": true, \"favorited\": true")]
    public async Task<JObject> TagDexToggleFavorite(Session session,
        [API.APIParameter("Dataset ID.")] string source,
        [API.APIParameter("Canonical booru entry slug.")] string name,
        [API.APIParameter("Desired state for an idempotent relay, or empty to toggle interactively.")] string favorited = "",
        [API.APIParameter("Set false for inbound updates to prevent echoing the state to AnimaDex.")] bool syncBack = true)
    {
        if (Program.IsSpokeMode && TagDexAnimaDex.ModeFor(source) is not null)
        {
            return new JObject() { ["error"] = "Danbooru favorites are managed by the hub in spoke mode." };
        }
        TagDexList list = TagDexData.EnsureLoaded(source);
        name = name?.Trim();
        if (list is null)
        {
            return new JObject() { ["error"] = $"Dataset '{source}' is not downloaded yet." };
        }
        if (string.IsNullOrWhiteSpace(name) || !list.ByName.ContainsKey(name))
        {
            // An inbound relay (syncBack=false) is AnimaDex mirroring a favorite it holds. Its catalogue is the
            // full booru; this dataset is min-count filtered, so entries it has and we do not are routine -
            // costume variants like 'pekomama_(1st_costume)' when we hold only 'pekomama'. The favorite lives on
            // its side regardless. Answering with an 'error' key made the API layer log every one as [Error];
            // a relay that cannot land here is a skip, not a failure. Interactive use keeps the error.
            if (!syncBack)
            {
                Logs.Debug($"[TagDex] Relay skipped: '{name}' is not in dataset '{source}'.");
                return new JObject() { ["success"] = false, ["skipped"] = "unknown_entry", ["name"] = name ?? "", ["dataset"] = source };
            }
            return new JObject() { ["error"] = $"Unknown entry '{name}' in dataset '{source}'." };
        }
        bool finalState;
        try
        {
            if (!string.IsNullOrWhiteSpace(favorited))
            {
                if (!bool.TryParse(favorited, out finalState))
                {
                    return new JObject() { ["error"] = "Favorite state must be true or false." };
                }
                TagDexFavorites.Set(session, source, name, finalState);
            }
            else
            {
                finalState = TagDexFavorites.Toggle(session, source, name);
            }
        }
        catch (JsonException ex)
        {
            return new JObject() { ["error"] = ex.Message };
        }
        if (syncBack)
        {
            TagDexAnimaDex.PushFavoriteAsync(source, name, finalState);
        }
        return new JObject() { ["success"] = true, ["favorited"] = finalState, ["favorites_strip"] = list.FavoritesStrip is not null };
    }

    /// <summary>API route: lists the caller's favorited slugs for one dataset.</summary>
    [API.APIDescription("Lists the caller's TagDex favorites for one dataset.", "\"favorites\": [\"hatsune_miku\"]")]
    public async Task<JObject> TagDexListFavorites(Session session,
        [API.APIParameter("Dataset ID.")] string source)
    {
        if (TagDexData.SourceFor(source) is null)
        {
            return new JObject() { ["error"] = $"Unknown dataset '{source}'." };
        }
        HashSet<string> names = TagDexFavorites.ForSource(TagDexFavorites.For(session), source);
        return new JObject() { ["favorites"] = new JArray(names.OrderBy(name => name, StringComparer.Ordinal)) };
    }

    /// <summary>API route: reconciles the caller's favorites and propagates their stored removals to AnimaDex.</summary>
    [API.APIDescription("Reconciles TagDex and AnimaDex favorites and propagates TagDex removals.", "\"success\": true, \"total\": 42")]
    public async Task<JObject> TagDexReconcileFavorites(Session session,
        [API.APIParameter("Dataset ID. Only danbooru character and artist datasets have AnimaDex counterparts.")] string source)
    {
        return await TagDexAnimaDex.ReconcileFavoritesAsync(session, source);
    }
}
