using Microsoft.AspNetCore.Http;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Core;
using SwarmUI.Utils;
using System.Net.Http;

namespace SwarmUI.Builtin_TagDexExtension;

/// <summary>Pulls the hub's Danbooru favorites into the spoke's local user.</summary>
internal static class TagDexSpokeFavorites
{
    /// <summary>Hub-only snapshot endpoint.</summary>
    internal const string Route = "/TagDexSpokeFavorites";

    /// <summary>Serves the local user's snapshot using the existing controller credential for a paired spoke.</summary>
    internal static IResult Serve(HttpContext context)
    {
        string authorization = context.Request.Headers.Authorization.FirstOrDefault();
        if (Program.IsSpokeMode || string.IsNullOrWhiteSpace(authorization)
            || Program.Backends?.AllBackends.Values.Any(data => data.AbstractBackend is SwarmSwarmBackend
            { IsReal: true, IsEnabled: true, Settings.RequireSpokeMode: true } backend
                && string.Equals(authorization, backend.Settings.AuthorizationHeader, StringComparison.Ordinal)) != true)
        {
            return Results.Unauthorized();
        }
        context.Response.Headers.CacheControl = "no-store";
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

    /// <summary>Pulls at startup and every three minutes until the spoke shuts down.</summary>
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
                await PullAsync(client, TagDexLocal.SpokeFavoritesHubUrl(), Program.ServerSettings.Network.RequiredAuthorization, cancel);
            }
            while (await timer.WaitForNextTickAsync(cancel));
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
        }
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
            if (!Uri.TryCreate(hubUrl, UriKind.Absolute, out Uri hub) || (hub.Scheme != "http" && hub.Scheme != "https")
                || hub.UserInfo.Length != 0 || hub.PathAndQuery != "/" || hub.Fragment.Length != 0
                || string.IsNullOrWhiteSpace(authorization) || authorization.Contains('\r') || authorization.Contains('\n'))
            {
                Logs.Warning("[TagDex] Invalid spoke favorites hub URL or authorization. Keeping local favorites.");
                return;
            }
            using HttpRequestMessage request = new(HttpMethod.Get, new Uri(hub, Route));
            request.Headers.TryAddWithoutValidation("Authorization", authorization);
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
                HashSet<string> current = TagDexFavorites.Read(user);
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

    /// <summary>Identifies stored keys for the mirrored Danbooru character and artist sources.</summary>
    private static bool IsMirrored(string key)
    {
        int separator = key.IndexOf(':');
        return separator > 0 && separator < key.Length - 1 && TagDexAnimaDex.ModeFor(key[..separator]) is not null;
    }
}
