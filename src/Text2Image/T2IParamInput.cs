using FreneticUtilities.FreneticExtensions;
using FreneticUtilities.FreneticToolkit;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Core;
using SwarmUI.Media;
using SwarmUI.Utils;
using System.Text.RegularExpressions;

namespace SwarmUI.Text2Image;

/// <summary>Represents user-input for a Text2Image request.</summary>
public class T2IParamInput
{
    /// <summary>Core section ID numbers.</summary>
    public static int SectionID_BaseOnly = 5, SectionID_Refiner = 1, SectionID_Video = 2, SectionID_VideoSwap = 3, SectionID_PixelDecoder = 4, SectionID_SeedVR = 6;

    /// <summary>Parameter IDs that must be loaded early on, eg extracted from presets in prompts early. Primarily things that affect backend selection.</summary>
    public static readonly string[] ParamsMustLoadEarly = ["model", "images", "internalbackendtype", "exactbackendid"];

    /// <summary>Lock in valid seeds to this input (ie remove '-1' seed values).</summary>
    public void LockSeeds()
    {
        if (!RawOriginalSeed.HasValue)
        {
            RawOriginalSeed = Get(T2IParamTypes.Seed, -1);
        }
        InternalSet.LockSeeds();
        foreach (T2IParamSet sectional in SectionParamOverrides.Values)
        {
            sectional.LockSeeds();
        }
    }

    /// <summary>Advances the active seed for one image in a generation batch.</summary>
    internal void IncrementBatchSeed(int index)
    {
        if (Get(T2IParamTypes.NoSeedIncrement, false))
        {
            return;
        }
        if (TryGet(T2IParamTypes.VariationSeed, out long variationSeed) && Get(T2IParamTypes.VariationSeedStrength) > 0)
        {
            Set(T2IParamTypes.VariationSeed, variationSeed + index);
        }
        else
        {
            Set(T2IParamTypes.Seed, Get(T2IParamTypes.Seed) + index);
        }
    }

    /// <summary>Special handlers for any special logic to apply post-loading a param input.</summary>
    public static List<Action<T2IParamInput>> SpecialParameterHandlers =
    [
        input =>
        {
            foreach (T2IPreset preset in input.PendingPresets)
            {
                preset.ApplyTo(input);
            }
            input.PendingPresets.Clear();
        },
        input =>
        {
            input.LockSeeds();
        },
        input =>
        {
            if (input.TryGet(T2IParamTypes.RawResolution, out string res))
            {
                (string widthText, string heightText) = res.BeforeAndAfter('x');
                int width = int.Parse(widthText.Trim());
                int height = int.Parse(heightText.Trim());
                input.Set(T2IParamTypes.Width, width);
                input.Set(T2IParamTypes.Height, height);
                input.Remove(T2IParamTypes.AltResolutionHeightMult);
            }
        },
        input =>
        {
            if (input.TryGet(T2IParamTypes.Loras, out List<string> loras))
            {
                List<string> weights = input.Get(T2IParamTypes.LoraWeights, []);
                if (weights.Count != loras.Count)
                {
                    Logs.Warning($"Input has {loras.Count} loras, but {weights.Count} weights - the two lists must match to work properly. Applying an automatic fix.");
                    weights = [.. weights.Take(loras.Count)];
                    while (weights.Count < loras.Count)
                    {
                        weights.Add("1");
                    }
                    input.Set(T2IParamTypes.LoraWeights, weights);
                }
                if (input.TryGet(T2IParamTypes.LoraTencWeights, out List<string> tencWeights) && tencWeights.Count != weights.Count)
                {
                    Logs.Warning($"Input has {loras.Count} loras, but {tencWeights.Count} textenc weights - the two lists must match to work properly. Applying an automatic fix.");
                    tencWeights = [.. tencWeights.Take(weights.Count)];
                    while (tencWeights.Count < weights.Count)
                    {
                        tencWeights.Add(weights[tencWeights.Count]);
                    }
                    input.Set(T2IParamTypes.LoraTencWeights, tencWeights);
                }
            }
        },
        input =>
        {
            // Special patch: if model is in a preset in the prompt, we want to apply that as early as possible to ensure the model router knows how to route correctly.
            if (!input.EarlyLoadDone && input.TryGet(T2IParamTypes.Prompt, out string prompt) && prompt.Contains("<preset:"))
            {
                StringConversionHelper.QuickSimpleTagFiller(prompt, "<", ">", tag =>
                {
                    (string prefix, string data) = tag.BeforeAndAfter(':');
                    if (prefix == "preset")
                    {
                        T2IPreset preset = input.SourceSession.User.GetPreset(data);
                        if (preset is null)
                        {
                            Logs.Debug($"(Pre-input-parse) Preset '{data}' does not exist and will be ignored.");
                            return null;
                        }
                        foreach (string pname in ParamsMustLoadEarly)
                        {
                            if (preset.ParamMap.TryGetValue(pname, out string pval))
                            {
                                T2IParamTypes.ApplyParameter(pname, pval, input);
                            }
                        }
                    }
                    return "";
                });
            }
        }
    ];

    /// <summary>Special handlers for any special logic to apply at the end of other processing on param input.</summary>
    public static List<Action<T2IParamInput>> LateSpecialParameterHandlers = [input => input.PreparsePromptLikes()];

    /// <summary>The underlying raw <see cref="T2IParamSet"/> backing the main inputs.</summary>
    public T2IParamSet InternalSet = new();

    [Obsolete("don't access this internal value directly")] // TODO: Remove me
    public Dictionary<string, object> ValuesInput => InternalSet.ValuesInput;

    /// <summary>Extra data to store in metadata.</summary>
    public Dictionary<string, object> ExtraMeta = [];

    /// <summary>Optional transformations applied to the generated output metadata.</summary>
    public List<Action<JObject>> MetadataModifiers = [];

    /// <summary>Indices in the LoRA parameter lists that are dynamically applied by prompt conditioning hooks.</summary>
    public List<int> DynamicLoraIndices = [];

    /// <summary>The submitted LoRA names in loader order. The read-only snapshot is shared by input clones.</summary>
    private IReadOnlyList<string> LoaderLoraSnapshot;

    /// <summary>The loader LoRAs used by the trigger prompt tag.</summary>
    internal IReadOnlyList<string> LoaderLoras => LoaderLoraSnapshot ?? [];

    /// <summary>Records the loader LoRAs once, before presets, grid axes, or prompt tags change the active list.</summary>
    internal void CaptureLoaderLoras()
    {
        LoaderLoraSnapshot ??= InternalSet.GetRaw(T2IParamTypes.Loras.Type) switch
        {
            List<string> names => [.. names],
            string names => [.. T2IParamSet.SplitListValue(names)],
            _ => []
        };
    }

    /// <summary>A set of feature flags required for this input.</summary>
    public HashSet<string> RequiredFlags = [];

    /// <summary>A list of any user requested presets not yet applied.</summary>
    public List<T2IPreset> PendingPresets = [];

    /// <summary>Keep the active LoRA stack when a grid cell applies a preset.</summary>
    internal bool MergePresetLoras;

    /// <summary>History folder name for a preset Output Root, or null when the server output root is used.</summary>
    public string OutputRootFolder;

    /// <summary>Optional action, if present, takes raw backend data, as a pair of data-type and raw binary data.</summary>
    public Action<string, byte[]> ReceiveRawBackendData = null;

    /// <summary>The session this input came from.</summary>
    public Session SourceSession;

    /// <summary>Interrupt token from the session.</summary>
    public CancellationToken InterruptToken;

    /// <summary>List of reasons this input did not match backend requests, if any.</summary>
    public HashSet<string> RefusalReasons = [];

    /// <summary>Exact system time that the request was made at.</summary>
    public DateTimeOffset RequestTime = DateTimeOffset.Now;

    /// <summary>Original seed the input had, before randomization handling.</summary>
    public long? RawOriginalSeed;

    /// <summary>Dense local time with incrementer.</summary>
    public int RequestRefTime;

    /// <summary>If true, special early load has already ran.</summary>
    public bool EarlyLoadDone = false;

    /// <summary>Unique user request ID for this gen request, from <see cref="User.GetNextRequestId"/>. 0 if no session/user available.</summary>
    public long UserRequestId = 0;

    /// <summary>Grid cell and split-run prefix used to distinguish live preview tiles.</summary>
    internal string GridPreviewCellId;

    /// <summary>Ordinal of this generation in its prompt batch, or -1 for unstamped inputs.</summary>
    internal int TagDexBatchIndex = -1;

    /// <summary>Seed shared by every generation in a prompt batch.</summary>
    internal long TagDexBatchSeed;

    /// <summary>TagDex selection occurrences per kind and mode, allocated on first use.</summary>
    internal Dictionary<(TagDexKind Kind, bool Favorites), int> TagDexOccurrences;

    /// <summary>Named character-list snapshot and pools shared by all clones in this request.</summary>
    internal TagDexPromptTags.NamedPicks TagDexNamedView;

    /// <summary>Named-list occurrences local to this image, keyed by immutable list ID.</summary>
    internal Dictionary<string, int> TagDexListOccurrences;

    /// <summary>Wildcard picks on this image, keyed by resolved file name.</summary>
    internal Dictionary<string, int> WildcardOccurrences;

    /// <summary>Gets the explicit wildcard seed or the locked image seed, falling back to a supplied locked seed if needed.</summary>
    internal long GetTagDexBatchSeed(long fallbackSeed = -1)
    {
        long wildcardSeed = InternalSet.Get(T2IParamTypes.WildcardSeed, -1);
        if (wildcardSeed >= 0)
        {
            return wildcardSeed;
        }
        long seed = InternalSet.Get(T2IParamTypes.Seed, -1);
        return seed >= 0 ? seed : fallbackSeed;
    }

    /// <summary>Arbitrary incrementer for sub-minute unique IDs.</summary>
    public static int UIDIncrementer = 0;

    /// <summary>Last minute number that <see cref="UIDIncrementer"/> was reset at.</summary>
    public static int UIDLast = -1;

    /// <summary>Locker for editing <see cref="UIDIncrementer"/>.</summary>
    public static LockObject UIDLock = new();

    /// <summary>Parameter overrides applied onto to specific sections.</summary>
    public Dictionary<int, T2IParamSet> SectionParamOverrides = [];

    /// <summary>Set of parameter IDs that have been queried (used to detect parameter inputs that went unused).</summary>
    public HashSet<string> ParamsQueried = [];

    /// <summary>If true, no parameters are ever "unused". Useful for special meta-handlers, eg Grid Image.</summary>
    public bool NoUnusedParams = false;

    /// <summary>Gets the parameter overrides for a given section. Returns the main <see cref="InternalSet"/> if not in a sub-section currently.</summary>
    /// <param name="section">The section ID.</param>
    public T2IParamSet GetSectionParamOverrides(int section)
    {
        if (section <= 0)
        {
            return InternalSet;
        }
        return SectionParamOverrides.GetOrCreate(section, () => new());
    }

    /// <summary>Construct a new parameter input handler for a session.</summary>
    public T2IParamInput(Session session)
    {
        SourceSession = session;
        UserRequestId = session?.User?.GetNextRequestId() ?? 0;
        InternalSet.SourceSession = session;
        InterruptToken = session is null ? new CancellationTokenSource().Token : session.SessInterrupt.Token;
        ExtraMeta["date"] = $"{RequestTime:yyyy-MM-dd}";
        lock (UIDLock)
        {
            if (RequestTime.Minute != UIDLast || UIDIncrementer > 998)
            {
                UIDIncrementer = 0;
                UIDLast = RequestTime.Minute;
            }
            UIDIncrementer++;
            RequestRefTime = UIDIncrementer;
        }
    }

    /// <summary>Reference sheet of 512x512 aspect ratio approximations for custom Aspect Ratio selection.</summary>
    public static Dictionary<string, (int, int)> ResolutionAspectReferences = new()
    {
        ["1:1"] = (512, 512),
        ["4:3"] = (576, 448),
        ["3:2"] = (608, 416),
        ["8:5"] = (608, 384),
        ["16:9"] = (672, 384),
        ["21:9"] = (768, 320),
        ["3:4"] = (448, 576),
        ["2:3"] = (416, 608),
        ["5:8"] = (384, 608),
        ["9:16"] = (384, 672),
        ["9:21"] = (320, 768)
    };

    /// <summary>Resolution precision currently in use.</summary>
    public int TargetResolutionPrecision = 16;

    /// <summary>Dimensions derived by the grid aspect axis and the pixel area used to fit them.</summary>
    internal (int Width, int Height, int Area) GridAspectSize;

    /// <summary>True when the grid's calculated dimensions have not been replaced by a later value.</summary>
    private bool HasGridAspectSize => GridAspectSize.Area > 0
        && Get(T2IParamTypes.Width, 0) == GridAspectSize.Width && Get(T2IParamTypes.Height, 0) == GridAspectSize.Height;

    /// <summary>True when resolution is available for a prompt-selected named aspect.</summary>
    private bool CanSizePromptAspect => !Contains(T2IParamTypes.RawResolution) && !Contains(T2IParamTypes.AltResolutionHeightMult)
        && (Contains(T2IParamTypes.SideLength) || HasGridAspectSize || (!Contains(T2IParamTypes.Width) && !Contains(T2IParamTypes.Height)));

    /// <summary>Finds a direct random aspect selector that needs separate single-image graphs.</summary>
    internal bool NeedsSeparateAspectImages()
    {
        const string tag = @"<param\[\s*aspect\s*ratio\s*\]:\s*<random(?:\[|:)";
        const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        return CanSizePromptAspect && (Regex.IsMatch(Get(T2IParamTypes.Prompt) ?? "", tag, options)
            || Regex.IsMatch(Get(T2IParamTypes.NegativePrompt) ?? "", tag, options));
    }

    /// <summary>Supplies the scale for a named prompt aspect when the input has no side length.</summary>
    private void ApplyPromptAspectSize()
    {
        if (CanSizePromptAspect && !Contains(T2IParamTypes.SideLength) && ResolutionAspectReferences.ContainsKey(Get(T2IParamTypes.AspectRatio)))
        {
            int side = HasGridAspectSize ? (int)Math.Round(Math.Sqrt(GridAspectSize.Area)) : Get(T2IParamTypes.Model)?.StandardWidth ?? 0;
            Set(T2IParamTypes.SideLength, side > 0 ? side : 512);
        }
    }

    /// <summary>Gets the desired image width.</summary>
    public int GetImageWidth(int def = 512)
    {
        if (TryGet(T2IParamTypes.RawResolution, out string res))
        {
            return int.Parse(res.Before('x'));
        }
        if (TryGet(T2IParamTypes.SideLength, out int sideLen) && TryGet(T2IParamTypes.AspectRatio, out string aspect) && ResolutionAspectReferences.TryGetValue(aspect, out (int, int) resRef))
        {
            // NOTE: This math must match params.js AspectRatio
            return (int)Utilities.RoundToPrecision(resRef.Item1 * (sideLen / 512.0), TargetResolutionPrecision);
        }
        return Get(T2IParamTypes.Width, def);
    }

    /// <summary>Gets the desired image height, automatically using alt-res parameter if needed.</summary>
    public int GetImageHeight(int def = 512)
    {
        if (TryGet(T2IParamTypes.RawResolution, out string res))
        {
            return int.Parse(res.After('x'));
        }
        if (TryGet(T2IParamTypes.AltResolutionHeightMult, out double val) && TryGet(T2IParamTypes.Width, out int width))
        {
            return (int)(val * width);
        }
        if (TryGet(T2IParamTypes.SideLength, out int sideLen) && TryGet(T2IParamTypes.AspectRatio, out string aspect) && ResolutionAspectReferences.TryGetValue(aspect, out (int, int) resRef))
        {
            return (int)Utilities.RoundToPrecision(resRef.Item2 * (sideLen / 512.0), TargetResolutionPrecision);
        }
        return Get(T2IParamTypes.Height, def);
    }

    /// <summary>Returns a perfect duplicate of this parameter input, with new reference addresses.</summary>
    public T2IParamInput Clone()
    {
        T2IParamInput toret = MemberwiseClone() as T2IParamInput;
        toret.InternalSet = InternalSet.Clone();
        toret.ExtraMeta = new Dictionary<string, object>(ExtraMeta);
        toret.DynamicLoraIndices = [.. DynamicLoraIndices];
        toret.RequiredFlags = [.. RequiredFlags];
        toret.PendingPresets = [.. PendingPresets];
        toret.ParamsQueried = [.. ParamsQueried];
        if (TagDexOccurrences is not null)
        {
            toret.TagDexOccurrences = new(TagDexOccurrences);
        }
        if (TagDexListOccurrences is not null)
        {
            toret.TagDexListOccurrences = new(TagDexListOccurrences);
        }
        if (WildcardOccurrences is not null)
        {
            toret.WildcardOccurrences = new(WildcardOccurrences);
        }
        toret.SectionParamOverrides = [];
        foreach ((int key, T2IParamSet val) in SectionParamOverrides)
        {
            toret.SectionParamOverrides[key] = val.Clone();
        }
        return toret;
    }

    public static object SimplifyParamVal(object val)
    {
        if (val is MediaFile file)
        {
            return file.AsDataString();
        }
        else if (val is IEnumerable<MediaFile> mediaList)
        {
            return mediaList.Select(media => media.AsDataString()).JoinString("|");
        }
        else if (val is List<string> strList)
        {
            return strList.JoinString(",");
        }
        else if (val is List<T2IModel> modelList)
        {
            return modelList.Select(m => T2IParamTypes.CleanModelName(m.Name)).JoinString(",");
        }
        else if (val is T2IModel model)
        {
            return T2IParamTypes.CleanModelName(model.Name);
        }
        else if (val is string str)
        {
            return FillEmbedsInString(str, e => $"<embed:{e}>");
        }
        return val;
    }

    /// <summary>Generates a JSON object for this input that can be fed straight back into the Swarm API.</summary>
    public JObject ToJSON()
    {
        JObject result = [];
        foreach ((string key, object val) in InternalSet.ValuesInput)
        {
            result[key] = JToken.FromObject(SimplifyParamVal(val));
        }
        return result;
    }

    public static JToken MetadatableToJTok(object val)
    {
        if (val is MediaFile mf)
        {
            if (!string.IsNullOrEmpty(mf.SourceFilePath))
            {
                return JToken.FromObject(mf.SourceFilePath);
            }
            return null;
        }
        if (val is IEnumerable<MediaFile> mediaFiles)
        {
            List<string> sourceFiles = [.. mediaFiles.Where(file => !string.IsNullOrEmpty(file.SourceFilePath)).Select(file => file.SourceFilePath)];
            return sourceFiles.Count > 0 ? JArray.FromObject(sourceFiles) : null;
        }
        if (val is string str)
        {
            val = FillEmbedsInString(str, e => $"<embed:{e}>");
        }
        if (val is T2IModel model)
        {
            val = T2IParamTypes.CleanModelName(model.Name);
        }
        return JToken.FromObject(val);
    }

    /// <summary>Generates a metadata JSON object for this input's parameters.</summary>
    public JObject GenParameterMetadata()
    {
        JObject output = [];
        foreach ((string key, object origVal) in InternalSet.ValuesInput)
        {
            object val = origVal;
            if (val is null)
            {
                Logs.Warning($"Null parameter {key} in T2I parameters?");
                return null;
            }
            if (T2IParamTypes.TryGetType(key, out T2IParamType type, this))
            {
                if (type.HideFromMetadata)
                {
                    continue;
                }
                if (type.MetadataFormat is not null)
                {
                    val = type.MetadataFormat($"{val}");
                }
            }
            JToken token = MetadatableToJTok(val);
            if (token is not null)
            {
                output[key] = token;
            }
        }
        if (output.TryGetValue("original_prompt", out JToken origPrompt) && output.TryGetValue("prompt", out JToken prompt) && origPrompt == prompt)
        {
            output.Remove("original_prompt");
        }
        if (output.TryGetValue("original_negativeprompt", out JToken origNegPrompt) && output.TryGetValue("negativeprompt", out JToken negPrompt) && origNegPrompt == negPrompt)
        {
            output.Remove("original_negativeprompt");
        }
        return output;
    }

    /// <summary>Builds the basic sui_extra_data object for metadata.</summary>
    public JObject BuildExtraDataJObject()
    {
        JObject extraData = [];
        foreach ((string key, object val) in ExtraMeta)
        {
            JToken token = MetadatableToJTok(val);
            if (token is not null)
            {
                extraData[key] = token;
            }
        }
        return extraData;
    }

    /// <summary>Keys for <see cref="ExtraMeta"/> that identify lists of extra models to track, as a pair of (key, model-sub-type).</summary>
    public static List<(string, string)> ModelListExtraKeys = [("used_embeddings", "Embedding"), ("loras", "LoRA")];

    /// <summary>Generates a metadata JSON object for this input's data.</summary>
    public JObject GenFullMetadataObject()
    {
        JObject paramData = GenParameterMetadata();
        paramData["swarm_version"] = Utilities.Version;
        JObject extraData = BuildExtraDataJObject();
        JArray unused = [];
        foreach (string key in InternalSet.ValuesInput.Keys)
        {
            if (!NoUnusedParams && !ParamsQueried.Contains(key) && (!T2IParamTypes.TryGetType(key, out T2IParamType type, this) || !type.IntentionalUnused))
            {
                unused.Add(key);
                paramData.Remove(key);
            }
        }
        if (unused.Count > 0)
        {
            extraData["unused_parameters"] = unused;
        }
        JObject final = new() { ["sui_image_params"] = paramData };
        if (extraData.Count > 0)
        {
            final["sui_extra_data"] = extraData;
        }
        if (Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash)
        {
            JArray models = [];
            void addModel(T2IModel model, string param)
            {
                if (model is null)
                {
                    Logs.Debug($"Model param '{param}' is null, will not list in sui_models metadata");
                    return;
                }
                models.Add(new JObject()
                {
                    ["name"] = model.Name,
                    ["param"] = param,
                    ["hash"] = model.GetOrGenerateTensorHashSha256()
                });
            }
            void addModelsFor(string key, object val)
            {
                if (val is T2IModel model)
                {
                    addModel(model, key);
                }
                else if (val is List<T2IModel> modelList)
                {
                    foreach (T2IModel m in modelList)
                    {
                        addModel(m, key);
                    }
                }
            }
            foreach ((string key, object val) in InternalSet.ValuesInput)
            {
                addModelsFor(key, val);
            }
            foreach ((string modelListKey, string subType) in ModelListExtraKeys)
            {
                if (ExtraMeta.TryGetValue(modelListKey, out object val) || InternalSet.ValuesInput.TryGetValue(modelListKey, out val))
                {
                    addModelsFor(modelListKey, val);
                    if (val is List<string> strlist)
                    {
                        foreach (string str in strlist)
                        {
                            T2IModel model = Program.T2IModelSets[subType].GetModel(str);
                            addModel(model, modelListKey);
                        }
                    }
                }
            }
            if (models.Count > 0)
            {
                final["sui_models"] = models;
            }
        }
        foreach (Action<JObject> modifier in MetadataModifiers)
        {
            modifier(final);
        }
        return final;
    }

    /// <summary>Generates a metadata JSON object for this input and creates a proper string form of it, fit for inclusion in an image.</summary>
    public string GenRawMetadata()
    {
        return MetadataToString(GenFullMetadataObject());
    }

    /// <summary>Aggressively safe JSON Serializer Settings for metadata encoding.</summary>
    public static JsonSerializerSettings SafeSerializer = new() { Formatting = Formatting.Indented, StringEscapeHandling = StringEscapeHandling.EscapeNonAscii };

    /// <summary>Converts a metadata JSON object to a string.</summary>
    public static string MetadataToString(JObject obj)
    {
        return JsonConvert.SerializeObject(obj, SafeSerializer).Replace("\r\n", "\n");
    }

    /// <summary>A retry or a forwarded request already has resolved prompts, including literal parentheses.</summary>
    internal bool LegacyPromptHandled;

    /// <summary>True when this request converts legacy prompt syntax, including backslash escapes.</summary>
    internal bool UsesLegacyPromptParser => !LegacyPromptHandled && (SourceSession?.User?.Settings?.ParamParsing?.ParseAlternativePromptSyntaxes ?? true)
        && Get(T2IParamTypes.Model)?.ModelClass?.CompatClass?.SupportLegacyPromptParser == true;

    /// <summary>Special utility to process prompt inputs before the request is executed (to parse wildcards, embeddings, etc).</summary>
    public void PreparsePromptLikes()
    {
        string positive = Get(T2IParamTypes.Prompt);
        string negative = Get(T2IParamTypes.NegativePrompt);
        T2IPromptHandling.PromptTagContext posContext = new() { Input = this, Param = T2IParamTypes.Prompt.Type.ID };
        InternalSet.ValuesInput["prompt"] = ProcessPromptLike(T2IParamTypes.Prompt, posContext);
        // An inline preset in the positive prompt can edit the negative prompt before its turn.
        if (negative is not null && negative != Get(T2IParamTypes.NegativePrompt))
        {
            ExtraMeta.TryAdd("original_negativeprompt", negative);
        }
        T2IPromptHandling.PromptTagContext negContext = new() { Input = this, Param = T2IParamTypes.Prompt.Type.ID, Variables = posContext.Variables, Macros = posContext.Macros };
        InternalSet.ValuesInput["negativeprompt"] = ProcessPromptLike(T2IParamTypes.NegativePrompt, negContext);
        if (posContext.SetAspectRatio || negContext.SetAspectRatio)
        {
            ApplyPromptAspectSize();
        }
        dedupeStoredPrompt("prompt", positive);
        dedupeStoredPrompt("negativeprompt", negative);
        LegacyPromptHandled = true;

        void dedupeStoredPrompt(string key, string original)
        {
            string final = DedupePrompt((string)InternalSet.ValuesInput[key]);
            InternalSet.ValuesInput[key] = final;
            if (original is not null && final != original)
            {
                ExtraMeta.TryAdd($"original_{key}", original);
            }
        }
    }

    /// <summary>Removes empty and duplicate comma-separated entries from each expanded prompt section while retaining prompt syntax.</summary>
    public static string DedupePrompt(string prompt)
    {
        if (string.IsNullOrEmpty(prompt) || !prompt.Contains(','))
        {
            return prompt;
        }
        StringBuilder result = null;
        HashSet<string> seen = new(StringComparer.OrdinalIgnoreCase);
        Stack<char> brackets = new();
        int sectionStart = 0, entryStart = 0, tagStart = 0, tagDepth = 0;
        int copyFrom = 0, keptEnd = 0;
        bool skipping = false, protectedEntry = false;

        // Copy unchanged runs verbatim. Only rebuild the separator spanning discarded entries.
        void finishEntry(int end, bool sectionEnd = false)
        {
            if (sectionEnd && entryStart == sectionStart)
            {
                protectedEntry = false;
                return;
            }
            ReadOnlySpan<char> entry = prompt.AsSpan(entryStart, end - entryStart);
            ReadOnlySpan<char> text = entry.Trim();
            bool keep = !text.IsEmpty && (protectedEntry || Regex.IsMatch(text, @"\b(?:BREAK|AND)\b")
                || seen.Add(Regex.Replace(text.ToString(), @"[\s_]+", " ").Trim()));
            protectedEntry = false;
            if (!keep)
            {
                skipping = true;
            }
            if (skipping && (keep || sectionEnd))
            {
                result ??= new(prompt.Length);
                result.Append(prompt, copyFrom, keptEnd - copyFrom);
                copyFrom = keep ? end - entry.TrimStart().Length : end;
                AppendPromptDedupeGap(result, prompt.AsSpan(keptEnd, copyFrom - keptEnd), keptEnd == sectionStart, !keep, copyFrom == prompt.Length);
                skipping = false;
            }
            if (keep)
            {
                keptEnd = entryStart + entry.TrimEnd().Length;
            }
        }
        for (int i = 0; i < prompt.Length; i++)
        {
            char c = prompt[i];
            if (c == '\\' && i + 1 < prompt.Length)
            {
                i++;
                continue;
            }
            if (c == '\0' && prompt.AsSpan(i).StartsWith("\0swarmembed", StringComparison.Ordinal))
            {
                protectedEntry |= tagDepth == 0;
                int embedEnd = prompt.IndexOf("\0end", i + 1, StringComparison.Ordinal);
                i = embedEnd < 0 ? prompt.Length - 1 : embedEnd + "\0end".Length - 1;
                continue;
            }
            if (c == '<')
            {
                if (tagDepth++ == 0)
                {
                    tagStart = i;
                }
                continue;
            }
            if (tagDepth > 0)
            {
                if (c == '>' && --tagDepth == 0)
                {
                    string tag = prompt[tagStart..(i + 1)];
                    if (brackets.Count == 0 && IsPromptSectionTag(tag))
                    {
                        finishEntry(tagStart, true);
                        seen.Clear();
                        sectionStart = entryStart = keptEnd = i + 1;
                    }
                    else
                    {
                        protectedEntry = true;
                    }
                }
                continue;
            }
            if (c is '(' or '[' or '{')
            {
                brackets.Push(c == '(' ? ')' : c == '[' ? ']' : '}');
            }
            else if (brackets.TryPeek(out char close) && c == close)
            {
                brackets.Pop();
            }
            else if ((c == '|' || c == ':') && brackets.Contains(']'))
            {
                protectedEntry = true;
            }
            else if (c == ',' && brackets.Count == 0)
            {
                finishEntry(i);
                entryStart = i + 1;
            }
        }
        protectedEntry |= tagDepth > 0;
        finishEntry(prompt.Length, true);
        return result is null ? prompt : result.Append(prompt, copyFrom, prompt.Length - copyFrom).ToString();
    }

    /// <summary>Recognizes registered prompt section names without matching unrelated tags with the same prefix.</summary>
    private static bool IsPromptSectionTag(string tag)
    {
        string name = PromptRegion.RemoveTagAttachment(tag[..^1].Before(':'), "cid", out _);
        return name == "<videoswap" || PromptRegion.PartPrefixes.Contains(name)
            || (tag.Contains(':') && PromptRegion.PartPrefixes.Contains(name + ":"));
    }

    /// <summary>Joins kept entries while retaining line breaks and the outer whitespace of a section.</summary>
    private static void AppendPromptDedupeGap(StringBuilder result, ReadOnlySpan<char> gap, bool leading, bool trailing, bool atEnd)
    {
        bool separator = !leading && !trailing;
        if (separator)
        {
            result.Append(',');
        }
        bool multiline = false;
        foreach (ValueMatch match in Regex.EnumerateMatches(gap, @"\s+"))
        {
            ReadOnlySpan<char> space = gap.Slice(match.Index, match.Length);
            bool lineBreak = space.ContainsAny('\r', '\n');
            bool sectionSpace = (leading && match.Index == 0) || (trailing && match.Index + match.Length == gap.Length);
            if (lineBreak || (sectionSpace && !atEnd))
            {
                result.Append(space);
            }
            multiline |= lineBreak;
        }
        if (separator && !multiline)
        {
            result.Append(' ');
        }
    }

    /// <summary>Formats embeddings in a prompt string and returns the cleaned string.</summary>
    public static string FillEmbedsInString(string str, Func<string, string> format)
    {
        while (str.Contains("\0swarmembed\\"))
        {
            str = str.Replace("\0swarmembed\\", "\0swarmembed");
        }
        return StringConversionHelper.QuickSimpleTagFiller(str, "\0swarmembed:", "\0end", format, false);
    }

    /// <summary>Format embedding text in prompts.</summary>
    public void ProcessPromptEmbeds(Func<string, string> formatEmbed, Func<string, string> generalPreproc = null)
    {
        void proc(T2IRegisteredParam<string> param)
        {
            string val = Get(param) ?? "";
            val = generalPreproc is null ? val : generalPreproc(val);
            val = FillEmbedsInString(val, formatEmbed);
            InternalSet.ValuesInput[param.Type.ID] = val;
        }
        proc(T2IParamTypes.Prompt);
        proc(T2IParamTypes.NegativePrompt);
    }

    /// <summary>Random instance for <see cref="T2IParamTypes.WildcardSeed"/>.</summary>
    public Random WildcardRandom = null;

    /// <summary>Offset value for Wildcard Seed, to keep it unique.</summary>
    internal const int WCSeedOffset = 17;

    /// <summary>Gets the user's set wildcard seed.</summary>
    public int GetWildcardSeed()
    {
        long rawVal = -1;
        if (TryGet(T2IParamTypes.WildcardSeed, out long wildcardSeed))
        {
            rawVal = wildcardSeed;
        }
        else
        {
            wildcardSeed = Get(T2IParamTypes.Seed) + Get(T2IParamTypes.VariationSeed, 0);
        }
        if (wildcardSeed > int.MaxValue)
        {
            wildcardSeed %= int.MaxValue;
        }
        if (wildcardSeed < 0)
        {
            wildcardSeed = Random.Shared.Next(int.MaxValue);
        }
        if (wildcardSeed != rawVal)
        {
            Set(T2IParamTypes.WildcardSeed, wildcardSeed);
        }
        return (int)wildcardSeed;
    }

    /// <summary>Gets the random instance for <see cref="T2IParamTypes.WildcardSeed"/>, initializing it if needed.</summary>
    public Random GetWildcardRandom()
    {
        if (WildcardRandom is not null)
        {
            return WildcardRandom;
        }
        WildcardRandom = new(GetWildcardSeed() + WCSeedOffset);
        return WildcardRandom;
    }

    /// <summary>Special utility to process prompt inputs before the request is executed (to parse wildcards, embeddings, etc).</summary>
    public string ProcessPromptLike(T2IRegisteredParam<string> param, T2IPromptHandling.PromptTagContext context = null)
    {
        string val = Get(param);
        if (val is null)
        {
            return "";
        }
        string fixedVal = val.Replace('\0', '\a').Replace("\a", "");
        context ??= new() { Input = this, Param = param.Type.ID };
        fixedVal = T2IPromptHandling.ProcessPromptLike(fixedVal, context, true);
        if (fixedVal != val && !ExtraMeta.ContainsKey($"original_{param.Type.ID}"))
        {
            ExtraMeta[$"original_{param.Type.ID}"] = val;
        }
        return fixedVal.Replace("\a", "");
    }

    /// <summary>Returns whether the parameter is present.</summary>
    public bool ContainsRaw(T2IParamType param)
    {
        return InternalSet.ContainsRaw(param);
    }

    /// <summary>Returns whether the parameter is present.</summary>
    public bool Contains<T>(T2IRegisteredParam<T> param, int sectionId = 0, bool includeBase = true)
    {
        if (sectionId > 0 && SectionParamOverrides.TryGetValue(sectionId, out T2IParamSet subSet) && subSet.Contains(param))
        {
            return true;
        }
        if (sectionId != 0 && !includeBase)
        {
            return false;
        }
        return InternalSet.Contains(param);
    }

    /// <summary>Gets the raw value of the parameter, if it is present, or null if not.</summary>
    public object GetRaw(T2IParamType param)
    {
        ParamsQueried.Add(param.ID);
        return InternalSet.GetRaw(param);
    }

    /// <summary>Gets the value of the parameter, if it is present, or default if not.</summary>
    public T Get<T>(T2IRegisteredParam<T> param)
    {
        ParamsQueried.Add(param.Type.ID);
        return InternalSet.Get(param);
    }

    /// <summary>Gets the value of the parameter, if it is present, or default if not.</summary>
    public T? GetNullable<T>(T2IRegisteredParam<T> param, int sectionId = 0, bool includeBase = true) where T : unmanaged
    {
        ParamsQueried.Add(param.Type.ID);
        if (sectionId > 0 && SectionParamOverrides.TryGetValue(sectionId, out T2IParamSet subSet) && subSet.TryGet(param, out T subVal))
        {
            return subVal;
        }
        if (sectionId != 0 && !includeBase)
        {
            return null;
        }
        if (InternalSet.TryGet(param, out T val))
        {
            return val;
        }
        return null;
    }

    /// <summary>Gets the value of the parameter, if it is present, or default if not.</summary>
    public T Get<T>(T2IRegisteredParam<T> param, T defVal, bool autoFixDefault = false, int sectionId = 0, bool includeBase = true)
    {
        ParamsQueried.Add(param.Type.ID);
        if (sectionId > 0 && SectionParamOverrides.TryGetValue(sectionId, out T2IParamSet subSet) && subSet.TryGet(param, out T subVal))
        {
            return subVal;
        }
        if (sectionId != 0 && !includeBase)
        {
            return defVal;
        }
        return InternalSet.Get(param, defVal, autoFixDefault);
    }

    /// <summary>Gets the value of the parameter as a string, if it is present, or null if not.</summary>
    public string GetString<T>(T2IRegisteredParam<T> param)
    {
        ParamsQueried.Add(param.Type.ID);
        return InternalSet.GetString(param);
    }

    /// <summary>Tries to get the value of the parameter. If it is present, returns true and outputs the value. If it is not present, returns false.</summary>
    public bool TryGet<T>(T2IRegisteredParam<T> param, out T val, int sectionId = 0, bool includeBase = true)
    {
        ParamsQueried.Add(param.Type.ID);
        if (sectionId > 0 && SectionParamOverrides.TryGetValue(sectionId, out T2IParamSet subSet) && subSet.TryGet(param, out val))
        {
            return true;
        }
        if (sectionId != 0 && !includeBase)
        {
            val = default;
            return false;
        }
        return InternalSet.TryGet(param, out val);
    }

    /// <summary>Tries to get the value of the parameter. If it is present, returns true and outputs the value. If it is not present, returns false.</summary>
    public bool TryGetRaw(T2IParamType param, out object val)
    {
        ParamsQueried.Add(param.ID);
        return InternalSet.TryGetRaw(param, out val);
    }

    /// <summary>Sets the value of an input parameter to a given plaintext input. Will run the 'Clean' call if needed.</summary>
    public void Set(T2IParamType param, string val, int sectionId = 0)
    {
        GetSectionParamOverrides(sectionId).Set(param, val);
        if (!string.IsNullOrWhiteSpace(param.FeatureFlag))
        {
            RequiredFlags.UnionWith(param.FeatureFlag.SplitFast(','));
        }
    }

    /// <summary>Sets the direct raw value of a given parameter, without processing.</summary>
    public void Set<T>(T2IRegisteredParam<T> param, T val, int sectionId = 0)
    {
        GetSectionParamOverrides(sectionId).Set(param, val);
        if (!string.IsNullOrWhiteSpace(param.Type.FeatureFlag))
        {
            RequiredFlags.UnionWith(param.Type.FeatureFlag.SplitFast(','));
        }
    }

    /// <summary>Removes a param.</summary>
    public void Remove<T>(T2IRegisteredParam<T> param, int sectionId = 0)
    {
        GetSectionParamOverrides(sectionId).Remove(param);
    }

    /// <summary>Removes a param.</summary>
    public void Remove(T2IParamType param, int sectionId = 0)
    {
        GetSectionParamOverrides(sectionId).Remove(param);
    }

    /// <summary>Makes sure the input has valid seed inputs and other special parameter handlers.</summary>
    public void ApplySpecialLogic()
    {
        foreach (Action<T2IParamInput> handler in SpecialParameterHandlers)
        {
            handler(this);
        }
        EarlyLoadDone = true;
    }

    /// <summary>Late special logic handlers.</summary>
    public void ApplyLateSpecialLogic()
    {
        foreach (Action<T2IParamInput> handler in LateSpecialParameterHandlers)
        {
            handler(this);
        }
    }

    /// <summary>Returns a simple text representation of the input data.</summary>
    public override string ToString()
    {
        static string stringifyVal(object obj)
        {
            string val = $"{SimplifyParamVal(obj)}";
            if (val.Length > 256)
            {
                val = val[..256] + "...";
            }
            return val;
        }
        return $"T2IParamInput({string.Join(", ", InternalSet.ValuesInput.Select(x => $"{x.Key}: {stringifyVal(x.Value)}"))})";
    }
}
