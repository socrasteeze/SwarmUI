using LiteDB;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Core;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Exercises the shared character list through the editor and its consumers.</summary>
[TestFixture, NonParallelizable]
public class TagDexOverrideTests
{
    /// <summary>Only this source accepts overrides.</summary>
    private const string Source = "danbooru_character";

    /// <summary>Original paths restored after each test.</summary>
    private string PreviousFolder, PreviousThumbs;

    /// <summary>Temporary CSV and override paths.</summary>
    private string Csv, Store;

    /// <summary>Editor routes under test.</summary>
    private readonly TagDexExtension Editor = new();

    /// <summary>Isolate the shared favorites lookup from any other users.</summary>
    private SessionHandler PreviousSessions;

    /// <summary>Temporary favorites store.</summary>
    private LiteDatabase Database;

    /// <summary>Isolates all data and thumbnail lookups from the real catalogue.</summary>
    [SetUp]
    public void SetUp()
    {
        PreviousFolder = TagDexData.FolderPath;
        PreviousSessions = Program.Sessions;
        Database = new(new MemoryStream());
        Program.Sessions = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
        Program.Sessions.DBLock = new();
        Program.Sessions.GenericData = Database.GetCollection<SessionHandler.GenericDataStore>("generic_data");
        PreviousThumbs = TagDexData.ThumbsPath;
        TagDexData.Unload(Source);
        TagDexData.InvalidateThumbs(Source);
        TagDexData.FolderPath = Directory.CreateTempSubdirectory("tagdex-overrides-").FullName;
        TagDexData.ThumbsPath = Path.Combine(TagDexData.FolderPath, "thumbs");
        Csv = Path.Combine(TagDexData.FolderPath, Source + ".csv");
        Store = Path.Combine(TagDexData.FolderPath, "character_overrides.json");
        File.WriteAllText(Csv, """
            character,copyright,trigger,core_tags,count
            test_one,series,first,"1girl, red eyes, HandGUN, huge breasts, flat chest",900
            test_two,series,second,"1girl, helmets, large wings, small wings, tiny horns",800
            """);
    }

    /// <summary>Discards the temporary list and its cached index.</summary>
    [TearDown]
    public void TearDown()
    {
        Program.Sessions = PreviousSessions;
        Database.Dispose();
        TagDexData.Unload(Source);
        TagDexData.InvalidateThumbs(Source);
        TagDexData.FolderPath = PreviousFolder;
        TagDexData.ThumbsPath = PreviousThumbs;
        Directory.Delete(Path.GetDirectoryName(Csv), true);
    }

    /// <summary>Only a successful save enables the global rules. Every reader sees the same list.</summary>
    [Test]
    public async Task FirstSaveUpdatesSearchIndexAndPromptPools()
    {
        string csv = File.ReadAllText(Csv);
        TagDexList initial = TagDexData.EnsureLoaded(Source);
        Assert.That(initial.Entries[0].CoreTags, Is.EqualTo("1girl, red eyes, HandGUN, huge breasts, flat chest"));
        Assert.That(TagDexIndexBlob.Build(initial, 20), Does.Contain("HandGUN"));
        JObject original = await Editor.TagDexGetTagOverride("test_one");
        Assert.That(JToken.DeepEquals(original["source_tags"], original["effective_tags"]), Is.True);
        Assert.That((await Editor.TagDexSetTagOverride("missing"))["error"], Is.Not.Null);
        await Editor.TagDexSetTagOverride("test_one", reset: true);
        Assert.That(File.Exists(Store), Is.False);

        JObject saved = await Editor.TagDexSetTagOverride("test_one", add: "blue eyes, weaponry, headwear", remove: "RED EYES");
        Assert.That((bool)saved["success"], Is.True);
        Assert.That(File.ReadAllText(Csv), Is.EqualTo(csv));
        JObject rules = JObject.Parse(File.ReadAllText(Store));
        Assert.That(rules["blocklist"].Values<string>(), Is.EqualTo(new[] { "gun", "guns", "helmet", "helmets", "weapon", "weapons", "headwear" }));
        Assert.That((bool)rules["keep_smallest"], Is.True);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        Assert.That(TagDexIndexBlob.Fingerprint(list, 20), Is.Not.EqualTo(TagDexIndexBlob.Fingerprint(initial, 20)));
        Assert.That(TagDexIndexBlob.Build(list, 20), Does.Contain("1girl, flat chest, blue eyes").And.Not.Contain("HandGUN"));
        Assert.That(list.Entries[1].CoreTags, Is.EqualTo("1girl, small wings, tiny horns"));
        Assert.That(list.Entries[0].EyeColors, Is.EqualTo(1 << TagDexVocab.BitFor(TagDexVocab.EyeColors, "blue eyes")));
        Assert.That(TagDexSearch.Run(list, new() { Text = "blue_eyes" }, "count", false, 0, 10).Total, Is.EqualTo(1));
        JObject edited = await Editor.TagDexGetTagOverride("test_one");
        Assert.That(JToken.DeepEquals(original["source_tags"], edited["source_tags"]), Is.True);
        Assert.That(JToken.DeepEquals(edited["effective_tags"], TagDexExtension.DescribeEntry(list, 0)["core_tags"]), Is.True);

        HashSet<string> favorites = [TagDexFavorites.Key(Source, "test_one"), TagDexFavorites.Key(Source, "test_two")];
        List<TagDexEntry> pool = TagDexPromptTags.BuildPool(TagDexKind.Character, favorites);
        Assert.That(pool.Count, Is.EqualTo(2));
        Assert.That(TagDexPromptTags.Format(pool[0], TagDexKind.Character), Is.EqualTo("test one, 1girl, flat chest, blue eyes"));
        Assert.That(TagDexPromptTags.BuildPool(TagDexKind.Character, null)[0].CoreTags, Is.EqualTo(pool[0].CoreTags));
        int[] picks = Enumerable.Range(0, 4).Select(i => TagDexPromptTags.BatchPickIndex(pool.Count, i, 42, TagDexKind.Character, true, 0)).ToArray();
        Assert.That(picks, Is.EqualTo(new[] { picks[0], 1 - picks[0], picks[0], 1 - picks[0] }));
    }

    /// <summary>Simulates a fresh download by replacing the CSV, unloading and loading again.</summary>
    [Test]
    public async Task ChangesFollowSlugAcrossDownloadsAndResetKeepsGlobalRules()
    {
        await Editor.TagDexSetTagOverride("test_one", add: "green hair", remove: "red eyes");
        await Editor.TagDexSetTagOverride("test_two", useReplace: true, replace: "1girl, gigantic wings, medium wings");
        File.WriteAllText(Csv, File.ReadAllText(Csv).Replace("1girl, red eyes", "1girl, hat, red eyes").Replace("900", "700"));
        TagDexData.Unload(Source);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        Assert.That(list.Entries[0].CoreTags, Is.EqualTo("1girl, medium wings"));
        Assert.That(list.Entries[1].CoreTags, Is.EqualTo("1girl, hat, flat chest, green hair"));
        await Editor.TagDexSetTagOverride("test_one", reset: true);
        Assert.That(TagDexData.Reload(Source).Entries[1].CoreTags, Is.EqualTo("1girl, hat, red eyes, flat chest"));
        await Editor.TagDexSetTagOverride("test_two", useReplace: true);
        Assert.That(TagDexData.Reload(Source).Entries[0].CoreTags, Is.Null.Or.Empty);
    }

    /// <summary>Create a user backed by the fixture's in-memory database.</summary>
    private static Session TestSession(string id)
    {
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        user.Data = new() { ID = id };
        user.SessionHandlerSource = Program.Sessions;
        user.MayCreateSessions = true;
        return new() { User = user, Persist = false };
    }

    /// <summary>Only the first favorite and last removal change the shared character output.</summary>
    [Test]
    public async Task FavoriteChangesReachEveryReaderWithoutManualReload()
    {
        Session first = TestSession("first");
        Session second = TestSession("second");
        File.WriteAllText(Store, """
            {"favorites_strip":{"substring":["tentacle"],"exact":["red eyes"]},
             "characters":{"test_one":{"add":["tentacle hair","blue eyes"],"remove":["HandGUN"]}}}
            """);
        TagDexFavorites.Save(first, [TagDexFavorites.Key("danbooru_artist", "test_one")]);
        TagDexList original = TagDexData.EnsureLoaded(Source);
        string version = TagDexIndexBlob.Fingerprint(original, 20);
        Assert.That(TagDexIndexBlob.Build(original, 20), Does.Contain("red eyes").And.Contain("tentacle hair"));

        JObject saved = await Editor.TagDexSetFavorite(first, Source, "test_one", true, syncBack: false);
        Assert.That((bool)saved["favorites_strip"], Is.True);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        Assert.That(list, Is.SameAs(original));
        string strippedVersion = TagDexIndexBlob.Fingerprint(list, 20);
        Assert.That(strippedVersion, Is.Not.EqualTo(version));
        Assert.That(list.Entries[0].CoreTags, Does.Contain("red eyes").And.Contain("tentacle hair"));
        Assert.That(TagDexIndexBlob.Build(list, 20), Does.Not.Contain("red eyes").And.Not.Contain("tentacle hair"));
        Assert.That(TagDexSearch.Run(list, new() { Text = "red_eyes" }, "count", false, 0, 10).Total, Is.Zero);
        TagDexQuery redEyes = TagDexSearch.BuildQuery("", "", "", "", "red eyes", "", 0);
        Assert.That(TagDexSearch.Run(list, redEyes, "count", false, 0, 10).Total, Is.Zero);
        JObject edited = await Editor.TagDexGetTagOverride("test_one");
        Assert.That(edited["source_tags"].Values<string>(), Is.EqualTo(new[] { "1girl", "red eyes", "HandGUN", "huge breasts", "flat chest" }));
        Assert.That(edited["add"].Values<string>(), Is.EqualTo(new[] { "tentacle hair", "blue eyes" }));
        Assert.That(edited["effective_tags"].Values<string>(), Is.EqualTo(new[] { "1girl", "huge breasts", "flat chest", "blue eyes" }));
        Assert.That(JToken.DeepEquals(edited["effective_tags"], TagDexExtension.DescribeEntry(list, 0)["core_tags"]), Is.True);
        List<TagDexEntry> pool = TagDexPromptTags.BuildPool(TagDexKind.Character, TagDexFavorites.For(first));
        Assert.That(TagDexPromptTags.Format(pool[0], TagDexKind.Character), Is.EqualTo("test one, 1girl, huge breasts, flat chest, blue eyes"));
        Assert.That(TagDexPromptTags.BuildPool(TagDexKind.Character, null)[0].CoreTags, Is.EqualTo(pool[0].CoreTags));

        await Editor.TagDexToggleFavorite(second, Source, "test_one", syncBack: false);
        await Editor.TagDexSetFavorite(first, Source, "test_one", false, syncBack: false);
        Assert.That(TagDexIndexBlob.Fingerprint(list, 20), Is.EqualTo(strippedVersion));
        Assert.That(JToken.DeepEquals(edited["effective_tags"], TagDexExtension.DescribeEntry(list, 0)["core_tags"]), Is.True);
        await Editor.TagDexToggleFavorite(second, Source, "test_one", syncBack: false);
        TagDexList restored = TagDexData.EnsureLoaded(Source);
        Assert.That(restored, Is.SameAs(original));
        Assert.That(TagDexIndexBlob.Fingerprint(restored, 20), Is.EqualTo(version));
        Assert.That(TagDexSearch.Run(restored, redEyes, "count", false, 0, 10).Total, Is.EqualTo(1));
        Assert.That(TagDexIndexBlob.Build(restored, 20), Does.Contain("red eyes").And.Contain("tentacle hair"));
    }

    /// <summary>Pre-existing favorites use normalized, whole-tag rules and pick up disk edits on reload.</summary>
    [Test]
    public async Task StoredFavoritesUseOnlyConfiguredRules()
    {
        const string keep = "female, dark-skinned female, muscular female, genderswap, genderswap (mtf), strapless, thigh strap, playboy bunny, cowboy hat";
        File.WriteAllText(Store, """
            {"future":["female"],"favorites_strip":{"substring":[" tentacle "],"exact":["male","dark-skinned male","muscular male","trap"],
              "patterns":["^[0-9]+boys$","cow"]}}
            """);
        Session session = TestSession("stored");
        TagDexFavorites.Save(session, [TagDexFavorites.Key(Source, "test_one")]);
        await Editor.TagDexSetTagOverride("test_one", useReplace: true, replace: "MALE, dark-skinned_male, muscular   male, trap, tentacles, Tentacle hair, tentacle_hair, 1boy, 2boys, " + keep);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        string version = TagDexIndexBlob.Fingerprint(list, 20);
        Assert.That(TagDexExtension.DescribeEntry(list, 0)["core_tags"].Values<string>(), Is.EqualTo(keep.Split(", ")));
        Assert.That(TagDexFavorites.For(session), Does.Contain(TagDexFavorites.Key(Source, "test_one")));
        JObject rules = JObject.Parse(File.ReadAllText(Store));
        Assert.That((string)rules["future"][0], Is.EqualTo("female"));
        rules["favorites_strip"] = new JObject() { ["patterns"] = new JArray("2BOYS") };
        File.WriteAllText(Store, rules.ToString());
        list = TagDexData.Reload(Source);
        Assert.That(TagDexIndexBlob.Fingerprint(list, 20), Is.Not.EqualTo(version));
        Assert.That(TagDexIndexBlob.Build(list, 20), Does.Contain("tentacles").And.Contain("1boy").And.Not.Contain("2boys"));
    }

    /// <summary>The source stays available even when a rule strips every tag and no edits exist.</summary>
    [Test]
    public async Task OnlyFavoriteRowsLoseTags()
    {
        File.WriteAllText(Store, """{"favorites_strip":{"patterns":[".*"]}}""");
        Session session = TestSession("stored");
        TagDexFavorites.Save(session, [TagDexFavorites.Key(Source, "test_one")]);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        JObject first = await Editor.TagDexGetTagOverride("test_one");
        Assert.That(first["source_tags"].Values<string>(), Is.EqualTo(list.Entries[0].CoreTags.Split(", ")));
        Assert.That(first["effective_tags"], Is.Empty);
        Assert.That(TagDexExtension.DescribeEntry(list, 1)["core_tags"].Values<string>(), Is.EqualTo(list.Entries[1].CoreTags.Split(", ")));
        TagDexFavorites.Toggle(session, Source, "test_two");
        Assert.That(TagDexExtension.DescribeEntry(list, 0)["core_tags"], Is.Empty);
        Assert.That(TagDexExtension.DescribeEntry(list, 1)["core_tags"], Is.Empty);
    }

    /// <summary>A broken optional section must not disable the ordinary edits or any CSV rows.</summary>
    [TestCase("null")]
    [TestCase("""{"exact":[1]}""")]
    [TestCase("""{"exact":["red eyes"],"patterns":["["]}""")]
    public void InvalidFavoriteRulesAreIgnored(string section)
    {
        File.WriteAllText(Store, """{"blocklist":["gun"],"favorites_strip":""" + section + "}");
        TagDexFavorites.Save(TestSession("stored"), [TagDexFavorites.Key(Source, "test_one")]);
        TagDexList list = TagDexData.EnsureLoaded(Source);
        Assert.That(list.Entries, Has.Length.EqualTo(2));
        Assert.That(TagDexIndexBlob.Build(list, 20), Does.Contain("red eyes").And.Not.Contain("HandGUN"));
    }

    /// <summary>Never overwrite an unreadable store with freshly seeded defaults.</summary>
    [Test]
    public async Task InvalidStoreIsPreserved()
    {
        File.WriteAllText(Store, "{");
        Assert.That((await Editor.TagDexSetTagOverride("test_one", add: "blue eyes"))["error"], Is.Not.Null);
        Assert.That(File.ReadAllText(Store), Is.EqualTo("{"));
    }
}
