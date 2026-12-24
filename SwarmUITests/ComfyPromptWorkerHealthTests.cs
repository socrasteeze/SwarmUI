using NUnit.Framework;
using SwarmUI.Backends;
using SwarmUI.Builtin_ComfyUIBackend;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Signal = SwarmUI.Builtin_ComfyUIBackend.ComfyPromptWorkerHealth.Signal;

namespace SwarmUITests;

/// <summary>Checks self-start prompt worker health signals and restart limits without a backend process.</summary>
[TestFixture]
public class ComfyPromptWorkerHealthTests
{
    /// <summary>Default aiohttp response text for an unhandled server error.</summary>
    private const string Generic500 = "500 Internal Server Error\n\nServer got itself in trouble";

    /// <summary>Python's stderr line for the closed event loop error.</summary>
    private const string ClosedLoop = "RuntimeError: Event loop is closed";

    /// <summary>Recognizes unhandled exceptions for named and automatically named prompt workers.</summary>
    [TestCase("Exception in thread Thread-1 (prompt_worker):", true)]
    [TestCase("Exception in thread Thread-12 (prompt_worker):", true)]
    [TestCase("Exception in thread prompt_worker:", true)]
    [TestCase("Exception in thread Thread-beta (prompt_worker):", false)]
    [TestCase("Exception in thread Thread-1 (other_worker):", false)]
    [TestCase("Error: Exception in thread prompt_worker:", false)]
    [TestCase("Exception in thread prompt_worker: extra detail", false)]
    public void WorkerExitRequiresPromptWorkerExceptionHeader(string line, bool workerExited)
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordStderr(line, 0), Is.EqualTo(workerExited ? Signal.WorkerExited : Signal.None));
    }

    /// <summary>Accepts direct closed-loop HTTP 500 responses without a separate stderr line.</summary>
    [TestCase("Event loop is closed")]
    [TestCase(ClosedLoop)]
    [TestCase("500 Internal Server Error: " + ClosedLoop)]
    [TestCase("500 Internal Server Error\n\n" + ClosedLoop)]
    [TestCase("Traceback (most recent call last):\r\n  example frame\r\n" + ClosedLoop + "\r\n")]
    [TestCase("{\"error\":\"RuntimeError: Event loop is closed\"}")]
    [TestCase("{\"error\":{\"message\":\"Event loop is closed\"}}")]
    public void ExplicitClosedLoopResponse(string body)
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, body, 0), Is.EqualTo(Signal.ClosedLoop));
    }

    /// <summary>Pairs the stderr line with a nearby generic HTTP 500 in either order.</summary>
    [TestCase(true, 5_000L, true)]
    [TestCase(false, 5_000L, true)]
    [TestCase(true, 5_001L, false)]
    [TestCase(false, 5_001L, false)]
    public void ClosedLoopRequiresNearbyGeneric500(bool stderrFirst, long interval, bool matches)
    {
        ComfyPromptWorkerHealth health = new();
        Signal second;
        if (stderrFirst)
        {
            Assert.That(health.RecordStderr(ClosedLoop, 0), Is.EqualTo(Signal.None));
            second = health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, interval);
        }
        else
        {
            Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 0), Is.EqualTo(Signal.None));
            second = health.RecordStderr(ClosedLoop, interval);
        }
        Assert.That(second, Is.EqualTo(matches ? Signal.ClosedLoop : Signal.None));
    }

    /// <summary>Transport failures count toward a probe and leave stderr correlation pending for an HTTP 500.</summary>
    [Test]
    public void ClosedLoopDoesNotPairWithTransportFailure()
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordStderr(ClosedLoop, 0), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(null, null, 1), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 2), Is.EqualTo(Signal.ClosedLoop));
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 3), Is.EqualTo(Signal.None));
    }

    /// <summary>Python may prefix the exception with a logging level.</summary>
    [Test]
    public void PrefixedStderrErrorPairsWithOpaqueResponse()
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordStderr("[ERROR] " + ClosedLoop, 0), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 1), Is.EqualTo(Signal.ClosedLoop));
    }

    /// <summary>Requires three recent failures in a rolling two-minute window.</summary>
    [Test]
    public void ProbeRequiresThreeRecentGenericOrTransportFailures()
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 0), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(null, null, 1_000), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(null, null, 120_001), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 121_000), Is.EqualTo(Signal.Probe));
        Assert.That(health.NeedsProbe, Is.True);
    }

    /// <summary>Clears the streak and unmatched stderr evidence on a normal submission result.</summary>
    [TestCase(HttpStatusCode.OK, "{\"prompt_id\":\"fixture\"}")]
    [TestCase(HttpStatusCode.BadRequest, "{\"error\":{\"type\":\"prompt_outputs_failed_validation\"}}")]
    [TestCase(HttpStatusCode.InternalServerError, "{\"error\":{\"message\":\"Event loop is closed\",\"type\":\"prompt_outputs_failed_validation\"}}")]
    [TestCase(HttpStatusCode.InternalServerError, "{\"error\":\"Event loop is closed\",\"node_errors\":{}}")]
    [TestCase(HttpStatusCode.InternalServerError, "{\"error\":\"Event loop is closed\"")]
    [TestCase(HttpStatusCode.InternalServerError, "500 Internal Server Error\n\nMissing model")]
    [TestCase(HttpStatusCode.InternalServerError, "Workflow execution failed")]
    public void NormalResultClearsProbeAndCorrelation(HttpStatusCode status, string body)
    {
        ComfyPromptWorkerHealth health = new();
        Assert.That(health.RecordSubmission(null, null, 0), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(null, null, 1), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(null, null, 2), Is.EqualTo(Signal.Probe));
        Assert.That(health.RecordStderr(ClosedLoop, 3), Is.EqualTo(Signal.None));
        Assert.That(health.RecordSubmission(status, body, 4), Is.EqualTo(Signal.None));
        Assert.That(health.NeedsProbe, Is.False);
        Assert.That(health.RecordSubmission(HttpStatusCode.InternalServerError, Generic500, 5), Is.EqualTo(Signal.None));
    }

    /// <summary>Grants three restarts and replaces each slot when its rolling window expires.</summary>
    [Test]
    public void RestartLimitRollsForwardWithoutCountingDeniedRestarts()
    {
        ComfyWorkerRestartLimit limit = new();
        Assert.That(limit.TryAcquire(0), Is.True);
        Assert.That(limit.TryAcquire(1_000), Is.True);
        Assert.That(limit.TryAcquire(2_000), Is.True);
        Assert.That(limit.TryAcquire(599_999), Is.False);
        Assert.That(limit.TryAcquire(600_000), Is.True);
        Assert.That(limit.TryAcquire(600_999), Is.False);
        Assert.That(limit.TryAcquire(601_000), Is.True);
        Assert.That(limit.TryAcquire(601_999), Is.False);
        Assert.That(limit.TryAcquire(602_000), Is.True);
    }

    /// <summary>Only a running, enabled backend with automatic recovery can initiate a restart.</summary>
    [TestCase(BackendStatus.RUNNING, true, false, true, true)]
    [TestCase(BackendStatus.RUNNING, false, false, true, false)]
    [TestCase(BackendStatus.RUNNING, true, true, true, false)]
    [TestCase(BackendStatus.RUNNING, true, false, false, false)]
    [TestCase(BackendStatus.DISABLED, true, false, true, false)]
    [TestCase(BackendStatus.LOADING, true, false, true, false)]
    public void RecoveryHonorsBackendState(BackendStatus status, bool enabled, bool shuttingDown, bool autoRestart, bool expected)
    {
        ComfyUISelfStartBackend backend = new()
        {
            SettingsRaw = new ComfyUISelfStartBackend.ComfyUISelfStartSettings { AutoRestart = autoRestart },
            Status = status,
            IsEnabled = enabled,
            ShutDownReserve = shuttingDown
        };
        Assert.That(backend.CanRecoverWorker, Is.EqualTo(expected));
    }

    /// <summary>Responds to health probes in memory. No request leaves the test process.</summary>
    private sealed class ProbeHandler(string healthyRoute) : HttpMessageHandler
    {
        /// <summary>Counts requests so a healthy queue must short-circuit the fallback.</summary>
        internal int Requests;

        /// <inheritdoc/>
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.That(request.Method, Is.EqualTo(HttpMethod.Get));
            Assert.That(request.RequestUri.AbsolutePath, Is.EqualTo(++Requests == 1 ? "/queue" : "/system_stats"));
            Assert.That(cancellationToken.CanBeCanceled, Is.True);
            return Task.FromResult(new HttpResponseMessage(request.RequestUri.AbsolutePath == healthyRoute
                ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable));
        }
    }

    /// <summary>Require a successful health response before acting on generic failures.</summary>
    [TestCase("/queue", true, 1)]
    [TestCase("/system_stats", true, 2)]
    [TestCase(null, false, 2)]
    public async Task ProbeChecksHttpStatusAndFallsBack(string healthyRoute, bool expected, int requests)
    {
        ProbeHandler handler = new(healthyRoute);
        using HttpClient client = new(handler);
        Assert.That(await ComfyUISelfStartBackend.ServerResponds(client, "http://example.invalid"), Is.EqualTo(expected));
        Assert.That(handler.Requests, Is.EqualTo(requests));
    }
}
