using LiteDB;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.HttpResults;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Core;
using SwarmUI.Utils;
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Tests read-only hub snapshots and spoke mirroring using an in-memory store and fake HTTP.</summary>
[TestFixture]
[NonParallelizable]
public class TagDexSpokeFavoritesTests
{
    /// <summary>Invented HTTP authorization used by the test hub and spoke.</summary>
    private const string TestAuthorization = "Bearer fixture-controller";

    /// <summary>A complete public snapshot with a test list and a raw character slug.</summary>
    private const string TestCharacterLists = """
        {"schema":1,"complete":true,"revision":"fixture-list-revision","lists":[{"id":"62adfaf4-1fed-4d68-8bfa-306051e2c35c","slug":"fixture-list","label":"Fixture List","members":["sample_subject_(winter)"]}]}
        """;

    /// <summary>Fake remote transport that also captures any attempt to push.</summary>
    private sealed class HubHandler : HttpMessageHandler
    {
        /// <summary>Every outbound request made during the test.</summary>
        public readonly ConcurrentQueue<(HttpMethod Method, string Path, string Authorization)> Requests = new();

        /// <summary>Snapshot body returned to the caller.</summary>
        public string Body = "[]";

        /// <summary>HTTP status returned to the caller.</summary>
        public HttpStatusCode Status = HttpStatusCode.OK;

        /// <summary>Named list response body, independent of the favorites route.</summary>
        public string CharacterListsBody = TestCharacterLists;

        /// <summary>Named list response status, independent of the favorites route.</summary>
        public HttpStatusCode CharacterListsStatus = HttpStatusCode.OK;

        /// <inheritdoc/>
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Enqueue((request.Method, request.RequestUri.AbsolutePath, request.Headers.Authorization?.ToString()));
            if (request.RequestUri.AbsolutePath == TagDexSpokeFavorites.CharacterListsRoute)
            {
                return Task.FromResult(new HttpResponseMessage(CharacterListsStatus) { Content = new StringContent(CharacterListsBody) });
            }
            return Task.FromResult(new HttpResponseMessage(Status) { Content = new StringContent(Body) });
        }
    }

    /// <summary>Either pull can fail while the other commits, and an invalid named snapshot keeps the stored copy.</summary>
    [Test]
    public async Task SpokePullsNamedListsIndependentlyOfFavorites()
    {
        using MemoryStream store = new();
        using LiteDatabase database = new(store);
        SessionHandler savedSessions = Program.Sessions;
        bool savedSpoke = Program.IsSpokeMode;
        try
        {
            SetSpokeMode(true);
            User user = UseLocalUser(database);
            TagDexFavorites.Save(user, ["danbooru_character:old_subject"]);
            HubHandler handler = new() { Status = HttpStatusCode.ServiceUnavailable };
            using HttpClient client = new(handler);
            Assert.That(TagDexCharacterLists.Read(user), Is.Null);

            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(JToken.DeepEquals(TagDexCharacterLists.Wire(TagDexCharacterLists.Read(user)), JObject.Parse(TestCharacterLists)), Is.True);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:old_subject" }));
            Assert.That(TagDexCharacterLists.State(user, false).Stale, Is.False);

            handler.Status = HttpStatusCode.OK;
            handler.Body = "[\"danbooru_character:new_subject\"]";
            handler.CharacterListsStatus = HttpStatusCode.NotFound;
            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:new_subject" }));
            Assert.That(JToken.DeepEquals(TagDexCharacterLists.Wire(TagDexCharacterLists.Read(user)), JObject.Parse(TestCharacterLists)), Is.True);
            Assert.That(TagDexCharacterLists.State(user, false).Stale, Is.True);

            handler.CharacterListsStatus = HttpStatusCode.OK;
            handler.CharacterListsBody = """{"schema":1,"complete":false,"revision":"fixture-partial","lists":[]}""";
            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            handler.CharacterListsBody = new string(' ', TagDexCharacterLists.MaxSnapshotBytes + 1);
            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);

            // A new in-memory session handler has to load the last good copy from the shared test database.
            user = UseLocalUser(database);
            Assert.That(JToken.DeepEquals(TagDexCharacterLists.Wire(TagDexCharacterLists.Read(user)), JObject.Parse(TestCharacterLists)), Is.True);
            handler.CharacterListsBody = """{"schema":1,"complete":true,"revision":"fixture-empty","lists":[]}""";
            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexCharacterLists.Wire(TagDexCharacterLists.Read(user))["lists"], Is.Empty);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:new_subject" }));
            Assert.That(handler.Requests, Has.Count.EqualTo(10));
            Assert.That(handler.Requests, Has.Exactly(5).EqualTo((HttpMethod.Get, TagDexSpokeFavorites.Route, TestAuthorization)));
            Assert.That(handler.Requests, Has.Exactly(5).EqualTo((HttpMethod.Get, TagDexSpokeFavorites.CharacterListsRoute, TestAuthorization)));
        }
        finally
        {
            Program.Sessions = savedSessions;
            SetSpokeMode(savedSpoke);
        }
    }

    /// <summary>Sets the command-line spoke flag for the scope of a test.</summary>
    private static void SetSpokeMode(bool enabled)
    {
        typeof(Program).GetProperty(nameof(Program.IsSpokeMode), BindingFlags.Public | BindingFlags.Static).GetSetMethod(true).Invoke(null, [enabled]);
    }

    /// <summary>Installs a fake local user with generic data backed by the in-memory database.</summary>
    private static User UseLocalUser(LiteDatabase database)
    {
        SessionHandler sessions = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
        sessions.DBLock = new();
        sessions.GenericData = database.GetCollection<SessionHandler.GenericDataStore>("generic_data");
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        user.Data = new() { ID = SessionHandler.LocalUserID };
        user.SessionHandlerSource = sessions;
        user.MayCreateSessions = true;
        sessions.Users = new() { [user.UserID] = user };
        Program.Sessions = sessions;
        return user;
    }

    /// <summary>Both sources are exact mirrors, and a failed pull preserves the last good snapshot.</summary>
    [Test]
    public async Task SpokeReplacesMirroredFavoritesWithoutPushing()
    {
        using MemoryStream store = new();
        using LiteDatabase database = new(store);
        HubHandler handler = new() { Body = "[\"danbooru_character:new_subject\",\"danbooru_artist:new_artist\"]" };
        using HttpClient client = new(handler);
        SessionHandler savedSessions = Program.Sessions;
        bool savedSpoke = Program.IsSpokeMode;
        HttpClient savedClient = Utilities.UtilWebClient;
        string savedFolder = TagDexData.FolderPath;
        DirectoryInfo folder = Directory.CreateTempSubdirectory("tagdex-spoke-");
        try
        {
            SetSpokeMode(true);
            TagDexData.FolderPath = folder.FullName;
            File.WriteAllText(TagDexLocal.ConfigPath, """{"animadex":{"enabled":true,"url":"https://fixture.invalid"}}""");
            Utilities.UtilWebClient = client;
            User user = UseLocalUser(database);
            TagDexFavorites.Save(user, ["danbooru_character:old_subject", "danbooru_artist:old_artist", "e621_character:other_subject"]);
            int revision = TagDexFavorites.Revision;

            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:new_subject", "danbooru_artist:new_artist", "e621_character:other_subject" }));
            Assert.That(TagDexFavorites.CharacterNames(), Is.EquivalentTo(new[] { "new_subject" }));
            Assert.That(TagDexFavorites.Revision, Is.EqualTo(revision + 1));

            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexFavorites.Revision, Is.EqualTo(revision + 1));

            handler.Body = "[\"e621_character:bad_snapshot\"]";
            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            handler.Status = HttpStatusCode.ServiceUnavailable;
            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:new_subject", "danbooru_artist:new_artist", "e621_character:other_subject" }));

            handler.Status = HttpStatusCode.OK;
            handler.Body = "[]";
            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "e621_character:other_subject" }));

            TagDexAnimaDex.PushFavoriteAsync("danbooru_character", "new_subject", true);
            Session session = new() { User = user };
            JObject toggle = await new TagDexExtension().TagDexToggleFavorite(session, "danbooru_character", "new_subject");
            Assert.That(toggle.Value<string>("error"), Does.Contain("managed by the hub"));
            JObject reconcile = await TagDexAnimaDex.ReconcileFavoritesAsync(session, "danbooru_artist");
            Assert.That(reconcile.Value<string>("error"), Does.Contain("managed by the hub"));
            await Task.Delay(250);
            Assert.That(handler.Requests.ToArray(), Is.All.EqualTo((HttpMethod.Get, TagDexSpokeFavorites.Route, TestAuthorization)));
            Assert.That(handler.Requests, Has.Count.EqualTo(5));
        }
        finally
        {
            Utilities.UtilWebClient = savedClient;
            TagDexData.FolderPath = savedFolder;
            Program.Sessions = savedSessions;
            SetSpokeMode(savedSpoke);
            folder.Delete(true);
        }
    }

    /// <summary>A configured hub never polls and does not replace its local favorites.</summary>
    [Test]
    public async Task HubDoesNotPull()
    {
        using MemoryStream store = new();
        using LiteDatabase database = new(store);
        SessionHandler savedSessions = Program.Sessions;
        bool savedSpoke = Program.IsSpokeMode;
        try
        {
            SetSpokeMode(false);
            User user = UseLocalUser(database);
            TagDexFavorites.Save(user, ["danbooru_character:local_subject"]);
            HubHandler handler = new();
            using HttpClient client = new(handler);
            await TagDexSpokeFavorites.PullBothAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
            Assert.That(handler.Requests, Is.Empty);
            Assert.That(TagDexFavorites.Read(user), Is.EquivalentTo(new[] { "danbooru_character:local_subject" }));
        }
        finally
        {
            Program.Sessions = savedSessions;
            SetSpokeMode(savedSpoke);
        }
    }

    /// <summary>The hub snapshot requires the paired backend credential and contains only mirrored sources.</summary>
    [TestCase(true)]
    [TestCase(false)]
    public void HubSnapshotRequiresPairedControllerAuthorization(bool isEnabled)
    {
        using MemoryStream store = new();
        using LiteDatabase database = new(store);
        BackendHandler savedBackends = Program.Backends;
        SessionHandler savedSessions = Program.Sessions;
        bool savedSpoke = Program.IsSpokeMode;
        try
        {
            SetSpokeMode(false);
            User user = UseLocalUser(database);
            TagDexFavorites.Save(user, ["danbooru_character:shared_subject", "danbooru_artist:shared_artist", "e621_character:other_subject"]);
            Program.Backends = (BackendHandler)RuntimeHelpers.GetUninitializedObject(typeof(BackendHandler));
            Program.Backends.AllBackends = new();
            SwarmSwarmBackend.SwarmSwarmBackendSettings settings = new() { RequireSpokeMode = true, AuthorizationHeader = TestAuthorization };
            SwarmSwarmBackend backend = new() { SettingsRaw = settings, IsEnabled = isEnabled };
            Program.Backends.AllBackends[1] = new() { AbstractBackend = backend };
            DefaultHttpContext context = new();
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(401));
            context.Request.Headers.Authorization = "Bearer fixture-unpaired";
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(401));
            context.Request.Headers.Authorization = TestAuthorization;
            Assert.That(((IValueHttpResult)TagDexSpokeFavorites.Serve(context)).Value,
                Is.EquivalentTo(new[] { "danbooru_character:shared_subject", "danbooru_artist:shared_artist" }));
            user.SaveGenericData("tagdex", TagDexCharacterLists.Item, TestCharacterLists);
            context.Response.Headers.CacheControl = "";
            ContentHttpResult lists = (ContentHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context);
            Assert.That(JToken.DeepEquals(JObject.Parse(lists.ResponseContent), JObject.Parse(TestCharacterLists)), Is.True);
            Assert.That(context.Response.Headers.CacheControl.ToString(), Is.EqualTo("no-store"));
            user.SaveGenericData("tagdex", TagDexCharacterLists.Item, "{}");
            UseLocalUser(database);
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(503));
            settings.RequireSpokeMode = false;
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(401));
            settings.RequireSpokeMode = true;
            backend.IsReal = false;
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(401));
            backend.IsReal = true;
            SetSpokeMode(true);
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.ServeCharacterLists(context)).StatusCode, Is.EqualTo(401));
        }
        finally
        {
            Program.Backends = savedBackends;
            Program.Sessions = savedSessions;
            SetSpokeMode(savedSpoke);
        }
    }
}
