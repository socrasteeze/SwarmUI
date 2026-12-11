using FreneticUtilities.FreneticExtensions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System.IO;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_PromptEnhanceExtension;

/// <summary>One per-architecture writer profile: the system prompt that shapes the writer LLM's output for a
/// specific image model, plus the display metadata the frontend needs to offer it.</summary>
/// <param name="ID">Short lowercase identifier, matching the profile asset's filename stem (eg <c>anima</c>).</param>
/// <param name="Display">Human-readable name for the dropdown (eg "FLUX.2 klein 4B").</param>
/// <param name="TargetModel">The pack name this profile is written for, as used in <c>output.schema.json</c>
/// (eg "FLUX.2-klein-4B"). Not necessarily identical to <see cref="Display"/>.</param>
/// <param name="Text">The full non-interactive system prompt, verbatim from the profile asset file.</param>
/// <param name="IsEdit">Whether this is an edit profile (rewrites an edit instruction against an existing
/// image, rather than writing a from-scratch scene) - see <see cref="PromptEnhanceProfiles.KnownEditProfileIDs"/>.
/// Enhance Strength's <c>full</c> level is not allowed on an edit profile: it invents a new setting and
/// contradicts the edit, so it is capped down to <c>expand</c> instead (see <c>PromptEnhanceClient.ApplyStrength</c>).</param>
public record class PromptEnhanceProfile(string ID, string Display, string TargetModel, string Text, bool IsEdit = false);

/// <summary>Registry of per-architecture writer profiles, and the selection logic that picks one for a loaded
/// model.
/// <para>The profiles themselves are not this extension's IP - they are authored and graded upstream in the
/// ComfyUI fork's <c>fork_tools/prompt_guides/</c> tree and shipped here as versioned copies. This class only
/// does selection: which profile fits the model that is actually loaded.</para></summary>
public static class PromptEnhanceProfiles
{
    /// <summary>Version string of the shipped profile pack, read verbatim (trimmed) from
    /// <c>Assets/profiles/VERSION</c>. Used in cache keys and provenance so a stale copy of the profiles is
    /// detectable.</summary>
    public static string PackVersion;

    /// <summary>All registered profiles, by <see cref="PromptEnhanceProfile.ID"/>. Public so another extension
    /// can register additional profiles.</summary>
    public static Dictionary<string, PromptEnhanceProfile> Profiles = [];

    /// <summary>Profile IDs known to be edit profiles (rewrite an edit instruction against an existing image,
    /// rather than write a from-scratch scene) - determined here rather than by parsing the <c>.md</c> asset,
    /// since the asset files are not otherwise touched by this feature. <see cref="Register"/> stamps
    /// <see cref="PromptEnhanceProfile.IsEdit"/> true for any profile whose ID appears here, so an external
    /// extension registering its own edit profile can either add its ID to this set before calling
    /// <see cref="Register"/>, or simply construct the <see cref="PromptEnhanceProfile"/> with
    /// <c>IsEdit: true</c> directly - both are equivalent.</summary>
    public static readonly HashSet<string> KnownEditProfileIDs = new(StringComparer.OrdinalIgnoreCase)
    {
        "qwen-image-edit-2511",
        "qwen-image.edit",
        "flux2-klein-9b.edit",
        "qwen-image-2.1.edit",
        "krea-2.reference",
        "ideogram-4.edit"
    };

    /// <summary>Default Ideogram caption style. <c>json</c> or <c>prose</c>. One-line switch for an A/B flip.</summary>
    public const string DefaultCaptionStyle = "json";

    /// <summary>Edit-profile file to use when <see cref="ApplyWriteMode"/> is in edit mode and the base
    /// profile has a dedicated edit asset. The key is the base profile id from <see cref="Resolve"/>.
    /// Krea 2's file is a reference-scene profile because Krea 2 is not a true edit model.</summary>
    public static readonly Dictionary<string, string> EditVariantForBase = new(StringComparer.OrdinalIgnoreCase)
    {
        ["flux2-klein-9b"] = "flux2-klein-9b.edit",
        ["qwen-image"] = "qwen-image.edit",
        ["qwen-image-2.1"] = "qwen-image-2.1.edit",
        ["krea-2"] = "krea-2.reference",
        ["ideogram-4"] = "ideogram-4.edit"
    };

    /// <summary>Appended to a base profile's system text when edit mode is on and no dedicated edit asset
    /// exists. The base profile stays registered unchanged; callers receive a copy.</summary>
    public const string GenericEditAppendix = "\n\n## Edit mode\n\nThe user is editing existing images, not requesting a new scene from scratch. Output only a short imperative edit instruction, with no preamble. State exactly what changes. Explicitly state what stays the same: identity, face, pose, composition, lighting, and style, unless the user asked to change that thing. When reference images are attached, refer to each by its role, for example \"image 1 is the subject, image 2 provides the outfit\". Never invent new content, objects, or details the user did not ask for. Expand and clarify only. Quote any text that must be rendered, exactly. If the request is unclear, keep the original meaning.\n";

    /// <summary>Profile IDs that target a video model and receive a <c>Task:</c> / <c>Duration:</c> header
    /// built from the request video parameters (see <c>PromptEnhanceAPI.EnhancePrompt_Internal</c>). Known video
    /// profiles always use T2I writer mode. Other profiles never receive that header.</summary>
    public static readonly HashSet<string> KnownVideoProfileIDs = new(StringComparer.OrdinalIgnoreCase)
    {
        "minimax-h3"
    };

    /// <summary>Display name for each known profile ID. Filled in alongside <see cref="TargetModels"/> as
    /// profiles are loaded from disk.</summary>
    private static readonly Dictionary<string, string> DisplayNames = new()
    {
        ["anima"] = "Anima",
        ["flux2-klein-4b"] = "FLUX.2 klein 4B",
        ["flux2-klein-9b"] = "FLUX.2 klein 9B",
        ["illustriousxl"] = "IllustriousXL",
        ["krea-2"] = "Krea 2",
        ["minimax-h3"] = "MiniMax H3",
        ["qwen-image"] = "Qwen Image",
        ["qwen-image-2.1"] = "Qwen Image 2.1",
        ["qwen-image-edit-2511"] = "Qwen Image Edit 2511",
        ["flux2-klein-9b.edit"] = "FLUX.2 klein 9B edit",
        ["qwen-image.edit"] = "Qwen Image edit",
        ["qwen-image-2.1.edit"] = "Qwen Image 2.1 edit",
        ["krea-2.reference"] = "Krea 2 reference",
        ["ideogram-4"] = "Ideogram 4.6",
        ["ideogram-4.prose"] = "Ideogram 4.6 prose",
        ["ideogram-4.edit"] = "Ideogram 4.6 edit"
    };

    /// <summary>Pack name each known profile ID targets, as used in <c>output.schema.json</c>.</summary>
    private static readonly Dictionary<string, string> TargetModels = new()
    {
        ["anima"] = "Anima",
        ["flux2-klein-4b"] = "FLUX.2-klein-4B",
        ["flux2-klein-9b"] = "FLUX.2-klein-9B",
        ["illustriousxl"] = "IllustriousXL",
        ["krea-2"] = "Krea-2",
        ["minimax-h3"] = "MiniMax-H3",
        ["qwen-image"] = "Qwen-Image",
        ["qwen-image-2.1"] = "Qwen-Image-2.1",
        ["qwen-image-edit-2511"] = "Qwen-Image-Edit-2511",
        ["flux2-klein-9b.edit"] = "FLUX.2-klein-9B",
        ["qwen-image.edit"] = "Qwen-Image",
        ["qwen-image-2.1.edit"] = "Qwen-Image-2.1",
        ["krea-2.reference"] = "Krea-2",
        ["ideogram-4"] = "Ideogram-4.6",
        ["ideogram-4.prose"] = "Ideogram-4.6",
        ["ideogram-4.edit"] = "Ideogram-4.6"
    };

    /// <summary>Built-in filename-fragment regex fallback, consulted after <see cref="ConfiguredFilenameOverrides"/>
    /// and before any model-class map. Handles model families that a checkpoint's class ID cannot disambiguate
    /// on its own (eg Illustrious/NoobAI checkpoints outside a configured folder, which sort under the shared
    /// <c>stable-diffusion-xl-v1</c> class). Checked against the model's lowercased <see cref="T2IModel.Name"/>.
    /// Anchored on a word-ish boundary (start of string, or a path/word separator) rather than a bare substring
    /// match, so eg "illustrious" does not also match inside an unrelated longer name.</summary>
    private static readonly (string Pattern, string ProfileID)[] FilenameOverrides =
    [
        (@"(^|[\/_ -])(illustrious|noob)", "illustriousxl")
    ];

    /// <summary>User-editable folder/filename override rules, loaded from <see cref="OverridesConfigPath"/> and
    /// consulted before <see cref="FilenameOverrides"/> in <see cref="Resolve"/> - a checkpoint library
    /// organised by folder (eg <c>ill/</c>, <c>anima/</c>) can map an entire folder to a profile without
    /// depending on any filename convention within it. Populated by <see cref="LoadOverrides"/>.</summary>
    private static readonly List<(Regex Pattern, string ProfileID)> ConfiguredFilenameOverrides = [];

    /// <summary>Full path to the user-editable filename/folder override config file.</summary>
    public static string OverridesConfigPath => $"{Program.DataDir}/PromptEnhance/overrides.json";

    /// <summary>Maps a loaded model's <see cref="T2IModelClass.ID"/> directly to a profile, for classes that
    /// unambiguously identify one writer target on their own.</summary>
    private static readonly Dictionary<string, string> ModelClassMap = new()
    {
        ["qwen-image"] = "qwen-image",
        ["qwen-image-2.1"] = "qwen-image-2.1",
        ["qwen-image-edit"] = "qwen-image-edit-2511",
        ["qwen-image-edit-plus"] = "qwen-image-edit-2511",
        ["ideogram-4"] = "ideogram-4"
    };

    /// <summary>Maps a loaded model's <see cref="T2IModelCompatClass.ID"/> to a profile, only for compat
    /// classes that are exactly one architecture wide. Never map <c>qwen-image</c> (spans both edit and non-edit
    /// classes - plain T2I is covered by <see cref="ModelClassMap"/> on the <c>qwen-image</c> class ID, and edit
    /// variants stay on the edit profile) or <c>stable-diffusion-xl-v1</c> (spans IllustriousXL and vanilla SDXL
    /// - the filename override map handles IllustriousXL, and vanilla SDXL has no profile at all). Anima, Krea 2,
    /// MiniMax H3 and Qwen Image 2.1 each have their own distinct compat class (<c>anima</c>, <c>krea-2</c>,
    /// <c>minimax-h3</c>, <c>qwen-image-2.1</c>, see <c>T2IModelClassSorter.cs</c>) and so are mapped here
    /// directly rather than via a filename guess. Anima 2.9B and 3.8B share the Anima writer profile.
    /// The H3 compat class covers both the FL2VA and Ref2VA
    /// checkpoints; the profile itself handles the Ref2VA case.</summary>
    private static readonly Dictionary<string, string> CompatClassMap = new()
    {
        ["flux-2-klein-4b"] = "flux2-klein-4b",
        ["flux-2-klein-9b"] = "flux2-klein-9b",
        ["anima"] = "anima",
        ["anima-2.9b"] = "anima",
        ["anima-3.8b"] = "anima",
        ["krea-2"] = "krea-2",
        ["minimax-h3"] = "minimax-h3",
        ["qwen-image-2.1"] = "qwen-image-2.1",
        ["ideogram-4"] = "ideogram-4"
    };

    /// <summary>Registers a profile. Safe to call from another extension's <c>OnInit</c>. Stamps
    /// <see cref="PromptEnhanceProfile.IsEdit"/> true when <paramref name="profile"/>'s ID is in
    /// <see cref="KnownEditProfileIDs"/>, even if the caller did not already set it.</summary>
    public static void Register(PromptEnhanceProfile profile)
    {
        if (!profile.IsEdit && KnownEditProfileIDs.Contains(profile.ID))
        {
            profile = profile with { IsEdit = true };
        }
        Profiles[profile.ID] = profile;
    }

    /// <summary>Loads every <c>*.system.md</c> file under <c>Assets/profiles</c> (relative to the owning
    /// extension's own folder) and registers it as a profile, then reads <c>Assets/profiles/VERSION</c> into
    /// <see cref="PackVersion"/>. Call once from the extension's <c>OnInit</c>.</summary>
    public static void Init(Extension owner)
    {
        string dir = $"{owner.FilePath}Assets/profiles";
        string versionPath = $"{dir}/VERSION";
        try
        {
            PackVersion = File.ReadAllText(versionPath).Trim();
        }
        catch (Exception ex)
        {
            Logs.Error($"[PromptEnhance] Failed to read profile pack version from '{versionPath}': {ex.ReadableString()}");
            PackVersion = "(unknown)";
        }
        int loaded = 0;
        foreach (string file in Directory.EnumerateFiles(dir, "*.system.md"))
        {
            string fileName = Path.GetFileName(file);
            string id = fileName[..^".system.md".Length];
            try
            {
                string text = File.ReadAllText(file);
                string display = DisplayNames.GetValueOrDefault(id) ?? id;
                string targetModel = TargetModels.GetValueOrDefault(id) ?? id;
                Register(new(id, display, targetModel, text));
                loaded++;
            }
            catch (Exception ex)
            {
                Logs.Error($"[PromptEnhance] Failed to read profile '{file}': {ex.ReadableString()}");
            }
        }
        Logs.Init($"[PromptEnhance] Loaded {loaded} writer profile(s), pack version {PackVersion}");
        LoadOverrides();
    }

    /// <summary>Loads <see cref="ConfiguredFilenameOverrides"/> from <see cref="OverridesConfigPath"/>, writing
    /// a default config file (the shipped folder-based Illustrious/Anima mapping) on first run. Never throws:
    /// a missing or malformed file leaves the list empty, and a single malformed regex pattern within an
    /// otherwise-valid file is logged and skipped rather than discarding every other entry. Public (like
    /// <see cref="PromptEnhanceEndpoints.Init"/>) so it can be re-run against a redirected config path.</summary>
    public static void LoadOverrides()
    {
        ConfiguredFilenameOverrides.Clear();
        try
        {
            string path = OverridesConfigPath;
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            if (!File.Exists(path))
            {
                File.WriteAllText(path, BuildDefaultOverridesConfig().ToString(Formatting.Indented));
            }
            JObject data = JObject.Parse(File.ReadAllText(path));
            if (data["overrides"] is JArray array)
            {
                foreach (JToken token in array)
                {
                    if (token is not JObject entry)
                    {
                        continue;
                    }
                    string pattern = entry.Value<string>("pattern");
                    string profileId = entry.Value<string>("profile");
                    if (string.IsNullOrWhiteSpace(pattern) || string.IsNullOrWhiteSpace(profileId))
                    {
                        continue;
                    }
                    try
                    {
                        Regex regex = new(pattern);
                        ConfiguredFilenameOverrides.Add((regex, profileId));
                    }
                    catch (Exception ex)
                    {
                        Logs.Error($"[PromptEnhance] Override config has an invalid regex pattern '{pattern}': {ex.ReadableString()} - skipping it.");
                    }
                }
            }
        }
        catch (Exception ex)
        {
            Logs.Error($"[PromptEnhance] Could not load override config '{OverridesConfigPath}': {ex.ReadableString()}");
        }
    }

    /// <summary>Builds the default override config written on first run: the shipped folder-based mapping for
    /// the fork owner's IllustriousXL and Anima checkpoint folders.</summary>
    private static JObject BuildDefaultOverridesConfig()
    {
        return new JObject()
        {
            ["_comment"] = "User-editable folder/filename overrides, consulted before the built-in Illustrious/NoobAI filename fallback. 'pattern' is a regex matched against the model's lowercased, subfolder-relative name (eg 'ill/Auralis_v3.safetensors' starts with 'ill/'). A malformed pattern is logged and skipped rather than disabling the rest of the file.",
            ["overrides"] = new JArray()
            {
                new JObject() { ["pattern"] = "^ill/", ["profile"] = "illustriousxl" },
                new JObject() { ["pattern"] = "^anima/", ["profile"] = "anima" }
            }
        };
    }

    /// <summary>Picks the profile to use for the given loaded model.
    /// <para>Resolution order: an explicit <paramref name="manualOverride"/> naming a known profile wins over
    /// everything; then the user-editable <see cref="ConfiguredFilenameOverrides"/> folder/filename map; then
    /// the built-in <see cref="FilenameOverrides"/> filename fallback (for classes a checkpoint's own class ID
    /// cannot disambiguate); then the model's own class ID; then its compat class ID; then no profile at all,
    /// with a human-readable reason. A non-empty <paramref name="manualOverride"/> that names no known profile
    /// is a hard miss - it does not fall through to automatic selection.</para></summary>
    /// <param name="model">The currently loaded T2I model, or null if none is loaded.</param>
    /// <param name="manualOverride">A user-specified profile ID to force, or null/empty for automatic
    /// selection.</param>
    /// <param name="reason">Set to a human-readable explanation when no profile could be resolved; left null
    /// otherwise.</param>
    public static PromptEnhanceProfile Resolve(T2IModel model, string manualOverride, out string reason)
    {
        reason = null;
        if (!string.IsNullOrWhiteSpace(manualOverride))
        {
            if (Profiles.TryGetValue(manualOverride, out PromptEnhanceProfile forced))
            {
                return forced;
            }
            reason = $"Unknown profile override '{manualOverride}'";
            return null;
        }
        if (model is null)
        {
            reason = "No model selected";
            return null;
        }
        string lowerName = (model.Name ?? "").ToLowerFast();
        for (int i = 0; i < ConfiguredFilenameOverrides.Count; i++)
        {
            (Regex pattern, string profileId) = ConfiguredFilenameOverrides[i];
            if (pattern.IsMatch(lowerName) && Profiles.TryGetValue(profileId, out PromptEnhanceProfile byConfig))
            {
                return byConfig;
            }
        }
        for (int i = 0; i < FilenameOverrides.Length; i++)
        {
            (string pattern, string profileId) = FilenameOverrides[i];
            if (Regex.IsMatch(lowerName, pattern) && Profiles.TryGetValue(profileId, out PromptEnhanceProfile byName))
            {
                return byName;
            }
        }
        string classId = model.ModelClass?.ID;
        if (!string.IsNullOrWhiteSpace(classId) && ModelClassMap.TryGetValue(classId, out string classProfileId) && Profiles.TryGetValue(classProfileId, out PromptEnhanceProfile byClass))
        {
            return byClass;
        }
        string compatId = model.ModelClass?.CompatClass?.ID;
        if (!string.IsNullOrWhiteSpace(compatId) && CompatClassMap.TryGetValue(compatId, out string compatProfileId) && Profiles.TryGetValue(compatProfileId, out PromptEnhanceProfile byCompat))
        {
            return byCompat;
        }
        reason = $"No writer profile for model class '{classId ?? compatId ?? "unknown"}'";
        return null;
    }

    /// <summary>Normalizes a writer-mode value to <c>auto</c>, <c>t2i</c>, or <c>edit</c>. Anything else,
    /// including blank, is <c>auto</c>.</summary>
    public static string NormalizeWriteMode(string mode)
    {
        string value = (mode ?? "").Trim().ToLowerFast();
        if (value == "t2i" || value == "edit" || value == "auto")
        {
            return value;
        }
        return "auto";
    }

    /// <summary>Resolves <paramref name="mode"/> to the mode that actually picks a profile.
    /// <para><c>t2i</c> and <c>edit</c> are returned as themselves. <c>auto</c> is <c>edit</c> when
    /// <paramref name="hasImages"/> is true or <paramref name="clientResolved"/> is <c>edit</c>, and
    /// <c>t2i</c> otherwise. The client sends its own resolution because a status call does not carry
    /// the image bytes.</para></summary>
    public static string ResolveWriteMode(string mode, string clientResolved, bool hasImages)
    {
        string normalized = NormalizeWriteMode(mode);
        if (normalized == "t2i" || normalized == "edit")
        {
            return normalized;
        }
        if (hasImages)
        {
            return "edit";
        }
        string hinted = (clientResolved ?? "").Trim().ToLowerFast();
        if (hinted == "edit")
        {
            return "edit";
        }
        return "t2i";
    }

    /// <summary>Resolves the writer mode for a profile. Known video profiles always use T2I so frame
    /// inputs do not select an image-edit profile. MiniMax H3 may still attach keyframe and prompt
    /// images for the writer without leaving this profile.</summary>
    public static string ResolveWriteModeForProfile(PromptEnhanceProfile profile, string mode, string clientResolved, bool hasImages)
    {
        if (profile is not null && KnownVideoProfileIDs.Contains(profile.ID))
        {
            return "t2i";
        }
        return ResolveWriteMode(mode, clientResolved, hasImages);
    }

    /// <summary>Returns the profile to send for <paramref name="resolvedMode"/>.
    /// <para>Edit mode uses <see cref="EditVariantForBase"/> when that asset is loaded. A profile that is
    /// already an edit profile is returned as-is. Any other profile is copied with
    /// <see cref="GenericEditAppendix"/> appended and <see cref="PromptEnhanceProfile.IsEdit"/> set, so the
    /// strength cap applies. T2I mode returns <paramref name="profile"/> unchanged. Null stays null.</para></summary>
    public static PromptEnhanceProfile ApplyWriteMode(PromptEnhanceProfile profile, string resolvedMode)
    {
        if (profile is null || resolvedMode != "edit")
        {
            return profile;
        }
        if (EditVariantForBase.TryGetValue(profile.ID, out string variantId) && Profiles.TryGetValue(variantId, out PromptEnhanceProfile variant))
        {
            return variant;
        }
        if (profile.IsEdit)
        {
            return profile;
        }
        return profile with { Text = profile.Text + GenericEditAppendix, IsEdit = true };
    }

    /// <summary>True when <paramref name="profileId"/> is the Ideogram 4.6 profile or one of its style or edit assets.</summary>
    public static bool IsIdeogramFamily(string profileId)
    {
        if (string.IsNullOrEmpty(profileId))
        {
            return false;
        }
        return profileId.Equals("ideogram-4", StringComparison.OrdinalIgnoreCase)
            || profileId.StartsWith("ideogram-4.", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>True when <paramref name="profile"/> is the JSON caption asset, including its edit file.
    /// Prose assets stay false so ordinary reply cleanup still runs.</summary>
    public static bool IsIdeogramJsonAsset(PromptEnhanceProfile profile)
    {
        if (profile is null)
        {
            return false;
        }
        return profile.ID.Equals("ideogram-4", StringComparison.OrdinalIgnoreCase)
            || profile.ID.Equals("ideogram-4.edit", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Normalizes a caption style to <c>json</c> or <c>prose</c>. Blank and unknown values use
    /// <see cref="DefaultCaptionStyle"/>.</summary>
    public static string NormalizeCaptionStyle(string style)
    {
        string value = (style ?? "").Trim().ToLowerFast();
        if (value == "json" || value == "prose")
        {
            return value;
        }
        return DefaultCaptionStyle;
    }

    /// <summary>Swaps an Ideogram profile for the asset <paramref name="style"/> names.
    /// <para><c>json</c> keeps <c>ideogram-4</c>, or <c>ideogram-4.edit</c> when <paramref name="profile"/> is
    /// already an edit profile. <c>prose</c> uses <c>ideogram-4.prose</c>. Prose edit appends
    /// <see cref="GenericEditAppendix"/> instead of the JSON edit file. Other profiles are returned unchanged.</para></summary>
    public static PromptEnhanceProfile ApplyCaptionStyle(PromptEnhanceProfile profile, string style)
    {
        if (profile is null || !IsIdeogramFamily(profile.ID))
        {
            return profile;
        }
        string normalized = NormalizeCaptionStyle(style);
        bool edit = profile.IsEdit;
        if (normalized == "prose")
        {
            if (!Profiles.TryGetValue("ideogram-4.prose", out PromptEnhanceProfile prose))
            {
                return profile;
            }
            if (!edit || prose.IsEdit)
            {
                return prose;
            }
            return prose with { Text = prose.Text + GenericEditAppendix, IsEdit = true };
        }
        if (!edit)
        {
            return Profiles.TryGetValue("ideogram-4", out PromptEnhanceProfile jsonProfile) ? jsonProfile : profile;
        }
        if (EditVariantForBase.TryGetValue("ideogram-4", out string variantId) && Profiles.TryGetValue(variantId, out PromptEnhanceProfile variant))
        {
            return variant;
        }
        if (Profiles.TryGetValue("ideogram-4", out PromptEnhanceProfile baseProfile))
        {
            return baseProfile with { Text = baseProfile.Text + GenericEditAppendix, IsEdit = true };
        }
        return profile;
    }

    /// <summary>Applies writer mode, then the Ideogram caption style when the profile is in that family.
    /// <paramref name="appliedStyle"/> is <c>json</c> or <c>prose</c> for Ideogram and null otherwise.</summary>
    public static PromptEnhanceProfile ApplyResolvedStyle(PromptEnhanceProfile profile, string resolvedMode, string captionStyle, out string appliedStyle)
    {
        appliedStyle = null;
        if (profile is null)
        {
            return null;
        }
        profile = ApplyWriteMode(profile, resolvedMode);
        if (!IsIdeogramFamily(profile.ID))
        {
            return profile;
        }
        appliedStyle = NormalizeCaptionStyle(captionStyle);
        return ApplyCaptionStyle(profile, appliedStyle);
    }
}
