using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Utils;
using SwarmUI.WebAPI;
using System.IO;
using System.Security.Cryptography;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Shared edits to Danbooru character tags, applied before indexing the CSV.</summary>
internal class TagDexOverrides
{
    /// <summary>The only dataset these rules apply to.</summary>
    public const string SourceId = "danbooru_character";

    /// <summary>Shared rules file, independent of the downloadable CSV.</summary>
    public static string StorePath => Path.Combine(TagDexData.FolderPath, "character_overrides.json");

    /// <summary>Detect manual creation, edits and deletion on the next source status check.</summary>
    public static long ModifiedUtc => File.Exists(StorePath) ? File.GetLastWriteTimeUtc(StorePath).Ticks : 0;

    /// <summary>Serialize editor reads and read-modify-write operations through reload.</summary>
    public static readonly object StoreLock = new();

    /// <summary>Keep the original object so editing one slug preserves other rules.</summary>
    public JObject Root;

    /// <summary>Case-insensitive substring filters.</summary>
    public string[] Blocklist;

    /// <summary>Whether to resolve conflicting sizes for each feature.</summary>
    public bool KeepSmallest;

    /// <summary>Read a string array, rejecting malformed rules before any write.</summary>
    public static string[] Tags(JToken token)
    {
        if (token is null)
        {
            return [];
        }
        if (token is not JArray array || array.Any(t => t.Type != JTokenType.String))
        {
            throw new InvalidDataException();
        }
        return [.. array.Select(t => t.ToString().Trim()).Where(t => t.Length > 0)];
    }

    /// <summary>Split a CSV cell or pasted lines from the editor.</summary>
    public static string[] Split(string tags)
    {
        return (tags ?? "").Split([',', '\r', '\n'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
    }

    /// <summary>Read the shared rules. Only an absent file permits seeding defaults on save.</summary>
    public static TagDexOverrides Read(TagDexList list = null)
    {
        string text;
        try
        {
            text = File.ReadAllText(StorePath);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        using JsonTextReader reader = new(new StringReader(text)) { DateParseHandling = DateParseHandling.None };
        JObject root = JObject.Load(reader, new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
        if (reader.Read() || (root["keep_smallest"] is JToken keep && keep.Type != JTokenType.Boolean)
            || (root["characters"] is not null && root["characters"] is not JObject))
        {
            throw new InvalidDataException();
        }
        root["characters"] ??= new JObject();
        foreach (JProperty character in ((JObject)root["characters"]).Properties())
        {
            if (character.Value is not JObject edits)
            {
                throw new InvalidDataException();
            }
            Tags(edits["replace"]);
            Tags(edits["add"]);
            Tags(edits["remove"]);
        }
        TagDexOverrides rules = new()
        {
            Root = root,
            Blocklist = Tags(root["blocklist"]),
            KeepSmallest = (bool?)root["keep_smallest"] ?? false
        };
        if (list is not null)
        {
            list.OverrideVersion = "-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
        }
        return rules;
    }

    /// <summary>Keep the CSV usable even when the shared rules need repair.</summary>
    public static TagDexOverrides Load(TagDexList list)
    {
        try
        {
            list.OverrideModifiedUtc = ModifiedUtc;
            return Read(list);
        }
        catch (Exception)
        {
            Logs.Error("[TagDex] Cannot read character overrides. Using the original CSV tags.");
            return null;
        }
    }

    /// <summary>Resolve the character's tags and retain the source only when the result differs.</summary>
    public string Apply(string name, string source, TagDexList list)
    {
        JToken edits = Root["characters"][name];
        if (edits is null && Blocklist.Length == 0 && !KeepSmallest)
        {
            return source;
        }
        List<string> tags = edits?["replace"] is JToken replacement ? [.. Tags(replacement)] : [.. Split(source)];
        foreach (string tag in Tags(edits?["add"]))
        {
            if (!tags.Contains(tag, StringComparer.OrdinalIgnoreCase))
            {
                tags.Add(tag);
            }
        }
        string[] remove = Tags(edits?["remove"]);
        tags.RemoveAll(tag => remove.Contains(tag, StringComparer.OrdinalIgnoreCase)
            || Blocklist.Any(word => tag.Contains(word, StringComparison.OrdinalIgnoreCase)));
        if (KeepSmallest)
        {
            KeepSmallestSizes(tags);
        }
        string result = string.Join(", ", tags);
        if (result != (source ?? ""))
        {
            list.SourceTags[name] = source;
        }
        return result;
    }

    /// <summary>Keep the first minimum for each feature at its original position.</summary>
    internal static void KeepSmallestSizes(List<string> tags)
    {
        Dictionary<string, (int Rank, int Index)> winners = new(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < tags.Count; i++)
        {
            int space = tags[i].IndexOf(' ');
            if (space < 1)
            {
                continue;
            }
            int rank = tags[i][..space].ToLowerInvariant() switch
            {
                "flat" or "tiny" => 0,
                "small" => 1,
                "medium" => 2,
                "large" => 3,
                "huge" => 4,
                "gigantic" => 5,
                _ => -1
            };
            if (rank < 0)
            {
                continue;
            }
            string feature = tags[i][(space + 1)..].Trim();
            if (feature.Equals("chest", StringComparison.OrdinalIgnoreCase))
            {
                feature = "breasts";
            }
            if (winners.TryGetValue(feature, out (int Rank, int Index) previous))
            {
                if (previous.Rank <= rank)
                {
                    tags[i] = null;
                    continue;
                }
                tags[previous.Index] = null;
            }
            winners[feature] = (rank, i);
        }
        tags.RemoveAll(tag => tag is null);
    }
}

public partial class TagDexExtension
{
    /// <summary>Read one character's source, effective tags and editable rules.</summary>
    [API.APIDescription("Reads the shared tag edits for a Danbooru character.", "\"source_tags\": [], \"effective_tags\": [], \"replace\": null, \"add\": [], \"remove\": []")]
    public async Task<JObject> TagDexGetTagOverride(
        [API.APIParameter("Exact Danbooru character slug.")] string name)
    {
        lock (TagDexOverrides.StoreLock)
        {
            TagDexList list = TagDexData.EnsureLoaded(TagDexOverrides.SourceId);
            if (string.IsNullOrWhiteSpace(name) || list is null || !list.ByName.TryGetValue(name, out int index))
            {
                return new JObject() { ["error"] = "Unknown Danbooru character." };
            }
            try
            {
                JToken edits = TagDexOverrides.Read()?.Root["characters"][name];
                string effective = list.Entries[index].CoreTags;
                return new JObject()
                {
                    ["source_tags"] = new JArray(TagDexOverrides.Split(list.SourceTags.GetValueOrDefault(name, effective))),
                    ["effective_tags"] = new JArray(TagDexOverrides.Split(effective)),
                    ["replace"] = edits?["replace"],
                    ["add"] = edits?["add"] ?? new JArray(),
                    ["remove"] = edits?["remove"] ?? new JArray()
                };
            }
            catch (Exception)
            {
                return new JObject() { ["error"] = "Cannot read character overrides. Check the file and its JSON format." };
            }
        }
    }

    /// <summary>Save or reset one character, then refresh its searchable tags.</summary>
    [API.APIDescription("Updates shared Danbooru character tags and reloads the dataset.", "\"success\": true")]
    public async Task<JObject> TagDexSetTagOverride(
        [API.APIParameter("Exact Danbooru character slug.")] string name,
        [API.APIParameter("Delete only this character's edits and ignore the tag fields.")] bool reset = false,
        [API.APIParameter("Replace the CSV tags, even if the replacement is empty.")] bool useReplace = false,
        [API.APIParameter("Comma-separated replacement tags.")] string replace = "",
        [API.APIParameter("Comma-separated tags to append if absent.")] string add = "",
        [API.APIParameter("Comma-separated tags to remove after additions.")] string remove = "")
    {
        lock (TagDexOverrides.StoreLock)
        {
            TagDexList list = TagDexData.EnsureLoaded(TagDexOverrides.SourceId);
            if (string.IsNullOrWhiteSpace(name) || list is null || !list.ByName.ContainsKey(name))
            {
                return new JObject() { ["error"] = "Unknown Danbooru character." };
            }
            try
            {
                JObject root = TagDexOverrides.Read()?.Root;
                if (reset)
                {
                    if (root?["characters"][name] is null)
                    {
                        return new JObject() { ["success"] = true };
                    }
                    ((JObject)root["characters"]).Remove(name);
                }
                else
                {
                    root ??= new JObject()
                    {
                        ["blocklist"] = new JArray("gun", "guns", "helmet", "helmets", "weapon", "weapons", "headwear"),
                        ["keep_smallest"] = true,
                        ["characters"] = new JObject()
                    };
                    JObject edits = (JObject)(root["characters"][name] ??= new JObject());
                    edits.Remove("replace");
                    if (useReplace)
                    {
                        edits["replace"] = new JArray(TagDexOverrides.Split(replace));
                    }
                    edits["add"] = new JArray(TagDexOverrides.Split(add));
                    edits["remove"] = new JArray(TagDexOverrides.Split(remove));
                }
                WriteAtomic(TagDexOverrides.StorePath, Encoding.UTF8.GetBytes(root.ToString(Formatting.Indented)));
            }
            catch (Exception)
            {
                return new JObject() { ["error"] = "Cannot save character overrides. Check the file format and write access." };
            }
            if (TagDexData.Reload(TagDexOverrides.SourceId) is null)
            {
                return new JObject() { ["error"] = "Saved edits. Reload the character dataset to apply them." };
            }
            return new JObject() { ["success"] = true };
        }
    }
}
