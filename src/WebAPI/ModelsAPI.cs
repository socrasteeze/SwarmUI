using FreneticUtilities.FreneticExtensions;
using FreneticUtilities.FreneticToolkit;
using ImageMagick;
using Microsoft.AspNetCore.Http;
using SwarmUI.Builtin_TiffDecodeGuardExtension;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Core;
using SwarmUI.Media;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.WebSockets;
using System.Text.RegularExpressions;

namespace SwarmUI.WebAPI;

[API.APIClass("API routes related to handling models (including loras, wildcards, etc).")]
public static class ModelsAPI
{
    /// <summary>Protocol version for <see cref="ListModelInventory(Session, bool)"/>.</summary>
    public const int ModelInventoryProtocolVersion = 1;

    public static long ModelEditID = 0;

    public static void Register()
    {
        API.RegisterAPICall(ListModels, false, Permissions.FundamentalModelAccess);
        API.RegisterAPICall(ListModelInventory, false, Permissions.FundamentalModelAccess);
        API.RegisterAPICall(DescribeModel, false, Permissions.FundamentalModelAccess);
        API.RegisterAPICall(ListLoadedModels, false, Permissions.FundamentalModelAccess);
        API.RegisterAPICall(SelectModel, true, Permissions.LoadModelsNow);
        API.RegisterAPICall(SelectModelWS, true, Permissions.LoadModelsNow);
        API.RegisterAPICall(DeleteWildcard, true, Permissions.EditWildcards);
        API.RegisterAPICall(TestPromptFill, false, Permissions.FundamentalModelAccess);
        API.RegisterAPICall(EditWildcard, true, Permissions.EditWildcards);
        API.RegisterAPICall(EditModelMetadata, true, Permissions.EditModelMetadata);
        API.RegisterAPICall(RefreshModelPreviews, true, Permissions.EditModelMetadata);
        API.RegisterAPICall(SaveModelPreviewImage, true, Permissions.EditModelMetadata);
        API.RegisterAPICall(GetModelHeaders, true, Permissions.EditModelMetadata);
        API.RegisterAPICall(DoModelDownloadWS, true, Permissions.DownloadModels);
        API.RegisterAPICall(GetModelHash, true, Permissions.EditModelMetadata);
        API.RegisterAPICall(ForwardMetadataRequest, false, Permissions.EditModelMetadata);
        API.RegisterAPICall(ForwardImageRequest, false, Permissions.EditModelMetadata);
        API.RegisterAPICall(DeleteModel, false, Permissions.DeleteModels);
        API.RegisterAPICall(RenameModel, false, Permissions.DeleteModels);
    }

    /// <summary>Map of unique registration IDs to extra model provider functions.</summary>
    public static ConcurrentDictionary<string, Func<string, Dictionary<string, JObject>>> ExtraModelProviders = new()
    {
        ["remote_swarm"] = InternalSwarmRemoteModels
    };

    public static Dictionary<string, JObject> InternalSwarmRemoteModels(string subtype)
    {
        SwarmSwarmBackend[] backends = [.. Program.Backends.RunningBackendsOfType<SwarmSwarmBackend>().Where(b => b.RemoteInventoryReady && b.RemoteModels is not null)];
        IEnumerable<Dictionary<string, JObject>> sets = backends.Select(b => b.RemoteModels.GetValueOrDefault(subtype)).Where(b => b is not null);
        if (sets.IsEmpty())
        {
            return [];
        }
        return sets.Aggregate((a, b) => a.Union(b).PairsToDictionary(false));
    }

    public static Dictionary<string, JObject> InternalExtraModels(string subtype)
    {
        List<Dictionary<string, JObject>> provided = [];
        foreach (string provider in ExtraModelProviders.Keys)
        {
            try
            {
                Dictionary<string, JObject> result = ExtraModelProviders[provider](subtype);
                if (result is not null)
                {
                    provided.Add(result);
                }
            }
            catch (Exception ex)
            {
                Logs.Error($"Failed to load extra models from provider '{provider}': {ex.ReadableString()}");
            }
        }
        return provided.Aggregate((a, b) => a.Union(b).PairsToDictionary(false));
    }

    /// <summary>Placeholder model indicating the lack of a model.</summary>
    public static T2IModel NoneModel = new(null, null, "(ERROR_NONE_MODEL_USED_LITERALLY)", "(None)") { Description = "No model selected." };

    [API.APIDescription("Returns a full description for a single model.",
        """
            "model":
            {
                "name": "namehere",
                "title": "titlehere",
                "author": "authorhere",
                "description": "descriptionhere",
                "preview_image": "data:image/jpg;base64,abc123",
                "loaded": false, // true if any backend has the model loaded currently
                "architecture": "archhere", // model class ID
                "class": "classhere", // user-friendly class name
                "compat_class": "compatclasshere", // compatibility class name
                "standard_width": 1024,
                "standard_height": 1024,
                "license": "licensehere",
                "date": "datehere",
                "usage_hint": "usagehinthere",
                "trigger_phrase": "triggerphrasehere",
                "merged_from": "mergedfromhere",
                "tags": ["tag1", "tag2"],
                "is_supported_model_format": true,
                "is_negative_embedding": false,
                "local": true // false means remote servers (Swarm-API-Backend) have this model, but this server does not
            }
        """
        )]
    public static async Task<JObject> DescribeModel(Session session,
        [API.APIParameter("Full filepath name of the model being requested.")] string modelName,
        [API.APIParameter("What model sub-type to use, can be eg `LoRA` or `Wildcards` or etc.")] string subtype = "Stable-Diffusion")
    {
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler) && subtype != "Wildcards")
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        modelName = modelName.Replace('\\', '/');
        while (modelName.Contains("//"))
        {
            modelName = modelName.Replace("//", "/");
        }
        modelName = modelName.TrimStart('/');
        if (session.User.IsAllowedModel(modelName))
        {
            using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
            if (subtype == "Wildcards")
            {
                WildcardsHelper.Wildcard card = WildcardsHelper.GetWildcard(modelName);
                if (card is not null)
                {
                    return card.GetNetObject();
                }
            }
            else if (subtype == "Stable-Diffusion" && modelName.ToLowerFast() == "(none)")
            {
                return new JObject() { ["model"] = NoneModel.ToNetObject() };
            }
            else if (handler.Models.TryGetValue(modelName + ".safetensors", out T2IModel model))
            {
                return new JObject() { ["model"] = model.ToNetObject() };
            }
            else if (handler.Models.TryGetValue(modelName, out model))
            {
                return new JObject() { ["model"] = model.ToNetObject() };
            }
            else if (InternalExtraModels(subtype).TryGetValue(modelName + ".safetensors", out JObject remoteModel))
            {
                return new JObject() { ["model"] = remoteModel };
            }
            else if (InternalExtraModels(subtype).TryGetValue(modelName, out remoteModel))
            {
                return new JObject() { ["model"] = remoteModel };
            }
        }
        Logs.Debug($"Request for {subtype} model {modelName} rejected as not found.");
        return new JObject() { ["error"] = "Model not found." };
    }

    /// <summary>Maximum decoded size of one proxied remote model preview.</summary>
    public const int RemoteModelPreviewMaxBytes = 16 * 1024 * 1024;

    /// <summary>Maximum JSON response size for one remote model description containing a base64 preview.</summary>
    public const int RemoteModelPreviewMaxDescriptionBytes = 24 * 1024 * 1024;

    /// <summary>Maximum number of chained Swarm preview proxies.</summary>
    public const int RemoteModelPreviewMaxHopCount = 3;

    /// <summary>Raster MIME types that may be served from the hub origin.</summary>
    private static readonly HashSet<string> AllowedRemoteModelPreviewMimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/avif"
    };

    /// <summary>No-redirect client used so backend credentials never cross an HTTP redirect boundary.</summary>
    private static readonly HttpClient RemoteModelPreviewHttpClient = CreateRemoteModelPreviewHttpClient();

    /// <summary>Global concurrency bound for memory-heavy remote preview fetch and decode work.</summary>
    private static readonly SemaphoreSlim RemoteModelPreviewSemaphore = new(4, 4);

    /// <summary>Relative remote routes allowed to receive server-side controller credentials.</summary>
    private static readonly string[] AllowedRemoteModelPreviewPathPrefixes =
    [
        "ViewSpecial/", "RemoteModelPreview/", "imgs/", "ExtensionFile/"
    ];

    /// <summary>Creates the bounded preview client without automatic redirects.</summary>
    private static HttpClient CreateRemoteModelPreviewHttpClient()
    {
        SocketsHttpHandler handler = new()
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(10),
            MaxConnectionsPerServer = 8
        };
        HttpClient client = new(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd($"SwarmUI/{Utilities.Version}");
        return client;
    }

    /// <summary>Reads HTTP content into memory while enforcing a strict byte ceiling.</summary>
    private static async Task<byte[]> ReadBoundedRemotePreviewContent(HttpContent content, int maxBytes, CancellationToken cancellationToken)
    {
        if (content.Headers.ContentLength.HasValue && content.Headers.ContentLength.Value > maxBytes)
        {
            throw new SwarmReadableErrorException($"Remote model preview response exceeds the {maxBytes}-byte limit.");
        }
        await using Stream stream = await content.ReadAsStreamAsync(cancellationToken);
        using MemoryStream output = new();
        byte[] buffer = new byte[81920];
        while (true)
        {
            int read = await stream.ReadAsync(buffer.AsMemory(), cancellationToken);
            if (read <= 0)
            {
                break;
            }
            if (output.Length + read > maxBytes)
            {
                throw new SwarmReadableErrorException($"Remote model preview response exceeds the {maxBytes}-byte limit.");
            }
            await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
        }
        return output.ToArray();
    }

    /// <summary>Validates raster bytes, MIME type, and decoded dimensions, and returns the detected MIME type.</summary>
    public static string ValidateRemoteModelPreviewBytes(byte[] data, string claimedMimeType = null)
    {
        if (data is null || data.Length == 0 || data.Length > RemoteModelPreviewMaxBytes)
        {
            throw new SwarmReadableErrorException("Remote model preview has an invalid byte length.");
        }
        if (claimedMimeType is not null && !AllowedRemoteModelPreviewMimeTypes.Contains(claimedMimeType))
        {
            throw new SwarmReadableErrorException("Remote model preview MIME type is not an allowed raster format.");
        }
        if (TiffDecodeGuardExtension.Blocks(data))
        {
            throw new SwarmReadableErrorException("Remote model preview content is not a valid bounded raster image.");
        }
        IMagickFormatInfo format = MagickFormatInfo.Create(data);
        MagickImageInfo info = new();
        info.Read(data);
        string detectedMimeType = format?.MimeType;
        if (detectedMimeType is "image/jpg" or "image/pjpeg")
        {
            detectedMimeType = "image/jpeg";
        }
        else if (detectedMimeType == "image/x-png")
        {
            detectedMimeType = "image/png";
        }
        else if (detectedMimeType == "image/x-tiff")
        {
            detectedMimeType = "image/tiff";
        }
        if (string.IsNullOrWhiteSpace(detectedMimeType)
            || !AllowedRemoteModelPreviewMimeTypes.Contains(detectedMimeType)
            || (claimedMimeType is not null && !claimedMimeType.Equals(detectedMimeType, StringComparison.OrdinalIgnoreCase))
            || info.Width == 0 || info.Height == 0
            || (long)info.Width * info.Height > 16L * 1024 * 1024)
        {
            throw new SwarmReadableErrorException("Remote model preview content is not a valid bounded raster image.");
        }
        return detectedMimeType;
    }

    /// <summary>Decodes and validates one raster data URL without allowing active content or unbounded base64 allocation.</summary>
    public static (byte[] Data, string MimeType) DecodeRemoteModelPreviewData(string preview)
    {
        int separator = preview?.IndexOf(";base64,", StringComparison.OrdinalIgnoreCase) ?? -1;
        if (separator <= 5 || !preview.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
        {
            throw new SwarmReadableErrorException("Remote model preview data URL is malformed.");
        }
        string claimedMimeType = preview[5..separator].Trim();
        if (!AllowedRemoteModelPreviewMimeTypes.Contains(claimedMimeType))
        {
            throw new SwarmReadableErrorException("Remote model preview MIME type is not an allowed raster format.");
        }
        string encoded = preview[(separator + ";base64,".Length)..];
        long maximumEncodedLength = ((long)RemoteModelPreviewMaxBytes + 2) / 3 * 4;
        if (encoded.Length > maximumEncodedLength)
        {
            throw new SwarmReadableErrorException("Remote model preview data exceeds the decoded byte limit.");
        }
        byte[] data = Convert.FromBase64String(encoded);
        string detectedMimeType = ValidateRemoteModelPreviewBytes(data, claimedMimeType);
        return (data, detectedMimeType);
    }

    /// <summary>Returns whether a remote preview proxy request is within the bounded chain depth.</summary>
    public static bool IsRemoteModelPreviewHopAllowed(int hopCount)
    {
        return hopCount >= 0 && hopCount < RemoteModelPreviewMaxHopCount;
    }

    /// <summary>Resolves an allowlisted preview path under the configured remote base without permitting origin or base-path escape.</summary>
    public static Uri BuildSafeRemoteModelPreviewUri(string remoteAddress, string preview)
    {
        if (!Uri.TryCreate($"{remoteAddress?.TrimEnd('/')}/", UriKind.Absolute, out Uri baseUri)
            || string.IsNullOrWhiteSpace(preview) || preview.Contains('\\'))
        {
            throw new SwarmReadableErrorException("Remote model preview path is invalid.");
        }
        string relative = preview.TrimStart('/');
        string routePath = Uri.UnescapeDataString(relative.Before('?'));
        if (routePath.Split('/').Any(segment => segment == "..")
            || !AllowedRemoteModelPreviewPathPrefixes.Any(prefix => routePath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)))
        {
            throw new SwarmReadableErrorException("Remote model preview path is not allowlisted.");
        }
        Uri target = new(baseUri, relative);
        string basePath = baseUri.AbsolutePath.EndsWith('/') ? baseUri.AbsolutePath : $"{baseUri.AbsolutePath}/";
        if (!target.Scheme.Equals(baseUri.Scheme, StringComparison.OrdinalIgnoreCase)
            || !target.Host.Equals(baseUri.Host, StringComparison.OrdinalIgnoreCase)
            || target.Port != baseUri.Port
            || !target.AbsolutePath.StartsWith(basePath, StringComparison.Ordinal))
        {
            throw new SwarmReadableErrorException("Remote model preview path escaped its configured backend origin.");
        }
        return target;
    }

    /// <summary>Streams one remote model preview through the hub without exposing backend credentials or embedding every preview in inventory.</summary>
    public static async Task ViewRemoteModelPreview(HttpContext context, int backendID)
    {
        User user = WebServer.GetUserFor(context);
        if (user is null && context.Request.Headers.TryGetValue("X-Session-ID", out Microsoft.Extensions.Primitives.StringValues sessionHeader)
            && Program.Sessions.TryGetSession(sessionHeader.FirstOrDefault(), out Session serverSession))
        {
            user = serverSession.User;
        }
        string subtype = context.Request.Query["subtype"].ToString();
        string modelName = context.Request.Query["model"].ToString();
        string hopText = context.Request.Headers["X-Swarm-Preview-Hop"].FirstOrDefault();
        int hopCount = 0;
        if (!string.IsNullOrWhiteSpace(hopText) && !int.TryParse(hopText, out hopCount))
        {
            await context.YieldJsonOutput(null, StatusCodes.Status400BadRequest, Utilities.ErrorObj("Remote preview hop value is invalid.", "bad_preview_hop"));
            return;
        }
        if (!IsRemoteModelPreviewHopAllowed(hopCount))
        {
            await context.YieldJsonOutput(null, 508, Utilities.ErrorObj("Remote preview proxy hop limit reached.", "preview_hop_limit"));
            return;
        }
        if (user is null || !user.HasPermission(Permissions.FundamentalModelAccess)
            || string.IsNullOrWhiteSpace(subtype) || string.IsNullOrWhiteSpace(modelName)
            || !user.IsAllowedModel(modelName)
            || !Program.Backends.AllBackends.TryGetValue(backendID, out BackendHandler.BackendData backendData)
            || backendData.AbstractBackend is not SwarmSwarmBackend remote
            || !remote.IsAControlInstance || !remote.RemoteInventoryReady || remote.RemoteModels is null
            || !remote.RemoteModels.TryGetValue(subtype, out Dictionary<string, JObject> subtypeModels)
            || !subtypeModels.ContainsKey(modelName))
        {
            await context.YieldJsonOutput(null, StatusCodes.Status404NotFound, Utilities.ErrorObj("Remote model preview not found.", "file_not_found"));
            return;
        }
        bool hasPreviewSlot = false;
        try
        {
            using CancellationTokenSource timeout = Utilities.TimedCancel(TimeSpan.FromSeconds(15));
            using CancellationTokenSource cancellation = CancellationTokenSource.CreateLinkedTokenSource(
                context.RequestAborted, Program.GlobalProgramCancel, timeout.Token);
            await RemoteModelPreviewSemaphore.WaitAsync(cancellation.Token);
            hasPreviewSlot = true;
            JObject description = null;
            await remote.RunWithSession(async () =>
            {
                using HttpRequestMessage descriptionRequest = new(HttpMethod.Post, $"{remote.Address}/API/DescribeModel")
                {
                    Content = Utilities.JSONContent(new JObject()
                    {
                        ["session_id"] = remote.Session,
                        ["modelName"] = modelName,
                        ["subtype"] = subtype
                    })
                };
                remote.RequestAdapter()(descriptionRequest);
                using HttpResponseMessage descriptionResponse = await RemoteModelPreviewHttpClient.SendAsync(
                    descriptionRequest, HttpCompletionOption.ResponseHeadersRead, cancellation.Token);
                byte[] descriptionBytes = await ReadBoundedRemotePreviewContent(
                    descriptionResponse.Content, RemoteModelPreviewMaxDescriptionBytes, cancellation.Token);
                description = StringConversionHelper.UTF8Encoding.GetString(descriptionBytes).ParseToJson();
                SwarmSwarmBackend.AutoThrowException(description);
                if (descriptionResponse.StatusCode != HttpStatusCode.OK)
                {
                    throw new SwarmReadableErrorException($"Remote model description returned HTTP {(int)descriptionResponse.StatusCode}.");
                }
            });
            string preview = description?["model"]?["preview_image"]?.ToString();
            if (string.IsNullOrWhiteSpace(preview))
            {
                await context.YieldJsonOutput(null, StatusCodes.Status404NotFound, Utilities.ErrorObj("Remote model preview not found.", "file_not_found"));
                return;
            }
            if (preview.StartsWithFast("data:"))
            {
                (byte[] data, string mimeType) = DecodeRemoteModelPreviewData(preview);
                context.Response.ContentType = mimeType;
                context.Response.ContentLength = data.Length;
                context.Response.Headers.CacheControl = "private, max-age=300";
                context.Response.Headers["X-Content-Type-Options"] = "nosniff";
                await context.Response.Body.WriteAsync(data, cancellation.Token);
                await context.Response.CompleteAsync();
                return;
            }
            Uri previewUri = BuildSafeRemoteModelPreviewUri(remote.Address, preview);
            byte[] responseData = null;
            string responseMimeType = null;
            await remote.RunWithSession(async () =>
            {
                using HttpRequestMessage request = new(HttpMethod.Get, previewUri);
                remote.RequestAdapter()(request);
                request.Headers.Add("X-Session-ID", remote.Session);
                request.Headers.Add("X-Swarm-Preview-Hop", $"{hopCount + 1}");
                using HttpResponseMessage response = await RemoteModelPreviewHttpClient.SendAsync(
                    request, HttpCompletionOption.ResponseHeadersRead, cancellation.Token);
                responseData = await ReadBoundedRemotePreviewContent(response.Content, RemoteModelPreviewMaxBytes, cancellation.Token);
                if (response.StatusCode != HttpStatusCode.OK)
                {
                    JObject errorPayload = null;
                    try
                    {
                        errorPayload = StringConversionHelper.UTF8Encoding.GetString(responseData).ParseToJson();
                    }
                    catch
                    {
                    }
                    if (errorPayload is not null)
                    {
                        SwarmSwarmBackend.AutoThrowException(errorPayload);
                    }
                    throw new SwarmReadableErrorException($"Remote model preview returned HTTP {(int)response.StatusCode}.");
                }
                responseMimeType = ValidateRemoteModelPreviewBytes(responseData, response.Content.Headers.ContentType?.MediaType);
            });
            context.Response.StatusCode = StatusCodes.Status200OK;
            context.Response.ContentType = responseMimeType;
            context.Response.ContentLength = responseData.Length;
            context.Response.Headers.CacheControl = "private, max-age=300";
            context.Response.Headers["X-Content-Type-Options"] = "nosniff";
            await context.Response.Body.WriteAsync(responseData, cancellation.Token);
            await context.Response.CompleteAsync();
        }
        catch (Exception ex)
        {
            Logs.Debug($"Failed to proxy remote model preview from backend {backendID}: {ex.ReadableString()}");
            if (!context.Response.HasStarted)
            {
                await context.YieldJsonOutput(null, StatusCodes.Status502BadGateway, Utilities.ErrorObj("Remote model preview is unavailable.", "remote_preview_unavailable"));
            }
        }
        finally
        {
            if (hasPreviewSlot)
            {
                RemoteModelPreviewSemaphore.Release();
            }
        }
    }

    public enum ModelHistorySortMode { Name, Title, DateCreated, DateModified }

    /// <summary>Returns a compact, deterministic snapshot of every model subtype for authenticated Swarm-to-Swarm routing.</summary>
    [API.APIDescription("Returns a compact, deterministic snapshot of every model subtype. Intended for authenticated Swarm-to-Swarm routing inventory.",
        """
            {
                "version": 1,
                "source_version": "1.2.3.GIT-abc123",
                "model_edit_id": 42,
                "allow_remote": true,
                "complete": true,
                "total": 2,
                "returned": 2,
                "truncated": false,
                "parameter_count": 2,
                "parameter_ids": ["height", "width"],
                "subtype_count": 1,
                "subtypes": {
                    "Stable-Diffusion": {
                        "complete": true,
                        "scan_succeeded": true,
                        "total": 2,
                        "returned": 2,
                        "truncated": false,
                        "names": ["folder/a.safetensors", "folder/b.safetensors"]
                    }
                }
            }
        """)]
    public static Task<JObject> ListModelInventory(Session session,
        [API.APIParameter("If true, include models from remote Swarm backends connected to this server.")] bool allowRemote = true)
    {
        long modelEditID = Interlocked.Read(ref ModelEditID);
        try
        {
            int sanityCap = Math.Max(0, Program.ServerSettings.Performance.ModelInventorySanityCap);
            JObject subtypes = [];
            long total = 0;
            long returned = 0;
            bool truncated = false;
            bool complete = true;
            string[] parameterIDs = [.. T2IParamTypes.Types.Keys.Order(StringComparer.Ordinal)];
            using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
            modelEditID = Interlocked.Read(ref ModelEditID);
            foreach (string subtype in Program.T2IModelSets.Keys.Order(StringComparer.Ordinal))
            {
                T2IModelHandler handler = Program.T2IModelSets[subtype];
                HashSet<string> names = new(StringComparer.Ordinal);
                foreach (string name in handler.Models.Keys)
                {
                    if (session.User.IsAllowedModel(name))
                    {
                        names.Add(name);
                    }
                }
                if (allowRemote)
                {
                    foreach (string provider in ExtraModelProviders.Keys.Order(StringComparer.Ordinal))
                    {
                        Dictionary<string, JObject> provided = ExtraModelProviders[provider](subtype);
                        if (provided is null)
                        {
                            throw new InvalidOperationException($"Model inventory provider '{provider}' returned null for subtype '{subtype}'.");
                        }
                        foreach (string name in provided.Keys)
                        {
                            if (session.User.IsAllowedModel(name))
                            {
                                names.Add(name);
                            }
                        }
                    }
                }
                string[] sortedNames = [.. names.Order(StringComparer.Ordinal)];
                int returnedCount = Math.Min(sortedNames.Length, sanityCap);
                bool subtypeTruncated = returnedCount != sortedNames.Length;
                bool scanSucceeded = handler.LastRefreshSucceeded;
                bool subtypeComplete = scanSucceeded && !subtypeTruncated;
                total += sortedNames.Length;
                returned += returnedCount;
                truncated |= subtypeTruncated;
                complete &= subtypeComplete;
                subtypes[subtype] = new JObject()
                {
                    ["complete"] = subtypeComplete,
                    ["scan_succeeded"] = scanSucceeded,
                    ["total"] = sortedNames.Length,
                    ["returned"] = returnedCount,
                    ["truncated"] = subtypeTruncated,
                    ["names"] = JArray.FromObject(sortedNames.Take(returnedCount))
                };
            }
            long finalModelEditID = Interlocked.Read(ref ModelEditID);
            if (finalModelEditID != modelEditID)
            {
                throw new InvalidOperationException("Model data changed while the inventory snapshot was being built.");
            }
            return Task.FromResult(new JObject()
            {
                ["version"] = ModelInventoryProtocolVersion,
                ["source_version"] = Utilities.VaryID,
                ["model_edit_id"] = modelEditID,
                ["allow_remote"] = allowRemote,
                ["complete"] = complete,
                ["total"] = total,
                ["returned"] = returned,
                ["truncated"] = truncated,
                ["parameter_count"] = parameterIDs.Length,
                ["parameter_ids"] = JArray.FromObject(parameterIDs),
                ["subtype_count"] = subtypes.Count,
                ["subtypes"] = subtypes
            });
        }
        catch (Exception ex)
        {
            Logs.Error($"Failed to build a complete model inventory: {ex.ReadableString()}");
            return Task.FromResult(new JObject()
            {
                ["version"] = ModelInventoryProtocolVersion,
                ["source_version"] = Utilities.VaryID,
                ["model_edit_id"] = modelEditID,
                ["allow_remote"] = allowRemote,
                ["complete"] = false,
                ["total"] = 0,
                ["returned"] = 0,
                ["truncated"] = false,
                ["parameter_count"] = 0,
                ["parameter_ids"] = new JArray(),
                ["subtype_count"] = 0,
                ["subtypes"] = new JObject(),
                ["error"] = "Failed to build a complete model inventory.",
                ["error_id"] = "model_inventory_incomplete"
            });
        }
    }

    [API.APIDescription("Returns a list of models available on the server within a given folder, with their metadata.",
        """
            "folders": ["folder1", "folder2"],
            "files":
            [
                {
                    "name": "namehere",
                    // etc., see `DescribeModel` for the full model description
                }
            ],
            "complete": true,
            "scan_succeeded": true,
            "total": 1,
            "returned": 1,
            "truncated": false,
            "compat_hidden": 0
        """
        )]
    public static async Task<JObject> ListModels(Session session,
        [API.APIParameter("What folder path to search within. Use empty string for root.")] string path,
        [API.APIParameter("Maximum depth (number of recursive folders) to search.")] int depth,
        [API.APIParameter("Model sub-type - `LoRA`, `Wildcards`, etc.")] string subtype = "Stable-Diffusion",
        [API.APIParameter("What to sort the list by - `Name`, `DateCreated`, or `DateModified.")] string sortBy = "Name",
        [API.APIParameter("If true, allow remote models. If false, only local models.")] bool allowRemote = true,
        [API.APIParameter("If true, the sorting should be done in reverse.")] bool sortReverse = false,
        [API.APIParameter("If true, provide model images in raw data format. If false, use URLs.")] bool dataImages = false,
        [API.APIParameter("If non-empty, only files whose searched text contains every whitespace-separated word, case-insensitively, anywhere in that text. By default that text is the full name, the title, and the trigger phrase. search_fields can narrow it. Applied before total and before the cap, so total is the match count. A search also returns matches nested deeper than depth; an empty search does not. Wildcards have no trigger phrase.")] string search = "",
        [API.APIParameter("If greater than 0, return at most this many files after sorting, and never more than ModelListSanityCap. 0 uses ModelListSanityCap alone.")] int limit = 0,
        [API.APIParameter("How many sorted matches to skip before taking limit. 0 starts at the first match.")] int offset = 0,
        [API.APIParameter("If non-empty, a comma-separated list of compat class IDs. Only models that can load under at least one of them are kept. A model with no compat class is judged by the classed models in its top-level folder, and kept when that is unknown. Applied after search and before total and the cap, so total is the post-filter count and compat_hidden counts the search matches removed. Ignored for Wildcards and Stable-Diffusion.")] string compat = "",
        [API.APIParameter("Empty keeps the default search of the full name, the title, and the trigger phrase. name_title matches the file name without its folder or weight-file extension, plus the title, and ignores trigger phrases. Any other value keeps the default. Wildcards have no trigger phrase in either mode.")] string search_fields = "",
        [API.APIParameter("If true, rank non-empty search results by exact name, prefix, word start, then other matches before offset and limit. The selected sort is used within each rank. Search also includes model display metadata, saved stars and preset links, or wildcard contents unless search_fields is name_title.")] bool rank_search = false)
    {
        if (!Enum.TryParse(sortBy, true, out ModelHistorySortMode sortMode))
        {
            return new JObject() { ["error"] = $"Invalid sort mode '{sortBy}'." };
        }
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler) && subtype != "Wildcards")
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        depth = Math.Clamp(depth, 1, 20);
        path = path.Replace('\\', '/');
        if (path != "")
        {
            path += '/';
        }
        while (path.Contains("//"))
        {
            path = path.Replace("//", "/");
        }
        path = path.TrimStart('/');
        HashSet<string> folders = [];
        List<ModelListCandidate> matched = [];
        HashSet<string> dedup = [];
        List<string> activeCompat = ModelListWindow.ParseCompatList(compat);
        bool compatFilter = ModelListWindow.CompatFilterApplies(subtype, activeCompat);
        List<ModelListCandidate> deepMatched = [];
        string[] searchTerms = ModelListWindow.SearchTerms(search);
        bool searchMetadata = rank_search && searchTerms.Length > 0 && !string.Equals(search_fields, "name_title", StringComparison.OrdinalIgnoreCase);
        HashSet<string> starred = null;
        JObject presetLinks = null;
        if (searchMetadata && subtype != "Wildcards")
        {
            if (LoadClassicSearchUserData(session.User, "starred_models")?[subtype] is JArray starredRows)
            {
                starred = [.. starredRows.Where(row => row.Type == JTokenType.String).Select(row => row.ToString())];
            }
            presetLinks = LoadClassicSearchUserData(session.User, "modelpresetlinks")?[subtype] as JObject;
        }
        const string modelSearchLabels = "Title: Resolution: Author: Type: Usage Hint: Trigger Phrase: Description:";
        string searchLabels = subtype == "LoRA" ? modelSearchLabels + " Default LoRA Weight: Default LoRA Confinement:" : modelSearchLabels;
        // Like the Classic card, use the full model name for stars and the clean name for linked presets.
        string addUserSearchText(string name, bool supported, string metadata)
        {
            if (!supported)
            {
                return metadata;
            }
            string starText = starred?.Contains(name) == true ? "starred" : "unstarred";
            if (presetLinks?[T2IParamTypes.CleanModelName(name)] is JArray links && links.Count > 0)
            {
                return $"{metadata}\n{starText}\n{searchLabels}\nLinked Presets: {string.Join(", ", links.Where(link => link.Type == JTokenType.String))}";
            }
            return $"{metadata}\n{starText}\n{searchLabels}";
        }
        // Folders are recorded for matches only, including matches deeper than `depth`, so a search can still be browsed into.
        // An empty search matches everything, which keeps the previous folder list.
        void addFolders(string name)
        {
            string part = name[path.Length..];
            if (part.CountCharacter('/') > 0)
            {
                string folderPart = part.BeforeLast('/');
                string[] subfolders = folderPart.Split('/');
                for (int i = 1; i <= depth && i <= subfolders.Length; i++)
                {
                    folders.Add(string.Join('/', subfolders[..i]));
                }
            }
        }
        // With a compat filter, folders are recorded after it runs so the tree never offers a folder whose models are all hidden.
        void consider(string name, string title, string trigger, long created, long modified, Func<JObject> materialize, string modelCompat = null, string architecture = null, Func<string> loadExtraSearchText = null)
        {
            if (!name.StartsWith(path) || name.Length <= path.Length || !session.User.IsAllowedModel(name))
            {
                return;
            }
            if (!ModelListWindow.MatchesTerms(name, title, trigger, searchTerms, search_fields, loadExtraSearchText))
            {
                return;
            }
            bool inWindow = ModelListWindow.InFileWindow(name[path.Length..], depth, search);
            if (!compatFilter)
            {
                addFolders(name);
            }
            if (inWindow ? dedup.Add(name) : compatFilter)
            {
                ModelListCandidate candidate = new()
                {
                    Name = name,
                    Title = title ?? "",
                    TriggerPhrase = trigger ?? "",
                    TimeCreated = created,
                    TimeModified = modified,
                    CompatClass = modelCompat ?? "",
                    Architecture = architecture ?? "",
                    Materialize = materialize
                };
                if (inWindow)
                {
                    matched.Add(candidate);
                }
                else
                {
                    deepMatched.Add(candidate);
                }
            }
        }
        int sanityCap = Math.Max(searchMetadata ? 1 : 0, Program.ServerSettings.Performance.ModelListSanityCap);
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        if (subtype == "Wildcards")
        {
            // A Classic search also matches the contents already loaded by GetWildcard.
            foreach (string file in WildcardsHelper.ListFiles)
            {
                if (!file.StartsWith(path) || file.Length <= path.Length || !session.User.IsAllowedModel(file))
                {
                    continue;
                }
                WildcardsHelper.Wildcard card = WildcardsHelper.GetWildcard(file);
                consider(file, card.Name.AfterLast('/'), "", card.TimeCreated, card.TimeModified, () => card.GetNetObject(dataImages, truncate: true),
                    loadExtraSearchText: searchMetadata ? () => card.Raw : null);
            }
        }
        else
        {
            foreach (T2IModel possible in handler.Models.Values)
            {
                consider(possible.Name, possible.Title, possible.Metadata?.TriggerPhrase, possible.Metadata?.TimeCreated ?? 0, possible.Metadata?.TimeModified ?? 0,
                    () => possible.ToNetObject(dataImgs: dataImages), possible.ModelClass?.CompatClass?.ID, possible.ModelClass?.ID,
                    searchMetadata ? () => addUserSearchText(possible.Name, possible.IsSupportedModelType, ClassicModelSearchText(possible)) : null);
            }
        }
        if (allowRemote)
        {
            foreach ((string name, JObject possible) in InternalExtraModels(subtype))
            {
                string remoteTitle = possible["title"]?.ToString();
                if (string.IsNullOrEmpty(remoteTitle))
                {
                    remoteTitle = name.AfterLast('/');
                }
                string remoteTrigger = possible["trigger_phrase"]?.ToString() ?? "";
                Func<string> loadRemoteSearchText = null;
                if (searchMetadata)
                {
                    loadRemoteSearchText = subtype == "Wildcards" ? () => possible["raw"]?.ToString() : () => addUserSearchText(name,
                        possible["is_supported_model_format"]?.Type == JTokenType.Boolean && possible.Value<bool>("is_supported_model_format"), ClassicModelSearchText(possible));
                }
                consider(name, remoteTitle, remoteTrigger, T2IModel.ReadNetTimestamp(possible, "time_created"), T2IModel.ReadNetTimestamp(possible, "time_modified"), () =>
                {
                    JObject toAdd = possible;
                    if (!dataImages && toAdd.TryGetValue("preview_image", out JToken previewImg) && previewImg.ToString().StartsWith("data:"))
                    {
                        toAdd = toAdd.DeepClone() as JObject;
                        toAdd["preview_image"] = $"/ViewSpecial/{subtype}/{name}";
                    }
                    return toAdd;
                }, possible["compat_class"]?.ToString(), possible["architecture"]?.ToString(), loadRemoteSearchText);
            }
        }
        int compatHidden = 0;
        if (compatFilter)
        {
            Dictionary<string, HashSet<string>> folderEvidence = null;
            if (matched.Exists(c => c.CompatClass.Length == 0) || deepMatched.Exists(c => c.CompatClass.Length == 0))
            {
                folderEvidence = BuildCompatFolderEvidence(session);
            }
            ModelListCompatResult kept = ModelListWindow.FilterByCompat(matched, activeCompat, subtype, folderEvidence);
            ModelListCompatResult keptDeep = ModelListWindow.FilterByCompat(deepMatched, activeCompat, subtype, folderEvidence);
            matched = kept.Kept;
            deepMatched = keptDeep.Kept;
            compatHidden = kept.Hidden;
            foreach (ModelListCandidate candidate in kept.Kept.Concat(keptDeep.Kept))
            {
                addFolders(candidate.Name);
            }
        }
        ModelListPage window = ModelListWindow.Page(matched, sortMode, sortReverse, offset, limit, sanityCap, rank_search ? search : null, search_fields);
        List<JObject> files = new();
        foreach (ModelListCandidate row in window.Rows)
        {
            files.Add(row.Materialize());
        }
        Utilities.QuickGC(); // (Could potentially be quite large data, so encourage GC to not slam RAM from listing out model data)
        bool scanSucceeded = subtype == "Wildcards" || handler.LastRefreshSucceeded;
        return new JObject()
        {
            ["folders"] = JArray.FromObject(folders.ToList()),
            ["files"] = JArray.FromObject(files),
            ["complete"] = scanSucceeded && window.Total == window.Returned,
            ["scan_succeeded"] = scanSucceeded,
            ["total"] = window.Total,
            ["returned"] = window.Returned,
            ["truncated"] = window.Truncated,
            ["compat_hidden"] = compatHidden,
            ["depth_limited"] = string.IsNullOrWhiteSpace(search) && deepMatched.Count > 0
        };
    }

    /// <summary>Loads the same saved model lookup sent to Classic by GetMyUserData.</summary>
    private static JObject LoadClassicSearchUserData(User user, string key)
    {
        string data = user.GetGenericData(key, "full");
        if (string.IsNullOrWhiteSpace(data))
        {
            return null;
        }
        try
        {
            return JObject.Parse(data);
        }
        catch (JsonException)
        {
            Logs.Warning($"Classic model search skipped malformed saved {key} data.");
            return null;
        }
    }

    /// <summary>Classic card text already in the local model's metadata, without resolving its preview or serializing a card.</summary>
    private static string ClassicModelSearchText(T2IModel model)
    {
        T2IModelHandler.ModelMetadataStore metadata = model.Metadata;
        int width = model.StandardWidth <= 0 ? model.ModelClass?.StandardWidth ?? 0 : model.StandardWidth;
        int height = model.StandardHeight <= 0 ? model.ModelClass?.StandardHeight ?? 0 : model.StandardHeight;
        return string.Join('\n', metadata?.Author, model.Description, metadata?.UsageHint, metadata?.License,
            model.ModelClass?.ID ?? "no-arch", model.ModelClass?.Name, metadata?.MergedFrom,
            metadata?.Tags is null ? "" : string.Join('\n', metadata.Tags),
            metadata?.LoraDefaultWeight, ClassicSearchConfinementName(metadata?.LoraDefaultConfinement), $"{width}x{height}");
    }

    /// <summary>Classic card text already present in a remote model's cached row.</summary>
    private static string ClassicModelSearchText(JObject model)
    {
        return string.Join('\n', model["author"]?.ToString(), model["description"]?.ToString(), model["usage_hint"]?.ToString(), model["license"]?.ToString(),
            model["architecture"]?.ToString() ?? "no-arch", model["class"]?.ToString(), model["merged_from"]?.ToString(), model["tags"]?.ToString(),
            model["lora_default_weight"]?.ToString(), ClassicSearchConfinementName(model["lora_default_confinement"]?.ToString()), $"{model["standard_width"]}x{model["standard_height"]}");
    }

    /// <summary>The Classic card label for a stored LoRA confinement value.</summary>
    private static string ClassicSearchConfinementName(string value)
    {
        return value switch
        {
            "0" => "Global",
            "5" => "Base",
            "1" => "Refiner",
            "2" => "Video",
            "3" => "VideoSwap",
            _ => value
        };
    }

    /// <summary>Maps each lowercase top-level model folder to the compat classes of the classed Stable-Diffusion and LoRA models in it that the session may see.
    /// Evidence for models that report no compat class of their own. Call while holding the refresh lock.</summary>
    private static Dictionary<string, HashSet<string>> BuildCompatFolderEvidence(Session session)
    {
        Dictionary<string, HashSet<string>> evidence = [];
        foreach (string type in new string[] { "Stable-Diffusion", "LoRA" })
        {
            if (!Program.T2IModelSets.TryGetValue(type, out T2IModelHandler set))
            {
                continue;
            }
            foreach (T2IModel model in set.Models.Values)
            {
                if (session.User.IsAllowedModel(model.Name))
                {
                    ModelListWindow.AddFolderEvidence(evidence, model.Name, model.ModelClass?.CompatClass?.ID);
                }
            }
        }
        return evidence;
    }

    [API.APIDescription("Returns a list of currently loaded Stable-Diffusion models (ie at least one backend has it loaded).",
        """
            "models":
            [
                {
                    "name": "namehere",
                    // see `DescribeModel` for the full model description
                }
            ]
            """
        )]
    public static async Task<JObject> ListLoadedModels(Session session)
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        List<T2IModel> matches = [.. Program.MainSDModels.Models.Values.Where(m => m.AnyBackendsHaveLoaded && session.User.IsAllowedModel(m.Name))];
        return new JObject()
        {
            ["models"] = JArray.FromObject(matches.Select(m => m.ToNetObject()).ToList())
        };
    }

    [API.APIDescription("Forcibly loads a model immediately on some or all backends. Optional load_params carries VAE and text-encoder model names.", "\"success\": true")]
    public static async Task<JObject> SelectModel(Session session,
        [API.APIParameter("The full filepath of the model to load.")] string model,
        [API.APIParameter("The ID of a backend to load the model on, or null to load on all.")] string backendId = null,
        [API.APIParameter("Optional object of pre-load parameter ids to model names. Only VAE and text-encoder params are applied. Unknown ids and invalid names are ignored.")] JObject load_params = null)
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        JObject loadParams = null;
        if (load_params is not null && load_params.TryGetValue("load_params", out JToken token))
        {
            if (token is JObject obj)
            {
                loadParams = obj;
            }
            else if (token.Type != JTokenType.Null)
            {
                Logs.Verbose("SelectModel ignoring load_params because it is not an object.");
            }
        }
        return (await API.RunWebsocketHandlerCallDirect(SelectModelInternal, session, (model, backendId, loadParams)))[0];
    }

    [API.APIDescription("Forcibly loads a model immediately on some or all backends, with live status updates over websocket.", "\"success\": true")]
    public static async Task<JObject> SelectModelWS(WebSocket socket, Session session, string model)
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        await API.RunWebsocketHandlerCallWS(SelectModelInternal, session, (model, (string)null, (JObject)null), socket);
        await socket.SendJson(BasicAPIFeatures.GetCurrentStatusRaw(session), API.WebsocketTimeout);
        return null;
    }

    public static bool TryGetRefusalForModel(Session session, string name, out JObject refusal)
    {
        if (!session.User.IsAllowedModel(name))
        {
            Logs.Warning($"Rejected model access for model '{name}' from user {session.User.UserID}");
            refusal = new JObject() { ["error"] = "Model not found." };
            return true;
        }
        if (string.IsNullOrWhiteSpace(name))
        {
            refusal = new JObject() { ["error"] = "Invalid empty name." };
            return true;
        }
        refusal = null;
        return false;
    }

    /// <summary>Internal handler of the stable-diffusion model-load API route.</summary>
    public static async Task SelectModelInternal(Session session, (string model, string backendId, JObject loadParams) data, Action<JObject> output, bool isWS)
    {
        (string model, string backendId, JObject loadParams) = data;
        Logs.Verbose($"API request to select model '{model}' on backend '{backendId}' from user '{session.User.UserID}'");
        if (TryGetRefusalForModel(session, model, out JObject refusal))
        {
            Logs.Verbose("SelectModel refused generically");
            output(refusal);
            return;
        }
        if (!Program.MainSDModels.Models.TryGetValue(model + ".safetensors", out T2IModel actualModel) && !Program.MainSDModels.Models.TryGetValue(model, out actualModel))
        {
            Logs.Verbose("SelectModel refused due to unrecognized model");
            output(new JObject() { ["error"] = "Model not found." });
            return;
        }
        using Session.GenClaim claim = session.Claim(0, Program.Backends.EnumerateT2IBackends.Count(), 0, 0);
        if (isWS)
        {
            output(BasicAPIFeatures.GetCurrentStatusRaw(session));
        }
        T2IParamInput loadInput = ModelPreloadParams.Read(session, loadParams);
        if (!(await Program.Backends.LoadModelOnAll(actualModel, backendId is null ? null : (b => $"{b.ID}" == backendId), loadInput)))
        {
            Logs.Verbose("SelectModel refused due to LoadModel returning false");
            output(new JObject() { ["error"] = "Model failed to load." });
            return;
        }
        Logs.Verbose("SelectModel succeeded");
        output(new JObject() { ["success"] = true });
    }

    [API.APIDescription("Deletes a wildcard file.", "\"success\": true")]
    public static async Task<JObject> DeleteWildcard(Session session,
        [API.APIParameter("Exact filepath name of the wildcard.")] string card)
    {
        card = Utilities.StrictFilenameClean(card);
        if (TryGetRefusalForModel(session, card, out JObject refusal))
        {
            return refusal;
        }
        using ManyReadOneWriteLock.WriteClaim claim = Program.RefreshLock.LockWrite();
        if (!File.Exists($"{WildcardsHelper.Folder}/{card}.txt"))
        {
            return new JObject() { ["error"] = "Model not found." };
        }
        File.Delete($"{WildcardsHelper.Folder}/{card}.txt");
        if (File.Exists($"{WildcardsHelper.Folder}/{card}.jpg"))
        {
            File.Delete($"{WildcardsHelper.Folder}/{card}.jpg");
        }
        WildcardsHelper.WildcardFiles.TryRemove(card.ToLowerFast(), out _);
        return new JObject() { ["success"] = true };
    }

    [API.APIDescription("Tests how a prompt fills. Useful for testing wildcards, `<random:...`, etc.",
        """
            "result": "your filled prompt"
        """)]
    public static async Task<JObject> TestPromptFill(Session session,
        [API.APIParameter("The prompt to fill.")] string prompt)
    {
        T2IParamInput input = new(session);
        input.Set(T2IParamTypes.Seed, Random.Shared.Next(int.MaxValue));
        input.Set(T2IParamTypes.Prompt, prompt);
        input.Set(T2IParamTypes.NegativePrompt, "");
        input.ApplyLateSpecialLogic();
        return new JObject() { ["result"] = input.Get(T2IParamTypes.Prompt) };
    }

    [API.APIDescription("Edits a wildcard file.", "\"success\": true")]
    public static async Task<JObject> EditWildcard(Session session,
        [API.APIParameter("Exact filepath name of the wildcard.")] string card,
        [API.APIParameter("Newline-separated string listing of wildcard options.")] string options,
        [API.APIParameter("Image-data-string of a preview, 'clear' to remove, or null to not change.")] string preview_image = null,
        [API.APIParameter("Optional raw text of metadata to inject to the preview image.")] string preview_image_metadata = null)
    {
        card = Utilities.StrictFilenameClean(card);
        if (TryGetRefusalForModel(session, card, out JObject refusal))
        {
            return refusal;
        }
        using ManyReadOneWriteLock.WriteClaim claim = Program.RefreshLock.LockWrite();
        string path = $"{WildcardsHelper.Folder}/{card}.txt";
        string folder = Path.GetDirectoryName(path);
        Directory.CreateDirectory(folder);
        File.WriteAllBytes(path, StringConversionHelper.UTF8Encoding.GetBytes(options));
        string imgPath = $"{WildcardsHelper.Folder}/{card}.jpg";
        if (!string.IsNullOrWhiteSpace(preview_image))
        {
            if (preview_image == "clear")
            {
                if (File.Exists(imgPath))
                {
                    File.Delete(imgPath);
                }
            }
            else
            {
                ImageFile img = ImageFile.FromDataString(preview_image).ToMetadataJpg(preview_image_metadata);
                File.WriteAllBytes(imgPath, img.RawData);
            }
        }
        WildcardsHelper.WildcardFiles[card.ToLowerFast()] = new WildcardsHelper.Wildcard() { Name = card };
        Interlocked.Increment(ref ModelEditID);
        return new JObject() { ["success"] = true };
    }

    [API.APIDescription("Modifies the metadata of a model. Returns before the file update is necessarily saved.", "\"success\": true")]
    public static async Task<JObject> EditModelMetadata(Session session,
        [API.APIParameter("Exact filepath name of the model.")] string model,
        [API.APIParameter("New model `title` metadata value.")] string title,
        [API.APIParameter("New model `author` metadata value.")] string author,
        [API.APIParameter("New model `architecture` metadata value (architecture ID).")] string type,
        [API.APIParameter("New model `description` metadata value.")] string description,
        [API.APIParameter("New model `standard_width` metadata value.")] int standard_width,
        [API.APIParameter("New model `standard_height` metadata value.")] int standard_height,
        [API.APIParameter("New model `usage_hint` metadata value.")] string usage_hint,
        [API.APIParameter("New model `date` metadata value.")] string date,
        [API.APIParameter("New model `license` metadata value.")] string license,
        [API.APIParameter("New model `trigger_phrase` metadata value.")] string trigger_phrase,
        [API.APIParameter("New model `prediction_type` metadata value.")] string prediction_type,
        [API.APIParameter("New model `tags` metadata value (comma-separated list).")] string tags,
        [API.APIParameter("New model `preview_image` metadata value (image-data-string format, 'clear' to remove, or null to not change).")] string preview_image = null,
        [API.APIParameter("Optional raw text of metadata to inject to the preview image.")] string preview_image_metadata = null,
        [API.APIParameter("New model `is_negative_embedding` metadata value.")] bool is_negative_embedding = false,
        [API.APIParameter("New model `lora_default_weight` metadata value.")] string lora_default_weight = "",
        [API.APIParameter("New model `lora_default_confinement` metadata value.")] string lora_default_confinement = "",
        [API.APIParameter("The model's sub-type, eg `Stable-Diffusion`, `LoRA`, etc.")] string subtype = "Stable-Diffusion")
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        if (TryGetRefusalForModel(session, model, out JObject refusal))
        {
            return refusal;
        }
        if (!handler.Models.TryGetValue(model, out T2IModel actualModel))
        {
            return new JObject() { ["error"] = "Model not found." };
        }
        SpokeModePolicy.AssertModelTreeWriteAllowed("edit model metadata");
        lock (handler.ModificationLock)
        {
            actualModel.Title = string.IsNullOrWhiteSpace(title) ? null : title;
            actualModel.Description = description;
            if (!string.IsNullOrWhiteSpace(type) && T2IModelClassSorter.ModelClasses.TryGetValue(type.ToLowerFast(), out T2IModelClass mappedClass))
            {
                actualModel.ModelClass = mappedClass;
            }
            if (standard_width > 0)
            {
                actualModel.StandardWidth = standard_width;
            }
            if (standard_height > 0)
            {
                actualModel.StandardHeight = standard_height;
            }
            actualModel.Metadata ??= new();
            if (!string.IsNullOrWhiteSpace(preview_image))
            {
                if (preview_image == "clear")
                {
                    actualModel.PreviewImage = "imgs/model_placeholder.jpg";
                    actualModel.Metadata.PreviewImage = null;
                    actualModel.Metadata.PreviewExplicitlyCleared = true;
                }
                else
                {
                    ImageFile img = ImageFile.FromDataString(preview_image).ToMetadataJpg(preview_image_metadata);
                    if (img is not null)
                    {
                        actualModel.PreviewImage = img.AsDataString();
                        actualModel.Metadata.PreviewImage = actualModel.PreviewImage;
                        actualModel.Metadata.PreviewExplicitlyCleared = false;
                    }
                }
            }
            actualModel.Metadata.Author = author;
            actualModel.Metadata.UsageHint = usage_hint;
            actualModel.Metadata.Date = date;
            actualModel.Metadata.License = license;
            actualModel.Metadata.TriggerPhrase = trigger_phrase;
            string[] rawTags = string.IsNullOrWhiteSpace(tags) ? null : tags.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            actualModel.Metadata.Tags = T2IModel.CleanTags(rawTags);
            actualModel.Metadata.IsNegativeEmbedding = is_negative_embedding;
            actualModel.Metadata.LoraDefaultWeight = lora_default_weight;
            actualModel.Metadata.LoraDefaultConfinement = lora_default_confinement;
            actualModel.Metadata.PredictionType = string.IsNullOrWhiteSpace(prediction_type) ? null : prediction_type;
        }
        handler.ResetMetadataFrom(actualModel);
        static bool isLockError(IOException ex) => OperatingSystem.IsWindows() && (ex.HResult & 0xffff) is 32 or 33; // ERROR_SHARING_VIOLATION (used by another process), ERROR_LOCK_VIOLATION (obscure variant of same)
        try
        {
            await Task.Run(() => actualModel.ResaveModel());
        }
        catch (IOException ex) when (isLockError(ex)) // File locked, may be held by a backend, so reserve and clear them
        {
            AbstractT2IBackend[] backends = [.. Program.Backends.RunningBackendsOfType<AbstractT2IBackend>()];
            if (backends.Length == 0)
            {
                throw;
            }
            foreach (AbstractT2IBackend backend in backends)
            {
                Interlocked.Increment(ref backend.Reservations);
            }
            try
            {
                while (backends.Any(b => b.BackendData.Usages > 0 || b.BackendData.ReserveModelLoad))
                {
                    await Task.Delay(100, Program.GlobalProgramCancel);
                }
                await Task.WhenAll(backends.Select(b => b.FreeMemory(true)));
                for (int attempt = 0; attempt < 10; attempt++)
                {
                    try
                    {
                        await Task.Run(() => actualModel.ResaveModel());
                        break;
                    }
                    catch (IOException retryEx) when (isLockError(retryEx) && attempt < 9)
                    {
                        Logs.Verbose($"Lock error, will retry...");
                        await Task.Delay(500, Program.GlobalProgramCancel);
                    }
                    catch (IOException retryEx) when (isLockError(retryEx))
                    {
                        Logs.Error($"Error resaving model '{actualModel.Name}': {retryEx.ReadableString()}");
                        return new JObject() { ["error"] = "Model file is locked by another process, cannot update it." };
                    }
                }
            }
            finally
            {
                foreach (AbstractT2IBackend backend in backends)
                {
                    Interlocked.Decrement(ref backend.Reservations);
                }
                Program.Backends.CheckBackendsSignal.Set();
            }
        }
        handler.ResetMetadataFrom(actualModel);
        Interlocked.Increment(ref ModelEditID);
        return new JObject() { ["success"] = true };
    }

    /// <summary>True when a URL is one of the CivitAI image hosts <see cref="ForwardImageRequest"/> will fetch.</summary>
    public static bool IsForwardablePreviewUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return false;
        }
        return url.StartsWithFast("https://image.civitai.com/") || url.StartsWithFast("https://blobs-b2.civitai.com/");
    }

    [API.APIDescription("Fills blank model previews from adjacent image files already on disk. Does not modify model files or sidecars.",
        """
            "checked": 10,
            "updated": 2,
            "names": ["folder/a.safetensors"]
        """)]
    public static Task<JObject> RefreshModelPreviews(Session session,
        [API.APIParameter("Model sub-type, such as `LoRA` or `Stable-Diffusion`. Empty, or `all`, checks every sub-type.")] string subtype = "",
        [API.APIParameter("Optional case-sensitive model-name prefix. `folder` matches `folder/a.safetensors`.")] string path = "",
        [API.APIParameter("Optional exact model name. When set, only that model is checked.")] string model = "")
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        List<T2IModelHandler> handlers = [];
        if (string.IsNullOrWhiteSpace(subtype) || subtype == "all")
        {
            handlers.AddRange(Program.T2IModelSets.Values);
        }
        else if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler oneHandler))
        {
            return Task.FromResult(new JObject() { ["error"] = "Invalid sub-type." });
        }
        else
        {
            handlers.Add(oneHandler);
        }
        if (!string.IsNullOrWhiteSpace(model) && TryGetRefusalForModel(session, model, out JObject refusal))
        {
            return Task.FromResult(refusal);
        }
        int checkedCount = 0;
        int updated = 0;
        List<string> names = [];
        foreach (T2IModelHandler handler in handlers)
        {
            int room = T2IModelHandler.PreviewRefreshNameLimit - names.Count;
            T2IModelHandler.PreviewRefreshCounts part = handler.RefreshMissingPreviews(path, model, session.User.IsAllowedModel, room);
            checkedCount += part.Checked;
            updated += part.Updated;
            names.AddRange(part.Names);
        }
        if (!string.IsNullOrWhiteSpace(model) && checkedCount == 0)
        {
            return Task.FromResult(new JObject() { ["error"] = "Model not found." });
        }
        if (updated > 0)
        {
            Interlocked.Increment(ref ModelEditID);
        }
        return Task.FromResult(new JObject()
        {
            ["checked"] = checkedCount,
            ["updated"] = updated,
            ["names"] = JArray.FromObject(names)
        });
    }

    [API.APIDescription("Saves a JPEG preview beside a model and updates the metadata cache only. Does not resave the model or its .swarm.json sidecar.",
        """
            "success": true,
            "preview_image": "/ViewSpecial/LoRA/folder/model.safetensors?editid=1"
        """)]
    public static async Task<JObject> SaveModelPreviewImage(Session session,
        [API.APIParameter("Exact model name.")] string model,
        [API.APIParameter("The model's sub-type, eg `Stable-Diffusion`, `LoRA`, etc.")] string subtype = "Stable-Diffusion",
        [API.APIParameter("Image data-string (`data:image/...;base64,...`). Used when set.")] string image = null,
        [API.APIParameter("Remote preview URL on an allowed CivitAI image host. Used when `image` is empty.")] string url = null)
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        if (TryGetRefusalForModel(session, model, out JObject refusal))
        {
            return refusal;
        }
        if (!handler.Models.TryGetValue(model, out T2IModel actualModel))
        {
            return new JObject() { ["error"] = "Model not found." };
        }
        SpokeModePolicy.AssertModelTreeWriteAllowed("save a model preview image");
        byte[] raw;
        MediaType type;
        if (!string.IsNullOrWhiteSpace(image))
        {
            try
            {
                ImageFile parsed = ImageFile.FromDataString(image);
                raw = parsed.RawData;
                type = parsed.Type;
            }
            catch (Exception ex)
            {
                Logs.Warning($"SaveModelPreviewImage could not read image data for '{model}': {ex.ReadableString()}");
                return new JObject() { ["error"] = "Could not read that image." };
            }
        }
        else if (!string.IsNullOrWhiteSpace(url))
        {
            if (!IsForwardablePreviewUrl(url))
            {
                return new JObject() { ["error"] = "Invalid URL." };
            }
            try
            {
                raw = await Utilities.UtilWebClient.GetByteArrayAsync(url);
            }
            catch (Exception ex)
            {
                Logs.Warning($"While fetching preview '{url}', got exception: {ex.ReadableString()}");
                return new JObject() { ["error"] = $"{ex.GetType().Name}: {ex.Message}" };
            }
            string ext = url.Before('?').AfterLast('.');
            type = MediaType.GetByExtension(ext) ?? MediaType.ImageJpg;
        }
        else
        {
            return new JObject() { ["error"] = "No image given." };
        }
        try
        {
            handler.StorePreviewJpeg(actualModel, new Image(raw, type));
        }
        catch (SwarmReadableErrorException ex)
        {
            return new JObject() { ["error"] = ex.Message };
        }
        Interlocked.Increment(ref ModelEditID);
        string previewUrl = actualModel.ToNetObject(dataImgs: false).Value<string>("preview_image");
        return new JObject()
        {
            ["success"] = true,
            ["preview_image"] = previewUrl
        };
    }

    [API.APIDescription("Gets the raw headers of a model as raw JSON.", "\"headers\": { \"diffusion_model.some.key\": { \"dtype\": \"BF16\", ... }, ... }")]
    public static async Task<JObject> GetModelHeaders(Session session,
        [API.APIParameter("Exact filepath name of the model.")] string model,
        [API.APIParameter("The model's sub-type, eg `Stable-Diffusion`, `LoRA`, etc.")] string subtype = "Stable-Diffusion")
    {
        using ManyReadOneWriteLock.ReadClaim claim = Program.RefreshLock.LockRead();
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        if (TryGetRefusalForModel(session, model, out JObject refusal))
        {
            return refusal;
        }
        if (!handler.Models.TryGetValue(model, out T2IModel actualModel))
        {
            return new JObject() { ["error"] = "Model not found." };
        }
        return new JObject() { ["headers"] = T2IModel.GetMetadataHeaderFrom(actualModel.RawFilePath) };
    }

    public static AsciiMatcher TokenTextLimiter = new(AsciiMatcher.BothCaseLetters + AsciiMatcher.Digits + " -_.,/");

    [API.APIDescription("Downloads a model to the server with websocket progress updates, then refreshes local and remote model inventories before reporting success.", "")]
    public static async Task<JObject> DoModelDownloadWS(Session session, WebSocket ws,
        [API.APIParameter("The URL to download a model from.")] string url,
        [API.APIParameter("The model's sub-type, eg `Stable-Diffusion`, `LoRA`, etc.")] string type,
        [API.APIParameter("The filename to use for the model.")] string name,
        [API.APIParameter("Optional raw text of JSON metadata to inject to the model.")] string metadata = null)
    {
        if (!url.StartsWith("http://") && !url.StartsWith("https://"))
        {
            await ws.SendAndReportError($"User '{session.User.UserID}' trying to download a model", "Invalid URL.", API.WebsocketTimeout);
            return null;
        }
        name = Utilities.StrictFilenameClean(name.Replace(' ', '_'));
        if (TryGetRefusalForModel(session, name, out JObject refusal))
        {
            await ws.SendJson(refusal, API.WebsocketTimeout);
            return null;
        }
        bool diffusionModels = type == "Diffusion-Models";
        if (diffusionModels)
        {
            type = "Stable-Diffusion";
        }
        if (!Program.T2IModelSets.TryGetValue(type, out T2IModelHandler handler))
        {
            await ws.SendAndReportError($"User '{session.User.UserID}' trying to download a model", "Invalid type.", API.WebsocketTimeout);
            return null;
        }
        string extension = "safetensors";
        string folder = handler.DownloadFolderPath;
        if (url.EndsWith(".gguf"))
        {
            extension = "gguf";
            if (type == "Stable-Diffusion")
            {
                diffusionModels = true;
            }
        }
        if (diffusionModels)
        {
            folder += "/../diffusion_models"; // Hacky but oughtta do, diffusion_models is a silly special case
        }
        string originalUrl = url;
        url = url.Before('#');
        try
        {
            SpokeModePolicy.AssertModelTreeWriteAllowed("download a model");
            string outPath = $"{folder}/{name}.{extension}";
            if (File.Exists(outPath))
            {
                await ws.SendAndReportError($"User '{session.User.UserID}' trying to download a model", "Model at that save path already exists.", API.WebsocketTimeout);
                return null;
            }
            string tempPath = $"{folder}/{name}.download.tmp";
            if (File.Exists(tempPath))
            {
                File.Delete(tempPath);
            }
            Directory.CreateDirectory(Path.GetDirectoryName(outPath));
            Logs.Debug($"Will download model from '{url}' to '{Path.GetFullPath(outPath)}'");
            using CancellationTokenSource canceller = new();
            Task downloading = Utilities.DownloadFile(url, tempPath, (progress, total, perSec) =>
            {
                ws.SendJsonNoError(new JObject()
                {
                    ["current_percent"] = progress / (double)total,
                    ["overall_percent"] = 0.2,
                    ["per_second"] = perSec
                }, API.WebsocketTimeout).Wait();
            }, canceller, originalUrl, session: session);
            Task listenForSignal = Utilities.RunCheckedTask(async () =>
            {
                while (true)
                {
                    while (ws.State == WebSocketState.Connecting)
                    {
                        await Task.Delay(TimeSpan.FromSeconds(0.1), Program.GlobalProgramCancel);
                    }
                    if (ws.State != WebSocketState.Open || ws.CloseStatus.HasValue || downloading.IsCompleted)
                    {
                        break;
                    }
                    JObject data = await ws.ReceiveJson(1024 * 1024, true);
                    if (data is null)
                    {
                        continue;
                    }
                    Logs.Verbose($"Model download websocket inbound: {data}");
                    if (data.TryGetValue("signal", out JToken signal))
                    {
                        string cmd = $"{signal}".ToLowerFast();
                        if (cmd == "cancel")
                        {
                            canceller.Cancel();
                        }
                    }
                }
            });
            await downloading;
            File.Move(tempPath, outPath);
            if (!string.IsNullOrWhiteSpace(metadata))
            {
                File.WriteAllText($"{folder}/{name}.swarm.json", metadata);
            }
            using (ManyReadOneWriteLock.WriteClaim claim = Program.RefreshLock.LockWrite())
            {
                handler.Refresh();
                Interlocked.Increment(ref ModelEditID);
            }
            try
            {
                if (Program.ServerSettings.Paths.DownloaderAlwaysResave && extension == "safetensors")
                {
                    if (handler.Models.TryGetValue($"{name}.safetensors", out T2IModel model))
                    {
                        model.ResaveModel();
                    }
                    else
                    {
                        Logs.Warning($"Could not resave model '{name}.safetensors' as it has not shown up in the backing handler. Something may have gone wrong.");
                    }
                }
            }
            catch (Exception ex)
            {
                Logs.Error($"Model '{name}' downloaded locally, but post-download resave failed: {ex.ReadableString()}");
                try
                {
                    await Program.Backends.RefreshRemoteModelInventoriesAsync();
                }
                catch (Exception refreshEx)
                {
                    Logs.Error($"Remote model inventories also failed to refresh after downloading '{name}': {refreshEx.ReadableString()}");
                }
                await ws.SendJson(new JObject()
                {
                    ["error"] = "Model saved locally, but metadata processing failed. Refresh remote backends if they remain blocked.",
                    ["error_id"] = "model_postprocess_failed",
                    ["local_mutation_completed"] = true
                }, API.WebsocketTimeout);
                return null;
            }
            try
            {
                await Program.Backends.RefreshRemoteModelInventoriesAsync();
            }
            catch (Exception ex)
            {
                Logs.Error($"Model '{name}' downloaded locally, but remote model inventories failed to refresh: {ex.ReadableString()}");
                await ws.SendJson(new JObject()
                {
                    ["error"] = "Model saved locally. Refresh remote backends before remote generation.",
                    ["error_id"] = "remote_inventory_refresh_failed",
                    ["local_mutation_completed"] = true
                }, API.WebsocketTimeout);
                return null;
            }
            await ws.SendJson(new JObject() { ["success"] = true }, API.WebsocketTimeout);
        }
        catch (SwarmReadableErrorException userErr)
        {
            await ws.SendAndReportError($"User '{session.User.UserID}' trying to download a model, got error", userErr.Message, API.WebsocketTimeout);
            return null;
        }
        catch (TaskCanceledException)
        {
            await ws.SendAndReportError($"User '{session.User.UserID}' trying to download a model", "Download was cancelled.", API.WebsocketTimeout);
            return null;
        }
        catch (Exception ex)
        {
            Logs.Warning($"Failed to download the model due to internal exception: {ex.ReadableString()}");
            await ws.SendJson(new JObject() { ["error"] = "Failed to download the model due to internal exception." }, API.WebsocketTimeout);
        }
        return null;
    }

    [API.APIDescription("Gets or creates a valid tensor hash for the requested model.", "\"hash\": \"0xABC123\"")]
    public static async Task<JObject> GetModelHash(Session session,
        [API.APIParameter("Full filepath name of the model being requested.")] string modelName,
        [API.APIParameter("What model sub-type to use, can be eg `LoRA` or `Stable-Diffusion` or etc.")] string subtype = "Stable-Diffusion")
    {
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        T2IModel match = null;
        if (session.User.IsAllowedModel(modelName))
        {
            if (handler.Models.TryGetValue(modelName + ".safetensors", out T2IModel model))
            {
                match = model;
            }
            else if (handler.Models.TryGetValue(modelName, out model))
            {
                match = model;
            }
        }
        if (match is null)
        {
            return new JObject() { ["error"] = "Model not found." };
        }
        return new JObject() { ["hash"] = match.GetOrGenerateTensorHashSha256(updateCache: true, resave: false) };
    }

    public static AsciiMatcher MetadataUrlAllowedChars = new(AsciiMatcher.BothCaseLetters + AsciiMatcher.Digits + "/\\-_.?=&%");

    [API.APIDescription("Forwards a metadata request, eg to civitai API.", "")]
    public static async Task<JObject> ForwardMetadataRequest(Session session, string url)
    {
        if (url.StartsWithFast("https://civitai.com/"))
        {
            url = $"https://civitai.red/{url["https://civitai.com/".Length..]}";
        }
        if (!url.StartsWithFast("https://civitai.red/"))
        {
            return new JObject() { ["error"] = "Invalid URL." };
        }
        string resp;
        try
        {
            resp = await Utilities.UtilWebClient.GetStringAsync(url);
        }
        catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // CivitAI answers 404 for any model it does not know, which is routine during bulk hash lookups.
            return new JObject() { ["error"] = "Not found on CivitAI.", ["quiet"] = true };
        }
        catch (Exception ex)
        {
            Logs.Warning($"While making metadata request to '{url}', got exception: {ex.ReadableString()}");
            return new JObject() { ["error"] = $"{ex.GetType().Name}: {ex.Message}" };
        }
        try
        {
            return new JObject() { ["response"] = resp.ParseToJson() };
        }
        catch (Exception ex)
        {
            Logs.Warning($"While parsing JSON response from '{url}', got exception: {ex.ReadableString()}");
            return new JObject() { ["error"] = $"{ex.GetType().Name}: {ex.Message}" };
        }
    }

    [API.APIDescription("Forwards an image file request, eg to civitai image CDN.", "\"image\": \"data:image/jpeg;base64,...\"")]
    public static async Task<JObject> ForwardImageRequest(Session session, string url)
    {
        if (!IsForwardablePreviewUrl(url))
        {
            return new JObject() { ["error"] = "Invalid URL." };
        }
        byte[] data;
        try
        {
            data = await Utilities.UtilWebClient.GetByteArrayAsync(url);
        }
        catch (Exception ex)
        {
            Logs.Warning($"While making image request to '{url}', got exception: {ex.ReadableString()}");
            return new JObject() { ["error"] = $"{ex.GetType().Name}: {ex.Message}" };
        }
        string ext = url.Before('?').AfterLast('.');
        MediaType type = MediaType.GetByExtension(ext) ?? MediaType.ImageJpg;
        return new JObject() { ["image"] = new Image(data, type).AsDataString() };
    }

    /// <summary>Internal call for model/image delete to clean up folders recursively.</summary>
    static void AutoFolderRemove(T2IModelHandler handler, string path)
    {
        if (Directory.EnumerateFileSystemEntries(path).Any())
        {
            return;
        }
        string proper = Path.GetFullPath(path);
        if (handler.FolderPaths.Any(preserve => Path.GetFullPath(preserve) == proper))
        {
            return;
        }
        string parent = Path.GetDirectoryName(path);
        Directory.Delete(path);
        AutoFolderRemove(handler, parent);
    }

    [API.APIDescription("Deletes a model from storage.", "\"success\": \"true\"")]
    public static async Task<JObject> DeleteModel(Session session,
        [API.APIParameter("Full filepath name of the model being deleted.")] string modelName,
        [API.APIParameter("What model sub-type to use, can be eg `LoRA` or `Stable-Diffusion` or etc.")] string subtype = "Stable-Diffusion")
    {
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        using (ManyReadOneWriteLock.WriteClaim claim = Program.RefreshLock.LockWrite())
        {
            T2IModel match = null;
            if (session.User.IsAllowedModel(modelName))
            {
                if (handler.Models.TryGetValue(modelName + ".safetensors", out T2IModel model))
                {
                    match = model;
                }
                else if (handler.Models.TryGetValue(modelName, out model))
                {
                    match = model;
                }
            }
            if (match is null)
            {
                return new JObject() { ["error"] = "Model not found." };
            }
            SpokeModePolicy.AssertModelTreeWriteAllowed("delete a model");
            Action<string> deleteFile = Program.ServerSettings.Paths.RecycleDeletedImages ? Utilities.SendFileToRecycle : File.Delete;
            void doDelete(string path)
            {
                deleteFile(path);
                string fileBase = Path.GetFullPath(path).BeforeLast('.');
                foreach (string str in T2IModelHandler.AllModelAttachedExtensions)
                {
                    string altFile = $"{fileBase}{str}";
                    if (File.Exists(altFile))
                    {
                        deleteFile(altFile);
                    }
                }
                AutoFolderRemove(handler, Path.GetDirectoryName(path));
            }
            doDelete(match.RawFilePath);
            if (Program.ServerSettings.Paths.EditMetadataAcrossAllDups)
            {
                foreach (string altPath in match.OtherPaths)
                {
                    doDelete(altPath);
                }
            }
            handler.Refresh();
            Interlocked.Increment(ref ModelEditID);
        }
        try
        {
            await Program.Backends.RefreshRemoteModelInventoriesAsync();
        }
        catch (Exception ex)
        {
            Logs.Error($"Model '{modelName}' deleted locally, but remote model inventories failed to refresh: {ex.ReadableString()}");
            return new JObject()
            {
                ["error"] = "Model deleted locally. Refresh remote backends before remote generation.",
                ["error_id"] = "remote_inventory_refresh_failed",
                ["local_mutation_completed"] = true
            };
        }
        return new JObject() { ["success"] = true };
    }

    [API.APIDescription("Renames a model file, moving it within the model folder (allowing change of subfolders).", "\"success\": \"true\"")]
    public static async Task<JObject> RenameModel(Session session,
        [API.APIParameter("Full filepath name of the model being renamed.")] string oldName,
        [API.APIParameter("New full filepath name for the model.")] string newName,
        [API.APIParameter("What model sub-type to use, can be eg `LoRA` or `Stable-Diffusion` or etc.")] string subtype = "Stable-Diffusion")
    {
        if (!Program.T2IModelSets.TryGetValue(subtype, out T2IModelHandler handler))
        {
            return new JObject() { ["error"] = "Invalid sub-type." };
        }
        using (ManyReadOneWriteLock.WriteClaim claim = Program.RefreshLock.LockWrite())
        {
            T2IModel match = null;
            if (session.User.IsAllowedModel(oldName))
            {
                if (handler.Models.TryGetValue(oldName + ".safetensors", out T2IModel model))
                {
                    oldName += ".safetensors";
                    match = model;
                }
                else if (handler.Models.TryGetValue(oldName, out model))
                {
                    match = model;
                }
            }
            if (match is null)
            {
                return new JObject() { ["error"] = "Model not found." };
            }
            (string oldNameNoExt, string ext) = match.Name.BeforeAndAfterLast('.');
            newName = newName.BeforeLast('.');
            newName = Utilities.StrictFilenameClean(newName).Trim().Trim('/').Replace(' ', '_');
            if (string.IsNullOrWhiteSpace(newName) || !session.User.IsAllowedModel(newName))
            {
                return new JObject() { ["error"] = "Model new name is not valid." };
            }
            if (handler.Models.TryGetValue(newName + ".safetensors", out _) || handler.Models.TryGetValue(newName, out _))
            {
                return new JObject() { ["error"] = "Model new name is already taken by an existing model." };
            }
            if (!match.RawFilePath.EndsWith(oldName))
            {
                Logs.Debug($"Model path {match.RawFilePath} does not end with {oldName}??");
                return new JObject() { ["error"] = "Paths are being mishandled by the system. Cannot rename. (Please report this bug)" };
            }
            SpokeModePolicy.AssertModelTreeWriteAllowed("rename a model");
            void doMoveNow(string oldPath)
            {
                string relevantRoot = oldPath[..^oldName.Length];
                Directory.CreateDirectory($"{relevantRoot}/{Path.GetDirectoryName(newName)}");
                File.Move(oldPath, $"{relevantRoot}/{newName}.{ext}");
                foreach (string str in T2IModelHandler.AllModelAttachedExtensions)
                {
                    string altFile = $"{relevantRoot}/{oldNameNoExt}{str}";
                    if (File.Exists(altFile))
                    {
                        File.Move(altFile, $"{relevantRoot}/{newName}{str}");
                    }
                }
                AutoFolderRemove(handler, Path.GetDirectoryName(oldPath));
            }
            doMoveNow(match.RawFilePath);
            if (Program.ServerSettings.Paths.EditMetadataAcrossAllDups)
            {
                foreach (string altPath in match.OtherPaths)
                {
                    doMoveNow(altPath);
                }
            }
            handler.Refresh();
            Interlocked.Increment(ref ModelEditID);
        }
        try
        {
            await Program.Backends.RefreshRemoteModelInventoriesAsync();
        }
        catch (Exception ex)
        {
            Logs.Error($"Model '{oldName}' renamed locally to '{newName}', but remote model inventories failed to refresh: {ex.ReadableString()}");
            return new JObject()
            {
                ["error"] = "Model renamed locally. Refresh remote backends before remote generation.",
                ["error_id"] = "remote_inventory_refresh_failed",
                ["local_mutation_completed"] = true
            };
        }
        return new JObject() { ["success"] = true };
    }
}
