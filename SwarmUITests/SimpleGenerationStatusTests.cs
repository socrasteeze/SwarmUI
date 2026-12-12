using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using NUnit.Framework;
using SwarmUI.Accounts;
using SwarmUI.Builtin_MobileEnhancementsExtension;
using SwarmUI.Text2Image;

namespace SwarmUITests;

/// <summary>Tests the user-wide Simple status response without starting generation.</summary>
[TestFixture]
public class SimpleGenerationStatusTests : SwarmUITest
{
    /// <summary>Prepares the basics.</summary>
    [OneTimeSetUp]
    public static void PreInit()
    {
        Setup();
    }

    /// <summary>A reopened session sees images from earlier sessions, with job and forwarding behavior preserved.</summary>
    [Test]
    public static async Task TestRemainingImagesAcrossSessions()
    {
        User user = (User)RuntimeHelpers.GetUninitializedObject(typeof(User));
        Session batchSession = new() { User = user };
        Session gridSession = new() { User = user };
        Session reopenedSession = new() { User = user };
        user.CurrentSessions = new()
        {
            ["batch"] = batchSession,
            ["grid"] = gridSession,
            ["reopened"] = reopenedSession
        };
        MobileEnhancementsExtension extension = new();
        using (Session.GenClaim batch = batchSession.Claim(gens: 25, liveGens: 3, jobKind: "generation"))
        using (Session.GenClaim grid = gridSession.Claim(gens: 13, liveGens: 1, jobKind: "grid"))
        {
            batch.RemainingImages = 100;
            grid.RemainingImages = 12;
            batch.ForwardedRequestId = "fixture-correlation";
            grid.ForwardedRequestId = batch.ForwardedRequestId;

            JObject recovered = await extension.GetMyGenerationStatus(reopenedSession);
            Assert.That(recovered.Value<long>("remaining"), Is.EqualTo(112));
            Assert.That(recovered.Value<int>("count"), Is.EqualTo(2));
            Assert.That(recovered.Value<bool>("planning"), Is.False);
            Assert.That(recovered["jobs"].Select(job => job.Value<string>("job_id")),
                Is.EquivalentTo(new[] { batch.JobId, grid.JobId }));

            using Session.GenClaim planning = gridSession.Claim(jobKind: "generation");
            JObject whilePlanning = await extension.GetMyGenerationStatus(reopenedSession);
            Assert.That(whilePlanning.Value<long>("remaining"), Is.EqualTo(112));
            Assert.That(whilePlanning.Value<int>("count"), Is.EqualTo(3));
            Assert.That(whilePlanning.Value<bool>("planning"), Is.True);

            JObject forwarded = await extension.GetMyGenerationStatus(batchSession, batch.ForwardedRequestId);
            Assert.That(forwarded.Value<long>("remaining"), Is.EqualTo(100));
            Assert.That(forwarded.Value<int>("count"), Is.EqualTo(1));
            Assert.That(forwarded.Value<bool>("planning"), Is.False);
            Assert.That(forwarded["jobs"][0].Value<string>("job_id"), Is.EqualTo(batch.JobId));
        }

        JObject completed = await extension.GetMyGenerationStatus(reopenedSession);
        Assert.That(completed.Value<long>("remaining"), Is.Zero);
        Assert.That(completed.Value<int>("count"), Is.Zero);
        Assert.That(completed.Value<bool>("planning"), Is.False);
        Assert.That((JArray)completed["jobs"], Is.Empty);
    }

    /// <summary>A canceled workflow releases its image reservation before the job is disposed.</summary>
    [Test]
    public static async Task TestCanceledWorkflowReleasesRemainingImages()
    {
        Session session = new() { IsSpokeController = true };
        T2IParamInput input = new(session);
        using Session.GenClaim claim = session.Claim(gens: 1, jobKind: "generation");
        claim.RemainingImages = 4;
        claim.Cancel();

        await T2IEngine.CreateCountedImageTask(input, "0", claim, _ => Assert.Fail("Unexpected output."),
            _ => Assert.Fail("Unexpected generation error."), false, 4, (_, _) => Assert.Fail("Unexpected image."));

        Assert.That(claim.RemainingImages, Is.Zero);
        Assert.That(session.Claims.ContainsKey(claim.ID), Is.True);
    }
}
