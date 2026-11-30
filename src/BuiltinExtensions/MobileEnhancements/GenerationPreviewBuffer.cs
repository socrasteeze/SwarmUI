using Newtonsoft.Json.Linq;

namespace SwarmUI.Builtin_MobileEnhancementsExtension;

/// <summary>Bounded, in-memory progress state for a single hub generation claim.</summary>
internal sealed class GenerationPreviewBuffer
{
    /// <summary>Maximum bytes of retained preview strings per job and across the process, measured as UTF-16.</summary>
    private const int JobPreviewByteLimit = 4 * 1024 * 1024, HubPreviewByteLimit = 32 * 1024 * 1024;

    /// <summary>Maximum number of active tile records in one job.</summary>
    private const int TileLimit = 128;

    /// <summary>Backend progress fields safe to copy into the watch response.</summary>
    private static readonly string[] ProgressFields = ["batch_index", "request_id", "overall_percent", "current_percent", "step", "total_steps", "status_note"];

    /// <summary>Serializes publication, sampling and accounting across all jobs.</summary>
    private static readonly object Sync = new();

    /// <summary>Bytes currently retained across all jobs.</summary>
    private static int HubPreviewBytes;

    /// <summary>Latest frame for a tile, owned by one backend workflow.</summary>
    private sealed record Tile(object Workflow, JObject Progress, string Preview, long PreviewSequence, long Sequence)
    {
        /// <summary>Bytes charged to the preview budget.</summary>
        public int Bytes => (Preview?.Length ?? 0) * sizeof(char);
    }

    /// <summary>Tiles that still have a running workflow.</summary>
    private readonly Dictionary<string, Tile> Tiles = [];

    /// <summary>Bytes currently retained for this job.</summary>
    private int PreviewBytes;

    /// <summary>Increments when a tile is updated or removed.</summary>
    private long Sequence;

    /// <summary>Prevents publication after the claim is disposed.</summary>
    private bool Closed;

    /// <summary>Records a backend frame without retaining backend metadata or queuing historical previews.</summary>
    public void Publish(object workflow, string tileId, JObject frame)
    {
        lock (Sync)
        {
            if (Closed || (!Tiles.TryGetValue(tileId, out Tile old) && Tiles.Count >= TileLimit))
            {
                return;
            }
            if (old is not null && old.Workflow != workflow)
            {
                Remove(tileId);
                old = null;
            }
            long sequence = ++Sequence;
            string preview = old?.Preview;
            long previewSequence = old?.PreviewSequence ?? 0;
            if (frame["preview"] is JValue { Type: JTokenType.String } value && value.Value is string candidate
                && candidate.Length <= JobPreviewByteLimit / sizeof(char) && candidate.StartsWith("data:", StringComparison.Ordinal))
            {
                int delta = candidate.Length * sizeof(char) - (old?.Bytes ?? 0);
                if (PreviewBytes + delta <= JobPreviewByteLimit && HubPreviewBytes + delta <= HubPreviewByteLimit)
                {
                    PreviewBytes += delta;
                    HubPreviewBytes += delta;
                    preview = candidate;
                    previewSequence = sequence;
                }
            }
            JObject progress = new() { ["tile_id"] = tileId };
            foreach (string key in ProgressFields)
            {
                if (frame[key] is JValue field && (field.Type is JTokenType.Integer or JTokenType.Float || field.Value is string { Length: <= 256 }))
                {
                    progress[key] = field.DeepClone();
                }
            }
            Tiles[tileId] = new(workflow, progress, preview, previewSequence, sequence);
        }
    }

    /// <summary>Returns the snapshot or latest changed tiles, plus the active tile IDs for removing stale previews.</summary>
    public JObject Read(string jobId, long since, bool heartbeat, out long sequence)
    {
        lock (Sync)
        {
            sequence = Sequence;
            if (Closed)
            {
                // A claim can finish between lookup and the first read. Still send a snapshot first.
                return new()
                {
                    ["job_id"] = jobId,
                    ["sequence"] = Sequence,
                    ["snapshot"] = since < 0,
                    ["active_tiles"] = new JArray(),
                    ["gen_progress"] = new JArray(),
                    ["complete"] = true
                };
            }
            if (since == Sequence && !heartbeat)
            {
                return null;
            }
            JArray updates = [];
            foreach (Tile tile in Tiles.Values)
            {
                if (tile.Sequence > since)
                {
                    JObject progress = (JObject)tile.Progress.DeepClone();
                    if (tile.Preview is not null && tile.PreviewSequence > since)
                    {
                        progress["preview"] = tile.Preview;
                    }
                    updates.Add(progress);
                }
            }
            return new()
            {
                ["job_id"] = jobId,
                ["sequence"] = Sequence,
                ["snapshot"] = since < 0,
                ["active_tiles"] = new JArray(Tiles.Keys),
                ["gen_progress"] = updates
            };
        }
    }

    /// <summary>Releases preview bytes and removes a tile. Must be called under <see cref="Sync"/>.</summary>
    private void Remove(string tileId)
    {
        if (Tiles.Remove(tileId, out Tile tile))
        {
            PreviewBytes -= tile.Bytes;
            HubPreviewBytes -= tile.Bytes;
            Sequence++;
        }
    }

    /// <summary>Releases all previews for a backend workflow as soon as it ends.</summary>
    public void FinishWorkflow(object workflow)
    {
        lock (Sync)
        {
            foreach (string key in Tiles.Where(pair => pair.Value.Workflow == workflow).Select(pair => pair.Key).ToArray())
            {
                Remove(key);
            }
        }
    }

    /// <summary>Releases any remaining buffered data and marks the job complete for observers.</summary>
    public void Close()
    {
        lock (Sync)
        {
            Closed = true;
            HubPreviewBytes -= PreviewBytes;
            PreviewBytes = 0;
            Tiles.Clear();
            Sequence++;
        }
    }
}
