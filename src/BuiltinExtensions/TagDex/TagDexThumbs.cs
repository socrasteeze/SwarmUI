using FreneticUtilities.FreneticExtensions;
using Newtonsoft.Json.Linq;
using SwarmUI.Accounts;
using SwarmUI.Core;
using SwarmUI.Media;
using SwarmUI.Text2Image;
using SwarmUI.Utils;
using ImageMagick;
using ImageMagick.Formats;
using SwarmUI.WebAPI;
using System.IO;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace SwarmUI.Builtin_TagDexExtension;

public partial class TagDexExtension
{
    /// <summary>Serializes final thumbnail publication so concurrent same-target moves cannot contend on Windows.</summary>
    private static readonly object AtomicWriteLock = new();

    /// <summary>Matches prompt tag boundaries and bare parentheses.</summary>
    private static readonly Regex ThumbnailPromptDelimiters = new($"[<>]|{TagDexPromptTags.UnescapedParen}", RegexOptions.Compiled);

    /// <summary>Serializes thumbnail generation across the whole extension.
    /// <para>Deliberately a single slot. A "generate all visible" sweep over a filtered page is an obvious thing to
    /// want, and fanning it out would occupy every backend for as long as it ran - a typical install has one to four,
    /// so a 200-thumbnail sweep would lock the user out of their own app. Serialized, the sweep is interruptible and
    /// the user keeps a usable queue.</para></summary>
    public static SemaphoreSlim ThumbGate = new(1, 1);

    /// <summary>How many generations are waiting on <see cref="ThumbGate"/>, for UI reporting.</summary>
    public static int ThumbQueueDepth = 0;

    /// <summary>Escapes literal parentheses while preserving embedded prompt tags such as LoRA references.</summary>
    internal static string EscapeThumbnailPromptParens(string text)
    {
        int tagDepth = 0;
        return ThumbnailPromptDelimiters.Replace(text, match =>
        {
            if (match.ValueSpan[0] == '<')
            {
                tagDepth++;
            }
            else if (match.ValueSpan[0] == '>' && tagDepth > 0)
            {
                tagDepth--;
            }
            return tagDepth == 0 ? TagDexPromptTags.EscapeParens(match.Value) : match.Value;
        });
    }

    /// <summary>API route: generates one reference thumbnail using the caller's own model and settings.</summary>
    [API.APIDescription("Generates a TagDex reference thumbnail with the user's current model, streaming generation progress.", "\"success\": true, \"thumb\": \"/TagDexThumb/...\"")]
    public async Task<JObject> TagDexGenerateThumbnail(Session session, WebSocket ws,
        [API.APIParameter("Dataset ID.")] string source,
        [API.APIParameter("Exact tag name to generate a reference for.")] string name,
        [API.APIParameter("The full request payload; the generation parameters live under its 'rawInput' key.")] JObject rawInput,
        [API.APIParameter("Whether to include the entry's core tags in the prompt.")] bool includeCoreTags = true)
    {
        TagDexList list = TagDexData.EnsureLoaded(source);
        if (list is null)
        {
            await ws.SendJson(new JObject() { ["error"] = $"Dataset '{source}' is not loaded." }, API.WebsocketTimeout);
            return null;
        }
        if (!list.ByName.TryGetValue(name, out int index))
        {
            await ws.SendJson(new JObject() { ["error"] = $"No entry named '{name}'." }, API.WebsocketTimeout);
            return null;
        }
        TagDexEntry entry = list.Entries[index];
        Interlocked.Increment(ref ThumbQueueDepth);
        try
        {
            await ws.SendJson(new JObject() { ["status"] = "queued", ["queue_depth"] = ThumbQueueDepth }, API.WebsocketTimeout);
            await ThumbGate.WaitAsync(Program.GlobalProgramCancel);
        }
        catch (OperationCanceledException)
        {
            Interlocked.Decrement(ref ThumbQueueDepth);
            return null;
        }
        try
        {
            TagDexPrefs prefs = TagDexPrefs.For(session);
            // A JObject API parameter is bound to the WHOLE request payload, not to the field matching its name -
            // see APICallReflectBuilder, which just dups the input and strips 'session_id'. So the generation
            // parameters have to be dug out of the nested 'rawInput' key; passing the outer object straight to
            // RequestToParams feeds it 'source'/'name'/'rawInput' as unknown params and no model, which fails the
            // whole gen with "No model input given".
            JObject genParams = rawInput?["rawInput"] as JObject ?? [];
            T2IParamInput input = T2IAPI.RequestToParams(session, genParams, true);
            string prompt = EscapeThumbnailPromptParens(entry.Trigger);
            if (includeCoreTags && !string.IsNullOrWhiteSpace(entry.CoreTags))
            {
                prompt = $"{prompt}, {EscapeThumbnailPromptParens(entry.CoreTags)}";
            }
            if (!string.IsNullOrWhiteSpace(prefs.ThumbPromptSuffix))
            {
                prompt = $"{prompt}, {prefs.ThumbPromptSuffix}";
            }
            input.Set(T2IParamTypes.Prompt, prompt);
            input.Set(T2IParamTypes.Seed, StableSeed(entry.Name));
            // Without this the reference lands in the user's output folder and image history. A thumbnail is not a
            // generation they asked to keep - we write the file ourselves, below.
            input.Set(T2IParamTypes.DoNotSave, true);
            string written = null;
            string failure = null;
            using Session.GenClaim claim = session.Claim(gens: 1);
            await T2IEngine.CreateImageTask(input, "0", claim, data =>
            {
                // Forward live preview frames so the card shows the reference rendering in place.
                ws.SendJson(data, API.WebsocketTimeout).Wait();
            }, error => failure = error, true, (image, metadata) =>
            {
                try
                {
                    written = image?.File is ImageFile produced
                        ? WriteThumbAndSync(list, in entry, produced)
                        : null;
                }
                catch (Exception ex)
                {
                    failure = $"Could not write thumbnail: {ex.Message}";
                    Logs.Error($"[TagDex] Thumbnail write failed for '{entry.Name}': {ex.ReadableString()}");
                }
            });
            if (failure is not null)
            {
                await ws.SendJson(new JObject() { ["error"] = failure }, API.WebsocketTimeout);
                return null;
            }
            if (written is null)
            {
                await ws.SendJson(new JObject() { ["error"] = "Generation produced no image." }, API.WebsocketTimeout);
                return null;
            }
            TagDexData.InvalidateThumbs(source);
            await ws.SendJson(new JObject() { ["success"] = true, ["name"] = entry.Name, ["thumb"] = written }, API.WebsocketTimeout);
            return null;
        }
        catch (Exception ex)
        {
            Logs.Error($"[TagDex] Thumbnail generation failed for '{name}': {ex.ReadableString()}");
            await ws.SendJson(new JObject() { ["error"] = $"Generation failed: {ex.Message}" }, API.WebsocketTimeout);
            return null;
        }
        finally
        {
            Interlocked.Decrement(ref ThumbQueueDepth);
            ThumbGate.Release();
        }
    }

    /// <summary>API route: sets one entry's reference thumbnail from an image the user already has.
    /// <para>Complements <see cref="TagDexGenerateThumbnail"/>: the image you want is often one you already made and
    /// then edited, inpainted, or upscaled, which regenerating from the tag alone would never reproduce.</para></summary>
    [API.APIDescription("Sets a TagDex reference thumbnail from an existing image.", "\"success\": true, \"thumb\": \"/TagDexThumb/...\"")]
    public async Task<JObject> TagDexSetThumbnail(Session session,
        [API.APIParameter("Dataset ID.")] string source,
        [API.APIParameter("Exact tag name to set the reference for.")] string name,
        [API.APIParameter("Image-data-string of the new reference image.")] string image,
        [API.APIParameter("Whether to forward this image on to a configured AnimaDex instance. Pass false when the image CAME from AnimaDex, to stop it echoing straight back.")] bool syncBack = true)
    {
        TagDexList list = TagDexData.EnsureLoaded(source);
        if (list is null)
        {
            return new JObject() { ["error"] = $"Dataset '{source}' is not loaded." };
        }
        if (!list.ByName.TryGetValue(name, out int index))
        {
            return new JObject() { ["error"] = $"No entry named '{name}'." };
        }
        if (string.IsNullOrWhiteSpace(image))
        {
            return new JObject() { ["error"] = "No image given." };
        }
        TagDexEntry entry = list.Entries[index];
        string written;
        try
        {
            ImageFile incoming = ImageFile.FromDataString(image);
            // syncBack=false is how AnimaDex breaks the cycle: without it, an image AnimaDex just
            // pushed here would be pushed straight back, rewriting the file it came from and bumping
            // its version a second time.
            written = syncBack ? WriteThumbAndSync(list, in entry, incoming)
                               : WriteThumb(list, in entry, incoming);
        }
        catch (Exception ex)
        {
            Logs.Error($"[TagDex] Thumbnail write failed for '{entry.Name}': {ex.ReadableString()}");
            return new JObject() { ["error"] = $"Could not write thumbnail: {ex.Message}" };
        }
        if (written is null)
        {
            return new JObject() { ["error"] = "Image could not be read." };
        }
        TagDexData.InvalidateThumbs(source);
        return new JObject() { ["success"] = true, ["name"] = entry.Name, ["thumb"] = written };
    }

    /// <summary>Writes a generated image out as this entry's configured WebP thumbnail, returning its served URL.</summary>
    public static string WriteThumb(TagDexList list, in TagDexEntry entry, T2IEngine.ImageOutput image)
    {
        return image?.File is not ImageFile file ? null : WriteThumb(list, in entry, file);
    }

    /// <summary>Writes the thumbnail, then pushes the ORIGINAL image on to AnimaDex if that sync is
    /// configured.
    /// <para>Split from <see cref="WriteThumb"/> so the push sees the full-resolution file rather than
    /// the configured WebP stored here - AnimaDex derives its own thumbnail from what it receives, so sending
    /// the downscaled copy would cap its quality permanently. <see cref="WriteThumb"/> does not mutate
    /// its argument, so the original is still intact.</para></summary>
    public static string WriteThumbAndSync(TagDexList list, in TagDexEntry entry, ImageFile file)
    {
        string written = WriteThumb(list, in entry, file);
        if (written is not null)
        {
            TagDexAnimaDex.PushAsync(list.Source.ID, entry.Name, file);
        }
        return written;
    }

    /// <summary>Writes an image file out as this entry's thumbnail, returning its served URL.
    /// <para>Shared by the generate route and the "use an image I already made" route, so both land in the same
    /// place in the same format.</para></summary>
    public static string WriteThumb(TagDexList list, in TagDexEntry entry, ImageFile file)
    {
        if (file is null)
        {
            return null;
        }
        TagDexLocal.ThumbConfig cfg = TagDexLocal.Thumbs();
        string root = $"{TagDexData.ThumbsPath}/{list.Source.ID}";
        Directory.CreateDirectory(root);
        string stem = TagDexNames.SafeFileName(entry.Name);

        // Keep the untouched original before anything is resized or re-encoded. The thumbnail below is
        // lossy and small by design; this is the copy you go back to if you ever want a different size,
        // a different format, or the real pixels the model produced.
        if (cfg.KeepOriginals)
        {
            try
            {
                string origRoot = $"{TagDexLocal.OriginalsPath}/{list.Source.ID}";
                Directory.CreateDirectory(origRoot);
                WriteAtomic($"{origRoot}/{stem}.png", ToLosslessPng(file));
            }
            catch (Exception ex)
            {
                // Never fail the thumbnail over the archive copy - the thumbnail is what the UI needs.
                Logs.Warning($"[TagDex] Could not store original for '{entry.Name}': {ex.ReadableString()}");
            }
        }

        byte[] thumbData = ToThumbWebp(file, cfg.Height, cfg.Quality);
        string path = $"{root}/{stem}.webp";
        WriteAtomic(path, thumbData);
        // Remove same-stem siblings in other formats. ThumbnailFor probes .jpg before .webp, so a
        // previously written .jpg would keep being served and this write would look like it did nothing.
        // Only the thumbs directory is touched; the originals archive is a separate tree.
        foreach (string stale in new[] { $"{root}/{stem}.jpg", $"{root}/{stem}.png" })
        {
            try
            {
                if (File.Exists(stale))
                {
                    File.Delete(stale);
                }
            }
            catch (Exception ex)
            {
                Logs.Debug($"[TagDex] Could not remove stale thumbnail '{stale}': {ex.ReadableString()}");
            }
        }
        return ThumbUrl(list.Source.ID, $"{stem}.webp");
    }

    /// <summary>Writes bytes via a temp file and a move, so an interrupted write cannot leave a truncated
    /// file that the thumbnail listing would treat as valid.</summary>
    public static void WriteAtomic(string path, byte[] data)
    {
        lock (AtomicWriteLock)
        {
            string folder = Path.GetDirectoryName(path) ?? ".";
            string temp = Path.Combine(folder, $".{Path.GetFileName(path)}.{Guid.NewGuid():N}.tmp");
            try
            {
                File.WriteAllBytes(temp, data);
                File.Move(temp, path, true);
            }
            finally
            {
                if (File.Exists(temp))
                {
                    try
                    {
                        File.Delete(temp);
                    }
                    catch (Exception)
                    {
                        // Preserve the original write or publish error. A later cleanup can remove a failed temp file.
                    }
                }
            }
        }
    }

    /// <summary>Proportional WebP at the configured height.
    /// <para>Replaces <c>ImageFile.ToMetadataJpg</c>, which is upstream's model-preview helper: it forces
    /// a 256px short side and hard-codes JPEG. Measured on real cards, that JPEG ran ~9% larger than the
    /// equivalent WebP while holding fewer pixels, and JPEG is the wrong codec for anime line art - flat
    /// colour and hard edges are exactly what DCT ringing damages. 445px matches AnimaDex's geometry so
    /// both catalogues hold identically sized images.</para></summary>
    public static byte[] ToThumbWebp(ImageFile file, int height, int quality)
    {
        // Never dispose ToMagick - it is a cache held on the ImageFile itself, so disposing it here would
        // leave the same file unusable for the originals write and the AnimaDex push that follow.
        // Only the clone below is ours to dispose.
        IMagickImage<ushort> img = file.ToMagick;
        // Never enlarge. Upscaling a small source produces a soft, blocky reference that looks worse
        // than simply storing what was given - and it is silent, because the file lands at the expected
        // dimensions. A source shorter than the target keeps its native size instead.
        int targetHeight = Math.Min(height, (int)img.Height);
        int width = Math.Max(1, (int)Math.Round(img.Width * (targetHeight / (double)img.Height)));
        using IMagickImage<ushort> resized = img.Clone();
        resized.Resize(new MagickGeometry((uint)width, (uint)targetHeight) { IgnoreAspectRatio = true });
        resized.ResetPage();
        resized.Quality = (uint)quality;
        resized.Settings.SetDefines(new WebPWriteDefines() { Lossless = false });
        return resized.ToByteArray(MagickFormat.WebP);
    }

    /// <summary>The full-resolution image as lossless PNG.
    /// <para>Returns the raw bytes untouched when the input is already PNG, so the archived copy is the
    /// generator's exact output rather than a re-encode of it.</para></summary>
    public static byte[] ToLosslessPng(ImageFile file)
    {
        if (file.Type == MediaType.ImagePng)
        {
            return file.RawData;
        }
        // Same caveat as ToThumbWebp: ToMagick is cached on the file, so it must not be disposed here.
        return ImageFile.MagickImageToPngBytes(file.ToMagick);
    }

    /// <summary>Derives a stable seed from a tag name, so regenerating the same entry reproduces the same image
    /// unless the model or settings changed.
    /// <para>Uses a hash of the name rather than <see cref="string.GetHashCode"/>, which is randomized per process
    /// in .NET and would give a different image on every server restart.</para></summary>
    public static long StableSeed(string name)
    {
        byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(name ?? ""));
        return BitConverter.ToUInt32(hash, 0) % int.MaxValue;
    }

    /// <summary>API route: deletes one generated thumbnail.</summary>
    [API.APIDescription("Deletes a TagDex thumbnail.", "\"success\": true")]
    public async Task<JObject> TagDexDeleteThumbnail(Session session,
        [API.APIParameter("Dataset ID.")] string source,
        [API.APIParameter("Exact tag name.")] string name)
    {
        if (TagDexData.SourceFor(source) is null)
        {
            return new JObject() { ["error"] = $"Unknown dataset '{source}'." };
        }
        string root = $"{TagDexData.ThumbsPath}/{source}";
        string stem = TagDexNames.SafeFileName(name);
        int removed = 0;
        foreach (string ext in new[] { ".jpg", ".webp", ".png" })
        {
            string path = $"{root}/{stem}{ext}";
            (string checkedPath, string consoleError, string userError) = WebServer.CheckFilePath(root, $"{stem}{ext}");
            if (consoleError is not null || userError is not null)
            {
                continue;
            }
            if (File.Exists(checkedPath))
            {
                File.Delete(checkedPath);
                removed++;
            }
        }
        TagDexData.InvalidateThumbs(source);
        return new JObject() { ["success"] = true, ["removed"] = removed };
    }
}
