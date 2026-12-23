using FreneticUtilities.FreneticExtensions;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Server-side <c>&lt;characters:favorite|random&gt;</c> and <c>&lt;artists:favorite|random&gt;</c> prompt tags.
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

    /// <summary>Matches a parenthesis not already escaped with a backslash.</summary>
    public static readonly Regex UnescapedParen = new(@"(?<!\\)([()])", RegexOptions.Compiled);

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
        return UnescapedParen.Replace(text, @"\$1");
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
        if (kind == TagDexKind.Character)
        {
            string name = EscapeParens(TagDexNames.Humanize(entry.Name));
            return string.IsNullOrWhiteSpace(entry.CoreTags) ? name : $"{name}, {EscapeParens(entry.CoreTags)}";
        }
        return EscapeParens(entry.Trigger);
    }

    /// <summary>Builds the candidate pool. Favorites come from every loaded source of the kind; random uses the
    /// post-count floor. Order is deterministic (source order, then the list's count-descending order).</summary>
    public static List<TagDexEntry> BuildPool(TagDexKind kind, HashSet<string> favorites)
    {
        List<TagDexEntry> pool = [];
        foreach (TagDexSource source in TagDexData.Sources)
        {
            // Custom characters are picked by hand from their card, never at random: they carry no post count and
            // their tag line lives in Trigger, which Format does not use.
            if (source.Kind != kind || source.Format == TagDexFormat.Custom || !TagDexData.IsPresent(source))
            {
                continue;
            }
            TagDexList list = TagDexData.EnsureLoaded(source.ID);
            if (list is null)
            {
                continue;
            }
            if (favorites is not null)
            {
                foreach (string name in TagDexFavorites.ForSource(favorites, source.ID).OrderBy(n => n, StringComparer.Ordinal))
                {
                    if (list.ByName.TryGetValue(name, out int index) && IsEligible(list.Entries[index], kind))
                    {
                        pool.Add(list.Entries[index]);
                    }
                }
                continue;
            }
            foreach (TagDexEntry entry in list.Entries)
            {
                if (entry.Count >= RandomMinCount && IsEligible(entry, kind))
                {
                    pool.Add(entry);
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

    /// <summary>Reconstructs a cycle by position so concurrent images can resolve in any order.</summary>
    internal static int BatchPickIndex(int count, int index, long seed, TagDexKind kind, bool favorites, int occurrence)
    {
        // Two entries can only alternate if the cycle boundary must never repeat.
        int cycle = count <= 2 ? 0 : index / count;
        ulong batch = (ulong)seed ^ ((ulong)kind << 63) ^ (favorites ? 1UL << 62 : 0);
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

    /// <summary>Handles one <c>&lt;characters:...&gt;</c> or <c>&lt;artists:...&gt;</c> tag.</summary>
    public static string Resolve(string data, T2IPromptHandling.PromptTagContext context, TagDexKind kind)
    {
        string tagName = kind == TagDexKind.Character ? "characters" : "artists";
        string mode = context.Parse(data).Trim().ToLowerFast();
        if (mode != "favorite" && mode != "favorites" && mode != "random")
        {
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
        return Format(pick, kind);
    }
}
