using System.IO;
using System.Runtime.CompilerServices;
using LiteDB;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Text2Image;
using SwarmUI.Utils;

namespace SwarmUITests;

/// <summary>Verifies prompt deduplication before generation.</summary>
[TestFixture]
[NonParallelizable]
public class PromptDedupeTests : SwarmUITest
{
    /// <summary>Registers the generation parameters needed for prompt preprocessing.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
        if (!T2IParamTypes.TryGetType("prompt", out _, null))
        {
            T2IParamTypes.RegisterDefaults();
        }
    }

    /// <summary>Removes complete duplicate entries while preserving the order and spelling of the first occurrence.</summary>
    [TestCase("the blue curtain, the blue car, blue curtain", "the blue curtain, the blue car, blue curtain")]
    [TestCase("blue, blue car, blue ,", "blue, blue car")]
    [TestCase("blue car , blue car, blue, car", "blue car, blue, car")]
    [TestCase("1girl, solo, 1girl, solo", "1girl, solo")]
    [TestCase("Blue_Eyes, blue eyes, BLUE   EYES", "Blue_Eyes")]
    [TestCase("blue eyes, blue\teyes, blue_eyes", "blue eyes")]
    [TestCase("blue, (blue:1.2), blue, (blue:1.2), (blue:1.3)", "blue, (blue:1.2), (blue:1.3)")]
    [TestCase("blue, <lora:fixture:0.8//hook=1>, blue, <lora:fixture:0.8//hook=1>", "blue, <lora:fixture:0.8//hook=1>, <lora:fixture:0.8//hook=1>")]
    [TestCase("blue, BREAK, BREAK, blue", "blue, BREAK, BREAK")]
    [TestCase("blue, , , red,,", "blue, red")]
    [TestCase(", , ,", "")]
    [TestCase("  ,  ,  ", "")]
    [TestCase("blue, blue,  ", "blue")]
    [TestCase("Blue  Eyes, blue_eyes, red, RED, green, green", "Blue  Eyes, red, green")]
    [TestCase("1girl, solo, 1girl <segment:yolo-face//cid=10> solo, face, solo", "1girl, solo <segment:yolo-face//cid=10> solo, face")]
    public static void DedupePromptKeepsFirstOccurrence(string prompt, string expected)
    {
        Assert.That(T2IParamInput.DedupePrompt(prompt), Is.EqualTo(expected));
    }

    /// <summary>Each marker starts a new comparison even without an intervening comma.</summary>
    [TestCase("<base//cid=5>")]
    [TestCase("<refiner>")]
    [TestCase("<pixeldecoder>")]
    [TestCase("<video>")]
    [TestCase("<videoswap//cid=3>")]
    [TestCase("<region:0,0,1,1//cid=11>")]
    [TestCase("<object:0,0,1,1>")]
    [TestCase("<clear:fixture>")]
    [TestCase("<extend:right,128>")]
    public static void EachSectionKeepsItsOwnEntries(string marker)
    {
        string prompt = $"blue, blue {marker} blue, blue <segment:fixture//cid=12> blue, blue";
        Assert.That(T2IParamInput.DedupePrompt(prompt), Is.EqualTo($"blue {marker} blue <segment:fixture//cid=12> blue"));
    }

    /// <summary>Custom sections use the registered name, including when the marker carries a context ID.</summary>
    [Test]
    public static void CustomSectionUsesRegisteredName()
    {
        PromptRegion.RegisterCustomPrefix("fixturepart");
        try
        {
            string prompt = "red, red <fixturepart//cid=15> red, red, <fixturepartother>, red";
            Assert.That(T2IParamInput.DedupePrompt(prompt), Is.EqualTo("red <fixturepart//cid=15> red, <fixturepartother>"));
        }
        finally
        {
            PromptRegion.CustomPartPrefixes.Remove("fixturepart");
            PromptRegion.PartPrefixes.Remove("<fixturepart");
        }
    }

    /// <summary>Commas inside structured syntax must not split an entry.</summary>
    [TestCase("blue, <alternate:blue, red>, blue", "blue, <alternate:blue, red>")]
    [TestCase("blue, (blue, red:1.2), blue", "blue, (blue, red:1.2)")]
    [TestCase("blue, <alternate:<weight[1.2]:blue>, red>, blue", "blue, <alternate:<weight[1.2]:blue>, red>")]
    [TestCase("blue, {blue, red}, blue", "blue, {blue, red}")]
    [TestCase("blue, [blue, red], blue", "blue, [blue, red]")]
    [TestCase("red, <fromto[0.5]:x, red, y>, red", "red, <fromto[0.5]:x, red, y>")]
    [TestCase("blue, (red, blue, green:1.2), blue", "blue, (red, blue, green:1.2)")]
    [TestCase(@"blue, \(red, blue, green\)", @"blue, \(red, green\)")]
    [TestCase("blue, <break>, <break>, [a|b] AND c, blue", "blue, <break>, <break>, [a|b] AND c")]
    [TestCase("x, <embed:a>, <embed:a>, <bbox[0,0,1,1]:x>, x", "x, <embed:a>, <embed:a>, <bbox[0,0,1,1]:x>")]
    [TestCase("x, [a|b], [a|b], [a:b:0.5], [a:b:0.5], x", "x, [a|b], [a|b], [a:b:0.5], [a:b:0.5]")]
    [TestCase("blue, \0swarmembed:fixture,option\0end, blue, \0swarmembed:fixture,option\0end", "blue, \0swarmembed:fixture,option\0end, \0swarmembed:fixture,option\0end", TestName = "DedupePromptPreservesEmbedPlaceholders")]
    public static void DedupePromptPreservesStructuredEntries(string prompt, string expected)
    {
        Assert.That(T2IParamInput.DedupePrompt(prompt), Is.EqualTo(expected));
    }

    /// <summary>Preserves line breaks and unchanged formatting.</summary>
    [TestCase("", "")]
    [TestCase("  blue , red  ", "  blue , red  ")]
    [TestCase("blue, red <base>  ", "blue, red <base>  ")]
    [TestCase("blue, blue\r\n<base> red, red\r\n<video> x, x", "blue\r\n<base> red\r\n<video> x")]
    [TestCase("blue,\n red", "blue,\n red")]
    [TestCase("blue,\n red, blue", "blue,\n red")]
    public static void DedupePromptPreservesFormatting(string prompt, string expected)
    {
        Assert.That(T2IParamInput.DedupePrompt(prompt), Is.EqualTo(expected));
    }

    /// <summary>Deduplicates expanded positive and negative prompts independently and retains the original input as metadata.</summary>
    [Test]
    public static void PreparsePromptLikesDedupesExpandedPrompts()
    {
        string positive = "blue, <repeat[1]:blue>, red";
        string negative = "red, noisy, noisy";
        T2IParamInput input = new(null);
        input.Set(T2IParamTypes.Prompt, positive);
        input.Set(T2IParamTypes.NegativePrompt, negative);

        input.PreparsePromptLikes();

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("blue, red"));
        Assert.That(input.Get(T2IParamTypes.NegativePrompt), Is.EqualTo("red, noisy"));
        Assert.That(input.ExtraMeta["original_prompt"], Is.EqualTo(positive));
        Assert.That(input.ExtraMeta["original_negativeprompt"], Is.EqualTo(negative));
        JObject metadata = input.GenFullMetadataObject();
        Assert.That((string)metadata["sui_image_params"]["prompt"], Is.EqualTo("blue, red"));
        Assert.That((string)metadata["sui_image_params"]["negativeprompt"], Is.EqualTo("red, noisy"));
        Assert.That((string)metadata["sui_extra_data"]["original_prompt"], Is.EqualTo(positive));
        Assert.That((string)metadata["sui_extra_data"]["original_negativeprompt"], Is.EqualTo(negative));
    }

    /// <summary>An inline preset edits both sides before the negative prompt is parsed.</summary>
    [Test]
    public static void InlinePresetKeepsBothOriginals()
    {
        using MemoryStream storage = new();
        using LiteDatabase database = new(storage);
        SessionHandler handler = (SessionHandler)RuntimeHelpers.GetUninitializedObject(typeof(SessionHandler));
        handler.DBLock = new();
        handler.T2IPresets = database.GetCollection<T2IPreset>("presets");
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        user.Data = new() { ID = "dedupe-test" };
        user.SessionHandlerSource = handler;
        user.CalculatedRole = new("dedupe-test");
        user.CalculatedRole.Data.PermissionFlags.Add("*");
        handler.T2IPresets.Insert(new T2IPreset
        {
            ID = $"{user.UserID}///fixture",
            Title = "fixture",
            ParamMap = new() { ["prompt"] = "Blue, {value}", ["negativeprompt"] = "{value}, <repeat[1]:noisy>" }
        });
        T2IParamInput input = new(new Session { User = user, Persist = false });
        input.Set(T2IParamTypes.Prompt, "<preset:fixture>blue, red");
        input.Set(T2IParamTypes.NegativePrompt, "noisy");

        input.ApplySpecialLogic();
        input.ApplyLateSpecialLogic();

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo("Blue, red"));
        Assert.That(input.Get(T2IParamTypes.NegativePrompt), Is.EqualTo("noisy"));
        Assert.That(input.ExtraMeta["original_prompt"], Is.EqualTo("<preset:fixture>blue, red"));
        Assert.That(input.ExtraMeta["original_negativeprompt"], Is.EqualTo("noisy"));
    }

    /// <summary>Does not add original prompt metadata when prompt text stays unchanged.</summary>
    [Test]
    public static void PreparsePromptLikesPreservesUnchangedPrompts()
    {
        string positive = "blue,\n red";
        string negative = "noisy,  blurry";
        T2IParamInput input = new(null);
        input.Set(T2IParamTypes.Prompt, positive);
        input.Set(T2IParamTypes.NegativePrompt, negative);

        input.PreparsePromptLikes();

        Assert.That(input.Get(T2IParamTypes.Prompt), Is.EqualTo(positive));
        Assert.That(input.Get(T2IParamTypes.NegativePrompt), Is.EqualTo(negative));
        Assert.That(input.ExtraMeta.ContainsKey("original_prompt"), Is.False);
        Assert.That(input.ExtraMeta.ContainsKey("original_negativeprompt"), Is.False);
    }
}
