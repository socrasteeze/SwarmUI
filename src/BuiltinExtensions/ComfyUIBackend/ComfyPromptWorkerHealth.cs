using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System.Net;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_ComfyUIBackend;

/// <summary>Tracks prompt worker health signals from a single self-started ComfyUI process.</summary>
internal sealed class ComfyPromptWorkerHealth
{
    /// <summary>Possible actions after recording a prompt request result or stderr line.</summary>
    internal enum Signal
    {
        /// <summary>No action is needed.</summary>
        None,
        /// <summary>Python reported an unhandled exception on the prompt worker thread.</summary>
        WorkerExited,
        /// <summary>A prompt submission failed because the event loop closed.</summary>
        ClosedLoop,
        /// <summary>Repeated generic failures warrant an independent liveness check.</summary>
        Probe
    }

    /// <summary>Maximum time between a generic HTTP 500 and the closed-loop stderr line, in milliseconds.</summary>
    private const long CorrelationWindowMs = 5_000;

    /// <summary>Maximum span of consecutive failures eligible for a probe, in milliseconds.</summary>
    private const long FailureWindowMs = 120_000;

    /// <summary>Number of qualifying failures needed to request a probe.</summary>
    private const int FailureThreshold = 3;

    /// <summary>Asyncio's closed event loop error message.</summary>
    private const string ClosedLoopMessage = "Event loop is closed";

    /// <summary>Python's traceback line for an asyncio closed event loop error.</summary>
    private const string ClosedLoopError = "RuntimeError: " + ClosedLoopMessage;

    /// <summary>Plain-text status header for a generic HTTP 500 response.</summary>
    private const string Generic500Header = "500 Internal Server Error";

    /// <summary>Default aiohttp response text for a generic HTTP 500 response.</summary>
    private const string Generic500Body = Generic500Header + "\n\nServer got itself in trouble";

    /// <summary>Python's unhandled exception header for a named or automatically named prompt worker.</summary>
    private static readonly Regex WorkerExitHeader = new(@"^Exception in thread (?:Thread-[0-9]+ \(prompt_worker\)|prompt_worker):\z", RegexOptions.CultureInvariant);

    /// <summary>Timestamps of up to three consecutive qualifying failures within the failure window.</summary>
    private readonly Queue<long> PromptFailures = new();

    /// <summary>Most recent generic HTTP 500 from a prompt request.</summary>
    private long? LastPrompt500;

    /// <summary>Most recent stderr line reporting a closed event loop.</summary>
    private long? LastClosedLoopError;

    /// <summary>Whether the latest prompt results still support an outstanding probe.</summary>
    internal bool NeedsProbe => PromptFailures.Count == FailureThreshold;

    /// <summary>Record one raw stderr line using a monotonic time in milliseconds.</summary>
    internal Signal RecordStderr(string line, long now)
    {
        string message = line.Trim();
        if (WorkerExitHeader.IsMatch(message))
        {
            return Signal.WorkerExited;
        }
        if (message.EndsWith(ClosedLoopError, StringComparison.Ordinal))
        {
            if (LastPrompt500 is long prompt500 && now - prompt500 <= CorrelationWindowMs)
            {
                Clear();
                return Signal.ClosedLoop;
            }
            LastClosedLoopError = now;
        }
        return Signal.None;
    }

    /// <summary>Record a prompt submission using a monotonic time in milliseconds. A null status means the request failed in transport.</summary>
    internal Signal RecordSubmission(HttpStatusCode? status, string body, long now)
    {
        if (status == HttpStatusCode.InternalServerError)
        {
            string message = body?.Trim().Replace("\r\n", "\n", StringComparison.Ordinal) ?? "";
            if (IsClosedLoopResponse(message))
            {
                Clear();
                return Signal.ClosedLoop;
            }
            if (message is not ("" or "Internal Server Error" or Generic500Header or Generic500Body))
            {
                Clear();
                return Signal.None;
            }
            if (LastClosedLoopError is long closedLoopError && now - closedLoopError <= CorrelationWindowMs)
            {
                Clear();
                return Signal.ClosedLoop;
            }
            LastPrompt500 = now;
        }
        else if (status is not null)
        {
            Clear();
            return Signal.None;
        }
        PromptFailures.Enqueue(now);
        while (PromptFailures.Count > FailureThreshold || now - PromptFailures.Peek() > FailureWindowMs)
        {
            PromptFailures.Dequeue();
        }
        return NeedsProbe ? Signal.Probe : Signal.None;
    }

    /// <summary>Match an explicit closed-loop error without using arbitrary workflow error text as a health signal.</summary>
    private static bool IsClosedLoopResponse(string message)
    {
        if (!message.StartsWith('{'))
        {
            return message == ClosedLoopMessage || message.EndsWith(ClosedLoopError, StringComparison.Ordinal);
        }
        try
        {
            JObject response = JObject.Parse(message);
            if (response.Count != 1)
            {
                return false;
            }
            JToken error = response["error"];
            if (error is JObject details && details.Count == 1)
            {
                error = details["message"];
            }
            return error?.Type == JTokenType.String && ((string)error is ClosedLoopMessage or ClosedLoopError);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>Discard unmatched correlation signals and prior generic failures.</summary>
    private void Clear()
    {
        PromptFailures.Clear();
        LastPrompt500 = null;
        LastClosedLoopError = null;
    }
}

/// <summary>Limits automatic prompt worker restarts for one self-start backend across child processes.</summary>
internal sealed class ComfyWorkerRestartLimit
{
    /// <summary>Length of the rolling restart window, in milliseconds.</summary>
    private const long RestartWindowMs = 600_000;

    /// <summary>Maximum automatic restarts allowed in one window.</summary>
    private const int RestartThreshold = 3;

    /// <summary>Monotonic timestamps of granted restarts still in the window.</summary>
    private readonly Queue<long> Restarts = new();

    /// <summary>Reserve an automatic restart using a monotonic time in milliseconds.</summary>
    internal bool TryAcquire(long now)
    {
        while (Restarts.TryPeek(out long restart) && now - restart >= RestartWindowMs)
        {
            Restarts.Dequeue();
        }
        if (Restarts.Count >= RestartThreshold)
        {
            return false;
        }
        Restarts.Enqueue(now);
        return true;
    }
}
