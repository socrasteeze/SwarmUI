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
        AddModel(loras, "loader-separated", " ; First_Tag ; ; first tag ; second ; ");
        AddModel(loras, "loader-empty", " ; ; ");
        AddModel(loras, "prompt-lora", "prompt phrase");
        AddModel(loras, "axis-lora", "axis phrase");
        AddModel(loras, "preset-lora", "preset phrase");
        AddModel(loras, "mixed-trigger", @"fixture (alias), escaped \(literal\), (tag:1.2)");
        AddModel(loras, "fixture-lora (v2)", "embedded phrase");
        T2IModelHandler checkpoints = new() { ModelType = "Stable-Diffusion" };
        AddModel(checkpoints, "fixture-checkpoint", "checkpoint phrase");
        AddModel(checkpoints, "fixture-legacy", "checkpoint phrase");
        checkpoints.Models["fixture-legacy"].ModelClass = new()
        {
            ID = "fixture-legacy",
            CompatClass = new() { ID = "fixture-legacy", SupportLegacyPromptParser = true }
        };
        checkpoints.Models["fixture-checkpoint"].ModelClass = new()
        {
            ID = "fixture-checkpoint",
            CompatClass = new() { ID = "fixture-checkpoint", SupportLegacyPromptParser = false }
        };
        Program.T2IModelSets = new(SavedModels) { ["LoRA"] = loras, ["Stable-Diffusion"] = checkpoints };
        Program.ServerSettings.Metadata.ImageMetadataIncludeModelHash = false;
        ModelsAPI.ExtraModelProviders["trigger-phrase-test"] = _ => [];
    }

    /// <summary>Restores model state after the test.</summary>
    [TearDown]
    public void RestoreModels()
    {
        WildcardsHelper.WildcardFiles.TryRemove("trigger-phrase-test", out _);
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

    /// <summary>Trims trigger entries, drops blanks, and keeps the first whole-entry match through final prompt dedupe.</summary>
    [TestCase("loader-separated,loader-second", "<trigger>, SECOND, first tag closeup", "First_Tag, second, first tag closeup")]
    [TestCase("loader-empty", "before <trigger>after", "before after")]
    public static void TestLoaderTriggerEntries(string loras, string prompt, string expected)
    {
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["prompt"] = prompt,
            ["loras"] = loras
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo(expected));
    }

    /// <summary>Installs a single deterministic choice without opening wildcard files.</summary>
    private static void SetWildcard(string option)
    {
        WildcardsHelper.WildcardFiles["trigger-phrase-test"] = new() { Name = "trigger-phrase-test", Options = [option] };
    }

    /// <summary>Imported aliases remain literal while explicit weights and typed prompt syntax retain their meaning.</summary>
    [Test]
    public static void TestLegacyLoaderTriggerParentheses()
    {
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["model"] = "fixture-legacy",
            ["prompt"] = @"<trigger>, (typed), \(typed literal\)",
            ["loras"] = "mixed-trigger",
            ["loraweights"] = "1"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("fixture (alias), escaped (literal), <weight[1.2]:tag>, <weight[1.1]:typed>, (typed literal)"));
    }

    /// <summary>Wildcard aliases remain literal and an embedded LoRA name can contain parentheses.</summary>
    [TestCase("wildcard")]
    [TestCase("wc")]
    public static void TestLegacyWildcardParentheses(string tag)
    {
        SetWildcard(@"fixture (alias), escaped \(literal\), (tag:1.2)<lora:fixture-lora (v2)>");
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["model"] = "fixture-legacy",
            ["prompt"] = $"<{tag}:trigger-phrase-test>, (typed)"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Loras), Is.EqualTo(new[] { "fixture-lora (v2)" }));
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("fixture (alias), escaped (literal), <weight[1.2]:tag>, <weight[1.1]:typed>"));
    }

    /// <summary>Legacy conversion preserves wildcard literals in an inline preset that wraps the prompt.</summary>
    [Test]
    public static void TestLegacyInlinePresetWildcardParentheses()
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
            ParamMap = new() { ["prompt"] = "<wildcard:trigger-phrase-test>, {value}" }
        });
        SetWildcard(@"fixture (alias), escaped \(literal\), (tag:1.2)");
        T2IParamInput input = T2IAPI.RequestToParams(session, new JObject
        {
            ["model"] = "fixture-legacy",
            ["prompt"] = "<preset:fixture-preset>(typed)"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("fixture (alias), escaped (literal), <weight[1.2]:tag>, <weight[1.1]:typed>"));
    }

    /// <summary>Trigger and wildcard text remains unmodified when legacy parsing does not apply.</summary>
    [TestCase("fixture-checkpoint", true)]
    [TestCase("fixture-legacy", false)]
    public static void TestParenthesesWithoutLegacyParsing(string model, bool parseAlternativeSyntaxes)
    {
        Session session = NewSession();
        session.User.Settings = new();
        session.User.Settings.ParamParsing.ParseAlternativePromptSyntaxes = parseAlternativeSyntaxes;
        SetWildcard(@"wildcard (alias), \(literal\), (other:1.2)");
        T2IParamInput input = T2IAPI.RequestToParams(session, new JObject
        {
            ["model"] = model,
            ["prompt"] = @"<trigger>, <wc:trigger-phrase-test>, (typed), \(typed literal\)",
            ["loras"] = "mixed-trigger",
            ["loraweights"] = "1"
        });

        ParsePrompts(input);

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo(@"fixture (alias), escaped \(literal\), (tag:1.2), wildcard (alias), \(literal\), (other:1.2), (typed), \(typed literal\)"));
    }

    /// <summary>An inline model change can occur after the basic trigger pass. The final parser determines escaping.</summary>
    [TestCase("fixture-checkpoint", "fixture-legacy", "fixture (alias), escaped (literal), <weight[1.2]:tag>")]
    [TestCase("fixture-legacy", "fixture-checkpoint", @"fixture (alias), escaped \(literal\), (tag:1.2)")]
    public static void TestInlineModelChange(string initialModel, string finalModel, string expected)
    {
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["model"] = initialModel,
            ["prompt"] = $"<trigger><param[model]:{finalModel}>",
            ["loras"] = "mixed-trigger",
            ["loraweights"] = "1"
        });
        ParsePrompts(input);
        Assert.That(input.Get(T2IParamTypes.Model).Name, Is.EqualTo(finalModel));
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo(expected));
    }

    /// <summary>A retry or a forwarded generation must not reinterpret literals from the first pass.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public static void TestResolvedPromptParentheses(bool forward)
    {
        SetWildcard(@"by painter \(studio\)");
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["model"] = "fixture-legacy",
            ["prompt"] = "<wc:trigger-phrase-test>, <trigger>, (typed)",
            ["negativeprompt"] = @"negative \(literal\)",
            ["loras"] = "mixed-trigger",
            ["loraweights"] = "1"
        });
        ParsePrompts(input);
        if (forward)
        {
            JObject request = input.ToJSON();
            request["forwardswarmdata"] = true;
            request["forwarded_request_id"] = "12345678123456781234567812345678";
            input = T2IAPI.RequestToParams(NewSession(), request);
        }
        input.ApplyLateSpecialLogic();

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("by painter (studio), fixture (alias), escaped (literal), <weight[1.2]:tag>, <weight[1.1]:typed>"));
        Assert.That(input.Get(T2IParamTypes.NegativePrompt), Is.EqualTo("negative (literal)"));
    }

    /// <summary>Neither a correlation ID nor the response flag alone marks freshly typed text as resolved.</summary>
    [TestCase(true, null)]
    [TestCase(true, "invalid")]
    [TestCase(false, "12345678123456781234567812345678")]
    public static void TestFreshPromptParentheses(bool forwardData, string id)
    {
        T2IParamInput input = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["model"] = "fixture-legacy",
            ["prompt"] = "(typed)",
            ["forwardswarmdata"] = forwardData,
            ["forwarded_request_id"] = id
        });
        ParsePrompts(input);
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("<weight[1.1]:typed>"));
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

    /// <summary>Grid axes, grid preset lists, prompt tags, and checkpoints do not supply trigger phrases.</summary>
    [TestCase("loader-second", "second")]
    [TestCase("", "")]
    public static void TestGridAxisLoRAExclusion(string loaderLora, string expectedPrompt)
    {
        T2IParamInput baseInput = T2IAPI.RequestToParams(NewSession(), new JObject
        {
            ["prompt"] = "<lora:prompt-lora><trigger>",
            ["model"] = "fixture-checkpoint",
            ["loras"] = loaderLora
        }, false);
        T2IParamInput cell = baseInput.Clone();
        GridGeneratorExtension.ApplyCommaStackable(cell, new() { [T2IParamTypes.Loras.Type] = ["axis-lora"] });
        cell.MergePresetLoras = true;
        new T2IPreset { ParamMap = new() { ["loras"] = "preset-lora" } }.ApplyTo(cell);

        ParsePrompts(cell);

        Assert.That(cell.Get(T2IParamTypes.Loras), Does.Contain("axis-lora").And.Contain("preset-lora").And.Contain("prompt-lora"));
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
