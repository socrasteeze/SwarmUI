using NUnit.Framework;
using SwarmUI.Backends;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Checks model-load scheduling without starting a server or backend process.</summary>
[TestFixture]
[NonParallelizable]
public class BackendSchedulerTests : SwarmUITest
{
    /// <summary>Initializes shared test utilities.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
    }

    /// <summary>A backend whose model load waits for the test to release it.</summary>
    private class GatedBackend : AbstractT2IBackend
    {
        /// <summary>Signals entry into the load.</summary>
        public TaskCompletionSource<bool> Started = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Allows the load to finish.</summary>
        public TaskCompletionSource<bool> Release = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>Number of model loads entered.</summary>
        public int LoadCount;

        /// <summary>Features exposed by this synthetic backend.</summary>
        public override IEnumerable<string> SupportedFeatures => Array.Empty<string>();

        /// <summary>No initialization is needed.</summary>
        public override Task Init() => Task.CompletedTask;

        /// <summary>No shutdown is needed.</summary>
        public override Task Shutdown() => Task.CompletedTask;

        /// <summary>Generation is outside this test.</summary>
        public override Task<Image[]> Generate(T2IParamInput input) => throw new NotSupportedException();

        /// <summary>Waits for the test and then reports the requested model as loaded.</summary>
        public override async Task<bool> LoadModel(T2IModel model, T2IParamInput input)
        {
            Interlocked.Increment(ref LoadCount);
            Started.TrySetResult(true);
            await Release.Task;
            CurrentModelName = model.Name;
            return true;
        }
    }

    /// <summary>Gives the newly loaded model first claim and blocks swaps during active use.</summary>
    [Test]
    public async Task LoadedModelGetsFirstClaimAndActiveClaimBlocksSwap()
    {
        Dictionary<string, T2IModelHandler> saved = Program.T2IModelSets;
        T2IModelHandler models = new();
        T2IModel target = new(null, null, "target", "target");
        T2IModel competitor = new(null, null, "competitor", "competitor");
        models.Models[target.Name] = target;
        models.Models[competitor.Name] = competitor;
        Program.T2IModelSets = new() { ["Stable-Diffusion"] = models };
        BackendHandler handler = new();
        GatedBackend backend = new() { Handler = handler, Status = BackendStatus.RUNNING, MaxUsages = 2, CurrentModelName = "initial" };
        BackendHandler.T2IBackendData data = new() { Backend = backend, ID = 1, BackType = new("test", "test", "test", null, null, typeof(GatedBackend), null) };
        backend.BackendData = data;
        handler.AllBackends[data.ID] = data;
        BackendHandler.T2IBackendRequest earlier = new() { Handler = handler, Model = competitor };
        BackendHandler.T2IBackendRequest matching = new() { Handler = handler, Model = target };
        BackendHandler.T2IBackendRequest third = new() { Handler = handler, Model = new(null, null, "third", "third") };
        handler.T2IBackendRequests[earlier.ID] = earlier;
        handler.T2IBackendRequests[matching.ID] = matching;
        handler.T2IBackendRequests[third.ID] = third;
        try
        {
            matching.TryFind();
            await backend.Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            earlier.TryFind();
            third.TryFind();
            earlier.Pressure.TimeFirstRequest -= 20_000;
            backend.Release.TrySetResult(true);
            await WaitUntil(() => target.AnyBackendsHaveLoaded);
            earlier.TryFind();
            Assert.That(earlier.Pressure.IsLoading, Is.False, "The competing load must not be scheduled before the first claim.");
            Assert.That(backend.LoadCount, Is.EqualTo(1), "A competing request must not replace the model before its first claim.");
            Assert.That(data.ReserveModelLoad, Is.False);
            matching.TryFind();
            Assert.That(matching.Result, Is.Not.Null);
            Assert.That(data.Usages, Is.EqualTo(1));
            BackendHandler.ModelRequestPressure pressure = matching.Pressure;
            matching.Complete();
            Assert.That(pressure.Requests, Is.Empty);
            Assert.That(pressure.Count, Is.Zero);
            Assert.That(handler.ModelRequests.ContainsKey(target.Name), Is.False);
            earlier.TryFind();
            Assert.That(earlier.Pressure.IsLoading, Is.False, "The competing load must not be scheduled while a claim is active.");
            Assert.That(backend.LoadCount, Is.EqualTo(1), "A competing request must not swap while the backend is in use.");
            Assert.That(data.ReserveModelLoad, Is.False);
            matching.Result.Dispose();
            earlier.TryFind();
            await WaitUntil(() => competitor.AnyBackendsHaveLoaded);
            Assert.That(backend.LoadCount, Is.EqualTo(2), "A competing model can load once the active claim ends.");
        }
        finally
        {
            try
            {
                backend.Release.TrySetResult(true);
                await WaitUntil(() => !data.ReserveModelLoad);
            }
            finally
            {
                matching.Result?.Dispose();
                matching.Complete();
                earlier.Complete();
                third.Complete();
                Program.ModelRefreshEvent -= models.Refresh;
                Program.T2IModelSets = saved;
            }
        }
    }

    /// <summary>Waits for a bounded asynchronous scheduler transition.</summary>
    private static async Task WaitUntil(Func<bool> condition)
    {
        using CancellationTokenSource timeout = new(TimeSpan.FromSeconds(5));
        while (!condition())
        {
            await Task.Delay(10, timeout.Token);
        }
    }
}
