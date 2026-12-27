using LiteDB;
using Microsoft.AspNetCore.Http;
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

    /// <summary>Fake remote transport that also captures any attempt to push.</summary>
    private sealed class HubHandler : HttpMessageHandler
    {
        /// <summary>Every outbound request made during the test.</summary>
        public readonly ConcurrentQueue<(HttpMethod Method, string Path, string Authorization)> Requests = new();

        /// <summary>Snapshot body returned to the caller.</summary>
        public string Body = "[]";

        /// <summary>HTTP status returned to the caller.</summary>
        public HttpStatusCode Status = HttpStatusCode.OK;

        /// <inheritdoc/>
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Enqueue((request.Method, request.RequestUri.AbsolutePath, request.Headers.Authorization?.ToString()));
            return Task.FromResult(new HttpResponseMessage(Status) { Content = new StringContent(Body) });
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
            await TagDexSpokeFavorites.PullAsync(client, "https://fixture.invalid", TestAuthorization, CancellationToken.None);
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
    [Test]
    public void HubSnapshotRequiresPairedControllerAuthorization()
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
            Program.Backends.AllBackends[1] = new() { AbstractBackend = new SwarmSwarmBackend { SettingsRaw = settings } };
            DefaultHttpContext context = new();
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            context.Request.Headers.Authorization = "Bearer fixture-unpaired";
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
            context.Request.Headers.Authorization = TestAuthorization;
            Assert.That(((IValueHttpResult)TagDexSpokeFavorites.Serve(context)).Value,
                Is.EquivalentTo(new[] { "danbooru_character:shared_subject", "danbooru_artist:shared_artist" }));
            settings.RequireSpokeMode = false;
            Assert.That(((IStatusCodeHttpResult)TagDexSpokeFavorites.Serve(context)).StatusCode, Is.EqualTo(401));
        }
        finally
        {
            Program.Backends = savedBackends;
            Program.Sessions = savedSessions;
            SetSpokeMode(savedSpoke);
        }
    }
}
