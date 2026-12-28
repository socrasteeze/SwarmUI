using FreneticUtilities.FreneticExtensions;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System.Buffers.Binary;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Server-side <c>&lt;characters:favorite|random|list-slug&gt;</c> and <c>&lt;artists:favorite|random&gt;</c> prompt tags.
/// <para>Generation requests shuffle each pool once per cycle. Other callers use the input's wildcard random.
/// <c>favorite</c> draws from the requesting user's TagDex stars and falls back to <c>random</c> when there are none.</para>
/// <para>Character picks are female-only: an entry must carry <c>1girl</c> and must not carry <c>1boy</c>. Entries
/// with no core tags (every e621 character) have no gender information, so they are never picked.</para></summary>
public static class TagDexPromptTags
{
    /// <summary>Minimum booru post count for the <c>random</c> pool. Below this the model has rarely learned the tag.</summary>
    public const int RandomMinCount = 500;

    /// <summary>Artist-dataset meta tags that are not real artists.</summary>
    public static readonly HashSet<string> ExcludedArtists = ["banned_artist"];

    /// <summary>Recognizes complete subject-count tags after normalization.</summary>
    private static readonly Regex CountTag = new(@"\A(?:[1-9][0-9]*\+?(?:girls?|boys?|others?)|multiple (?:girls|boys|others)|solo|solo focus|no humans)\z", RegexOptions.Compiled);

    /// <summary>Recognizes a trailing numeric prompt weight.</summary>
    private static readonly Regex TrailingWeight = new(@":\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)\s*\z", RegexOptions.Compiled);

    /// <summary>Each image has separate positive and negative contexts, shared by nested picks on that side.</summary>
    private static readonly ConditionalWeakTable<T2IPromptHandling.PromptTagContext, PromptCounts> CountsByContext = new();

    /// <summary>Counts already present in this prompt or emitted by an earlier pick.</summary>
    private sealed class PromptCounts
    {
        /// <summary>The parameter being parsed, even if an inline preset later replaces its text.</summary>
        public readonly string Parameter;

        /// <summary>Last prompt scanned for counts.</summary>
        public string LastPrompt;

        /// <summary>Normalized count tags for this parse only.</summary>
        public readonly HashSet<string> Seen = [];

        /// <summary>Both contexts report "prompt". PreparsePromptLikes writes back the positive side first,
        /// so the negative side owns the tag only when it is absent from the positive side.</summary>
        public PromptCounts(T2IPromptHandling.PromptTagContext context)
        {
            Dictionary<string, object> values = context.Input.InternalSet.ValuesInput;
            string tag = $"<{context.RawCurrentTag}>";
            Parameter = values.GetValueOrDefault("prompt") is string positive && positive.Contains(tag) ? "prompt"
                : values.GetValueOrDefault("negativeprompt") is string negative && negative.Contains(tag) ? "negativeprompt" : "prompt";
        }
    }

    /// <summary>Registers both tags with core prompt handling.</summary>
    public static void Register()
    {
        T2IPromptHandling.PromptTagProcessors["characters"] = (data, context) => Resolve(data, context, TagDexKind.Character);
        T2IPromptHandling.PromptTagProcessors["artists"] = (data, context) => Resolve(data, context, TagDexKind.Artist);
        T2IPromptHandling.PromptTagLengthEstimators["characters"] = (data, context) => "";
        T2IPromptHandling.PromptTagLengthEstimators["artists"] = (data, context) => "";
    }

    /// <summary>Escapes bare parentheses so "saber (fate)" is not read as prompt weighting.</summary>
    public static string EscapeParens(string text)
    {
        return LegacyPromptParser.EscapeLiteralParens(text);
    }

    /// <summary>True if an entry may appear in a character pick: tagged 1girl, never 1boy.</summary>
    public static bool IsFemaleOnly(in TagDexEntry entry)
    {
        int girl = 1 << TagDexVocab.BitFor(TagDexVocab.Genders, "1girl");
        int boy = 1 << TagDexVocab.BitFor(TagDexVocab.Genders, "1boy");
        return (entry.Genders & girl) != 0 && (entry.Genders & boy) == 0;
    }

    /// <summary>True if an entry is eligible for its kind, ignoring post count.</summary>
    public static bool IsEligible(in TagDexEntry entry, TagDexKind kind)
    {
        if (kind == TagDexKind.Character)
        {
            return IsFemaleOnly(entry);
        }
        return !ExcludedArtists.Contains(entry.Name);
    }

    /// <summary>The prompt text for one pick. Characters are name plus every core tag; artists are their trigger.</summary>
    public static string Format(in TagDexEntry entry, TagDexKind kind)
    {
        return Format(entry, kind, null);
    }

    /// <summary>Filter before escaping parentheses so weighted counts can be recognized.</summary>
    internal static string Format(in TagDexEntry entry, TagDexKind kind, T2IPromptHandling.PromptTagContext context, char escapeChar = '\\')
    {
        string text = entry.Trigger;
        if (kind == TagDexKind.Character)
        {
            string name = TagDexNames.Humanize(entry.Name);
            text = string.IsNullOrWhiteSpace(entry.CoreTags) ? name : $"{name}, {entry.CoreTags}";
        }
        return LegacyPromptParser.EscapeLiteralParens(context is null ? text : FilterPick(text, context), escapeChar);
    }

    /// <summary>Returns the comparison key for a complete subject-count tag, or null for other text.</summary>
    private static string CountKey(string part)
    {
        ReadOnlySpan<char> key = Regex.Replace(part.ToLowerFast().Replace('_', ' '), @"\s+", " ").AsSpan().Trim();
        while (key.Length >= 2)
        {
            if ((key[0] == '(' && key[^1] == ')') || (key[0] == '[' && key[^1] == ']'))
            {
                key = key[1..^1].Trim();
                continue;
            }
            int colon = key.LastIndexOf(':');
            if (colon < 0 || !TrailingWeight.IsMatch(key[colon..]))
            {
                break;
            }
            key = key[..colon].TrimEnd();
            if (key.IsEmpty || (key[^1] != ')' && key[^1] != ']'))
            {
                break;
            }
        }
        return CountTag.IsMatch(key) ? key.ToString() : null;
    }

    /// <summary>Removes duplicate subject-count tags from a pick while preserving all other parts.</summary>
    internal static string FilterPick(string pick, T2IPromptHandling.PromptTagContext context)
    {
        PromptCounts counts = CountsByContext.GetValue(context, static ctx => new(ctx));
        string prompt = context.Input.InternalSet.ValuesInput.GetValueOrDefault(counts.Parameter) as string ?? "";
        if (counts.LastPrompt != prompt)
        {
            counts.LastPrompt = prompt;
            foreach (string part in prompt.Split(','))
            {
                string key = CountKey(part);
                if (key is not null)
                {
                    counts.Seen.Add(key);
                }
            }
        }
        List<string> remaining = [];
        bool dropped = false;
        foreach (string part in pick.Split(','))
        {
            string key = CountKey(part);
            if (key is not null && !counts.Seen.Add(key))
            {
                dropped = true;
                continue;
            }
            if (!string.IsNullOrWhiteSpace(part))
            {
                remaining.Add(part.Trim());
            }
        }
        return dropped ? string.Join(", ", remaining) : pick;
    }

    /// <summary>Builds the candidate pool. Favorites come from every loaded source of the kind; random uses the
    /// post-count floor. Order is deterministic (source order, then the list's count-descending order).</summary>
    public static List<TagDexEntry> BuildPool(TagDexKind kind, HashSet<string> favorites, string sourceId = null)
    {
        List<TagDexEntry> pool = [];
        foreach (TagDexSource source in TagDexData.Sources)
        {
            // Custom characters are picked by hand from their card, never at random: they carry no post count and
            // their tag line lives in Trigger, which Format does not use.
            if (source.Kind != kind || source.Format == TagDexFormat.Custom || (sourceId is not null && source.ID != sourceId) || !TagDexData.IsPresent(source))
            {
                continue;
            }
            TagDexList list = TagDexData.EnsureLoaded(source.ID);
            if (list is null)
            {
                continue;
            }
            TagDexOutput output = list.Output;
            if (favorites is not null)
            {
                foreach (string name in TagDexFavorites.ForSource(favorites, source.ID).OrderBy(n => n, StringComparer.Ordinal))
                {
                    if (list.ByName.TryGetValue(name, out int index) && IsEligible(list.Entries[index], kind))
                    {
                        pool.Add(output[index]);
                    }
                }
                continue;
            }
            for (int i = 0; i < list.Entries.Length; i++)
            {
                ref TagDexEntry entry = ref list.Entries[i];
                if (entry.Count >= RandomMinCount && IsEligible(entry, kind))
                {
                    pool.Add(output[i]);
                }
            }
        }
        return pool;
    }

    /// <summary>Draws a bounded index with SplitMix64, independent of the runtime's Random implementation.</summary>
    private static int Draw(ref ulong state, int count)
    {
        unchecked
        {
            state += 0x9E3779B97F4A7C15UL;
            ulong value = state;
            value = (value ^ (value >> 30)) * 0xBF58476D1CE4E5B9UL;
            value = (value ^ (value >> 27)) * 0x94D049BB133111EBUL;
            return (int)((value ^ (value >> 31)) % (ulong)count);
        }
    }

    /// <summary>Separates TagDex pools by kind and favorite mode.</summary>
    internal static int BatchPickIndex(int count, int index, long seed, TagDexKind kind, bool favorites, int occurrence)
    {
        return BatchPickIndex(count, index, seed ^ ((long)kind << 63) ^ (favorites ? 1L << 62 : 0), occurrence);
    }

    /// <summary>Reconstructs a cycle by position so concurrent images can resolve in any order.</summary>
    internal static int BatchPickIndex(int count, int index, long seed, int occurrence)
    {
        // Two entries can only alternate if the cycle boundary must never repeat.
        int cycle = count <= 2 ? 0 : index / count;
        ulong batch = (ulong)seed;
        ulong state = batch ^ ((ulong)cycle << 31);
        int[] order = Enumerable.Range(0, count).ToArray();
        for (int i = count - 1; i > 0; i--)
        {
            int j = Draw(ref state, i + 1);
            (order[i], order[j]) = (order[j], order[i]);
        }
        if (cycle > 0)
        {
            // The first Fisher-Yates draw fixes the last entry. Swapping the first two never changes it.
            ulong previous = batch ^ ((ulong)(cycle - 1) << 31);
            if (order[0] == Draw(ref previous, count))
            {
                (order[0], order[1]) = (order[1], order[0]);
            }
        }
        // Rotate entry numbers, not image positions. Each occurrence preserves the permutation and its seams.
        return (order[index % count] + occurrence) % count;
    }

    /// <summary>Shares occurrence counts across prompt contexts on the same image, including nested tags.</summary>
    internal static int PickIndex(T2IParamInput input, int count, TagDexKind kind, bool favorites)
    {
        // Keep the original draw so later wildcards see the same random stream and seed metadata.
        int randomIndex = input.GetWildcardRandom().Next(count);
        if (input.TagDexBatchIndex < 0)
        {
            return randomIndex;
        }
        input.TagDexOccurrences ??= [];
        int occurrence = input.TagDexOccurrences.GetValueOrDefault((kind, favorites));
        input.TagDexOccurrences[(kind, favorites)] = occurrence + 1;
        return BatchPickIndex(count, input.TagDexBatchIndex, input.TagDexBatchSeed, kind, favorites, occurrence);
    }

    /// <summary>One request's immutable named-list snapshot and lazily built character pools.</summary>
    internal sealed class NamedPicks(TagDexCharacterLists.Snapshot view)
    {
        /// <summary>A request without access to any named lists.</summary>
        private static readonly NamedPicks Empty = new(null);

        /// <summary>Eligible entries and a stable cycle seed salt, keyed by list UUID.</summary>
        private readonly Dictionary<string, (List<TagDexEntry> Entries, long Salt)> Pools = [];

        /// <summary>Pin the operator's view before cloning an input for a batch or grid.</summary>
        internal static NamedPicks Pin(T2IParamInput input)
        {
            if (!TagDexCharacterLists.IsOperator(input.SourceSession) || !input.SourceSession.User.HasPermission(TagDexExtension.PermUseTagDex))
            {
                return Empty;
            }
            TagDexCharacterLists.Snapshot snapshot = TagDexCharacterLists.Read(input.SourceSession.User);
            return snapshot is null || snapshot.Lists.IsEmpty ? Empty : new(snapshot);
        }

        /// <summary>Returns the chosen entry or null for a missing or ineligible list.</summary>
        internal TagDexEntry? Pick(T2IParamInput input, string slug)
        {
            TagDexCharacterLists.CharacterList list = view?.Lists.FirstOrDefault(row => row.Slug == slug);
            if (list is null)
            {
                return null;
            }
            (List<TagDexEntry> entries, long salt) pool;
            lock (Pools)
            {
                if (!Pools.TryGetValue(list.Id, out pool))
                {
                    HashSet<string> keys = list.Members.Select(name => TagDexFavorites.Key(TagDexCharacterLists.Source, name)).ToHashSet(StringComparer.Ordinal);
                    pool = (BuildPool(TagDexKind.Character, keys, TagDexCharacterLists.Source), BinaryPrimitives.ReadInt64BigEndian(SHA256.HashData(Encoding.ASCII.GetBytes(list.Id))));
                    Pools.Add(list.Id, pool);
                }
            }
            if (pool.entries.Count == 0)
            {
                return null;
            }
            int index = input.GetWildcardRandom().Next(pool.entries.Count);
            if (input.TagDexBatchIndex >= 0)
            {
                input.TagDexListOccurrences ??= [];
                int occurrence = input.TagDexListOccurrences.GetValueOrDefault(list.Id);
                input.TagDexListOccurrences[list.Id] = occurrence + 1;
                index = BatchPickIndex(pool.entries.Count, input.TagDexBatchIndex, input.TagDexBatchSeed ^ pool.salt, TagDexKind.Character, true, occurrence);
            }
            return pool.entries[index];
        }
    }

    /// <summary>Handles one <c>&lt;characters:...&gt;</c> or <c>&lt;artists:...&gt;</c> tag.</summary>
    public static string Resolve(string data, T2IPromptHandling.PromptTagContext context, TagDexKind kind)
    {
        string tagName = kind == TagDexKind.Character ? "characters" : "artists";
        string parsed = context.Parse(data);
        string mode = parsed.Trim().ToLowerFast();
        if (!TagDexCharacterLists.IsBuiltIn(mode))
        {
            if (kind == TagDexKind.Character)
            {
                context.Input.TagDexNamedView ??= NamedPicks.Pin(context.Input);
                TagDexEntry? named = context.Input.TagDexNamedView.Pick(context.Input, TagDexCharacterLists.NormalizeSlug(parsed));
                if (named is TagDexEntry entry)
                {
                    return Format(entry, kind, context, T2IPromptHandling.InsertedParenEscape);
                }
                context.TrackWarning("A named character list was unavailable or contained no eligible characters.");
                return "";
            }
            context.TrackWarning($"<{tagName}:{data}> is not valid. Use <{tagName}:favorite> or <{tagName}:random>.");
            return null;
        }
        List<TagDexEntry> pool = [];
        if (mode != "random" && context.Input.SourceSession is not null)
        {
            pool = BuildPool(kind, TagDexFavorites.For(context.Input.SourceSession));
        }
        bool favorites = pool.Count > 0;
        if (!favorites)
        {
            pool = BuildPool(kind, null);
        }
        if (pool.Count == 0)
        {
            context.TrackWarning($"<{tagName}:{mode}> found nothing to pick from. Download a TagDex {tagName[..^1]} dataset first.");
            return "";
        }
        TagDexEntry pick = pool[PickIndex(context.Input, pool.Count, kind, favorites)];
        return Format(pick, kind, context, T2IPromptHandling.InsertedParenEscape);
    }
}
