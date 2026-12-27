using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Backends;
using SwarmUI.Builtin_MobileEnhancementsExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;

namespace SwarmUITests;

/// <summary>Exercises job routing with a synthetic backend catalog.</summary>
[TestFixture]
[NonParallelizable]
public class GenerationJobMachinesTests : SwarmUITest
{
    /// <summary>Registers the standard generation parameters.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("prompt", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
    }

    /// <summary>The catalog in use before the test.</summary>
    private BackendHandler SavedBackends;

    /// <summary>A local worker.</summary>
    private BackendHandler.T2IBackendData Hub;

    /// <summary>The worker selected in the original request.</summary>
    private BackendHandler.T2IBackendData PinnedWorker;

    /// <summary>A second worker on the same machine.</summary>
    private BackendHandler.T2IBackendData SiblingWorker;

    /// <summary>The job routing API under test.</summary>
    private readonly MobileEnhancementsExtension Extension = new();

    /// <summary>A worker that exposes capabilities without running generation.</summary>
    private sealed class FixtureBackend : AbstractT2IBackend
    {
        /// <summary>Features exposed by the fixture.</summary>
        public override IEnumerable<string> SupportedFeatures => Array.Empty<string>();

        /// <summary>Completes without starting any work.</summary>
        public override Task Init() => Task.CompletedTask;

        /// <summary>Completes without stopping any work.</summary>
        public override Task Shutdown() => Task.CompletedTask;

        /// <summary>Fails if the fixture tries to generate.</summary>
        public override Task<Image[]> Generate(T2IParamInput input) => throw new NotSupportedException();

        /// <summary>Fails if the fixture tries to load a model.</summary>
        public override Task<bool> LoadModel(T2IModel model, T2IParamInput input) => throw new NotSupportedException();
    }

    /// <summary>Installs the hub, a running spoke, and an offline configured spoke.</summary>
    [SetUp]
    public void InstallCatalog()
    {
        SavedBackends = Program.Backends;
        Program.Backends = new();
        Hub = AddBackend(1, new FixtureBackend { Status = BackendStatus.RUNNING });
        BackendHandler.T2IBackendData spoke = AddBackend(2, new SwarmSwarmBackend { CanLoadModels = false });
        PinnedWorker = AddBackend(3, new FixtureBackend { Status = BackendStatus.RUNNING }, spoke);
        SiblingWorker = AddBackend(4, new FixtureBackend { Status = BackendStatus.RUNNING }, spoke);
        AddBackend(5, new SwarmSwarmBackend { CanLoadModels = false });
    }

    /// <summary>Restores the shared backend catalog.</summary>
    [TearDown]
    public void RestoreCatalog() => Program.Backends = SavedBackends;

    /// <summary>Checks that a queued request uses current routing and keeps its backend requirements.</summary>
    [Test]
    public async Task UpdatesChangeQueuedRoutingFromAnExactWorkerPin()
    {
        (Session owner, Session reopened) = CreateSessions();
        using Session.GenClaim claim = CreateJob(owner, "generation", "3");
        BackendHandler.T2IBackendRequest queued = new() { JobClaim = claim, ExactBackendId = 3 };

        JObject original = await Extension.GetGenerationJobMachines(reopened, claim.JobId);
        JToken job = original["jobs"].Single();
        Assert.That(job.Value<string>("job_id"), Is.EqualTo(claim.JobId));
        Assert.That(job.Value<string>("kind"), Is.EqualTo("generation"));
        Assert.That(job["allowed_machines"].Values<string>(), Is.EquivalentTo(new[] { "spoke:2" }));
        Assert.That(job["available_machines"].Values<string>(), Is.EquivalentTo(new[] { "hub", "spoke:2" }));
        Assert.That(queued.MatchesBackend(PinnedWorker), Is.True);
        Assert.That(queued.MatchesBackend(SiblingWorker), Is.False);
        Assert.That(queued.MatchesBackend(Hub), Is.False);

        JObject widened = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["hub"], "add");
        Assert.That(widened.Value<bool>("success"), Is.True);
        Assert.That(widened["job"]["allowed_machines"].Values<string>(), Is.EquivalentTo(new[] { "hub", "spoke:2" }));
        Assert.That(queued.MatchesBackend(Hub), Is.True);
        Assert.That(queued.MatchesBackend(SiblingWorker), Is.True);
        queued.Filter = backend => backend != SiblingWorker;
        Assert.That(queued.MatchesBackend(SiblingWorker), Is.False);
        Assert.That(queued.MatchesBackend(PinnedWorker), Is.True);

        JObject narrowed = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["spoke:2"], "remove");
        Assert.That(narrowed.Value<bool>("success"), Is.True);
        Assert.That(narrowed["job"]["allowed_machines"].Values<string>(), Is.EquivalentTo(new[] { "hub" }));
        Assert.That(queued.MatchesBackend(PinnedWorker), Is.False);
        Assert.That(queued.MatchesBackend(Hub), Is.True);

        JObject replaced = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["spoke:2"]);
        Assert.That(replaced.Value<bool>("success"), Is.True);
        Assert.That(queued.MatchesBackend(PinnedWorker), Is.True);
        Assert.That(queued.MatchesBackend(Hub), Is.False);
    }

    /// <summary>Checks that removing from Automatic starts with all configured machines.</summary>
    [Test]
    public async Task AutomaticStaysOpenUntilAMachineIsRemoved()
    {
        (Session owner, Session reopened) = CreateSessions();
        using Session.GenClaim claim = CreateJob(owner, "grid");
        JObject original = await Extension.GetGenerationJobMachines(reopened);
        JToken job = original["jobs"].Single();
        Assert.That(job.Value<string>("kind"), Is.EqualTo("grid"));
        Assert.That(job["allowed_machines"].Type, Is.EqualTo(JTokenType.Null));
        Assert.That(job["available_machines"].Values<string>(), Is.EquivalentTo(new[] { "hub", "spoke:2" }));

        JObject added = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["spoke:2"], "add");
        Assert.That(added.Value<bool>("success"), Is.True);
        Assert.That(added["job"]["allowed_machines"].Type, Is.EqualTo(JTokenType.Null));

        JObject removed = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["hub"], "remove");
        Assert.That(removed.Value<bool>("success"), Is.True);
        Assert.That(removed["job"]["allowed_machines"].Values<string>(), Is.EquivalentTo(new[] { "spoke:2", "spoke:5" }));
    }

    /// <summary>Rejects invalid updates without changing the active job's routing.</summary>
    [Test]
    public async Task InvalidUpdatesPreserveRouting()
    {
        (Session owner, Session reopened) = CreateSessions();
        using Session.GenClaim claim = CreateJob(owner, "generation", "3");

        JObject empty = await Extension.SetGenerationJobMachines(reopened, claim.JobId, []);
        Assert.That(empty.Value<string>("error_id"), Is.EqualTo("invalid_machine_update"));
        JObject last = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["spoke:2"], "remove");
        Assert.That(last.Value<string>("error_id"), Is.EqualTo("invalid_machine_update"));
        JObject unknown = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["spoke:99"]);
        Assert.That(unknown.Value<string>("error_id"), Is.EqualTo("unknown_generation_machine"));
        JObject invalidMode = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["hub"], "invalid");
        Assert.That(invalidMode.Value<string>("error_id"), Is.EqualTo("invalid_machine_update"));

        Assert.That(claim.AllowsJobBackend(PinnedWorker, null), Is.True);
        Assert.That(claim.AllowsJobBackend(SiblingWorker, null), Is.False);
        Assert.That(claim.AllowsJobBackend(Hub, null), Is.False);
    }

    /// <summary>Rejects reads and writes for jobs outside the caller's active jobs.</summary>
    [Test]
    public async Task ForeignAndCompletedJobsAreUnavailable()
    {
        (Session owner, Session reopened) = CreateSessions();
        (Session outsider, _) = CreateSessions();
        using Session.GenClaim claim = CreateJob(owner, "generation");

        JObject foreignRead = await Extension.GetGenerationJobMachines(outsider, claim.JobId);
        Assert.That(foreignRead.Value<string>("error_id"), Is.EqualTo("generation_job_unavailable"));
        JObject foreignWrite = await Extension.SetGenerationJobMachines(outsider, claim.JobId, ["hub"]);
        Assert.That(foreignWrite.Value<string>("error_id"), Is.EqualTo("generation_job_unavailable"));

        claim.Dispose();

        JObject completedRead = await Extension.GetGenerationJobMachines(reopened, claim.JobId);
        Assert.That(completedRead.Value<string>("error_id"), Is.EqualTo("generation_job_unavailable"));
        JObject completedWrite = await Extension.SetGenerationJobMachines(reopened, claim.JobId, ["hub"]);
        Assert.That(completedWrite.Value<string>("error_id"), Is.EqualTo("generation_job_unavailable"));
    }

    /// <summary>Adds a backend to the test catalog without starting it.</summary>
    private static BackendHandler.T2IBackendData AddBackend(int id, AbstractT2IBackend backend, BackendHandler.T2IBackendData parent = null)
    {
        BackendHandler.T2IBackendData data = new() { Backend = backend, ID = id, Parent = parent };
        backend.Handler = Program.Backends;
        backend.BackendData = data;
        Program.Backends.AllBackends[id] = data;
        return data;
    }

    /// <summary>Creates two sessions with the same synthetic owner.</summary>
    private static (Session Owner, Session Reopened) CreateSessions()
    {
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        Session owner = new() { User = user };
        Session reopened = new() { User = user };
        user.CurrentSessions = new() { ["owner"] = owner, ["reopened"] = reopened };
        return (owner, reopened);
    }

    /// <summary>Registers a tracked job with its initial routing.</summary>
    private static Session.GenClaim CreateJob(Session session, string kind, string backendId = null)
    {
        T2IParamInput input = new(session);
        if (backendId is not null)
        {
            input.Set(T2IParamTypes.ExactBackendID, backendId);
        }
        Session.GenClaim claim = session.Claim(jobKind: kind);
        claim.InitializeJobMachines(input);
        return claim;
    }
}
