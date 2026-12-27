using FreneticUtilities.FreneticExtensions;
using FreneticUtilities.FreneticToolkit;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Builtin_GridGeneratorExtension;
using SwarmUI.Core;
using SwarmUI.Utils;
using SwarmUI.WebAPI;
using System.IO;
using System.Net.WebSockets;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_MobileEnhancementsExtension;

/// <summary>Fork-owned extension that adds mobile-friendly UX and Progressive Web App (PWA) support to SwarmUI.
/// Most behavior stays in this extension; documented core API couplings support the standalone client.</summary>
public class MobileEnhancementsExtension : Extension
{
    /// <summary>Browser theme / PWA status-bar color, matched to the modern_dark background (<c>--background: #161616</c>).</summary>
    public static string ThemeColor = "#161616";

    /// <summary>Requests the default iOS status bar so the system reserves its space above the installed app.</summary>
    public static string StatusBarStyle = "default";

    /// <summary>Query key and value that select the Classic variant of the web manifest. See <see cref="ServeManifest"/>.</summary>
    public static string ManifestUiKey = "ui", ClassicUiValue = "classic";

    /// <summary>Where a home-screen app installed from the Classic UI opens. The genpage's own route rather than
    /// <c>/</c>: an install captures <c>start_url</c> verbatim and never re-resolves it, so pointing at <c>/</c> would
    /// spend a redirect on every cold start.</summary>
    public static string ClassicStartUrl = "/Text2Image";

    /// <summary>Per-user guard against repeatedly materializing a full autocomplete response.</summary>
    public static SimpleRateLimiter<string> SimpleAutocompleteRateLimiter = new(12, TimeSpan.FromMinutes(1));

    /// <inheritdoc/>
    public override void OnInit()
    {
        ScriptFiles.Add("Assets/busy_indicator.js");
        ScriptFiles.Add("Assets/mobile_core.js");
        ScriptFiles.Add("Assets/mobile_thumbnails.js");
        ScriptFiles.Add("Assets/mobile_fullview_touch.js");
        ScriptFiles.Add("Assets/mobile_network.js");
        ScriptFiles.Add("Assets/mobile_share.js");
        StyleSheetFiles.Add("Assets/mobile.css");
        OtherAssets.Add("Assets/offline.html");
        OtherAssets.Add("Assets/icons/icon-192.png");
        OtherAssets.Add("Assets/icons/icon-512.png");
        OtherAssets.Add("Assets/icons/icon-maskable-512.png");
        OtherAssets.Add("Assets/icons/apple-touch-icon-180.png");
        // Theme stylesheets go in OtherAssets, NOT StyleSheetFiles - StyleSheetFiles would inject this on every
        // page regardless of which theme the user picked. Registered here in OnInit because WebServer.PreInit()
        // (which calls RegisteredThemes.Clear()) runs after OnPreInit but before OnInit.
        OtherAssets.Add("Assets/theme_mobile.css");
        // Layers the fork's touch/QoL overrides on top of the stock Modern Dark stack. modern.css supplies
        // structure plus derived variables but not the palette - modern_dark.css must stay in the list or
        // --background / --emphasis / --button-background resolve to nothing. That's why this uses the raw
        // ThemeData overload rather than the single-path extension convenience overload, which can only emit
        // one stylesheet. The theme file loads last of the three, so it wins the cascade against site.css,
        // genpage.css and modern.css at equal specificity without needing !important.
        Program.Web.RegisterTheme(new("mobile_dark", "Mobile Dark (Fork)",
            ["/css/themes/modern.css", "/css/themes/modern_dark.css", $"/ExtensionFile/{ExtensionName}/Assets/theme_mobile.css"], true));
        // Standalone mobile client ("/simple") assets. index.html is deliberately NOT registered - it is only
        // ever served by ServeMobileClient, which performs the auth check and template substitutions.
        OtherAssets.Add("Assets/m/m.css");
        // Device diagnostic page. No harness can reproduce a real iOS safe-area inset or standalone launch
        // context, so this is the only way to get real numbers off the target device - see the file header.
        OtherAssets.Add("Assets/m/_diag.html");
        OtherAssets.Add("Assets/m/m_state.js");
        OtherAssets.Add("Assets/m/m_gen.js");
        OtherAssets.Add("Assets/m/m_ui.js");
        OtherAssets.Add("Assets/m/m_autocomplete.js");
        // Prompt Coach (docs/SimplePromptCoach-Plan.md). Registered here so it is fetchable at
        // /ExtensionFile/MobileEnhancementsExtension/Assets/m/m_coach.js; index.html is what actually orders
        // it into the page (after TagDex, before m_create.js). Coach's prompt-header pill was replaced by
        // Prompt Enhance; Coach itself remains under More.
        OtherAssets.Add("Assets/m/m_coach.js");
        // Prompt Enhance for /simple (m_enhance.js). Same API as the desktop PromptEnhance extension;
        // MobileEnhancements only owns the /simple chrome that calls it.
        OtherAssets.Add("Assets/m/m_enhance.js");
        OtherAssets.Add("Assets/m/m_image_edit.js");
        // Server-backed folder browser for /simple start/end frame + prompt-image attach.
        OtherAssets.Add("Assets/m/m_image_browser.js");
        OtherAssets.Add("Assets/m/m_frame_prep.js");
        OtherAssets.Add("Assets/m/m_controlnet.js");
        OtherAssets.Add("Assets/m/m_create.js");
        OtherAssets.Add("Assets/m/m_presets.js");
        OtherAssets.Add("Assets/m/m_grid.js");
        OtherAssets.Add("Assets/m/m_images.js");
        OtherAssets.Add("Assets/m/m_models.js");
        OtherAssets.Add("Assets/m/m_app.js");
        API.RegisterAPICall(GetMyGenerationStatus, false, Permissions.FundamentalGenerateTabAccess);
        API.RegisterAPICall(WatchMyGenerationWS, false, Permissions.FundamentalGenerateTabAccess);
        API.RegisterAPICall(InterruptMyGeneration, true, Permissions.BasicImageGeneration);
        API.RegisterAPICall(GetGenerationJobMachines, false, Permissions.BasicImageGeneration);
        API.RegisterAPICall(SetGenerationJobMachines, true, Permissions.BasicImageGeneration);
        API.RegisterAPICall(GetSimpleAutocompletions, false, Permissions.FundamentalGenerateTabAccess);
        API.RegisterAPICall(SimpleImageBrowserAPI.ListSimpleImageFolder, false, SimpleImageBrowserAPI.BrowsePermission);
        API.RegisterAPICall(SimpleImageBrowserAPI.ReadSimpleImage, false, SimpleImageBrowserAPI.BrowsePermission);
        API.RegisterAPICall(SimpleControlNetAPI.GetSimpleControlNetCapabilities, false, Permissions.ParamControlNet);
    }

    /// <summary>Returns the caller's remaining image count and active generation requests.</summary>
    [API.APIDescription("List the caller's active generation and grid jobs with the remaining image total. Count is the number of jobs. Percent values represent the latest workflow in a job and are null when unknown.",
        """
            "count": 1,
            "remaining": 100,
            "planning": false,
            "jobs": [{ "job_id": "<id>", "request_id": "<id>", "kind": "generation", "phase": "running", "percent": 42, "current_percent": 60, "step": 12, "total_steps": 20 }]
        """)]
    public Task<JObject> GetMyGenerationStatus(Session session,
        [API.APIParameter("Optional forwarding correlation ID. Limits lookup to the calling session.")] string forwarded_request_id = "")
    {
        IEnumerable<Session> sessions = string.IsNullOrEmpty(forwarded_request_id) ? session.User.CurrentSessions.Values : [session];
        JArray jobs = [];
        long remaining = 0;
        bool planning = false;
        string[] available = null;
        foreach (Session ownedSession in sessions)
        {
            foreach (Session.GenClaim claim in ownedSession.Claims.Values)
            {
                if (claim.JobId is null || (!string.IsNullOrEmpty(forwarded_request_id) && Volatile.Read(ref claim.ForwardedRequestId) != forwarded_request_id))
                {
                    continue;
                }
                if (available is null && claim.JobMachines is not null && string.IsNullOrEmpty(forwarded_request_id)
                    && session.User.HasPermission(Permissions.BasicImageGeneration))
                {
                    available = GenerationJobMachines.Machines(Program.Backends.EnumerateT2IBackends, availableOnly: true);
                }
                jobs.Add(DescribeGeneration(claim, available));
                // WaitingGenerations includes LiveGens, and both count workflows. The image tally
                // includes queued and running outputs once, even when a workflow produces several images.
                long pending = Interlocked.Read(ref claim.RemainingImages);
                if (pending < 0)
                {
                    planning = true;
                }
                else
                {
                    remaining += pending;
                }
            }
        }
        return Task.FromResult(new JObject() { ["count"] = jobs.Count, ["remaining"] = remaining, ["planning"] = planning, ["jobs"] = jobs });
    }

    /// <summary>Serializes the job phase and scalar progress used by status polling and watch snapshots.</summary>
    private static JObject DescribeGeneration(Session.GenClaim claim, string[] availableMachines = null)
    {
        bool running = Volatile.Read(ref claim.LiveGens) > 0;
        Session.GenClaim.JobProgress progress = running ? claim.Progress : null;
        string phase = claim.ShouldCancel ? "canceling" : claim.IsFinalizing ? "finalizing"
            : progress?.IsLoading == true ? "loading" : running ? "running" : "queued";
        long requestId = Interlocked.Read(ref claim.RequestId);
        JObject job = new()
        {
            ["job_id"] = claim.JobId,
            ["request_id"] = requestId == 0 ? null : $"{requestId}",
            ["kind"] = claim.JobKind,
            ["phase"] = phase,
            ["percent"] = progress?.Percent,
            ["current_percent"] = progress?.CurrentPercent,
            ["step"] = progress?.Step,
            ["total_steps"] = progress?.TotalSteps
        };
        if (availableMachines is not null && claim.JobMachines is GenerationJobMachines selection)
        {
            AddMachineFields(job, selection, availableMachines);
        }
        return job;
    }

    /// <summary>Writes routing for queued work. A null allowed set means Automatic.</summary>
    private static void AddMachineFields(JObject job, GenerationJobMachines selection, string[] available)
    {
        job["allowed_machines"] = selection.Allowed is null ? JValue.CreateNull() : new JArray(selection.Allowed.Order(StringComparer.Ordinal));
        job["available_machines"] = new JArray(available);
    }

    /// <summary>Lists this user's tracked generation jobs that can still be routed.</summary>
    private static IEnumerable<Session.GenClaim> ActiveMachineJobs(Session session)
        => session.User.CurrentSessions.Values.SelectMany(owned => owned.Claims.Values)
            .Where(claim => claim.JobMachines is not null && !claim.ShouldCancel && !claim.IsFinalizing);

    /// <summary>Serializes the machine settings for one job.</summary>
    private static JObject DescribeJobMachines(Session.GenClaim claim, GenerationJobMachines selection, string[] available)
    {
        JObject job = new() { ["job_id"] = claim.JobId, ["kind"] = claim.JobKind };
        AddMachineFields(job, selection, available);
        return job;
    }

    /// <summary>Returns the allowed and available generation machines for the caller's active jobs.</summary>
    [API.APIDescription("List routing for the caller's active jobs. A null allowed_machines set means Automatic. Available machines have enabled, running workers.",
        """
            "jobs": [{ "job_id": "<id>", "kind": "grid", "allowed_machines": ["spoke:7"], "available_machines": ["hub", "spoke:7"] }]
        """)]
    public Task<JObject> GetGenerationJobMachines(Session session,
        [API.APIParameter("An active job ID. Omit it to list jobs across your sessions.")] string job_id = "")
    {
        string[] available = GenerationJobMachines.Machines(Program.Backends.EnumerateT2IBackends, availableOnly: true);
        JArray jobs = new(ActiveMachineJobs(session).Where(claim => string.IsNullOrEmpty(job_id) || claim.JobId == job_id)
            .Select(claim => DescribeJobMachines(claim, claim.JobMachines, available)));
        if (!string.IsNullOrEmpty(job_id) && jobs.Count == 0)
        {
            return Task.FromResult(Utilities.ErrorObj("Generation job is unknown or finished.", "generation_job_unavailable"));
        }
        return Task.FromResult(new JObject() { ["jobs"] = jobs });
    }

    /// <summary>Changes which machines can receive this job's remaining workflows.</summary>
    [API.APIDescription("Change queued routing for the caller's active job. Running workflows keep their assigned backend.",
        """
            "success": true, "job": { "job_id": "<id>", "kind": "grid", "allowed_machines": ["hub", "spoke:7"], "available_machines": ["hub", "spoke:7"] }
        """)]
    public Task<JObject> SetGenerationJobMachines(Session session,
        [API.APIParameter("An active job ID from GetGenerationJobMachines.")] string job_id,
        [API.APIParameter("Machine identities: hub, spoke:<parent backend ID>, or a numeric backend ID as a string.")] string[] machines,
        [API.APIParameter("replace, add, or remove. Removing from Automatic starts with all configured machines.")] string mode = "replace")
    {
        Session.GenClaim claim = ActiveMachineJobs(session).FirstOrDefault(candidate => candidate.JobId == job_id);
        if (claim is null)
        {
            return Task.FromResult(Utilities.ErrorObj("Generation job is unknown or finished.", "generation_job_unavailable"));
        }
        if (mode is not ("replace" or "add" or "remove") || machines is null || machines.Length == 0)
        {
            return Task.FromResult(Utilities.ErrorObj("Supply at least one machine and a mode of replace, add, or remove.", "invalid_machine_update"));
        }
        BackendHandler handler = Program.Backends;
        BackendHandler.T2IBackendData[] backends = [.. handler.EnumerateT2IBackends];
        string[] known = GenerationJobMachines.Machines(backends, availableOnly: false);
        HashSet<string> valid = [.. known, .. backends.Select(backend => $"{backend.ID}")];
        if (machines.Any(machine => !valid.Contains(machine)))
        {
            return Task.FromResult(Utilities.ErrorObj("One or more machine identities are unknown.", "unknown_generation_machine"));
        }
        string error = claim.UpdateJobMachines(mode, machines, known, out GenerationJobMachines selection);
        if (error is not null)
        {
            return Task.FromResult(Utilities.ErrorObj(error, selection is null ? "generation_job_unavailable" : "invalid_machine_update"));
        }
        handler.CheckBackendsSignal.Set();
        string[] available = GenerationJobMachines.Machines(backends, availableOnly: true);
        return Task.FromResult(new JObject() { ["success"] = true, ["job"] = DescribeJobMachines(claim, selection, available) });
    }

    /// <summary>Observes a caller-owned generation claim without changing it or attaching to its original session.</summary>
    [API.APIDescription("Watch one active hub job. The first frame is a snapshot with job status and available tile previews. Later frames contain changed tiles, active tile IDs, and an increasing sequence for changes. An idle heartbeat repeats the sequence. Close the socket when the terminal frame sets complete.",
        """
            "job_id": "<id>", "snapshot": true, "sequence": 3,
            "job": { "job_id": "<id>", "kind": "generation", "phase": "running", "percent": 42 },
            "active_tiles": ["0"], "gen_progress": [{ "tile_id": "0", "batch_index": "0", "overall_percent": 0.42 }]
        """)]
    public async Task<JObject> WatchMyGenerationWS(HttpContext context, WebSocket socket, Session session,
        [API.APIParameter("Active job ID from GetMyGenerationStatus.")] string job_id)
    {
        if (!Guid.TryParseExact(job_id, "N", out _))
        {
            return Utilities.ErrorObj("Supply a valid generation job ID.", "invalid_generation_job");
        }
        Session.GenClaim claim = session.User.CurrentSessions.Values.SelectMany(owned => owned.Claims.Values)
            .FirstOrDefault(candidate => candidate.JobId == job_id && candidate.Preview is not null);
        if (claim is null)
        {
            return new JObject() { ["error"] = "Generation job is unavailable.", ["error_id"] = "generation_job_unavailable", ["quiet"] = true };
        }
        PermInfo generationPermission = claim.JobKind == "grid" ? GridGeneratorExtension.PermGenerateGrids : Permissions.BasicImageGeneration;
        if (!session.User.HasPermission(generationPermission))
        {
            return Utilities.ErrorObj("You lack permissions for this job.", "bad_permissions");
        }
        using CancellationTokenSource cancel = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, Program.GlobalProgramCancel);
        Task peerClosed = WaitForWatchPeer(context, socket, cancel.Token);
        long sequence = -1;
        long lastSend = Environment.TickCount64;
        try
        {
            while (socket.State == WebSocketState.Open && !peerClosed.IsCompleted && !cancel.IsCancellationRequested)
            {
                // Sample the latest state only after the previous send. Slow watchers never queue frames.
                JObject frame = claim.Preview.Read(job_id, sequence, Environment.TickCount64 - lastSend >= 5000, out long next);
                if (frame is not null)
                {
                    if (sequence < 0)
                    {
                        string[] available = claim.JobMachines is not null && session.User.HasPermission(Permissions.BasicImageGeneration)
                            ? GenerationJobMachines.Machines(Program.Backends.EnumerateT2IBackends, availableOnly: true) : null;
                        frame["job"] = DescribeGeneration(claim, available);
                    }
                    using CancellationTokenSource sendTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancel.Token);
                    sendTimeout.CancelAfter(TimeSpan.FromSeconds(10));
                    byte[] bytes = Utilities.JsonToByteArray(frame, sendTimeout.Token);
                    await socket.SendAsync(bytes.AsMemory(), WebSocketMessageType.Text, true, sendTimeout.Token);
                    sequence = next;
                    lastSend = Environment.TickCount64;
                    if (frame.Value<bool?>("complete") == true)
                    {
                        await peerClosed.WaitAsync(TimeSpan.FromSeconds(5), cancel.Token);
                        break;
                    }
                }
                await Task.WhenAny(peerClosed, Task.Delay(350, cancel.Token));
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or InvalidOperationException or TimeoutException)
        {
            context.Abort();
        }
        return null;
    }

    /// <summary>Consumes the peer's close without allowing further commands on a watch socket.</summary>
    private static async Task WaitForWatchPeer(HttpContext context, WebSocket socket, CancellationToken cancel)
    {
        try
        {
            await socket.ReceiveAsync(new byte[1].AsMemory(), cancel);
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or InvalidOperationException)
        {
            context.Abort();
        }
    }

    /// <summary>Interrupts the requested jobs if they are still active and belong to the caller.</summary>
    [API.APIDescription("Interrupt the caller's matching generation or grid jobs. Missing and already-completed jobs are ignored.",
        """
            "success": true
        """)]
    public Task<JObject> InterruptMyGeneration(Session session,
        [API.APIParameter("Active job IDs from GetMyGenerationStatus.")] string[] job_ids)
    {
        if (job_ids is null || job_ids.Length == 0 || job_ids.Any(id => !Guid.TryParseExact(id, "N", out _)))
        {
            return Task.FromResult(new JObject() { ["error"] = "Supply valid generation job IDs." });
        }
        HashSet<string> ids = new(job_ids, StringComparer.Ordinal);
        foreach (Session ownedSession in session.User.CurrentSessions.Values)
        {
            foreach (Session.GenClaim claim in ownedSession.Claims.Values)
            {
                if (claim.JobId is not null && ids.Contains(claim.JobId))
                {
                    claim.Cancel(byJob: true);
                }
            }
        }
        return Task.FromResult(new JObject() { ["success"] = true });
    }

    /// <summary>Returns the current user's autocomplete word list for the standalone client. This endpoint is
    /// called lazily on first prompt focus so a large tag CSV does not block the initial mobile render. When the
    /// configured source is <c>character_tags</c> and a sibling <c>all_tags</c> source exists, the general list is
    /// used instead: TagDex already owns character lookup and the <c>&lt;character:</c> prefix, so this gives the
    /// user both systems without manually swapping the setting.</summary>
    public async Task<JObject> GetSimpleAutocompletions(HttpContext context, Session session,
        [API.APIParameter("If true, do not substitute a sibling source for the configured source.")] bool exactSource = false)
    {
        if (!SimpleAutocompleteRateLimiter.TryUseOne(session.User.UserID))
        {
            return new JObject() { ["error"] = "Autocomplete request rate limit reached.", ["error_id"] = "ratelimit" };
        }
        Settings.User.AutoCompleteData settings = session.User.Settings.AutoComplete;
        bool escapeParens = exactSource
            ? settings.EscapeParens && session.User.Settings.ParamParsing.ParseAlternativePromptSyntaxes
            : settings.EscapeParens;
        CancellationToken cancellationToken = context.RequestAborted;
        (string Source, string[] Entries) result;
        try
        {
            result = string.IsNullOrWhiteSpace(settings.Source)
                ? (settings.Source, null)
                : exactSource
                    ? (settings.Source, await AutoCompleteListHelper.GetDataAsync(settings.Source, escapeParens,
                        settings.Suffix, settings.SpacingMode, cancellationToken))
                    : await AutoCompleteListHelper.GetDataWithSiblingFallbackAsync(settings.Source, "character_tags", "all_tags",
                        escapeParens, settings.Suffix, settings.SpacingMode, cancellationToken);
        }
        catch (InvalidDataException)
        {
            return new JObject()
            {
                ["autocompletions"] = null,
                ["configured_source"] = settings.Source,
                ["source"] = null,
                ["warning"] = "The configured autocomplete list is too large for the mobile client. Choose a smaller all-tags list."
            };
        }
        JArray completions = null;
        if (result.Entries is not null)
        {
            completions = [];
            for (int i = 0; i < result.Entries.Length; i++)
            {
                if ((i & 1023) == 0)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                }
                completions.Add(result.Entries[i]);
            }
        }
        return new JObject()
        {
            ["autocompletions"] = completions,
            ["configured_source"] = settings.Source,
            ["source"] = result.Source
        };
    }

    /// <inheritdoc/>
    public override void OnPreLaunch()
    {
        // Serve the web manifest and service worker at root scope. A root-scoped service worker can control the whole
        // app (a worker served from /ExtensionFile/... would be scope-limited to that path), and needs no core edit
        // because OnPreLaunch runs after WebServer.Prep() has built WebApp but before it launches.
        WebServer.WebApp.MapGet("/manifest.json", ServeManifest);
        WebServer.WebApp.MapGet("/sw.js", ServeServiceWorker);
        WebServer.WebApp.MapGet("/ShareTarget", ServeShareTarget);
        // The standalone mobile client. Route is "/simple", not "/m" - a bare single-letter path segment
        // triggered command/context-menu autocomplete on the fork owner's phone keyboard when typing the URL.
        // ASP.NET Core normalizes trailing slashes in route TEMPLATES, so "/simple" and "/simple/" are the same
        // pattern - mapping both throws AmbiguousMatchException on every request. One mapping handles both URLs;
        // ServeMobileClient redirects the trailing-slash form itself, because a page served at "/simple/" breaks
        // the relative "API/..." URL from util.js sendJsonToServer and the WebSocket address from getWSAddress
        // (both strip after the last '/').
        WebServer.WebApp.MapGet("/simple", ServeMobileClient);
        // Legacy route. The client shipped at "/m" before the rename above, and that rename left nothing
        // behind, so every pre-rename entry point started landing on the 404 page. The installed PWA is the
        // one that matters: a home-screen app captures its start_url at INSTALL time and iOS never re-reads
        // manifest.json for an app that is already installed, so changing start_url does not migrate anyone
        // who installed before the rename - their app icon still opens "/m" forever. Bookmarks, home-screen
        // links and shared URLs have the same problem. Redirecting costs nothing and rescues all of them;
        // the rename was only ever about not having to TYPE a single-letter path, and a redirect nobody
        // types does not bring that back.
        WebServer.WebApp.MapGet("/m", ServeLegacyClientRedirect);
        WebServer.PageHeaderExtra = new(WebServer.PageHeaderExtra.Value + BuildHeadTags(true));
    }

    /// <summary>Redirects the pre-rename <c>/m</c> route to the current <c>/simple</c> client. Temporary
    /// (302) rather than permanent on purpose - a 301 is cached by the browser indefinitely and would make
    /// the path impossible to reuse later. Any query string is carried across; the fragment never reaches
    /// the server and is preserved by the browser across the redirect on its own.</summary>
    public async Task ServeLegacyClientRedirect(HttpContext context)
    {
        context.Response.Redirect($"/simple{context.Request.QueryString}");
        await context.Response.CompleteAsync();
    }

    /// <summary>Serves the standalone mobile client page at <c>/simple</c>. Mirrors the Razor pages' auth behavior
    /// (install check, then <see cref="WebUtil.HasValidLogin"/> - which short-circuits true when authorization is
    /// disabled) but with real HTTP redirects since this is not a rendered view. The HTML template uses simple
    /// token substitution: [VARY] for cache-busting, [REMAPS] for the same parameter-remap map Razor injects on
    /// the genpage, [HEADEXTRA] for the shared PWA head tags, and [TOAST] for the error-toast markup that
    /// site.js's showError() hard-requires (built by the same WebUtil.Toast helper as _Layout.cshtml so the
    /// markup cannot drift from upstream).</summary>
    public async Task ServeMobileClient(HttpContext context)
    {
        if (context.Request.Path.HasValue && context.Request.Path.Value.EndsWith('/'))
        {
            context.Response.Redirect("/simple");
            await context.Response.CompleteAsync();
            return;
        }
        if (!Program.ServerSettings.IsInstalled)
        {
            context.Response.Redirect("/Install");
            await context.Response.CompleteAsync();
            return;
        }
        if (!WebUtil.HasValidLogin(context))
        {
            context.Response.Redirect("/Login");
            await context.Response.CompleteAsync();
            return;
        }
        string html = File.ReadAllText($"{FilePath}Assets/m/index.html");
        string remaps = Newtonsoft.Json.JsonConvert.SerializeObject(SwarmUI.Text2Image.T2IParamTypes.ParameterRemaps);
        string toast = $"<div class=\"center-toast toast-error-box\" id=\"center_toast\">{WebUtil.Toast("error_toast_box", "Error", "", "error_toast_content", "", false)}</div>";
        html = html.Replace("[VARY]", Utilities.VaryID).Replace("[REMAPS]", remaps).Replace("[HEADEXTRA]", BuildHeadTags(false)).Replace("[TOAST]", toast);
        context.Response.ContentType = "text/html";
        context.Response.StatusCode = 200;
        await context.Response.WriteAsync(html);
        await context.Response.CompleteAsync();
    }

    /// <summary>Matches the first http(s) URL embedded inside arbitrary shared text (Android share sheets often drop
    /// the link into the free-text <c>text</c> field rather than the dedicated <c>url</c> field).</summary>
    public static readonly Regex UrlInTextMatcher = new("https?://[^\\s\"'<>]+", RegexOptions.Compiled);

    /// <summary>Handles the PWA Web Share Target (<c>/ShareTarget</c>, GET). Extracts a Civitai model URL from the
    /// shared <c>url</c>/<c>text</c>/<c>title</c> query params and redirects to the main page carrying that URL in a
    /// <c>#downloadmodel=</c> hash flag, which the client reads to open + prefill the Model Downloader. Shares that
    /// contain no Civitai link still redirect (with an empty flag) so the user lands on the downloader, empty.</summary>
    public async Task ServeShareTarget(HttpContext context)
    {
        string shared = ExtractCivitaiUrl(context.Request.Query["url"], context.Request.Query["text"], context.Request.Query["title"]);
        string flag = shared is null ? "" : Uri.EscapeDataString(shared);
        // The fragment is preserved by the browser when it follows the redirect, and never reaches the server again.
        context.Response.Redirect($"/Text2Image#downloadmodel={flag}");
        await context.Response.CompleteAsync();
    }

    /// <summary>Finds the first Civitai model URL among the shared fields, or <c>null</c> if none is present. The
    /// <c>url</c> field is checked directly first, then every field is scanned for an embedded URL.</summary>
    public static string ExtractCivitaiUrl(string url, string text, string title)
    {
        if (IsCivitaiUrl(url))
        {
            return url.Trim();
        }
        foreach (string field in new[] { url, text, title })
        {
            if (string.IsNullOrWhiteSpace(field))
            {
                continue;
            }
            foreach (Match match in UrlInTextMatcher.Matches(field))
            {
                if (IsCivitaiUrl(match.Value))
                {
                    return match.Value;
                }
            }
        }
        return null;
    }

    /// <summary>Returns true when the given string is an absolute http(s) URL whose host is a Civitai domain
    /// (<c>civitai.com</c>, <c>.red</c>, or <c>.green</c>, plus subdomains) - the domains the Model Downloader supports.</summary>
    public static bool IsCivitaiUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return false;
        }
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out Uri parsed))
        {
            return false;
        }
        if (parsed.Scheme != "http" && parsed.Scheme != "https")
        {
            return false;
        }
        string host = parsed.Host.ToLowerFast();
        return host == "civitai.com" || host.EndsWith(".civitai.com")
            || host == "civitai.red" || host.EndsWith(".civitai.red")
            || host == "civitai.green" || host.EndsWith(".civitai.green");
    }

    /// <summary>Serves the PWA web manifest at <c>/manifest.json</c>, in one of two variants.
    /// <para>The manifest link tag goes in the head of every page, Classic and <c>/simple</c> alike, and a browser
    /// installing a home-screen app takes <c>start_url</c> from the manifest rather than from the page the user was
    /// standing on (iOS has honored the manifest since 16.4). One fixed manifest therefore sent every install to
    /// <c>/simple</c>, including installs started from Classic. Classic pages instead link
    /// <c>/manifest.json?ui=classic</c>, and that variant is rewritten here to open the genpage.</para>
    /// <para><c>id</c> moves with <c>start_url</c> because <c>id</c> is what Chromium uses to tell installed apps
    /// apart - leaving both variants on one <c>id</c> would make installing the second silently update the first
    /// instead of adding a second icon. iOS has no such notion and treats every Add to Home Screen as its own app
    /// either way. Note that neither re-reads the manifest for an app that is ALREADY installed, so an existing
    /// icon keeps whatever <c>start_url</c> it captured until it is deleted and re-added.</para></summary>
    public async Task ServeManifest(HttpContext context)
    {
        string body = File.ReadAllText($"{FilePath}Assets/manifest.json");
        if (context.Request.Query[ManifestUiKey] == ClassicUiValue)
        {
            JObject manifest = JObject.Parse(body);
            manifest["id"] = ClassicStartUrl;
            manifest["start_url"] = ClassicStartUrl;
            // The lone shortcut is "Generate", which means the same thing on either UI - it just has to point at
            // the matching one, or a long-press on the Classic icon jumps to the mobile client.
            if (manifest["shortcuts"] is JArray shortcuts)
            {
                foreach (JToken shortcut in shortcuts)
                {
                    shortcut["url"] = ClassicStartUrl;
                }
            }
            body = manifest.ToString();
        }
        context.Response.ContentType = "application/manifest+json";
        // The two variants share a path and differ only by query string, which browsers cache aggressively.
        // Without this, a cached copy of the old single-variant manifest can keep installing Classic to /simple
        // long after the fix shipped.
        context.Response.Headers["Cache-Control"] = "no-cache";
        context.Response.StatusCode = 200;
        await context.Response.WriteAsync(body);
        await context.Response.CompleteAsync();
    }

    /// <summary>Serves the service worker at root scope. The current <see cref="Utilities.VaryID"/> is injected so the
    /// worker's cache names roll on every server version, and <c>no-cache</c> lets browsers pick up worker updates promptly.</summary>
    public async Task ServeServiceWorker(HttpContext context)
    {
        context.Response.ContentType = "text/javascript";
        context.Response.Headers["Cache-Control"] = "no-cache";
        context.Response.StatusCode = 200;
        string body = File.ReadAllText($"{FilePath}Assets/sw.js");
        await context.Response.WriteAsync($"const SWARM_VARY = \"{Utilities.EscapeJsonString(Utilities.VaryID)}\";\n{body}");
        await context.Response.CompleteAsync();
    }

    /// <summary>Builds the extra <c>&lt;head&gt;</c> tags (manifest link, theme color, apple/mobile PWA meta, touch icon)
    /// injected on every page. <paramref name="classic"/> picks the Classic manifest variant - see
    /// <see cref="ServeManifest"/> for why the two UIs cannot share one manifest URL.</summary>
    public string BuildHeadTags(bool classic)
    {
        string icons = "/ExtensionFile/MobileEnhancementsExtension/Assets/icons";
        string manifest = classic ? $"/manifest.json?{ManifestUiKey}={ClassicUiValue}" : "/manifest.json";
        return $"\n<link rel=\"manifest\" href=\"{manifest}\" />"
            + $"\n<meta name=\"theme-color\" content=\"{ThemeColor}\" />"
            + "\n<meta name=\"mobile-web-app-capable\" content=\"yes\" />"
            + "\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\" />"
            + $"\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"{StatusBarStyle}\" />"
            + "\n<meta name=\"apple-mobile-web-app-title\" content=\"SwarmUI\" />"
            + $"\n<link rel=\"apple-touch-icon\" href=\"{icons}/apple-touch-icon-180.png?vary={Utilities.VaryID}\" />";
    }
}
