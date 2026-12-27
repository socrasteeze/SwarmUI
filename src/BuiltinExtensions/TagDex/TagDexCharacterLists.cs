using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Core;
using SwarmUI.Utils;
using System.Buffers;
using System.Collections.Immutable;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Operator-owned character lists, stored independently of TagDex stars.</summary>
internal static class TagDexCharacterLists
{
    /// <summary>The only generic-data item written by named lists.</summary>
    internal const string Item = "character_lists_v1";

    /// <summary>The v1 character source.</summary>
    internal const string Source = "danbooru_character";

    /// <summary>Maximum UTF-8 size of a complete public snapshot.</summary>
    internal const int MaxSnapshotBytes = 4 * 1024 * 1024;

    /// <summary>One immutable list. Member names are exact and sorted ordinally.</summary>
    internal sealed record CharacterList(string Id, string Slug, string Label, ImmutableArray<string> Members);

    /// <summary>A complete v1 view. Lists are sorted by ID.</summary>
    internal sealed record Snapshot(string Revision, ImmutableArray<CharacterList> Lists);

    /// <summary>Without a stored record, a hub owns an empty collection.</summary>
    private static readonly Snapshot Empty = new("0", []);

    /// <summary>Published views are shared across sessions for the same user.</summary>
    private static readonly ConditionalWeakTable<User, Store> Stores = new();

    /// <summary>Prompt-safe ASCII slug after normalization.</summary>
    private static readonly Regex SlugPattern = new(@"\A[a-z][a-z0-9_-]{0,31}\z", RegexOptions.Compiled);

    /// <summary>Serialize changes and publish only after the database accepts them.</summary>
    private sealed class Store
    {
        /// <summary>Current snapshot or null if absent or invalid.</summary>
        internal Snapshot Current;

        /// <summary>Distinguishes an empty initial hub from a failed database read.</summary>
        internal bool Invalid;

        /// <summary>The last spoke pull failed.</summary>
        internal bool Stale;

        /// <summary>Opens the operator's list item once per loaded user.</summary>
        internal Store(User user)
        {
            try
            {
                string saved = user.GetGenericData(TagDexFavorites.DataName, Item);
                if (saved is not null)
                {
                    Current = TryParse(saved);
                    Invalid = Current is null;
                }
            }
            catch (Exception)
            {
                Invalid = true;
                Logs.Warning("[TagDex] Could not read the character-list store.");
            }
        }
    }

    /// <summary>Only the local operator can see named lists.</summary>
    internal static bool IsOperator(Session session) => session?.User?.UserID == SessionHandler.LocalUserID;

    /// <summary>Returns the saved view, or null if the store has never received a valid snapshot.</summary>
    internal static Snapshot Read(User user) => State(user, false).View;

    /// <summary>Reads the hub's authoritative snapshot, including its initial empty list collection.</summary>
    internal static Snapshot ReadHub(User user) => State(user, true).View;

    /// <summary>Reads a consistent pair of snapshot and refresh status.</summary>
    internal static (Snapshot View, bool Stale) State(User user, bool hub)
    {
        if (user is null || user.UserID != SessionHandler.LocalUserID)
        {
            return (null, false);
        }
        Store store = Stores.GetValue(user, static owner => new(owner));
        lock (store)
        {
            return (store.Current ?? (hub && !store.Invalid ? Empty : null), store.Invalid || store.Stale);
        }
    }

    /// <summary>Sets refresh status without modifying a saved list.</summary>
    internal static void SetPullStale(User user, bool stale)
    {
        if (user is null || user.UserID != SessionHandler.LocalUserID)
        {
            return;
        }
        Store store = Stores.GetValue(user, static owner => new(owner));
        lock (store)
        {
            store.Stale = stale;
        }
    }

    /// <summary>Installs a fully validated hub response on the spoke.</summary>
    internal static void Replace(User user, Snapshot view)
    {
        if (!Program.IsSpokeMode || user?.UserID != SessionHandler.LocalUserID)
        {
            return;
        }
        Store store = Stores.GetValue(user, static owner => new(owner));
        lock (store)
        {
            if (store.Current?.Revision != view.Revision)
            {
                Save(user, store, view);
            }
            store.Stale = false;
        }
    }

    /// <summary>Normalizes ASCII whitespace and uppercase without folding lookalike Unicode characters.</summary>
    internal static string NormalizeSlug(string slug)
    {
        string trimmed = slug?.Trim(' ', '\t', '\r', '\n', '\v', '\f');
        return trimmed is not null && trimmed.All(char.IsAscii) ? trimmed.ToLowerInvariant() : null;
    }

    /// <summary>Modes reserved for the original prompt tags.</summary>
    internal static bool IsBuiltIn(string slug) => slug is "favorite" or "favorites" or "random";

    /// <summary>Checks canonical lowercase UUIDv4 including the RFC variant.</summary>
    private static bool ValidId(string id)
    {
        return Guid.TryParseExact(id, "D", out Guid guid) && id == guid.ToString() && id[14] == '4' && id[19] is '8' or '9' or 'a' or 'b';
    }

    /// <summary>Validates a plain label and counts Unicode scalar values.</summary>
    private static bool ValidLabel(string label)
    {
        if (string.IsNullOrEmpty(label) || label.Length > 160 || label != label.Trim())
        {
            return false;
        }
        ReadOnlySpan<char> rest = label.AsSpan();
        int count = 0;
        while (!rest.IsEmpty)
        {
            if (Rune.DecodeFromUtf16(rest, out Rune rune, out int length) != OperationStatus.Done
                || Rune.IsControl(rune) || rune.Value is 0x2028 or 0x2029 || ++count > 80)
            {
                return false;
            }
            rest = rest[length..];
        }
        return true;
    }

    /// <summary>Names are single booru tags. Preserve punctuation and raw identities.</summary>
    private static bool ValidName(string name)
    {
        if (string.IsNullOrEmpty(name))
        {
            return false;
        }
        ReadOnlySpan<char> rest = name.AsSpan();
        while (!rest.IsEmpty)
        {
            if (Rune.DecodeFromUtf16(rest, out Rune rune, out int length) != OperationStatus.Done || Rune.IsWhiteSpace(rune) || Rune.IsControl(rune))
            {
                return false;
            }
            rest = rest[length..];
        }
        return true;
    }

    /// <summary>Serializes the plain v1 snapshot with no browser-only fields.</summary>
    internal static JObject Wire(Snapshot view)
    {
        return new()
        {
            ["schema"] = 1,
            ["complete"] = view is not null,
            ["revision"] = view?.Revision,
            ["lists"] = new JArray(view?.Lists.Select(list => new JObject
            {
                ["id"] = list.Id,
                ["slug"] = list.Slug,
                ["label"] = list.Label,
                ["members"] = new JArray(list.Members)
            }) ?? [])
        };
    }

    /// <summary>Rejects malformed, partial, unsupported or noncanonical public snapshots in their entirety.</summary>
    internal static Snapshot TryParse(string json)
    {
        if (json is null || Encoding.UTF8.GetByteCount(json) > MaxSnapshotBytes)
        {
            return null;
        }
        try
        {
            using JsonDocument document = JsonDocument.Parse(json);
            JsonElement root = document.RootElement;
            if (root.EnumerateObject().Count() != 4 || root.GetProperty("schema").GetInt32() != 1 || !root.GetProperty("complete").GetBoolean())
            {
                return null;
            }
            string revision = root.GetProperty("revision").GetString();
            if (string.IsNullOrWhiteSpace(revision))
            {
                return null;
            }
            ImmutableArray<CharacterList>.Builder lists = ImmutableArray.CreateBuilder<CharacterList>();
            HashSet<string> slugs = new(StringComparer.Ordinal);
            string previousId = null;
            foreach (JsonElement row in root.GetProperty("lists").EnumerateArray())
            {
                string id = row.GetProperty("id").GetString();
                string slug = row.GetProperty("slug").GetString();
                string label = row.GetProperty("label").GetString();
                if (row.EnumerateObject().Count() != 4 || !ValidId(id) || string.CompareOrdinal(previousId, id) >= 0
                    || slug is null || !SlugPattern.IsMatch(slug) || IsBuiltIn(slug) || !slugs.Add(slug) || !ValidLabel(label))
                {
                    return null;
                }
                ImmutableArray<string>.Builder members = ImmutableArray.CreateBuilder<string>();
                string previousName = null;
                foreach (JsonElement member in row.GetProperty("members").EnumerateArray())
                {
                    string name = member.GetString();
                    if (!ValidName(name) || string.CompareOrdinal(previousName, name) >= 0)
                    {
                        return null;
                    }
                    members.Add(name);
                    previousName = name;
                }
                lists.Add(new(id, slug, label, members.ToImmutable()));
                previousId = id;
            }
            return new(revision, lists.ToImmutable());
        }
        catch (Exception ex) when (ex is System.Text.Json.JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            return null;
        }
    }

    /// <summary>Saves only the named item. Callers hold the store lock.</summary>
    private static void Save(User user, Store store, Snapshot view, string json = null)
    {
        if (Program.NoPersist || !user.MayCreateSessions)
        {
            throw new InvalidOperationException("Character-list storage is read-only.");
        }
        user.SaveGenericData(TagDexFavorites.DataName, Item, json ?? Wire(view).ToString(Formatting.None));
        store.Current = view;
        store.Invalid = false;
    }

    /// <summary>An edit is either metadata creation, metadata replacement, or an explicit membership change.</summary>
    internal enum Edit { Create, Update, Member }

    /// <summary>Returns a stable API error without logging data values.</summary>
    internal static JObject Error(string id, string message) => new() { ["error_id"] = id, ["error"] = message, ["quiet"] = true };

    /// <summary>Checks an expected revision and applies a single change within the operator store lock.</summary>
    internal static (Snapshot View, JObject Error) Mutate(Session session, JObject data, Edit edit)
    {
        if (Program.IsSpokeMode || !IsOperator(session) || Program.NoPersist || !session.User.MayCreateSessions)
        {
            return (null, Error("read_only", "Character lists can only be edited by the hub operator."));
        }
        string id = Text(data, "id");
        string revision = Text(data, "revision");
        string slug = NormalizeSlug(Text(data, "slug"));
        string rawLabel = Text(data, "label");
        string label = rawLabel?.Trim();
        string name = Text(data, "name");
        if (!ValidId(id) || string.IsNullOrWhiteSpace(revision) || data.Count != 4 || (edit == Edit.Member
            ? !ValidName(name) || data["present"]?.Type != JTokenType.Boolean
            : slug is null || !SlugPattern.IsMatch(slug) || !ValidLabel(label) || rawLabel.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029')))
        {
            return (null, Error("invalid_list", "Invalid character-list fields."));
        }
        if (edit != Edit.Member && IsBuiltIn(slug))
        {
            return (null, Error("reserved_slug", "That prompt slug is reserved."));
        }
        bool present = edit == Edit.Member && data.Value<bool>("present");
        try
        {
            TagDexList source = present ? TagDexData.EnsureLoaded(Source) : null;
            User user = session.User;
            Store store = Stores.GetValue(user, static owner => new(owner));
            lock (store)
            {
                if (store.Invalid)
                {
                    return (null, Error("offline", "Character-list storage is unavailable."));
                }
                Snapshot current = store.Current ?? Empty;
                if (current.Revision != revision)
                {
                    return (null, Error("stale_revision", "Character lists changed. Load the current lists before retrying."));
                }
                CharacterList list = current.Lists.FirstOrDefault(row => row.Id == id);
                CharacterList changed;
                if (edit == Edit.Create && list is null)
                {
                    changed = new(id, slug, label, []);
                }
                else if (list is null)
                {
                    return (null, Error("unknown_list", "That character list does not exist."));
                }
                else if (edit == Edit.Create)
                {
                    return list.Slug == slug && list.Label == label ? (current, null)
                        : (null, Error("invalid_list", "That list ID already exists."));
                }
                else if (edit == Edit.Update)
                {
                    changed = list with { Slug = slug, Label = label };
                }
                else
                {
                    if (list.Members.Contains(name) == present)
                    {
                        return (current, null);
                    }
                    if (present && source?.ByName.ContainsKey(name) != true)
                    {
                        return (null, Error("invalid_list", "That character is unavailable in the Danbooru character dataset."));
                    }
                    changed = list with { Members = present ? list.Members.Add(name).Sort(StringComparer.Ordinal) : list.Members.Remove(name) };
                }
                if (changed == list)
                {
                    return (current, null);
                }
                if (edit != Edit.Member && current.Lists.Any(row => row.Slug == slug && row.Id != id))
                {
                    return (null, Error("slug_taken", "That prompt slug is already used by a character list."));
                }
                Snapshot next = new(Guid.NewGuid().ToString(), [.. current.Lists.Where(row => row.Id != id).Append(changed).OrderBy(row => row.Id, StringComparer.Ordinal)]);
                string json = Wire(next).ToString(Formatting.None);
                if (Encoding.UTF8.GetByteCount(json) > MaxSnapshotBytes)
                {
                    return (null, Error("invalid_list", "The character-list collection is full."));
                }
                Save(user, store, next, json);
                return (next, null);
            }
        }
        catch (Exception)
        {
            return (null, Error("offline", "Could not save character lists. Load the current lists before retrying."));
        }
    }

    /// <summary>Gets an exact JSON string without the API's usual type coercion.</summary>
    private static string Text(JObject data, string key) => data[key]?.Type == JTokenType.String ? data.Value<string>(key) : null;
}
