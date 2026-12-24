using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_TagDexExtension;
using System.Collections.Generic;
using System.IO;
using System.Linq;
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

    /// <summary>Isolates all data and thumbnail lookups from the real catalogue.</summary>
    [SetUp]
    public void SetUp()
    {
        PreviousFolder = TagDexData.FolderPath;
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

    /// <summary>Never overwrite an unreadable store with freshly seeded defaults.</summary>
    [Test]
    public async Task InvalidStoreIsPreserved()
    {
        File.WriteAllText(Store, "{");
        Assert.That((await Editor.TagDexSetTagOverride("test_one", add: "blue eyes"))["error"], Is.Not.Null);
        Assert.That(File.ReadAllText(Store), Is.EqualTo("{"));
    }
}
