# Prompt Enhance

Rewrites the user's typed idea into a prompt shaped for the currently loaded image model, using a local
writer LLM reached from the hub over plain HTTP.

Adds an **Enhance Prompt** entry to the Generate caret menu on the genpage (the `⮟` button beside Generate,
`#popover_generate_center`). Clicking it opens a panel that streams a rewritten prompt from the writer model,
shows any advisory notes underneath, and offers Apply, Keep original, or Close. It lives in that menu rather
than loose in the prompt row so it lines up with the rest of the layout instead of sitting proud of it.

A mode control in the same menu (**Off / Review / Auto**, see below) decides whether generate is touched
at all. In its default **Review** mode nothing is sent anywhere on generate; the user always reviews the
rewrite first. **Auto** mode enhances silently ahead of generating instead - see "Mode control and
auto-enhance" below.

## How it works

SwarmUI has no local-LLM runtime of its own worth building on (`src/LLMs` is an explicit placeholder, and
the spoke protocol would mirror an LLM backend as a phantom image backend - see
`docs/PromptEnhance-Design.md`). This extension instead makes a direct HTTP call from the hub to a writer
host running Ollama or any OpenAI-compatible server, with selection, shielding, caching, and transport all
owned here.

1. **Selection.** `PromptEnhanceProfiles.Resolve` picks a per-architecture writer profile for the currently
   loaded model, in this order:

   | Order | Source | Notes |
   |---|---|---|
   | 1 | Manual override | Wins over everything. Set from the panel's profile dropdown (see "Manual profile override" below), or an override naming an unknown profile ID is a hard miss - disabled, with the bad ID in the reason, not a silent fall-through. |
   | 2 | Configured folder/filename override | A user-editable list of regexes over the model's lowercased, subfolder-relative name, loaded from `Data/PromptEnhance/overrides.json` (see "Folder/filename override config" below). Ships with `^ill/` → `illustriousxl` and `^anima/` → `anima`. |
   | 3 | Built-in filename override | The original single fallback regex, anchored on a name segment (`(^|[\/_ -])(illustrious\|noob)`). Catches Illustrious/NoobAI checkpoints outside a configured folder. |
   | 4 | Model class ID map | `qwen-image` → `qwen-image` (plain T2I, including Rapid AIO merges); `qwen-image-2.1` → `qwen-image-2.1`; `qwen-image-edit` and `qwen-image-edit-plus` both → `qwen-image-edit-2511`; `ideogram-4` → `ideogram-4`. |
   | 5 | Compat class ID map | Only for compat classes that are exactly one architecture wide: `flux-2-klein-4b`, `flux-2-klein-9b`, `anima`, `krea-2`, `minimax-h3`, `qwen-image-2.1`, `ideogram-4`. Never `stable-diffusion-xl-v1` (shared by IllustriousXL and vanilla SDXL - the override map/filename fallback handle IllustriousXL, vanilla SDXL has no profile) or `qwen-image` (spans edit + non-edit; plain T2I and edit stay on the class map, never this compat map). |
   | 6 | None | The Enhance button is disabled, with the reason shown in its tooltip. The panel's manual override dropdown (row 1) is always reachable from here regardless - see "Manual profile override" below. |

2. **Shielding.** Before the prompt is sent to the writer, `PromptEnhanceClient.Shield` extracts every
   balanced angle-tag block (`<lora:...>`, `<embed:...>`, `<random:<lora:a>|<lora:b>>`, etc - tracked by
   nesting depth, not a flat regex) and every `__wildcard__`-style token, in order of appearance. The writer
   never sees them, so it cannot rephrase, translate, or drop a LoRA tag, an embedding tag, or a wildcard
   name. `Unshield` puts the extracted tokens back onto the writer's reply afterward. For a Krea profile
   (id equals or starts with `krea-2`, case-insensitive) they go at the front, joined with `, `, then
   `, ` and the reply. An empty reply is the tokens alone, with no stray separator. Every other profile
   still appends them. There is no separate bare `embedding:` shield - SwarmUI's own embedding syntax is the
   angle-tag form `<embed:...>`, already
   covered by the tag shield. Removing a token can orphan a separator; `CollapseSeparators` repairs doubled
   commas, stray comma spacing, doubled plain spaces, and a leading/trailing comma, without touching newlines
   or rewriting anything else.
   For a video profile (`PromptEnhanceProfiles.KnownVideoProfileIDs`, currently `minimax-h3`), a
   `Task:` / `Duration:` header is then prepended, built by `PromptEnhanceClient.BuildVideoHeader` from the
   request's `video_task` and `video_duration`. A populated Init Image gives `I2VA`, a populated Video End
   Image gives `L2VA`, both give `FL2VA`, and empty frame slots give `T2VA`. Duration is the last frame's
   timestamp on H3's 17n+5 frame grid. The header is included in the cache-keyed text.
   For MiniMax H3, `video_style` controls the `Workflow: Ref2VA` line. `reference` adds it, `first_frame`
   omits it, and `auto` or an omitted field uses `video_has_references`. That flag tracks populated prompt
   image, audio, or video slots. Init and end frames are independent keyframe slots. H3 attaches available
   Init Image, Video End Image, and Prompt Images with an image-order note. Image profiles attach images in Edit.
3. **Transport.** `PromptEnhanceClient.ChatStream` posts to `/api/chat` (Ollama) or `/v1/chat/completions`
   (OpenAI-compatible), streamed, and reads it back with `StreamReader.ReadLineAsync` against a linked
   cancellation token. A client disconnect, session interrupt, shutdown, or request timeout cancels
   the writer call. The endpoint timeout defaults to 120 seconds for the entire call. During the call,
   the server queues a `{"heartbeat":true}` frame every 10 seconds, including before the first chunk.
   Sampling matches the profile pack's own grading harness: `temperature 0.7`, `seed 7`,
   `num_predict`/`max_tokens 2048`, `think false`. Desktop Ollama unloads the writer as soon as the
   rewrite stream ends by default. See [Endpoints](#endpoints) for overrides. The client stops a reply
   that exceeds 32,000 characters. The server rejects prompts over 20,000 characters before shielding
   or caching.
4. **Routing and cache.** The server scopes writer selection to the generation's Exact Backend ID and
   probes the selected writer before serving a cached reply. The cache key includes the directed
   prompt, profile and version, writer host and model, strength, resolved mode, and reference-image
   digest. A failed chat ends the request and can suggest another configured writer. An empty or
   notes-only reply is never cached.
5. **Provenance.** Applying a result writes one hidden T2I param, `Prompt Enhance Provenance`
   (id `promptenhanceprovenance`) as JSON: `original`, `profile`, `pack_version`, `writer_model`, `endpoint`,
   `cached`, `strength` (the effective strength actually used - see "Strength" below). It is registered
   `VisibleNormally: false, Toggleable: false, Nonreusable: true,
   IntentionalUnused: true` - hidden from the params list but still built and still written into image
   metadata, since `GenParameterMetadata` only skips a param for `HideFromMetadata`, not for
   `VisibleNormally` alone; `IntentionalUnused` is required because nothing server-side ever reads the param
   back with `Get()`, which would otherwise make `GenFullMetadataObject` strip it as an unused parameter. It
   is cleared automatically the moment the prompt box's value diverges from the just-applied text, and on
   "Keep original" - so it never survives onto an unrelated later generation.

### Failure posture

| Condition | Behavior |
|---|---|
| No scoped endpoint is configured or the writer is unreachable | The error banner explains the failure. Auto mode stops before generation. |
| No profile resolves for the loaded model | Enhance button disabled, reason in its tooltip. Nothing is sent. |
| Reply begins `CONFLICT:` | Hard stop. Red block, the line shown verbatim, no Apply. |
| Reply begins `NEEDS INPUT:` | Hard stop, same red block treatment, plus a logged profile miss (`Logs.Warning`) - a non-interactive profile should never emit this. |
| Reply is empty or whitespace-only after `NOTES:` lines are split off | Show an error banner and keep the original prompt. |
| Writer HTTP error, stream error, or early end | Show the writer name, HTTP status and available diagnostic. Discard the incomplete reply. |
| Writer request times out or is canceled | Stop progress and show the reason. The writer timeout defaults to 120 seconds. The client also detects loss of the WebSocket heartbeat. |
| Panel closed mid-stream | Close the socket and cancel the writer call. The Swarm log records the cancellation. |

## Strength

The panel also carries a **Strength** dropdown (Faithful / Expand / Full scene), sent as `strength` on every
`EnhancePrompt` request (both the panel's own review request and the silent auto-enhance path) and persisted
per user the same way the profile override is (`pref('strength', 'full')`). It controls how much the writer is
asked to add on top of a faithful rewrite, by prepending a directive to the (already-shielded) user message -
the profile files themselves are never modified:

| API value | Effect |
|---|---|
| `faithful` | Prepends a rewrite directive. Keep the user's words and their order nearly verbatim. Only fix grammar, and add at most a few concrete details that are already implied. Never add quality or style boilerplate the user did not write (cinematic, photorealistic, high contrast, masterpiece, ultra detailed, 8k, dramatic lighting, bokeh, highly detailed, ultra HD, 4k, and close cousins). Prefer plain snapshot language. |
| `expand` | Prepends `Mode: expand` plus a modest-addition instruction: concrete scene details only (what is in the picture, where, and what is happening), about 1.5 times the user's length, the same boilerplate ban, and the same snapshot language. An already detailed request is only polished. |
| `full` | **Default.** Prepends a complete-scene instruction. When the user left them out, the writer may add ordinary setting, lighting, and framing as visible facts. The same boilerplate ban applies. Additions stay snapshot language, not glossy or cinematic wording. It does not invent an art style or a fancy medium the user did not ask for. A plain "photograph of" or "illustration of" is acceptable only when a medium is needed and the user named none. It still tells the writer not to mention the instructions in the prompt. |

Rules `PromptEnhanceClient.ApplyStrength` applies, in order:

1. **User shortcut wins.** If the user's own prompt already starts with one of the profile pack's shortcuts
   (`/rewrite`, `/expand`, `/positive`, `/full`, `/explain`, `/json`, each matched as a whole token) or
   `Mode:` (case-insensitive), the user is already talking to the writer directly - no directive is added,
   and the effective strength reports as `user`.
2. **Blank/unrecognized falls back to `full`**, the feature default. The value is lowercased on input.
3. **Edit-profile cap.** Profiles with `PromptEnhanceProfile.IsEdit` cap `full` at `expand` to keep
   the rewrite focused on the edit. `PromptEnhanceProfiles.KnownEditProfileIDs` includes
   `qwen-image.edit`. The terminal frame carries a
   `strength_note` explaining the cap (eg "Full scene is not available for edit profiles; used Expand.").
   `ListPromptEnhanceStatus`'s `resolved.strengths` reflects the cap too (`["faithful", "expand"]` for an
   edit profile, `["faithful", "expand", "full"]` otherwise, or when no profile has resolved yet). The
   frontend disables/hides options `resolved.strengths` omits, but never overwrites the stored preference -
   a later model swap that lifts the cap sees the full choice again.
4. **Order.** The directive is applied *after* `PromptEnhanceClient.Shield`, on the shielded prompt, so it can
   never interact with shielding. `Unshield` then puts the extracted tokens back: at the front for a Krea
   profile, and appended exactly as before for every other profile.
   The shortcut check in rule 1 looks at the user's raw, unshielded prompt.

Krea 2 and the Krea 2 reference profile use their own Faithful, Expand, and Full scene directives
(`KreaFaithfulDirective`, `KreaExpandDirective`, `KreaFullDirective`). Any profile id that equals or starts
with `krea-2` (case-insensitive) gets those, including `krea-2.reference`. They do not use the shared wording
in the table above. Faithful begins with `Mode: rewrite`. It may only add a missing medium, light, or shot
size, and it leaves an already-specific prompt alone apart from grammar. It may be shorter than 80 words.
Faithful has no 80-word floor. Expand and Full scene still begin with `Mode: expand`, and all three still end in `Request:`, so the writer
keeps sentences instead of a comma tag list. Expand and Full scene each ask for one natural-language paragraph
of about 80 to 180 words. When the request is short, or is missing clauses such as medium and shot, setting,
or lighting, Expand and Full must still reach about 80 words. Expand fills only those missing
clauses with ordinary implied visible facts. Full fills a missing clause with an ordinary visible fact.
Adding only a missing medium or shot size is not enough. A short
typography sentence, such as words painted on glass, or a short object sentence is still short and must still
reach about 80 words. Both fill setting and lighting first, and add camera only if it matters for the shot,
not to hit the word floor, until the paragraph is about 80 words and not past about 180. Very long 300-word
prompts are not the goal. Already detailed means the request already has most of those clauses, or is already
around 80 words or more. A short complete sentence is not already detailed. Only then does the writer lightly
polish and keep the user's phrasing. Never pad does not mean stop after a shot size or at about 16 words.
Keep any LoRA or artist trigger words the user already wrote at the very front. Then, when a part is present
or you are adding it, use this order: medium and shot (for a stylized or illustration request, name the medium
or style here); subject and appearance; pose, action, or expression; clothing and materials; setting and layout;
lighting quality and direction; then camera (angle, lens, depth of field, grain) only if it matters for the shot.
Never drop or reword those trigger words. The same trigger rule applies to Faithful. The most important facts
stay early. The about 500 token cap is only a safety cap. The word cap of about 180 is the effective limit.
Filling a missing clause so a short request reaches about 80 words is required, not padding. The writer must
not pad with new objects or glossy filler. Text that must render goes in quotes. Weight syntax such
as `(word:1.2)` or `word:1.2` is banned. The writer describes what should be present and does not write
negations, because Krea Turbo ignores negatives. Do not add empty quality padding the user did not write,
including masterpiece, best quality, 8k, 4k, ultra HD, ultra detailed, highly detailed, hyperrealistic,
high contrast, and close cousins. Words such as cinematic, photorealistic, bokeh, or dramatic lighting are
allowed only when they describe a real look, light, or optic, not as boosters. Prefer plain snapshot language
over glossy descriptors. For a photographic Expand or Full fill of a missing camera clause, prefer ordinary
phrases such as shallow depth of field, close-up or portrait, 35mm or 85mm, natural light, and film grain or
Portra. Generic focal lengths and film stocks are allowed. Never name a camera body or lens brand (no brand
names such as Canon, Sony, Nikon, Leica, Hasselblad, Zeiss, Sigma, etc.). For a realistic or photographic
request, Expand and Full may mention ordinary imperfections such as pores, flyaway hairs, or film grain. Those
do not go on illustrations, and they are not quality-tag substitutes. Full scene may fill a missing clause in
that order with an ordinary visible fact. Expand does not add new objects, props, characters, or animals unless
clearly implied. Other profiles use the shared directives.

## Reroll

The panel and the `/simple` sheet have a **Reroll** button. It sends a random non-zero `seed` on
`EnhancePrompt`. The server then skips the cache read, uses that seed for the writer, and stores the new
reply over the cached one. `seed: 0` (the default, and what auto-enhance sends) keeps the fixed seed and the
cache.

The cache key (`PromptEnhanceCache.Key`) hashes the exact text the writer receives, including the directive, along with
the writer host, the effective strength, the resolved writer mode (`t2i` or `edit`), and a digest of the downscaled reference
images, so a `full` rewrite and a `faithful` rewrite of the same idea never collide, an edit and a
text-to-image rewrite of the same words never collide, a repeat request at the same strength still hits the
cache, and revising a directive's wording invalidates the replies written against the old wording instead of
serving them. Both the `running` status frame and the terminal result
frame report `strength` (the effective value actually used); a capped request also carries `strength_note`.
Applying a result includes `strength` alongside the other six fields in the provenance JSON recorded into the
hidden `promptenhanceprovenance` param.

## Mode control and auto-enhance

A tri-state control sits directly under the Enhance Prompt entry in the Generate caret menu, labeled
**Enhance: Off / Review / Auto**. Unlike the entry above it, changing the mode does not dismiss the menu.
It persists
per user the same way `interrogate.js` persists its own preferences (a prefixed `localStorage` key, read on
load and written on change - see `PromptEnhanceHelperClass.pref`/`setPref`).

- **Off** - the Enhance Prompt entry is hidden. The mode control stays visible.
- **Review** - the default. The button opens the panel for review, and Apply writes the prompt.
- **Auto** - generate enhances silently first. The button still works for manual review at any time.

In Classic, a preset whose title ends in `-A` (case-insensitive) makes Generate enhance the prompt first in
every Classic mode.

In `/simple`, the **Auto** switch beside **Writer** in the Prompt Enhance sheet controls this behavior.
The browser saves the setting by preset title. It defaults to On for titles ending in `-A` (case-insensitive)
and Off for other presets. With no preset selected, Auto is Off and the switch is disabled.

Generate enhances once per tap, including for a batch or grid. Empty prompts and already-applied rewrites
skip the writer. Generate applies a successful rewrite and records provenance. If the writer fails or no
profile resolves, the client shows the reason and blocks generation.

**Auto mode's mechanism.** `alt_generate_button` is the one element every generate path clicks through -
the main `generate_button` (`onclick="getRequiredElementById('alt_generate_button').click()"`), the
Ctrl+Enter handler in `currentimagehandler.js`, and the Enter-in-prompt-box handlers in `layout.js` all call
`.click()` on it. `promptenhance.js` registers a single **capture-phase** click listener on that element.
Capture-phase listeners always run before an element's own bubble/target-phase listeners (its `onclick=`
attribute included), *regardless of which was registered first* - verified directly against a live browser
before relying on it, since this extension's script loads after `GenerateTab.cshtml`'s markup has already
set the button's `onclick` attribute. For a `-A` preset, or when mode is `auto` and a profile resolves
(`buttonEnabled`), the interceptor checks the prompt, calls `stopPropagation()` and
`preventDefault()`, then runs one `EnhancePrompt` request:

- On `result`: writes the prompt box and records provenance (the same `applyResult` step manual Apply uses),
  then re-dispatches a synthetic click on the generate button under a **re-entry guard** flag
  (`this.reentryGuard`). The interceptor's first line is `if (this.reentryGuard) { return; }`, so that one
  synthetic click passes straight through to the real generate handler instead of being intercepted again.
- A conflict, request for input, or unavailable writer stops the pending generation and shows the reason.
- A passthrough, other transport error, or empty result shows the "Not enhanced" marker. Regular Auto can
  generate with the original prompt. A `-A` preset blocks generation.
- The generate button shows a brief "Enhancing..." busy state for the duration (cold start on the writer
  host is roughly 7-8 seconds), restored to its original text once the request settles.

Auto-enhance runs once per intercepted click, regardless of batch or grid size.

**"Generate Forever" is not intercepted, on purpose.** `doGenForeverOnce()` (`generatecontrols.js`) calls
`mainGenHandler.doGenerate()` directly - it never touches `alt_generate_button` at all, so there is no click
for the capture-phase listener to see. In `auto` mode, Generate Forever therefore always generates
un-enhanced; enhancing on every tick of a forever-loop would mean a writer-host round trip ahead of every
single image, which is a different feature than this one. Switch to `review` mode (or apply an enhancement
once manually before starting Generate Forever) if you want a forever run to use an enhanced prompt.

## Writer mode

A second control, separate from Off / Review / Auto, chooses how the rewrite is shaped. It sits in the
Generate menu and in the result panel on the desktop, and in the `/simple` sheet. The choice is stored in
`localStorage` under `promptenhance_write_mode` and is shared by both clients.

| Choice | What is sent |
|---|---|
| **Auto** | For image profiles, Edit when the current generation has an init image, video end image, or prompt image. Otherwise T2I. The control reads `Auto (Edit)` or `Auto (T2I)`. |
| **T2I** | The base profile for the loaded image model. |
| **Edit** | The edit profile for that base, when one exists. |

MiniMax H3 offers **Auto / First Frame / Reference**. First Frame omits `Workflow: Ref2VA`. Reference adds
it even when the reference slots are empty. Auto uses Reference when a prompt image, audio, or video slot
is populated, including when keyframes are also present. Auto uses First Frame when it has only keyframes.
With all slots empty, Auto uses `T2VA` without a workflow line unless the active preset title names a style.
An active title containing `FL2VA` prefers First Frame. A title containing `Ref2VA` prefers Reference.
Matching is case insensitive. When both markers appear, populated slots decide. Empty slots favor Reference.
Each profile type treats a saved choice from the other type as Auto.

The request sends both `mode` (`auto`, `t2i`, or `edit`) and `resolved_mode` (`t2i` or `edit`). The server
resolves `auto` again: images on the request force edit, and a client `resolved_mode` of `edit` is kept when
the status call has no image bytes. An explicit `t2i` or `edit` is left as chosen for image profiles.
`ListPromptEnhanceStatus` returns `resolved.is_video` for a known video profile. Both clients use that
status for the switcher. For H3, EnhancePrompt carries the selected or Auto-resolved `video_style`.
The server resolves the writer profile mode to `t2i` for every style.

Ideogram 4.6 (`ideogram-4`, display "Ideogram 4.6") has a second control, Style, shown only for that profile.
`json` (the default) asks for the minified caption Comfy's Ideogram 4.6 magic prompt emits, without `aspect_ratio` or `bbox`.
For generation, the JSON profile asks the writer to form a silent brief for the medium, scene, elements,
exact text and placement, and visual treatment. The writer returns only the caption in the same call.
`prose` asks for one paragraph with the same facts. The default is `PromptEnhanceProfiles.DefaultCaptionStyle` (`json`).
Classic sends `caption_style` on status and enhance. `/simple` omits it and gets that default.
A JSON reply is parsed, reordered, and not dash-sanitized or comma-collapsed. Swarm tags are put back in front of the JSON, not inside it.
Edit instruction lists belong inside `instruction_caption`. If the writer puts a field at the top level, the
canonicalizer uses it when the nested field is missing. Lists returned as JSON-encoded arrays are decoded.
A reply with no JSON object fails open. Ollama unload, the writer switcher, and per-machine routing are unchanged.

Edit mode looks up a dedicated profile file for the base profile:

| Base profile | Edit profile |
|---|---|
| `flux2-klein-9b` | `flux2-klein-9b.edit` — a short imperative FLUX edit instruction. Natural sentences, the change, what stays, and each image by number. |
| `qwen-image` | `qwen-image.edit` follows the official Qwen-Image edit guide. It gives a direct instruction, preserves unmentioned identity and composition, keeps quoted text exact, and names each image's role. |
| `qwen-image-2.1` | `qwen-image-2.1.edit` — one concise instruction. The edit is add, remove, replace, text, style, or pose. Unmentioned elements stay. Text to render stays in its original language, in quotes. |
| `krea-2` | `krea-2.reference` — Krea 2 is not a true edit model, so this is a full descriptive scene that names each reference image's role. |
| `ideogram-4` | `ideogram-4.edit` when the caption style is JSON. Prose edit appends the generic edit appendix to `ideogram-4.prose` instead. |

`qwen-image-edit-2511` is already an edit profile and is used as-is. Image base profiles without a
dedicated edit variant get a copy with `GenericEditAppendix` and the same edit strength cap.

Both clients label edit attachments with `image_roles`. In Ideogram edit mode, the writer receives up to four
Prompt Images in their original order. The first attached Prompt Image is `image 1`, the image being edited. If the
request has only an init image or a video end image, Auto still resolves to Edit and the writer receives text
without reference images or an image-order note. Requests from older clients that omit `image_roles` retain
the original attachment order. An init or end frame in that list can shift the writer's numbers relative to
the generation's Prompt Images. API callers should send `image_roles` to align the two sequences.

With attached references, both Ideogram edit styles start the writer message with `REFERENCE IMAGE ASPECT RATIOS:`.
Each indented `image i: W:H` line uses the original decoded image dimensions before downscaling. Ratios are
reduced to lowest terms and clamped to the range from `1:6` to `6:1`. If dimensions cannot be read, the writer
message omits that ratio line and keeps the other image numbers. Next comes `Image 1 is the image being edited.`
and a blank line. The `USER PROMPT:` heading precedes the existing directed prompt.

Other edit profiles and MiniMax H3 in T2I writer mode receive up to four images. The init image comes first,
then the video end image, then Prompt Images. Image profiles in explicit T2I mode do not attach images.
H3 numbers Prompt Images as `<Picture 1>`, `<Picture 2>`, and so on. Its note identifies keyframes by role.
H3 also rewrites informal `<Image N>` tags to `<Picture N>`.
Each is downscaled on the server to a JPEG whose longest side is 768 pixels. Ollama receives them on the user
message's `images` field. The digest of those JPEG bytes is part of the cache key. Swarm's receive limit
(`Network.MaxReceiveBytes`, default 200 MB) already covers the payloads the browser sends before that
downscale.

## Unload on generate

`T2IEngine.PreGenerateEvent` starts an unload check and returns immediately. The check runs on `Task.Run`.
It never blocks, delays, or fails the generation, and every exception is logged at debug.

The check uses the last Ollama endpoint that completed an Enhance request for that session and generation
backend scope. It GETs `<base>/api/ps` on that endpoint with a 2 second timeout. If the writer model is
loaded, it POSTs `<base>/api/generate` with `{"model": "<endpoint model>", "keep_alive": 0}`.
The check runs at most once per writer every 5 seconds. It also serves as a safety net for writers
that are still loaded after Enhance.

## Endpoints

Configured writer hosts live in the gitignored file `Data/PromptEnhance/endpoints.json`. The server checks
eligible endpoints in file order unless the selected Writer is in that scope. Both Enhance and status
take the generation target in `exactbackendid`. The first run creates this default configuration.

```json
{
  "_comment": "Ordered writer endpoints. List the Exact Backend IDs in backends.",
  "endpoints": [
    {
      "id": "writer",
      "url": "http://127.0.0.1:11434",
      "kind": "ollama",
      "model": "huihui_ai/qwen3-vl-abliterated:8b-instruct",
      "keep_alive": "5m",
      "timeout_seconds": 120,
      "backends": [0],
      "machine": "desktop",
      "enabled": true
    }
  ]
}
```

Set `backends` to the integer IDs served by each writer. An unpinned request uses backend `0`. A legacy
entry without `backends` can serve backend `0` if its URL is loopback. For a spoke, list the parent
and worker IDs together, such as `[18, -2]`, and set `url` to that machine's Ollama address. Put a preferred
address before any alternate address for the same machine. Use `machine` to name the machine in UI errors.
Restart Swarm to load the file after editing it. Configuration changes require no rebuild.

Use the optional boolean `unload_after` to control Ollama writer residency after a rewrite. When the
flag is omitted, it defaults to `true` if `machine` is `desktop` (case-insensitive) and `false` for
every other machine, including laptop entries. A value of `true` sends `keep_alive` `"0"` on the
chat request, so Ollama unloads the writer when the stream ends. You can set `true` on a non-desktop
entry or set `false` on a desktop entry. A value of `false` sends `keep_alive` `"5m"`. The
legacy `keep_alive` config field has no effect on Enhance. Cache hits skip the chat request.

`kind` is `ollama` (`POST /api/chat`) or `openai` (an OpenAI-compatible server such as LM Studio,
`POST /v1/chat/completions`). The server lowercases this value on load and skips unsupported kinds
with a logged error. `id` defaults to `endpoint<index>` when absent and is deduplicated (a repeated ID
is renamed and a warning logged) so it always has a stable API override value. The health probe checks
the status code of `GET /api/tags` (ollama)
or `GET /v1/models` (openai) with a 5 second timeout. Status can reuse a result for 5 seconds. With a single
eligible endpoint, status reports `healthy: null` when there is no recent result. Its endpoint fields are
`id`, `kind`, `model`, `label`, `enabled`, and `healthy`. When all eligible writers are known to be down or
the scope is empty, it also supplies `unavailable_reason`. Optional `label` is a display name.

## Folder/filename override config

A checkpoint library organised by folder can map an entire folder to a profile without depending on any
filename convention within it. This is a **user-editable** sibling of `endpoints.json`, at
`Data/PromptEnhance/overrides.json` (gitignored, same config area). A default file is written on first run:

```json
{
  "_comment": "User-editable folder/filename overrides, consulted before the built-in Illustrious/NoobAI filename fallback. 'pattern' is a regex matched against the model's lowercased, subfolder-relative name (eg 'ill/Auralis_v3.safetensors' starts with 'ill/'). A malformed pattern is logged and skipped rather than disabling the rest of the file.",
  "overrides": [
    { "pattern": "^ill/", "profile": "illustriousxl" },
    { "pattern": "^anima/", "profile": "anima" }
  ]
}
```

Each entry's `pattern` is a regex checked against the model's lowercased `T2IModel.Name`, which is
subfolder-relative - `ill/Auralis_v3.safetensors` starts with `ill/` regardless of what the filename itself
contains. Entries are checked in file order, before the built-in `(^|[\/_ -])(illustrious|noob)` filename
fallback (which stays in place for Illustrious/NoobAI checkpoints outside a configured folder) and before
the model-class and compat-class maps. A malformed regex pattern is logged (`Logs.Error`) and skipped -
never thrown - so one bad line never disables every other override. `PromptEnhanceProfiles.LoadOverrides()`
reloads this file; it runs once from `OnInit`, same as `PromptEnhanceEndpoints.Init()`.

The shipped defaults route a folder of IllustriousXL derivatives (`ill/`) and Anima checkpoints outside the
`anima` compat class (`anima/`) to their profiles even when the filenames carry no recognizable substring at
all - add a line per folder for any other convention your library uses.

## Manual profile override

The panel includes a profile dropdown (**Profile**, above the preview) listing every registered profile plus
an **Automatic** default. Automatic follows the effective checkpoint: the model dropdown, or a selected
preset's `model` when that preset sets one. Resolution uses the model's class id, then its compat class
(`krea-2`, `flux-2-klein-4b` / `flux-2-klein-9b`, `anima`, `stable-diffusion-xl-v1` only when the name or
folder says Illustrious/Noob, `qwen-image` / `qwen-image-2.1`, `minimax-h3` for that video model). A manual
pick overrides that for the current page session only. It is not stored in `localStorage`. Changing the
effective model clears it. The choice is sent as `profile_override` while it is set, from the panel and from
auto-enhance. The Enhance entry shows **Enhancing...** and ignores another click until the request finishes.

This is the escape hatch for a model with no automatic resolution at all (eg a plain SDXL checkpoint,
deliberately left unmapped): the Enhance button always opens the panel
regardless of its enabled state, so the dropdown is reachable even when automatic resolution found nothing.
Picking a profile there re-checks status with the override included, which resolves and re-enables the
button; if the panel was already open, it also re-sends the request immediately with the new override.
`PromptEnhanceProfiles.Resolve` already returns null with a reason (`Unknown profile override '<id>'`) for
an override naming no known profile - that reason surfaces the same way any other disabled-button reason
does, in the button's tooltip.

## Writer dropdown

The Generate tab Prompt Enhance panel and the Simple tab enhance sheet each have a **Writer** dropdown.
It lists the enabled endpoints for the selected backend, including unreachable writers. The option text
is `label` when that is set, otherwise the model name after the last `/`,
otherwise the endpoint `id`. An endpoint with `healthy: false` keeps that text and adds ` (unreachable)`.
An explicit choice is stored in `localStorage` under `promptenhance_endpoint`. If that ID is outside the
current scope, the dropdown selects `orca-27b` when available or the first eligible writer. The client
sends the selection as `endpoint_override`. The server honors it only within the requested backend's scope.
Changing Writer while a result is on screen sends the request again. The status line shows
`writer_model` and `endpoint`.

## Caller contract

The system prompt sent to the writer is one of the versioned profile assets under `Assets/profiles/`,
verbatim - these are the **non-interactive** variants, meant for a caller with no human able to answer a
question. The contract they're written against (`profiles-noninteractive`, authored upstream - see below):

- A reply beginning `CONFLICT:` means the request is unsatisfiable by one image. Hard stop, nothing applied.
- A reply beginning `NEEDS INPUT:` should never happen against a non-interactive profile; if it does, it's
  a hard stop and a logged profile miss, not a silent retry.
- Any `NOTES:` line is advisory text about this one rewrite, not part of the prompt. It is split off,
  returned separately, shown under the preview, and **never** applied to the prompt or included in the
  cached prompt text.
- Everything else in the reply is the finished prompt, verbatim.

## Profile pack

Shipped profile-pack version is **`1.6.7+ideogram-edit-lists`** (`Assets/profiles/VERSION`, read at extension init and
folded into every cache key and provenance record, so a stale copy is detectable rather than silently
mismatched against a newer grading run).

The original profiles were authored and graded in the ComfyUI fork's
`fork_tools/prompt_guides/` tree (`profiles/` for the interactive originals, plus
`harness/dryrun.py`, `harness/grade.py`, `VALIDATION_CASES.md`, and `output.schema.json`), then hand-copied
into `Assets/profiles/*.system.md` here with the version bumped to match. To refresh an asset from that pack, edit or
regrade it in the ComfyUI tree, re-run the harness, copy the finished `.system.md` over the matching file
here, and update `VERSION`. There is no build-time or runtime dependency on that tree existing on this
machine - the copy plus the recorded version is the whole point.

The classic Qwen-Image T2I and edit rules in this pack follow the official
Qwen-Image writer guides. Each profile lists its sources.

### Writer models measured

Harness: ComfyUI fork `fork_tools/prompt_guides/harness/dryrun.py` + `grade.py`, run against
`profiles-noninteractive`, 79 validation cases across the 6-profile 1.2.0 pack.

| Writer model | Grade | Notes |
|---|---|---|
| `huihui_ai/qwen3-vl-abliterated:8b-instruct` | 68/79 mechanically clean | Measured on the writer host (RTX 5080 Laptop, 16 GB, Ollama). Cold first call 7.8s wall; resident call 0.23s wall at ~103 tok/s. Shipped default. |
| `huihui_ai/gemma-4-abliterated:12b` | 68/79 | Same grading pass, same score as the shipped 8B - but not shipped as the default: it emitted invalid JSON in `/json` mode on 5 of the 6 profiles, and its output was unstable, self-contradicting between otherwise-identical calls. |
| `gemma-4-26B-A4B` Q4_K_M v3 | 66/68 (pre-1.2.0, 5-profile pack; not yet re-graded against Krea-2) | Graded 2026-09-10 on the hub. 18 GB on disk - spills on the writer host's 16 GB card, so it's kept as an opt-in `endpoints.json` entry rather than the default. |

Failing pairs for the shipped 8B default: `10/illustrious` INVENTED-SUBJECT; `11/anima` EXAMPLE-LEAK;
`5a/qwenedit` SPURIOUS-CONFLICT; `5a/anima` INVENTED-SUBJECT + EXAMPLE-LEAK; `5a/illustrious` and
`5b/illustrious` INVENTED-SUBJECT; `9 runtime/lora` NO-NOTES on klein9b, qwenedit, anima, illustrious, and
krea-2. The `9 runtime/lora` case (LoRA/protected-token handling) is the 8B's systematic failure mode and
this fork's real workload - it's the reason the syntax shield above exists. Krea-2's only systematic failure
is that same `9 runtime/lora` NO-NOTES case, which 4 of the other 5 profiles fail identically - a writer-model
weakness, not a defect in the Krea-2 profile.

## Not built

Deliberately out of scope:

- A spoke-side route (rejected for the same reasons recorded in `docs/PromptEnhance-Design.md`: it would
  mint a phantom image backend and impose `VaryID` lockstep deploys for no benefit here). `/simple` has
  its own Prompt Enhance sheet with the same writer modes as the Generate menu.

## Fork notes

Zero core-file edits - everything in this directory is new, plus one hidden T2I param registered from this
extension's own `OnInit`.

While iterating on `Assets/promptenhance.js` or `Assets/promptenhance.css`, remember that a Release build
caches extension assets in memory permanently - restart the server to see changes.

Verify with:

```
node src/BuiltinExtensions/PromptEnhance/verify/verify-promptenhance.mjs
```
