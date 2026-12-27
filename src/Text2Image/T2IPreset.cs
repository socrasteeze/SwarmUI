using LiteDB;
using Newtonsoft.Json.Linq;
using SwarmUI.Utils;
using SwarmUI.WebAPI;
using System.IO;

namespace SwarmUI.Text2Image;

/// <summary>User-saved Text2Image preset.</summary>
public class T2IPreset
{
    [BsonId]
    public string ID { get; set; }

    /// <summary>The user who made this.</summary>
    public string Author { get; set; }

    /// <summary>User-written title of the preset.</summary>
    public string Title { get; set; }

    /// <summary>User-written description of the preset.</summary>
    public string Description { get; set; }

    /// <summary>Preview image URL for the preset, as a local path, usually within "Output".</summary>
    public string PreviewImage { get; set; }

    /// <summary>Whether this preset is starred by the user.</summary>
    public bool IsStarred { get; set; }

    /// <summary>Optional full path used as this preset's output root. Blank uses the server output root.</summary>
    public string OutputRoot { get; set; }

    /// <summary>Mapping of parameters to values.</summary>
    public Dictionary<string, string> ParamMap { get; set; } = [];

    /// <summary>Clean data in this preset, such as legacy parameter mappings.</summary>
    public void Clean()
    {
        foreach ((string key, string val) in ParamMap.ToArray())
        {
            if (T2IParamTypes.ParameterRemaps.TryGetValue(key, out string new_key))
            {
                ParamMap.Remove(key);
                if (ParamMap.ContainsKey(new_key))
                {
                    Logs.Warning($"Preset '{ID}' by '{Author}' has both legacy and new keys for '{key} to '{new_key}', skipping remap.");
                    continue;
                }
                else
                {
                    Logs.Verbose($"Remapping preset parameter '{key}' to '{new_key}' for preset '{ID}' created by '{Author}'");
                    ParamMap[new_key] = val;
                }
            }
        }
    }

    /// <summary>Gets networkable data about this preset.</summary>
    public JObject NetData(bool includeImage = false)
    {
        return new JObject()
        {
            ["author"] = Author,
            ["title"] = Title,
            ["description"] = Description,
            ["preview_image"] = PreviewImage.StartsWith("data:") && !includeImage ? $"/ViewSpecial/Preset/{Title}?editid={ModelsAPI.ModelEditID}" : PreviewImage,
            ["is_starred"] = IsStarred,
            ["output_root"] = OutputRoot ?? "",
            ["param_map"] = JObject.FromObject(ParamMap)
        };
    }

    /// <summary>Automatically applies the entire preset over top of a <see cref="T2IParams"/> input.</summary>
    public void ApplyTo(T2IParamInput user_input)
    {
        T2IRegisteredParam<List<string>>[] loraParams = null;
        List<string>[] existing = null;
        if (user_input.MergePresetLoras && ParamMap.Keys.Any(key => T2IParamTypes.CleanTypeName(key) == T2IParamTypes.Loras.Type.ID))
        {
            loraParams = [T2IParamTypes.Loras, T2IParamTypes.LoraWeights, T2IParamTypes.LoraTencWeights, T2IParamTypes.LoraSectionConfinement];
            existing = loraParams.Select(param => user_input.Get(param, null)).ToArray();
            foreach (T2IRegisteredParam<List<string>> param in loraParams)
            {
                user_input.Remove(param);
            }
        }
        foreach ((string key, string val) in ParamMap)
        {
            if (T2IParamTypes.TryGetType(key, out _, user_input))
            {
                T2IParamTypes.ApplyParameter(key, val, user_input);
            }
            else
            {
                Logs.Warning($"Invalid preset parameter: {key}, for preset '{ID}' created by '{Author}'");
            }
        }
        if (existing is not null)
        {
            MergeLoraLists(user_input, loraParams, existing);
        }
    }

    /// <summary>Append validated preset LoRAs and their matching controls. The active stack wins duplicates.</summary>
    static void MergeLoraLists(T2IParamInput input, T2IRegisteredParam<List<string>>[] parameters, List<string>[] existing)
    {
        static string modelKey(string name)
        {
            name = name.Replace('\\', '/');
            string extension = Path.GetExtension(name).ToLowerInvariant();
            return extension.Length > 0 && (T2IModel.NativelySupportedModelExtensions.Contains(extension[1..])
                || T2IModel.LegacyModelExtensions.Contains(extension[1..])) ? name[..^extension.Length] : name;
        }
        List<string>[] incoming = parameters.Select(param => input.Get(param, null)).ToArray();
        List<string> names = existing[0] ?? [];
        HashSet<string> seen = new(names.Select(modelKey), StringComparer.OrdinalIgnoreCase);
        List<int> append = [];
        for (int i = 0; i < (incoming[0]?.Count ?? 0); i++)
        {
            if (seen.Add(modelKey(incoming[0][i])))
            {
                append.Add(i);
            }
        }
        if (names.Count == 0 && append.Count == 0)
        {
            for (int i = 0; i < parameters.Length; i++)
            {
                input.Remove(parameters[i]);
                if (existing[i] is not null)
                {
                    input.Set(parameters[i], existing[i]);
                }
            }
            return;
        }
        static string valueAt(List<string>[] stack, int list, int index)
        {
            List<string> values = stack[list];
            if (values is not null && index < values.Count)
            {
                return values[index];
            }
            return list == 2 ? valueAt(stack, 1, index) : list == 3 ? "0" : "1";
        }
        for (int i = 0; i < parameters.Length; i++)
        {
            int list = i;
            input.Set(parameters[i], [.. Enumerable.Range(0, names.Count).Select(index => valueAt(existing, list, index)),
                .. append.Select(index => valueAt(incoming, list, index))]);
        }
    }
}
