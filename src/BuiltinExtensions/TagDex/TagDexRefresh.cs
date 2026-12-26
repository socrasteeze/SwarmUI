using Newtonsoft.Json.Linq;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Extends the character CSV without regenerating any installed row.</summary>
public static class TagDexRefresh
{
    /// <summary>Run the tool from the SwarmUI root to share progress with the server.</summary>
    public const string DefaultCache = "tmp/sb168/cache";

    /// <summary>Only this schema is safe to extend.</summary>
    private const string Header = "character,copyright,trigger,core_tags,count,solo_count,url";

    /// <summary>Apply the original cleanup before any load-time overrides.</summary>
    private static readonly string[] Blocked = ["gun", "helmet", "weapon", "headwear"];

    /// <summary>One sustained request per second. Retry temporary failures without logging the query.</summary>
    private static async Task<string> GetAsync(HttpClient client, string url, CancellationToken cancel)
    {
        for (int attempt = 0; ; attempt++)
        {
            TimeSpan delay = TimeSpan.FromSeconds(2 << attempt);
            try
            {
                await Task.Delay(1000, cancel);
                using HttpResponseMessage response = await client.GetAsync(url, cancel);
                if (response.IsSuccessStatusCode)
                {
                    return await response.Content.ReadAsStringAsync(cancel);
                }
                if (response.StatusCode != HttpStatusCode.TooManyRequests && (int)response.StatusCode < 500)
                {
                    throw new InvalidDataException($"Danbooru returned HTTP {(int)response.StatusCode}.");
                }
                System.Net.Http.Headers.RetryConditionHeaderValue retry = response.Headers.RetryAfter;
                TimeSpan? wait = retry?.Delta ?? retry?.Date - DateTimeOffset.UtcNow;
                if (wait > delay)
                {
                    delay = wait.Value;
                }
            }
            catch (Exception ex) when (!cancel.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException)
            {
                // Retry timeouts and interrupted transfers on the same schedule.
            }
            if (attempt >= 6)
            {
                throw new IOException("Danbooru did not respond successfully after seven attempts.");
            }
            await Task.Delay(delay, cancel);
        }
    }

    /// <summary>Cache complete responses by numeric cursor or tag ID. A cold run can span midnight.</summary>
    private static async Task<JToken> ReadAsync(string path, string url, Func<string, Task<string>> fetch)
    {
        if (File.Exists(path))
        {
            using GZipStream gzip = new(File.OpenRead(path), CompressionMode.Decompress);
            using StreamReader reader = new(gzip);
            return JToken.Parse(reader.ReadToEnd());
        }
        string json = await fetch(url);
        JToken data = JToken.Parse(json);
        using MemoryStream buffer = new();
        using (GZipStream gzip = new(buffer, CompressionLevel.Fastest, true))
        {
            gzip.Write(Encoding.UTF8.GetBytes(json));
        }
        TagDexExtension.WriteAtomic(path, buffer.ToArray());
        return data;
    }

    /// <summary>Reject missing fields and embedded line breaks. TagDex reads exactly one record per line.</summary>
    private static string Name(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.IndexOfAny(['\r', '\n']) >= 0)
        {
            throw new InvalidDataException("Invalid tag name.");
        }
        return name;
    }

    /// <summary>Quote only cells containing a delimiter or quote.</summary>
    private static string Quote(string cell)
    {
        return cell.IndexOfAny([',', '"']) < 0 ? cell : "\"" + cell.Replace("\"", "\"\"") + "\"";
    }

    /// <summary>Return a new row or the reason for dropping it. Only solo posts supply appearance features.</summary>
    private static (string Row, bool Male) MakeRow(string name, int count, JToken[] posts, JArray related, HashSet<string> vocabulary)
    {
        Dictionary<string, double> copyrights = [];
        Dictionary<string, double> features = new(StringComparer.OrdinalIgnoreCase);
        double solo = 0;
        double female = 0, male = 0, soloFemale = 0, soloMale = 0;
        foreach (JToken post in posts)
        {
            foreach (string copyright in ((string)post["tag_string_copyright"]).Split(' ', StringSplitOptions.RemoveEmptyEntries))
            {
                copyrights[Name(copyright)] = copyrights.GetValueOrDefault(copyright) + 1;
            }
            string[] general = ((string)post["tag_string_general"]).Split(' ', StringSplitOptions.RemoveEmptyEntries);
            bool girl = general.Contains("1girl"), boy = general.Contains("1boy");
            bool isSolo = general.Contains("solo");
            if (girl && !boy)
            {
                female++;
                if (isSolo)
                {
                    soloFemale++;
                }
            }
            else if (boy && !girl)
            {
                male++;
                if (isSolo)
                {
                    soloMale++;
                }
            }
            if (!isSolo)
            {
                continue;
            }
            solo++;
            foreach (string slug in general.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                string feature = TagDexNames.Humanize(Name(slug));
                features[feature] = features.GetValueOrDefault(feature) + 1;
            }
        }
        // Related-tag frequencies cover all posts when the public post search has no exact matches.
        foreach (JToken item in related)
        {
            string slug = Name((string)item["tag"]["name"]);
            double frequency = (double)item["frequency"];
            if (!double.IsFinite(frequency) || frequency < 0 || frequency > 1)
            {
                throw new InvalidDataException("Invalid tag frequency.");
            }
            if ((int)item["tag"]["category"] == 3)
            {
                copyrights[slug] = frequency;
            }
            else if ((int)item["tag"]["category"] == 0)
            {
                features[TagDexNames.Humanize(slug)] = frequency;
            }
        }
        if (solo >= 5)
        {
            female = soloFemale / solo;
            male = soloMale / solo;
        }
        else if (posts.Length > 0)
        {
            female /= posts.Length;
            male /= posts.Length;
        }
        else
        {
            female = features.GetValueOrDefault("1girl");
            male = features.GetValueOrDefault("1boy");
        }
        if (female < 0.60 || male > 0.15)
        {
            return (null, male >= 0.50 && male > female);
        }
        string series = copyrights.OrderByDescending(pair => pair.Value).FirstOrDefault().Key;
        string trigger = TagDexNames.Humanize(series is null ? name : $"{name}, {series}");
        double fraction = posts.Length == 0 ? features.GetValueOrDefault("solo") : solo / posts.Length;
        int soloCount = (int)Math.Round(fraction * count, MidpointRounding.AwayFromZero);
        // Established lists supply an appearance vocabulary that excludes common poses and backgrounds.
        List<string> tags = features.Where(pair => soloCount >= 10 && pair.Value >= Math.Max(1, solo) * 0.30 && pair.Key is not ("solo" or "1girl" or "1boy")
            && (vocabulary.Count < 1000 || vocabulary.Contains(pair.Key))
            && !Blocked.Any(word => pair.Key.Contains(word, StringComparison.OrdinalIgnoreCase)))
            .OrderByDescending(pair => pair.Value).Select(pair => pair.Key).ToList();
        TagDexOverrides.KeepSmallestSizes(tags);
        string core = string.Join(", ", tags);
        string url = TagDexData.SourceFor(TagDexOverrides.SourceId).PostUrlPrefix + name;
        return ($"{Quote(name)},{Quote(series ?? "")},{Quote(trigger)},{Quote(core)},{count},{soloCount},{Quote(url)}", false);
    }

    /// <summary>Merge a daily tag snapshot into the requested output. Only the in-app download may start without a CSV.</summary>
    public static async Task<(int Kept, int Male, int Unclear)> DownloadAsync(string input, string output, string cache, Func<string, Task<string>> fetch,
        Action<int, int> progress, CancellationToken cancel)
    {
        DateTime today = DateTime.Today;
        string folder = Directory.CreateDirectory(Path.Combine(cache, today.ToString("yyyy-MM-dd"))).FullName;
        using FileStream exclusive = File.Open(Path.Combine(cache, "refresh.lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
        using HttpClient client = new() { BaseAddress = new Uri(TagDexData.SourceFor(TagDexOverrides.SourceId).Url) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("TagDex/1.0 (SwarmUI character metadata refresh; https://github.com/socrasteeze/SwarmUI)");
        fetch ??= url => GetAsync(client, url, cancel);
        HashSet<string> names = new(StringComparer.Ordinal);
        HashSet<string> vocabulary = new(StringComparer.OrdinalIgnoreCase);
        List<(int Count, string Line)> rows = [];
        FileInfo original = new(input);
        bool installed = original.Exists;
        if (installed || input != output)
        {
            using StreamReader reader = new(input, new UTF8Encoding(false, true));
            if (reader.ReadLine() != Header)
            {
                throw new InvalidDataException("Unexpected character CSV header.");
            }
            string[] fields = new string[7];
            StringBuilder buffer = new();
            while (reader.ReadLine() is string line)
            {
                if (TagDexCsv.SplitLine(line, fields, buffer) != 7 || !int.TryParse(fields[4], out int count) || fields[0].Length == 0)
                {
                    throw new InvalidDataException("Invalid character CSV row.");
                }
                names.Add(fields[0]);
                vocabulary.UnionWith(TagDexOverrides.Split(fields[3]));
                rows.Add((count, line));
            }
        }
        List<(int Id, string Name, int Count)> additions = [];
        int cursor = 0, scanned = 0;
        while (true)
        {
            cancel.ThrowIfCancellationRequested();
            // Page keys omit the query. Keep the 20-post listing and filter candidates locally.
            string url = "tags.json?search%5Bcategory%5D=4&search%5Bpost_count%5D=%3E%3D20&limit=1000";
            JArray page = (JArray)await ReadAsync(Path.Combine(folder, $"page-{cursor}.json.gz"),
                cursor == 0 ? url : $"{url}&page=b{cursor}", fetch);
            foreach (JToken tag in page)
            {
                int id = (int)tag["id"], count = (int)tag["post_count"];
                if (id <= 0 || (cursor > 0 && id >= cursor) || (int)tag["category"] != 4)
                {
                    throw new InvalidDataException("Unexpected character tag page.");
                }
                cursor = id;
                string name = Name((string)tag["name"]);
                if (count >= 100 && names.Add(name))
                {
                    additions.Add((id, name, count));
                }
            }
            scanned += page.Count;
            progress(scanned, 0);
            if (page.Count < 1000)
            {
                break;
            }
        }
        int done = 0, kept = 0, male = 0;
        foreach ((int id, string name, int count) in additions)
        {
            cancel.ThrowIfCancellationRequested();
            string file = $"posts-{id}.json.gz";
            string previous = Path.Combine(cache, today.AddDays(-1).ToString("yyyy-MM-dd"), file);
            string path = Path.Combine(folder, file);
            string query = Uri.EscapeDataString(name);
            JArray data = (JArray)await ReadAsync(!File.Exists(path) && File.Exists(previous) ? previous : path,
                "posts.json?limit=200&only=tag_string_character,tag_string_copyright,tag_string_general&tags=" + query, fetch);
            JToken[] matches = data.Where(post => ((string)post["tag_string_character"]).Split(' ').Contains(name)).ToArray();
            JArray related = [];
            if (matches.Length == 0)
            {
                JToken result = await ReadAsync(Path.Combine(folder, $"tag-{id}.json.gz"), "related_tag.json?order=frequency&query=" + query, fetch);
                if ((string)result["query"] != name || (string)result["tag"]?["name"] != name || result["related_tags"] is not JArray tags)
                {
                    throw new InvalidDataException("Unexpected related tag response.");
                }
                related = tags;
            }
            (string row, bool isMale) = MakeRow(name, count, matches, related, vocabulary);
            if (row is not null)
            {
                rows.Add((count, row));
                kept++;
            }
            else if (isMale)
            {
                male++;
            }
            done++;
            if (done % 10 == 0 || done == additions.Count)
            {
                progress(done, additions.Count);
            }
        }
        string temp = $"{output}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (StreamWriter writer = new(temp, false, new UTF8Encoding(false)) { NewLine = "\r\n" })
            {
                writer.WriteLine(Header);
                foreach ((int _, string line) in rows.OrderByDescending(row => row.Count))
                {
                    writer.WriteLine(line);
                }
            }
            cancel.ThrowIfCancellationRequested();
            FileInfo current = new(input);
            if (installed != current.Exists || (installed && (original.Length != current.Length || original.LastWriteTimeUtc != current.LastWriteTimeUtc)))
            {
                throw new IOException("The source CSV changed during refresh.");
            }
            File.Move(temp, output, installed || input != output);
        }
        finally
        {
            File.Delete(temp);
        }
        return (kept, male, done - kept - male);
    }
}
