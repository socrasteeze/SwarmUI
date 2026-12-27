using LiteDB;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using System;
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Exercises named lists with invented catalogue rows and isolated storage.</summary>
[TestFixture, NonParallelizable]
public class TagDexCharacterListsTests : SwarmUITest
{
    /// <summary>Canonical client UUIDs in sort order.</summary>
    private const string First = "00000000-0000-4000-8000-000000000001", Second = "00000000-0000-4000-8000-000000000002";

    /// <summary>Registers the parameters needed by the prompt parser.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("loras", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
    }

    /// <summary>Temporary catalogue and store for one case.</summary>
    private sealed class Fixture : IDisposable
    {
        /// <summary>Resources used exclusively by the case.</summary>
        private readonly MemoryStream Memory = new();

        /// <summary>Database used exclusively by the case.</summary>
        private readonly LiteDatabase Database;

        /// <summary>Directory used for source and thumbnail presence checks.</summary>
        private readonly DirectoryInfo Folder = Directory.CreateTempSubdirectory("tagdex-list-");

        /// <summary>Globals to restore before releasing the fixture.</summary>
        private readonly SessionHandler PriorSessions = Program.Sessions;

        /// <summary>Prior dataset paths.</summary>
        private readonly string PriorFolder = TagDexData.FolderPath, PriorThumbs = TagDexData.ThumbsPath;

        /// <summary>Prior loaded datasets.</summary>
        private readonly ConcurrentDictionary<string, TagDexList> PriorLoaded = TagDexData.Loaded;

        /// <summary>Sessions sharing a store but owning different generic-data items.</summary>
        internal readonly Session Operator, Guest;

        /// <summary>API entry points invoked by the test.</summary>
        internal readonly TagDexExtension Api = new();

        /// <summary>Creates a catalogue with five eligible low-count entries and one ineligible row.</summary>
        internal Fixture()
        {
            Database = new(Memory);
            SessionHandler handler = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
            handler.DBLock = new();
            handler.GenericData = Database.GetCollection<SessionHandler.GenericDataStore>("generic_data");
            Operator = NewSession(SessionHandler.LocalUserID, handler);
            Guest = NewSession("named-list-guest", handler);
            Program.Sessions = handler;
            TagDexData.FolderPath = Folder.FullName;
            TagDexData.ThumbsPath = Path.Combine(Folder.FullName, "thumbs");
            TagDexSource source = TagDexData.SourceFor(TagDexCharacterLists.Source);
            File.WriteAllText(TagDexData.PathFor(source), "");
            TagDexEntry[] entries = [.. Enumerable.Range(0, 5).Select(i => TagDexPromptTagsTests.Entry($"fixture_subject_{i}_(variant)", "1girl, red hair")),
                TagDexPromptTagsTests.Entry("fixture_ineligible", "1boy, red hair"), TagDexPromptTagsTests.Entry("fixture_random", "1girl, brown hair")];
            entries[^1].Count = 600;
            TagDexData.Loaded = new()
            {
                [source.ID] = new()
                {
                    Source = source,
                    Entries = entries,
                    Names = [.. entries.Select(entry => entry.Name)],
                    ByName = entries.Select((entry, index) => (entry.Name, index)).ToFrozenDictionary(pair => pair.Name, pair => pair.index),
                    FavoritesStrip = TagDexFavoriteStrip.Parse(JObject.Parse("""{"exact":["red hair"]}"""))
                }
            };
            TagDexData.InvalidateThumbs(source.ID);
        }

        /// <summary>Creates a session with TagDex access.</summary>
        private static Session NewSession(string id, SessionHandler handler)
        {
            User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
            user.Data = new() { ID = id };
            user.SessionHandlerSource = handler;
            user.MayCreateSessions = true;
            user.CalculatedRole = new("named-list-fixture");
            user.CalculatedRole.Data.PermissionFlags.Add(TagDexExtension.PermUseTagDex.ID);
            return new() { User = user };
        }

        /// <inheritdoc/>
        public void Dispose()
        {
            Program.Sessions = PriorSessions;
            TagDexData.Loaded = PriorLoaded;
            TagDexData.FolderPath = PriorFolder;
            TagDexData.ThumbsPath = PriorThumbs;
            TagDexData.InvalidateThumbs(TagDexCharacterLists.Source);
            Database.Dispose();
            Memory.Dispose();
            Folder.Delete(true);
        }
    }

    /// <summary>Flat metadata request.</summary>
    private static JObject Metadata(string id, string slug, string label, string revision) => new()
    { ["id"] = id, ["slug"] = slug, ["label"] = label, ["revision"] = revision };

    /// <summary>Flat member request with an exact JSON boolean.</summary>
    private static JObject Member(string id, string name, bool present, string revision) => new()
    { ["id"] = id, ["name"] = name, ["present"] = present, ["revision"] = revision };

    /// <summary>Checks mutation semantics, filtering, isolation, and unchanged favorite storage and output.</summary>
    [Test]
    public async Task EditsAndSearchLeaveFavoritesIndependent()
    {
        using Fixture fixture = new();
        const string favorites = "[ \"danbooru_character:fixture_subject_0_(variant)\" ]";
        fixture.Operator.User.SaveGenericData("tagdex", "favorites", favorites);
        int favoritesRevision = TagDexFavorites.Revision;
        string Legacy(string slug) => Resolve(new T2IParamInput(fixture.Operator) { WildcardRandom = new(7) }, slug);
        string legacy = Legacy("favorite");
        Assert.That(legacy, Does.Not.Contain("red hair"));

        JObject created = await fixture.Api.TagDexCreateCharacterList(fixture.Operator, Metadata(First, "  PICKS_1\t", " <b>Favorite picks</b> ", "0"));
        string revision = created.Value<string>("revision");
        Assert.That(revision, Is.Not.Null.And.Not.EqualTo("0"));
        Assert.That(created["lists"][0].Value<string>("slug"), Is.EqualTo("picks_1"));
        Assert.That(created["lists"][0].Value<string>("label"), Is.EqualTo("<b>Favorite picks</b>"));
        Assert.That((await fixture.Api.TagDexCreateCharacterList(fixture.Operator, Metadata(Second, "  FAVORITES ", "Reserved", revision))).Value<string>("error_id"), Is.EqualTo("reserved_slug"));
        Assert.That((await fixture.Api.TagDexCreateCharacterList(fixture.Operator, Metadata(Second, "PICKS_1", "Duplicate", revision))).Value<string>("error_id"), Is.EqualTo("slug_taken"));
        Assert.That((await fixture.Api.TagDexUpdateCharacterList(fixture.Operator, Metadata(First, "new-picks", "Stale", "0"))).Value<string>("error_id"), Is.EqualTo("stale_revision"));

        const string name = "fixture_subject_1_(variant)";
        JObject badMember = Member(First, name, true, revision);
        badMember["present"] = "true";
        Assert.That((await fixture.Api.TagDexSetCharacterListMember(fixture.Operator, badMember)).Value<string>("error_id"), Is.EqualTo("invalid_list"));
        Assert.That((await fixture.Api.TagDexSetCharacterListMember(fixture.Operator, Member(First, "fixture_absent", true, revision))).Value<string>("error_id"), Is.EqualTo("invalid_list"));
        JObject added = await fixture.Api.TagDexSetCharacterListMember(fixture.Operator, Member(First, name, true, revision));
        Assert.That(added["lists"][0].Value<int>("eligibleCount"), Is.EqualTo(1));
        revision = added.Value<string>("revision");
        Assert.That((await fixture.Api.TagDexSetCharacterListMember(fixture.Operator, Member(First, name, true, revision))).Value<string>("revision"), Is.EqualTo(revision));
        Assert.That((await fixture.Api.TagDexGetCharacterLists(fixture.Guest)).Value<bool>("complete"), Is.False);
        Assert.That((await fixture.Api.TagDexSetCharacterListMember(fixture.Guest, Member(First, name, false, revision))).Value<string>("error_id"), Is.EqualTo("read_only"));
        Assert.That(Resolve(new T2IParamInput(fixture.Guest), "picks_1"), Is.Empty);
        Assert.That(Resolve(new T2IParamInput(null), "picks_1"), Is.Empty);
        Assert.That(Resolve(new T2IParamInput(fixture.Operator) { WildcardRandom = new(7) }, "picks_1"), Does.Contain("red hair"));

        JObject page = await fixture.Api.TagDexSearchEntries(fixture.Operator, TagDexCharacterLists.Source, minCount: 500, limit: 1, listId: First);
        Assert.That(page.Value<int>("total"), Is.EqualTo(1));
        Assert.That(page["results"][0].Value<string>("name"), Is.EqualTo(name));
        Assert.That(page["results"][0]["favorited"], Is.Null);
        Assert.That((await fixture.Api.TagDexSearchEntries(fixture.Operator, TagDexCharacterLists.Source, favoritesOnly: true, listId: First)).Value<string>("error_id"), Is.EqualTo("invalid_list"));
        Assert.That((await fixture.Api.TagDexSearchEntries(fixture.Guest, TagDexCharacterLists.Source, listId: First)).Value<string>("error_id"), Is.EqualTo("read_only"));
        Assert.That(fixture.Operator.User.GetGenericData("tagdex", "favorites"), Is.EqualTo(favorites));
        Assert.That(TagDexFavorites.Revision, Is.EqualTo(favoritesRevision));
        Assert.That(Legacy("favorite"), Is.EqualTo(legacy));
        Assert.That(Legacy("favorites"), Is.EqualTo(legacy));
        Assert.That(Legacy("random"), Does.StartWith("fixture random"));
    }

    /// <summary>One batch pin survives rename, membership removal, out-of-order images, and cloned occurrence state.</summary>
    [TestCase(0)]
    [TestCase(1)]
    [TestCase(2)]
    [TestCase(5)]
    public async Task NamedBatchPinsItsViewAndStableCycle(int count)
    {
        using Fixture fixture = new();
        string[] names = [.. Enumerable.Range(0, count).Select(i => $"fixture_subject_{i}_(variant)")];
        TagDexCharacterLists.Snapshot snapshot = new("starting-revision", [new(First, "before", "Before", ["fixture_absent", "fixture_ineligible", .. names]), new(Second, "other", "Other", [.. names])]);
        fixture.Operator.User.SaveGenericData("tagdex", TagDexCharacterLists.Item, TagDexCharacterLists.Wire(snapshot).ToString(Formatting.None));
        T2IParamInput root = new(fixture.Operator) { TagDexBatchSeed = 42 };
        root.TagDexNamedView = TagDexPromptTags.NamedPicks.Pin(root);
        JObject removed = await fixture.Api.TagDexSetCharacterListMember(fixture.Operator, Member(First, "fixture_absent", false, snapshot.Revision));
        Assert.That(removed["lists"][0]["members"].Values<string>(), Does.Not.Contain("fixture_absent"));
        JObject renamed = await fixture.Api.TagDexUpdateCharacterList(fixture.Operator, Metadata(First, "after", "After", removed.Value<string>("revision")));
        Assert.That(renamed["lists"][0].Value<string>("id"), Is.EqualTo(First));
        long salt = BinaryPrimitives.ReadInt64BigEndian(SHA256.HashData(Encoding.ASCII.GetBytes(First)));
        for (int index = count * 3; index >= 0; index--)
        {
            T2IParamInput image = root.Clone();
            image.TagDexBatchIndex = index;
            image.WildcardRandom = new(7);
            Random expected = new(7);
            string before = Resolve(image, "BEFORE");
            if (count == 0)
            {
                Assert.That(before, Is.Empty);
            }
            else
            {
                expected.Next(count);
                int pick = TagDexPromptTags.BatchPickIndex(count, index, 42 ^ salt, TagDexKind.Character, true, 0);
                Assert.That(before, Does.StartWith($"fixture subject {pick}"));
                T2IParamInput fresh = new(fixture.Operator) { TagDexBatchSeed = 42, TagDexBatchIndex = index, WildcardRandom = new(7) };
                Assert.That(Resolve(fresh, "before"), Is.Empty);
                Assert.That(Resolve(fresh, "after"), Is.EqualTo(before));
                T2IParamInput clone = image.Clone();
                clone.WildcardRandom = new(7);
                string second = Resolve(clone, "before");
                Assert.That(Resolve(image, "before"), Is.EqualTo(second));
                expected.Next(count);
                Resolve(image, "other");
                expected.Next(count);
                Assert.That(image.TagDexListOccurrences[First], Is.EqualTo(2));
                Assert.That(image.TagDexListOccurrences[Second], Is.EqualTo(1));
            }
            Assert.That(image.WildcardRandom.Next(), Is.EqualTo(expected.Next()));
        }
    }

    /// <summary>Malformed snapshots cannot become authoritative, including duplicate, partial, and noncanonical data.</summary>
    [TestCase("\"schema\":2", "\"schema\":1")]
    [TestCase("\"complete\":false", "\"complete\":true")]
    [TestCase("\"schema\":1,\"schema\":1", "\"schema\":1")]
    [TestCase("\"members\":[\"fixture\",\"fixture\"]", "\"members\":[\"fixture\"]")]
    [TestCase("\"members\":[1]", "\"members\":[\"fixture\"]")]
    [TestCase("\"slug\":\"Favorite\"", "\"slug\":\"example\"")]
    [TestCase("\"slug\":\"random\"", "\"slug\":\"example\"")]
    [TestCase("\"label\":\"A\\u2028B\"", "\"label\":\"A label\"")]
    public void StrictSnapshotValidation(string invalid, string original)
    {
        TagDexCharacterLists.Snapshot snapshot = new("fixture-revision", [new(First, "example", "A label", ["fixture"])]);
        string json = TagDexCharacterLists.Wire(snapshot).ToString(Formatting.None);
        Assert.That(TagDexCharacterLists.TryParse(json)?.Revision, Is.EqualTo(snapshot.Revision));
        Assert.That(TagDexCharacterLists.TryParse(json.Replace(original, invalid, StringComparison.Ordinal)), Is.Null);
    }

    /// <summary>Resolves a character mode through the production prompt resolver.</summary>
    private static string Resolve(T2IParamInput input, string slug) => TagDexPromptTags.Resolve(slug,
        new() { Input = input, Param = "prompt", RawCurrentTag = $"characters:{slug}" }, TagDexKind.Character);
}
