# MobileEnhancements

Fork-owned builtin extension that makes SwarmUI feel robust, fluid, and intuitive on phones and as an installed Progressive Web App (PWA).

Fork-owned assets live in this extension. Small core integration changes are recorded in the Fork Delta in [`AGENTS.md`](/AGENTS.md). See [`docs/MobilePWA-Optimization-Plan.md`](/docs/MobilePWA-Optimization-Plan.md) for the phased plan and coupling watchlist, and [`docs/WebUI-Performance-Review.md`](/docs/WebUI-Performance-Review.md) for the current desktop/PWA audit and verification limits.

## What it does

- **PWA installability**: serves a web manifest (`/manifest.json`) and a root-scoped service worker (`/sw.js`), and injects the `theme-color` / apple-mobile-web-app / touch-icon `<head>` tags. Navigations always use the network; failed navigations can show only the dedicated offline page. Authenticated HTML is never saved in worker caches. Versioned scripts/styles, public icons, and fonts use bounded caches first. API calls, generated media including previews, and TagDex thumbnails pass through to normal HTTP handling. The worker removes its legacy private-media caches during activation and preserves unrelated cache namespaces. Cache writes remain active until complete without delaying the response. Explicit `reload` requests refresh entries, and `no-store` requests bypass worker caching.
- **Viewport fix**: replaces the core `maximum-scale=1.0` viewport (which blocks pinch zoom) with a mobile-friendly one that restores pinch zoom, enables iOS safe-area insets, and lets the on-screen keyboard resize content.
- **Mobile CSS**: scoped under `body.small-window` / `body.coarse-pointer` / `body.pwa-standalone` so desktop is untouched.
- **Civitai share-to-download**: the manifest declares a `share_target`, so when installed the app appears in the OS share sheet. Sharing a Civitai model link routes to the `/ShareTarget` route, which redirects into the app; `mobile_share.js` then opens the Utilities > Model Downloader tab and prefills the shared URL so its Civitai metadata loads automatically. Non-Civitai shares open the downloader empty.


## Browsing and keyboard access

The `/simple` Models tab displays 100 cards per page with **Previous** and **Next** controls. Genpage History uses its existing progressive renderer with a 50-card first batch. Search, starred ordering, and image actions retain their existing behavior.

A Models card trigger shows two whole lines, then an ellipsis. **more** opens the full phrase in the card, and **less** closes it. **more** does not add the LoRA and does not insert the trigger. Tapping the phrase still inserts it. The title clamps to two lines and the subtitle to one. The card's accessible name keeps the full wording. A row stretches to the tallest card, including one with **more** open. Restart SwarmUI before a Release server shows the change.

**Load CivitAI preview** is on a local card only when the session may edit model metadata, the card has no real preview, and the description has no CivitAI model link. A real preview is any `preview_image` other than empty or `imgs/model_placeholder.jpg`. A trigger phrase or a title does not hide the button. The button only saves a preview image. There is no card sheet for fetching that preview again.

**Skip Navigation** moves keyboard focus into the main content. Model and History tiles support Enter and Space. Open sheets and the History viewer contain Tab navigation; Escape closes them and restores focus. The History viewer also supports Left and Right arrow navigation. Sheets, toasts, preview indicators, and viewer travel honor the device's reduced-motion setting.

Genpage applies the saved mobile/desktop layout choice before first paint.

## /simple saved grids

Open **More > Grid Generate**. **Load** lists saved Classic grids and grid history. The count briefly shows any skipped axes. **Save** stores the current axes as a private grid that either interface can load.

Simple always runs grids with **Just Images**. Saving preserves the loaded output type and checkbox settings for Classic.

## /simple generation reconnect

Each Simple tab opens a fresh session. The queue chip counts remaining images from the signed-in user's generation and Grid Gen requests across all sessions, including images already running. The Create canvas shows the job phase and the latest workflow percent or step when available. Simple checks status when it opens or regains focus. Status polling pauses while the page is hidden and resumes on return, even if the old socket appears open. After a disconnect, saved outputs appear in Images when the job completes.

The cancel button sends the tracked job IDs to the server. Forwarded jobs require a remote Swarm build that supports job cancellation. The hub requires a restart to load the new API routes and Release-cached assets. Refresh Simple with its cache bypassed after the restart if the asset version has not changed.

## /simple model favorites

Use the star button on a checkpoint or LoRA card in the Models tab to add or remove a favorite. Simple saves to the same per-user favorites store as normal SwarmUI through SetStarredModels. Refresh normal SwarmUI to see changes made in Simple. Returning to Simple's Models tab refreshes favorites from normal SwarmUI. Favorites for other model types are preserved. A failed save leaves the star unchanged and shows an error.

## /simple model architecture filter

The Models tab has an Architecture dropdown for checkpoints and LoRAs. Select an architecture to browse matching models across all folders. Text search narrows those results. Search matches the file name and the title only. It does not match trigger phrases or folder names. The same rule is used by the Create checkpoint picker, the Create LoRA sheet, and the Models tab, for checkpoints and LoRAs. Under Name sort, an exact file name ranks first and a file name that starts with the query ranks next. Title sort, date sort, and Reverse keep the order you picked. Sorting, favorites-first ordering, and 100-card pages still apply. Unknown shows models without a detected architecture. Each subtype keeps its own selection until the page reloads. All Architectures restores folder browsing when the search field is empty.

LoRA titles and previews are filled in two steps. Boot keeps every LoRA name. The first ListModels page still loads metadata for 500 rows, and a search or an open folder still loads its own page. Rows on the current Create picker page, the active LoRA rows in that sheet, and the current Models page request metadata for the stubs actually on screen. At most four of those requests run at once. Leaving the page drops requests that have not started. A LoRA that comes back with no preview is not requested again until the name list is rebuilt.

## /simple FL2VA same-frame prep

For MiniMax H3 FL2VA same-frame / 360-orbit presets (at least minimax/FL2VA_360_Orbit_Eros, plus any title matching FL2VA + orbit/360/same-frame, or extras in localStorage.m_client_same_frame_presets):

- **Same as start** toggle (default ON) mirrors Start frame into End whenever Start is set or changes.
- **Auto-scale** scales Start and any End frame to a shortest side of 768, or 1024 for titles containing `360_Orbit`, preserving the aspect ratio and rounding dimensions to the nearest multiple of 32 without padding. For those Orbit presets, attaching Start or choosing **Use closest ratio** snaps the aspect and preserves Size. Browser canvas uses imageSmoothingQuality='high' rather than true LANCZOS; a future server-side hook would be more accurate.
- Frame **+** buttons still open the existing server image browser (m_image_browser.js).

Implemented in Assets/m/m_frame_prep.js (wired from m_create.js). Restart the SwarmUI server after pulling so GetLazy reloads OtherAssets.

## /simple image folders

Image history omits folders with no images, video, or audio anywhere below them. Backend placeholders and preview sidecars do not count as saved media. Folders appear automatically when they contain saved media. Listing history does not create or delete folders. The Images tab loads 100 files at a time from the current folder and requests the next page only after those tiles have been shown. Folder names arrive with each page. Genpage History is unchanged and still walks folders recursively.

Use an image attachment **+**, or a Start/End frame **+**, to open the image browser. **Output** keeps the existing output favorites in a dropdown, with **Edit** beside it. **Drives** lists the drives on the SwarmUI host. The narrow folder list and four-column image grid scroll separately. Open folders, use **Up**, or enter an absolute folder path and select **Go**. Drives shows the current folder's own images and its direct subfolders, paged 100 at a time. Search lists images in that folder and its subfolders, up to 5000, and a match from a subfolder shows that folder on the tile. Further pages of a search reuse a scanned listing for about a minute; the first page scans again. Opening a folder drills into that folder. Clearing the search returns to the current folder's own images. Output search matches filenames in the current folder, including files beyond the first page. Folder navigation stays available while searching. Image previews load as they enter view. **Prev** and **Next** stay fixed below the grid and browse 100 images per page. A new search, or a folder opened for the first time this page load, starts on page one. Opening the browser again, or returning to a folder, keeps that folder's page and scroll position until the page reloads.

Drives requires the **Browse Server Images** role permission (`browse_server_images`), enabled by default for administrators. The permission grants image access across the host's filesystem, including mounted drives and readable network shares. Operating system access restrictions still apply. The browser shows folders and supported bitmap images only. It does not change source files. Selected images become normal attachments for prompt images and Start/End frames, including when the PWA runs on a phone.

Supported formats: PNG, JPEG, WebP, GIF, BMP, and TIFF. TIFF selections become PNG attachments so the browser can display and edit them. The source TIFF file stays unchanged. Files must decode as images and must be no larger than 32 MiB. The **From Phone** option continues to use the device picker.

Restart SwarmUI after installing the change, then reload the PWA with its cache cleared. Release servers hold extension assets in memory until restart.

## /simple Create layout

Preset Folder and Preset share the first control row. Checkpoint and LoRA share the next row. Generate stays above the prompt. The photo row contains the attachment button, Clear, autocomplete suggestions, and Enhance, followed by attached thumbnails. Clear removes only prompt photos and is disabled when none are attached. Suggestions do not cover Generate or resize the action row. Seed and Prefix share one row. Steps/CFG, Sampler/Scheduler, and Aspect/Side Length remain paired below it. The Upscale/Method row is hidden.

Typing in the prompt or the negative prompt waits briefly, then saves once. Leaving the field, tapping Generate, or leaving the page writes immediately if a save is still waiting. Seed, Steps, and the other controls still save as soon as they change. An attached photo is not rebuilt when an unrelated control changes.

The File stem field sets the filename prefix. It lowercases typed text, turns spaces into dashes, and keeps slashes as folder separators. The field disables browser autofill, automatic capitalization, autocorrection, and spelling checks. Sampler and Scheduler display their selected values without repeated labels. Aspect and Side Length keep accessible names and dimension tooltips without top labels. Reset Params remains at the bottom of Create. Characters remains available from the bottom navigation.

## /simple attached photo cropping

Open an attached photo to edit it. On desktop, drag across the image to create a crop. Drag a corner handle to resize the crop, or drag inside a smaller crop to move it. Mouse drags continue outside the image and stay within its boundaries. Touch cropping still uses the corner handles. Save applies the crop to the attachment; Cancel keeps the original attachment.

## Icons

`Assets/icons/*` are generated from the repo's `src/wwwroot/favicon.ico` (128×128, upscaled). They are a functional placeholder — dropping a higher-resolution source logo in and regenerating the PNGs (192, 512, maskable 512, apple-touch 180) is a clean drop-in improvement. The maskable variant pads the glyph into the ~80% safe zone on the `#161616` theme background. As of 2026-08-28 they are palette-quantized PNGs (`-strip`, adaptive palette, no visible banding on the alpha edge) instead of naive full-RGBA upscales — the four files total well under 150KB, down from ~449KB.

## Coupling notes

Core integration points are listed in the Fork Delta. Runtime coupling includes full-view viewer methods, layout classes, `site.js` requests, and the initial mobile geometry used before `mobile-layout-ready`. Re-check these contracts after upstream merges, especially when the bottom information bar, tab strip, or prompt sizing changes.
