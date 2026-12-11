using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Utils;
using System.IO;

namespace SwarmUI.Text2Image;

/// <summary>VAE and text-encoder params copied into a model pre-load. One list so the hub request and the Comfy loader cannot drift.</summary>
public static class ModelPreloadParams
{
    static T2IRegisteredParam<T2IModel>[] Cached;

    static HashSet<string> CachedIds;

    /// <summary>Params a pre-load may carry, in the order the Comfy model loader historically copied them.</summary>
    public static T2IRegisteredParam<T2IModel>[] Params
    {
        get
        {
            Ensure();
            return Cached;
        }
    }

    /// <summary>Cleaned parameter ids for <see cref="Params"/>.</summary>
    public static HashSet<string> Ids
    {
        get
        {
            Ensure();
            return CachedIds;
        }
    }

    /// <summary>Fills <see cref="Params"/> once parameter registration has run. Registration is a startup call, not a static constructor.</summary>
    static void Ensure()
    {
        if (CachedIds is not null)
        {
            return;
        }
        T2IRegisteredParam<T2IModel>[] next =
        [
            T2IParamTypes.VAE,
            T2IParamTypes.ClipGModel,
            T2IParamTypes.ClipLModel,
            T2IParamTypes.T5XXLModel,
            T2IParamTypes.LLaVAModel,
            T2IParamTypes.LLaMAModel,
            T2IParamTypes.QwenModel,
            T2IParamTypes.MistralModel,
            T2IParamTypes.GemmaModel,
            T2IParamTypes.GptOssModel
        ];
        if (next.Any(param => param is null))
        {
            throw new InvalidOperationException("Pre-load parameters were read before T2IParamTypes.RegisterDefaults().");
        }
        Cached = next;
        CachedIds = new(next.Select(param => param.Type.ID));
    }

    /// <summary>True when <paramref name="name"/> is a pre-load parameter id, after the usual name cleaning.</summary>
    public static bool IsAllowed(string name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }
        return Ids.Contains(T2IParamTypes.CleanTypeName(name));
    }

    /// <summary>Copies allowlisted params from <paramref name="upstream"/> onto <paramref name="input"/>. Null upstream is a no-op.</summary>
    public static void CopyOnto(T2IParamInput input, T2IParamInput upstream)
    {
        if (upstream is null)
        {
            return;
        }
        foreach (T2IRegisteredParam<T2IModel> param in Params)
        {
            if (upstream.TryGet(param, out T2IModel val))
            {
                input.Set(param, val);
            }
        }
    }

    /// <summary>Adds allowlisted params to a SelectModel request as <c>load_params</c>. Omits the field when none are set.</summary>
    public static void Write(JObject request, T2IParamInput input)
    {
        if (input is null)
        {
            return;
        }
        JObject loadParams = [];
        foreach (T2IRegisteredParam<T2IModel> param in Params)
        {
            if (input.InternalSet.TryGet(param, out T2IModel model) && model is not null && !string.IsNullOrWhiteSpace(model.Name))
            {
                loadParams[param.Type.ID] = T2IParamTypes.CleanModelName(model.Name);
            }
        }
        if (loadParams.Count > 0)
        {
            request["load_params"] = loadParams;
        }
    }

    /// <summary>Reads a SelectModel <c>load_params</c> object. Unknown ids and invalid values are skipped. Returns null when nothing was applied.</summary>
    public static T2IParamInput Read(Session session, JObject loadParams)
    {
        if (loadParams is null || loadParams.Count == 0)
        {
            return null;
        }
        T2IParamInput input = new(session);
        bool any = false;
        foreach (JProperty prop in loadParams.Properties())
        {
            string id = T2IParamTypes.CleanTypeName(prop.Name);
            if (!Ids.Contains(id))
            {
                Logs.Verbose($"SelectModel ignoring load param '{prop.Name}' because it is not a pre-load parameter.");
                continue;
            }
            if (prop.Value is null || prop.Value.Type != JTokenType.String)
            {
                Logs.Verbose($"SelectModel ignoring load param '{id}' because the value is not a string.");
                continue;
            }
            string raw = prop.Value.ToString();
            if (!IsPlainModelName(raw))
            {
                Logs.Verbose($"SelectModel ignoring load param '{id}' because the value is not a plain model name.");
                continue;
            }
            if (!T2IParamTypes.TryGetType(id, out T2IParamType type, input))
            {
                Logs.Verbose($"SelectModel ignoring load param '{id}' because the parameter type is not registered.");
                continue;
            }
            try
            {
                T2IParamTypes.ApplyParameter(id, raw, input);
            }
            catch (Exception ex)
            {
                Logs.Verbose($"SelectModel ignoring load param '{id}': {ex.Message}");
                continue;
            }
            if (!input.TryGetRaw(type, out object applied) || applied is not T2IModel model)
            {
                Logs.Verbose($"SelectModel ignoring load param '{id}' because the value did not resolve to a model.");
                continue;
            }
            if (session?.User is not null && !session.User.IsAllowedModel(model.Name))
            {
                input.Remove(type);
                Logs.Verbose($"SelectModel ignoring load param '{id}' because the model is not allowed for this user.");
                continue;
            }
            any = true;
        }
        return any ? input : null;
    }

    /// <summary>True when <paramref name="name"/> is a catalog name. Rejects rooted paths and <c>..</c> segments.</summary>
    static bool IsPlainModelName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Contains('\0') || name.Contains(':'))
        {
            return false;
        }
        string normalized = name.Replace('\\', '/').Trim();
        if (normalized.StartsWith('/') || Path.IsPathRooted(name))
        {
            return false;
        }
        foreach (string part in normalized.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part == "." || part == "..")
            {
                return false;
            }
        }
        return true;
    }
}
