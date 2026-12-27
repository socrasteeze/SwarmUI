using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_GridGeneratorExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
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
        if (GridGeneratorExtension.PresetsParameter is null)
        {
            extension.OnPreInit();
        }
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
        GridGenCore.Grid grid = RunDryGrid(input, axes, pinned ? 1 : 0, first.Concat(second), out List<T2IParamInput> applied);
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

    /// <summary>Classic and Simple grid cells merge request and axis presets after applying the LoRA axes.</summary>
    [TestCase(null)]
    [TestCase(0)]
    public static void TestGridPresetLoraMerge(int? pinnedCount)
    {
        T2IParamInput input = Base("fixture/loader");
        input.Set(T2IParamTypes.LoraWeights, ["0.8"]);
        input.Set(T2IParamTypes.LoraTencWeights, ["0.7"]);
        input.Set(T2IParamTypes.LoraSectionConfinement, ["1"]);
        JArray axes =
        [
            new JObject { ["mode"] = "loras", ["vals"] = "fixture/axis" },
            new JObject { ["mode"] = "loraweights", ["vals"] = "0.5" },
            new JObject { ["mode"] = "lorasectionconfinement", ["vals"] = "5" }
        ];
        if (pinnedCount.HasValue)
        {
            axes[0]["loraGroup"] = "loras";
            axes[1]["loraGroup"] = "loras";
            axes[2]["loraGroup"] = "loras";
            axes.Add(GroupAxis("loras", "loras2", "fixture/axis2"));
            axes.Add(GroupAxis("loraweights", "loras2", "0.9"));
            axes.Add(GroupAxis("lorasectionconfinement", "loras2", "7"));
        }
        else
        {
            axes.Add(new JObject { ["mode"] = "loratencweights", ["vals"] = "0.4" });
        }
        T2IPreset requestPreset = new()
        {
            ParamMap = new() { ["loras"] = "fixture/request", ["loraweights"] = "0.3" }
        };
        T2IPreset first = new()
        {
            Title = "fixture first",
            ParamMap = new()
            {
                ["loras"] = "fixture/axis.safetensors,fixture/preset",
                ["loraweights"] = "9,0.6",
                ["loratencweights"] = "8,0.2",
                ["lorasectionconfinement"] = "9,2"
            }
        };
        T2IPreset second = new()
        {
            Title = "fixture second",
            ParamMap = new() { ["loras"] = "fixture/preset.safetensors,fixture/extra", ["lorasectionconfinement"] = "8,3" }
        };
        axes.Add(new JObject { ["mode"] = GridGeneratorExtension.PresetAxisId, ["vals"] = "fixture first, fixture second||" });
        input.PendingPresets.Add(requestPreset);
        // The validation provider must stay installed while the cell applies the presets.
        RunDryGrid(input, axes, pinnedCount, ["fixture/axis,fixture/axis2,fixture/request,fixture/preset,fixture/extra"], out List<T2IParamInput> applied, cell =>
        {
            cell.ApplySpecialLogic();
            Assert.That(GridGeneratorExtension.TryResolvePresetCell([first, second], cell.Get(GridGeneratorExtension.PresetsParameter), out List<T2IPreset> matches, out _), Is.True);
            foreach (T2IPreset preset in matches)
            {
                preset.ApplyTo(cell);
            }
            new T2IPreset { ParamMap = new() { ["steps"] = "12" } }.ApplyTo(cell);
        });
        Assert.That(applied, Has.Count.EqualTo(1));
        T2IParamInput cell = applied[0];
        string axisNames = pinnedCount.HasValue ? "fixture/axis2,fixture/axis" : "fixture/axis";
        string axisWeights = pinnedCount.HasValue ? "0.9,0.5" : "0.5";
        string axisTenc = pinnedCount.HasValue ? axisWeights : "0.4";
        string axisSections = pinnedCount.HasValue ? "7,5" : "5";
        Assert.That(Joined(cell, T2IParamTypes.Loras), Is.EqualTo($"fixture/loader,{axisNames},fixture/request,fixture/preset,fixture/extra"));
        Assert.That(Joined(cell, T2IParamTypes.LoraWeights), Is.EqualTo($"0.8,{axisWeights},0.3,0.6,1"));
        Assert.That(Joined(cell, T2IParamTypes.LoraTencWeights), Is.EqualTo($"0.7,{axisTenc},0.3,0.2,1"));
        Assert.That(Joined(cell, T2IParamTypes.LoraSectionConfinement), Is.EqualTo($"1,{axisSections},0,2,3"));
        Assert.That(cell.Get(T2IParamTypes.Steps), Is.EqualTo(12));
        Assert.That(cell.LoaderLoras, Is.EqualTo(new[] { "fixture/loader" }));
    }

    /// <summary>Dry-run tagged LoRA axes with independent controls, including a single comma-stack cell.</summary>
    [TestCase("varying", 32)]
    [TestCase("fixed", 4)]
    [TestCase("defaults", 4)]
    public static void TestTaggedSimpleGridLoraStack(string mode, int expectedCells)
    {
        string[] first = mode == "varying" ? ["first/a,first/detail"] : ["first/a,first/detail", "first/b,first/detail"];
        string[] second = ["second/a,second/detail,second/accent", "second/b"];
        T2IParamInput input = Base("session/lora", "session/extra");
        input.Set(T2IParamTypes.LoraWeights, ["0.8", "0.3"]);
        input.Set(T2IParamTypes.LoraTencWeights, ["0.7"]);
        input.Set(T2IParamTypes.LoraSectionConfinement, ["1"]);
        // The control axes deliberately precede or follow different LoRA axes.
        JArray axes = [];
        if (mode == "varying")
        {
            axes.Add(GroupAxis("lorasectionconfinement", "loras2", "0,7"));
            axes.Add(GroupAxis("loraweights", "loras", "0.25,0.75"));
        }
        if (mode == "fixed")
        {
            axes.Add(GroupAxis("loraweights", "loras", "0.25"));
        }
        axes.Add(GroupAxis("loras", "loras", first.Length == 1 ? first[0] + "||" : string.Join("||", first)));
        if (mode == "varying")
        {
            axes.Add(GroupAxis("lorasectionconfinement", "loras", "5,1"));
        }
        axes.Add(GroupAxis("loras", "loras2", string.Join("||", second)));
        if (mode == "varying")
        {
            axes.Add(GroupAxis("loraweights", "loras2", "0.4,0.9"));
        }
        if (mode == "fixed")
        {
            axes.Add(GroupAxis("lorasectionconfinement", "loras2", "7"));
        }
        RunDryGrid(input, axes, 0, first.Concat(second), out List<T2IParamInput> applied);
        Assert.That(applied, Has.Count.EqualTo(expectedCells));
        HashSet<string> combinations = [];
        foreach (T2IParamInput cell in applied)
        {
            List<string> names = cell.Get(T2IParamTypes.Loras);
            List<string> weights = cell.Get(T2IParamTypes.LoraWeights);
            List<string> tencWeights = cell.Get(T2IParamTypes.LoraTencWeights);
            List<string> sections = cell.Get(T2IParamTypes.LoraSectionConfinement);
            Assert.That(names.Take(2), Is.EqualTo(new[] { "session/lora", "session/extra" }));
            int firstIndex = names.FindIndex(name => name.StartsWith("first/"));
            int secondIndex = names.FindIndex(name => name.StartsWith("second/"));
            int secondWidth = names.Count(name => name.StartsWith("second/"));
            Assert.That(firstIndex, Is.GreaterThanOrEqualTo(2));
            Assert.That(secondIndex, Is.GreaterThanOrEqualTo(2));
            Assert.That(names, Has.Count.EqualTo(4 + secondWidth));
            Assert.That(first, Does.Contain(string.Join(",", names.Skip(firstIndex).Take(2))));
            Assert.That(second, Does.Contain(string.Join(",", names.Skip(secondIndex).Take(secondWidth))));
            Assert.That(weights, Has.Count.EqualTo(names.Count));
            Assert.That(tencWeights, Has.Count.EqualTo(names.Count));
            Assert.That(sections, Has.Count.EqualTo(names.Count));
            Assert.That(weights.Take(2), Is.EqualTo(new[] { "0.8", "0.3" }));
            Assert.That(tencWeights.Take(2), Is.EqualTo(new[] { "0.7", "0.3" }));
            Assert.That(sections.Take(2), Is.EqualTo(new[] { "1", "0" }));
            Assert.That(tencWeights.Skip(2), Is.EqualTo(weights.Skip(2)));
            Assert.That(weights[firstIndex + 1], Is.EqualTo(weights[firstIndex]));
            Assert.That(sections[firstIndex + 1], Is.EqualTo(sections[firstIndex]));
            Assert.That(weights.Skip(secondIndex).Take(secondWidth), Is.All.EqualTo(weights[secondIndex]));
            Assert.That(sections.Skip(secondIndex).Take(secondWidth), Is.All.EqualTo(sections[secondIndex]));
            if (mode == "varying")
            {
                Assert.That(weights[firstIndex], Is.AnyOf("0.25", "0.75"));
                Assert.That(weights[secondIndex], Is.AnyOf("0.4", "0.9"));
                Assert.That(sections[firstIndex], Is.AnyOf("5", "1"));
                Assert.That(sections[secondIndex], Is.AnyOf("0", "7"));
            }
            else
            {
                Assert.That(weights[firstIndex], Is.EqualTo(mode == "fixed" ? "0.25" : "1"));
                Assert.That(weights[secondIndex], Is.EqualTo("1"));
                Assert.That(sections[firstIndex], Is.EqualTo("0"));
                Assert.That(sections[secondIndex], Is.EqualTo(mode == "fixed" ? "7" : "0"));
            }
            combinations.Add($"{names[firstIndex]}:{weights[firstIndex]}:{sections[firstIndex]}|{names[secondIndex]}:{weights[secondIndex]}:{sections[secondIndex]}");
        }
        Assert.That(combinations, Has.Count.EqualTo(expectedCells));
    }

    /// <summary>One pinned group keeps its own controls while the remaining one-cell stack varies.</summary>
    [TestCase("loras")]
    [TestCase("loras2")]
    public static void TestPinnedTaggedSimpleGridLoraStack(string activeGroup)
    {
        T2IParamInput input = Base("session/lora", "pinned/a", "pinned/detail");
        input.Set(T2IParamTypes.LoraWeights, ["0.8", "0.6", "0.6"]);
        input.Set(T2IParamTypes.LoraTencWeights, ["0.7"]);
        input.Set(T2IParamTypes.LoraSectionConfinement, ["1", "5", "5"]);
        JArray axes = [
            GroupAxis("loraweights", activeGroup, "0.2,0.4"),
            GroupAxis("loras", activeGroup, "active/a,active/detail||"),
            GroupAxis("lorasectionconfinement", activeGroup, "7")
        ];
        RunDryGrid(input, axes, 2, ["active/a", "active/detail"], out List<T2IParamInput> applied);
        Assert.That(applied, Has.Count.EqualTo(2));
        HashSet<string> combinations = [];
        foreach (T2IParamInput cell in applied)
        {
            Assert.That(Joined(cell, T2IParamTypes.Loras), Is.EqualTo("session/lora,pinned/a,pinned/detail,active/a,active/detail"));
            List<string> weights = cell.Get(T2IParamTypes.LoraWeights);
            Assert.That(weights[3], Is.AnyOf("0.2", "0.4"));
            Assert.That(Joined(cell, T2IParamTypes.LoraWeights), Is.EqualTo($"0.8,0.6,0.6,{weights[3]},{weights[3]}"));
            Assert.That(Joined(cell, T2IParamTypes.LoraTencWeights), Is.EqualTo($"0.7,0.6,0.6,{weights[3]},{weights[3]}"));
            Assert.That(Joined(cell, T2IParamTypes.LoraSectionConfinement), Is.EqualTo("1,5,5,7,7"));
            combinations.Add(weights[3]);
        }
        Assert.That(combinations, Is.EquivalentTo(new[] { "0.2", "0.4" }));
    }

    /// <summary>Legacy controls can vary across both pickers as one axis, with the other control independent.</summary>
    [TestCase("weights")]
    [TestCase("sections")]
    [TestCase("both")]
    public static void TestSharedTaggedSimpleGridLoraControls(string sharedControl)
    {
        string[] first = ["first/a,first/detail", "first/b"];
        string[] second = ["second/a", "second/b,second/detail,second/accent"];
        T2IParamInput input = Base("session/lora");
        input.Set(T2IParamTypes.LoraWeights, ["0.8"]);
        input.Set(T2IParamTypes.LoraTencWeights, ["0.7"]);
        input.Set(T2IParamTypes.LoraSectionConfinement, ["1"]);
        JArray axes = [
            GroupAxis("loraweights", sharedControl == "sections" ? "loras2" : "both", "0.25,0.75"),
            GroupAxis("loras", "loras", string.Join("||", first)),
            GroupAxis("lorasectionconfinement", sharedControl == "weights" ? "loras2" : "both", "0,7"),
            GroupAxis("loras", "loras2", string.Join("||", second))
        ];
        RunDryGrid(input, axes, 0, first.Concat(second), out List<T2IParamInput> applied);
        Assert.That(applied, Has.Count.EqualTo(16));
        HashSet<string> combinations = [];
        foreach (T2IParamInput cell in applied)
        {
            List<string> names = cell.Get(T2IParamTypes.Loras);
            List<string> weights = cell.Get(T2IParamTypes.LoraWeights);
            List<string> sections = cell.Get(T2IParamTypes.LoraSectionConfinement);
            int secondIndex = names.FindIndex(name => name.StartsWith("second/"));
            string weight = weights[secondIndex];
            string section = sections[secondIndex];
            Assert.That(weight, Is.AnyOf("0.25", "0.75"));
            Assert.That(section, Is.AnyOf("0", "7"));
            Assert.That(names[0], Is.EqualTo("session/lora"));
            Assert.That(weights[0], Is.EqualTo("0.8"));
            Assert.That(sections[0], Is.EqualTo("1"));
            Assert.That(weights, Has.Count.EqualTo(names.Count));
            Assert.That(sections, Has.Count.EqualTo(names.Count));
            Assert.That(cell.Get(T2IParamTypes.LoraTencWeights), Is.EqualTo(new[] { "0.7" }.Concat(weights.Skip(1))));
            for (int i = 1; i < names.Count; i++)
            {
                bool isFirst = names[i].StartsWith("first/");
                Assert.That(weights[i], Is.EqualTo(isFirst && sharedControl == "sections" ? "1" : weight));
                Assert.That(sections[i], Is.EqualTo(isFirst && sharedControl == "weights" ? "0" : section));
            }
            combinations.Add($"{string.Join(",", names)}:{weight}:{section}");
        }
        Assert.That(combinations, Has.Count.EqualTo(16));
    }

    /// <summary>A shared control cannot overlap another control of the same type or target a missing picker.</summary>
    [TestCase("loras", true)]
    [TestCase("loras2", true)]
    [TestCase("both", true)]
    [TestCase(null, false)]
    public static void TestSharedLoraGroupRejectsDuplicateOrOrphan(string extraGroup, bool hasSecond)
    {
        JArray axes = [
            GroupAxis("loras", "loras", "first/a"),
            GroupAxis("loraweights", "both", "0.25,0.75")
        ];
        if (hasSecond)
        {
            axes.Add(GroupAxis("loras", "loras2", "second/a"));
        }
        if (extraGroup is not null)
        {
            axes.Add(GroupAxis("loraweights", extraGroup, "0.5"));
        }
        Assert.Throws<SwarmReadableErrorException>(() => RunDryGrid(Base("session/lora"), axes, 0, ["first/a", "second/a"], out _));
    }

    /// <summary>Only the two-picker path interprets group tags and rejects an orphaned control.</summary>
    [Test]
    public static void TestLoraGroupRequiresTwoAxisFlag()
    {
        JArray axes = [
            GroupAxis("loras", "loras", "first/a"),
            GroupAxis("loraweights", "loras2", "0.4,0.7")
        ];
        RunDryGrid(Base("session/lora"), axes, null, ["first/a"], out List<T2IParamInput> ordinary);
        Assert.That(ordinary.Select(cell => Joined(cell, T2IParamTypes.LoraWeights)), Is.EquivalentTo(new[] { "1,0.4", "1,0.7" }));
        Assert.Throws<SwarmReadableErrorException>(() => RunDryGrid(Base("session/lora"), axes, 0, ["first/a"], out _));
    }

    /// <summary>Builds a LoRA axis or a control axis with an explicit LoRA group.</summary>
    static JObject GroupAxis(string mode, string group, string values)
    {
        return new() { ["mode"] = mode, ["vals"] = values, ["loraGroup"] = group };
    }

    /// <summary>Runs grid cells with synthetic LoRAs and captures the parameter inputs during dry run.</summary>
    static GridGenCore.Grid RunDryGrid(T2IParamInput input, JArray axes, int? pinnedCount, IEnumerable<string> loraCells, out List<T2IParamInput> applied, Action<T2IParamInput> applyPresets = null)
    {
        T2IModelHandler handler = new() { ModelType = "LoRA" };
        foreach (string name in loraCells.SelectMany(cell => cell.Split(',')))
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
        List<T2IParamInput> captured = [];
        applied = captured;
        GridGenCore.GridCallApplyHook = (cell, param, dry) =>
        {
            apply(cell, param, dry);
            applyPresets?.Invoke(param);
            captured.Add(param);
        };
        try
        {
            GridGeneratorExtension.SwarmUIGridData data = new() { PinnedGridLoras = pinnedCount, DryRun = true };
            return GridGenCore.Run(input, axes, data, null, "", "", "", true, false, false, false,
                true, true, "Just Images", "png", null);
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
