using System.Linq;
using NUnit.Framework;
using SwarmUI.Text2Image;
using SwarmUI.Utils;

namespace SwarmUITests;

/// <summary>LoRA Weights Clean accepts the upstream +/-10 range and still clamps and warns past it.</summary>
[TestFixture]
[NonParallelizable]
public class LoraWeightClampTests : SwarmUITest
{
    /// <summary>Prepares the basics and the default parameter table.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("loraweights", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
    }

    /// <summary>The registered range is +/-10. Text-encoder weights stay at +/-10 with no Clean.</summary>
    [Test]
    public static void TestRegisteredBounds()
    {
        Assert.That(T2IParamTypes.LoraWeights.Type.Min, Is.EqualTo(-10));
        Assert.That(T2IParamTypes.LoraWeights.Type.Max, Is.EqualTo(10));
        Assert.That(T2IParamTypes.LoraWeights.Type.Clean, Is.Not.Null);
        Assert.That(T2IParamTypes.LoraTencWeights.Type.Min, Is.EqualTo(-10));
        Assert.That(T2IParamTypes.LoraTencWeights.Type.Max, Is.EqualTo(10));
        Assert.That(T2IParamTypes.LoraTencWeights.Type.Clean, Is.Null);
    }

    /// <summary>Weights 3 and 10 pass through. Spacing on an in-range entry is kept. Nothing is logged.</summary>
    [Test]
    public static void TestAcceptsThreeAndTen()
    {
        long before = Logs.Trackers[(int)Logs.LogLevel.Warning].LastSeq;
        string cleaned = Clean("3,10,-10,0.05,note");
        Assert.That(cleaned, Is.EqualTo("3,10,-10,0.05,note"));
        Assert.That(Clean(" 3 "), Is.EqualTo(" 3 "));
        Assert.That(T2IParamTypes.ClampNumberList("3,10", -10, 10, "LoRA Weights"), Is.EqualTo("3,10"));
        Assert.That(NewWarnings(before), Is.Empty);
    }

    /// <summary>Values outside +/-10 clamp, and each one logs a warning. Non-numeric text is left alone.</summary>
    [Test]
    public static void TestClampsOutsideTenAndWarns()
    {
        long before = Logs.Trackers[(int)Logs.LogLevel.Warning].LastSeq;
        string cleaned = Clean("3,10,11,-10.5,note");
        Assert.That(cleaned, Is.EqualTo("3,10,10,-10,note"));
        Assert.That(Clean(" 11 "), Is.EqualTo("10"));
        string[] warnings = NewWarnings(before);
        Assert.That(warnings, Has.Length.EqualTo(3));
        Assert.That(warnings[0], Is.EqualTo("LoRA Weights value '11' is outside the allowed range -10 to 10, clamping to 10."));
        Assert.That(warnings[1], Is.EqualTo("LoRA Weights value '-10.5' is outside the allowed range -10 to 10, clamping to -10."));
        Assert.That(warnings[2], Is.EqualTo("LoRA Weights value '11' is outside the allowed range -10 to 10, clamping to 10."));
    }

    /// <summary>The section-list separator is preserved when one side is clamped.</summary>
    [Test]
    public static void TestSectionSeparator()
    {
        long before = Logs.Trackers[(int)Logs.LogLevel.Warning].LastSeq;
        Assert.That(Clean("3\n|||\n15"), Is.EqualTo("3\n|||\n10"));
        string[] warnings = NewWarnings(before);
        Assert.That(warnings, Has.Length.EqualTo(1));
        Assert.That(warnings[0], Does.Contain("clamping to 10"));
    }

    /// <summary>Runs the registered LoRA Weights cleaner.</summary>
    private static string Clean(string value)
    {
        return T2IParamTypes.LoraWeights.Type.Clean(null, value);
    }

    /// <summary>Reads warning lines tracked after the supplied sequence.</summary>
    private static string[] NewWarnings(long afterSequence)
    {
        Logs.LogTracker tracker = Logs.Trackers[(int)Logs.LogLevel.Warning];
        lock (tracker.Lock)
        {
            return [.. tracker.Messages.Where(message => message.Sequence > afterSequence && message.Message.Contains("LoRA Weights")).Select(message => message.Message)];
        }
    }
}
