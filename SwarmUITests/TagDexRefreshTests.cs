using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_TagDexExtension;
using System;
using System.IO;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Exercises character refreshes without network access or the live catalogue.</summary>
[TestFixture]
public class TagDexRefreshTests
{
    /// <summary>The character download schema.</summary>
    private const string Header = "character,copyright,trigger,core_tags,count,solo_count,url\r\n";

    /// <summary>Preserves deliberately noncanonical quoting and the original metadata.</summary>
    private const string Existing = "\"fixture_old\",\"fixture_series\",\"unchanged trigger\",\"unchanged tags\",\"500\",\"321\",\"https://example.invalid/original\"";

    /// <summary>Returns a short final tag page and deterministic post metadata.</summary>
    private static Task<string> Fetch(string url)
    {
        if (url.Contains("posts.json", StringComparison.Ordinal))
        {
            Assert.That(url, Does.EndWith("tags=fixture_new"));
            return Task.FromResult(new JArray(Enumerable.Range(0, 200).Select(i => new JObject
            {
                ["tag_string_character"] = "fixture_new",
                ["tag_string_copyright"] = "fixture_series",
                ["tag_string_general"] = i < 150
                    ? "solo 1girl silver_hair SILVER_HAIR handGUN battle_HELMET WEAPON_case ceremonial_HEADWEAR large_wings small_wings huge_breasts flat_chest"
                    : "1boy group_pose"
            })).ToString());
        }
        Assert.That(Uri.UnescapeDataString(url), Does.Contain("tags.json?search[category]=4&search[post_count]=>=20&limit=1000"));
        return Task.FromResult(new JArray
        {
            new JObject { ["id"] = 14, ["name"] = "fixture_low", ["category"] = 4, ["post_count"] = 20 },
            new JObject { ["id"] = 13, ["name"] = "fixture_below", ["category"] = 4, ["post_count"] = 99 },
            new JObject { ["id"] = 12, ["name"] = "fixture_new", ["category"] = 4, ["post_count"] = 800 },
            new JObject { ["id"] = 11, ["name"] = "fixture_old", ["category"] = 4, ["post_count"] = 9999 }
        }.ToString());
    }

    /// <summary>Both CLI output and the route's in-place path retain original rows and clean new rows.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public async Task DownloadMergesWithoutChangingExistingRows(bool inPlace)
    {
        string root = Directory.CreateTempSubdirectory("tagdex-refresh-").FullName;
        try
        {
            string input = Path.Combine(root, "input.csv");
            string output = inPlace ? input : Path.Combine(root, "output.csv");
            string original = Header + Existing + "\r\n";
            File.WriteAllText(input, original, new UTF8Encoding(false));
            (int Kept, int Male, int Unclear) result = await TagDexRefresh.DownloadAsync(input, output,
                Path.Combine(root, "cache"), Fetch, (_, _) => { }, CancellationToken.None);
            Assert.That(result, Is.EqualTo((1, 0, 0)));

            byte[] bytes = File.ReadAllBytes(output);
            string text = Encoding.UTF8.GetString(bytes);
            string[] lines = text.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            Assert.That(bytes.Take(3), Is.Not.EqualTo(new byte[] { 0xEF, 0xBB, 0xBF }));
            Assert.That(text.Replace("\r\n", ""), Does.Not.Contain("\n").And.Not.Contain("\r"));
            Assert.That(text, Does.EndWith("\r\n"));
            Assert.That(lines, Has.Length.EqualTo(3));
            Assert.That(lines[0], Is.EqualTo(Header.TrimEnd('\r', '\n')));
            Assert.That(lines[2], Is.EqualTo(Existing));
            string[] row = new string[7];
            Assert.That(TagDexCsv.SplitLine(lines[1], row, new StringBuilder()), Is.EqualTo(7));
            Assert.That(row[0], Is.EqualTo("fixture_new"));
            Assert.That(row[1], Is.EqualTo("fixture_series"));
            Assert.That(row[2], Is.EqualTo("fixture new, fixture series"));
            Assert.That(row[4], Is.EqualTo("800"));
            Assert.That(row[5], Is.EqualTo("600"));
            Assert.That(row[6], Is.EqualTo("https://danbooru.donmai.us/posts?tags=fixture_new"));
            Assert.That(row[3].Split(", ").Select(tag => tag.ToLowerInvariant()),
                Is.EquivalentTo(new[] { "silver hair", "small wings", "flat chest" }));
            if (!inPlace)
            {
                Assert.That(File.ReadAllText(input), Is.EqualTo(original));
            }
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    /// <summary>Use only exact matches and switch from all posts to solo at five solo samples.</summary>
    [TestCase(12, 3, 5, 4, 1, 0, 0)]
    [TestCase(12, 4, 0, 0, 0, 0, 1)]
    [TestCase(11, 0, 0, 0, 0, 0, 1)]
    [TestCase(10, 10, 0, 0, 0, 0, 1)]
    [TestCase(0, 10, 0, 0, 0, 1, 0)]
    [TestCase(17, 3, 0, 5, 0, 1, 0)]
    [TestCase(0, 0, 0, 0, 0, 0, 1)]
    public async Task FilterMatchingPosts(int girls, int boys, int both, int solo, int kept, int male, int unclear)
    {
        string root = Directory.CreateTempSubdirectory("tagdex-filter-").FullName;
        try
        {
            string input = Path.Combine(root, "input.csv");
            File.WriteAllText(input, Header + Existing + "\r\n");
            Task<string> FetchPosts(string url)
            {
                if (url.Contains("tags.json"))
                {
                    return Task.FromResult("""[{"id":12,"name":"fixture_new","category":4,"post_count":100}]""");
                }
                Assert.That(url, Does.EndWith("tags=fixture_new"));
                JArray posts = new();
                for (int i = 0; i < 20; i++)
                {
                    string tags = i < boys ? "1boy" : i < boys + girls ? "1girl" : i < boys + girls + both ? "1girl 1boy" : "pose";
                    posts.Add(new JObject
                    {
                        ["tag_string_character"] = "fixture_other fixture_new",
                        ["tag_string_copyright"] = "fixture_series",
                        ["tag_string_general"] = i < solo ? "solo " + tags : tags
                    });
                }
                posts.Add(new JObject { ["tag_string_character"] = "fixture_newer", ["tag_string_copyright"] = "", ["tag_string_general"] = "solo 1boy" });
                return Task.FromResult(posts.ToString());
            }
            (int Kept, int Male, int Unclear) result = await TagDexRefresh.DownloadAsync(input, input, root, FetchPosts, (_, _) => { }, CancellationToken.None);
            Assert.That(result, Is.EqualTo((kept, male, unclear)));
            string[] lines = File.ReadAllLines(input);
            Assert.That(lines, Has.Length.EqualTo(2 + kept));
            Assert.That(lines[1], Is.EqualTo(Existing));
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    /// <summary>Search aliases must not leak an unrelated character's features into the CSV.</summary>
    [TestCase("1girl", 0, 0.6, 1, 0, 0)]
    [TestCase("1girl", 0, 0.59, 0, 0, 1)]
    [TestCase("1boy", 0, 0.5, 0, 1, 0)]
    [TestCase("1girl", 3, 1.0, 0, 0, 1)]
    public async Task UnmatchedPostsUseRelatedTags(string tag, int category, double frequency, int kept, int male, int unclear)
    {
        string root = Directory.CreateTempSubdirectory("tagdex-related-").FullName;
        try
        {
            string input = Path.Combine(root, "input.csv");
            File.WriteAllText(input, Header + Existing + "\r\n");
            async Task<string> FetchAlias(string url)
            {
                if (url.Contains("related_tag.json"))
                {
                    return $$$"""
                        {"query":"fixture_new","tag":{"name":"fixture_new"},"related_tags":[
                            {"tag":{"name":"{{{tag}}}","category":{{{category}}}},"frequency":{{{frequency}}}},
                            {"tag":{"name":"fixture_series","category":3},"frequency":1},
                            {"tag":{"name":"solo","category":0},"frequency":0.25},
                            {"tag":{"name":"green_eyes","category":0},"frequency":0.5},
                            {"tag":{"name":"helmet","category":0},"frequency":0.6}]}
                        """;
                }
                string json = await Fetch(url);
                return url.Contains("posts.json") ? json.Replace("fixture_new", "fixture_other").Replace("1girl", "1boy") : json;
            }
            (int Kept, int Male, int Unclear) result = await TagDexRefresh.DownloadAsync(input, input, root, FetchAlias, (_, _) => { }, CancellationToken.None);
            Assert.That(result, Is.EqualTo((kept, male, unclear)));
            string[] lines = File.ReadAllLines(input);
            Assert.That(lines, Has.Length.EqualTo(2 + kept));
            if (kept == 1)
            {
                Assert.That(lines[1], Does.Contain(",green eyes,800,200,"));
            }
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    /// <summary>A post metadata fetch failure must leave the published file byte-identical.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public void FailedFetchPreservesPublishedFile(bool inPlace)
    {
        string root = Directory.CreateTempSubdirectory("tagdex-refresh-").FullName;
        try
        {
            string input = Path.Combine(root, "input.csv");
            string output = inPlace ? input : Path.Combine(root, "output.csv");
            byte[] original = Encoding.UTF8.GetBytes(Header + Existing + "\r\n");
            File.WriteAllBytes(input, original);
            File.WriteAllBytes(output, original);
            // Fail after the tag listing succeeds.
            Task<string> FailPosts(string url)
            {
                return url.Contains("posts.json", StringComparison.Ordinal)
                    ? Task.FromException<string>(new IOException("Fixture fetch failure")) : Fetch(url);
            }
            Assert.ThrowsAsync<IOException>(() => TagDexRefresh.DownloadAsync(input, output,
                Path.Combine(root, "cache"), FailPosts, (_, _) => { }, CancellationToken.None));
            Assert.That(File.ReadAllBytes(output), Is.EqualTo(original));
            Assert.That(File.ReadAllBytes(input), Is.EqualTo(original));
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    /// <summary>Exercise the actual WebSocket handler with a warm, isolated cache.</summary>
    [Test, NonParallelizable]
    public async Task CharacterDownloadUsesDanbooruApi()
    {
        string source = TagDexOverrides.SourceId;
        TagDexSource dataset = TagDexData.SourceFor(source);
        Assert.That(dataset.Url, Is.EqualTo("https://danbooru.donmai.us/tags.json"));
        string folder = TagDexData.FolderPath, thumbs = TagDexData.ThumbsPath;
        string root = Directory.CreateTempSubdirectory("tagdex-route-").FullName;
        try
        {
            TagDexData.FolderPath = root;
            TagDexData.ThumbsPath = Path.Combine(root, "thumbs");
            string csv = TagDexData.PathFor(dataset);
            File.WriteAllText(csv, Header + Existing + "\r\n");
            TagDexExtension extension = new() { RefreshCache = Path.Combine(root, "cache") };
            string expected = Path.Combine(root, "expected.csv");
            await TagDexRefresh.DownloadAsync(csv, expected, extension.RefreshCache, Fetch, (_, _) => { }, CancellationToken.None);
            using MemoryStream stream = new();
            using WebSocket socket = WebSocket.CreateFromStream(stream, true, null, Timeout.InfiniteTimeSpan);
            await extension.TagDexDownloadSource(null, socket, source);
            Assert.That(File.ReadAllBytes(csv), Is.EqualTo(File.ReadAllBytes(expected)));
            Assert.That(TagDexData.Loaded[source].TotalRowsInFile, Is.EqualTo(2));
            Assert.That(Encoding.UTF8.GetString(stream.ToArray()), Does.Contain("refreshing").And.Contain("success"));
        }
        finally
        {
            TagDexData.Unload(source);
            TagDexData.InvalidateThumbs(source);
            TagDexData.FolderPath = folder;
            TagDexData.ThumbsPath = thumbs;
            Directory.Delete(root, true);
        }
    }
}
