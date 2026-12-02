using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;

namespace SwarmUI.Builtin_FilenamePrefixExtension;

/// <summary>Fork extension that adds a short user-typed prefix to saved image filenames, for tagging a working session.
/// The parameter is registered here; the actual insertion is done by <see cref="SwarmUI.Accounts.User.BuildImageOutputPath"/>,
/// which looks this parameter up by its string ID (see <see cref="ParamId"/>).</summary>
public class FilenamePrefixExtension : Extension
{
    /// <summary>The registered ID of the filename-prefix parameter, derived from the parameter name below by
    /// <see cref="T2IParamTypes.CleanTypeName(string)"/> (which lowercases and strips non-letters).
    /// COUPLING: <see cref="SwarmUI.Accounts.User.BuildImageOutputPath"/> hardcodes this same string in the fork's
    /// prefix-injection block, and reads it as the '[filenameprefix]' opt-out tag. Renaming the parameter below
    /// silently disables the feature - update that block in src/Accounts/User.cs to match.</summary>
    public const string ParamId = "filenameprefix";

    /// <summary>Maximum characters kept from a user-supplied prefix, matching the spirit of the per-part cap that
    /// <see cref="SwarmUI.Accounts.User.BuildImageOutputPath"/> applies to every filled tag.</summary>
    public const int MaxPrefixLength = Utilities.MaxFilenamePrefixSegmentLength;

    /// <summary>Parameter group holding the output-naming parameters.</summary>
    public static T2IParamGroup OutputNamingGroup;

    /// <summary>The user-typed prefix applied to the start of the saved image's filename.</summary>
    public static T2IRegisteredParam<string> FilenamePrefix;

    /// <summary>Sanitizes each folder and filename prefix segment.</summary>
    public static string SanitizePrefix(string raw)
    {
        return Utilities.CleanFilenamePrefix(raw, int.MaxValue);
    }

    /// <summary>Registers the output-naming parameter group and the filename prefix parameter.</summary>
    public override void OnInit()
    {
        // OrderPriority -49 sits immediately after "Core Parameters" (-50). Open and non-advanced deliberately:
        // this is a set-often field, so it must be reachable without opening a group or enabling Advanced Options.
        OutputNamingGroup = new("Output Naming", Toggles: false, Open: true, OrderPriority: -49,
            Description: "Controls how saved files are named. Does not modify your Outpath Format setting.");
        // Clean runs before the IgnoreIf check when a value is set, so a prefix that sanitizes away to nothing is
        // dropped entirely rather than stored as junk - and every entry path (UI, API, preset, metadata) gets
        // sanitized once, server-side, instead of trusting each caller.
        FilenamePrefix = T2IParamTypes.Register<string>(new("Filename Prefix", "Slashes create subfolders under the current output path. The last segment prefixes the filename. Use a trailing slash for folders only. Each segment is limited to 40 characters. Use [filenameprefix] for manual placement.",
            "", IgnoreIf: "", Group: OutputNamingGroup, AlwaysRetain: true, Nonreusable: true, OrderPriority: 0, IntentionalUnused: true,
            Clean: (_, val) => SanitizePrefix(val),
            Examples: ["OC01", "session2", "wip"]
            ));
    }
}
