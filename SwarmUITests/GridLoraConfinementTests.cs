using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_GridGeneratorExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.WebAPI;

namespace SwarmUITests;

/// <summary>Grid LoRA axes stay index-aligned with the base LoRAs. A missing base confinement list means global (0).</summary>
[TestFixture]
[NonParallelizable]
public class GridLoraConfinementTests : SwarmUITest
{
    /// <summary>Prepares the basics.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("loras", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
        GridGeneratorExtension extension = new() { FilePath = "src/BuiltinExtensions/GridGenerator/" };
        extension.OnPreInit();
        extension.OnInit();
    }

    /// <summary>Dry-run duplicate LoRA axes through parsing, cell expansion, and stacking.</summary>
    [TestCase("defaults", 18)]
    [TestCase("fixed", 18)]
    [TestCase("varying", 72)]
    [TestCase("pinned", 6)]
    public static void TestSimpleGridLoraStack(string mode, int expectedCells)
    {
        string[] first = ["first/a", "first/b", "first/c", "first/d", "first/e", "first/f"];
        string[] second = ["second/a,second/detail", "second/b", "second/c"];
        T2IModelHandler handler = new() { ModelType = "LoRA" };
        foreach (string name in first.Concat(second.SelectMany(cell => cell.Split(','))))
        {
            handler.Models[name] = new(handler, null, null, name)
            {
                Metadata = new() { LoraDefaultWeight = name.StartsWith("first/") ? "0.4" : "0.6" }
            };
        }
        bool hadHandler = Program.T2IModelSets.TryGetValue("LoRA", out T2IModelHandler priorHandler);
        Program.T2IModelSets["LoRA"] = handler;
        ModelsAPI.ExtraModelProviders["grid-lora-test"] = _ => [];
        Action<GridGenCore.GridRunner> preprocess = GridGenCore.PostPreprocessCallback;
        Action<GridGenCore.SingleGridCall, T2IParamInput, bool> apply = GridGenCore.GridCallApplyHook;
        GridGenCore.PostPreprocessCallback = null;
        List<T2IParamInput> applied = [];
        GridGenCore.GridCallApplyHook = (cell, input, dry) =>
        {
            apply(cell, input, dry);
            applied.Add(input);
        };
        try
        {
            bool pinned = mode == "pinned";
            T2IParamInput input = pinned ? Base("session/lora", "second/c") : Base("session/lora");
            input.Set(T2IParamTypes.LoraWeights, pinned ? ["0.8", "1"] : ["0.8"]);
            input.Set(T2IParamTypes.LoraTencWeights, ["0.7"]);
            input.Set(T2IParamTypes.LoraSectionConfinement, ["1"]);
            JArray axes = [new JObject { ["mode"] = "loras", ["vals"] = string.Join("||", first) }];
            if (!pinned)
            {
                axes.Add(new JObject { ["mode"] = "loras", ["vals"] = string.Join("||", second) });
            }
            if (mode == "fixed")
            {
                input.Set(T2IParamTypes.LoraWeights, ["0.8", "0.5", "0.5", "0.5"]);
                input.Set(T2IParamTypes.LoraSectionConfinement, ["1", "5", "5", "5"]);
            }
            if (mode == "varying")
            {
                axes.Add(new JObject { ["mode"] = "loraweights", ["vals"] = "0.5,0.5,0.5||0.7,0.7,0.7" });
                axes.Add(new JObject { ["mode"] = "lorasectionconfinement", ["vals"] = "5,5,5||0,0,0" });
            }
            GridGeneratorExtension.SwarmUIGridData data = new() { PinnedGridLoras = pinned ? 1 : 0, DryRun = true };
            GridGenCore.Grid grid = GridGenCore.Run(input, axes, data, null, "", "", "", true, false, false, false,
                true, true, "Just Images", "png", null);
            Assert.That(applied, Has.Count.EqualTo(expectedCells));
            if (!pinned)
            {
                Assert.That(grid.Axes[1].ID, Is.EqualTo("loras_1"));
                Assert.That(grid.Axes[1].Mode.ID, Is.EqualTo("loras"));
            }
            HashSet<string> combinations = [];
            foreach (T2IParamInput cell in applied)
            {
                List<string> names = cell.Get(T2IParamTypes.Loras);
                List<string> weights = cell.Get(T2IParamTypes.LoraWeights);
                List<string> tencWeights = cell.Get(T2IParamTypes.LoraTencWeights);
                List<string> sections = cell.Get(T2IParamTypes.LoraSectionConfinement);
                Assert.That(names[0], Is.EqualTo("session/lora"));
                Assert.That(weights[0], Is.EqualTo("0.8"));
                Assert.That(tencWeights[0], Is.EqualTo("0.7"));
                Assert.That(sections[0], Is.EqualTo("1"));
                Assert.That(weights, Has.Count.EqualTo(names.Count));
                Assert.That(tencWeights, Has.Count.EqualTo(names.Count));
                Assert.That(sections, Has.Count.EqualTo(names.Count));
                Assert.That(names.Skip(1).Count(name => name.StartsWith("first/")), Is.EqualTo(1));
                Assert.That(names.Skip(1).Count(name => name.StartsWith("second/") && name != "second/detail"), Is.EqualTo(1));
                Assert.That(names.Contains("second/detail"), Is.EqualTo(names.Contains("second/a")));
                for (int i = 1; i < names.Count; i++)
                {
                    Assert.That(tencWeights[i], Is.EqualTo(weights[i]));
                    if (mode == "varying")
                    {
                        Assert.That(weights[i], Is.EqualTo(weights[1]).And.AnyOf("0.5", "0.7"));
                        Assert.That(sections[i], Is.EqualTo(sections[1]).And.AnyOf("5", "0"));
                    }
                    else
                    {
                        string expectedWeight = mode == "fixed" ? "0.5" : "1";
                        Assert.That(weights[i], Is.EqualTo(expectedWeight));
                        Assert.That(sections[i], Is.EqualTo(mode == "fixed" ? "5" : "0"));
                    }
                }
                combinations.Add(string.Join(",", names) + ":" + weights[1] + ":" + sections[1]);
            }
            Assert.That(combinations, Has.Count.EqualTo(expectedCells));
        }
        finally
        {
            GridGenCore.GridCallApplyHook = apply;
            GridGenCore.PostPreprocessCallback = preprocess;
            ModelsAPI.ExtraModelProviders.TryRemove("grid-lora-test", out _);
            if (hadHandler)
            {
                Program.T2IModelSets["LoRA"] = priorHandler;
            }
            else
            {
                Program.T2IModelSets.Remove("LoRA");
            }
        }
    }

    /// <summary>Base EVEANI at 0.8 with no confinement, plus an axis LoRA confined to Base (5), keeps EVEANI global.</summary>
    [Test]
    public static void TestGlobalBaseStaysGlobalWhenAxisIsBaseOnly()
    {
        T2IParamInput input = Base("EVEANI");
        input.Set(T2IParamTypes.LoraWeights, new List<string>() { "0.8" });
        // Confinement is inserted first. Dictionary order must not decide which list is the base count.
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.LoraSectionConfinement.Type] = ["5"];
        stack[T2IParamTypes.Loras.Type] = ["style"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(Joined(input, T2IParamTypes.Loras), Is.EqualTo("EVEANI,style"));
        Assert.That(Joined(input, T2IParamTypes.LoraWeights), Is.EqualTo("0.8"));
        Assert.That(Joined(input, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("0,5"));
    }

    /// <summary>An existing base confinement stays on the base LoRA when the axis confinement is global.</summary>
    [Test]
    public static void TestExistingConfinementStaysOnTheBaseLora()
    {
        T2IParamInput input = Base("EVEANI");
        input.Set(T2IParamTypes.LoraSectionConfinement, new List<string>() { "5" });
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.LoraSectionConfinement.Type] = ["0"];
        stack[T2IParamTypes.Loras.Type] = ["style"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(Joined(input, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("5,0"));
    }

    /// <summary>No base LoRAs means the axis value is stored as given.</summary>
    [Test]
    public static void TestNoBaseLorasLeavesTheAxisValue()
    {
        T2IParamInput input = new(null);
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.LoraSectionConfinement.Type] = ["5"];
        stack[T2IParamTypes.Loras.Type] = ["style"];
        stack[T2IParamTypes.LoraWeights.Type] = ["0.4"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(Joined(input, T2IParamTypes.Loras), Is.EqualTo("style"));
        Assert.That(Joined(input, T2IParamTypes.LoraWeights), Is.EqualTo("0.4"));
        Assert.That(Joined(input, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("5"));
    }

    /// <summary>A short base weight list is padded with 1 up to the base LoRA count, then the axis weight is appended.</summary>
    [Test]
    public static void TestShortWeightsPadWithOne()
    {
        T2IParamInput input = Base("EVEANI", "OTHER");
        input.Set(T2IParamTypes.LoraWeights, new List<string>() { "0.8" });
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.LoraWeights.Type] = ["0.4"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(Joined(input, T2IParamTypes.LoraWeights), Is.EqualTo("0.8,1,0.4"));
    }

    /// <summary>A short text-encoder weight list copies the base LoRA weight at each missing index, else 1.</summary>
    [Test]
    public static void TestShortTencPadsFromBaseWeight()
    {
        T2IParamInput matched = Base("EVEANI", "OTHER");
        matched.Set(T2IParamTypes.LoraWeights, new List<string>() { "0.8", "0.3" });
        Dictionary<T2IParamType, List<string>> matchedStack = [];
        matchedStack[T2IParamTypes.LoraTencWeights.Type] = ["0.2"];
        GridGeneratorExtension.ApplyCommaStackable(matched, matchedStack);
        Assert.That(Joined(matched, T2IParamTypes.LoraTencWeights), Is.EqualTo("0.8,0.3,0.2"));

        T2IParamInput shortWeights = Base("EVEANI", "OTHER");
        shortWeights.Set(T2IParamTypes.LoraWeights, new List<string>() { "0.8" });
        Dictionary<T2IParamType, List<string>> shortStack = [];
        shortStack[T2IParamTypes.LoraTencWeights.Type] = ["0.2"];
        GridGeneratorExtension.ApplyCommaStackable(shortWeights, shortStack);
        Assert.That(Joined(shortWeights, T2IParamTypes.LoraTencWeights), Is.EqualTo("0.8,1,0.2"));
    }

    /// <summary>A confinement value stored as a comma string is aligned the same way as a list.</summary>
    [Test]
    public static void TestStringConfinementAndStringLoraCount()
    {
        T2IParamInput input = Base("EVEANI");
        input.InternalSet.ValuesInput[T2IParamTypes.LoraSectionConfinement.Type.ID] = "5";
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.LoraSectionConfinement.Type] = ["0"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(Joined(input, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("5,0"));

        T2IParamInput counted = new(null);
        counted.InternalSet.ValuesInput[T2IParamTypes.Loras.Type.ID] = "EVEANI,OTHER";
        Dictionary<T2IParamType, List<string>> countStack = [];
        countStack[T2IParamTypes.LoraSectionConfinement.Type] = ["5"];
        GridGeneratorExtension.ApplyCommaStackable(counted, countStack);
        Assert.That(Joined(counted, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("0,0,5"));
    }

    /// <summary>Appending an axis LoRA without a confinement axis leaves the base confinement list alone.</summary>
    [Test]
    public static void TestNoConfinementAxisLeavesTheBaseList()
    {
        T2IParamInput confined = Base("EVEANI");
        confined.Set(T2IParamTypes.LoraSectionConfinement, new List<string>() { "5" });
        Dictionary<T2IParamType, List<string>> confinedStack = [];
        confinedStack[T2IParamTypes.Loras.Type] = ["style"];
        GridGeneratorExtension.ApplyCommaStackable(confined, confinedStack);
        Assert.That(Joined(confined, T2IParamTypes.Loras), Is.EqualTo("EVEANI,style"));
        Assert.That(Joined(confined, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("5"));

        T2IParamInput global = Base("EVEANI");
        global.Set(T2IParamTypes.LoraWeights, new List<string>() { "0.8" });
        Dictionary<T2IParamType, List<string>> globalStack = [];
        globalStack[T2IParamTypes.Loras.Type] = ["style"];
        GridGeneratorExtension.ApplyCommaStackable(global, globalStack);
        Assert.That(global.TryGet(T2IParamTypes.LoraSectionConfinement, out List<string> _), Is.False);
        Assert.That(Joined(global, T2IParamTypes.LoraWeights), Is.EqualTo("0.8"));
    }

    /// <summary>A non-LoRA stackable value is still a plain join, with no LoRA padding.</summary>
    [Test]
    public static void TestNonLoraStackableStaysAPlainJoin()
    {
        T2IParamInput input = new(null);
        input.Set(T2IParamTypes.Prompt, "hello");
        Dictionary<T2IParamType, List<string>> stack = [];
        stack[T2IParamTypes.Prompt.Type] = ["world"];
        GridGeneratorExtension.ApplyCommaStackable(input, stack);
        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("hello,world"));
    }

    /// <summary>The pure aligner pads up to the base count, appends the axis, and does not truncate a longer list.</summary>
    [Test]
    public static void TestAlignStackedLoraList()
    {
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(null, 1, _ => "0", ["5"])), Is.EqualTo("0,5"));
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(["5"], 1, _ => "0", ["0"])), Is.EqualTo("5,0"));
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(null, 0, _ => "0", ["5"])), Is.EqualTo("5"));
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(["0.8"], 2, _ => "1", ["0.4"])), Is.EqualTo("0.8,1,0.4"));
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(null, 2, index => index == 0 ? "0.8" : "1", ["0.2"])), Is.EqualTo("0.8,1,0.2"));
        Assert.That(string.Join(",", GridGeneratorExtension.AlignStackedLoraList(["5", "9"], 1, _ => "0", ["0"])), Is.EqualTo("5,9,0"));
    }

    /// <summary>One cell input whose base LoRAs are <paramref name="names"/>.</summary>
    static T2IParamInput Base(params string[] names)
    {
        T2IParamInput input = new(null);
        input.Set(T2IParamTypes.Loras, new List<string>(names));
        return input;
    }

    /// <summary>Comma form of a list param that must be present.</summary>
    static string Joined(T2IParamInput input, T2IRegisteredParam<List<string>> param)
    {
        Assert.That(input.TryGet(param, out List<string> values), Is.True, param.Type.ID);
        return string.Join(",", values);
    }
}
