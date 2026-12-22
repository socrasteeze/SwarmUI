using FreneticUtilities.FreneticExtensions;
using Newtonsoft.Json.Linq;
using System.Globalization;

namespace SwarmUI.WebAPI;

/// <summary>One model eligible for a ListModels page, before sort and the response window.</summary>
public class ModelListCandidate
{
    /// <summary>Full model path.</summary>
    public string Name;

    /// <summary>Display title. Empty when the model has none.</summary>
    public string Title;

    /// <summary>Trigger phrase. Empty when the model has none. Wildcards leave this empty.</summary>
    public string TriggerPhrase;

    /// <summary>Created time. Missing timestamps use zero and rank as oldest.</summary>
    public long TimeCreated;

    /// <summary>Modified time. Missing timestamps use zero and rank as oldest.</summary>
    public long TimeModified;

    /// <summary>Compat class ID of the model's class. Empty when the model has no class, which makes it unclassed for <see cref="ModelListWindow.FilterByCompat"/>.</summary>
    public string CompatClass;

    /// <summary>Model class ID, for example a base-model ID or an ID of the form <c>base/lora</c>. Empty when unknown.</summary>
    public string Architecture;

    /// <summary>Builds the JSON row. Called only for rows that survive the window, so a capped list does not materialize the rest.</summary>
    public Func<JObject> Materialize;
}

/// <summary>The page of models ListModels returns after sort, offset, and cap.</summary>
public class ModelListPage
{
    /// <summary>Rows in this response, in sort order.</summary>
    public List<ModelListCandidate> Rows = new();

    /// <summary>Match count before offset and cap.</summary>
    public int Total;

    /// <summary>Rows in <see cref="Rows"/>.</summary>
    public int Returned;

    /// <summary>True when this response is not the full match set.</summary>
    public bool Truncated;
}

/// <summary>What <see cref="ModelListWindow.FilterByCompat"/> kept and removed.</summary>
public class ModelListCompatResult
{
    /// <summary>Candidates that remain, in their original order.</summary>
    public List<ModelListCandidate> Kept = new();

    /// <summary>How many candidates were removed.</summary>
    public int Hidden;
}

/// <summary>Search, sort, and paging for <see cref="ModelsAPI.ListModels"/>.</summary>
public static class ModelListWindow
{
    /// <summary>Splits a comma-separated compat class list into trimmed, non-empty, distinct IDs in their given order. Null or blank gives an empty list.</summary>
    public static List<string> ParseCompatList(string compat)
    {
        List<string> result = new();
        if (string.IsNullOrWhiteSpace(compat))
        {
            return result;
        }
        foreach (string part in compat.Split(','))
        {
            string id = part.Trim();
            if (id.Length > 0 && !result.Contains(id))
            {
                result.Add(id);
            }
        }
        return result;
    }

    /// <summary>True when the compat filter has anything to do: the subtype is a sub-model type (not Wildcards, not Stable-Diffusion) and at least one compat class is active.</summary>
    public static bool CompatFilterApplies(string subtype, IReadOnlyCollection<string> active)
    {
        return active is not null && active.Count > 0 && subtype != "Wildcards" && subtype != "Stable-Diffusion";
    }

    /// <summary>Whether one classed sub-model can load under any of the active compat classes.
    /// This is the rule the standalone client uses for its LoRA, VAE, and ControlNet pickers.
    /// A model with no compat class, or no active class, always matches. Stable-Diffusion rows always match.
    /// An <paramref name="architecture"/> with no '/' is still a sub-model of <paramref name="subtype"/> and is treated as <c>x/lora</c>, <c>x/vae</c>, or <c>x/controlnet</c>,
    /// because that ID is only a label and treating it as a base model would make every variant of one family compatible with the others.</summary>
    public static bool CompatMatches(string subtype, string architecture, string modelCompat, IEnumerable<string> active)
    {
        if (subtype == "Stable-Diffusion" || string.IsNullOrEmpty(modelCompat) || active is null)
        {
            return true;
        }
        string arch = architecture ?? "";
        if (!arch.Contains('/'))
        {
            arch = subtype == "VAE" ? "x/vae" : (subtype == "ControlNet" ? "x/controlnet" : "x/lora");
        }
        bool anyActive = false;
        foreach (string current in active)
        {
            if (string.IsNullOrEmpty(current))
            {
                continue;
            }
            anyActive = true;
            if (CompatMatchesOne(arch, modelCompat, current))
            {
                return true;
            }
        }
        return !anyActive;
    }

    /// <summary>One active compat class against one model. VAEs of the SD3 family mix, a flux-1 VAE loads under hidream-i1, and a flux-1 LoRA loads under chroma. Anything else needs an exact match.</summary>
    private static bool CompatMatchesOne(string arch, string modelCompat, string current)
    {
        bool isVae = arch.EndsWithFast("/vae");
        if (isVae && modelCompat.StartsWithFast("stable-diffusion-v3") && current.StartsWithFast("stable-diffusion-v3"))
        {
            return true;
        }
        if (isVae && modelCompat.StartsWithFast("flux-1") && current.StartsWithFast("hidream-i1"))
        {
            return true;
        }
        if (arch.EndsWithFast("/lora") && modelCompat.StartsWithFast("flux-1") && current.StartsWithFast("chroma"))
        {
            return true;
        }
        return modelCompat == current;
    }

    /// <summary>The lowercase first path segment of a model name, or empty when the name has no folder.</summary>
    public static string RootFolderOf(string name)
    {
        int slash = name is null ? -1 : name.IndexOf('/');
        return slash <= 0 ? "" : name[..slash].ToLowerFast();
    }

    /// <summary>Records that a classed model lives in the root folder of <paramref name="name"/>. A model with no compat class or no folder adds nothing.
    /// <paramref name="evidence"/> maps a lowercase root folder to the compat classes seen on classed models there.</summary>
    public static void AddFolderEvidence(Dictionary<string, HashSet<string>> evidence, string name, string compatClass)
    {
        string folder = RootFolderOf(name);
        if (folder.Length == 0 || string.IsNullOrEmpty(compatClass))
        {
            return;
        }
        if (!evidence.TryGetValue(folder, out HashSet<string> seen))
        {
            seen = new();
            evidence[folder] = seen;
        }
        seen.Add(compatClass);
    }

    /// <summary>Removes candidates that cannot load under any active compat class.
    /// A classed candidate is judged by <see cref="CompatMatches"/>.
    /// An unclassed candidate falls back to <paramref name="folderEvidence"/>: when its root folder has classed models and none of their classes is active, it is hidden.
    /// Unknown is not incompatible, so an unclassed candidate in a folder with no evidence, or at the top level, is kept.
    /// Does nothing when <see cref="CompatFilterApplies"/> is false. <paramref name="folderEvidence"/> may be null when no candidate is unclassed.</summary>
    public static ModelListCompatResult FilterByCompat(IEnumerable<ModelListCandidate> candidates, IReadOnlyCollection<string> active, string subtype, IReadOnlyDictionary<string, HashSet<string>> folderEvidence)
    {
        ModelListCompatResult result = new();
        bool applies = CompatFilterApplies(subtype, active);
        foreach (ModelListCandidate candidate in candidates)
        {
            bool keep = true;
            if (applies)
            {
                if (!string.IsNullOrEmpty(candidate.CompatClass))
                {
                    keep = CompatMatches(subtype, candidate.Architecture, candidate.CompatClass, active);
                }
                else if (folderEvidence is not null && folderEvidence.TryGetValue(RootFolderOf(candidate.Name), out HashSet<string> observed) && observed.Count > 0)
                {
                    keep = false;
                    foreach (string current in active)
                    {
                        if (observed.Contains(current))
                        {
                            keep = true;
                            break;
                        }
                    }
                }
            }
            if (keep)
            {
                result.Kept.Add(candidate);
            }
            else
            {
                result.Hidden++;
            }
        }
        return result;
    }

    /// <summary>Weight-file extensions removed from a <c>name_title</c> search. Longer suffixes are listed first.</summary>
    static readonly string[] SearchWeightExtensions = [".safetensors", ".engine", ".gguf", ".ckpt", ".pth", ".sft", ".bin", ".pt"];

    /// <summary>Whether <paramref name="relativeName"/> belongs in the file window.
    /// An empty search stays inside <paramref name="depth"/> so browsing does not load the whole tree.
    /// A search does not: the file cap still limits the response, but a nested name is not dropped just because the folder depth is shallow.</summary>
    public static bool InFileWindow(string relativeName, int depth, string search)
    {
        if (string.IsNullOrWhiteSpace(search))
        {
            if (string.IsNullOrEmpty(relativeName))
            {
                return false;
            }
            return relativeName.CountCharacter('/') < depth;
        }
        return true;
    }

    /// <summary>True when every whitespace-separated word of <paramref name="search"/> appears in the searched text.
    /// An empty or whitespace search matches everything. Comparison is case-insensitive and is a contains check, not a word-boundary check.
    /// <paramref name="searchFields"/> empty, null, or anything other than <c>name_title</c> searches the full name, the title, and the trigger phrase.
    /// <c>name_title</c> searches the file name without its folder or weight-file extension, plus the title.
    /// <paramref name="extraText"/> provides additional text for the default search fields, such as wildcard contents.</summary>
    public static bool Matches(string name, string title, string triggerPhrase, string search, string searchFields = null, string extraText = null)
    {
        return MatchesTerms(name, title, triggerPhrase, SearchTerms(search), searchFields, extraText is null ? null : () => extraText);
    }

    /// <summary>Splits and lowercases the query once for the full listing.</summary>
    internal static string[] SearchTerms(string search)
    {
        return (search ?? "").ToLowerInvariant().Split((char[])null, StringSplitOptions.RemoveEmptyEntries);
    }

    /// <summary>Matches a row against previously parsed search terms.</summary>
    internal static bool MatchesTerms(string name, string title, string triggerPhrase, string[] terms, string searchFields, Func<string> loadExtraText)
    {
        if (terms.Length == 0)
        {
            return true;
        }
        bool nameTitle = string.Equals(searchFields, "name_title", StringComparison.OrdinalIgnoreCase);
        string haystack = nameTitle ? $"{SearchFileStem(name)}\n{title}" : $"{name}\n{title}\n{triggerPhrase}";
        haystack = haystack.ToLowerInvariant();
        string extraText = null;
        foreach (string term in terms)
        {
            if (haystack.Contains(term))
            {
                continue;
            }
            if (nameTitle || loadExtraText is null)
            {
                return false;
            }
            extraText ??= (loadExtraText() ?? "").ToLowerInvariant();
            if (!extraText.Contains(term))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>File name with folders and a trailing weight-file extension removed.</summary>
    public static string SearchFileStem(string name)
    {
        if (string.IsNullOrEmpty(name))
        {
            return "";
        }
        string file = name[(Math.Max(name.LastIndexOf('/'), name.LastIndexOf('\\')) + 1)..];
        return StripSearchExtension(file);
    }

    /// <summary>Removes a trailing weight-file extension from a file name or full model path.</summary>
    private static string StripSearchExtension(string file)
    {
        string lower = file.ToLowerFast();
        foreach (string extension in SearchWeightExtensions)
        {
            if (lower.EndsWith(extension) && file.Length > extension.Length)
            {
                return file[..^extension.Length];
            }
        }
        return file;
    }

    /// <summary>Relevance for a matched name. Path and basename exact matches lead, then prefixes, word starts, and other matches.</summary>
    private static int SearchRank(string name, string phrase, string[] terms, bool nameTitle)
    {
        string path = nameTitle ? SearchFileStem(name) : name ?? "";
        path = string.Join(' ', SearchTerms(path));
        string basename = path[(Math.Max(path.LastIndexOf('/'), path.LastIndexOf('\\')) + 1)..];
        if (path == phrase || basename == phrase || StripSearchExtension(path) == phrase || StripSearchExtension(basename) == phrase)
        {
            return 0;
        }
        if (path.StartsWith(phrase, StringComparison.Ordinal) || basename.StartsWith(phrase, StringComparison.Ordinal))
        {
            return 1;
        }
        foreach (string term in terms)
        {
            if (!HasSearchWordStart(path, term))
            {
                return 3;
            }
        }
        return 2;
    }

    /// <summary>Tests for a term at the start of the path or after a character other than a letter, number, or combining mark.</summary>
    private static bool HasSearchWordStart(string path, string term)
    {
        for (int index = path.IndexOf(term, StringComparison.Ordinal); index >= 0; index = path.IndexOf(term, index + 1, StringComparison.Ordinal))
        {
            if (index == 0)
            {
                return true;
            }
            int previous = index - 1;
            if (previous > 0 && char.IsSurrogatePair(path, previous - 1))
            {
                previous--;
            }
            if (CharUnicodeInfo.GetUnicodeCategory(path, previous) > UnicodeCategory.OtherNumber)
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>Sorts <paramref name="matches"/>, skips <paramref name="offset"/>, then keeps at most the effective cap.
    /// A positive <paramref name="limit"/> caps at the smaller of limit and <paramref name="sanityCap"/>.
    /// A limit of 0 uses <paramref name="sanityCap"/> alone. Negative limit and offset are treated as 0.
    /// Name and Title use <see cref="StringComparison.CurrentCulture"/>, matching LINQ OrderBy.
    /// Dates sort newest first. A later reverse flips that whole order.
    /// Equal primary keys break on ordinal Name so paging stays deterministic.
    /// A nonblank <paramref name="rankedSearch"/> ranks matches before the offset and cap and preserves the selected order within a rank.</summary>
    public static ModelListPage Page(List<ModelListCandidate> matches, ModelsAPI.ModelHistorySortMode sortMode, bool sortReverse, int offset, int limit, int sanityCap, string rankedSearch = null, string searchFields = null)
    {
        List<ModelListCandidate> ordered = new(matches);
        ordered.Sort((ModelListCandidate a, ModelListCandidate b) => Compare(a, b, sortMode));
        if (sortReverse)
        {
            ordered.Reverse();
        }
        string[] terms = SearchTerms(rankedSearch);
        if (terms.Length > 0)
        {
            string phrase = string.Join(' ', terms);
            bool nameTitle = string.Equals(searchFields, "name_title", StringComparison.OrdinalIgnoreCase);
            ordered = [.. ordered.OrderBy(model => SearchRank(model.Name, phrase, terms, nameTitle))];
        }
        if (offset < 0)
        {
            offset = 0;
        }
        if (limit < 0)
        {
            limit = 0;
        }
        int ceiling = Math.Max(0, sanityCap);
        int cap = limit > 0 ? Math.Min(limit, ceiling) : ceiling;
        int start = offset > ordered.Count ? ordered.Count : offset;
        int count = Math.Min(cap, ordered.Count - start);
        ModelListPage page = new()
        {
            Total = ordered.Count,
            Returned = count,
            Truncated = ordered.Count != count
        };
        for (int i = 0; i < count; i++)
        {
            page.Rows.Add(ordered[start + i]);
        }
        return page;
    }

    /// <summary>Primary Name and Title use <see cref="StringComparison.CurrentCulture"/>. Dates compare newest first. Ordinal Name is the final tiebreak.</summary>
    public static int Compare(ModelListCandidate a, ModelListCandidate b, ModelsAPI.ModelHistorySortMode sortMode)
    {
        int primary;
        if (sortMode == ModelsAPI.ModelHistorySortMode.Title)
        {
            primary = string.Compare(a.Title ?? "", b.Title ?? "", StringComparison.CurrentCulture);
        }
        else if (sortMode == ModelsAPI.ModelHistorySortMode.DateCreated)
        {
            primary = Math.Max(0, b.TimeCreated).CompareTo(Math.Max(0, a.TimeCreated));
        }
        else if (sortMode == ModelsAPI.ModelHistorySortMode.DateModified)
        {
            primary = Math.Max(0, b.TimeModified).CompareTo(Math.Max(0, a.TimeModified));
        }
        else
        {
            primary = string.Compare(a.Name ?? "", b.Name ?? "", StringComparison.CurrentCulture);
        }
        if (primary != 0)
        {
            return primary;
        }
        return string.CompareOrdinal(a.Name ?? "", b.Name ?? "");
    }
}
