using System.Collections.Generic;
using System.IO;
using System.Runtime.CompilerServices;
using LiteDB;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_GridGeneratorExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using SwarmUI.WebAPI;

namespace SwarmUITests;

/// <summary>Only LoRAs submitted in the loader supply phrases for the trigger prompt tag.</summary>
[TestFixture]
[NonParallelizable]
public class TriggerPromptTagTests : SwarmUITest
{
    /// <summary>Model handlers in use before the fixture installed its in-memory models.</summary>
    private Dictionary<string, T2IModelHandler> SavedModels;

    /// <summary>Whether model hashes were enabled before this test.</summary>
    private bool SavedHashSetting;

    /// <summary>Registers the generation parameters used by request parsing.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("loras", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
    }

    /// <summary>Provides trigger metadata without loading model files.</summary>
    [SetUp]
    public void SetUpModels()
    {
        SavedModels = Program.T2IModelSets;
        SavedHashSetting = Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash;
        T2IModelHandler loras = new() { ModelType = "LoRA" };
        AddModel(loras, "loader-first", "first; detail");
        AddModel(loras, "loader-second", "second");
        AddModel(loras, "prompt-lora", "prompt phrase");
        AddModel(loras, "axis-lora", "axis phrase");
        T2IModelHandler checkpoints = new() { ModelType = "Stable-Diffusion" };
        AddModel(checkpoints, "fixture-checkpoint", "checkpoint phrase");
        Program.T2IModelSets = new(SavedModels) { ["LoRA"] = loras, ["Stable-Diffusion"] = checkpoints };
        Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash = false;
        ModelsAPI.ExtraModelProviders["trigger-phrase-test"] = _ => [];
    }

    /// <summary>Restores model state after the test.</summary>
    [TearDown]
    public void RestoreModels()
    {
        ModelsAPI.ExtraModelProviders.TryRemove("trigger-phrase-test", out _);
        Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash = SavedHashSetting;
        Program.T2IModelSets = SavedModels;
    }

    /// <summary>Loader phrases follow request order and use commas in place of semicolons.</summary>
    [Test]
    public static void TestLoaderTriggerOrderAndCheckpointExclusion()
    {
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["prompt"] = "<trigger>",
            ["model"] = "fixture-checkpoint",
            ["loras"] = new JArray("loader-second", "loader-first"),
            ["loraweights"] = "1,1"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Model).Name, Is.EqualTo("fixture-checkpoint"));
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("second, first, detail"));
    }

    /// <summary>A tagged LoRA stays active but supplies no phrase in either position.</summary>
    [TestCase("<lora:prompt-lora><trigger>")]
    [TestCase("<trigger><lora:prompt-lora>")]
    public static void TestPromptLoRAExclusion(string prompt)
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = prompt,
            ["loras"] = "loader-second",
            ["loraweights"] = "1"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Loras), Is.EqualTo(new[] { "loader-second", "prompt-lora" }));
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("second"));
    }

    /// <summary>Preset prompt text can add a LoRA while the trigger still uses the loader.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public static void TestPresetPromptLoRAExclusion(bool inlinePreset)
    {
        using MemoryStream storage = new();
        using LiteDatabase database = new(storage);
        SessionHandler handler = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
        handler.DBLock = new();
        handler.T2IPresets = database.GetCollection<T2IPreset>("presets");
        Session session = NewSession(handler);
        handler.T2IPresets.Insert(new T2IPreset
        {
            ID = $"{session.User.UserID}///fixture-preset",
            Title = "fixture-preset",
            ParamMap = new() { ["prompt"] = "<lora:prompt-lora>{value}" }
        });
        JObject request = new()
        {
            ["prompt"] = inlinePreset ? "<preset:fixture-preset><trigger>" : "<trigger>",
            ["loras"] = "loader-second",
            ["loraweights"] = "1"
        };
        if (!inlinePreset)
        {
            request["presets"] = new JArray("fixture-preset");
        }
        T2IParamInput input = T2IAPI.RequestToParams(session, request);

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Loras), Is.EqualTo(new[] { "loader-second", "prompt-lora" }));
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("second"));
    }

    /// <summary>LoRAs from a wildcard stay active and supply no trigger words, even in a later prompt.</summary>
    [Test]
    public static void TestWildcardLoRAExclusion()
    {
        WildcardsHelper.WildcardFiles["trigger-phrase-test"] = new()
        {
            Name = "trigger-phrase-test",
            Options = ["<lora:prompt-lora>"]
        };
        try
        {
            T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
            {
                ["prompt"] = "<wildcard:trigger-phrase-test><trigger>",
                ["negativeprompt"] = "<trigger>"
            });

            ParsePrompts(input);

            Assert.That(input.Get(T2IParamTypes.Loras), Is.EqualTo(new[] { "prompt-lora" }));
            Assert.That(input.Get(T2IParamTypes.Prompt), Is.Empty);
            Assert.That(input.Get(T2IParamTypes.NegativePrompt), Is.Empty);
        }
        finally
        {
            WildcardsHelper.WildcardFiles.TryRemove("trigger-phrase-test", out _);
        }
    }

    /// <summary>Cloned grid cells keep the base loader phrases after they append an axis LoRA.</summary>
    [TestCase("loader-second", "second")]
    [TestCase("", "")]
    public static void TestGridAxisLoRAExclusion(string loaderLora, string expectedPrompt)
    {
        T2IParamInput baseInput = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = "<trigger>",
            ["loras"] = loaderLora
        }, false);
        T2IParamInput cell = baseInput.Clone();
        GridGeneratorExtension.ApplyCommaStackable(cell, new() { [T2IParamTypes.Loras.Type] = ["axis-lora"] });

        ParsePrompts(cell);

        Assert.That(cell.Get(T2IParamTypes.Loras), Does.Contain("axis-lora"));
        Assert.That(cell.Get(T2IParamTypes.Prompt), Is.EqualTo(expectedPrompt));
    }

    /// <summary>Runs the same early and late parameter logic as a generation without queuing one.</summary>
    private static void ParsePrompts(T2IParamInput input)
    {
        input.ApplySpecialLogic();
        input.ApplyLateSpecialLogic();
    }

    /// <summary>Registers one model name and its trigger metadata in memory.</summary>
    private static void AddModel(T2IModelHandler handler, string name, string phrase)
    {
        handler.Models[name] = new(handler, null, null, name) { Metadata = new() { TriggerPhrase = phrase } };
    }

    /// <summary>Creates a non-persistent session authorized to select the fixture model.</summary>
    private static Session NewSession(SessionHandler handler = null)
    {
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        user.Data = new() { ID = "trigger-phrase-test" };
        user.SessionHandlerSource = handler;
        user.CalculatedRole = new("trigger-phrase-test");
        user.CalculatedRole.Data.PermissionFlags.Add("*");
        return new() { User = user, Persist = false };
    }
}
