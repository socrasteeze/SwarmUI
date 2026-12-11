using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.WebAPI;
using System.Linq;
using System.Runtime.CompilerServices;

namespace SwarmUITests;

/// <summary>Checks that a spoke model pre-load keeps the user's text-encoder choices.</summary>
[TestFixture]
[NonParallelizable]
public class ModelPreloadParamsTests : SwarmUITest
{
    static T2IModelHandler VaeHandler;

    static T2IModelHandler ClipHandler;

    static bool HadVae;

    static bool HadClip;

    static T2IModelHandler SavedVae;

    static T2IModelHandler SavedClip;

    static bool SavedHash;

    /// <summary>Installs a tiny VAE and Clip catalog for the fixture.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("vae", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
        SavedHash = Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash;
        Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash = false;
        VaeHandler = new() { ModelType = "VAE" };
        ClipHandler = new() { ModelType = "Clip" };
        Add(VaeHandler, "Flux/flux2-vae.safetensors");
        Add(VaeHandler, "secret/vae.safetensors");
        Add(ClipHandler, "clip/qwen3vl_8b_int8_convrot.safetensors");
        Add(ClipHandler, "ok/qwen.safetensors");
        HadVae = Program.T2IModelSets.TryGetValue("VAE", out SavedVae);
        HadClip = Program.T2IModelSets.TryGetValue("Clip", out SavedClip);
        Program.T2IModelSets["VAE"] = VaeHandler;
        Program.T2IModelSets["Clip"] = ClipHandler;
        ModelsAPI.ExtraModelProviders["model-preload-test"] = _ => [];
    }

    /// <summary>Restores the model catalogs the fixture replaced.</summary>
    [OneTimeTearDown]
    public static void Cleanup()
    {
        Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash = SavedHash;
        if (HadVae)
        {
            Program.T2IModelSets["VAE"] = SavedVae;
        }
        else
        {
            Program.T2IModelSets.Remove("VAE");
        }
        if (HadClip)
        {
            Program.T2IModelSets["Clip"] = SavedClip;
        }
        else
        {
            Program.T2IModelSets.Remove("Clip");
        }
        if (VaeHandler is not null)
        {
            Program.ModelRefreshEvent -= VaeHandler.Refresh;
        }
        if (ClipHandler is not null)
        {
            Program.ModelRefreshEvent -= ClipHandler.Refresh;
        }
        ModelsAPI.ExtraModelProviders.TryRemove("model-preload-test", out _);
    }

    /// <summary>The allowlist is the historical pre-load copy and nothing else.</summary>
    [Test]
    public static void AllowlistMatchesHistoricalCopy()
    {
        string[] ids = [.. ModelPreloadParams.Params.Select(param => param.Type.ID)];
        Assert.That(ids, Is.EqualTo(new[]
        {
            T2IParamTypes.VAE.Type.ID,
            T2IParamTypes.ClipGModel.Type.ID,
            T2IParamTypes.ClipLModel.Type.ID,
            T2IParamTypes.T5XXLModel.Type.ID,
            T2IParamTypes.LLaVAModel.Type.ID,
            T2IParamTypes.LLaMAModel.Type.ID,
            T2IParamTypes.QwenModel.Type.ID,
            T2IParamTypes.MistralModel.Type.ID,
            T2IParamTypes.GemmaModel.Type.ID,
            T2IParamTypes.GptOssModel.Type.ID
        }));
        Assert.That(ModelPreloadParams.Ids, Is.EquivalentTo(ids));
        Assert.That(ModelPreloadParams.IsAllowed("Qwen Model"), Is.True);
        Assert.That(ModelPreloadParams.IsAllowed(T2IParamTypes.LingModel.Type.ID), Is.False);
        Assert.That(ModelPreloadParams.IsAllowed(T2IParamTypes.ClipVisionModel.Type.ID), Is.False);
        Assert.That(ModelPreloadParams.IsAllowed(T2IParamTypes.Prompt.Type.ID), Is.False);
        Assert.That(ModelPreloadParams.IsAllowed(T2IParamTypes.NoLoadModels.Type.ID), Is.False);
    }

    /// <summary>A hub request and a spoke read keep the same model names.</summary>
    [Test]
    public static void RoundTripKeepsEncoderNames()
    {
        T2IParamInput source = new(null);
        source.Set(T2IParamTypes.QwenModel, ClipHandler.Models["clip/qwen3vl_8b_int8_convrot.safetensors"]);
        source.Set(T2IParamTypes.VAE, VaeHandler.Models["Flux/flux2-vae.safetensors"]);
        source.Set(T2IParamTypes.Prompt, "should not travel");
        JObject request = new()
        {
            ["session_id"] = "session",
            ["model"] = "checkpoints/example",
            ["backendId"] = "2"
        };
        ModelPreloadParams.Write(request, source);
        JObject loadParams = request["load_params"] as JObject;
        Assert.That(loadParams, Is.Not.Null);
        Assert.That(loadParams.Count, Is.EqualTo(2));
        Assert.That(loadParams[T2IParamTypes.QwenModel.Type.ID].ToString(), Is.EqualTo("clip/qwen3vl_8b_int8_convrot"));
        Assert.That(loadParams[T2IParamTypes.VAE.Type.ID].ToString(), Is.EqualTo("Flux/flux2-vae"));
        Assert.That(loadParams["prompt"], Is.Null);
        T2IParamInput parsed = ModelPreloadParams.Read(OpenSession(), loadParams);
        Assert.That(parsed.Get(T2IParamTypes.QwenModel).Name, Is.EqualTo("clip/qwen3vl_8b_int8_convrot.safetensors"));
        Assert.That(parsed.Get(T2IParamTypes.VAE).Name, Is.EqualTo("Flux/flux2-vae.safetensors"));
        Assert.That(parsed.TryGet(T2IParamTypes.Prompt, out string _), Is.False);
    }

    /// <summary>Unknown ids, missing models, and path values are skipped. A valid sibling still applies.</summary>
    [Test]
    public static void InvalidEntriesAreIgnored()
    {
        JObject loadParams = new()
        {
            ["prompt"] = "a cat",
            ["noloadmodels"] = "true",
            [T2IParamTypes.LingModel.Type.ID] = "clip/qwen3vl_8b_int8_convrot",
            [T2IParamTypes.QwenModel.Type.ID] = "no-such-encoder",
            [T2IParamTypes.ClipLModel.Type.ID] = "../secret/vae",
            [T2IParamTypes.ClipGModel.Type.ID] = "C:/Windows/vae.safetensors",
            [T2IParamTypes.T5XXLModel.Type.ID] = "secret\\..\\vae",
            [T2IParamTypes.VAE.Type.ID] = "Flux/flux2-vae.safetensors",
            ["steps"] = 20
        };
        T2IParamInput parsed = ModelPreloadParams.Read(OpenSession(), loadParams);
        Assert.That(parsed.Get(T2IParamTypes.VAE).Name, Is.EqualTo("Flux/flux2-vae.safetensors"));
        Assert.That(parsed.InternalSet.ValuesInput.Keys, Is.EquivalentTo(new[] { T2IParamTypes.VAE.Type.ID }));
    }

    /// <summary>A model outside the user's allow list is not attached.</summary>
    [Test]
    public static void DisallowedModelIsIgnored()
    {
        JObject loadParams = new()
        {
            [T2IParamTypes.QwenModel.Type.ID] = "clip/qwen3vl_8b_int8_convrot",
            [T2IParamTypes.VAE.Type.ID] = "secret/vae.safetensors"
        };
        T2IParamInput parsed = ModelPreloadParams.Read(OpenSession("ok/"), loadParams);
        Assert.That(parsed, Is.Null);
        loadParams[T2IParamTypes.QwenModel.Type.ID] = "ok/qwen.safetensors";
        parsed = ModelPreloadParams.Read(OpenSession("ok/"), loadParams);
        Assert.That(parsed.Get(T2IParamTypes.QwenModel).Name, Is.EqualTo("ok/qwen.safetensors"));
        Assert.That(parsed.TryGet(T2IParamTypes.VAE, out T2IModel _), Is.False);
    }

    /// <summary>An empty pre-load adds nothing, matching a request that never had the field.</summary>
    [Test]
    public static void EmptyInputOmitsTheField()
    {
        Assert.That(ModelPreloadParams.Read(OpenSession(), null), Is.Null);
        Assert.That(ModelPreloadParams.Read(OpenSession(), new JObject()), Is.Null);
        JObject request = new() { ["model"] = "checkpoints/example" };
        ModelPreloadParams.Write(request, null);
        T2IParamInput bare = new(null);
        bare.Set(T2IParamTypes.Prompt, "only a prompt");
        ModelPreloadParams.Write(request, bare);
        Assert.That(request["load_params"], Is.Null);
    }

    /// <summary>The Comfy pre-load copy still takes only the shared list.</summary>
    [Test]
    public static void CopyOntoSkipsOtherParams()
    {
        T2IModel qwen = ClipHandler.Models["ok/qwen.safetensors"];
        T2IModel ling = new(ClipHandler, "models", "models/ling.safetensors", "ling.safetensors");
        T2IParamInput source = new(null);
        source.Set(T2IParamTypes.QwenModel, qwen);
        source.Set(T2IParamTypes.LingModel, ling);
        source.Set(T2IParamTypes.Prompt, "hello");
        source.Set(T2IParamTypes.NoLoadModels, true);
        T2IParamInput dest = new(null);
        ModelPreloadParams.CopyOnto(dest, source);
        Assert.That(dest.Get(T2IParamTypes.QwenModel), Is.SameAs(qwen));
        Assert.That(dest.TryGet(T2IParamTypes.LingModel, out T2IModel _), Is.False);
        Assert.That(dest.TryGet(T2IParamTypes.Prompt, out string _), Is.False);
        Assert.That(dest.TryGet(T2IParamTypes.NoLoadModels, out bool _), Is.False);
        ModelPreloadParams.CopyOnto(dest, null);
        Assert.That(dest.Get(T2IParamTypes.QwenModel), Is.SameAs(qwen));
    }

    /// <summary>Puts one catalog model on a handler.</summary>
    static void Add(T2IModelHandler handler, string name)
    {
        handler.Models[name] = new T2IModel(handler, "models", "models/" + name, name);
    }

    /// <summary>A session whose role can set model params. Optional whitelist prefixes restrict models.</summary>
    static Session OpenSession(params string[] whitelist)
    {
        Role role = new("preload-test");
        role.Data.PermissionFlags.Add("*");
        if (whitelist.Length > 0)
        {
            role.Data.ModelWhitelist.UnionWith(whitelist);
        }
        User user = RuntimeHelpers.GetUninitializedObject(typeof(User)) as User;
        user.CalculatedRole = role;
        return new Session() { User = user };
    }
}
