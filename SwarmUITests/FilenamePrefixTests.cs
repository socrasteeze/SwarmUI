using System.Runtime.CompilerServices;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_FilenamePrefixExtension;
using SwarmUI.Text2Image;

namespace SwarmUITests;

/// <summary>Tests <see cref="FilenamePrefixExtension.SanitizePrefix(string)"/> and <see cref="User.InsertFilenamePrefix(string, string, int)"/>,
/// the two pieces of the FilenamePrefix feature's insertion + sanitization logic. This recovers, as real executable tests, the 13 cases the
/// original fork work only simulated statically (no .NET SDK was available in that authoring environment) - see the FilenamePrefix entry in
/// AGENTS.md's Fork Delta for the case list: no-slash format, trailing slash, '[number]' interaction, a prefix containing '/'/'['/'.',
/// a 200-char prefix, 'MaxLenPerPart = 0', and a truncation boundary landing mid-surrogate-pair - plus the explicit-tag opt-out and the
/// empty-after-sanitize case. Also covers the two fixes made alongside these tests: interior dots surviving the sanitizer, and an explicit
/// '[filenameprefix]' tag being recognized under every spelling that resolves.</summary>
[TestFixture]
[NonParallelizable]
public class FilenamePrefixTests : SwarmUITest
{
    /// <summary>Prepares the basics.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("steps", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
        if (!T2IParamTypes.TryGetType("filenameprefix", out _, null))
        {
            new FilenamePrefixExtension().OnInit();
        }
    }

    // ---- FilenamePrefixExtension.SanitizePrefix ----

    /// <summary>Case 1: a plain prefix passes through untouched.</summary>
    [Test]
    public static void TestSanitizePrefix_Plain()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix("OC01"), Is.EqualTo("OC01"));
    }

    /// <summary>Case 2: blank/whitespace-only input sanitizes to empty.</summary>
    [Test]
    public static void TestSanitizePrefix_Blank()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix(""), Is.EqualTo(""));
        Assert.That(FilenamePrefixExtension.SanitizePrefix("   "), Is.EqualTo(""));
        Assert.That(FilenamePrefixExtension.SanitizePrefix(null), Is.EqualTo(""));
    }

    /// <summary>Both separator styles produce normalized prefix folders.</summary>
    [Test]
    public static void TestSanitizePrefix_Slash()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix("a/b"), Is.EqualTo("a/b"));
        Assert.That(FilenamePrefixExtension.SanitizePrefix("a\\b"), Is.EqualTo("a/b"));
    }

    /// <summary>Case 4: a prefix containing '[' or ']' has the brackets stripped, so it cannot be read as outpath tag syntax.</summary>
    [Test]
    public static void TestSanitizePrefix_Brackets()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix("a[b]c"), Is.EqualTo("abc"));
        Assert.That(FilenamePrefixExtension.SanitizePrefix("[filenameprefix]"), Is.EqualTo("filenameprefix"));
    }

    /// <summary>Case 5 (fix): a prefix containing an interior '.' keeps it - 'v1.0' must not become 'v10'.</summary>
    [Test]
    public static void TestSanitizePrefix_KeepsInteriorDot()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix("v1.0"), Is.EqualTo("v1.0"));
    }

    /// <summary>Case 6: leading/trailing dots are trimmed and '..' runs collapse, so traversal-shaped input cannot survive.</summary>
    [Test]
    public static void TestSanitizePrefix_RejectsTraversalAndEdgeDots()
    {
        Assert.That(FilenamePrefixExtension.SanitizePrefix(".hidden."), Is.EqualTo("hidden"));
        Assert.That(FilenamePrefixExtension.SanitizePrefix("..").Contains(".."), Is.False);
        Assert.That(FilenamePrefixExtension.SanitizePrefix(".."), Is.EqualTo(""));
    }

    /// <summary>Case 7: a 200-character prefix is capped to the documented 40-character max.</summary>
    [Test]
    public static void TestSanitizePrefix_LongPrefixTruncates()
    {
        string longPrefix = new('a', 200);
        string result = FilenamePrefixExtension.SanitizePrefix(longPrefix);
        Assert.That(result.Length, Is.EqualTo(FilenamePrefixExtension.MaxPrefixLength));
        Assert.That(result, Is.EqualTo(new string('a', FilenamePrefixExtension.MaxPrefixLength)));
    }

    /// <summary>Case 8: truncation never splits a surrogate pair - it backs off one extra character rather than emit a lone surrogate.</summary>
    [Test]
    public static void TestSanitizePrefix_TruncationAvoidsSurrogateSplit()
    {
        // U+1F600 (an emoji) is a surrogate pair in UTF-16. Place it so the cap would otherwise land in the middle of it.
        string emoji = "\U0001F600";
        string prefix = new string('a', FilenamePrefixExtension.MaxPrefixLength - 1) + emoji;
        string result = FilenamePrefixExtension.SanitizePrefix(prefix);
        Assert.That(result, Is.EqualTo(new string('a', FilenamePrefixExtension.MaxPrefixLength - 1)));
        Assert.That(char.IsHighSurrogate(result[^1]), Is.False);
        Assert.That(char.IsLowSurrogate(result[^1]), Is.False);
    }

    // ---- User.InsertFilenamePrefix ----

    /// <summary>Case 9: no-slash format - a bare filename with no directories gets the prefix at the very start.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_NoSlash()
    {
        Assert.That(User.InsertFilenamePrefix("image", "OC01", 40), Is.EqualTo("oc01_image"));
        Assert.That(User.InsertFilenamePrefix("image", "OC01_", 40), Is.EqualTo("oc01_image"));
    }

    /// <summary>Case 10: with directories present, the prefix lands right after the last '/', not at the very start of the path.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_WithFolders()
    {
        Assert.That(User.InsertFilenamePrefix("Model/2026-09-06-1", "OC01", 40), Is.EqualTo("Model/oc01_2026-09-06-1"));
    }

    /// <summary>Case 11: trailing slash (an empty filename segment) still gets the prefix inserted right after the last '/'.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_TrailingSlash()
    {
        Assert.That(User.InsertFilenamePrefix("model/", "OC01", 40), Is.EqualTo("model/oc01"));
    }

    /// <summary>Case 12: a literal '[number]' tag left in the filled path (eg an unresolved/unrelated tag) is untouched by the insertion -
    /// it is just more filename text sitting to the right of the prefix.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_NumberTagInteraction()
    {
        Assert.That(User.InsertFilenamePrefix("image[number]", "OC01", 40), Is.EqualTo("oc01_image[number]"));
        Assert.That(User.InsertFilenamePrefix("model/image[number]", "OC01", 40), Is.EqualTo("model/oc01_image[number]"));
    }

    /// <summary>Case 13: 'MaxLenPerPart = 0' is legal config - the cap must not index the prefix at [-1], and a zero cap means
    /// the sanitized-but-then-zero-length prefix leaves the path untouched.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_MaxLenZero()
    {
        Assert.That(() => User.InsertFilenamePrefix("image", "OC01", 0), Throws.Nothing);
        Assert.That(User.InsertFilenamePrefix("image", "OC01", 0), Is.EqualTo("image"));
    }

    /// <summary>A prefix containing '/', '[', and '.' together is stripped of the path-shape characters but keeps the interior dot,
    /// then gets inserted normally.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_MixedUnsafeCharsAndDot()
    {
        Assert.That(User.InsertFilenamePrefix("image", "v1.0/[final]", 40), Is.EqualTo("v1.0/final_image"));
    }

    /// <summary>A 200-character prefix is truncated to the given maxLen before insertion.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_LongPrefixTruncatesToMaxLen()
    {
        string longPrefix = new('b', 200);
        string result = User.InsertFilenamePrefix("image", longPrefix, 40);
        Assert.That(result, Is.EqualTo(new string('b', 40) + "_image"));
    }

    /// <summary>Truncation at the insertion step also avoids splitting a surrogate pair.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_TruncationAvoidsSurrogateSplit()
    {
        string emoji = "\U0001F600";
        string prefix = new string('a', 4) + emoji;
        string result = User.InsertFilenamePrefix("image", prefix, 5);
        Assert.That(result, Is.EqualTo(new string('a', 4) + "_image"));
    }

    /// <summary>A prefix that sanitizes away to nothing (eg only brackets/slashes) leaves the path completely untouched, rather than
    /// inserting an empty segment.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_SanitizesToNothing()
    {
        Assert.That(User.InsertFilenamePrefix("model/image", "///[[]]", 40), Is.EqualTo("model/image"));
        Assert.That(User.InsertFilenamePrefix("model/image", "", 40), Is.EqualTo("model/image"));
    }

    /// <summary>A format written with backslashes still places a plain prefix on the filename.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_BackslashFormatPrefixesFilenameNotFolder()
    {
        Assert.That(User.InsertFilenamePrefix(@"model\2026-09-06-1", "OC01", 40), Is.EqualTo(@"model\oc01_2026-09-06-1"));
        Assert.That(User.InsertFilenamePrefix(@"a/b\image", "OC01", 40), Is.EqualTo(@"a/b\oc01_image"));
    }

    /// <summary>Prefix folders precede the filename, and a trailing separator makes every segment a folder.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_FoldersAndTrailingSeparators()
    {
        Assert.That(User.InsertFilenamePrefix("[model]/[year][month]", "Jeda/Test/OC01", 40), Is.EqualTo("[model]/jeda/test/oc01_[year][month]"));
        Assert.That(User.InsertFilenamePrefix("[model]/[year][month]", "jeda/test/", 40), Is.EqualTo("[model]/jeda/test/[year][month]"));
        Assert.That(User.InsertFilenamePrefix("model/image", "jeda/test/OC01", 40), Is.EqualTo("model/jeda/test/oc01_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", @"jeda\test\OC01", 40), Is.EqualTo("model/jeda/test/oc01_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", "Jeda/Test/", 40), Is.EqualTo("model/jeda/test/image"));
        Assert.That(User.InsertFilenamePrefix("model/image", @"jeda\test\", 40), Is.EqualTo("model/jeda/test/image"));
    }

    /// <summary>Traversal and drive-root input cannot escape the output directory.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_RejectsTraversalAndDrive()
    {
        Assert.That(User.InsertFilenamePrefix("model/image", "/safe//./OC", 40), Is.EqualTo("model/safe/oc_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", @"\\server\share", 40), Is.EqualTo("model/image"));
        Assert.That(User.InsertFilenamePrefix("model/image", "safe/..", 40), Is.EqualTo("model/safe/image"));
        Assert.That(User.InsertFilenamePrefix("model/image", ".con./OC", 40), Is.EqualTo("model/con_/oc_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", ".././safe/../OC", 40), Is.EqualTo("model/safe/oc_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", "C:/foo", 40), Is.EqualTo("model/foo_image"));
        Assert.That(User.InsertFilenamePrefix("model/image", "a/[b]<>:|?*/OC", 40), Is.EqualTo("model/a/b/oc_image"));
    }

    /// <summary>The prefix text respects both length limits before the separator is added.</summary>
    [Test]
    public static void TestInsertFilenamePrefix_CapsEachSegment()
    {
        string longPart = new('x', 60);
        Assert.That(User.InsertFilenamePrefix("image", longPart + "/" + longPart, 100), Is.EqualTo(new string('x', 40) + "/" + new string('x', 40) + "_image"));
        Assert.That(User.InsertFilenamePrefix("image", "abcdef/ghijkl", 10), Is.EqualTo("abcdef/ghi_image"));
        Assert.That(User.InsertFilenamePrefix("image", "abcdef/ghijkl", 6), Is.EqualTo("abcde/image"));
        Assert.That(FilenamePrefixExtension.SanitizePrefix(longPart + "/" + longPart), Is.EqualTo(new string('x', 40) + "/" + new string('x', 40)));
    }

    /// <summary>The active format controls explicit placement, including tags embedded in a filename or folder.</summary>
    [Test]
    public static void TestBuildImageOutputPath_ExplicitPlacement()
    {
        User user = CreateUser();
        T2IParamInput input = new(null);
        input.InternalSet.ValuesInput["filenameprefix"] = "jeda/test/OC01";
        user.Settings.OutPathBuilder.Format = "model/literal[filenameprefix]tail";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/literaloc01tail"));
        user.Settings.OutPathBuilder.Format = "model/literal[filenameprefix]tail/image";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/literaloc01tail/image"));
        input.InternalSet.ValuesInput["filenameprefix"] = "jeda/test/";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/literaltail/image"));
        user.Settings.OutPathBuilder.Format = "model/[filenameprefix]/image";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/image"));
        user.CalculatedRole.Data.AllowUnsafeOutpaths = true;
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/image"));
    }

    /// <summary>Override format takes precedence over the user's format for both explicit and automatic placement.</summary>
    [Test]
    public static void TestBuildImageOutputPath_ActiveFormatAndDepth()
    {
        User user = CreateUser();
        T2IParamInput input = new(null);
        input.InternalSet.ValuesInput["filenameprefix"] = "jeda/test/OC01";
        user.Settings.OutPathBuilder.Format = "model/[filenameprefix]image";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("model/jeda/test/oc01image"));
        input.InternalSet.ValuesInput["overrideoutpathformat"] = "other/image";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("other/jeda/test/oc01_image"));
        user.Settings.OutPathBuilder.Format = "model/image";
        input.InternalSet.ValuesInput["overrideoutpathformat"] = "other/pre[filenameprefix]post";
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("other/jeda/test/preoc01post"));
        user.CalculatedRole.Data.MaxOutPathDepth = 2;
        Assert.That(user.BuildImageOutputPath(input, 0), Is.EqualTo("other/jeda_test/preoc01post"));
    }

    /// <summary>Creates an isolated user without persistence or a live session.</summary>
    static User CreateUser()
    {
        SessionHandler handler = RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler)) as SessionHandler;
        handler.Roles = [];
        User user = new(handler, new User.DatabaseEntry() { ID = "output-test" });
        user.CalculatedRole.Data.MaxOutPathDepth = 10;
        user.Settings.OutPathBuilder.MaxLenPerPart = 100;
        return user;
    }

    /// <summary>The explicit-tag opt-out is keyed off <see cref="T2IParamTypes.CleanTypeName(string)"/>, tested with the same
    /// normalization the resolver uses, so every spelling that actually resolves to the param is caught by the same check.</summary>
    [Test]
    public static void TestExplicitPrefixTag_RecognizedAcrossSpellings()
    {
        Assert.That(T2IParamTypes.CleanTypeName("filenameprefix"), Is.EqualTo("filenameprefix"));
        Assert.That(T2IParamTypes.CleanTypeName("Filename Prefix"), Is.EqualTo("filenameprefix"));
        Assert.That(T2IParamTypes.CleanTypeName("FILENAME_PREFIX"), Is.EqualTo("filenameprefix"));
        Assert.That(T2IParamTypes.CleanTypeName(" filename-prefix "), Is.EqualTo("filenameprefix"));
        Assert.That(T2IParamTypes.CleanTypeName("model"), Is.Not.EqualTo("filenameprefix"));
    }
}
