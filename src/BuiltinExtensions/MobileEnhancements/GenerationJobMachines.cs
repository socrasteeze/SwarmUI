using System.Collections.Immutable;
using SwarmUI.Backends;
using SwarmUI.Core;
using SwarmUI.Text2Image;

namespace SwarmUI.Builtin_MobileEnhancementsExtension;

/// <summary>Job routing snapshot. A null allowed set means automatic routing.</summary>
internal sealed record GenerationJobMachines(ImmutableHashSet<string> Allowed, int? InitialBackendId)
{
    /// <summary>Whether an explicit job update has replaced the original request's backend pin.</summary>
    public bool WasUpdated => Allowed is not null && InitialBackendId is null;

    /// <summary>Returns the input's exact backend pin, if any.</summary>
    public static int? ReadExactBackend(T2IParamInput input)
        => input.TryGet(T2IParamTypes.ExactBackendID, out string id) ? int.Parse(id) : null;

    /// <summary>Returns the machine identity shared by a Swarm API backend and its children.</summary>
    public static string MachineOf(BackendHandler.T2IBackendData backend)
        => backend.Parent is { Backend: SwarmSwarmBackend } parent ? $"spoke:{parent.ID}"
        : backend.Backend is SwarmSwarmBackend ? $"spoke:{backend.ID}" : "hub";

    /// <summary>Records the original exact pin and its machine. Keep exact worker semantics until the owner edits routing.</summary>
    public static GenerationJobMachines Initial(T2IParamInput input)
    {
        int? id = ReadExactBackend(input);
        if (id is null)
        {
            return new(null, null);
        }
        string machine = Program.Backends?.AllBackends.GetValueOrDefault(id.Value) is BackendHandler.T2IBackendData backend
            ? MachineOf(backend) : $"{id}";
        return new([machine], id);
    }

    /// <summary>Matches the current machine set or the exact ID from the original request.</summary>
    public bool Allows(BackendHandler.T2IBackendData backend, int? fallbackExactId)
    {
        if (!WasUpdated)
        {
            int? exactId = InitialBackendId ?? fallbackExactId;
            return exactId is null || backend.ID == exactId || backend.Parent?.ID == exactId;
        }
        return Allowed.Contains(MachineOf(backend)) || Allowed.Contains($"{backend.ID}")
            || (backend.Parent is not null && Allowed.Contains($"{backend.Parent.ID}"));
    }

    /// <summary>Lists distinct machines. Offline configured machines are valid targets, but are not offered by availability.</summary>
    public static string[] Machines(IEnumerable<BackendHandler.T2IBackendData> backends, bool availableOnly)
        => [.. backends.Where(b => availableOnly
            ? b.Backend.CanLoadModels && b.Backend.IsEnabled && !b.Backend.ShutDownReserve && b.Backend.MaxUsages > 0 && b.Backend.Status == BackendStatus.RUNNING
            : b.Backend.CanLoadModels || b.Backend is SwarmSwarmBackend)
            .Select(MachineOf).Distinct().Order(StringComparer.Ordinal)];
}
