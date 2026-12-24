using FreneticUtilities.FreneticExtensions;
using Newtonsoft.Json.Linq;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;

namespace SwarmUI.Core;

/// <summary>Spoke-only local cache for model files, filled in the background after a job.
/// <para>A spoke reads the hub's model tree over the network. The tree is the inventory of record and stays
/// read-only, but pulling a multi-GB checkpoint across the link on every cold load is the dominant cost of a
/// remote generation. When <see cref="Settings.PathsData.SpokeModelCache"/> is set, each job queues a copy of
/// every model file it named to the same relative path under that root, and ComfyUI is given the root as its
/// first model path, so every later cold load is local. The inventory is never pointed at the cache: names come
/// from the shared tree, so the hub/spoke inventory contract is unaffected and a cache that is missing or empty
/// only costs speed, never correctness.</para>
/// <para>Copies never run in the request path. An earlier version copied before submitting the workflow, which
/// held the spoke silent for the length of the copy; the hub's claim on the job timed out and the generation
/// was reported as interrupted. The copy is now queued when the job finishes, runs on a background task, and is
/// serialized so at most one stream competes with live generations for the link. The first cold load of a
/// model therefore still crosses the network exactly as before; the second does not.</para>
/// <para>The cache is an accelerator, not a dependency. Any failure to fill it is logged and swallowed.</para></summary>
public static class SpokeModelCache
{
    /// <summary>True when this process is a spoke with a configured cache root.</summary>
    public static bool Enabled => SpokeModePolicy.IsActive && SpokeModePolicy.CacheRoot is not null;

    /// <summary>Node input names that carry a model filename. <see cref="Builtin_ComfyUIBackend.ComfyUser.ModelNameInputNames"/>
    /// covers the path-format fixer's needs; this adds the loaders it does not touch because their values never need
    /// slash normalisation but do name a file on disk.</summary>
    public static readonly HashSet<string> ModelFileInputNames = ["ckpt_name", "unet_name", "vae_name", "lora_name", "lora_names", "clip_name", "control_net_name", "style_model_name", "model_path", "embed_name"];

    /// <summary>Which model sets to try first for a given input name. Names can legitimately repeat across sets (a
    /// 'foo/bar.safetensors' LoRA and checkpoint), so the loader's own type narrows the lookup before the fallback
    /// tries every set.</summary>
    public static readonly Dictionary<string, string[]> PreferredSetsByInput = new()
    {
        ["ckpt_name"] = ["Stable-Diffusion"],
        ["unet_name"] = ["Stable-Diffusion"],
        ["vae_name"] = ["VAE"],
        ["lora_name"] = ["LoRA"],
        ["lora_names"] = ["LoRA"],
        ["clip_name"] = ["Clip", "ClipVision"],
        ["control_net_name"] = ["ControlNet"],
        ["embed_name"] = ["Embedding"],
    };

    /// <summary>One lock per cache target, so two jobs that name the same uncached model produce one copy rather
    /// than racing to write the same file.</summary>
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> TargetLocks = new();

    /// <summary>Serializes background copies. The link to the shared tree is the bottleneck a live generation is
    /// also using, so one copy at a time bounds the contention.</summary>
    private static readonly SemaphoreSlim CopyQueue = new(1, 1);

    /// <summary>Coalesces queued jobs before they allocate a waiting background task.</summary>
    private static readonly ConcurrentDictionary<string, byte> PendingTargets = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Retries a failed target at most once in five minutes, unless a known shared source changes.</summary>
    private static readonly ConcurrentDictionary<string, (SourceStamp? Source, long RetryAt)> FailedTargets = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Maximum time without progress on an active copy operation.</summary>
    private static readonly TimeSpan NoProgressTimeout = TimeSpan.FromMinutes(2);

    /// <summary>The source size and modification time used for freshness and cooldown checks.</summary>
    private readonly record struct SourceStamp(long Length, DateTime Modified);

    private static readonly StringComparison PathComparison = RuntimeInformation.IsOSPlatform(OSPlatform.Windows) ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    /// <summary>Returns the path of <paramref name="rawFilePath"/> relative to whichever configured model root
    /// contains it, or null when it lives under none of them (or under the cache root itself). The relative path
    /// is what keeps the cache a mirror: the same folder names ComfyUI is told about on the shared side resolve
    /// identically on the cached side.</summary>
    public static string RelativeToModelRoot(string rawFilePath)
    {
        if (string.IsNullOrWhiteSpace(rawFilePath))
        {
            return null;
        }
        string full = Path.GetFullPath(rawFilePath);
        string cache = SpokeModePolicy.CacheRoot;
        if (cache is not null && IsUnder(full, cache))
        {
            return null;
        }
        foreach (string root in Program.ServerSettings.Paths.ActualModelRoots)
        {
            string rootFull = Path.GetFullPath(root);
            if (IsUnder(full, rootFull))
            {
                return Path.GetRelativePath(rootFull, full);
            }
        }
        return null;
    }

    /// <summary>True when <paramref name="fullPath"/> is inside <paramref name="root"/>, with a separator boundary so
    /// 'E:\models2' is not mistaken for a child of 'E:\models'.</summary>
    public static bool IsUnder(string fullPath, string root)
    {
        string rootNorm = Path.TrimEndingDirectorySeparator(root);
        return fullPath.Equals(rootNorm, PathComparison) || fullPath.StartsWith(rootNorm + Path.DirectorySeparatorChar, PathComparison) || fullPath.StartsWith(rootNorm + Path.AltDirectorySeparatorChar, PathComparison);
    }

    /// <summary>Where <paramref name="model"/> would live in the cache, or null when it is not cacheable (not under a
    /// model root, or already the cached copy).</summary>
    public static string CacheTargetFor(T2IModel model)
    {
        string relative = RelativeToModelRoot(model?.RawFilePath);
        return relative is null ? null : Path.GetFullPath(Path.Combine(SpokeModePolicy.CacheRoot, relative));
    }

    /// <summary>Ensures the cache holds a byte-complete copy of <paramref name="model"/>. Returns true when the file
    /// is now cached (whether it already was or was just copied), false when it was not cacheable or the copy failed.
    /// Never throws for a failed copy - see the class remarks - but does propagate cancellation so an interrupted
    /// generation stops copying too, with the partial file removed.</summary>
    public static Task<bool> EnsureCached(T2IModel model, CancellationToken cancel = default)
    {
        return EnsureCached(model, cancel, NoProgressTimeout, OpenSource);
    }

    /// <summary>Fills one cache entry, with an injectable source stream and timeout for I/O failure tests.</summary>
    internal static async Task<bool> EnsureCached(T2IModel model, CancellationToken cancel, TimeSpan stallTimeout, Func<string, Stream> openSource)
    {
        if (!Enabled || model is null)
        {
            return false;
        }
        string target = CacheTargetFor(model);
        if (target is null)
        {
            return false;
        }
        string source = model.RawFilePath;
        SemaphoreSlim gate = TargetLocks.GetOrAdd(target, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancel);
        string partial = $"{target}.partial";
        SourceStamp? sourceStamp = null;
        try
        {
            FailedTargets.TryGetValue(target, out (SourceStamp? Source, long RetryAt) failure);
            if (failure.Source is null && Environment.TickCount64 < failure.RetryAt)
            {
                return false;
            }
            sourceStamp = await ReadSourceStamp(source, stallTimeout, cancel);
            if (sourceStamp is not SourceStamp stamp)
            {
                Logs.Warning($"[SpokeCache] Source for '{model.Name}' is missing at '{source}'; not caching.");
                return false;
            }
            FileInfo targetInfo = new(target);
            if (targetInfo.Exists && targetInfo.Length == stamp.Length && targetInfo.LastWriteTimeUtc == stamp.Modified)
            {
                FailedTargets.TryRemove(target, out _);
                Logs.Verbose($"[SpokeCache] '{model.Name}' already cached.");
                return true;
            }
            if (failure.Source == stamp && Environment.TickCount64 < failure.RetryAt)
            {
                return false;
            }
            cancel.ThrowIfCancellationRequested();
            SpokeModePolicy.AssertSpokeCacheWriteAllowed(target, $"cache model '{model.Name}'");
            // Retire a stale entry BEFORE the expensive transfer. Windows model mappings can deny replacement
            // even with a writable ACL. If this rename is blocked, no multi-GB source stream is opened.
            if (targetInfo.Exists)
            {
                string retired = $"{target}.{Guid.NewGuid():N}.stale";
                File.Move(target, retired);
                TryDelete(retired);
            }
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            // Written to a sibling temp name and moved into place so a reader can never observe a half-written
            // model at the real path. ComfyUI resolves by existence, so a partial file at the final name would be
            // picked up and fail deep inside a loader with an unhelpful error.
            long startTime = Environment.TickCount64;
            Logs.Info($"[SpokeCache] Caching '{model.Name}' ({stamp.Length / (1024 * 1024)} MB) to local cache...");
            await CopyToPartial(source, partial, cancel, stallTimeout, openSource);
            long written = new FileInfo(partial).Length;
            if (written != stamp.Length)
            {
                throw new IOException($"copied {written} bytes but source is {stamp.Length}");
            }
            if (await ReadSourceStamp(source, stallTimeout, cancel) != stamp)
            {
                throw new IOException("shared source changed while copying");
            }
            cancel.ThrowIfCancellationRequested();
            File.SetLastWriteTimeUtc(partial, stamp.Modified);
            File.Move(partial, target, true);
            FailedTargets.TryRemove(target, out _);
            double seconds = (Environment.TickCount64 - startTime) / 1000.0;
            Logs.Info($"[SpokeCache] Cached '{model.Name}' in {seconds:0.0}s. Future loads on this spoke are local.");
            return true;
        }
        catch (OperationCanceledException)
        {
            TryDelete(partial);
            Logs.Info($"[SpokeCache] Copy of '{model.Name}' interrupted.");
            throw;
        }
        catch (Exception ex)
        {
            TryDelete(partial);
            cancel.ThrowIfCancellationRequested();
            FailedTargets[target] = (sourceStamp, Environment.TickCount64 + 300_000);
            string reason = ex is TimeoutException ? $"no copy progress for {stallTimeout.TotalSeconds:g} seconds" : ex.ReadableString();
            Logs.Warning($"[SpokeCache] Failed to cache '{model.Name}': {reason}. Will retry after five minutes; generation uses the shared tree.");
            return false;
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>Reads the shared file's current size and write time away from the cache worker.</summary>
    private static async Task<SourceStamp?> ReadSourceStamp(string source, TimeSpan stallTimeout, CancellationToken cancel)
    {
        Task<SourceStamp?> stat = Task.Run<SourceStamp?>(() =>
        {
            FileInfo info = new(source);
            return info.Exists ? new SourceStamp(info.Length, info.LastWriteTimeUtc) : null;
        }, cancel);
        await WaitForSourceOperation(stat, stallTimeout, cancel);
        return await stat;
    }

    /// <summary>Opens a model with asynchronous sequential reads and no write access.</summary>
    private static Stream OpenSource(string source)
    {
        return new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20, FileOptions.Asynchronous | FileOptions.SequentialScan);
    }

    /// <summary>Bounds each active read and write. Idle waits occur between blocks, outside the timeout.</summary>
    private static async Task CopyToPartial(string source, string partial, CancellationToken cancel, TimeSpan stallTimeout, Func<string, Stream> openSource)
    {
        Task<Stream> opening = Task.Run(() => openSource(source), cancel);
        await WaitForSourceOperation(opening, stallTimeout, cancel, () => opening.Result.Dispose());
        Stream input = await opening;
        CancellationTokenSource abort = new();
        CancellationToken transferCancel = abort.Token;
        Task<int> reading = null;
        FileStream stalledOutput = null;
        Task writing = null;
        try
        {
            // A retry must get a new file even if a timed-out write still holds the deleted file open.
            File.Delete(partial);
            // Blocks already have a buffer. Avoid another buffer that would need flushing after a stall.
            FileStream output = new(partial, FileMode.CreateNew, FileAccess.Write, FileShare.Delete, 1, FileOptions.Asynchronous | FileOptions.SequentialScan);
            try
            {
                byte[] buffer = new byte[1 << 20];
                while (true)
                {
                    await WaitForIdle(cancel);
                    cancel.ThrowIfCancellationRequested();
                    // Even entering ReadAsync can block on the share. Keep that call off the cache worker.
                    reading = Task.Run(() => input.ReadAsync(buffer.AsMemory(), transferCancel).AsTask(), transferCancel);
                    int read = await reading.WaitAsync(stallTimeout, cancel);
                    reading = null;
                    if (read == 0)
                    {
                        break;
                    }
                    cancel.ThrowIfCancellationRequested();
                    writing = Task.Run(() => output.WriteAsync(buffer.AsMemory(0, read), transferCancel).AsTask(), transferCancel);
                    await writing.WaitAsync(stallTimeout, cancel);
                    writing = null;
                }
            }
            finally
            {
                if (writing is not null && !writing.IsCompleted)
                {
                    stalledOutput = output;
                }
                else
                {
                    output.Dispose();
                }
            }
        }
        catch
        {
            _ = AbortCopy(input, reading, stalledOutput, writing, abort);
            throw;
        }
        abort.Dispose();
        await WaitForSourceOperation(Task.Run(input.Dispose), stallTimeout, cancel);
    }

    /// <summary>Bounds source metadata, open and close operations and observes any late completion.</summary>
    private static async Task WaitForSourceOperation(Task operation, TimeSpan stallTimeout, CancellationToken cancel, Action release = null)
    {
        try
        {
            await operation.WaitAsync(stallTimeout, cancel);
        }
        catch
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    await operation;
                    release?.Invoke();
                }
                catch (Exception)
                {
                    // The cache worker already handled the failure.
                }
            });
            throw;
        }
    }

    /// <summary>Requests cancellation and closes busy streams independently so blocked I/O cannot hold the copy queue.</summary>
    private static async Task AbortCopy(Stream input, Task<int> reading, Stream stalledOutput, Task writing, CancellationTokenSource abort)
    {
        try
        {
            Task stopping = abort.CancelAsync();
            Task closeInput = Task.Run(input.Dispose);
            Task closeOutput = stalledOutput is null ? Task.CompletedTask : Task.Run(stalledOutput.Dispose);
            await Task.WhenAll(stopping, closeInput, closeOutput, reading ?? Task.CompletedTask, writing ?? Task.CompletedTask);
        }
        catch (Exception)
        {
            // The abandoned read has no access to the local partial file.
        }
        finally
        {
            abort.Dispose();
        }
    }

    /// <summary>Queues a background cache fill for every model a ComfyUI workflow names. Returns immediately; the
    /// copies run one at a time on a checked task and never surface an exception to the caller. Safe to call from
    /// a finally block: a job that failed or was interrupted still named real models worth caching.</summary>
    public static void QueueWorkflowCache(JObject workflow)
    {
        if (!Enabled || workflow is null)
        {
            return;
        }
        HashSet<T2IModel> models;
        try
        {
            models = CollectWorkflowModels(workflow);
        }
        catch (Exception ex)
        {
            Logs.Warning($"[SpokeCache] Could not read models from workflow: {ex.ReadableString()}");
            return;
        }
        if (models.Count == 0)
        {
            return;
        }
        foreach (T2IModel model in models)
        {
            _ = QueueModelCache(model, Program.GlobalProgramCancel, NoProgressTimeout, OpenSource);
        }
    }

    /// <summary>Coalesces requests for one model and runs the cache fill when the copy queue and backends are idle.</summary>
    internal static Task QueueModelCache(T2IModel model, CancellationToken cancel, TimeSpan stallTimeout, Func<string, Stream> openSource)
    {
        string target = CacheTargetFor(model);
        if (target is null || !PendingTargets.TryAdd(target, 0))
        {
            return Task.CompletedTask;
        }
        return Utilities.RunCheckedTask(async () =>
        {
            try
            {
                await CopyQueue.WaitAsync(cancel);
                try
                {
                    // Queued generations get first use of the share.
                    await WaitForIdle(cancel);
                    await EnsureCached(model, cancel, stallTimeout, openSource);
                }
                finally
                {
                    CopyQueue.Release();
                }
            }
            finally
            {
                PendingTargets.TryRemove(target, out _);
            }
        });
    }

    /// <summary>True when the workflow names a model this spoke has not cached yet, so ComfyUI will read it from the shared tree.</summary>
    public static bool HasUncachedModels(JObject workflow)
    {
        if (!Enabled || workflow is null)
        {
            return false;
        }
        try
        {
            return CollectWorkflowModels(workflow).Any(model => CacheTargetFor(model) is string target && !File.Exists(target));
        }
        catch (Exception)
        {
            return false;
        }
    }

    /// <summary>Pauses only background transfers while generation is queued or using a backend.</summary>
    private static async Task WaitForIdle(CancellationToken cancel)
    {
        while (Program.Backends is not null && Program.Backends.QueuedRequests > 0)
        {
            await Task.Delay(1000, cancel);
        }
    }

    /// <summary>Finds every known model a generated ComfyUI workflow names. Values are ComfyUI filenames (a model's
    /// <see cref="T2IModel.Name"/> with the backend's folder separator), so they are normalised back to '/' before
    /// lookup. Names that match no known model - a raw path a custom node emitted, say - are skipped and resolve
    /// from the shared tree as they always did.</summary>
    public static HashSet<T2IModel> CollectWorkflowModels(JObject workflow)
    {
        HashSet<T2IModel> models = [];
        foreach (JProperty node in workflow.Properties())
        {
            if (node.Value is not JObject nodeObj || nodeObj["inputs"] is not JObject inputs)
            {
                continue;
            }
            foreach (JProperty input in inputs.Properties())
            {
                if (!ModelFileInputNames.Contains(input.Name) || input.Value.Type != JTokenType.String)
                {
                    continue;
                }
                // lora_names is a comma-joined list on Swarm's own loader node; everything else is one name.
                foreach (string rawName in input.Value.ToString().Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    T2IModel model = FindModel(input.Name, rawName.Replace('\\', '/'));
                    if (model is not null)
                    {
                        models.Add(model);
                    }
                }
            }
        }
        return models;
    }

    /// <summary>Looks a ComfyUI filename up across the model sets, preferring the set the input's loader type
    /// implies. Returns null for an unknown name.</summary>
    public static T2IModel FindModel(string inputName, string name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return null;
        }
        if (PreferredSetsByInput.TryGetValue(inputName, out string[] preferred))
        {
            foreach (string setName in preferred)
            {
                if (Program.T2IModelSets.TryGetValue(setName, out T2IModelHandler handler) && handler.Models.TryGetValue(name, out T2IModel model))
                {
                    return model;
                }
            }
        }
        foreach (T2IModelHandler handler in Program.T2IModelSets.Values)
        {
            if (handler.Models.TryGetValue(name, out T2IModel model))
            {
                return model;
            }
        }
        return null;
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception ex)
        {
            Logs.Verbose($"[SpokeCache] Could not remove partial file '{path}': {ex.Message}");
        }
    }
}
