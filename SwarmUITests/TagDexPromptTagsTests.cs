using System;
using System.Collections.Generic;
using NUnit.Framework;
using SwarmUI.Builtin_TagDexExtension;
using SwarmUI.Text2Image;

namespace SwarmUITests;

/// <summary>Tests the pure helpers behind <c>&lt;characters:...&gt;</c> and <c>&lt;artists:...&gt;</c>.</summary>
[TestFixture]
public class TagDexPromptTagsTests
{
    /// <summary>Builds an entry with gender bits parsed the same way the dataset loader sets them.</summary>
    public static TagDexEntry Entry(string name, string coreTags)
    {
        TagDexEntry entry = new() { Name = name, Trigger = TagDexNames.Humanize(name), CoreTags = coreTags };
        foreach (string tag in (coreTags ?? "").Split(','))
        {
            int bit = TagDexVocab.BitFor(TagDexVocab.Genders, tag.Trim());
            if (bit >= 0)
            {
                entry.Genders |= (byte)(1 << bit);
            }
        }
        return entry;
    }

    /// <summary>Only 1girl-without-1boy entries are eligible characters; untagged entries never are.</summary>
    [Test]
    public void CharacterPoolIsFemaleOnly()
    {
        Assert.That(TagDexPromptTags.IsEligible(Entry("a", "1girl, blue eyes"), TagDexKind.Character), Is.True);
        Assert.That(TagDexPromptTags.IsEligible(Entry("b", "1boy, black hair"), TagDexKind.Character), Is.False);
        Assert.That(TagDexPromptTags.IsEligible(Entry("c", "1girl, 1boy"), TagDexKind.Character), Is.False);
        Assert.That(TagDexPromptTags.IsEligible(Entry("d", "1other"), TagDexKind.Character), Is.False);
        Assert.That(TagDexPromptTags.IsEligible(Entry("e", null), TagDexKind.Character), Is.False);
    }

    /// <summary>Characters render as escaped name plus every core tag, without the series.</summary>
    [Test]
    public void CharacterFormatHasNameAndAllTags()
    {
        TagDexEntry saber = Entry("saber_(fate)", "1girl, green eyes, blonde hair, ahoge");
        saber.Copyright = "fate_(series)";
        Assert.That(TagDexPromptTags.Format(saber, TagDexKind.Character), Is.EqualTo(@"saber \(fate\), 1girl, green eyes, blonde hair, ahoge"));
    }

    /// <summary>Core tags escape bare parentheses and preserve existing escapes.</summary>
    [TestCase("x (league of legends)")]
    [TestCase(@"x \(league of legends\)")]
    public void CharacterFormatEscapesCoreTagParens(string coreTag)
    {
        TagDexEntry entry = Entry("sample_character", $"1girl, {coreTag}");
        Assert.That(TagDexPromptTags.Format(entry, TagDexKind.Character), Is.EqualTo(@"sample character, 1girl, x \(league of legends\)"));
    }

    /// <summary>Thumbnail text escapes bare parentheses and preserves escapes and embedded prompt tags.</summary>
    [Test]
    public void ThumbnailPromptEscapingPreservesLoRAReferences()
    {
        string text = @"<lora:folder/sample (v2):0.8>, x (league of legends), star \(symbol\)";
        Assert.That(TagDexPromptTags.EscapeParens(text), Is.EqualTo(@"<lora:folder/sample (v2):0.8>, x \(league of legends\), star \(symbol\)"));
    }

    /// <summary>Artist names and aliases are literal even inside explicit weights. Embedded tags stay intact.</summary>
    [Test]
    public void ArtistFormatPreservesWeightsAndTags()
    {
        TagDexEntry pick = new() { Trigger = @"by sample (studio), (name (series):1.2), (blue:.8), <lora:folder/example (v2):0.8>, <outer:<inner:(data)>>" };
        string escaped = TagDexPromptTags.Format(pick, TagDexKind.Artist);
        Assert.That(escaped, Is.EqualTo(@"by sample \(studio\), (name \(series\):1.2), (blue:.8), <lora:folder/example (v2):0.8>, <outer:<inner:(data)>>"));
        Assert.That(TagDexPromptTags.EscapeParens(escaped), Is.EqualTo(escaped));
    }

    /// <summary>Already-escaped triggers (anima_styles) are not double-escaped; meta artists are excluded.</summary>
    [Test]
    public void ArtistFormatAndExclusions()
    {
        TagDexEntry styled = new() { Name = "hammer_(sunset_beach)", Trigger = @"hammer \(sunset beach\)" };
        Assert.That(TagDexPromptTags.Format(styled, TagDexKind.Artist), Is.EqualTo(@"hammer \(sunset beach\)"));
        Assert.That(TagDexPromptTags.IsEligible(new TagDexEntry() { Name = "banned_artist" }, TagDexKind.Artist), Is.False);
        Assert.That(TagDexPromptTags.IsEligible(new TagDexEntry() { Name = "ebifurya" }, TagDexKind.Artist), Is.True);
    }

    /// <summary>Creates a prompt context without registering processors or loading datasets.</summary>
    private static T2IPromptHandling.PromptTagContext PickContext(string prompt, string negative = "", string tag = "characters:favorite")
    {
        T2IParamInput input = new(null);
        input.InternalSet.ValuesInput["prompt"] = prompt;
        input.InternalSet.ValuesInput["negativeprompt"] = negative;
        return new() { Input = input, Param = "prompt", RawCurrentTag = tag };
    }

    /// <summary>Only repeated subject-count tags are removed from the pick.</summary>
    [Test]
    public void FilterPickPreservesIdentityAppearanceAndLora()
    {
        T2IPromptHandling.PromptTagContext context = PickContext("1girl, solo, Blue_Eyes, <characters:favorite>");
        TagDexEntry pick = Entry("sample_figure_(example)", "1girl, Blue_Eyes, solo, <lora:sample:0.8>, GREEN hair, Blue_Eyes");
        Assert.That(TagDexPromptTags.Format(pick, TagDexKind.Character, context),
            Is.EqualTo(@"sample figure \(example\), Blue_Eyes, <lora:sample:0.8>, GREEN hair, Blue_Eyes"));
    }

    /// <summary>Without a duplicate count tag, the original pick text is returned verbatim.</summary>
    [TestCase("landscape, <characters:favorite>", "sample, 1girl,   solo, blue eyes")]
    [TestCase("1girl, solo, <characters:favorite>", "sample, 2girls,   red_hair")]
    [TestCase("1girl, solo, <characters:favorite>", "sample,  blue eyes, ")]
    public void FilterPickReturnsUnchangedText(string prompt, string pick)
    {
        Assert.That(TagDexPromptTags.FilterPick(pick, PickContext(prompt)), Is.EqualTo(pick));
    }

    /// <summary>The same count tag is recognized across supported spelling and weighting variants.</summary>
    [TestCase("1GIRL", "(1girl:1.2)")]
    [TestCase("((1girl))", "1girl")]
    [TestCase("(1girl:1.1)", "1girl")]
    [TestCase("((solo))", "solo")]
    [TestCase("[1girl]", "(1GIRL)")]
    [TestCase("( 1girl : 1.3 )", "[1girl]")]
    [TestCase("SOLO_FOCUS", "(solo   focus:1.2)")]
    [TestCase("[ multiple   girls ]", "MULTIPLE_GIRLS")]
    [TestCase("no_humans", "No Humans")]
    public void FilterPickNormalizesCountTags(string existing, string candidate)
    {
        T2IPromptHandling.PromptTagContext context = PickContext($"{existing}, <characters:favorite>");
        Assert.That(TagDexPromptTags.FilterPick($"sample, {candidate}, red hair", context), Is.EqualTo("sample, red hair"));
    }

    /// <summary>Escaped literal parentheses do not turn a name into a count tag.</summary>
    [TestCase(@"\(1girl\)", "1girl")]
    [TestCase("1girl", @"\(1girl\)")]
    public void FilterPickPreservesLiteralParentheses(string existing, string candidate)
    {
        T2IPromptHandling.PromptTagContext context = PickContext($"{existing}, <characters:favorite>");
        string pick = $"sample, {candidate}";
        Assert.That(TagDexPromptTags.FilterPick(pick, context), Is.EqualTo(pick));
    }

    /// <summary>All supported count forms are removed, including numeric forms with multiple digits.</summary>
    [TestCase("1girl")]
    [TestCase("2girls")]
    [TestCase("12+girls")]
    [TestCase("1boy")]
    [TestCase("20boys")]
    [TestCase("3+boys")]
    [TestCase("1other")]
    [TestCase("11others")]
    [TestCase("4+others")]
    [TestCase("multiple girls")]
    [TestCase("multiple boys")]
    [TestCase("multiple others")]
    [TestCase("solo")]
    [TestCase("solo focus")]
    [TestCase("no humans")]
    public void FilterPickRecognizesCountVocabulary(string count)
    {
        Assert.That(TagDexPromptTags.FilterPick($"sample, {count}", PickContext($"{count}, <characters:favorite>")), Is.EqualTo("sample"));
    }

    /// <summary>Count-like appearance tags and distinct numeric counts survive filtering.</summary>
    [Test]
    public void FilterPickPreservesCountLikeTags()
    {
        string tags = "multiple tails, multiple views, eye focus, male focus, 0girls";
        Assert.That(TagDexPromptTags.FilterPick($"1girl, {tags}, 2girls, 3+boys",
            PickContext($"1girl, {tags}, 2boys, <characters:favorite>")), Is.EqualTo($"{tags}, 2girls, 3+boys"));
    }

    /// <summary>Removing counts does not leave dangling commas or an empty tag.</summary>
    [TestCase("1girl, sample, solo, ", "sample")]
    [TestCase("1girl, solo", "")]
    [TestCase("1girl, sample, 1girl, solo, red hair, 1girl", "sample, red hair")]
    public void FilterPickCleansCommas(string pick, string expected)
    {
        Assert.That(TagDexPromptTags.FilterPick(pick, PickContext("1girl, solo, <characters:favorite>")), Is.EqualTo(expected));
    }

    /// <summary>Count tags emitted by an earlier pick are tracked in that prompt context only.</summary>
    [Test]
    public void FilterPickTracksRepeatedPicksPerContext()
    {
        T2IPromptHandling.PromptTagContext context = PickContext("<characters:favorite>, <characters:favorite>");
        Assert.That(TagDexPromptTags.FilterPick("sample one, 1girl, solo", context), Is.EqualTo("sample one, 1girl, solo"));
        Assert.That(TagDexPromptTags.FilterPick("sample two, 1girl, solo, 2girls", context), Is.EqualTo("sample two, 2girls"));
        Assert.That(TagDexPromptTags.FilterPick("sample three, 2girls", context), Is.EqualTo("sample three"));
        T2IPromptHandling.PromptTagContext cloneContext = new() { Input = context.Input.Clone(), Param = "prompt", RawCurrentTag = "characters:favorite" };
        Assert.That(TagDexPromptTags.FilterPick("sample one, 1girl, solo", cloneContext), Is.EqualTo("sample one, 1girl, solo"));
    }

    /// <summary>Positive and negative parses have independent counts even though both contexts use the prompt parameter ID.</summary>
    [Test]
    public void FilterPickSeparatesPositiveAndNegative()
    {
        T2IPromptHandling.PromptTagContext positive = PickContext("1girl, <characters:favorite>", "1boy, <characters:favorite>");
        string expanded = TagDexPromptTags.FilterPick("sample one, 1girl, 1boy, solo", positive);
        Assert.That(expanded, Is.EqualTo("sample one, 1boy, solo"));
        positive.Input.InternalSet.ValuesInput["prompt"] = $"1girl, {expanded}";
        T2IPromptHandling.PromptTagContext negative = new() { Input = positive.Input, Param = "prompt", RawCurrentTag = "characters:favorite" };
        Assert.That(TagDexPromptTags.FilterPick("sample two, 1girl, 1boy, solo", negative), Is.EqualTo("sample two, 1girl, solo"));
        Assert.That(TagDexPromptTags.FilterPick("sample three, 1girl, solo", negative), Is.EqualTo("sample three"));
    }

    /// <summary>Changes to the stored prompt during an inline preset must not switch the current context to the other side.</summary>
    [Test]
    public void FilterPickKeepsSideAfterPresetMutation()
    {
        T2IPromptHandling.PromptTagContext context = PickContext("1girl, <characters:favorite>, <preset:sample>, <characters:favorite>",
            "1boy, <characters:favorite>");
        Assert.That(TagDexPromptTags.FilterPick("sample one, 1girl, solo", context), Is.EqualTo("sample one, solo"));
        context.Input.InternalSet.ValuesInput["prompt"] = "1girl, 2girls";
        Assert.That(TagDexPromptTags.FilterPick("sample two, 1girl, 1boy, solo, 2girls", context), Is.EqualTo("sample two, 1boy"));
    }

    /// <summary>Artist picks use the same count rule and preserve the artist trigger.</summary>
    [Test]
    public void FilterPickSupportsArtistTrigger()
    {
        T2IPromptHandling.PromptTagContext context = PickContext("solo, <artists:random>", tag: "artists:random");
        TagDexEntry pick = new() { Trigger = @"sample artist \(example\), (solo:1.2), blue eyes" };
        Assert.That(TagDexPromptTags.Format(pick, TagDexKind.Artist, context),
            Is.EqualTo(@"sample artist \(example\), blue eyes"));
    }

    /// <summary>A partial batch cannot pick the same member twice.</summary>
    [TestCase(TagDexKind.Character, true)]
    [TestCase(TagDexKind.Artist, false)]
    public void PartialBatchHasUniquePicks(TagDexKind kind, bool favorites)
    {
        HashSet<int> picks = [];
        for (int index = 0; index < 25; index++)
        {
            int pick = TagDexPromptTags.BatchPickIndex(100, index, 42, kind, favorites, 0);
            Assert.That(pick, Is.InRange(0, 99));
            Assert.That(picks.Add(pick), Is.True);
        }
    }

    /// <summary>Each cycle exhausts the pool and adjacent cycles avoid repeating a pick when possible.</summary>
    [TestCase(1)]
    [TestCase(2)]
    [TestCase(3)]
    [TestCase(100)]
    public void ExhaustedPoolStartsAnotherUniqueCycle(int count)
    {
        for (int occurrence = 0; occurrence < count && occurrence < 3; occurrence++)
        {
            HashSet<int> picks = [];
            int previous = -1;
            for (int cycle = 0; cycle < 5; cycle++)
            {
                picks.Clear();
                for (int offset = 0; offset < count; offset++)
                {
                    int pick = TagDexPromptTags.BatchPickIndex(count, cycle * count + offset, 42, TagDexKind.Character, true, occurrence);
                    Assert.That(pick, Is.InRange(0, count - 1));
                    Assert.That(picks.Add(pick), Is.True);
                    if (count > 1 && cycle > 0 && offset == 0)
                    {
                        Assert.That(pick, Is.Not.EqualTo(previous));
                    }
                    previous = pick;
                }
            }
        }
    }

    /// <summary>Revisiting each batch index in a different order produces the same deterministic sequence.</summary>
    [Test]
    public void BatchSequenceIsDeterministic()
    {
        // Pin the sequence across runtimes. The raw third cycle would repeat entry zero at the seam.
        int[] picks = [3, 1, 2, 0, 4, 3, 1, 4, 2, 0, 3, 0, 1, 4, 2];
        for (int index = picks.Length - 1; index >= 0; index--)
        {
            Assert.That(TagDexPromptTags.BatchPickIndex(5, index, 42, TagDexKind.Character, true, 0), Is.EqualTo(picks[index]));
        }
    }

    /// <summary>Every tag consumes one wildcard draw. Unstamped inputs use that draw directly.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public void WildcardRandomStaysInSequence(bool stamped)
    {
        T2IParamInput input = new(null) { WildcardRandom = new Random(42) };
        if (stamped)
        {
            input.TagDexBatchIndex = 0;
        }
        Random expected = new(42);
        for (int index = 0; index < 25; index++)
        {
            int draw = expected.Next(100);
            int pick = TagDexPromptTags.PickIndex(input, 100, TagDexKind.Character, true);
            if (!stamped)
            {
                Assert.That(pick, Is.EqualTo(draw));
            }
        }
        Assert.That(input.WildcardRandom.Next(), Is.EqualTo(expected.Next()));
    }

    /// <summary>Occurrences are distinct within an image and each occurrence has unique picks across a cycle.</summary>
    [TestCase(2)]
    [TestCase(10)]
    public void MultipleOccurrencesAreDistinct(int count)
    {
        HashSet<int>[] sequences = new HashSet<int>[count];
        for (int occurrence = 0; occurrence < count; occurrence++)
        {
            sequences[occurrence] = [];
        }
        for (int index = 0; index < count; index++)
        {
            T2IParamInput input = new(null) { TagDexBatchIndex = index, TagDexBatchSeed = 42, WildcardRandom = new(7) };
            HashSet<int> picks = [];
            for (int occurrence = 0; occurrence < count; occurrence++)
            {
                int pick = TagDexPromptTags.PickIndex(input, count, TagDexKind.Character, true);
                Assert.That(pick, Is.EqualTo(TagDexPromptTags.BatchPickIndex(count, index, 42, TagDexKind.Character, true, occurrence)));
                Assert.That(picks.Add(pick), Is.True);
                Assert.That(sequences[occurrence].Add(pick), Is.True);
            }
        }
    }

    /// <summary>Prompt contexts on one input share their count, while clones and other pools have independent counts.</summary>
    [Test]
    public void OccurrencesAreIndependentAcrossClonesAndPools()
    {
        const int count = 10;
        T2IParamInput first = new(null) { TagDexBatchIndex = 3, TagDexBatchSeed = 42, WildcardRandom = new(7) };
        int firstPick = TagDexPromptTags.BatchPickIndex(count, 3, 42, TagDexKind.Character, true, 0);
        int nextPick = TagDexPromptTags.BatchPickIndex(count, 3, 42, TagDexKind.Character, true, 1);
        Assert.That(TagDexPromptTags.PickIndex(first, count, TagDexKind.Character, true), Is.EqualTo(firstPick));
        T2IParamInput second = first.Clone();
        Assert.That(TagDexPromptTags.PickIndex(second, count, TagDexKind.Character, true), Is.EqualTo(nextPick));
        Assert.That(TagDexPromptTags.PickIndex(first, count, TagDexKind.Artist, true),
            Is.EqualTo(TagDexPromptTags.BatchPickIndex(count, 3, 42, TagDexKind.Artist, true, 0)));
        Assert.That(TagDexPromptTags.PickIndex(first, count, TagDexKind.Character, false),
            Is.EqualTo(TagDexPromptTags.BatchPickIndex(count, 3, 42, TagDexKind.Character, false, 0)));
        Assert.That(TagDexPromptTags.PickIndex(first, count, TagDexKind.Character, true), Is.EqualTo(nextPick));
    }
}
