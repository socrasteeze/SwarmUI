using System.Collections.Generic;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_GridGeneratorExtension;
using SwarmUI.Text2Image;
using SwarmUI.WebAPI;

namespace SwarmUITests;

/// <summary>Exercises the request and grid parameter paths that determine Comfy's image dimensions.</summary>
[TestFixture]
[NonParallelizable]
public class PromptAspectTests : SwarmUITest
{
    /// <summary>The prompt used in both Simple request forms.</summary>
    private const string RandomAspect = "<param[aspectratio]:<random:3:4,2:3,5:8>>";

    /// <summary>Registers the parameters and grid hooks without starting a server.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("aspectratio", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
        if (GridGeneratorExtension.PresetsParameter is null)
        {
            GridGeneratorExtension extension = new() { FilePath = "src/BuiltinExtensions/GridGenerator/" };
            extension.OnPreInit();
        }
    }

    /// <summary>Simple sends a named ratio with a side length. Each image uses the ratio from its own prompt.</summary>
    [TestCase(1)]
    [TestCase(4)]
    public static void SimpleRequestUsesPerImageDimensions(int batchSize)
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = RandomAspect,
            ["aspectratio"] = "1:1",
            ["sidelength"] = 1024,
            ["seed"] = 42,
            ["batchsize"] = batchSize
        });
        input.ApplySpecialLogic();
        (int runs, int effectiveBatchSize) = T2IAPI.PlanAspectBatch(input, 4);
        Assert.That(runs, Is.EqualTo(4 * batchSize));
        Assert.That(effectiveBatchSize, Is.EqualTo(1));
        HashSet<(int, int)> dimensions = [];
        for (int i = 0; i < runs; i++)
        {
            T2IParamInput image = input.Clone();
            image.TagDexBatchIndex = i;
            image.TagDexBatchSeed = input.GetTagDexBatchSeed();
            image.IncrementBatchSeed(i);
            image.ApplyLateSpecialLogic();
            dimensions.Add(AssertSelectedSize(image, 1024));
        }
        Assert.That(dimensions.Count, Is.GreaterThan(1));
    }

    /// <summary>The real grid axis hook supplies dimensions, then fixed-seed cells choose their aspects independently.</summary>
    [TestCase(false, 1024)]
    [TestCase(true, 1280)]
    public static void GridUsesPromptAspectAfterItsAxisAndPreset(bool withPreset, int side)
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = RandomAspect,
            ["aspectratio"] = "Custom",
            ["width"] = 1024,
            ["height"] = 1024,
            ["seed"] = 42
        });
        GridGenCore.Grid grid = new() { InitialParams = input };
        GridGenCore.Axis aspect = new();
        aspect.BuildFromListStr("aspectratio", grid, "16:9");
        GridGenCore.Axis steps = new();
        steps.BuildFromListStr("steps", grid, "1,2,3,4,5,6,7,8,9,10,11,12");
        HashSet<(int, int)> dimensions = [];
        for (int i = 0; i < steps.Values.Count; i++)
        {
            GridGenCore.SingleGridCall call = new(grid, [aspect.Values[0], steps.Values[i]]);
            call.FlattenParams(grid);
            T2IParamInput cell = input.Clone();
            call.ApplyTo(cell, false);
            Assert.That((cell.GetImageWidth(), cell.GetImageHeight()), Is.EqualTo((1344, 768)));
            if (withPreset)
            {
                new T2IPreset { ParamMap = new() { ["sidelength"] = "1280" } }.ApplyTo(cell);
            }
            cell.TagDexBatchIndex = i;
            cell.TagDexBatchSeed = input.GetTagDexBatchSeed();
            cell.ApplySpecialLogic();
            cell.ApplyLateSpecialLogic();
            dimensions.Add(AssertSelectedSize(cell, side));
            Assert.That(cell.Get(T2IParamTypes.Seed), Is.EqualTo(42));
        }
        Assert.That(dimensions.Count, Is.GreaterThan(1));
    }

    /// <summary>Index mode advances once per image even when the generation seed also increments.</summary>
    [Test]
    public static void IndexModeAlternatesBetweenTwoAspects()
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = "<param[aspectratio]:<random:3:4,2:3>>",
            ["aspectratio"] = "1:1",
            ["sidelength"] = 1024,
            ["seed"] = 42,
            ["wildcardseedbehavior"] = "Index"
        });
        for (int i = 0; i < 4; i++)
        {
            T2IParamInput image = input.Clone();
            image.TagDexBatchIndex = i;
            image.TagDexBatchSeed = input.GetTagDexBatchSeed();
            image.IncrementBatchSeed(i);
            image.ApplyLateSpecialLogic();
            Assert.That(image.Get(T2IParamTypes.AspectRatio), Is.EqualTo(i % 2 == 0 ? "3:4" : "2:3"));
        }
    }

    /// <summary>A fixed aspect keeps its regular backend batch, including on a grid.</summary>
    [Test]
    public static void FixedAspectKeepsOrdinaryBatch()
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = "<param[aspectratio]:3:4>",
            ["aspectratio"] = "1:1",
            ["sidelength"] = 1024,
            ["batchsize"] = 4
        });
        Assert.That(T2IAPI.PlanAspectBatch(input, 3), Is.EqualTo((3, 4)));
        Assert.That(GridGeneratorExtension.PlanPerImageSeeds(4, false, false, false, false).Separate, Is.False);
        Assert.That(GridGeneratorExtension.PlanPerImageSeeds(4, false, false, false, false, true).Separate, Is.True);
        input.ApplyLateSpecialLogic();
        Assert.That((input.GetImageWidth(), input.GetImageHeight()), Is.EqualTo((896, 1152)));
    }

    /// <summary>Explicit dimensions retain precedence over a prompt ratio when there is no usable aspect scale.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public static void ManualDimensionsRemainExplicit(bool rawResolution)
    {
        T2IParamInput input = T2IAPI.RequestToParams(null, new JObject
        {
            ["prompt"] = RandomAspect,
            ["aspectratio"] = "Custom",
            ["width"] = 960,
            ["height"] = 640,
            ["seed"] = 42,
            ["batchsize"] = 4
        });
        if (rawResolution)
        {
            input.Set(T2IParamTypes.RawResolution, "960x640");
            input.Set(T2IParamTypes.SideLength, 1024);
        }
        Assert.That(T2IAPI.PlanAspectBatch(input, 3), Is.EqualTo((3, 4)));
        input.ApplyLateSpecialLogic();
        Assert.That((input.GetImageWidth(), input.GetImageHeight()), Is.EqualTo((960, 640)));
    }

    /// <summary>Checks the exact dimensions for the selected ratio using the same size getters as the Comfy graph.</summary>
    private static (int, int) AssertSelectedSize(T2IParamInput input, int side)
    {
        string chosen = input.Get(T2IParamTypes.AspectRatio);
        Assert.That(chosen, Is.AnyOf("3:4", "2:3", "5:8"));
        (int width, int height) = (chosen, side) switch
        {
            ("3:4", 1024) => (896, 1152),
            ("2:3", 1024) => (832, 1216),
            ("5:8", 1024) => (768, 1216),
            ("3:4", 1280) => (1120, 1440),
            ("2:3", 1280) => (1040, 1520),
            _ => (960, 1520)
        };
        Assert.That((input.GetImageWidth(), input.GetImageHeight()), Is.EqualTo((width, height)));
        return (width, height);
    }
}
