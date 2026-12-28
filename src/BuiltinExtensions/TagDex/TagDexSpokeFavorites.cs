using Microsoft.AspNetCore.Http;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Core;
using SwarmUI.Utils;
using System.IO;
using System.Net.Http;
using System.Text;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Pulls the hub's Danbooru favorites and named character lists into the spoke's local user.</summary>
internal static class TagDexSpokeFavorites
{
    /// <summary>Hub-only favorites snapshot endpoint.</summary>
    internal const string Route = "/TagDexSpokeFavorites";

    /// <summary>Hub-only named character lists snapshot endpoint.</summary>
    internal const string CharacterListsRoute = "/TagDexSpokeCharacterLists";

    /// <summary>Rejects invalid UTF-8 before validating the snapshot.</summary>
    private static readonly UTF8Encoding SnapshotEncoding = new(false, true);

    /// <summary>Authorizes the existing controller credential for a paired spoke.</summary>
    private static bool Authorize(HttpContext context)
    {
        string authorization = context.Request.Headers.Authorization.FirstOrDefault();
        if (Program.IsSpokeMode || string.IsNullOrWhiteSpace(authorization)
            || Program.Backends?.AllBackends.Values.Any(data => data.AbstractBackend is SwarmSwarmBackend
            { IsReal: true, IsEnabled: true, Settings.RequireSpokeMode: true } backend
                && string.Equals(authorization, backend.Settings.AuthorizationHeader, StringComparison.Ordinal)) != true)
        {
            return false;
        }
        context.Response.Headers.CacheControl = "no-store";
        return true;
    }

    /// <summary>Serves the local user's mirrored favorites array to a paired spoke.</summary>
    internal static IResult Serve(HttpContext context)
    {
        if (!Authorize(context))
        {
            return Results.Unauthorized();
        }
        try
        {
            User user = Program.Sessions.GetUser(SessionHandler.LocalUserID, makeNew: false);
            return Results.Json(TagDexFavorites.Read(user).Where(IsMirrored).ToArray());
        }
        catch (Exception)
        {
            Logs.Warning("[TagDex] Could not read the hub favorites snapshot.");
            return Results.StatusCode(StatusCodes.Status500InternalServerError);
        }
    }

    /// <summary>Serves the local user's complete named snapshot to a paired spoke, or 503 if unavailable.</summary>
    internal static IResult ServeCharacterLists(HttpContext context)
    {
        if (!Authorize(context))
        {
            return Results.Unauthorized();
        }
        try
        {
            User user = Program.Sessions.GetUser(SessionHandler.LocalUserID, makeNew: false);
            TagDexCharacterLists.Snapshot snapshot = TagDexCharacterLists.ReadHub(user);
            if (snapshot is not null)
            {
                return Results.Text(TagDexCharacterLists.Wire(snapshot).ToString(Formatting.None), "application/json", Encoding.UTF8);
            }
        }
        catch (Exception)
        {
            Logs.Warning("[TagDex] Could not read the hub named character lists snapshot.");
        }
        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
    }

    /// <summary>Pulls both snapshots at startup and every three minutes until the spoke shuts down.</summary>
    internal static async Task RunAsync()
    {
        CancellationToken cancel = Program.GlobalProgramCancel;
        using HttpClient client = new(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, PooledConnectionLifetime = TimeSpan.FromMinutes(5) })
        {
            Timeout = TimeSpan.FromSeconds(10)
        };
        using PeriodicTimer timer = new(TimeSpan.FromMinutes(3));
        try
        {
            do
            {
                await PullBothAsync(client, TagDexLocal.SpokeFavoritesHubUrl(), Program.ServerSettings.Network.RequiredAuthorization, cancel);
            }
            while (await timer.WaitForNextTickAsync(cancel));
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
        }
    }

    /// <summary>Pulls both snapshots independently so one failed request does not prevent the other from landing.</summary>
    internal static Task PullBothAsync(HttpClient client, string hubUrl, string authorization, CancellationToken cancel)
    {
        return Task.WhenAll(PullAsync(client, hubUrl, authorization, cancel), PullCharacterListsAsync(client, hubUrl, authorization, cancel));
    }

    /// <summary>Builds an authenticated GET for a validated hub origin.</summary>
    private static HttpRequestMessage CreatePullRequest(string hubUrl, string authorization, string route)
    {
        if (!Uri.TryCreate(hubUrl, UriKind.Absolute, out Uri hub) || (hub.Scheme != "http" && hub.Scheme != "https")
            || hub.UserInfo.Length != 0 || hub.PathAndQuery != "/" || hub.Fragment.Length != 0
            || string.IsNullOrWhiteSpace(authorization) || authorization.Contains('\r') || authorization.Contains('\n'))
        {
            return null;
        }
        HttpRequestMessage request = new(HttpMethod.Get, new Uri(hub, route));
        request.Headers.TryAddWithoutValidation("Authorization", authorization);
        return request;
    }

    /// <summary>Fetches and validates a complete snapshot before replacing the mirrored favorites.</summary>
    internal static async Task PullAsync(HttpClient client, string hubUrl, string authorization, CancellationToken cancel)
    {
        if (!Program.IsSpokeMode || string.IsNullOrWhiteSpace(hubUrl))
        {
            return;
        }
        try
        {
            using HttpRequestMessage request = CreatePullRequest(hubUrl, authorization, Route);
            if (request is null)
            {
                Logs.Warning("[TagDex] Invalid spoke favorites hub URL or authorization. Keeping local favorites.");
                return;
            }
            using HttpResponseMessage response = await client.SendAsync(request, cancel);
            if (!response.IsSuccessStatusCode)
            {
                Logs.Warning($"[TagDex] Hub favorites pull returned HTTP {(int)response.StatusCode}. Keeping local favorites.");
                return;
            }
            JArray snapshot = JArray.Parse(await response.Content.ReadAsStringAsync(cancel));
            HashSet<string> favorites = new(StringComparer.Ordinal);
            foreach (JToken token in snapshot)
            {
                if (token.Type != JTokenType.String || !IsMirrored(token.Value<string>()))
                {
                    throw new JsonException("Invalid hub favorites snapshot.");
                }
                favorites.Add(token.Value<string>());
            }
            cancel.ThrowIfCancellationRequested();
            User user = Program.Sessions.GetUser(SessionHandler.LocalUserID);
            lock (user)
            {
                HashSet<string> current = TagDexFavorites.ReadForWrite(user).Favorites;
                favorites.UnionWith(current.Where(key => !IsMirrored(key)));
                if (!current.SetEquals(favorites))
                {
                    TagDexFavorites.Save(user, favorites);
                }
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception)
        {
            Logs.Warning("[TagDex] Hub favorites pull failed. Keeping local favorites.");
        }
    }

    /// <summary>Validates the entire bounded response before replacing the spoke's named lists.</summary>
    private static async Task PullCharacterListsAsync(HttpClient client, string hubUrl, string authorization, CancellationToken cancel)
    {
        if (!Program.IsSpokeMode || string.IsNullOrWhiteSpace(hubUrl))
        {
            return;
        }
        User user = null;
        try
        {
            user = Program.Sessions.GetUser(SessionHandler.LocalUserID, makeNew: false);
            using HttpRequestMessage request = CreatePullRequest(hubUrl, authorization, CharacterListsRoute);
            if (request is null)
            {
                throw new InvalidOperationException("Invalid spoke hub URL or authorization.");
            }
            // Headers-only completion avoids buffering unbounded responses. The timeout still covers the body.
            using CancellationTokenSource timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(client.Timeout);
            using HttpResponseMessage response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            response.EnsureSuccessStatusCode();
            int maxBytes = TagDexCharacterLists.MaxSnapshotBytes;
            if (response.Content.Headers.ContentLength > maxBytes)
            {
                throw new JsonException("Named character lists snapshot is too large.");
            }
            using Stream stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            using MemoryStream body = new();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = await stream.ReadAsync(buffer.AsMemory(), timeout.Token)) != 0)
            {
                if (body.Length + read > maxBytes)
                {
                    throw new JsonException("Named character lists snapshot is too large.");
                }
                body.Write(buffer, 0, read);
            }
            TagDexCharacterLists.Snapshot snapshot = TagDexCharacterLists.TryParse(SnapshotEncoding.GetString(body.GetBuffer(), 0, (int)body.Length));
            if (snapshot is null)
            {
                throw new JsonException("Invalid named character lists snapshot.");
            }
            timeout.Token.ThrowIfCancellationRequested();
            TagDexCharacterLists.Replace(user ?? Program.Sessions.GetUser(SessionHandler.LocalUserID), snapshot);
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception)
        {
            if (user is not null)
            {
                TagDexCharacterLists.SetPullStale(user, true);
            }
            Logs.Warning("[TagDex] Hub named character lists pull failed. Keeping local lists.");
        }
    }

    /// <summary>Identifies stored keys for the mirrored Danbooru character and artist sources.</summary>
    private static bool IsMirrored(string key)
    {
        int separator = key.IndexOf(':');
        return separator > 0 && separator < key.Length - 1 && TagDexAnimaDex.ModeFor(key[..separator]) is not null;
    }
}
