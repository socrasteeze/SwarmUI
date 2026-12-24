using NUnit.Framework;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using System;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Tests the spoke's local model cache: what it will and will not write, and that a cached copy is
/// byte-complete and reused.</summary>
[TestFixture]
[NonParallelizable]
public class SpokeModelCacheTests : SwarmUITest
{
    /// <summary>Watchdog limit for test assertions, separate from the deliberately short copy timeout.</summary>
    private static readonly TimeSpan TestLimit = TimeSpan.FromSeconds(10);

    private string TestRoot, ShareRoot, CacheRoot;
    private string SavedModelRoot, SavedCache;

    /// <summary>Prepares the basics.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
    }

    /// <summary>Builds a throwaway shared tree and cache root, and points the settings at them.</summary>
    [SetUp]
    public void MakeRoots()
    {
        TestRoot = Path.Combine(Path.GetTempPath(), $"swarm-spoke-cache-{Guid.NewGuid():N}");
        ShareRoot = Path.Combine(TestRoot, "share");
        CacheRoot = Path.Combine(TestRoot, "cache");
        Directory.CreateDirectory(Path.Combine(ShareRoot, "checkpoints", "sub"));
        Directory.CreateDirectory(CacheRoot);
        SavedModelRoot = Program.ServerSettings.Paths.ModelRoot;
        SavedCache = Program.ServerSettings.Paths.SpokeModelCache;
        Program.ServerSettings.Paths.ModelRoot = ShareRoot;
        Program.ServerSettings.Paths.SpokeModelCache = CacheRoot;
        SetSpokeMode(true);
    }

    /// <summary>Restores settings and runtime mode, and removes the temp tree.</summary>
    [TearDown]
    public void RemoveRoots()
    {
        SetSpokeMode(false);
        Program.ServerSettings.Paths.ModelRoot = SavedModelRoot;
        Program.ServerSettings.Paths.SpokeModelCache = SavedCache;
        if (Directory.Exists(TestRoot))
        {
            Directory.Delete(TestRoot, true);
        }
    }

    private static void SetSpokeMode(bool active)
    {
        PropertyInfo property = typeof(Program).GetProperty(nameof(Program.IsSpokeMode), BindingFlags.Public | BindingFlags.Static);
        property.GetSetMethod(true).Invoke(null, [active]);
    }

    private T2IModel MakeModel(string relative, int bytes)
    {
        string path = Path.Combine(ShareRoot, relative);
        byte[] data = new byte[bytes];
        new Random(bytes).NextBytes(data);
        File.WriteAllBytes(path, data);
        T2IModelHandler handler = new() { ModelType = "Test", FolderPaths = [Path.Combine(ShareRoot, "checkpoints")] };
        return new T2IModel(handler, Path.Combine(ShareRoot, "checkpoints"), path, relative.Replace('\\', '/').Substring("checkpoints/".Length));
    }

    /// <summary>The cache mirrors the shared tree's relative layout, so ComfyUI's folder names line up on both sides.</summary>
    [Test]
    public void TestTargetMirrorsRelativePath()
    {
        T2IModel model = MakeModel(Path.Combine("checkpoints", "sub", "a.safetensors"), 16);
        Assert.That(SpokeModelCache.CacheTargetFor(model), Is.EqualTo(Path.GetFullPath(Path.Combine(CacheRoot, "checkpoints", "sub", "a.safetensors"))));
    }

    /// <summary>A file outside every model root is not the hub's model tree and must never be copied.</summary>
    [Test]
    public void TestOutsideModelRootIsNotCacheable()
    {
        string stray = Path.Combine(TestRoot, "stray.safetensors");
        File.WriteAllBytes(stray, new byte[8]);
        T2IModelHandler handler = new() { ModelType = "Test", FolderPaths = [TestRoot] };
        T2IModel model = new(handler, TestRoot, stray, "stray.safetensors");
        Assert.That(SpokeModelCache.CacheTargetFor(model), Is.Null);
        Assert.That(SpokeModelCache.EnsureCached(model).Result, Is.False);
    }

    /// <summary>First use copies byte-for-byte; a second use finds the copy and does not rewrite it.</summary>
    [Test]
    public async Task TestFirstUseCopiesAndSecondUseReuses()
    {
        T2IModel model = MakeModel(Path.Combine("checkpoints", "b.safetensors"), 3 * 1024 * 1024 + 7);
        string target = SpokeModelCache.CacheTargetFor(model);
        Assert.That(File.Exists(target), Is.False);
        Assert.That(await SpokeModelCache.EnsureCached(model), Is.True);
        Assert.That(File.Exists(target), Is.True);
        Assert.That(File.ReadAllBytes(target), Is.EqualTo(File.ReadAllBytes(model.RawFilePath)));
        Assert.That(File.Exists($"{target}.partial"), Is.False);
        DateTime firstWrite = File.GetLastWriteTimeUtc(target);
        await Task.Delay(30);
        Assert.That(await SpokeModelCache.EnsureCached(model), Is.True);
        Assert.That(File.GetLastWriteTimeUtc(target), Is.EqualTo(firstWrite), "a byte-complete cached copy must not be rewritten");
    }

    /// <summary>A cached file whose size no longer matches the source is stale and gets replaced, not served.</summary>
    [Test]
    public async Task TestSizeMismatchIsRecopied()
    {
        T2IModel model = MakeModel(Path.Combine("checkpoints", "c.safetensors"), 4096);
        string target = SpokeModelCache.CacheTargetFor(model);
        Directory.CreateDirectory(Path.GetDirectoryName(target));
        File.WriteAllBytes(target, new byte[10]);
        Assert.That(await SpokeModelCache.EnsureCached(model), Is.True);
        Assert.That(new FileInfo(target).Length, Is.EqualTo(4096));
    }

    /// <summary>The queue advances even when a source read, its cancellation callback, and its close all block.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public async Task TestStalledReadClearsPartialAndReleasesQueue(bool blockBeforeReturningTask)
    {
        T2IModel stalled = MakeModel(Path.Combine("checkpoints", "stalled.safetensors"), 32);
        T2IModel next = MakeModel(Path.Combine("checkpoints", "next.safetensors"), 64);
        string stalledTarget = SpokeModelCache.CacheTargetFor(stalled);
        string nextTarget = SpokeModelCache.CacheTargetFor(next);
        StalledReadStream source = new(blockBeforeReturningTask);
        TimeSpan timeout = TimeSpan.FromSeconds(1);
        int opens = 0;
        Stream OpenStalledSource(string path)
        {
            Interlocked.Increment(ref opens);
            return source;
        }
        Task first = SpokeModelCache.QueueModelCache(stalled, default, timeout, OpenStalledSource);
        try
        {
            await source.ReadStarted.Task.WaitAsync(TestLimit);
            Assert.That(File.Exists($"{stalledTarget}.partial"), Is.True);
            Task second = SpokeModelCache.QueueModelCache(next, default, TestLimit, File.OpenRead);
            await Task.WhenAll(first, second, source.CancelStarted.Task, source.CloseStarted.Task).WaitAsync(TestLimit);

            Assert.That(File.Exists(stalledTarget), Is.False);
            Assert.That(File.Exists($"{stalledTarget}.partial"), Is.False);
            Assert.That(File.ReadAllBytes(nextTarget), Is.EqualTo(File.ReadAllBytes(next.RawFilePath)));
            Assert.That(await SpokeModelCache.EnsureCached(stalled, default, timeout, OpenStalledSource), Is.False);
            Assert.That(opens, Is.EqualTo(1));
        }
        finally
        {
            source.Release.TrySetResult();
        }
    }

    /// <summary>Caller cancellation propagates and leaves the same model eligible for an immediate retry.</summary>
    [Test]
    public async Task TestCancelStalledReadAllowsRetryBeforeOriginalReadReturns()
    {
        T2IModel model = MakeModel(Path.Combine("checkpoints", "cancelled.safetensors"), 32);
        string target = SpokeModelCache.CacheTargetFor(model);
        StalledReadStream source = new();
        using CancellationTokenSource cancel = new();
        Task<bool> first = SpokeModelCache.EnsureCached(model, cancel.Token, TimeSpan.FromMinutes(1), _ => source);
        try
        {
            await source.ReadStarted.Task.WaitAsync(TestLimit);
            await cancel.CancelAsync().WaitAsync(TestLimit);
            Assert.CatchAsync<OperationCanceledException>(async () => await first.WaitAsync(TestLimit));
            Assert.That(File.Exists($"{target}.partial"), Is.False);
            Assert.That(File.Exists(target), Is.False);

            Assert.That(await SpokeModelCache.EnsureCached(model).WaitAsync(TestLimit), Is.True);
            source.Release.TrySetResult();
            await source.ReadFinished.Task.WaitAsync(TestLimit);
            Assert.That(File.ReadAllBytes(target), Is.EqualTo(File.ReadAllBytes(model.RawFilePath)));
            Assert.That(File.Exists($"{target}.partial"), Is.False);
        }
        finally
        {
            source.Release.TrySetResult();
        }
    }

    /// <summary>Returns one byte, then blocks either inside ReadAsync or in its pending task.</summary>
    private sealed class StalledReadStream(bool blockBeforeReturningTask = false) : MemoryStream([0x11])
    {
        /// <summary>Signals entry into the second read.</summary>
        public readonly TaskCompletionSource ReadStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Signals return from the blocked read.</summary>
        public readonly TaskCompletionSource ReadFinished = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Signals an attempt to cancel the read.</summary>
        public readonly TaskCompletionSource CancelStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Signals an attempt to close the stream.</summary>
        public readonly TaskCompletionSource CloseStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Lets every blocked operation finish.</summary>
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Counts reads so the first block makes progress.</summary>
        private int Reads;

        /// <inheritdoc/>
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref Reads) == 1)
            {
                return await base.ReadAsync(buffer, cancellationToken);
            }
            using CancellationTokenRegistration registration = cancellationToken.Register(() =>
            {
                CancelStarted.TrySetResult();
                Release.Task.GetAwaiter().GetResult();
            });
            ReadStarted.TrySetResult();
            if (blockBeforeReturningTask)
            {
                Release.Task.GetAwaiter().GetResult();
            }
            else
            {
                await Release.Task;
            }
            buffer.Span[0] = 0xA5;
            ReadFinished.TrySetResult();
            return 1;
        }

        /// <inheritdoc/>
        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                CloseStarted.TrySetResult();
                Release.Task.GetAwaiter().GetResult();
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>The workflow scan finds models by the filenames ComfyUI sees, in either slash style, and ignores names
    /// it does not know rather than guessing at a path for them.</summary>
    [Test]
    public void TestWorkflowScanFindsKnownModelsOnly()
    {
        T2IModel known = MakeModel(Path.Combine("checkpoints", "sub", "e.safetensors"), 32);
        T2IModelHandler handler = new() { ModelType = "Stable-Diffusion", FolderPaths = [Path.Combine(ShareRoot, "checkpoints")] };
        handler.Models[known.Name] = known;
        bool had = Program.T2IModelSets.TryGetValue("Stable-Diffusion", out T2IModelHandler saved);
        Program.T2IModelSets["Stable-Diffusion"] = handler;
        try
        {
            Newtonsoft.Json.Linq.JObject workflow = Newtonsoft.Json.Linq.JObject.Parse("""
                {
                    "4": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "sub\\e.safetensors" } },
                    "5": { "class_type": "LoraLoader", "inputs": { "lora_name": "nobody/has/this.safetensors", "strength_model": 1 } },
                    "6": { "class_type": "KSampler", "inputs": { "seed": 1, "model": ["4", 0] } }
                }
                """);
            var found = SpokeModelCache.CollectWorkflowModels(workflow);
            Assert.That(found, Has.Count.EqualTo(1));
            Assert.That(found, Does.Contain(known));
        }
        finally
        {
            if (had)
            {
                Program.T2IModelSets["Stable-Diffusion"] = saved;
            }
            else
            {
                Program.T2IModelSets.Remove("Stable-Diffusion");
            }
        }
    }

    /// <summary>Off a spoke, or with no cache root, the cache does nothing at all.</summary>
    [Test]
    public void TestDisabledWhenNotSpokeOrUnconfigured()
    {
        T2IModel model = MakeModel(Path.Combine("checkpoints", "d.safetensors"), 64);
        SetSpokeMode(false);
        Assert.That(SpokeModelCache.Enabled, Is.False);
        Assert.That(SpokeModelCache.EnsureCached(model).Result, Is.False);
        SetSpokeMode(true);
        Program.ServerSettings.Paths.SpokeModelCache = "";
        Assert.That(SpokeModelCache.Enabled, Is.False);
        Assert.That(SpokeModelCache.EnsureCached(model).Result, Is.False);
        Assert.That(Directory.GetFiles(CacheRoot, "*", SearchOption.AllDirectories), Is.Empty);
    }
}
