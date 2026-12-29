using ImageMagick;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Builtin_PromptEnhanceExtension;
using SwarmUI.Core;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace SwarmUITests;

/// <summary>Tests the pure/testable surface of the Prompt Enhance extension: profile resolution order,
/// cache-key stability, writer-stream parsing, hard-stop detection, and Swarm-syntax shield/unshield
/// round trips. No network access anywhere in this file - <see cref="PromptEnhanceClient.ChatStream"/> and the
/// live health probes in <see cref="PromptEnhanceEndpoints"/> are deliberately not exercised here.</summary>
[TestFixture]
public class PromptEnhanceTests : SwarmUITest
{
    /// <summary>Prepares the basics.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
    }

    /// <summary>Drops a test writer-parent override so later tests stay on the live backend list.</summary>
    [TearDown]
    public void ResetWriterParentLookup()
    {
        PromptEnhanceEndpoints.ResetParentBackendId();
    }

    /// <summary>Builds a minimal <see cref="T2IModel"/> for resolution tests, with an optional class/compat
    /// class ID pair. The handler is deliberately null: <see cref="T2IModel"/> only stores it, never reads it.</summary>
    private static T2IModel MakeModel(string name, string classId = null, string compatId = null)
    {
        T2IModel model = new(null, "", "", name);
        if (classId is not null)
        {
            model.ModelClass = new T2IModelClass()
            {
                ID = classId,
                CompatClass = compatId is null ? null : new T2IModelCompatClass() { ID = compatId }
            };
        }
        return model;
    }

    #region PromptEnhanceProfiles.Resolve

    /// <summary>A manual override naming a known profile wins over everything else - including a model whose
    /// filename would otherwise match a filename override (illustrious) AND whose class/compat would otherwise
    /// resolve to yet another, different profile (flux2-klein-4b), so this actually proves precedence over
    /// both other resolution paths rather than over an unmapped no-op case.</summary>
    [Test]
    public void Resolve_ManualOverride_WinsOverEverything()
    {
        PromptEnhanceProfiles.Register(new("pe-test-override", "Test Override", "TestModel", "system text"));
        PromptEnhanceProfiles.Register(new("illustriousxl", "IllustriousXL", "IllustriousXL", "ixl system text"));
        PromptEnhanceProfiles.Register(new("flux2-klein-4b", "FLUX.2 klein 4B", "FLUX.2-klein-4B", "klein4b system text"));
        T2IModel model = MakeModel("illustriousMix_v1.safetensors", "flux-2-klein-4b", "flux-2-klein-4b");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, "pe-test-override", out string reason);
        Assert.That(resolved, Is.Not.Null);
        Assert.That(resolved.ID, Is.EqualTo("pe-test-override"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>A manual override naming a profile that does not exist is a hard miss: it must not fall
    /// through to automatic selection, even when automatic selection would otherwise have succeeded.</summary>
    [Test]
    public void Resolve_UnknownManualOverride_ReturnsNullWithReason()
    {
        T2IModel model = MakeModel("some_checkpoint.safetensors", "flux-2-klein-4b", "flux-2-klein-4b");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, "not-a-real-profile-id", out string reason);
        Assert.That(resolved, Is.Null);
        Assert.That(reason, Is.EqualTo("Unknown profile override 'not-a-real-profile-id'"));
    }

    /// <summary>No model loaded resolves to null with the exact contracted reason string.</summary>
    [Test]
    public void Resolve_NullModel_ReasonIsNoModelSelected()
    {
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(null, null, out string reason);
        Assert.That(resolved, Is.Null);
        Assert.That(reason, Is.EqualTo("No model selected"));
    }

    /// <summary>Anima now has its own distinct compat class (rather than sharing the SDXL bucket), so it
    /// resolves through <c>CompatClassMap</c> directly - no filename guess needed.</summary>
    [Test]
    public void Resolve_CompatClassMap_AnimaResolves()
    {
        PromptEnhanceProfiles.Register(new("anima", "Anima", "Anima", "anima system text"));
        T2IModel model = MakeModel("animaAesthetic_v1.safetensors", "anima", "anima");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("anima"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>A model merely named "animagineXL" (containing the substring "anima") but classed as plain
    /// SDXL must not misroute to the Anima profile - the unanchored "anima" filename override that used to
    /// cause this has been removed.</summary>
    [Test]
    public void Resolve_AnimagineFilename_DoesNotMisrouteToAnima()
    {
        PromptEnhanceProfiles.Register(new("anima", "Anima", "Anima", "anima system text"));
        T2IModel model = MakeModel("animagineXL_v3.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved, Is.Null);
        Assert.That(reason, Is.EqualTo("No writer profile for model class 'stable-diffusion-xl-v1'"));
    }

    /// <summary>The Illustrious/NoobAI filename override matches "noob" as well as "illustrious".</summary>
    [Test]
    public void Resolve_FilenameOverride_NoobMatchesIllustriousXLProfile()
    {
        PromptEnhanceProfiles.Register(new("illustriousxl", "IllustriousXL", "IllustriousXL", "ixl system text"));
        T2IModel model = MakeModel("noobaiXL_v9.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("illustriousxl"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>With no filename override match, the model's own class ID resolves the profile.</summary>
    [Test]
    public void Resolve_ModelClassMap_WhenNoFilenameOverrideMatches()
    {
        PromptEnhanceProfiles.Register(new("flux2-klein-4b", "FLUX.2 klein 4B", "FLUX.2-klein-4B", "klein4b system text"));
        T2IModel model = MakeModel("some_checkpoint.safetensors", "flux-2-klein-4b", "flux-2-klein-4b");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("flux2-klein-4b"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>When the class ID itself is not in the class map (eg an unrecognised sub-variant) but the
    /// compat class ID is, the compat map still resolves it.</summary>
    [Test]
    public void Resolve_CompatClassMap_WhenClassIdItselfUnmapped()
    {
        PromptEnhanceProfiles.Register(new("flux2-klein-9b", "FLUX.2 klein 9B", "FLUX.2-klein-9B", "klein9b system text"));
        T2IModel model = MakeModel("some_variant.safetensors", "flux-2-klein-9b-variant", "flux-2-klein-9b");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("flux2-klein-9b"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>Krea 2 has its own distinct compat class (like Anima), so it resolves through
    /// <c>CompatClassMap</c> directly - no filename guess needed.</summary>
    [Test]
    public void Resolve_CompatClassMap_Krea2Resolves()
    {
        PromptEnhanceProfiles.Register(new("krea-2", "Krea 2", "Krea-2", "krea-2 system text"));
        T2IModel model = MakeModel("krea2_raw_bf16.safetensors", "krea-2", "krea-2");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("krea-2"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>Plain Qwen Image, including Rapid AIO merges classified as <c>qwen-image</c>, resolves to
    /// the base writer profile. Edit mode selects the dedicated variant.</summary>
    [Test]
    public void Resolve_ModelClassMap_QwenImageT2IResolves()
    {
        PromptEnhanceProfiles.Register(new("qwen-image", "Qwen Image", "Qwen-Image", "qwen-image system text"));
        PromptEnhanceProfiles.Register(new("qwen-image.edit", "Qwen Image edit", "Qwen-Image", "classic edit system text"));
        PromptEnhanceProfiles.Register(new("qwen-image-2.1", "Qwen Image 2.1", "Qwen-Image-2.1", "qwen21 system text"));
        PromptEnhanceProfiles.Register(new("qwen-image-edit-2511", "Qwen Image Edit 2511", "Qwen-Image-Edit-2511", "edit system text"));
        T2IModel model = MakeModel("qwen/Qwen-Rapid-AIO-NSFW-v19.safetensors", "qwen-image", "qwen-image");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("qwen-image"));
        Assert.That(reason, Is.Null);
        PromptEnhanceProfile t2i = PromptEnhanceProfiles.ApplyWriteMode(resolved, "t2i");
        Assert.That(t2i, Is.SameAs(resolved));
        PromptEnhanceProfile edit = PromptEnhanceProfiles.ApplyWriteMode(resolved, "edit");
        Assert.That(edit.ID, Is.EqualTo("qwen-image.edit"));
        Assert.That(edit.IsEdit, Is.True);
        Assert.That(edit.Text, Is.EqualTo("classic edit system text"));
    }

    /// <summary>Qwen Image Edit Plus still resolves to the edit profile even though it shares the
    /// <c>qwen-image</c> compat class with plain T2I — proving we did not map that compat class.</summary>
    [Test]
    public void Resolve_ModelClassMap_QwenImageEditStillUsesEditProfile()
    {
        PromptEnhanceProfiles.Register(new("qwen-image", "Qwen Image", "Qwen-Image", "qwen-image system text"));
        PromptEnhanceProfiles.Register(new("qwen-image-edit-2511", "Qwen Image Edit 2511", "Qwen-Image-Edit-2511", "edit system text"));
        T2IModel model = MakeModel("qwen/qwenImageEdit2511_bf16.safetensors", "qwen-image-edit-plus", "qwen-image");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("qwen-image-edit-2511"));
        Assert.That(reason, Is.Null);
    }

    /// <summary>Qwen Image 2.1 resolves through both its own class ID and its exclusive compat class.</summary>
    [Test]
    public void Resolve_QwenImage21_ResolvesViaClassAndCompat()
    {
        PromptEnhanceProfiles.Register(new("qwen-image-2.1", "Qwen Image 2.1", "Qwen-Image-2.1", "qwen21 system text"));
        T2IModel byClass = MakeModel("qwen/qwen_image_2.1_bf16.safetensors", "qwen-image-2.1", "qwen-image-2.1");
        PromptEnhanceProfile resolvedClass = PromptEnhanceProfiles.Resolve(byClass, null, out string reasonClass);
        Assert.That(resolvedClass?.ID, Is.EqualTo("qwen-image-2.1"));
        Assert.That(reasonClass, Is.Null);
        T2IModel byCompatOnly = MakeModel("qwen/some_qwen21_variant.safetensors", "qwen-image-2.1-variant", "qwen-image-2.1");
        PromptEnhanceProfile resolvedCompat = PromptEnhanceProfiles.Resolve(byCompatOnly, null, out string reasonCompat);
        Assert.That(resolvedCompat?.ID, Is.EqualTo("qwen-image-2.1"));
        Assert.That(reasonCompat, Is.Null);
    }

    /// <summary>MiniMax H3 has its own compat class, so both its FL2VA and Ref2VA checkpoints resolve through
    /// <c>CompatClassMap</c>, and the profile is flagged as a video profile.</summary>
    [Test]
    public void Resolve_CompatClassMap_MiniMaxH3Resolves()
    {
        PromptEnhanceProfiles.Register(new("minimax-h3", "MiniMax H3", "MiniMax-H3", "h3 system text"));
        T2IModel model = MakeModel("minimax_h3_fl2va_pruned_int8_convrot.safetensors", "minimax-h3", "minimax-h3");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved?.ID, Is.EqualTo("minimax-h3"));
        Assert.That(reason, Is.Null);
        Assert.That(PromptEnhanceProfiles.KnownVideoProfileIDs.Contains(resolved.ID), Is.True);
        Assert.That(PromptEnhanceClient.WorkflowForModel(model.Name), Is.Null);
    }

    /// <summary>A hybrid H3 filename signals reference capability; a plain FL2VA filename does not.</summary>
    [Test]
    public void HybridCheckpoint_SetsRef2VAWorkflow()
    {
        Assert.That(PromptEnhanceClient.WorkflowForModel("MiniMaxH3/10Eros_Max_h3_TURBO-hybrid.safetensors"), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForModel(@"E:\models\10Eros_Max_h3_TURBO-HYBRID_fp8.safetensors"), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForModel("minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors"), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForModel("minimax_h3_fl2va_pruned_int8_convrot.safetensors"), Is.Null);
        Assert.That(PromptEnhanceClient.WorkflowForModel(null), Is.Null);
        Assert.That(
            PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, PromptEnhanceClient.WorkflowForModel("10Eros_Max_h3_TURBO-hybrid.safetensors")),
            Is.EqualTo("Task: FL2VA\nDuration: 5.13\nWorkflow: Ref2VA\n\n"));
        Assert.That(
            PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, PromptEnhanceClient.WorkflowForModel("minimax_h3_fl2va_pruned_int8_convrot.safetensors")),
            Is.EqualTo("Task: FL2VA\nDuration: 5.13\n\n"));
    }

    /// <summary>Installed H3 names identify reference capability by either supported marker.</summary>
    [TestCase("minimax_h3_fl2va_pruned_int8_convrot", false)]
    [TestCase("minimax_h3_ref2va_int8_convrot", true)]
    [TestCase("minimax_h3_ref2va_pruned_int8_convrot", true)]
    [TestCase("MiniMax_H3_Ref2VA_nvfp4_mixed", true)]
    [TestCase("minimaxH3INT8INT4_flREF2VAPruned_3089623", true)]
    [TestCase("minimax_h3_hybrid_fl2va_ref2va_b20-49-int8", true)]
    [TestCase("10Eros_Max_h3_TURBO-hybrid_beta5_w4a8_14gb_optimized", true)]
    [TestCase("10Eros_Max_h3_hybrid_beta5_w4a8_14gb_optimized", true)]
    [TestCase("DasiwaMinimaxH3_dasiwaHybridV4Turbo_3281858", true)]
    [TestCase("h3ErosMax_beta5_3178732", true)]
    [TestCase("h3ErosMax_beta6_3283276", true)]
    public void ReferenceCapability_MatchesModelMarkers(string modelName, bool expected)
    {
        Assert.That(PromptEnhanceClient.IsHybridCheckpoint(modelName), Is.EqualTo(expected));
    }

    /// <summary>Workflow requires prompt references and the H3 profile. The checkpoint name does not matter.</summary>
    [Test]
    public void VideoWorkflow_RequiresProfileCapabilityAndReferences()
    {
        string model = "minimax_h3_ref2va_int8_convrot";
        string withReferences = PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", model, true);
        string withoutReferences = PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", model, false);
        Assert.That(PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, withReferences), Is.EqualTo("Task: FL2VA\nDuration: 5.13\nWorkflow: Ref2VA\n\n"));
        Assert.That(PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, withoutReferences), Is.EqualTo("Task: FL2VA\nDuration: 5.13\n\n"));
        Assert.That(PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "10Eros_Max_h3_TURBO-hybrid_beta5_w4a8_14gb_optimized", false)), Is.EqualTo("Task: FL2VA\nDuration: 5.13\n\n"));
        Assert.That(PromptEnhanceClient.BuildVideoHeader("FL2VA", 5.13, PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "MiniMax_H3_Ref2VA_nvfp4_mixed", true)), Is.EqualTo("Task: FL2VA\nDuration: 5.13\nWorkflow: Ref2VA\n\n"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "h3ErosMax_beta6_3283276", true), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "h3ErosMax_beta6_3283276", false), Is.Null);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "minimax_h3_fl2va_pruned_int8_convrot", true), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "minimax_h3_fl2va_pruned_int8_convrot", false), Is.Null);
        Assert.That(PromptEnhanceClient.IsHybridCheckpoint("redcraftHybridH3Krea2dual_40K2TDUAL_3196558"), Is.True);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("krea-2", "redcraftHybridH3Krea2dual_40K2TDUAL_3196558", true), Is.Null);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "10Eros_Max", true), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "10Eros_Max", false), Is.Null);
        Assert.That(PromptEnhanceClient.IsHybridCheckpoint("10Eros_Max"), Is.False);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "fasth3_omniref_fp8", true), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "fasth3_omniref_fp8", false), Is.Null);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "PRISM_h3_int8", true), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "PRISM_h3_int8", false), Is.Null);
    }

    /// <summary>H3 style controls the workflow without changing the task or reference image roles.</summary>
    [Test]
    public void VideoWorkflow_StyleControlsH3Only()
    {
        string firstFrame = PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "example", true, " FIRST_FRAME ");
        string reference = PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "example", false, " Reference ");
        Assert.That(PromptEnhanceClient.BuildVideoHeader("FL2VA", 5, firstFrame), Is.EqualTo("Task: FL2VA\nDuration: 5.00\n\n"));
        Assert.That(PromptEnhanceClient.BuildVideoHeader("I2VA", 5, reference), Is.EqualTo("Task: I2VA\nDuration: 5.00\nWorkflow: Ref2VA\n\n"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "example", true, "unknown"), Is.EqualTo("Ref2VA"));
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("minimax-h3", "example", false, "unknown"), Is.Null);
        Assert.That(PromptEnhanceClient.WorkflowForVideoProfile("other-video", "example", true, "reference"), Is.Null);
        string note = PromptEnhanceClient.BuildH3ImageOrderNote("FL2VA", "init,end,picture", true, 3);
        Assert.That(note, Does.Contain("Image 1 is the Init Image"));
        Assert.That(note, Does.Contain("Image 2 is the Video End Image"));
        Assert.That(note, Does.Contain("Image 3 is Prompt Image <Picture 1>."));
        string inferred = PromptEnhanceClient.BuildH3ImageOrderNote("I2VA", "", true, 2);
        Assert.That(inferred, Does.Contain("Image 2 is Prompt Image <Picture 1>."));
    }

    /// <summary>Informal image tags become official picture tags. Official media tags and bare prose stay put.</summary>
    [Test]
    public void NormalizeH3ImageTags_RewritesInformalTagsOnly()
    {
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<Image 1>"), Is.EqualTo("<Picture 1>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<image 1>"), Is.EqualTo("<Picture 1>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<image_1>"), Is.EqualTo("<Picture 1>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<IMAGE_1>"), Is.EqualTo("<Picture 1>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<Image1>"), Is.EqualTo("<Picture 1>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<Image  2> and <image_3>"), Is.EqualTo("<Picture 2> and <Picture 3>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("keep <Picture 1>, <Video 2>, <Audio 3>, and <Subject 4>"), Is.EqualTo("keep <Picture 1>, <Video 2>, <Audio 3>, and <Subject 4>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("the image 1 stays prose"), Is.EqualTo("the image 1 stays prose"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags("<lora:image_1:0.5>"), Is.EqualTo("<lora:image_1:0.5>"));
        Assert.That(PromptEnhanceClient.NormalizeH3ImageTags(null), Is.EqualTo(""));
    }

    /// <summary>The H3 image note names keyframes apart from Prompt Image slots.</summary>
    [Test]
    public void BuildH3ImageOrderNote_SeparatesKeyframesFromPictureSlots()
    {
        string fl2va = PromptEnhanceClient.BuildH3ImageOrderNote("FL2VA", "init,end,picture", true, 3);
        Assert.That(fl2va, Does.Contain("Image 1 is the Init Image"));
        Assert.That(fl2va, Does.Contain("Image 2 is the Video End Image"));
        Assert.That(fl2va, Does.Contain("Image 3 is Prompt Image <Picture 1>."));
        Assert.That(fl2va, Does.Not.Contain("<Picture 2>"));
        string picturesOnly = PromptEnhanceClient.BuildH3ImageOrderNote("T2VA", "", true, 2);
        Assert.That(picturesOnly, Does.Contain("Image 1 is Prompt Image <Picture 1>."));
        Assert.That(picturesOnly, Does.Contain("Image 2 is Prompt Image <Picture 2>."));
        Assert.That(picturesOnly, Does.Not.Contain("Init Image"));
        string keyframeOnly = PromptEnhanceClient.BuildH3ImageOrderNote("I2VA", "", false, 1);
        Assert.That(keyframeOnly, Does.Contain("Image 1 is the Init Image"));
        Assert.That(keyframeOnly, Does.Contain("No Prompt Images are attached"));
        Assert.That(keyframeOnly, Does.Not.Contain("Prompt Image <Picture 1>"));
        string endAndPicture = PromptEnhanceClient.BuildH3ImageOrderNote("L2VA", "end,picture", true, 2);
        Assert.That(endAndPicture, Does.Contain("Image 1 is the Video End Image"));
        Assert.That(endAndPicture, Does.Contain("Image 2 is Prompt Image <Picture 1>."));
        Assert.That(PromptEnhanceClient.BuildH3ImageOrderNote("FL2VA", "", false, 0), Is.EqualTo(""));
    }

    /// <summary>A model that matches no filename override, class, or compat class resolves to null with a
    /// reason naming the unresolved class.</summary>
    [Test]
    public void Resolve_NoMatchAnywhere_ReturnsNullWithReason()
    {
        T2IModel model = MakeModel("plain_sdxl_checkpoint.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
        Assert.That(resolved, Is.Null);
        Assert.That(reason, Is.EqualTo("No writer profile for model class 'stable-diffusion-xl-v1'"));
    }

    #endregion

    #region PromptEnhanceProfiles filename/folder override config

    /// <summary>A '^ill/' folder-pattern override (loaded from the user-editable overrides config) resolves
    /// checkpoints under 'ill/' to the IllustriousXL profile even when the filename itself carries no
    /// "illustrious" substring at all - the escape hatch for a library where most Illustrious derivatives
    /// don't name themselves that.</summary>
    [Test]
    public void Resolve_ConfiguredFolderOverride_IllFolderResolvesIllustriousXL()
    {
        PromptEnhanceProfiles.Register(new("illustriousxl", "IllustriousXL", "IllustriousXL", "ixl system text"));
        WithTempOverridesConfig("""{"overrides":[{"pattern":"^ill/","profile":"illustriousxl"}]}""", () =>
        {
            T2IModel model = MakeModel("ill/Auralis_v3.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
            PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
            Assert.That(resolved?.ID, Is.EqualTo("illustriousxl"));
            Assert.That(reason, Is.Null);
        });
    }

    /// <summary>A plain SDXL checkpoint living outside any configured folder override still resolves to null
    /// with a reason - the folder map must not accidentally widen to unrelated models.</summary>
    [Test]
    public void Resolve_PlainSdxlOutsideOverrideFolders_StillReturnsNullWithReason()
    {
        WithTempOverridesConfig("""{"overrides":[{"pattern":"^ill/","profile":"illustriousxl"},{"pattern":"^anima/","profile":"anima"}]}""", () =>
        {
            T2IModel model = MakeModel("sdxl/foo.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
            PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
            Assert.That(resolved, Is.Null);
            Assert.That(reason, Is.EqualTo("No writer profile for model class 'stable-diffusion-xl-v1'"));
        });
    }

    /// <summary>A malformed regex pattern in the override config is logged and skipped, never thrown - and a
    /// valid sibling entry in the same file still loads and resolves normally.</summary>
    [Test]
    public void LoadOverrides_MalformedRegex_IsSkippedNotThrown()
    {
        PromptEnhanceProfiles.Register(new("anima", "Anima", "Anima", "anima system text"));
        Assert.DoesNotThrow(() => WithTempOverridesConfig(
            """{"overrides":[{"pattern":"(unterminated","profile":"anima"},{"pattern":"^anima/","profile":"anima"}]}""",
            () =>
            {
                T2IModel model = MakeModel("anima/Foo.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
                PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
                Assert.That(resolved?.ID, Is.EqualTo("anima"));
                Assert.That(reason, Is.Null);
            }));
    }

    /// <summary>Precedence still holds with the folder override map in play: a manual override wins over a
    /// configured folder pattern that would otherwise match.</summary>
    [Test]
    public void Resolve_ManualOverride_StillWinsOverConfiguredFolderOverride()
    {
        PromptEnhanceProfiles.Register(new("pe-test-manual-wins", "Test Manual", "TestModel", "system text"));
        PromptEnhanceProfiles.Register(new("illustriousxl", "IllustriousXL", "IllustriousXL", "ixl system text"));
        WithTempOverridesConfig("""{"overrides":[{"pattern":"^ill/","profile":"illustriousxl"}]}""", () =>
        {
            T2IModel model = MakeModel("ill/Auralis_v3.safetensors", "stable-diffusion-xl-v1", "stable-diffusion-xl-v1");
            PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, "pe-test-manual-wins", out string reason);
            Assert.That(resolved?.ID, Is.EqualTo("pe-test-manual-wins"));
            Assert.That(reason, Is.Null);
        });
    }

    /// <summary>Precedence still holds with the folder override map in play: it wins over the model-class and
    /// compat-class maps too, for a model whose folder is configured but whose class would otherwise resolve
    /// to a different profile entirely.</summary>
    [Test]
    public void Resolve_ConfiguredFolderOverride_WinsOverModelClassMap()
    {
        PromptEnhanceProfiles.Register(new("anima", "Anima", "Anima", "anima system text"));
        PromptEnhanceProfiles.Register(new("flux2-klein-4b", "FLUX.2 klein 4B", "FLUX.2-klein-4B", "klein4b system text"));
        WithTempOverridesConfig("""{"overrides":[{"pattern":"^anima/","profile":"anima"}]}""", () =>
        {
            T2IModel model = MakeModel("anima/Foo.safetensors", "flux-2-klein-4b", "flux-2-klein-4b");
            PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(model, null, out string reason);
            Assert.That(resolved?.ID, Is.EqualTo("anima"));
            Assert.That(reason, Is.Null);
        });
    }

    /// <summary>Runs <paramref name="body"/> with <see cref="PromptEnhanceProfiles"/>'s override config
    /// redirected to a throwaway data directory holding exactly <paramref name="json"/>, then restores
    /// <see cref="Program.DataDir"/> afterward - mirrors <c>CachePutTryGet_RoundTrips</c>'s isolation pattern so
    /// this never touches the real <c>Data/PromptEnhance/overrides.json</c>.</summary>
    private static void WithTempOverridesConfig(string json, Action body)
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"swarmui-promptenhance-overrides-{Guid.NewGuid():N}");
        string previousDataDir = Program.DataDir;
        Program.DataDir = tempDir;
        try
        {
            Directory.CreateDirectory($"{tempDir}/PromptEnhance");
            File.WriteAllText($"{tempDir}/PromptEnhance/overrides.json", json);
            PromptEnhanceProfiles.LoadOverrides();
            body();
        }
        finally
        {
            Program.DataDir = previousDataDir;
            try
            {
                Directory.Delete(tempDir, true);
            }
            catch (Exception)
            {
                // Best-effort - a stray open handle on a throwaway temp dir is not worth failing the test over.
            }
        }
    }

    #endregion

    #region PromptEnhanceProfiles writer mode

    /// <summary>Auto is edit when images are present or the client already resolved edit, and t2i otherwise.
    /// An explicit t2i or edit choice is not overridden by the images.</summary>
    [Test]
    public void ResolveWriteMode_AutoUsesImages_ExplicitModeWins()
    {
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("auto", "", false), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("auto", "t2i", false), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("auto", "edit", false), Is.EqualTo("edit"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("auto", "t2i", true), Is.EqualTo("edit"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("edit", "", false), Is.EqualTo("edit"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("t2i", "edit", true), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteMode("nope", "", false), Is.EqualTo("t2i"));
    }

    /// <summary>Video profiles bypass edit mode before profile selection and image preparation.</summary>
    [Test]
    public void ResolveWriteModeForProfile_VideoForcesT2I()
    {
        PromptEnhanceProfile video = new("minimax-h3", "H3", "H3", "video text");
        PromptEnhanceProfile image = new("krea-2", "Krea", "Krea", "image text");
        Assert.That(PromptEnhanceProfiles.ResolveWriteModeForProfile(video, "edit", "edit", true), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteModeForProfile(video, "auto", "edit", false), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteModeForProfile(video, "auto", "", true), Is.EqualTo("t2i"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteModeForProfile(image, "edit", "", false), Is.EqualTo("edit"));
        Assert.That(PromptEnhanceProfiles.ResolveWriteModeForProfile(null, "auto", "", true), Is.EqualTo("edit"));
        Assert.That(PromptEnhanceProfiles.ApplyWriteMode(video, PromptEnhanceProfiles.ResolveWriteModeForProfile(video, "edit", "", true)), Is.SameAs(video));
    }

    /// <summary>Edit mode uses the dedicated edit asset when one is registered for the base profile, and
    /// leaves text-to-image mode on the base profile.</summary>
    [Test]
    public void ApplyWriteMode_UsesEditVariantWhenRegistered()
    {
        PromptEnhanceProfiles.Register(new("flux2-klein-9b", "FLUX.2 klein 9B", "FLUX.2-klein-9B", "klein base"));
        PromptEnhanceProfiles.Register(new("flux2-klein-9b.edit", "FLUX.2 klein 9B edit", "FLUX.2-klein-9B", "klein edit"));
        T2IModel model = MakeModel("some_klein_variant.safetensors", "flux-2-klein-9b-variant", "flux-2-klein-9b");
        PromptEnhanceProfile baseline = PromptEnhanceProfiles.Resolve(model, null, out _);
        PromptEnhanceProfile t2i = PromptEnhanceProfiles.ApplyWriteMode(baseline, "t2i");
        PromptEnhanceProfile edit = PromptEnhanceProfiles.ApplyWriteMode(baseline, "edit");
        Assert.That(t2i.ID, Is.EqualTo("flux2-klein-9b"));
        Assert.That(t2i.Text, Is.EqualTo("klein base"));
        Assert.That(edit.ID, Is.EqualTo("flux2-klein-9b.edit"));
        Assert.That(edit.IsEdit, Is.True);
    }

    /// <summary>A profile with no edit asset keeps its id and gains the generic edit appendix, marked as an
    /// edit profile so the strength cap applies. The registered copy is not modified.</summary>
    [Test]
    public void ApplyWriteMode_AppendsGenericAppendixWhenNoVariant()
    {
        PromptEnhanceProfiles.Register(new("anima", "Anima", "Anima", "anima system text"));
        T2IModel model = MakeModel("anima/checkpoint.safetensors", "anima", "anima");
        PromptEnhanceProfile baseline = PromptEnhanceProfiles.Resolve(model, null, out _);
        PromptEnhanceProfile edit = PromptEnhanceProfiles.ApplyWriteMode(baseline, "edit");
        Assert.That(edit.ID, Is.EqualTo("anima"));
        Assert.That(edit.IsEdit, Is.True);
        Assert.That(edit.Text, Does.Contain("anima system text"));
        Assert.That(edit.Text, Does.Contain(PromptEnhanceProfiles.GenericEditAppendix.Trim()));
        Assert.That(baseline.Text, Is.EqualTo("anima system text"));
        Assert.That(baseline.IsEdit, Is.False);
    }

    /// <summary>An already-edit profile, such as Qwen Image Edit, is not given a second appendix.</summary>
    [Test]
    public void ApplyWriteMode_ExistingEditProfileStaysAsIs()
    {
        PromptEnhanceProfiles.Register(new("qwen-image-edit-2511", "Qwen Image Edit 2511", "Qwen-Image-Edit-2511", "edit system text"));
        PromptEnhanceProfile edit = PromptEnhanceProfiles.ApplyWriteMode(PromptEnhanceProfiles.Profiles["qwen-image-edit-2511"], "edit");
        Assert.That(edit.Text, Is.EqualTo("edit system text"));
        Assert.That(edit.IsEdit, Is.True);
    }

    #endregion

    #region PromptEnhanceCache.Key

    /// <summary>The cache key is stable for identical inputs, and changes whenever the pack version differs -
    /// which is what makes a stale profile pack (or a repeat prompt after a profile update) miss the cache.</summary>
    [Test]
    public void CacheKey_IsStableAndChangesWithPackVersion()
    {
        string keyA1 = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful");
        string keyA2 = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful");
        Assert.That(keyA1, Is.EqualTo(keyA2));
        string keyDifferentVersion = PromptEnhanceCache.Key("a prompt", "profile1", "2.0.0", "writer-model", "faithful");
        Assert.That(keyDifferentVersion, Is.Not.EqualTo(keyA1));
        string keyDifferentPrompt = PromptEnhanceCache.Key("a different prompt", "profile1", "1.0.0", "writer-model", "faithful");
        Assert.That(keyDifferentPrompt, Is.Not.EqualTo(keyA1));
    }

    /// <summary>The cache key changes across every effective strength for otherwise identical inputs, and is
    /// stable when re-computed for the same strength - this is what keeps a 'full' rewrite and a 'faithful'
    /// pass-through of the same idea from colliding on one cache entry.</summary>
    [Test]
    public void CacheKey_DiffersAcrossStrengths_StablePerStrength()
    {
        string faithful1 = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful");
        string faithful2 = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful");
        string expand = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "expand");
        string full = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "full");
        Assert.That(faithful1, Is.EqualTo(faithful2));
        Assert.That(faithful1, Is.Not.EqualTo(expand));
        Assert.That(faithful1, Is.Not.EqualTo(full));
        Assert.That(expand, Is.Not.EqualTo(full));
        string edit = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful", "edit", "");
        string withImage = PromptEnhanceCache.Key("a prompt", "profile1", "1.0.0", "writer-model", "faithful", "edit", "abc");
        Assert.That(edit, Is.Not.EqualTo(faithful1));
        Assert.That(withImage, Is.Not.EqualTo(edit));
    }

    /// <summary>Put followed by TryGet round-trips the stored result, isolated to a throwaway data directory
    /// so this test never touches the real <c>Data/PromptEnhance/cache.json</c>.</summary>
    [Test]
    public void CachePutTryGet_RoundTrips()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"swarmui-promptenhance-tests-{Guid.NewGuid():N}");
        string previousDataDir = Program.DataDir;
        Program.DataDir = tempDir;
        try
        {
            string key = PromptEnhanceCache.Key("round trip prompt", "profile1", "1.0.0", "writer-model", "faithful");
            Assert.That(PromptEnhanceCache.TryGet(key, out string missing), Is.False);
            Assert.That(missing, Is.Null);
            PromptEnhanceCache.Put(key, "the enhanced result");
            Assert.That(PromptEnhanceCache.TryGet(key, out string found), Is.True);
            Assert.That(found, Is.EqualTo("the enhanced result"));
        }
        finally
        {
            Program.DataDir = previousDataDir;
            try
            {
                Directory.Delete(tempDir, true);
            }
            catch (Exception)
            {
                // Best-effort - a stray open handle on a throwaway temp dir is not worth failing the test over.
            }
        }
    }

    #endregion

    #region PromptEnhance reference images and unload

    /// <summary>A tiny PNG is downscaled to one JPEG, and a fifth image is dropped. The digest changes when
    /// the pixels change.</summary>
    [Test]
    public void PrepareReferenceImages_DownscalesCapsAndHashes()
    {
        string png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        string other = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        string[] five = [png, png, png, png, png];
        List<string> encoded = PromptEnhanceClient.PrepareReferenceImages(null, five, out string digest);
        Assert.That(encoded.Count, Is.EqualTo(4));
        Assert.That(digest, Is.Not.Empty);
        List<string> again = PromptEnhanceClient.PrepareReferenceImages(null, [png], out string same);
        Assert.That(same, Is.Not.EqualTo(digest));
        List<string> otherEncoded = PromptEnhanceClient.PrepareReferenceImages(null, [other], out string otherDigest);
        Assert.That(otherEncoded.Count, Is.EqualTo(1));
        Assert.That(otherDigest, Is.Not.EqualTo(same));
        Assert.That(again[0], Does.Not.StartWith("data:"));
    }

    /// <summary>Ollama's process list matches the configured model name and ignores a different one.</summary>
    [Test]
    public void ModelIsListed_MatchesNameOrModelField()
    {
        string body = "{\"models\":[{\"name\":\"writer:latest\",\"model\":\"writer:latest\"}]}";
        Assert.That(PromptEnhanceUnload.ModelIsListed(body, "writer:latest"), Is.True);
        Assert.That(PromptEnhanceUnload.ModelIsListed(body, "other:latest"), Is.False);
        Assert.That(PromptEnhanceUnload.ModelIsListed("not json", "writer:latest"), Is.False);
    }

    #endregion

    #region PromptEnhanceClient line parsers

    /// <summary>A typical Ollama NDJSON content chunk.</summary>
    [Test]
    public void ParseOllamaLine_TypicalContentChunk()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOllamaLine(
            """{"model":"m","created_at":"t","message":{"role":"assistant","content":"Hello"},"done":false}""");
        Assert.That(content, Is.EqualTo("Hello"));
        Assert.That(done, Is.False);
    }

    /// <summary>The final Ollama line, with <c>done: true</c>.</summary>
    [Test]
    public void ParseOllamaLine_DoneTrue()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOllamaLine(
            """{"model":"m","message":{"role":"assistant","content":""},"done":true}""");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.True);
    }

    /// <summary>Garbage input is tolerated, not thrown - it just contributes nothing.</summary>
    [Test]
    public void ParseOllamaLine_Garbage_ReturnsEmptyNotDone()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOllamaLine("not json at all {{{");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.False);
    }

    /// <summary>A blank line is tolerated the same way as garbage.</summary>
    [Test]
    public void ParseOllamaLine_BlankLine_ReturnsEmptyNotDone()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOllamaLine("   ");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.False);
    }

    /// <summary>A client close cancels a silent writer. Normal completion leaves the API free to close
    /// the socket. Exercise both directions with real WebSocket frames over a local pipe.</summary>
    [TestCase(true)]
    [TestCase(false)]
    public async Task WriterDisconnect_RespectsCloseHandshake(bool clientClosesFirst)
    {
        using CancellationTokenSource limit = new(TimeSpan.FromSeconds(5));
        string name = Guid.NewGuid().ToString("N");
        using NamedPipeServerStream serverPipe = new(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        using NamedPipeClientStream clientPipe = new(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        Task connected = serverPipe.WaitForConnectionAsync(limit.Token);
        await clientPipe.ConnectAsync(limit.Token);
        await connected;
        using WebSocket server = WebSocket.CreateFromStream(serverPipe, true, null, Timeout.InfiniteTimeSpan);
        using WebSocket client = WebSocket.CreateFromStream(clientPipe, false, null, Timeout.InfiniteTimeSpan);
        bool canceled = false;
        Task request = PromptEnhanceAPI.RunUntilDisconnect(server, async cancel =>
        {
            if (clientClosesFirst)
            {
                await Task.Delay(Timeout.Infinite, cancel).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
                canceled = cancel.IsCancellationRequested;
            }
        });
        if (clientClosesFirst)
        {
            await client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, limit.Token);
        }
        await request.WaitAsync(limit.Token);
        Assert.That(canceled, Is.EqualTo(clientClosesFirst));
        Task closing = server.CloseAsync(WebSocketCloseStatus.NormalClosure, null, limit.Token);
        await client.CloseAsync(WebSocketCloseStatus.NormalClosure, null, limit.Token);
        await closing;
        Assert.That(server.State, Is.EqualTo(WebSocketState.Closed));
    }

    /// <summary>An Ollama error field takes precedence over the completion marker and preserves the diagnostic.</summary>
    [TestCase("""{"error":"synthetic backend detail"}""")]
    [TestCase("""{"error":"synthetic backend detail","done":true}""")]
    public void ParseOllamaLine_ErrorFrame_PreservesDiagnostic(string line)
    {
        SwarmReadableErrorException error = Assert.Throws<SwarmReadableErrorException>(() => PromptEnhanceClient.ParseOllamaLine(line));
        Assert.That(error.Message, Is.EqualTo("synthetic backend detail"));
    }

    /// <summary>HTTP error bodies retain the writer diagnostic without returning the whole JSON envelope.</summary>
    [TestCase("""{"error":"runner exited"}""", "runner exited")]
    [TestCase("""{"error":{"message":"runner exited"}}""", "runner exited")]
    [TestCase("runner exited", "runner exited")]
    [TestCase("""{"error":[]}""", "Writer reported an error without details.")]
    public void ReadErrorBody_KeepsDiagnostic(string body, string expected)
    {
        Assert.That(PromptEnhanceClient.ReadErrorBody(body), Is.EqualTo(expected));
    }

    /// <summary>Ollama EOF without a boolean completion marker must fail, even after content.</summary>
    [TestCase("")]
    [TestCase("""{"message":{"content":"partial"},"done":false}""")]
    [TestCase("""{"message":{"content":"partial"},"done":"true"}""")]
    public void ReadReplyStream_OllamaWithoutDone_Throws(string input)
    {
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes(input)));
        SwarmReadableErrorException error = Assert.ThrowsAsync<SwarmReadableErrorException>(async () =>
            await PromptEnhanceClient.ReadReplyStream(reader, true, _ => { }, CancellationToken.None));
        Assert.That(error.Message, Is.EqualTo("The Ollama writer stream ended before completion."));
    }

    /// <summary>A writer error after a content chunk still fails the whole reply.</summary>
    [Test]
    public void ReadReplyStream_OllamaErrorAfterChunk_Throws()
    {
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes("""
            {"message":{"content":"partial"},"done":false}
            {"error":"synthetic backend detail","done":true}
            """)));
        List<string> chunks = [];
        SwarmReadableErrorException error = Assert.ThrowsAsync<SwarmReadableErrorException>(async () =>
            await PromptEnhanceClient.ReadReplyStream(reader, true, chunks.Add, CancellationToken.None));
        Assert.That(chunks, Is.EqualTo(new[] { "partial" }));
        Assert.That(error.Message, Is.EqualTo("synthetic backend detail"));
    }

    /// <summary>Ollama streams all content through the terminal frame and tolerates malformed lines.</summary>
    [Test]
    public async Task ReadReplyStream_OllamaDone_ReturnsFullReply()
    {
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes("""
            {"message":{"content":"One"},"done":false}
            malformed line
            {"message":{"content":" two"},"done":true}
            """)));
        List<string> chunks = [];
        string reply = await PromptEnhanceClient.ReadReplyStream(reader, true, chunks.Add, CancellationToken.None);
        Assert.That(chunks, Is.EqualTo(new[] { "One", " two" }));
        Assert.That(reply, Is.EqualTo("One two"));
    }

    /// <summary>OpenAI-compatible streams continue to accept EOF without a terminal sentinel.</summary>
    [Test]
    public async Task ReadReplyStream_OpenAIWithoutDone_ReturnsFullReply()
    {
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes("""data: {"choices":[{"delta":{"content":"One"}}]}""")));
        List<string> chunks = [];
        string reply = await PromptEnhanceClient.ReadReplyStream(reader, false, chunks.Add, CancellationToken.None);
        Assert.That(chunks, Is.EqualTo(new[] { "One" }));
        Assert.That(reply, Is.EqualTo("One"));
    }

    /// <summary>Cancellation between chunks propagates as cancellation.</summary>
    [Test]
    public void ReadReplyStream_Canceled_ThrowsCancellation()
    {
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes("""
            {"message":{"content":"partial"},"done":false}
            {"done":true}
            """)));
        using CancellationTokenSource cancellation = new();
        Assert.CatchAsync<OperationCanceledException>(async () =>
            await PromptEnhanceClient.ReadReplyStream(reader, true, _ => cancellation.Cancel(), cancellation.Token));
    }

    /// <summary>A typical OpenAI-compatible SSE delta chunk.</summary>
    [Test]
    public void ParseOpenAILine_TypicalDeltaChunk()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOpenAILine(
            """data: {"choices":[{"delta":{"content":"Hi"}}]}""");
        Assert.That(content, Is.EqualTo("Hi"));
        Assert.That(done, Is.False);
    }

    /// <summary>The SSE stream's terminal sentinel line.</summary>
    [Test]
    public void ParseOpenAILine_DoneSentinel()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOpenAILine("data: [DONE]");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.True);
    }

    /// <summary>A non-<c>data:</c> SSE line (eg an event/comment line) contributes nothing.</summary>
    [Test]
    public void ParseOpenAILine_NonDataLine_Ignored()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOpenAILine("event: ping");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.False);
    }

    /// <summary>Malformed JSON after a <c>data:</c> prefix is tolerated, not thrown.</summary>
    [Test]
    public void ParseOpenAILine_Garbage_ReturnsEmptyNotDone()
    {
        (string content, bool done) = PromptEnhanceClient.ParseOpenAILine("data: {not valid json");
        Assert.That(content, Is.EqualTo(""));
        Assert.That(done, Is.False);
    }

    #endregion

    #region PromptEnhanceClient.IsHardStop

    /// <summary>A <c>CONFLICT:</c> reply is detected even behind leading whitespace/newlines.</summary>
    [Test]
    public void IsHardStop_ConflictWithLeadingWhitespace()
    {
        bool hard = PromptEnhanceClient.IsHardStop("   \n  CONFLICT: too many subjects for one image.\nmore text", out string kind, out string line);
        Assert.That(hard, Is.True);
        Assert.That(kind, Is.EqualTo("conflict"));
        Assert.That(line, Is.EqualTo("CONFLICT: too many subjects for one image."));
    }

    /// <summary>A <c>NEEDS INPUT:</c> reply is detected and given the <c>needs_input</c> kind.</summary>
    [Test]
    public void IsHardStop_NeedsInput()
    {
        bool hard = PromptEnhanceClient.IsHardStop("NEEDS INPUT: which character?", out string kind, out string line);
        Assert.That(hard, Is.True);
        Assert.That(kind, Is.EqualTo("needs_input"));
        Assert.That(line, Is.EqualTo("NEEDS INPUT: which character?"));
    }

    /// <summary>An ordinary rewritten prompt is never mistaken for a hard stop.</summary>
    [Test]
    public void IsHardStop_NormalReply_IsFalse()
    {
        bool hard = PromptEnhanceClient.IsHardStop("a beautiful landscape, mountains, sunset", out string kind, out string line);
        Assert.That(hard, Is.False);
        Assert.That(kind, Is.Null);
        Assert.That(line, Is.Null);
    }

    /// <summary>An empty reply is never a hard stop.</summary>
    [Test]
    public void IsHardStop_EmptyReply_IsFalse()
    {
        bool hard = PromptEnhanceClient.IsHardStop("", out string kind, out string line);
        Assert.That(hard, Is.False);
    }

    #endregion

    #region PromptEnhanceClient.Shield / Unshield

    /// <summary>A single <c>&lt;lora:...&gt;</c> tag is stripped out and comes back verbatim on unshield.</summary>
    [Test]
    public void ShieldUnshield_LoraTag_RoundTrips()
    {
        string prompt = "a cat, <lora:a:0.7>, sitting";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Does.Not.Contain("<lora:"));
        Assert.That(extracted, Has.Count.EqualTo(1));
        Assert.That(extracted[0], Is.EqualTo("<lora:a:0.7>"));
        string unshielded = PromptEnhanceClient.Unshield("A cat sitting.", extracted);
        Assert.That(unshielded, Does.Contain("<lora:a:0.7>"));
    }

    /// <summary>A <c>__wildcard__</c> token is stripped out and extracted verbatim.</summary>
    [Test]
    public void ShieldUnshield_Wildcard_RoundTrips()
    {
        string prompt = "a __species__ in a forest";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Does.Not.Contain("__species__"));
        Assert.That(extracted, Has.Count.EqualTo(1));
        Assert.That(extracted[0], Is.EqualTo("__species__"));
    }

    /// <summary>A bare <c>embedding:name</c> token (no angle brackets) is not real Swarm syntax - SwarmUI's
    /// actual embedding tag is <c>&lt;embed:name&gt;</c>/<c>&lt;embedding:name&gt;</c>, already covered by the
    /// angle-tag branch - so the bare form is left untouched and never extracted.</summary>
    [Test]
    public void Shield_BareEmbeddingToken_IsNotExtracted()
    {
        string prompt = "a portrait, embedding:foo, detailed";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Does.Contain("embedding:foo"));
        Assert.That(extracted, Is.Empty);
    }

    /// <summary>The real, angle-bracketed <c>&lt;embedding:name&gt;</c> form is shielded like any other tag.</summary>
    [Test]
    public void ShieldUnshield_AngleEmbeddingTag_RoundTrips()
    {
        string prompt = "a portrait, <embedding:foo>, detailed";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Does.Not.Contain("<embedding:"));
        Assert.That(extracted, Has.Count.EqualTo(1));
        Assert.That(extracted[0], Is.EqualTo("<embedding:foo>"));
    }

    /// <summary>A nested tag (<c>&lt;random:&lt;lora:a&gt;|&lt;lora:b&gt;&gt;</c>) is extracted as one whole
    /// balanced token, not split on its inner angle brackets.</summary>
    [Test]
    public void ShieldUnshield_NestedRandomTag_RoundTrips()
    {
        string prompt = "a scene, <random:<lora:a>|<lora:b>>, epic";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Does.Not.Contain("<random:"));
        Assert.That(extracted, Has.Count.EqualTo(1));
        Assert.That(extracted[0], Is.EqualTo("<random:<lora:a>|<lora:b>>"));
        string unshielded = PromptEnhanceClient.Unshield("An epic scene.", extracted);
        Assert.That(unshielded, Does.Contain("<random:<lora:a>|<lora:b>>"));
    }

    /// <summary>With nothing extracted, Unshield returns the reply unchanged, including for a Krea profile.</summary>
    [Test]
    public void Unshield_NoExtractedTokens_ReturnsReplyUnchanged()
    {
        string reply = PromptEnhanceClient.Unshield("plain reply", []);
        Assert.That(reply, Is.EqualTo("plain reply"));
        string krea = PromptEnhanceClient.Unshield("plain reply", [], "krea-2");
        Assert.That(krea, Is.EqualTo("plain reply"));
        string nullList = PromptEnhanceClient.Unshield("plain reply", null, "krea-2.reference");
        Assert.That(nullList, Is.EqualTo("plain reply"));
    }

    /// <summary>A Krea profile places shielded tokens at the front, in extraction order, with one comma join.
    /// An empty reply is the tokens alone. A later dash repair must not strip those leading tags.</summary>
    [Test]
    public void Unshield_KreaProfile_PrependsTokensInOrder()
    {
        List<string> extracted = ["<lora:a:1>", "<lora:b:1>"];
        string krea = PromptEnhanceClient.Unshield("A woman in a coat", extracted, "krea-2");
        Assert.That(krea, Is.EqualTo("<lora:a:1>, <lora:b:1>, A woman in a coat"));
        string reference = PromptEnhanceClient.Unshield("A woman in a coat.", extracted, "krea-2.reference");
        Assert.That(reference, Is.EqualTo("<lora:a:1>, <lora:b:1>, A woman in a coat."));
        string upper = PromptEnhanceClient.Unshield("A woman", extracted, "Krea-2");
        Assert.That(upper, Does.StartWith("<lora:a:1>, <lora:b:1>, "));
        string empty = PromptEnhanceClient.Unshield("  ", extracted, "krea-2");
        Assert.That(empty, Is.EqualTo("<lora:a:1>, <lora:b:1>"));
        string dashed = PromptEnhanceClient.SanitizeDashes(PromptEnhanceClient.Unshield("A woman \u2014 in a room", extracted, "krea-2"));
        Assert.That(dashed, Does.StartWith("<lora:a:1>, <lora:b:1>, A woman"));
        Assert.That(dashed.IndexOf("<lora:a:1>"), Is.LessThan(dashed.IndexOf("<lora:b:1>")));
        Assert.That(dashed.IndexOf("<lora:b:1>"), Is.LessThan(dashed.IndexOf("A woman")));
    }

    /// <summary>Every non-Krea profile, including a null id, still appends shielded tokens.</summary>
    [Test]
    public void Unshield_OtherProfiles_StillAppend()
    {
        List<string> extracted = ["<lora:a:1>", "<lora:b:1>"];
        Assert.That(PromptEnhanceClient.Unshield("A woman in a coat", extracted), Is.EqualTo("A woman in a coat, <lora:a:1>, <lora:b:1>"));
        Assert.That(PromptEnhanceClient.Unshield("A woman in a coat", extracted, null), Is.EqualTo("A woman in a coat, <lora:a:1>, <lora:b:1>"));
        Assert.That(PromptEnhanceClient.Unshield("A woman in a coat", extracted, "anima"), Is.EqualTo("A woman in a coat, <lora:a:1>, <lora:b:1>"));
        Assert.That(PromptEnhanceClient.Unshield("A woman in a coat.", extracted, "qwen-image"), Is.EqualTo("A woman in a coat.\n<lora:a:1>, <lora:b:1>"));
    }

    /// <summary>Removing a token from between two commas collapses the orphaned "<c>, ,</c>" down to one
    /// comma with normalised spacing, without otherwise reformatting the line.</summary>
    [Test]
    public void Shield_CollapsesOrphanedCommaRun()
    {
        string prompt = "cat, <lora:a:0.7>, dog";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(shielded, Is.EqualTo("cat, dog"));
    }

    /// <summary>Shield must not flatten or collapse newline characters - it only repairs what token removal
    /// orphans on the same line (doubled commas, stray spaces), never touching intentional line breaks.</summary>
    [Test]
    public void Shield_PreservesNewlinesAroundRemovedToken()
    {
        string prompt = "a cat\n<lora:a:0.7>\na dog";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        Assert.That(extracted, Has.Count.EqualTo(1));
        Assert.That(shielded, Is.EqualTo("a cat\n\na dog"));
    }

    #endregion

    #region PromptEnhanceClient.ExtractNotes

    /// <summary>A single NOTES: line is split out of the reply and returned separately.</summary>
    [Test]
    public void ExtractNotes_SingleNotesLine_SplitOut()
    {
        (string promptText, string notes) = PromptEnhanceClient.ExtractNotes("a cat sitting in a garden\nNOTES: assumed a house cat");
        Assert.That(promptText, Is.EqualTo("a cat sitting in a garden"));
        Assert.That(notes, Is.EqualTo("NOTES: assumed a house cat"));
    }

    /// <summary>Multiple NOTES: lines (not necessarily adjacent) are all removed from the prompt text and
    /// joined by newline in the returned notes.</summary>
    [Test]
    public void ExtractNotes_MultipleNotesLines_JoinedByNewline()
    {
        (string promptText, string notes) = PromptEnhanceClient.ExtractNotes("line one\nNOTES: first note\nline two\nNOTES: second note");
        Assert.That(promptText, Is.EqualTo("line one\nline two"));
        Assert.That(notes, Is.EqualTo("NOTES: first note\nNOTES: second note"));
    }

    /// <summary>A reply with no NOTES: line returns the reply unchanged and an empty notes string.</summary>
    [Test]
    public void ExtractNotes_NoNotesLines_ReturnsReplyAndEmptyNotes()
    {
        (string promptText, string notes) = PromptEnhanceClient.ExtractNotes("a plain rewritten prompt");
        Assert.That(promptText, Is.EqualTo("a plain rewritten prompt"));
        Assert.That(notes, Is.EqualTo(""));
    }

    #endregion


    #region PromptEnhanceClient.UnwrapJsonPrompt

    /// <summary>A plain-text reply is returned unchanged.</summary>
    [Test]
    public void UnwrapJsonPrompt_PlainText_Unchanged()
    {
        string reply = "a sunlit cat on a windowsill, soft natural light";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo(reply));
    }

    /// <summary>A JSON object with positive_prompt unwraps to that string alone.</summary>
    [Test]
    public void UnwrapJsonPrompt_PositivePromptObject_Unwraps()
    {
        string reply = "{\"target_model\":\"Krea-2\",\"positive_prompt\":\"a red bicycle beside a canal\",\"negative_prompt\":null,\"parameters\":{},\"notes\":[]}";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo("a red bicycle beside a canal"));
    }

    /// <summary>Markdown-fenced JSON still unwraps to positive_prompt.</summary>
    [Test]
    public void UnwrapJsonPrompt_MarkdownFencedJson_Unwraps()
    {
        string reply = "```json\n{\"positive_prompt\":\"fenced prompt text\",\"notes\":[]}\n```";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo("fenced prompt text"));
    }

    /// <summary>Synonym key <c>prompt</c> is accepted when positive_prompt is absent.</summary>
    [Test]
    public void UnwrapJsonPrompt_PromptSynonym_Unwraps()
    {
        string reply = "{\"prompt\":\"synonym prompt value\"}";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo("synonym prompt value"));
    }

    /// <summary>JSON without a recognized prompt key is left unchanged (do not invent a prompt).</summary>
    [Test]
    public void UnwrapJsonPrompt_ObjectWithoutPromptKey_Unchanged()
    {
        string reply = "{\"target_model\":\"Krea-2\",\"notes\":[\"only notes\"]}";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo(reply));
    }

    /// <summary>An empty positive_prompt becomes an empty string so the empty-reply fail-open still fires.</summary>
    [Test]
    public void UnwrapJsonPrompt_EmptyPositivePrompt_ReturnsEmpty()
    {
        string reply = "{\"positive_prompt\":\"\"}";
        Assert.That(PromptEnhanceClient.UnwrapJsonPrompt(reply), Is.EqualTo(""));
    }

    #endregion

    #region PromptEnhanceClient.SanitizeDashes

    // FinishPrompt (PromptEnhanceAPI) calls SanitizeDashes on every outgoing prompt, cache hit and fresh
    // reply, after ExtractNotes. FinishPrompt stays private; these tests cover the public sanitizer it calls.

    /// <summary>A spaced em dash is a clause break, so it becomes a comma and neither dash character remains.</summary>
    [Test]
    public void SanitizeDashes_ClauseBreak_BecomesComma()
    {
        string result = PromptEnhanceClient.SanitizeDashes("a red teapot \u2014 soft window light");
        Assert.That(result, Does.Not.Contain("\u2014"));
        Assert.That(result, Does.Not.Contain("\u2013"));
        Assert.That(result, Does.Contain("teapot"));
        Assert.That(result, Does.Contain("soft window light"));
        Assert.That(result, Is.EqualTo("a red teapot, soft window light"));
    }

    /// <summary>An en dash between digits stays a readable range, written with an ASCII hyphen.</summary>
    [Test]
    public void SanitizeDashes_DigitRange_BecomesAsciiHyphen()
    {
        Assert.That(PromptEnhanceClient.SanitizeDashes("pages 1\u201310"), Is.EqualTo("pages 1-10"));
        Assert.That(PromptEnhanceClient.SanitizeDashes("pages 1 \u2013 10"), Is.EqualTo("pages 1-10"));
        Assert.That(PromptEnhanceClient.SanitizeDashes("2014\u20142018"), Is.EqualTo("2014-2018"));
    }

    /// <summary>ASCII hyphens are not dashes and are left unchanged.</summary>
    [Test]
    public void SanitizeDashes_AsciiHyphen_Unchanged()
    {
        string hyphenated = "a well-lit room";
        Assert.That(PromptEnhanceClient.SanitizeDashes(hyphenated), Is.EqualTo(hyphenated));
    }

    /// <summary>Null and empty input return an empty string, matching the other reply cleaners.</summary>
    [Test]
    public void SanitizeDashes_NullOrEmpty_ReturnsEmpty()
    {
        Assert.That(PromptEnhanceClient.SanitizeDashes(null), Is.EqualTo(""));
        Assert.That(PromptEnhanceClient.SanitizeDashes(""), Is.EqualTo(""));
    }

    #endregion

    #region PromptEnhanceClient.ApplyStrength

    /// <summary>Strength <c>faithful</c> prepends <see cref="PromptEnhanceClient.FaithfulDirective"/> so the
    /// writer is told to stay nearly verbatim instead of polishing into glossy prose.</summary>
    [Test]
    public void ApplyStrength_Faithful_PrependsFaithfulDirective()
    {
        string result = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "faithful", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.FaithfulDirective}a cat"));
        Assert.That(effective, Is.EqualTo("faithful"));
        Assert.That(note, Is.Null);
    }

    /// <summary>Strength <c>expand</c> prepends exactly <see cref="PromptEnhanceClient.ExpandDirective"/>.</summary>
    [Test]
    public void ApplyStrength_Expand_PrependsExpandDirective()
    {
        string result = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "expand", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.ExpandDirective}a cat"));
        Assert.That(PromptEnhanceClient.ExpandDirective, Does.StartWith("Mode: expand\n\n"));
        Assert.That(effective, Is.EqualTo("expand"));
        Assert.That(note, Is.Null);
    }

    /// <summary>Strength <c>full</c> prepends <see cref="PromptEnhanceClient.FullDirective"/>.</summary>
    [Test]
    public void ApplyStrength_Full_PrependsFullDirective()
    {
        string result = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "full", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.FullDirective}a cat"));
        Assert.That(effective, Is.EqualTo("full"));
        Assert.That(note, Is.Null);
    }

    /// <summary>A blank strength falls back to the default, <c>full</c>.</summary>
    [Test]
    public void ApplyStrength_Blank_FallsBackToFull()
    {
        PromptEnhanceClient.ApplyStrength("a cat", "a cat", "", false, out string effective, out string note);
        Assert.That(effective, Is.EqualTo("full"));
        Assert.That(note, Is.Null);
    }

    /// <summary>An unrecognized strength value falls back to <c>full</c>, same as blank.</summary>
    [Test]
    public void ApplyStrength_Unknown_FallsBackToFull()
    {
        PromptEnhanceClient.ApplyStrength("a cat", "a cat", "extra-spicy", false, out string effective, out string note);
        Assert.That(effective, Is.EqualTo("full"));
    }

    /// <summary>Strength is matched case-insensitively - <c>"FULL"</c> behaves exactly like <c>"full"</c>.</summary>
    [Test]
    public void ApplyStrength_IsCaseInsensitive()
    {
        string result = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "ExPaNd", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.ExpandDirective}a cat"));
        Assert.That(effective, Is.EqualTo("expand"));
    }

    /// <summary>Each of the profile pack's own shortcuts, at the start of the raw prompt, wins over any
    /// requested strength: no directive is added, and the effective strength reports as <c>user</c>.</summary>
    [Test]
    [TestCase("/rewrite make it moodier")]
    [TestCase("/expand make it moodier")]
    [TestCase("/positive make it moodier")]
    [TestCase("/full make it moodier")]
    [TestCase("/explain make it moodier")]
    [TestCase("/json make it moodier")]
    [TestCase("Mode: expand\n\nmake it moodier")]
    [TestCase("mode: expand\n\nmake it moodier")]
    public void ApplyStrength_UserShortcutOrMode_Passthrough_NoDirective(string rawPrompt)
    {
        string shielded = rawPrompt; // shielding is irrelevant to this check - no Swarm-syntax tokens present
        string result = PromptEnhanceClient.ApplyStrength(rawPrompt, shielded, "full", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo(shielded));
        Assert.That(effective, Is.EqualTo("user"));
        Assert.That(note, Is.Null);
    }

    /// <summary>Leading whitespace before a shortcut is trimmed before the check, same as the profile pack's
    /// own contract.</summary>
    [Test]
    public void ApplyStrength_UserShortcut_LeadingWhitespaceTrimmed()
    {
        string result = PromptEnhanceClient.ApplyStrength("   /json give me structured output", "/json give me structured output", "full", false, out string effective, out string note);
        Assert.That(result, Is.EqualTo("/json give me structured output"));
        Assert.That(effective, Is.EqualTo("user"));
    }

    /// <summary>A shortcut must match as a whole token - <c>/fully</c> is not <c>/full</c>, so it does not
    /// trigger the user passthrough and the requested strength is applied normally.</summary>
    [Test]
    public void ApplyStrength_ShortcutPrefixOfLongerWord_DoesNotMatch()
    {
        string result = PromptEnhanceClient.ApplyStrength("/fully render this", "/fully render this", "expand", false, out string effective, out string note);
        Assert.That(effective, Is.EqualTo("expand"));
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.ExpandDirective}/fully render this"));
    }

    /// <summary>On an edit profile, strength <c>full</c> is capped down to <c>expand</c>, and a note explains
    /// the cap.</summary>
    [Test]
    public void ApplyStrength_EditProfile_FullIsCappedToExpandWithNote()
    {
        string result = PromptEnhanceClient.ApplyStrength("edit the sky", "edit the sky", "full", true, out string effective, out string note);
        Assert.That(result, Is.EqualTo($"{PromptEnhanceClient.ExpandDirective}edit the sky"));
        Assert.That(effective, Is.EqualTo("expand"));
        Assert.That(note, Is.EqualTo("Full scene is not available for edit profiles; used Expand."));
    }

    /// <summary>On an edit profile, strengths <c>faithful</c> and <c>expand</c> are unaffected by the cap - it
    /// only ever downgrades <c>full</c>.</summary>
    [Test]
    public void ApplyStrength_EditProfile_FaithfulAndExpand_Unaffected()
    {
        string faithfulResult = PromptEnhanceClient.ApplyStrength("edit the sky", "edit the sky", "faithful", true, out string faithfulEffective, out string faithfulNote);
        Assert.That(faithfulResult, Is.EqualTo($"{PromptEnhanceClient.FaithfulDirective}edit the sky"));
        Assert.That(faithfulEffective, Is.EqualTo("faithful"));
        Assert.That(faithfulNote, Is.Null);
        string expandResult = PromptEnhanceClient.ApplyStrength("edit the sky", "edit the sky", "expand", true, out string expandEffective, out string expandNote);
        Assert.That(expandResult, Is.EqualTo($"{PromptEnhanceClient.ExpandDirective}edit the sky"));
        Assert.That(expandEffective, Is.EqualTo("expand"));
        Assert.That(expandNote, Is.Null);
    }

    /// <summary>A shield -> ApplyStrength -> (simulated writer reply) -> Unshield round trip still restores the
    /// extracted token byte-identical with a directive applied in between - proves the directive text can never
    /// interact with the shield/unshield mechanism.</summary>
    [Test]
    public void ShieldApplyStrengthUnshield_RoundTrips_WithDirective()
    {
        string prompt = "a cat, <lora:x:0.7>, sitting";
        string shielded = PromptEnhanceClient.Shield(prompt, out List<string> extracted);
        string directed = PromptEnhanceClient.ApplyStrength(prompt, shielded, "full", false, out string effective, out _);
        Assert.That(effective, Is.EqualTo("full"));
        Assert.That(directed, Does.StartWith("Mode: expand\n\n"));
        Assert.That(directed, Does.Not.Contain("<lora:"));
        // Simulate the writer's reply: it never saw the directive as prompt content to preserve verbatim, it
        // just rewrote the (directive-prefixed) idea into a plain rewritten prompt, same as any other reply.
        string simulatedReply = "A cat sitting in a sunlit garden.";
        string unshielded = PromptEnhanceClient.Unshield(simulatedReply, extracted);
        Assert.That(unshielded, Is.EqualTo("A cat sitting in a sunlit garden.\n<lora:x:0.7>"));
    }

    /// <summary>The video header carries a known task and a two-decimal duration, and ends in a blank line.</summary>
    [Test]
    public void BuildVideoHeader_KnownTaskAndDuration()
    {
        Assert.That(PromptEnhanceClient.BuildVideoHeader("fl2va", 123 / 24.0), Is.EqualTo("Task: FL2VA\nDuration: 5.13\n\n"));
    }

    /// <summary>An unknown task falls back to T2VA, and a missing duration is left out.</summary>
    [Test]
    public void BuildVideoHeader_UnknownTaskNoDuration()
    {
        Assert.That(PromptEnhanceClient.BuildVideoHeader("bogus", 0), Is.EqualTo("Task: T2VA\n\n"));
    }

    #endregion

    #region PromptEnhanceEndpoints backend scope

    /// <summary>Legacy loopback writers are desktop-only. Unscoped remote writers are excluded.</summary>
    [Test]
    public void ForBackend_UnpinnedUsesDesktopScope()
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        try
        {
            PromptEnhanceEndpoints.Endpoints =
            [
                new PromptEnhanceEndpoint("unscoped", "http://192.0.2.10:11434", "ollama", "other", "30m", 120, true),
                new PromptEnhanceEndpoint("hub-local", "http://127.0.0.1:11434", "ollama", "writer", "30m", 120, true)
            ];
            Assert.That(PromptEnhanceEndpoints.ForBackend(PromptEnhanceEndpoints.BackendId("")).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "hub-local" }));
            Assert.That(PromptEnhanceEndpoints.ForBackend(PromptEnhanceEndpoints.BackendId("invalid")), Is.Empty);
            Assert.That(PromptEnhanceEndpoints.UnreachableMessage(0), Is.EqualTo("Can't enhance: desktop Ollama is unavailable"));
            Assert.That(PromptEnhanceEndpoints.IsUnreachable(new System.Net.Http.HttpRequestException("Prompt Enhance endpoint 'http://127.0.0.1:11434' could not be reached: connection refused")), Is.True);
            Assert.That(PromptEnhanceEndpoints.IsUnreachable(new InvalidOperationException("Prompt Enhance endpoint 'http://127.0.0.1:11434' timed out after 120 seconds.")), Is.False);
        }
        finally
        {
            PromptEnhanceEndpoints.Endpoints = prior;
        }
    }

    /// <summary>Both backend aliases share one ordered writer scope, separate from the desktop.</summary>
    [TestCase("18")]
    [TestCase("-2")]
    public void ForBackend_SpokeAliasesShareScope(string backend)
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        try
        {
            PromptEnhanceEndpoints.Endpoints =
            [
                new PromptEnhanceEndpoint("desktop", "http://127.0.0.1:11434", "ollama", "writer", "30m", 120, true, Backends: [0]),
                new PromptEnhanceEndpoint("preferred", "http://192.0.2.10:11434", "ollama", "writer", "30m", 120, true, Backends: [18, -2], Machine: "laptop"),
                new PromptEnhanceEndpoint("alternate", "http://192.0.2.11:11434", "ollama", "writer", "30m", 120, true, Backends: [18, -2]),
                new PromptEnhanceEndpoint("off", "http://192.0.2.12:11434", "ollama", "writer", "30m", 120, false, Backends: [18, -2])
            ];
            int? backendId = PromptEnhanceEndpoints.BackendId(backend);
            Assert.That(PromptEnhanceEndpoints.ForBackend(backendId).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "preferred", "alternate" }));
            Assert.That(PromptEnhanceEndpoints.ForBackend(0).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "desktop" }));
            Assert.That(PromptEnhanceEndpoints.UnreachableMessage(backendId), Is.EqualTo("Can't enhance: laptop Ollama is unavailable"));
        }
        finally
        {
            PromptEnhanceEndpoints.Endpoints = prior;
        }
    }

    /// <summary>A spoke child that is not listed in the endpoint file uses the nearest ancestor that has writers.
    /// Its own enabled writers still win. A cycle or a missing parent keeps the original empty scope.</summary>
    [Test]
    public void ForBackend_ChildUsesParentWriterScope()
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        try
        {
            PromptEnhanceEndpoints.Endpoints =
            [
                new PromptEnhanceEndpoint("desktop", "http://127.0.0.1:11434", "ollama", "writer", "30m", 120, true, Backends: [0]),
                new PromptEnhanceEndpoint("preferred", "http://192.0.2.10:11434", "ollama", "writer", "30m", 120, true, Backends: [18, -2], Machine: "laptop"),
                new PromptEnhanceEndpoint("alternate", "http://192.0.2.11:11434", "ollama", "writer", "30m", 120, true, Backends: [18, -2])
            ];
            PromptEnhanceEndpoints.ParentBackendId = id => id switch
            {
                -1 => 18,
                -3 => -1,
                -2 => 0,
                -4 => -5,
                -5 => -4,
                _ => null
            };
            Assert.That(PromptEnhanceEndpoints.ForBackend(-1).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "preferred", "alternate" }));
            Assert.That(PromptEnhanceEndpoints.UnreachableMessage(-1), Is.EqualTo("Can't enhance: laptop Ollama is unavailable"));
            Assert.That(PromptEnhanceEndpoints.ForBackend(-3).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "preferred", "alternate" }));
            Assert.That(PromptEnhanceEndpoints.ForBackend(-2).ConvertAll(endpoint => endpoint.ID), Is.EqualTo(new[] { "preferred", "alternate" }));
            Assert.That(PromptEnhanceEndpoints.ForBackend(-4), Is.Empty);
            Assert.That(PromptEnhanceEndpoints.UnreachableMessage(-4), Is.EqualTo("Can't enhance: backend -4 Ollama is unavailable"));
            Assert.That(PromptEnhanceEndpoints.ForBackend(-9), Is.Empty);
            Assert.That(PromptEnhanceEndpoints.UnreachableMessage(-9), Is.EqualTo("Can't enhance: backend -9 Ollama is unavailable"));
        }
        finally
        {
            PromptEnhanceEndpoints.Endpoints = prior;
            PromptEnhanceEndpoints.ResetParentBackendId();
        }
    }

    /// <summary>Ollama <c>options.num_ctx</c> is sent only when the request sets one. A null value leaves the key out
    /// so Ollama keeps its own default, and the other options stay.</summary>
    [Test]
    public void BuildOllamaBody_NumCtx_PresentOnlyWhenSet()
    {
        PromptEnhanceRequest withCtx = new("http://127.0.0.1:11434", "ollama", "writer", "5m", 120, "system", "user", null, 8192);
        JObject withBody = PromptEnhanceClient.BuildOllamaBody(withCtx);
        Assert.That(withBody["options"]?.Value<int?>("num_ctx"), Is.EqualTo(8192));
        Assert.That(withBody["options"]?.Value<int?>("num_predict"), Is.EqualTo(2048));
        PromptEnhanceRequest withoutCtx = new("http://127.0.0.1:11434", "ollama", "writer", "5m", 120, "system", "user");
        JObject withoutBody = PromptEnhanceClient.BuildOllamaBody(withoutCtx);
        Assert.That(withoutBody["options"]?["num_ctx"], Is.Null);
        Assert.That(withoutBody["options"]?.Value<double>("temperature"), Is.EqualTo(0.7));
    }

    /// <summary>The writer seed defaults to the fixed one, and a reroll seed reaches the request body.</summary>
    [Test]
    public void BuildOllamaBody_Seed_DefaultsAndOverrides()
    {
        PromptEnhanceRequest normal = new("http://127.0.0.1:11434", "ollama", "writer", "5m", 120, "system", "user");
        Assert.That(PromptEnhanceClient.BuildOllamaBody(normal)["options"]?.Value<int>("seed"), Is.EqualTo(PromptEnhanceClient.DefaultSeed));
        PromptEnhanceRequest reroll = new("http://127.0.0.1:11434", "ollama", "writer", "5m", 120, "system", "user", null, null, 4242);
        Assert.That(PromptEnhanceClient.BuildOllamaBody(reroll)["options"]?.Value<int>("seed"), Is.EqualTo(4242));
    }

    /// <summary>Krea 2 and the Krea 2 reference profile use the Krea directives. Other profiles keep the shared
    /// ones. Shared directives still name the boilerplate ban. Krea uses the narrower quality-padding ban.
    /// Krea Expand and Full ask for an 80 to 180 word paragraph, triggers at the front, and the new clause
    /// order. A short typography or object sentence is still short for both. Adding only a shot size is not
    /// enough, and both must reach about 80 words. Already detailed means most clauses are present, or the
    /// request is already around 80 words. Krea Faithful has no 80-word floor.</summary>
    [Test]
    public void ApplyStrength_Full_Krea2UsesItsOwnDirective()
    {
        string krea = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "full", false, out string effective, out _, "krea-2");
        Assert.That(krea, Is.EqualTo($"{PromptEnhanceClient.KreaFullDirective}a cat"));
        Assert.That(krea, Does.Not.Contain("Do not name an art style"));
        Assert.That(effective, Is.EqualTo("full"));
        string kreaReference = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "full", false, out _, out _, "krea-2.reference");
        Assert.That(kreaReference, Is.EqualTo($"{PromptEnhanceClient.KreaFullDirective}a cat"));
        string other = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "full", false, out _, out _, "anima");
        Assert.That(other, Is.EqualTo($"{PromptEnhanceClient.FullDirective}a cat"));
        Assert.That(PromptEnhanceClient.FullDirectiveFor("krea-2.reference"), Is.EqualTo(PromptEnhanceClient.KreaFullDirective));
        Assert.That(PromptEnhanceClient.FullDirectiveFor("anima"), Is.EqualTo(PromptEnhanceClient.FullDirective));
        string kreaExpand = PromptEnhanceClient.ApplyStrength("a cat", "a cat", "expand", false, out _, out _, "krea-2");
        Assert.That(kreaExpand, Is.EqualTo($"{PromptEnhanceClient.KreaExpandDirective}a cat"));
        Assert.That(PromptEnhanceClient.ExpandDirectiveFor("krea-2.reference"), Is.EqualTo(PromptEnhanceClient.KreaExpandDirective));
        Assert.That(PromptEnhanceClient.ExpandDirectiveFor("anima"), Is.EqualTo(PromptEnhanceClient.ExpandDirective));
        Assert.That(PromptEnhanceClient.FaithfulDirectiveFor("krea-2"), Is.EqualTo(PromptEnhanceClient.KreaFaithfulDirective));
        Assert.That(PromptEnhanceClient.FaithfulDirectiveFor("krea-2.reference"), Is.EqualTo(PromptEnhanceClient.KreaFaithfulDirective));
        Assert.That(PromptEnhanceClient.FaithfulDirectiveFor("Krea-2.Reference"), Is.EqualTo(PromptEnhanceClient.KreaFaithfulDirective));
        Assert.That(PromptEnhanceClient.FaithfulDirectiveFor("anima"), Is.EqualTo(PromptEnhanceClient.FaithfulDirective));
        Assert.That(PromptEnhanceClient.FaithfulDirective, Does.Contain("boilerplate"));
        Assert.That(PromptEnhanceClient.ExpandDirective, Does.Contain("boilerplate"));
        Assert.That(PromptEnhanceClient.FullDirective, Does.Contain("boilerplate"));
        string order = "Keep any LoRA or artist trigger words the user already wrote at the very front. Then, when a part is present or you are adding it, use this order: medium and shot (for a stylized or illustration request, name the medium or style here); subject and appearance; pose, action, or expression; clothing and materials; setting and layout; lighting quality and direction; then camera (angle, lens, depth of field, grain) only if it matters for the shot.";
        string ban = "Do not add empty quality padding the user did not write, including masterpiece, best quality, 8k, 4k, ultra HD, ultra detailed, highly detailed, hyperrealistic, high contrast, and close cousins. Words such as cinematic, photorealistic, bokeh, or dramatic lighting are allowed only when they describe a real look, light, or optic, not as boosters.";
        string brand = "Never name a camera body or lens brand (no brand names such as Canon, Sony, Nikon, Leica, Hasselblad, Zeiss, Sigma, etc.).";
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain("empty quality padding"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("empty quality padding"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("empty quality padding"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain(ban));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain(ban));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain(ban));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain(brand));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain(brand));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain(brand));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("masterpiece"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("best quality"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("8k"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("masterpiece"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.StartWith("Mode: expand\n\n"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.EndWith("Request: "));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.EndWith("Request: "));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.StartWith("Mode: rewrite\n\n"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain("Only fix grammar"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain("only add a missing medium, light, or shot size"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Contain("Keep any LoRA or artist trigger words the user already wrote at the very front"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("one natural-language paragraph of about 80 to 180 words"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("one natural-language paragraph of about 80 to 180 words"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Not.Contain("40 to 120"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Not.Contain("40 to 120"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain(order));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain(order));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("use this order: medium and shot"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("use this order: medium and shot"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.EndWith("Request: "));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("must still reach about 80 words"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("must still reach about 80 words"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("not past about 180"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("not past about 180"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("A short complete sentence is not already detailed"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("A short complete sentence is not already detailed"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("Already detailed means the request already has most of those clauses, or is already around 80 words or more"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("Already detailed means the request already has most of those clauses, or is already around 80 words or more"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("ordinary implied visible facts"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("Adding only a missing medium or shot size is not enough for a short request"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("Adding only a missing medium or shot size is not enough for a short request"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("A short typography sentence, such as words painted on glass, or a short object sentence is still short and must still reach about 80 words"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("A short typography sentence, such as words painted on glass, or a short object sentence is still short and must still reach about 80 words"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("Fill setting and lighting first"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("Fill setting and lighting first"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Not.Contain("Keep going through lighting, camera, and setting"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Not.Contain("Keep going through lighting, camera, and setting"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("Never pad does not mean stop after a shot size or at about 16 words"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("Never pad does not mean stop after a shot size or at about 16 words"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Contain("shallow depth of field"));
        Assert.That(PromptEnhanceClient.KreaFullDirective, Does.Contain("film grain or Portra"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("reach about 80 words"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("80 to 180"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("reach about 40 words"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("40 to 120"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("not enough for a short request"));
        Assert.That(PromptEnhanceClient.KreaFaithfulDirective, Does.Not.Contain("short typography"));
        Assert.That(PromptEnhanceClient.ExpandDirective, Does.Not.Contain("short complete sentence"));
        Assert.That(PromptEnhanceClient.ExpandDirective, Does.Not.Contain("short typography"));
        Assert.That(PromptEnhanceClient.FullDirective, Does.Not.Contain("short typography"));
        Assert.That(PromptEnhanceClient.FaithfulDirective, Does.Not.Contain("short typography"));
        Assert.That(PromptEnhanceClient.FaithfulDirective, Does.Contain("nearly verbatim"));
        Assert.That(PromptEnhanceClient.FaithfulDirective, Does.Not.Contain("missing medium"));
        Assert.That(PromptEnhanceClient.ExpandDirective, Does.Contain("1.5 times"));
        Assert.That(PromptEnhanceClient.KreaExpandDirective, Does.Not.Contain("1.5 times"));
    }

    /// <summary>The Krea profile assets use the 80 to 180 word length and the trigger-first clause order,
    /// and no longer ask for 40 to 120 words.</summary>
    [Test]
    public void KreaProfileAssets_UseTunedLengthAndOrder()
    {
        string order = "use this order: medium and shot (for a stylized or illustration request, name the medium or style here)";
        string[] names = ["krea-2.system.md", "krea-2.reference.system.md"];
        for (int i = 0; i < names.Length; i++)
        {
            string text = ReadPromptEnhanceProfile(names[i]);
            Assert.That(text, Does.Contain("about 80 to 180 words"), names[i]);
            Assert.That(text, Does.Contain("not past about 180"), names[i]);
            Assert.That(text, Does.Contain(order), names[i]);
            Assert.That(text, Does.Contain("Keep any LoRA or artist trigger words the user already wrote at the very front"), names[i]);
            Assert.That(text, Does.Not.Contain("40 to 120"), names[i]);
        }
    }

    /// <summary>Ideogram 4.6 resolves from its class id and from its compat class id.</summary>
    [Test]
    public void IdeogramClassAndCompat_ResolveProfile()
    {
        PromptEnhanceProfiles.Register(new("ideogram-4", "Ideogram 4.6", "Ideogram-4.6", "json system"));
        T2IModel byClass = MakeModel("ideo/checkpoint.safetensors", "ideogram-4", "ideogram-4");
        PromptEnhanceProfile resolvedClass = PromptEnhanceProfiles.Resolve(byClass, null, out string reasonClass);
        Assert.That(reasonClass, Is.Null);
        Assert.That(resolvedClass.ID, Is.EqualTo("ideogram-4"));
        T2IModel byCompat = MakeModel("ideo/other.safetensors", "unmapped-class", "ideogram-4");
        PromptEnhanceProfile resolvedCompat = PromptEnhanceProfiles.Resolve(byCompat, null, out string reasonCompat);
        Assert.That(reasonCompat, Is.Null);
        Assert.That(resolvedCompat.ID, Is.EqualTo("ideogram-4"));
    }

    /// <summary>Blank and unknown caption styles stay on the JSON asset. Prose swaps assets.
    /// Prose edit uses the generic appendix instead of the JSON edit file.</summary>
    [Test]
    public void IdeogramCaptionStyle_SelectsAsset()
    {
        PromptEnhanceProfiles.Register(new("ideogram-4", "Ideogram 4.6", "Ideogram-4.6", "JSON"));
        PromptEnhanceProfiles.Register(new("ideogram-4.prose", "Ideogram 4.6 prose", "Ideogram-4.6", "PROSE"));
        PromptEnhanceProfiles.Register(new("ideogram-4.edit", "Ideogram 4.6 edit", "Ideogram-4.6", "EDIT", true));
        PromptEnhanceProfile resolved = PromptEnhanceProfiles.Resolve(MakeModel("ideo/checkpoint.safetensors", "ideogram-4", "ideogram-4"), null, out _);
        Assert.That(PromptEnhanceProfiles.NormalizeCaptionStyle(""), Is.EqualTo(PromptEnhanceProfiles.DefaultCaptionStyle));
        Assert.That(PromptEnhanceProfiles.NormalizeCaptionStyle("nope"), Is.EqualTo("json"));
        Assert.That(PromptEnhanceProfiles.DefaultCaptionStyle, Is.EqualTo("json"));
        PromptEnhanceProfile json = PromptEnhanceProfiles.ApplyResolvedStyle(resolved, "t2i", "", out string jsonStyle);
        Assert.That(jsonStyle, Is.EqualTo("json"));
        Assert.That(json.ID, Is.EqualTo("ideogram-4"));
        Assert.That(json.Text, Is.EqualTo("JSON"));
        PromptEnhanceProfile prose = PromptEnhanceProfiles.ApplyResolvedStyle(resolved, "t2i", "prose", out string proseStyle);
        Assert.That(proseStyle, Is.EqualTo("prose"));
        Assert.That(prose.ID, Is.EqualTo("ideogram-4.prose"));
        Assert.That(prose.IsEdit, Is.False);
        PromptEnhanceProfile editJson = PromptEnhanceProfiles.ApplyResolvedStyle(resolved, "edit", "json", out _);
        Assert.That(editJson.ID, Is.EqualTo("ideogram-4.edit"));
        Assert.That(editJson.IsEdit, Is.True);
        PromptEnhanceProfile editProse = PromptEnhanceProfiles.ApplyResolvedStyle(resolved, "edit", "prose", out _);
        Assert.That(editProse.ID, Is.EqualTo("ideogram-4.prose"));
        Assert.That(editProse.IsEdit, Is.True);
        Assert.That(editProse.Text, Does.Contain("PROSE"));
        Assert.That(editProse.Text, Does.Contain("Edit mode"));
        Assert.That(PromptEnhanceProfiles.IsIdeogramJsonAsset(editJson), Is.True);
        Assert.That(PromptEnhanceProfiles.IsIdeogramJsonAsset(editProse), Is.False);
    }

    /// <summary>Both Ideogram edit styles give the writer all four prompt images in generation order.</summary>
    [TestCase("ideogram-4.edit")]
    [TestCase("ideogram-4.prose")]
    public void IdeogramEditImages_SkipFramesBeforeTheReferenceCap(string profileId)
    {
        string[] images = ["init", "end", "one", "two", "three", "four"];
        string[] selected = PromptEnhanceAPI.SelectReferenceImages(profileId, "edit", images, "init,end,picture,picture,picture,picture");
        Assert.That(selected, Is.EqualTo(new[] { "one", "two", "three", "four" }));
    }

    /// <summary>Auto keeps edit mode for a frame-only request. The writer gets no references.</summary>
    [Test]
    public void IdeogramEditImages_FrameOnlyKeepsEditMode()
    {
        PromptEnhanceProfile profile = new("ideogram-4", "Ideogram 4.6", "Ideogram-4.6", "json system");
        string resolvedMode = PromptEnhanceProfiles.ResolveWriteModeForProfile(profile, "auto", "edit", true);
        Assert.That(resolvedMode, Is.EqualTo("edit"));
        Assert.That(PromptEnhanceAPI.SelectReferenceImages(profile.ID, resolvedMode, ["init"], "init"), Is.Empty);
    }

    /// <summary>Omitted or unrecognized roles preserve the legacy image list.</summary>
    [TestCase("")]
    [TestCase("init")]
    [TestCase("init,unknown")]
    public void IdeogramEditImages_RequireMatchingRoles(string roles)
    {
        string[] images = ["init", "one"];
        Assert.That(PromptEnhanceAPI.SelectReferenceImages("ideogram-4.edit", "edit", images, roles), Is.SameAs(images));
    }

    /// <summary>Other image profiles keep the same four candidates sent by older clients.</summary>
    [TestCase("flux2-klein-9b.edit")]
    [TestCase("krea-2.reference")]
    [TestCase("qwen-image.edit")]
    [TestCase("qwen-image-2.1.edit")]
    public void OtherEditImages_KeepFrameOrderAndCap(string profileId)
    {
        string[] images = ["init", "end", "one", "two", "three", "four"];
        string[] selected = PromptEnhanceAPI.SelectReferenceImages(profileId, "edit", images, "init,end,picture,picture,picture,picture");
        Assert.That(selected, Is.EqualTo(new[] { "init", "end", "one", "two" }));
    }

    /// <summary>H3 uses its own video role field, so its incoming images keep their original order.</summary>
    [Test]
    public void H3VideoImages_KeepExistingCandidates()
    {
        string[] images = ["init", "end", "one", "two"];
        Assert.That(PromptEnhanceAPI.SelectReferenceImages("minimax-h3", "t2i", images, ""), Is.SameAs(images));
    }

    /// <summary>The header preserves attachment numbering and the directed prompt when dimensions are missing.</summary>
    [Test]
    public void IdeogramEditUserMessage_OrdersAndReducesReadableRatios()
    {
        string directed = "Mode: rewrite\n\n  Replace the sign.\n";
        (uint Width, uint Height)[] originalSizes = [(30, 20), (0, 20), (20, 0), (20, 30)];
        string expected = "REFERENCE IMAGE ASPECT RATIOS:\n  image 1: 3:2\n  image 4: 2:3\nImage 1 is the image being edited.\n\nUSER PROMPT:\n" + directed;
        Assert.That(PromptEnhanceClient.BuildIdeogramEditUserMessage(directed, originalSizes), Is.EqualTo(expected));
    }

    /// <summary>Ratios at or beyond each supported boundary emit that boundary.</summary>
    [TestCase(72u, 10u, "6:1")]
    [TestCase(60u, 10u, "6:1")]
    [TestCase(10u, 60u, "1:6")]
    [TestCase(10u, 72u, "1:6")]
    public void IdeogramEditUserMessage_ClampsRatios(uint width, uint height, string ratio)
    {
        string expected = $"REFERENCE IMAGE ASPECT RATIOS:\n  image 1: {ratio}\nImage 1 is the image being edited.\n\nUSER PROMPT:\nReplace the sign.";
        Assert.That(PromptEnhanceClient.BuildIdeogramEditUserMessage("Replace the sign.", [(width, height)]), Is.EqualTo(expected));
    }

    /// <summary>The ratio uses the original dimensions while the encoded attachment and digest stay the same.</summary>
    [Test]
    public void IdeogramEditUserMessage_UsesOriginalDecodedDimensions()
    {
        using MagickImage image = new(MagickColors.Black, 1000, 501);
        string source = Convert.ToBase64String(image.ToByteArray(MagickFormat.Png));
        string[] raw = ["not base64", source];
        List<string> images = PromptEnhanceClient.PrepareReferenceImages(null, raw, out string digest, out List<(uint Width, uint Height)> originalSizes);
        List<string> standardImages = PromptEnhanceClient.PrepareReferenceImages(null, raw, out string standardDigest);
        Assert.That(images, Has.Count.EqualTo(1));
        Assert.That(images, Is.EqualTo(standardImages));
        Assert.That(digest, Is.EqualTo(standardDigest));
        MagickImageInfo jpeg = new();
        jpeg.Read(Convert.FromBase64String(images[0]));
        Assert.That((jpeg.Width, jpeg.Height), Is.EqualTo((768u, 385u)));
        string expected = "REFERENCE IMAGE ASPECT RATIOS:\n  image 1: 1000:501\nImage 1 is the image being edited.\n\nUSER PROMPT:\nReplace the sign.";
        Assert.That(PromptEnhanceClient.BuildIdeogramEditUserMessage("Replace the sign.", originalSizes), Is.EqualTo(expected));
    }

    /// <summary>The Ideogram edit profile states the numbered-reference and caption rules and shows valid JSON.</summary>
    [Test]
    public void IdeogramEditProfile_UsesOfficialCaptionConventions()
    {
        string profile = ReadPromptEnhanceProfile("ideogram-4.edit.system.md");
        Assert.That(profile, Does.Contain("image 1 is the image being edited"));
        Assert.That(profile, Does.Contain("Later images supply requested details"));
        Assert.That(profile, Does.Contain("Name each reference only as \"image 1\", \"image 2\", and so on in attachment order"));
        Assert.That(profile, Does.Contain("name its numbered source"));
        Assert.That(profile, Does.Contain("Never use `_same` types or a \"Keep ...\" statement in a change list"));
        Assert.That(profile, Does.Contain("Copy visible text exactly, including spelling and case"));
        Assert.That(profile, Does.Contain("double quotation marks escaped as `\\\"`"));
        string example = Array.Find(profile.Split('\n'), line => line.StartsWith("{\"instruction_caption\":"))?.TrimEnd('\r');
        Assert.That(example, Is.Not.Null);
        string canonical = PromptEnhanceClient.CanonicalizeIdeogramJson(example, true);
        Assert.That(canonical, Is.EqualTo(example));
        JObject caption = (JObject)JObject.Parse(canonical)["instruction_caption"];
        Assert.That(caption["style_change_instructions"], Is.Empty);
        Assert.That(caption["style_that_stay_the_same"][0].Value<string>("type"), Is.EqualTo("style_reference"));
        Assert.That(caption["content_change_instructions"][0].Value<string>("desc"), Does.Contain("\"NORTH GATE\""));
    }

    /// <summary>JSON captions drop aspect ratio and bbox, keep key order, keep an em dash inside a string,
    /// and accept a fence. Tags are prepended outside the object. Unparseable text fails open.</summary>
    [Test]
    public void IdeogramJson_CanonicalizesAndPrependsTags()
    {
        string raw = "```json\n{\"aspect_ratio\":\"16:9\",\"high_level_description\":\"A café.\",\"compositional_deconstruction\":{\"elements\":[{\"desc\":\"Orange cat — seated.\",\"bbox\":[0,1,2,3],\"type\":\"obj\",\"color_palette\":\"#ff00aa\"},{\"type\":\"text\",\"text\":\"Café\",\"desc\":\"Sign\"}],\"background\":\"A room.\"}}\n```";
        string json = PromptEnhanceClient.CanonicalizeIdeogramJson(raw, false);
        Assert.That(json, Is.Not.Null);
        Assert.That(json, Does.StartWith("{\"high_level_description\":"));
        Assert.That(json, Does.Not.Contain("aspect_ratio"));
        Assert.That(json, Does.Not.Contain("bbox"));
        Assert.That(json, Does.Contain("\"background\":\"A room.\""));
        Assert.That(json.IndexOf("\"background\""), Is.LessThan(json.IndexOf("\"elements\"")));
        Assert.That(json, Does.Contain("\"type\":\"obj\",\"desc\":\"Orange cat — seated.\",\"color_palette\":\"#FF00AA\""));
        Assert.That(json, Does.Contain("\"type\":\"text\",\"text\":\"Café\",\"desc\":\"Sign\""));
        Assert.That(json, Does.Contain("—"));
        string tagged = PromptEnhanceClient.PrependIdeogramTokens(json, ["<lora:name:1>", "__wild__"]);
        Assert.That(tagged, Is.EqualTo("<lora:name:1> __wild__ " + json));
        Assert.That(tagged.IndexOf('{'), Is.GreaterThan(tagged.IndexOf("<lora:name:1>")));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("not json", false), Is.Null);
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("{", false), Is.Null);
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("{\"positive_prompt\":\"hello\"}", false), Is.Null);
    }

    /// <summary>A canonical text-to-image caption used in the writer reply cases below.</summary>
    private const string IdeogramTestCaption = """{"high_level_description":"A toy boat.","compositional_deconstruction":{"background":"","elements":[]}}""";

    /// <summary>Finds the caption through common writer preambles and container shapes.</summary>
    [TestCase("Here is the caption:\n```json\n$caption\n```\nDone.")]
    [TestCase("{\"aspect_ratio\":\"1:1\",\"prompt\":\"A toy boat.\"}\n$caption")]
    [TestCase("{rough draft {\n$caption")]
    [TestCase("{\"draft\":}\n$caption")]
    [TestCase("<think>{\"high_level_description\":\"Discard this draft.\"} {</think>\n$caption")]
    [TestCase("{\"instruction_caption\":{}}\n{\"high_level_description\":null}\n$caption")]
    [TestCase("{\"output\":{\"caption\":$caption}}")]
    [TestCase("[{\"aspect_ratio\":\"1:1\"},$caption]")]
    [TestCase("{\"output\":[$caption]}")]
    public void IdeogramJson_FindsUsableCaption(string reply)
    {
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(reply.Replace("$caption", IdeogramTestCaption), false), Is.EqualTo(IdeogramTestCaption));
    }

    /// <summary>Decodes strings that wrap JSON, including strings within other containers.</summary>
    [Test]
    public void IdeogramJson_DecodesStringWrappers()
    {
        string encoded = new JValue(IdeogramTestCaption).ToString(Newtonsoft.Json.Formatting.None);
        string fenced = new JValue("```json\n" + IdeogramTestCaption + "\n```").ToString(Newtonsoft.Json.Formatting.None);
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("Caption: " + encoded, false), Is.EqualTo(IdeogramTestCaption));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("{\"output\":" + encoded + "}", false), Is.EqualTo(IdeogramTestCaption));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(fenced, false), Is.EqualTo(IdeogramTestCaption));
    }

    /// <summary>Accepts either caption shape and prefers the requested shape if both are present.</summary>
    [Test]
    public void IdeogramJson_AcceptsOtherModeAndPrefersRequestedMode()
    {
        string rawEdit = """{"instruction_caption":{"high_level_instruction":"Add a sail."},"content_change_instructions":["Add a red sail."]}""";
        string edit = """{"instruction_caption":{"high_level_instruction":"Add a sail.","content_change_instructions":[{"type":"obj","desc":"Add a red sail."}],"content_that_stay_the_same":[],"style_change_instructions":[],"style_that_stay_the_same":[]}}""";
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(rawEdit, false), Is.EqualTo(edit));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(IdeogramTestCaption, true), Is.EqualTo(IdeogramTestCaption));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("""{"high_level_instruction":"Add a sail.","content_change_instructions":["Add a red sail."]}""", false), Is.EqualTo(edit));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(rawEdit + "\n" + IdeogramTestCaption, false), Is.EqualTo(IdeogramTestCaption));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson("[" + IdeogramTestCaption + "," + rawEdit + "]", true), Is.EqualTo(edit));
    }

    /// <summary>Repairs unambiguous syntax and preserves text inside quoted strings.</summary>
    [TestCase("""{"high_level_description":"A toy boat.",}""", "A toy boat.")]
    [TestCase("""{“high_level_description”:“A toy boat.”}""", "A toy boat.")]
    [TestCase("{\"high_level_description\":\"Line one\nLine two\"}", "Line one\nLine two")]
    [TestCase("""{“high_level_description”:"A sign reading “PORT” with a {star} and \"SEA\"."}""", "A sign reading “PORT” with a {star} and \"SEA\".")]
    [TestCase("""{"high_level_description":"<think>A toy boat.</think>"}""", "<think>A toy boat.</think>")]
    [TestCase("""{"high_level_description":"2026-12-22T00:00:00Z"}""", "2026-12-22T00:00:00Z")]
    public void IdeogramJson_RepairsSyntaxWithoutChangingCaptionText(string reply, string description)
    {
        string canonical = PromptEnhanceClient.CanonicalizeIdeogramJson(reply, false);
        Assert.That(canonical, Is.Not.Null);
        string expected = new JValue(description).ToString(Newtonsoft.Json.Formatting.None);
        Assert.That(canonical, Does.StartWith("{\"high_level_description\":" + expected + ","));
    }

    /// <summary>Fails open for an internal brief, reasoning alone, or a malformed or unrelated reply.</summary>
    [TestCase("{\"aspect_ratio\":\"1:1\",\"prompt\":\"A toy boat.\"}")]
    [TestCase("<think>$caption</think>")]
    [TestCase("<think>$caption")]
    [TestCase("""{"high_level_description":"A toy boat." """)]
    [TestCase("""{"output":"Here is an example: {\"high_level_description\":\"Ignore this.\"}"}""")]
    [TestCase("""{"instruction_caption":{"unrelated":"A toy boat."}}""")]
    [TestCase("""{"instruction_caption":{"content_change_instructions":"Add a sail."}}""")]
    [TestCase("""{“high_level_description”:“A sign reading “PORT”.”}""")]
    public void IdeogramJson_RejectsUnusableReply(string reply)
    {
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(reply.Replace("$caption", IdeogramTestCaption), false), Is.Null);
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(reply.Replace("$caption", IdeogramTestCaption), true), Is.Null);
    }

    /// <summary>Edit captions preserve instruction types, drop extraneous fields, and restore the exact key order.</summary>
    [Test]
    public void IdeogramEditJson_CanonicalizesModernInstructionTypes()
    {
        string raw = """
            {
                "target_canvas": "1:1",
                "instruction_caption": {
                    "style_that_stay_the_same": [{"desc":"Keep the lighting.","type":"style_reference","bbox":[1]}],
                    "high_level_instruction": "Make the hat red and widen the frame.",
                    "style_change_instructions": [{"desc":"Change blue to red.","type":"color_palette","color_palette":"#ff0033"}],
                    "content_change_instructions": [{"desc":"The hat becomes red.","type":"object_reference:object_modify"},{"desc":"Widen the frame.","type":"aspect_ratio_changes"}],
                    "content_that_stay_the_same": [{"desc":"Keep the person.","type":"character_reference:character_same"}]
                }
            }
            """;
        string expected = """{"instruction_caption":{"high_level_instruction":"Make the hat red and widen the frame.","content_change_instructions":[{"type":"object_reference:object_modify","desc":"The hat becomes red."},{"type":"aspect_ratio_changes","desc":"Widen the frame."}],"content_that_stay_the_same":[{"type":"character_reference:character_same","desc":"Keep the person."}],"style_change_instructions":[{"type":"color_palette","desc":"Change blue to red."}],"style_that_stay_the_same":[{"type":"style_reference","desc":"Keep the lighting."}]}}""";
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(raw, true), Is.EqualTo(expected));
    }

    /// <summary>The final edit caption preserves streamed lists, including encoded arrays, before a notes line.</summary>
    [TestCase(false)]
    [TestCase(true)]
    public async Task IdeogramEditJson_StreamWithNotesPreservesInstructions(bool encodeLists)
    {
        string caption = """{"instruction_caption":{"high_level_instruction":"Change the background of image 1 to a sunny beach.","content_change_instructions":[{"type":"background_variation","desc":"Replace the plain studio backdrop with a beach."}],"content_that_stay_the_same":[{"type":"object_reference:object_same","desc":"Keep the toy boat from image 1."},{"type":"object_reference:object_same","desc":"Maintain the framing of image 1."}],"style_change_instructions":[],"style_that_stay_the_same":[{"type":"style_reference","desc":"Keep the snapshot style of image 1."}]}}""";
        string streamed = caption;
        if (encodeLists)
        {
            JObject root = JObject.Parse(caption);
            foreach (JProperty property in ((JObject)root["instruction_caption"]).Properties())
            {
                if (property.Value is JArray array)
                {
                    property.Value = array.ToString(Newtonsoft.Json.Formatting.None);
                }
            }
            streamed = root.ToString(Newtonsoft.Json.Formatting.None);
        }
        string notesLine = "NOTES: image 2 is not referenced in the edit.";
        string[] deltas = [streamed[..100], streamed[100..], "\r\n", notesLine];
        string[] frames = Array.ConvertAll(deltas, delta => new JObject() { ["message"] = new JObject() { ["content"] = delta } }.ToString(Newtonsoft.Json.Formatting.None));
        using StreamReader reader = new(new MemoryStream(Encoding.UTF8.GetBytes(string.Join('\n', frames) + "\n{\"done\":true}")));
        List<string> chunks = [];

        string reply = await PromptEnhanceClient.ReadReplyStream(reader, true, chunks.Add, CancellationToken.None);
        (string promptPart, string notes) = PromptEnhanceClient.ExtractNotes(reply);

        Assert.That(reply, Is.EqualTo(string.Concat(chunks)));
        Assert.That(notes, Is.EqualTo(notesLine));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(promptPart, true), Is.EqualTo(caption));
    }

    /// <summary>Preserves sibling lists from the writer's reply and keeps the result stable on cache retrieval.</summary>
    [Test]
    public void IdeogramEditJson_RecoversSiblingListsFromRawReply()
    {
        string reply = """
            {"instruction_caption":{"high_level_instruction":"Change the background in image 1 to a sunny beach."},"content_change_instructions":[{"type":"background_variation","desc":"Replace the indoor room, corkboard wall, and tiled floor from image 1 with a sunny beach scene featuring sand and sky."}],"content_that_stay_the_same":[{"type":"object_reference:object_same","desc":"Keep the woman's pose, body, face, and headphones from image 1."},{"type":"object_reference:object_same","desc":"Keep her holding the phone in the same position."}],"style_change_instructions":[],"style_that_stay_the_same":[{"type":"style_reference","desc":"Keep the casual snapshot look of image 1."}]}}
            NOTES: The request references image 2, but no specific changes were requested for it.
            """;
        string expected = """{"instruction_caption":{"high_level_instruction":"Change the background in image 1 to a sunny beach.","content_change_instructions":[{"type":"background_variation","desc":"Replace the indoor room, corkboard wall, and tiled floor from image 1 with a sunny beach scene featuring sand and sky."}],"content_that_stay_the_same":[{"type":"object_reference:object_same","desc":"Keep the woman's pose, body, face, and headphones from image 1."},{"type":"object_reference:object_same","desc":"Keep her holding the phone in the same position."}],"style_change_instructions":[],"style_that_stay_the_same":[{"type":"style_reference","desc":"Keep the casual snapshot look of image 1."}]}}""";

        (string promptPart, string notes) = PromptEnhanceClient.ExtractNotes(reply);
        Assert.That(notes, Is.EqualTo("NOTES: The request references image 2, but no specific changes were requested for it."));
        string canonical = PromptEnhanceClient.CanonicalizeIdeogramJson(promptPart, true);
        Assert.That(canonical, Is.EqualTo(expected));
        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(canonical, true), Is.EqualTo(canonical));
    }

    /// <summary>Uses top-level fields only when the corresponding nested fields are missing.</summary>
    [Test]
    public void IdeogramEditJson_UsesNestedFieldsBeforeSiblingFields()
    {
        string reply = """
            {
                "instruction_caption": {
                    "content_change_instructions": [],
                    "content_that_stay_the_same": [{"desc":"Keep the framing.","type":"object_reference:object_same"}]
                },
                "high_level_instruction": "Match the lighting.",
                "content_change_instructions": [{"type":"object_add","desc":"Add a hat."}],
                "style_change_instructions": [{"type":"style_transfer","desc":"Match the soft daylight."}]
            }
            """;
        string expected = """{"instruction_caption":{"high_level_instruction":"Match the lighting.","content_change_instructions":[],"content_that_stay_the_same":[{"type":"object_reference:object_same","desc":"Keep the framing."}],"style_change_instructions":[{"type":"style_transfer","desc":"Match the soft daylight."}],"style_that_stay_the_same":[]}}""";

        Assert.That(PromptEnhanceClient.CanonicalizeIdeogramJson(reply, true), Is.EqualTo(expected));
    }

    /// <summary>Reads one Prompt Enhance profile asset by walking up from the test output directory.</summary>
    private static string ReadPromptEnhanceProfile(string fileName)
    {
        DirectoryInfo dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            string candidate = Path.Combine(dir.FullName, "src", "BuiltinExtensions", "PromptEnhance", "Assets", "profiles", fileName);
            if (File.Exists(candidate))
            {
                return File.ReadAllText(candidate);
            }
            dir = dir.Parent;
        }
        Assert.Fail($"Missing profile asset {fileName}");
        return "";
    }

    /// <summary>Endpoint defaults and overrides select the keep-alive sent in Ollama chat.</summary>
    [TestCase("ollama", "desktop", null, "0")]
    [TestCase("ollama", " DeSkToP ", null, "0")]
    [TestCase("ollama", "laptop", null, "5m")]
    [TestCase("ollama", "remote", null, "5m")]
    [TestCase("ollama", null, null, "5m")]
    [TestCase("ollama", "desktop", false, "5m")]
    [TestCase("ollama", "laptop", true, "0")]
    [TestCase("openai", "desktop", true, "5m")]
    public void Init_ResolvesEnhanceKeepAlive(string kind, string machine, bool? unloadAfter, string expected)
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        string previousDataDir = Program.DataDir;
        DirectoryInfo tempDir = Directory.CreateTempSubdirectory("swarmui-promptenhance-");
        Program.DataDir = tempDir.FullName;
        string configPath = PromptEnhanceEndpoints.ConfigPath;
        string configDir = Path.GetDirectoryName(configPath);
        try
        {
            JObject entry = new()
            {
                ["kind"] = kind,
                ["url"] = "http://127.0.0.1:11434",
                ["model"] = "writer",
                ["keep_alive"] = "30m"
            };
            if (machine is not null)
            {
                entry["machine"] = machine;
            }
            if (unloadAfter.HasValue)
            {
                entry["unload_after"] = unloadAfter.Value;
            }
            Directory.CreateDirectory(configDir);
            File.WriteAllText(configPath, new JObject { ["endpoints"] = new JArray(entry) }.ToString());
            PromptEnhanceEndpoints.Init();
            Assert.That(PromptEnhanceEndpoints.Endpoints.Count, Is.EqualTo(1));
            PromptEnhanceEndpoint endpoint = PromptEnhanceEndpoints.Endpoints[0];
            string keepAlive = PromptEnhanceClient.KeepAliveFor(endpoint);
            Assert.That(keepAlive, Is.EqualTo(expected));
            if (kind == "ollama")
            {
                PromptEnhanceRequest request = new(endpoint.Url, endpoint.Kind, endpoint.Model, keepAlive, endpoint.TimeoutSeconds, "system", "user");
                Assert.That(PromptEnhanceClient.BuildOllamaBody(request).Value<string>("keep_alive"), Is.EqualTo(expected));
            }
        }
        finally
        {
            Program.DataDir = previousDataDir;
            PromptEnhanceEndpoints.Endpoints = prior;
            if (Directory.Exists(configDir))
            {
                File.Delete(configPath);
                Directory.Delete(configDir);
            }
            tempDir.Delete();
        }
    }

    /// <summary>Endpoint config loads an optional integer <c>num_ctx</c>, and a missing key stays null.</summary>
    [Test]
    public void Init_LoadsOptionalNumCtx()
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        string tempDir = Path.Combine(Path.GetTempPath(), $"swarmui-promptenhance-endpoints-{Guid.NewGuid():N}");
        string previousDataDir = Program.DataDir;
        try
        {
            Directory.CreateDirectory($"{tempDir}/PromptEnhance");
            File.WriteAllText($"{tempDir}/PromptEnhance/endpoints.json", """
                {
                  "endpoints": [
                    {"id": "capped", "url": "http://127.0.0.1:11434", "kind": "ollama", "model": "writer", "num_ctx": 8192},
                    {"id": "plain", "url": "http://127.0.0.1:11435", "kind": "ollama", "model": "writer"}
                  ]
                }
                """);
            Program.DataDir = tempDir;
            PromptEnhanceEndpoints.Init();
            Assert.That(PromptEnhanceEndpoints.Endpoints.Count, Is.EqualTo(2));
            Assert.That(PromptEnhanceEndpoints.Endpoints[0].ID, Is.EqualTo("capped"));
            Assert.That(PromptEnhanceEndpoints.Endpoints[0].NumCtx, Is.EqualTo(8192));
            Assert.That(PromptEnhanceEndpoints.Endpoints[1].NumCtx, Is.Null);
            Assert.That(PromptEnhanceEndpoints.Endpoints[0].Label, Is.Null);
        }
        finally
        {
            Program.DataDir = previousDataDir;
            PromptEnhanceEndpoints.Endpoints = prior;
            try
            {
                Directory.Delete(tempDir, true);
            }
            catch (Exception)
            {
                // Best-effort - a stray open handle on a throwaway temp dir is not worth failing the test over.
            }
        }
    }

    /// <summary>A <c>label</c> in the endpoint file is loaded, an unknown field is ignored, and status returns the label.</summary>
    [Test]
    public void Init_LoadsLabelOntoStatus()
    {
        List<PromptEnhanceEndpoint> prior = PromptEnhanceEndpoints.Endpoints;
        string tempDir = Path.Combine(Path.GetTempPath(), $"swarmui-promptenhance-label-{Guid.NewGuid():N}");
        string previousDataDir = Program.DataDir;
        try
        {
            Directory.CreateDirectory($"{tempDir}/PromptEnhance");
            File.WriteAllText($"{tempDir}/PromptEnhance/endpoints.json", """
                {
                  "endpoints": [
                    {"id": "orca-27b", "url": "http://127.0.0.1:11434", "kind": "ollama", "model": "orca", "label": " Orca 27B ", "enabled": true, "backends": [0], "unused_field": "ignored"},
                    {"id": "remote", "url": "http://192.0.2.10:11434", "kind": "ollama", "model": "other", "enabled": true, "backends": [18, -2], "machine": "laptop"}
                  ]
                }
                """);
            Program.DataDir = tempDir;
            PromptEnhanceEndpoints.Init();
            Assert.That(PromptEnhanceEndpoints.Endpoints.Count, Is.EqualTo(2));
            Assert.That(PromptEnhanceEndpoints.Endpoints[0].Label, Is.EqualTo("Orca 27B"));
            Assert.That(PromptEnhanceEndpoints.Endpoints[1].Label, Is.Null);
            JObject status = PromptEnhanceAPI.ListPromptEnhanceStatus(null, "", "", "auto", "").GetAwaiter().GetResult();
            JArray rows = (JArray)status["endpoints"];
            Assert.That(rows.Count, Is.EqualTo(1));
            Assert.That(rows[0].Value<string>("id"), Is.EqualTo("orca-27b"));
            Assert.That(rows[0].Value<string>("label"), Is.EqualTo("Orca 27B"));
            JObject remoteStatus = PromptEnhanceAPI.ListPromptEnhanceStatus(null, "", exactbackendid: "-2").GetAwaiter().GetResult();
            JArray remoteRows = (JArray)remoteStatus["endpoints"];
            Assert.That(remoteRows.Count, Is.EqualTo(1));
            Assert.That(remoteRows[0].Value<string>("id"), Is.EqualTo("remote"));
            Assert.That(remoteRows[0].Value<string>("label"), Is.EqualTo(""));
        }
        finally
        {
            Program.DataDir = previousDataDir;
            PromptEnhanceEndpoints.Endpoints = prior;
            try
            {
                Directory.Delete(tempDir, true);
            }
            catch (Exception)
            {
                // Best-effort - a stray open handle on a throwaway temp dir is not worth failing the test over.
            }
        }
    }

    #endregion
}
