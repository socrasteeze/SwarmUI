using System;
using System.Linq;
using NUnit.Framework;
using SwarmUI.Text2Image;
using SwarmUI.Utils;

namespace SwarmUITests;

/// <summary>Exercises batch picks through the real prompt processors with in-memory wildcard options.</summary>
[TestFixture, NonParallelizable]
public class WildcardBatchTests : SwarmUITest
{
    /// <summary>Options shared by two files so their orders can be compared.</summary>
    private static readonly string[] Options = ["amber", "blue", "green", "red", "violet"];

    /// <summary>Registers parameters and supplies invented wildcard entries without loading files.</summary>
    [OneTimeSetUp]
    public static void SetUpWildcards()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("wildcardseed", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
        WildcardsHelper.WildcardFiles["cycle-test-a"] = new() { Name = "cycle-test-a", Options = Options };
        WildcardsHelper.WildcardFiles["cycle-test-b"] = new() { Name = "cycle-test-b", Options = Options };
        WildcardsHelper.WildcardFiles["cycle-test-nested"] = new()
        {
            Name = "cycle-test-nested",
            Options = Options.Select(color => color + " <random:up|left|right>").ToArray()
        };
    }

    /// <summary>Removes only the fixture's in-memory entries.</summary>
    [OneTimeTearDown]
    public static void RemoveWildcards()
    {
        WildcardsHelper.WildcardFiles.TryRemove("cycle-test-a", out _);
        WildcardsHelper.WildcardFiles.TryRemove("cycle-test-b", out _);
        WildcardsHelper.WildcardFiles.TryRemove("cycle-test-nested", out _);
    }

    /// <summary>Builds a stamped or unstamped input with a known image and batch seed.</summary>
    private static T2IParamInput Input(int position = -1, long seed = 42, string mode = "Random")
    {
        T2IParamInput input = new(null) { TagDexBatchIndex = position, TagDexBatchSeed = 42 };
        input.Set(T2IParamTypes.Seed, seed);
        input.Set(T2IParamTypes.WildcardSeedBehavior, mode);
        return input;
    }

    /// <summary>Parses one prompt with the supplied run's parameters.</summary>
    private static string Parse(T2IParamInput input, string prompt)
    {
        input.Set(T2IParamTypes.Prompt, prompt);
        return input.ProcessPromptLike(T2IParamTypes.Prompt);
    }

    /// <summary>Each cycle covers the pool. The next cycle changes order and avoids a repeat at the seam.</summary>
    [TestCase(true)]
    [TestCase(false)]
    public static void StampedRunsCycleIndependentlyPerFile(bool fixedSeed)
    {
        string[][] picks = Enumerable.Range(0, Options.Length * 3)
            .Select(i => Parse(Input(i, fixedSeed ? 42 : 42 + i), "<wildcard:cycle-test-a>|<wc:cycle-test-b>").Split('|'))
            .ToArray();
        for (int file = 0; file < 2; file++)
        {
            string[] sequence = picks.Select(pick => pick[file]).ToArray();
            Assert.That(sequence[..5], Is.EquivalentTo(Options));
            Assert.That(sequence[5..10], Is.EquivalentTo(Options).And.Not.EqualTo(sequence[..5]));
            Assert.That(sequence[10..], Is.EquivalentTo(Options));
            Assert.That(sequence[5], Is.Not.EqualTo(sequence[4]));
            Assert.That(sequence[10], Is.Not.EqualTo(sequence[9]));
        }
        Assert.That(picks.Any(pick => pick[0] != pick[1]), Is.True);
    }

    /// <summary>A nested random tag and the next random tag use the draws after the outer wildcard draw.</summary>
    [Test]
    public static void NestedRandomKeepsTheFixedSeedStream()
    {
        Random expected = new(42 + T2IParamInput.WCSeedOffset);
        expected.Next(Options.Length);
        string nested = new[] { "up", "left", "right" }[expected.Next(3)];
        string tail = new[] { "head", "tail" }[expected.Next(2)];
        string[] picks = new string[Options.Length];
        for (int i = 0; i < picks.Length; i++)
        {
            T2IParamInput input = Input(i);
            string[] result = Parse(input, "<wc:cycle-test-nested>|<random:head|tail>").Split('|');
            Assert.That(result[0], Does.EndWith(" " + nested));
            Assert.That(result[1], Is.EqualTo(tail));
            Assert.That(input.Get(T2IParamTypes.WildcardSeed), Is.EqualTo(42));
            picks[i] = result[0].Split(' ')[0];
        }
        Assert.That(picks, Is.EquivalentTo(Options));
    }

    /// <summary>Unstamped picks and Index mode use the original seed selection rules.</summary>
    [TestCase(-1, "Random")]
    [TestCase(-1, "Index")]
    [TestCase(3, "Index")]
    public static void LegacySelectionUsesTheSeed(int position, string mode)
    {
        T2IParamInput input = Input(position, mode: mode);
        Random expected = new(42 + T2IParamInput.WCSeedOffset);
        int first = mode == "Index" ? 42 % Options.Length : expected.Next(Options.Length);
        int second = mode == "Index" ? first : expected.Next(Options.Length);
        Assert.That(Parse(input, "<wildcard:cycle-test-a>|<wc:cycle-test-a>"), Is.EqualTo(Options[first] + "|" + Options[second]));
    }

    /// <summary>Count picks exhaust the filtered pool, and the next prompt can use its remaining entry.</summary>
    [Test]
    public static void CountAndExcludeShareTheCycleAcrossPrompts()
    {
        T2IParamInput input = Input(3);
        input.Set(T2IParamTypes.Prompt, "<wildcard[3]:cycle-test-a,not=red>");
        input.Set(T2IParamTypes.NegativePrompt, "<wc:cycle-test-a,not=red>");
        input.PreparsePromptLikes();
        string[] picks = (input.Get(T2IParamTypes.Prompt) + " " + input.Get(T2IParamTypes.NegativePrompt)).Split(' ');
        Assert.That(picks, Is.EquivalentTo(Options.Where(option => option != "red")));
        Random expected = new(42 + T2IParamInput.WCSeedOffset);
        expected.Next(4);
        expected.Next(3);
        expected.Next(2);
        expected.Next(4);
        Assert.That(input.GetWildcardRandom().Next(), Is.EqualTo(expected.Next()));
    }
}
