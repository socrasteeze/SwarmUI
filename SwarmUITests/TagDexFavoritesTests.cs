using System;
using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using LiteDB;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Utils;

namespace SwarmUITests;

/// <summary>Tests two-way TagDex favorite sync.</summary>
[TestFixture]
[NonParallelizable]
public class TagDexFavoritesTests
{
    /// <summary>Captures background requests without contacting AnimaDex.</summary>
    private sealed class FavoriteHandler : HttpMessageHandler
    {
        /// <summary>Requests in arrival order.</summary>
        public readonly Channel<(HttpMethod Method, string Path, JObject Body)> Requests = Channel.CreateUnbounded<(HttpMethod, string, JObject)>();

        /// <inheritdoc/>
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            JObject body = JObject.Parse(await request.Content.ReadAsStringAsync(cancellationToken));
            Requests.Writer.TryWrite((request.Method, request.RequestUri.AbsolutePath, body));
            return new HttpResponseMessage();
        }
    }

    /// <summary>Both local toggles relay their new state. Both inbound routes persist it without echoing.</summary>
    [TestCase("danbooru_character", "characters")]
    [TestCase("danbooru_artist", "artists")]
    public static async Task FavoriteSyncRelaysOnlyLocalChanges(string source, string mode)
    {
        const string name = "test_slug";
        using MemoryStream storage = new();
        using LiteDatabase database = new(storage);
        SessionHandler handler = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
        handler.DBLock = new();
        handler.GenericData = database.GetCollection<SessionHandler.GenericDataStore>("generic_data");
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        user.Data = new() { ID = "favorite-test" };
        user.SessionHandlerSource = handler;
        user.MayCreateSessions = true;
        Session session = new() { User = user, Persist = false };
        TagDexExtension api = new();
        FavoriteHandler capture = new();
        using HttpClient client = new(capture);
        HttpClient oldClient = Utilities.UtilWebClient;
        string oldFolder = TagDexData.FolderPath;
        ConcurrentDictionary<string, TagDexList> oldLoaded = TagDexData.Loaded;
        DirectoryInfo folder = Directory.CreateTempSubdirectory();
        try
        {
            Utilities.UtilWebClient = client;
            TagDexData.FolderPath = folder.FullName;
            TagDexData.Loaded = new()
            {
                [source] = new() { ByName = new Dictionary<string, int> { [name] = 0 }.ToFrozenDictionary() }
            };
            File.WriteAllText(TagDexData.PathFor(TagDexData.SourceFor(source)), "");
            File.WriteAllText(TagDexLocal.ConfigPath, """{"animadex":{"enabled":true,"url":"https://example.invalid"}}""");

            foreach (bool state in new[] { true, false })
            {
                JObject result = await api.TagDexToggleFavorite(session, source, name);
                Assert.That((bool)result["favorited"], Is.EqualTo(state));
                (HttpMethod method, string path, JObject body) = await capture.Requests.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));
                Assert.That(method, Is.EqualTo(HttpMethod.Post));
                Assert.That(path, Is.EqualTo("/api/dev/favorite"));
                Assert.That((string)body["mode"], Is.EqualTo(mode));
                Assert.That((string)body["slug"], Is.EqualTo(name));
                Assert.That(body["favorited"]?.Type, Is.EqualTo(JTokenType.Boolean));
                Assert.That((bool)body["favorited"], Is.EqualTo(state));
            }
            // Replay each update to catch accidental toggles on retries.
            foreach (bool state in new[] { true, true, false, false })
            {
                await api.TagDexSetFavorite(session, source, name, state, syncBack: false);
                Assert.That(TagDexFavorites.For(session).Contains($"{source}:{name}"), Is.EqualTo(state));
            }
            foreach (bool state in new[] { true, true, false, false })
            {
                await api.TagDexToggleFavorite(session, source, name, state.ToString(), syncBack: false);
                Assert.That(TagDexFavorites.For(session).Contains($"{source}:{name}"), Is.EqualTo(state));
            }
            await Task.Delay(250);
            Assert.That(capture.Requests.Reader.TryPeek(out _), Is.False, "Inbound favorites echoed to AnimaDex.");
        }
        finally
        {
            Utilities.UtilWebClient = oldClient;
            TagDexData.Loaded = oldLoaded;
            TagDexData.FolderPath = oldFolder;
            folder.Delete(true);
        }
    }
}
