/** MobileEnhancements standalone client - state.
 * Holds the flat parameter dict that goes to GenerateText2ImageWS, the active preset list, prompt images,
 * and the two mapping algorithms ported (DOM-free) from the genpage: preset merge (presets.js applyOnePreset)
 * and reuse-params (currentimagehandler.js copy_current_image_params). Simple builds the request itself in
 * mergedParams(), so a value the user sets after the preset is selected can be written back over that merge.
 * The server would apply `presets:[...]` after raw params and has no {value} support; this client does not
 * send the preset list as a second pass. The base params object is still not mutated by the merge. */
class MState {

    constructor() {
        /** Flat param id -> value. Exactly what gets sent to the server (numbers may be strings; arrays allowed). */
        this.params = { 'prompt': '', 'images': '1', 'seed': '-1' };
        /** Ordered list of active preset titles (selection order = merge order). */
        this.activePresets = [];
        /** Prompt images, ordered: {kind: 'data'|'path', value: dataURI-or-serverRelativePath}. */
        this.promptImages = [];
        /** Image-to-video start/end frames, each null or {kind: 'data'|'path', value}, same shape as a
         * promptImages entry. Sent as the server's `initimage`/`videoendimage` params - two single-Image
         * params, distinct from the promptimages list. */
        this.initImage = null;
        this.videoEndImage = null;
        /** Anima control intent and its separate image attachment. */
        this.control = { selection: 'inherit', values: {}, prepared: false, image: null };
        /** True when the seed is locked (kept between generations) rather than randomized (-1). */
        this.seedLocked = false;
        /** True after the /simple aspect stepper (or an image-ratio match) is used, so that pick wins over
         * a preset aspectratio. Left false, a preset's own aspect stays the default. */
        this.aspectPinned = false;
        /** Upscale param ids the user has explicitly picked since the preset selection changed.
         * Steps and CFG can use "key in params" because those steppers always store a value. Upscale Off
         * deletes the key (the server IgnoreIf is "1"), so a missing key is also a choice and needs its
         * own marker. Cleared when the preset selection changes and on reset, so the new preset's value
         * shows and applies again. Persisted: otherwise a reload would send the preset's upscale again. */
        this.pinnedUpscale = new Set();
        /** Param ids the user changed after the current preset was selected. Reapplied over the preset
         * merge, including a clear (the key is then absent from params). Not persisted: a reload starts
         * clean, the same way a new preset selection does. Prompt text and LoRA list keys are never
         * added; applyPresetMap merges those. */
        this.userTouched = new Set();
        /** True once a save() has failed, so the "not being saved" warning fires once and not per keystroke. */
        this.saveFailed = false;
        /** Param metadata map (id -> param object) from ListT2IParams. */
        this.paramMeta = {};
        /** Preset objects from GetMyUserData ({title, description, param_map, preview_image, is_starred, output_root}). */
        this.presets = [];
        /** Model rows from ListT2IParams. Every row starts with name and class ID. Compact LoRA rows append creation and modification times. */
        this.models = {};
        /** Starred ("favourite") model names from GetMyUserData, as subtype -> [name, ...]. Same store the
         * genpage's star buttons write through SetStarredModels, so a star set over there shows up here. */
        this.starredModels = {};
        /** Model class data from ListT2IParams (classId -> {standard_width, standard_height, ...}). */
        this.modelClasses = {};
        /** subtype -> Map(strippedName -> compat class), built lazily by compatMapFor. */
        this.compatCache = {};
        /** subtype -> Map(strippedName -> architecture id), built in the same pass as compatCache. */
        this.archIdCache = {};
        /** folder (lower) -> Set(compat class) across checkpoints+LoRAs, built lazily by folderCompatClasses.
         * Cleared with compatCache whenever models/modelClasses reload. */
        this.folderCompatCache = null;
        /** Wildcard file names from ListT2IParams (used by prompt autocompletion). */
        this.wildcards = [];
        /** Numeric width/height ratio backing a 'Custom' aspect selection (eg matched from a prompt image),
         * or 0 when 'Custom' means "whatever width/height are already set". Kept out of params because it is
         * a client-side concept - the server only ever sees the resulting width/height. */
        this.customRatio = 0;
        /** Selected architecture group (a preset-title folder prefix), or '' for "all". Purely a client-side
         * browsing filter over presets and the model/LoRA pickers - never sent to the server. */
        this.archFilter = '';
        /** Prompt Coach preferences (m_coach.js). Never holds parsed prompt sections or fetched model
         * metadata - the visible prompt in `params` is the only prompt source of truth, and a second cached
         * copy here would drift from it. See MState.defaultPromptGuide for the shape. */
        this.promptGuide = MState.defaultPromptGuide();
        /** Which backend the next generation is pinned to, as an INTENT rather than a backend ID.
         * {kind:'local'} runs on this machine (the hub) and is the default; {kind:'remote', parent:<id>}
         * runs on the worker behind that Swarm-API backend (a spoke); {kind:'auto'} lets the server pick.
         *
         * Deliberately not the `exactbackendid` param itself. A spoke's worker is a 'nonreal' child whose ID
         * comes from a decrementing counter (BackendHandler 'LastNonrealBackendID--'), so it is -1 on the
         * first connect, -2 after the spoke restarts, and so on. Storing that number would silently pin a
         * later generation to a backend that no longer exists - or worse, to a different one. The parent's
         * ID is the stable half (it is the Backends.fds entry), so the target is stored against that and the
         * live child ID is resolved at generate time by resolveGenTarget(). */
        this.genTarget = { 'kind': 'local' };
        /** Latest ListBackends snapshot, normalized by MState.readBackendTargets. Refreshed at boot, when the
         * picker opens, and immediately before each generate (MCreate.doGenerate) - the last one is what keeps a
         * saved spoke target valid across the spoke's restarts. Never trusted as current beyond that. */
        this.backendTargets = [];
        /** Callbacks fired after any state change that should re-render the Create surface. */
        this.changeListeners = [];
        /** Whether a state-change notification is already booked for the next animation frame. */
        this.changeScheduled = false;
    }

    /** Registers a change listener. */
    onChange(callback) {
        this.changeListeners.push(callback);
    }

    /** Persists immediately and coalesces listener redraws to one per animation frame. Slider input and the two
     * parallel boot responses can otherwise rebuild the entire Create surface several times before a paint. */
    changed() {
        this.save();
        if (this.changeScheduled) {
            return;
        }
        this.changeScheduled = true;
        requestAnimationFrame(() => {
            this.changeScheduled = false;
            for (let callback of this.changeListeners) {
                callback();
            }
        });
    }

    /** Stores param metadata from a ListT2IParams response. */
    loadParamMeta(data) {
        this.paramMeta = {};
        for (let param of (data.list || [])) {
            this.paramMeta[param.id] = param;
        }
        this.models = data.models || {};
        this.modelClasses = data.model_classes || {};
        this.wildcards = data.wildcards || [];
        // Both inputs to the compat map just changed.
        this.compatCache = {};
        this.archIdCache = {};
        this.folderCompatCache = null;
    }

    /** Updates one described model's architecture and invalidates the derived compatibility maps. */
    updateModelArchitecture(subtype, name, architecture) {
        let rows = this.models[subtype] || [];
        let entry = rows.find(row => row[0] == name) || rows.find(row => MState.sameModel(row[0], name));
        if (entry && entry[1] != architecture) {
            entry[1] = architecture;
            delete this.compatCache[subtype];
            delete this.archIdCache[subtype];
            this.folderCompatCache = null;
        }
    }

    /** The selected model's native side length, via its model class's standard width. 0 when unknown. */
    modelNativeSize(modelName) {
        if (!modelName) {
            return 0;
        }
        for (let entry of (this.models['Stable-Diffusion'] || [])) {
            if (entry[0] == modelName) {
                let clazz = this.modelClasses[entry[1]];
                return clazz && clazz.standard_width ? clazz.standard_width : 0;
            }
        }
        return 0;
    }

    /** Resolves the side length for an outgoing input: an explicit pick wins, then any width the input
     * already carries (so a 1024 preset switched to 16:9 scales the way you'd expect rather than
     * collapsing to the 512 default), then the selected model's native size, then 512. */
    resolveSideLength(input) {
        let explicit = parseInt(input['sidelength']);
        if (explicit) {
            return explicit;
        }
        let width = parseInt(input['width']);
        if (width) {
            return width;
        }
        return this.modelNativeSize(input['model']) || 1024;
    }

    /** Width/height for an arbitrary numeric ratio at a given side length: the same area-matched idea as the
     * genpage's "match this image's aspect ratio" branch (params.js, sqrt(512*512*ratio)), but solved
     * directly at the target side length instead of computing a 512-reference and scaling it. That skips one
     * rounding step, so the area lands exactly on sideLength^2 and the extreme ratios stay honest - via the
     * scaled form, 3:1 at 1024 came out 3.5% off.
     * Rounds to 64, NOT 16 (unlike the server's own native-table path, T2IParamInput.GetImageWidth/Height,
     * which this deliberately does not mirror here): the SideLength param's own doc comment
     * (T2IParamTypes.cs) says models "almost always want a multiple of 64", and 5:7 at a 1024 side length
     * rounded to 16 landed on 864x1216 - 864 is a multiple of 16 but NOT of 64, and generating at that size
     * against a Flux 2 Klein checkpoint crashed the backend with a numpy "inhomogeneous shape" error out of
     * its position-embedding grid construction. The server's native ratio table is hand-curated to already
     * land on 64-multiples at the standard side lengths, so it doesn't need this; these are the two paths
     * that invent their own width/height (fork-added ratios, and an image-matched exact ratio) rather than
     * reusing a curated pair, so they're the two places that can drift onto an unsafe size. */
    static dimsForRatio(ratio, sideLength) {
        if (!ratio || !sideLength) {
            return null;
        }
        return [roundTo(Math.sqrt(sideLength * sideLength * ratio), 64), roundTo(Math.sqrt(sideLength * sideLength / ratio), 64)];
    }

    /** Every aspect ratio the picker offers, label -> numeric width/height ratio. */
    static allAspectRatios() {
        let all = {};
        for (let key in MState.AspectReferences) {
            all[key] = MState.AspectReferences[key][0] / MState.AspectReferences[key][1];
        }
        for (let key in MState.ExtraAspects) {
            all[key] = MState.ExtraAspects[key];
        }
        return all;
    }

    /** The offered aspect ratio closest to a numeric ratio, compared in log space so that being 10% off is
     * judged the same whether the image is wide or tall. */
    static closestAspect(ratio) {
        let all = MState.allAspectRatios();
        let best = null;
        let bestDelta = 0;
        for (let key in all) {
            let delta = Math.abs(Math.log(ratio / all[key]));
            if (best == null || delta < bestDelta) {
                best = key;
                bestDelta = delta;
            }
        }
        return best;
    }

    /** The width/height the server will derive for an aspect ratio at a given side length, or null for an
     * aspect ratio with no reference entry. Mirrors T2IParamInput.GetImageWidth/GetImageHeight exactly. */
    static resolutionFor(aspect, sideLength) {
        let ref = MState.AspectReferences[aspect];
        if (!ref || !sideLength) {
            return null;
        }
        return [roundTo(ref[0] * (sideLength / 512), 16), roundTo(ref[1] * (sideLength / 512), 16)];
    }

    /** The width/height the next generation will actually use, or null when it is not aspect-driven.
     * Derived from a real buildGenInput() so the on-screen readout cannot drift from what gets sent. */
    previewResolution() {
        let input = this.buildGenInput();
        if (input['width'] && input['height']) {
            return [parseInt(input['width']), parseInt(input['height'])];
        }
        return MState.resolutionFor(input['aspectratio'], parseInt(input['sidelength']));
    }

    /** Coerces a stored/unknown target blob to a valid one. Unknown kinds, and a remote target with no
     * parent id, degrade to the hub rather than to 'auto': an unusable pin should not silently turn into
     * "anywhere", because the whole point of the control is knowing which GPU is about to run. */
    static normalizeGenTarget(target) {
        if (!target || typeof target != 'object') {
            return { 'kind': 'local' };
        }
        if (target.kind == 'auto') {
            return { 'kind': 'auto' };
        }
        if (target.kind == 'remote' && target.parent != null) {
            return { 'kind': 'remote', 'parent': `${target.parent}` };
        }
        return { 'kind': 'local' };
    }

    /** True when two targets name the same thing. */
    static sameGenTarget(a, b) {
        a = MState.normalizeGenTarget(a);
        b = MState.normalizeGenTarget(b);
        return a.kind == b.kind && `${a.parent}` == `${b.parent}`;
    }

    /** Turns a raw ListBackends response into the rows the picker offers.
     *
     * Three shapes come back and only two are usable. Real local backends (id >= 0, not a Swarm-API backend)
     * are this machine. A Swarm-API backend is a proxy. Its ID and enabled state drive the spoke switch.
     * Its nonreal children (id < 0, `parent` pointing back at it) are the actual remote GPUs, and are
     * what a remote target resolves to. A proxy with no workers stays visible for backend controls.
     *
     * `parent` is read from the API rather than parsed out of the child's "[Remote from 18: G18-API]" title,
     * because that string is display text and would be a fragile contract. */
    static readBackendTargets(data) {
        let proxies = {};
        let rows = [];
        for (let key of Object.keys(data || {})) {
            let backend = data[key];
            if (!backend || backend.id == null) {
                continue;
            }
            if (backend.type == 'swarmswarmbackend' && backend.parent == null) {
                proxies[`${backend.id}`] = backend;
            }
        }
        for (let key of Object.keys(data || {})) {
            let backend = data[key];
            if (!backend || backend.id == null || backend.can_load_models === false || proxies[backend.id]) {
                continue;
            }
            let remote = backend.parent != null;
            let control = remote ? proxies[backend.parent] : backend;
            let enabled = control?.enabled !== false;
            let workerEnabled = enabled && backend.enabled !== false;
            let status = workerEnabled ? backend.status : 'disabled';
            let usable = status == 'running';
            rows.push({
                'kind': remote ? 'remote' : 'local',
                'parent': remote ? `${backend.parent}` : null,
                'id': `${backend.id}`,
                'label': remote ? control?.title || `Remote ${backend.parent}` : backend.title,
                'sub': usable && backend.current_model ? mUI.modelName(backend.current_model) : status,
                'usable': usable,
                'toggleId': control?.id,
                'enabled': enabled
            });
        }
        for (let proxy of Object.values(proxies)) {
            if (!rows.some(row => row.parent == `${proxy.id}`)) {
                rows.push({
                    'kind': 'remote',
                    'parent': `${proxy.id}`,
                    'id': null,
                    'label': proxy.title,
                    'sub': proxy.enabled === false ? 'disabled' : proxy.status,
                    'usable': false,
                    'toggleId': proxy.id,
                    'enabled': proxy.enabled !== false
                });
            }
        }
        return rows;
    }

    /** Refreshes `backendTargets`. Always resolves - a session that may generate but lacks
     * ViewBackendsList permission is a legitimate configuration, and it should still be able to generate on
     * the hub, so a failure yields an empty list rather than an error. */
    refreshBackendTargets(callback) {
        genericRequest('ListBackends', { 'nonreal': true, 'full_data': true }, data => {
            this.backendTargets = MState.readBackendTargets(data);
            if (callback) {
                callback(this.backendTargets);
            }
        }, 0, () => {
            this.backendTargets = [];
            if (callback) {
                callback(this.backendTargets);
            }
        });
    }

    /** Finds a usable worker for a stored hub or spoke identity in the current snapshot. */
    findBackendTarget(target) {
        return this.backendTargets.find(row => row.usable && MState.sameGenTarget(row, target));
    }

    /** Resolves `genTarget` against the latest snapshot to a live backend id, or null for "don't pin".
     * Returns {id, row, fellBack} - fellBack is true when the chosen target is not currently usable and the
     * caller should say so rather than silently running somewhere else. */
    resolveGenTarget() {
        let target = MState.normalizeGenTarget(this.genTarget);
        if (target.kind == 'auto') {
            return { 'id': null, 'row': null, 'fellBack': false };
        }
        let match = this.findBackendTarget(target);
        if (match) {
            return { 'id': match.id, 'row': match, 'fellBack': false };
        }
        // Nothing matched. With no snapshot at all (no permission, or the request failed) pinning would be a
        // guess, so send nothing and let the server route - that is the pre-existing behavior. With a
        // snapshot, the target really is down, so fall back to a usable local backend and report it.
        if (this.backendTargets.length == 0) {
            return { 'id': null, 'row': null, 'fellBack': false };
        }
        let local = this.backendTargets.find(row => row.usable && row.kind == 'local');
        return { 'id': local ? local.id : null, 'row': local || null, 'fellBack': true };
    }

    /** Normalizes a list-ish param value (JS array, or comma/pipe-joined string) to a real array. */
    static toList(val) {
        if (val == null || val == '') {
            return [];
        }
        if (Array.isArray(val)) {
            return [...val];
        }
        let str = `${val}`;
        if (str.includes('\n|||\n')) {
            return str.split('\n|||\n');
        }
        return str.split(',');
    }

    /** Applies one preset's param_map onto an outgoing input dict (port of presets.js applyOnePreset, no DOM).
     * {value} in a string substitutes the current outgoing value - but only the text before any
     * <segment:/<object:/<region: tag, with the tag block re-appended, matching the genpage behavior.
     * loras/loraweights concat onto existing values instead of replacing. Everything else overwrites. */
    applyPresetMap(input, paramMap) {
        // lorasectionconfinement is index-aligned with loras, so it is rebuilt after the loop from both sides,
        // each padded with '0' (Full) to its own LoRA count.
        let beforeLoras = MState.toList(input['loras']).length;
        let beforeConf = MState.toList(input['lorasectionconfinement']);
        let addedLoras = MState.toList(paramMap['loras']).length;
        let addedConf = MState.toList(paramMap['lorasectionconfinement']);
        for (let key in paramMap) {
            let val = paramMap[key];
            if (key == 'lorasectionconfinement') {
                continue;
            }
            if (typeof val == 'string' && val.includes('{value}')) {
                let curVal = `${input[key] ?? ''}`;
                let tagIndex = -1;
                for (let tag of ['<segment:', '<object:', '<region:']) {
                    let idx = curVal.indexOf(tag);
                    if (idx != -1 && (tagIndex == -1 || idx < tagIndex)) {
                        tagIndex = idx;
                    }
                }
                if (tagIndex == -1) {
                    input[key] = val.replaceAll('{value}', curVal);
                }
                else {
                    input[key] = val.replaceAll('{value}', curVal.substring(0, tagIndex)) + curVal.substring(tagIndex);
                }
            }
            else if (key == 'loras' || key == 'loraweights') {
                let existing = MState.toList(input[key]);
                let added = MState.toList(val);
                input[key] = existing.concat(added);
            }
            else {
                input[key] = val;
            }
        }
        if (beforeConf.length > 0 || addedConf.length > 0) {
            let pad = (list, count) => {
                let out = list.slice(0, count);
                while (out.length < count) {
                    out.push('0');
                }
                return out;
            };
            input['lorasectionconfinement'] = pad(beforeConf, beforeLoras).concat(pad(addedConf, addedLoras));
        }
    }

    /** Builds the flat input dict for one generation: base params + active presets merged in selection order
     * + prompt images + image count. session_id is added by the transport. Base state is not mutated. */
    mergedParams() {
        let input = {};
        for (let key in this.params) {
            let val = this.params[key];
            input[key] = Array.isArray(val) ? [...val] : val;
        }
        for (let title of this.activePresets) {
            let preset = this.presets.find(p => p.title == title);
            if (preset && preset.param_map && (typeof MControlNet == 'undefined' || !MControlNet.isPreset(preset))) {
                this.applyPresetMap(input, preset.param_map);
            }
        }
        // These two controls are always visible and explicitly user-editable. Once tapped, their stored base
        // values must win over a preset or the buttons would appear to work while generation kept using the
        // preset value. Untouched controls have no key in params and therefore still inherit the preset/default.
        for (let key of ['steps', 'cfgscale']) {
            if (key in this.params) {
                input[key] = this.params[key];
            }
        }
        // Same rule for the Upscale row, with one difference: picking Off deletes the key (IgnoreIf "1"),
        // so "key in params" cannot tell a deliberate Off from "never touched". The pin set can. An
        // unpinned control keeps the preset value, which is also what the picklist displays.
        for (let key of MState.UpscalePinParams) {
            if (this.pinnedUpscale.has(key)) {
                if (key in this.params) {
                    input[key] = this.params[key];
                }
                else {
                    delete input[key];
                }
            }
        }
        // Anything edited after the preset was selected wins, including a clear.
        // Prompt text merges via applyPresetMap {value} wrapping and must not be replaced.
        // LoRA keys stay additive, so a weight edit does not drop the preset's LoRAs.
        for (let key of this.userTouched) {
            if (MState.PresetMergedKeys.includes(key)) {
                continue;
            }
            if (key in this.params) {
                let val = this.params[key];
                input[key] = Array.isArray(val) ? [...val] : val;
            }
            else {
                delete input[key];
            }
        }
        return input;
    }

    /** The value the active presets would write for one key, or undefined when none of them set it.
     * Later presets win. LoRA lists are concatenated by applyPresetMap and are not returned here. */
    presetParam(key) {
        let found = undefined;
        let seen = false;
        for (let i = 0; i < this.activePresets.length; i++) {
            let preset = this.presets.find(p => p.title == this.activePresets[i]);
            if (!preset || !preset.param_map || (typeof MControlNet != 'undefined' && MControlNet.isPreset(preset))) {
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(preset.param_map, key)) {
                found = preset.param_map[key];
                seen = true;
            }
        }
        return seen ? found : undefined;
    }

    /** True when an explicit post-preset value is what generation will use and it differs from the preset. */
    overrideDiffers(key, shown) {
        let explicit = this.userTouched.has(key)
            || ((key == 'steps' || key == 'cfgscale') && (key in this.params))
            || this.pinnedUpscale.has(key);
        if (!explicit) {
            return false;
        }
        let presetVal = this.presetParam(key);
        if (typeof presetVal == 'undefined') {
            return false;
        }
        return `${shown ?? ''}` != `${presetVal}`;
    }

    /** Marks one param as edited after the current preset.
     * Prompt text and LoRA list keys are ignored; applyPresetMap merges those. */
    touchParam(key) {
        if (!key || MState.PresetMergedKeys.includes(key)) {
            return;
        }
        this.userTouched.add(key);
    }

    /** Writes one param and marks that edit. Does not render or save. */
    setParam(key, value) {
        this.params[key] = value;
        this.touchParam(key);
    }

    /** Removes one param and marks the clear, so the preset's value is not put back at generate time. */
    unsetParam(key) {
        delete this.params[key];
        this.touchParam(key);
    }

    /** Drops post-preset overrides. The next generate uses the preset again until the user edits. */
    clearUserTouched() {
        this.userTouched.clear();
    }

    /** Builds a request from reusable settings, resolved dimensions, and the current image attachments. */
    buildGenInput() {
        let input = this.mergedParams();
        // First-frame MiniMax hybrid / FL2VA (Eros included) sizes the video from Video Resolution, not
        // from Aspect Ratio. With the param absent the server falls back to "Model Preferred", and MiniMax
        // H3's standard is square 960, so the /simple aspect stepper changed its label while the video stayed
        // 1:1. A start frame therefore sends "Image Aspect, Model Res": the pinned ratio fitted to the
        // model's pixel count (2:3 lands on 768x1152 for that square). The pin is the start frame's closest
        // aspect, or a later stepper tap. An explicit Image or Image Aspect value is left alone. Until
        // something pins the ratio, the preset's own aspect stays the default.
        let firstFrameVideoAspect = !!this.initImage
            && typeof MFramePrep != 'undefined' && MFramePrep.isLowResAspectContext();
        if (firstFrameVideoAspect && this.aspectPinned && this.params['aspectratio']) {
            input['aspectratio'] = this.params['aspectratio'];
            if (!MFramePrep.is360OrbitPreset() && this.params['sidelength'] != null && `${this.params['sidelength']}` != '') {
                input['sidelength'] = this.params['sidelength'];
            }
        }
        // Resolution. An aspect ratio on its own does nothing server-side: T2IParamInput.GetImageWidth only
        // consults the aspect table when a side length is ALSO present, and otherwise falls through to raw
        // width/height (default 512) - so a picked aspect ratio was silently ignored. Whenever a known
        // aspect ratio is active we therefore resolve a concrete side length and drop width/height, which is
        // both what the picker implies and what keeps the recorded metadata honest. 'Custom' is the opposite
        // case: the server ignores side length there, so it must not be sent.
        let aspect = input['aspectratio'];
        let sideLength = this.resolveSideLength(input);
        if (aspect && MState.AspectReferences[aspect]) {
            input['sidelength'] = `${sideLength}`;
            delete input['width'];
            delete input['height'];
        }
        else {
            // Ratios the server has no table entry for - the fork-added ones, and any ratio matched from a
            // prompt image - are resolved to concrete pixels here and sent as 'Custom'. The label the picker
            // shows is a client-side concept; the server only ever sees Custom plus a width and height.
            let ratio = MState.ExtraAspects[aspect] || (aspect == 'Custom' ? this.customRatio : 0);
            let dims = MState.dimsForRatio(ratio, sideLength);
            if (dims) {
                input['aspectratio'] = 'Custom';
                input['width'] = `${dims[0]}`;
                input['height'] = `${dims[1]}`;
            }
            delete input['sidelength'];
        }
        if (firstFrameVideoAspect) {
            let videoRes = `${input['videoresolution'] || ''}`;
            if (!videoRes || videoRes == 'Model Preferred') {
                input['videoresolution'] = 'Image Aspect, Model Res';
            }
        }
        if (this.promptImages.length > 0) {
            // Path entries must be output-root-relative (raw/..., Starred/..., inputs/...). A leftover
            // View/ URL or data URI here is what ValidateParam interpolates into the "string too long"
            // error, so strip known prefixes on the way out rather than trusting every stored value.
            let sent = [];
            for (let i = 0; i < this.promptImages.length; i++) {
                let img = this.promptImages[i];
                if (img.kind == 'path') {
                    let path = (typeof mImages != 'undefined' && mImages.urlToPath) ? (mImages.urlToPath(img.value) || img.value) : img.value;
                    if (path && !`${path}`.startsWith('data:')) {
                        sent.push(path);
                    }
                }
                else {
                    sent.push(img.value);
                }
            }
            if (sent.length > 0) {
                input['promptimages'] = sent;
            }
            else {
                delete input['promptimages'];
            }
        }
        else {
            delete input['promptimages'];
        }
        // Start/end video frames: same value-form and path-normalization rule as promptimages above, but each
        // is a single-Image param rather than a list entry.
        let sendFrame = (entry, key) => {
            if (!entry) {
                delete input[key];
                return;
            }
            if (entry.kind == 'path') {
                let path = (typeof mImages != 'undefined' && mImages.urlToPath) ? (mImages.urlToPath(entry.value) || entry.value) : entry.value;
                if (path && !`${path}`.startsWith('data:')) {
                    input[key] = path;
                }
                else {
                    delete input[key];
                }
            }
            else {
                input[key] = entry.value;
            }
        };
        sendFrame(this.initImage, 'initimage');
        sendFrame(this.videoEndImage, 'videoendimage');
        // A start frame with no explicit creativity means "use the frame as-is" - the whole point of supplying
        // one. A preset's own value (eg MiniMax H3 FL2VA's initimagecreativity: 0) must still win, so this only
        // fills the gap when nothing upstream of here (base params or a merged preset) already set it.
        if ('initimage' in input && !('initimagecreativity' in input)) {
            input['initimagecreativity'] = '0';
        }
        if (!this.seedLocked) {
            input['seed'] = '-1';
        }
        if (typeof mControlNet != 'undefined') {
            mControlNet.apply(input);
        }
        return input;
    }

    /** Maps a generated/history image's metadata back onto the state (Reuse Parameters). DOM-free simplified
     * port of currentimagehandler.js copy_current_image_params: parse, apply parameter_remaps renames, prefer
     * original_prompt/original_negativeprompt, drop prompt-syntax LoRAs (prompted_loras on modern images,
     * confinement==-1 on old ones) keeping the arrays index-aligned, fix missing aspectratio, then filter to
     * params the server actually reports (dropping nonreusable ones). Returns true on success. */
    applyMetadata(metadata) {
        try {
            let full = typeof metadata == 'string' ? JSON.parse(metadata) : metadata;
            let meta = full.sui_image_params || full;
            let extra = full.sui_extra_data || meta;
            let remaps = window.parameter_remaps || {};
            for (let key in remaps) {
                if (key in meta) {
                    meta[remaps[key]] = meta[key];
                    delete meta[key];
                }
            }
            if (extra.original_prompt) {
                meta.prompt = extra.original_prompt;
            }
            if (extra.original_negativeprompt) {
                meta.negativeprompt = extra.original_negativeprompt;
            }
            if (meta.loras) {
                let loras = MState.toList(meta.loras);
                let weights = MState.toList(meta.loraweights);
                let confinements = MState.toList(meta.lorasectionconfinement);
                let prompted = extra.prompted_loras || null;
                for (let i = loras.length - 1; i >= 0; i--) {
                    let isPrompted = prompted ? prompted.includes(loras[i]) : (confinements.length == loras.length && `${confinements[i]}` == '-1');
                    if (isPrompted) {
                        loras.splice(i, 1);
                        if (weights.length > i) {
                            weights.splice(i, 1);
                        }
                        if (confinements.length > i) {
                            confinements.splice(i, 1);
                        }
                    }
                }
                meta.loras = loras;
                meta.loraweights = weights;
                // Keep each remaining LoRA's section (Base/Refine); all-Full or misaligned lists are dropped.
                if (confinements.length == loras.length && confinements.some(c => `${c}` != '0')) {
                    meta.lorasectionconfinement = confinements;
                }
                else {
                    delete meta.lorasectionconfinement;
                }
            }
            if (!meta.aspectratio && meta.width && meta.height) {
                meta.aspectratio = 'Custom';
            }
            let clean = { 'prompt': '', 'images': this.params['images'] || '1', 'seed': '-1' };
            for (let key in meta) {
                let pm = this.paramMeta[key];
                if (!pm || pm.nonreusable) {
                    continue;
                }
                clean[key] = meta[key];
            }
            this.params = clean;
            this.control = { selection: 'inherit', values: {}, prepared: false, image: null };
            this.activePresets = [];
            this.clearUserTouched();
            this.changed();
            return true;
        }
        catch (e) {
            console.error('applyMetadata failed', e);
            return false;
        }
    }

    /** Resets one generation back to blank: prompt, negative, model, LoRAs, images, frames, resolution
     * picks, active presets, prompt images, and Simple grid config (axes, mode, backend, random seed,
     * and open sections). The filename prefix stays. It labels the session. Session data
     * and unrelated client prefs (haptics, image sort, resolved-prompt collapse, LoRA sort) stay too.
     * The More tab's Reset mobile client state is the full wipe: it clears storage and reloads. */
    resetParams() {
        // The filename prefix deliberately survives: this button means "start a fresh generation", and the
        // prefix is a label for the whole working session, not part of any one generation's settings.
        let keepPrefix = this.params['filenameprefix'];
        this.params = { 'prompt': '', 'images': '1', 'seed': '-1' };
        if (keepPrefix) {
            this.params['filenameprefix'] = keepPrefix;
        }
        this.activePresets = [];
        this.promptImages = [];
        this.control = { selection: 'inherit', values: {}, prepared: false, image: null };
        this.initImage = null;
        this.videoEndImage = null;
        this.seedLocked = false;
        this.aspectPinned = false;
        this.clearPinnedUpscale();
        this.clearUserTouched();
        this.customRatio = 0;
        if (typeof mGrid != 'undefined' && mGrid.reset) {
            mGrid.reset();
        }
        this.changed();
    }

    /** Records an explicit Upscale-row pick, including Off (the key is then absent). Other params are ignored. */
    pinUpscale(key) {
        if (MState.UpscalePinParams.includes(key)) {
            this.pinnedUpscale.add(key);
        }
    }

    /** Drops explicit upscale picks so the current preset's values show and apply. */
    clearPinnedUpscale() {
        this.pinnedUpscale.clear();
    }

    /** Re-fetches presets and starred models. Boot loads them once, but stars set from the genpage (or
     * another device) after that were invisible until a full reload - on an installed PWA that can be days.
     * Called when a picker opens: that is the moment staleness is visible, and the response is small.
     * Throttled so a picker opened repeatedly doesn't re-ask for the same answer. */
    refreshUserData() {
        let now = Date.now();
        if (this.userDataRefreshedAt && now - this.userDataRefreshedAt < 10 * 1000) {
            return;
        }
        this.userDataRefreshedAt = now;
        genericRequest('GetMyUserData', { 'includeAutocompletions': false }, data => {
            this.presets = data.presets || [];
            this.starredModels = data.starred_models || {};
            this.changed();
        }, 0, () => {
            // A failed refresh keeps the boot-time copy; nothing to report - the picker still works.
            this.userDataRefreshedAt = 0;
        });
    }

    /** The architecture group a preset belongs to: its title's leading folder segment ('ill/PLATT Pose' ->
     * 'ill'). Presets saved at the root of the preset list have no group and return ''. */
    static presetGroup(title) {
        let slash = `${title || ''}`.indexOf('/');
        return slash == -1 ? '' : title.substring(0, slash);
    }

    /** Case-insensitive natural ordering for visible preset and folder names. */
    static PresetNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

    /** Every group that has at least one preset, sorted. */
    presetGroups() {
        let groups = new Set();
        for (let preset of this.presets) {
            if (typeof MControlNet != 'undefined' && MControlNet.isPreset(preset)) {
                continue;
            }
            let group = MState.presetGroup(preset.title);
            if (group) {
                groups.add(group);
            }
        }
        return [...groups].sort(MState.PresetNameCollator.compare);
    }

    /** A model name with its file extension removed, folders kept. The two sources of model names disagree:
     * ListT2IParams and ListModels report 'qwen/Foo.safetensors', while a preset's param_map stores
     * 'qwen/Foo'. Comparing them raw silently fails to match, which is what made the architecture filter
     * resolve every preset group to zero compat classes and therefore filter nothing at all. Anything
     * comparing a preset's model against a listed model must normalise both sides through this. */
    static stripModelExt(name) {
        return `${name || ''}`.replace(/\.(safetensors|ckpt|sft|gguf|engine|pt|bin)$/i, '');
    }

    /** True when two model-name strings name the same file, ignoring a trailing weight-file extension.
     * Presets, starred_models, and ListModels do not agree on whether the extension is present. */
    static sameModel(a, b) {
        return MState.stripModelExt(a) == MState.stripModelExt(b);
    }

    /** Leading folder segment of a model path ('ill/foo.safetensors' -> 'ill'). Empty for a root file. */
    static modelFolder(name) {
        let n = MState.stripModelExt(name);
        let slash = n.indexOf('/');
        return slash == -1 ? '' : n.substring(0, slash);
    }

    /** starKey'd model name -> compat class, for one subtype. Built once and cached.
     * This has to be a map, not a scan: filterByArch calls compatClassOf once per model, so a linear scan
     * made it O(models^2) - 18,561 LoRAs measured at 3,972 ms per call on desktop, and it runs on every
     * keystroke in the picker search. Cleared by loadParamMeta, which is the only thing that replaces
     * `models`/`modelClasses`. */
    compatMapFor(subtype) {
        if (!this.compatCache[subtype]) {
            let map = new Map();
            let arch = new Map();
            for (let entry of (this.models[subtype] || [])) {
                let clazz = this.modelClasses[entry[1]];
                let key = MState.starKey(entry[0]);
                map.set(key, clazz && clazz.compat_class ? clazz.compat_class : null);
                arch.set(key, entry[1] || '');
            }
            this.compatCache[subtype] = map;
            this.archIdCache[subtype] = arch;
        }
        return this.compatCache[subtype];
    }

    /** Architecture id from the boot list ('anima-2.9b/lora'), or '' when this name is not in it.
     * ListModels rows carry their own `architecture`; this is the fallback for name-only stubs. */
    archIdOf(subtype, modelName) {
        if (!modelName) {
            return '';
        }
        this.compatMapFor(subtype);
        let map = this.archIdCache[subtype];
        return map ? (map.get(MState.starKey(modelName)) || '') : '';
    }

    /** The per-class half of genpage `isModelArchCorrect`: exact `compat_class` on a sub-model (architecture
     * contains '/'), plus the same VAE and Chroma allowances. A base model, or a row with no class,
     * counts as compatible. `anima`, `anima-2.9b`, and `anima-3.8b` are one family: a sub-model of any of
     * them matches a checkpoint of any of them. Every other architecture stays an exact compare.
     * This compares against ONE active class; the any-enabled-model union that
     * `isModelArchCorrect` applies across its model parameters lives in `rowMatchesActive`. */
    static compatMatches(architecture, modelCompat, curCompat) {
        if (!modelCompat || !curCompat) {
            return true;
        }
        let arch = `${architecture || ''}`;
        if (arch.indexOf('/') == -1) {
            return true;
        }
        if (arch.endsWith('/vae') && modelCompat.startsWith('stable-diffusion-v3') && curCompat.startsWith('stable-diffusion-v3')) {
            return true;
        }
        if (arch.endsWith('/vae') && modelCompat.startsWith('flux-1') && curCompat.startsWith('hidream-i1')) {
            return true;
        }
        if (arch.endsWith('/lora') && modelCompat.startsWith('flux-1') && curCompat.startsWith('chroma')) {
            return true;
        }
        if ((modelCompat == 'anima' || modelCompat == 'anima-2.9b' || modelCompat == 'anima-3.8b')
            && (curCompat == 'anima' || curCompat == 'anima-2.9b' || curCompat == 'anima-3.8b')) {
            return true;
        }
        return modelCompat == curCompat;
    }

    /** Whether one picker row fits the models the next generation will use - the same any-enabled-model
     * rule as genpage `isModelArchCorrect`: compatible if it matches the compat class of ANY Stable-Diffusion
     * model parameter in play (Model, Refiner Model, Video Model, ...), not only the main checkpoint.
     * `curCompat` is an array of classes (or one class string); omitted, it is `activeModelCompats()`.
     * Null/empty means nothing to go on, so every row is compatible.
     * Checkpoints are always kept, matching the main Models tab (it does not dim Stable-Diffusion).
     * A LoRA/ControlNet/VAE whose class id has no '/' is still a sub-model: the id is only a label.
     * Treating a slash-less id as a base model would mark it compatible with every checkpoint, not
     * only the Anima family. */
    rowMatchesActive(model, subtype, curCompat) {
        if (subtype == 'Stable-Diffusion') {
            return true;
        }
        let cur = curCompat == undefined ? this.activeModelCompats() : curCompat;
        let classes = Array.isArray(cur) ? cur : (cur ? [cur] : []);
        if (classes.length == 0) {
            return true;
        }
        let compat = (model && model.compat_class) || this.compatClassOf(subtype, model && model.name);
        if (!compat) {
            return true;
        }
        let arch = (model && model.architecture) || this.archIdOf(subtype, model && model.name) || '';
        if (arch.indexOf('/') == -1) {
            arch = subtype == 'VAE' ? 'x/vae' : (subtype == 'ControlNet' ? 'x/controlnet' : 'x/lora');
        }
        for (let c of classes) {
            if (MState.compatMatches(arch, compat, c)) {
                return true;
            }
        }
        return false;
    }

    /** Stable sort: rows the active models can load come first. Star order inside each group is kept,
     * so call this after starredFirst. Copies, so a cached ListModels array is not reordered in place. */
    compatFirst(list, subtype) {
        if (!list || subtype == 'Stable-Diffusion') {
            return list;
        }
        let cur = this.activeModelCompats();
        if (cur.length == 0) {
            return list;
        }
        let rank = (model) => this.rowMatchesActive(model, subtype, cur) ? 0 : 1;
        return list.slice().sort((a, b) => rank(a) - rank(b));
    }

    /** The compat class of one model, via the class id that ListT2IParams already shipped alongside it.
     * Null when the model is unknown or its class declares no compat class. Uses no extra request: both
     * `models` and `modelClasses` are loaded once at boot. */
    compatClassOf(subtype, modelName) {
        if (!modelName) {
            return null;
        }
        return this.compatMapFor(subtype).get(MState.starKey(modelName)) || null;
    }

    /** The compat classes an architecture group covers, inferred from the checkpoints its presets select.
     * Empty when the group names no resolvable model - callers must treat empty as "don't filter" rather
     * than "match nothing", or a group of presets that only set a sampler would hide every model. */
    groupCompatClasses(group) {
        let classes = new Set();
        if (!group) {
            return classes;
        }
        for (let preset of this.presets) {
            if (MState.presetGroup(preset.title) != group || !preset.param_map) {
                continue;
            }
            let compat = this.compatClassOf('Stable-Diffusion', preset.param_map['model']);
            if (compat) {
                classes.add(compat);
            }
        }
        return classes;
    }

    /** Leading-folder -> compat classes actually seen on disk (checkpoints and LoRAs that have a class).
     * Complements presetGroups(): a LoRA folder like Klein/ with no presets still counts as a known
     * architecture once any model in it declares a class, so Limited mode can hard-hide it. */
    folderCompatClasses() {
        if (this.folderCompatCache) {
            return this.folderCompatCache;
        }
        let map = new Map();
        let add = (subtype) => {
            for (let entry of (this.models[subtype] || [])) {
                let folder = MState.modelFolder(entry[0]).toLowerCase();
                if (!folder) {
                    continue;
                }
                let clazz = this.modelClasses[entry[1]];
                let compat = clazz && clazz.compat_class ? clazz.compat_class : null;
                if (!compat) {
                    continue;
                }
                if (!map.has(folder)) {
                    map.set(folder, new Set());
                }
                map.get(folder).add(compat);
            }
        };
        add('Stable-Diffusion');
        add('LoRA');
        this.folderCompatCache = map;
        return map;
    }

    /** Drops a laptop suffix (-lf or -lt) from a lowercased architecture folder with a base name. */
    static archFolderFamily(name) {
        if (name.length > 3 && (name.endsWith('-lf') || name.endsWith('-lt'))) {
            return name.slice(0, -3);
        }
        return name;
    }

    /** Allows a name-based twin unless both preset groups resolve to disjoint checkpoint classes. */
    canAliasArchFolder(classes, twinGroup) {
        let twinClasses = this.groupCompatClasses(twinGroup);
        return classes.size == 0 || twinClasses.size == 0 || MState.setHasAny(classes, twinClasses);
    }

    /** Filters a ListModels result down to the selected architecture.
     *
     * Folder prefix is the first gate, because that is how the architecture picker itself is defined (the
     * leading segment of preset titles: 'ill/PLATT Pose' -> 'ill') and how this library is laid out on disk.
     * Compat class alone cannot tell Illustrious from Pony from Anima - they all report SDXL - so a qwen or
     * flux LoRA sitting in its own folder used to survive an 'ill' filter whenever it had no class, or the
     * wrong shared one. A model whose first folder is a *different* known group is out. A model in the
     * selected folder family is in, even if its class is missing.
     *
     * Models outside any known group still use compat class. Unknown class is kept: unknown is not the same
     * as incompatible, and silently hiding a model the user can see in the full UI is worse than showing one
     * extra. An empty class set still means "don't class-filter" - a group whose presets set no checkpoint
     * would otherwise hide everything that isn't in that folder. */
    filterByArch(models, subtype, group = this.archFilter) {
        if (!group) {
            return models;
        }
        // Case-folded on both sides: the filter's group names come from preset titles and the folders from
        // disk paths, and 'Flux2/' vs a 'flux2/...' preset group is the same architecture, not a different one.
        let filterFolder = group.toLowerCase();
        let filterFamily = MState.archFolderFamily(filterFolder);
        let groups = new Map(this.presetGroups().map(group => [group.toLowerCase(), group]));
        let groupClasses = this.groupCompatClasses(group);
        let folderClasses = this.folderCompatClasses();
        let prefixFolder = '';
        let prefixClasses = null;
        // Keep the existing laptop-suffix rule for groups that end in -lf or -lt.
        if (subtype == 'LoRA' && filterFamily == filterFolder) {
            let family = '';
            for (let folder of [...groups.keys(), ...folderClasses.keys()]) {
                if (folder.length > family.length && (filterFolder.startsWith(`${folder}_`) || filterFolder.startsWith(`${folder}-`))) {
                    family = folder;
                }
            }
            if (family) {
                let familyClasses = this.groupCompatClasses(groups.get(family));
                if (familyClasses.size == 0 && folderClasses.has(family)) {
                    familyClasses = folderClasses.get(family);
                }
                if (groupClasses.size == 0 || familyClasses.size == 0 || MState.setHasAny(groupClasses, familyClasses)) {
                    prefixFolder = family;
                    prefixClasses = familyClasses;
                }
            }
        }
        let prefixFamily = MState.archFolderFamily(prefixFolder);
        let classes = groupClasses;
        if (classes.size == 0 && subtype == 'LoRA') {
            classes = prefixClasses || (!groups.has(filterFolder) && folderClasses.get(filterFolder)) || classes;
        }
        // Starred models are NOT exempt: Limited means Limited. A starred Flux LoRA under an ill filter
        // used to stay on screen with a star badge and look like the filter was broken. Favourites still
        // float to the top of whatever remains (starredFirst after this filter), and "tap to show all"
        // restores the full list including starred other-arch rows.
        return models.filter(model => {
            let folder = MState.modelFolder(model.name).toLowerCase();
            // Each laptop-suffix folder is its own twin. A missing -lf group has no classes, so
            // canAliasArchFolder would allow it, and that must not also open a present -lt group
            // whose checkpoint classes are disjoint.
            let family = MState.archFolderFamily(folder);
            let twinGroup = groups.get(folder);
            if (folder == filterFolder || (prefixFolder && folder == prefixFolder)
                || (family == filterFamily && this.canAliasArchFolder(groupClasses, twinGroup))
                || (family == prefixFamily && prefixClasses && this.canAliasArchFolder(groupClasses, twinGroup)
                    && this.canAliasArchFolder(prefixClasses, twinGroup))) {
                return true;
            }
            // Other known preset-group folders are out (ill vs qwen vs anima), even when untagged.
            if (twinGroup) {
                return false;
            }
            // Folders with no presets (Klein/, Flux/ laid out by hand) still count as other-architecture
            // once any model in them declares a class that this arch group's checkpoints never use.
            if (folder && folderClasses.has(folder) && classes.size > 0) {
                let observed = folderClasses.get(folder);
                let overlap = false;
                for (let c of observed) {
                    if (classes.has(c)) {
                        overlap = true;
                        break;
                    }
                }
                if (observed.size > 0 && !overlap) {
                    return false;
                }
            }
            if (classes.size == 0) {
                return true;
            }
            let compat = this.compatClassOf(subtype, model.name);
            return !compat || classes.has(compat);
        });
    }

    /** The compat class of the checkpoint the next generation will actually use, or null when there is
     * nothing to go on (no model picked, or its class declares no compat class).
     *
     * Read through buildGenInput rather than off params['model'] for the same reason renderModelButton does:
     * an active preset applies AFTER the manual pick, so a preset that sets its own checkpoint is the one
     * that decides which LoRAs will load.
     *
     * Deliberately singular and main-checkpoint-only: the Prompt Coach picks ONE doctrine profile from it.
     * Compatibility filtering uses `activeModelCompats()` instead. */
    activeModelCompat() {
        return this.compatClassOf('Stable-Diffusion', this.buildGenInput()['model']);
    }

    /** Deduped compat classes of every Stable-Diffusion model parameter the next generation will send: the
     * main `model` plus Refiner Model, Video Model, Video Swap Model, Segment Model, ... Empty when none
     * resolves. This is the set genpage `isModelArchCorrect` checks a LoRA/VAE against, so a LoRA for the
     * refiner's architecture is not hidden just because the main checkpoint is something else.
     *
     * Read through buildGenInput for the reason activeModelCompat does: a preset that sets `refinermodel` is
     * applied after the manual picks and counts. A sentinel like '(Use Base)' has no compat class and adds
     * nothing. `model` is always examined, even before `paramMeta` has landed or when it lacks the entry. */
    activeModelCompats() {
        let input = this.buildGenInput();
        let classes = [];
        // Main checkpoint first, so the label that names these classes reads the same on every render.
        let keys = Object.keys(input).filter(k => k != 'model');
        if ('model' in input) {
            keys.unshift('model');
        }
        for (let key of keys) {
            if (key != 'model') {
                let meta = this.paramMeta[key];
                if (!meta || meta.type != 'model' || meta.subtype != 'Stable-Diffusion') {
                    continue;
                }
            }
            let value = input[key];
            if (typeof value != 'string') {
                continue;
            }
            let compat = this.compatClassOf('Stable-Diffusion', value);
            if (compat && !classes.includes(compat)) {
                classes.push(compat);
            }
        }
        return classes;
    }

    /** Whether any of the iterable `classes` is in `set`. */
    static setHasAny(set, classes) {
        for (let c of classes) {
            if (set.has(c)) {
                return true;
            }
        }
        return false;
    }

    /** Filters a model list down to what the active models can actually load.
     *
     * This is the same compat-class rule SwarmUI itself uses to decide whether a LoRA applies, so an SDXL
     * LoRA against a Qwen checkpoint is not a near miss to be sorted lower - it simply does not load. It is a
     * class filter. By default it uses the any-enabled-model union from `activeModelCompats()` (main plus
     * refiner, video, ...), the same as genpage `isModelArchCorrect`. A caller can pass specific classes.
     *
     * A model's own known compat class is authoritative. Folder and preset-group evidence is only a fallback
     * for models with unknown class metadata. This matters when several incompatible variants share one
     * folder. Untagged models outside any known group are still kept (unknown is not incompatible). Starred
     * models are NOT exempt: Limited means Limited (same rule as filterByArch). Favourites still sort first
     * among survivors; "tap to show all" reveals the rest. */
    filterByModelCompat(models, subtype, compats = this.activeModelCompats()) {
        if (compats.length == 0) {
            return models;
        }
        let groupClasses = new Map();
        for (let group of this.presetGroups()) {
            groupClasses.set(group.toLowerCase(), this.groupCompatClasses(group));
        }
        let folderClasses = this.folderCompatClasses();
        return models.filter(model => {
            let modelCompat = (model && model.compat_class) || this.compatClassOf(subtype, model.name);
            if (modelCompat) {
                return this.rowMatchesActive(model, subtype, compats);
            }
            let folder = MState.modelFolder(model.name).toLowerCase();
            // Preset-group folder whose checkpoints never use any of these compats: hard-hide untagged models.
            if (folder && groupClasses.has(folder)) {
                let classes = groupClasses.get(folder);
                let overlap = MState.setHasAny(classes, compats);
                if (classes.size > 0 && !overlap) {
                    return false;
                }
                if (overlap) {
                    return true;
                }
            }
            // Same rule from disk evidence: Klein/Flux folders with no presets still hard-hide under an
            // SDXL checkpoint when every classed model in that folder is a different architecture.
            if (folder && folderClasses.has(folder)) {
                let observed = folderClasses.get(folder);
                let overlap = MState.setHasAny(observed, compats);
                if (observed.size > 0 && !overlap) {
                    return false;
                }
                if (overlap) {
                    return true;
                }
            }
            return true;
        });
    }

    /** Fresh Prompt Coach preference block. `schemaVersion` guards `load()`: a future shape change bumps it,
     * and a persisted blob at an old version is discarded rather than misread as the new shape. */
    static defaultPromptGuide() {
        return {
            'schemaVersion': 1,
            /** Normalized checkpoint path -> confirmed profile id ('anima-base'/'anima-aesthetic'/'anima-turbo'). */
            'checkpointProfiles': {},
            /** Normalized LoRA name (MState.starKey) -> user-assigned role (Character/Series/Artist/Style).
             * A LoRA with no entry here reads as 'General' (m_coach.js MCoach.getLoraRole). */
            'loraRoles': {},
            /** Profile family (eg 'anima') -> last-picked mode ('tags'/'natural'/'hybrid'). */
            'modeByFamily': {},
            /** User-authored custom profiles (m_coach.js MCoach.addCustomProfile), id -> profile object in the
             * same shape as MCoach.PROFILES. Additive to schemaVersion 1 - an old blob missing this key still
             * loads cleanly via Object.assign(defaultPromptGuide(), ...) in load() below. */
            'customProfiles': {}
        };
    }

    /** One model name reduced to the form starred-name matching runs on: extension stripped, lowercased,
     * backslashes folded to forward slashes. The genpage stars whatever string its ListModels happened to
     * report, and that disagrees with this client's ListModels in more ways than the extension - Windows
     * paths can differ in separator, and a model renamed only by case keeps its old starred entry. Every
     * one of those mismatches used to read as "my favorite isn't pinned". Case-folding cannot collide two
     * genuinely different models unless they share a filename up to case, which the filesystem forbids. */
    static starKey(name) {
        return MState.stripModelExt(name).replaceAll('\\', '/').toLowerCase();
    }

    /** Starred names for one subtype, as starKey forms. SetStarredModels stores whatever name the genpage's
     * star button had - ListModels' full name, usually with .safetensors - but presets and some older rows
     * omit it. Matching only the exact string dropped every favourite whose stored form disagreed, which on
     * a 120-row cap looks like "my stars are missing". */
    starredNameSet(subtype) {
        let set = new Set();
        let starred = this.starredModels[subtype];
        if (!starred) {
            return set;
        }
        for (let i = 0; i < starred.length; i++) {
            set.add(MState.starKey(starred[i]));
        }
        return set;
    }

    /** Whether a model is starred - extension-, case-, and separator-insensitive. */
    isStarred(subtype, name) {
        if (!name) {
            return false;
        }
        return this.starredNameSet(subtype).has(MState.starKey(name));
    }

    /** Lifts starred models to the front of a picker list, leaving everything else in the order it arrived.
     *
     * This is ordering, not filtering: the pickers cap how many rows they render (MCreate.ListCap), so on a
     * library of any size a starred model living late in the alphabet was simply never on screen unless you
     * searched for it by name - which defeats the point of starring it. Sorted before the cap, deliberately.
     *
     * Array.sort is stable (spec-guaranteed since ES2019), so ties keep the server's own sortBy: Name order
     * and this stays a lift rather than a reshuffle. Returns a copy: the caller's list is the cached
     * ListModels result, and reordering that in place would make the cache order depend on view history. */
    starredFirst(list, subtype) {
        let set = this.starredNameSet(subtype);
        if (set.size == 0) {
            return list;
        }
        let hit = (name) => set.has(MState.starKey(name));
        return list.slice().sort((a, b) => (hit(b.name) ? 1 : 0) - (hit(a.name) ? 1 : 0));
    }

    /** Active LoRAs as [{name, weight, confinement}] from the index-aligned params arrays. confinement is the
     * section ID string: '0' Full (every section), '5' Base only, '1' Refiner only. */
    getLoras() {
        let names = MState.toList(this.params['loras']);
        let weights = MState.toList(this.params['loraweights']);
        let confinements = MState.toList(this.params['lorasectionconfinement']);
        return names.map((name, i) => ({ 'name': name, 'weight': weights.length > i ? parseFloat(weights[i]) || 1 : 1,
            'confinement': confinements.length > i && `${confinements[i]}` != '' ? `${confinements[i]}` : '0' }));
    }

    /** Writes [{name, weight}] back into the params arrays (or removes them when empty). */
    setLoras(loras) {
        if (loras.length == 0) {
            delete this.params['loras'];
            delete this.params['loraweights'];
            delete this.params['lorasectionconfinement'];
        }
        else {
            this.params['loras'] = loras.map(l => l.name);
            this.params['loraweights'] = loras.map(l => `${l.weight}`);
            // Only sent when something is confined, so an all-Full stack produces the same request as before.
            let confinements = loras.map(l => `${l.confinement ?? '0'}`);
            if (confinements.some(c => c != '0')) {
                this.params['lorasectionconfinement'] = confinements;
            }
            else {
                delete this.params['lorasectionconfinement'];
            }
        }
        this.changed();
    }

    /** Persists reusable state to localStorage. Data-URI prompt images are deliberately not persisted (size). */
    save() {
        try {
            let data = {
                'params': this.params,
                'activePresets': this.activePresets,
                'seedLocked': this.seedLocked,
                'aspectPinned': this.aspectPinned,
                'pinnedUpscale': [...this.pinnedUpscale],
                'customRatio': this.customRatio,
                'archFilter': this.archFilter,
                'promptImagePaths': this.promptImages.filter(img => img.kind == 'path').map(img => img.value),
                'initImagePath': this.initImage && this.initImage.kind == 'path' ? this.initImage.value : null,
                'videoEndImagePath': this.videoEndImage && this.videoEndImage.kind == 'path' ? this.videoEndImage.value : null,
                'promptGuide': this.promptGuide,
                'genTarget': this.genTarget,
                'control': { selection: this.control.selection, values: this.control.values, prepared: this.control.prepared,
                    image: this.control.image?.kind == 'path' ? this.control.image : null },
            };
            localStorage.setItem('m_client_state', JSON.stringify(data));
            this.saveFailed = false;
        }
        catch (e) {
            console.error('state save failed', e);
            // Warn once per failure run, not on every keystroke: save() is called from changed(), so a full
            // localStorage (or Safari private mode, where setItem throws outright) would otherwise repaint the
            // error strip continuously. Silence here used to mean the prompt/preset state stopped persisting
            // with nothing to show for it, and the next load quietly restored a stale copy instead.
            if (!this.saveFailed) {
                this.saveFailed = true;
                mUI.warn('Settings are not being saved on this device - browser storage is full or blocked.');
            }
        }
    }

    /** Restores persisted state. */
    load() {
        try {
            let raw = localStorage.getItem('m_client_state');
            if (!raw) {
                return;
            }
            let data = JSON.parse(raw);
            if (data.params) {
                this.params = data.params;
            }
            // Sliced to one: this client is single-preset (see MCreate.renderPresets), and a state file
            // written before that change can still carry a whole merge stack that nothing on screen shows.
            this.activePresets = (data.activePresets || []).slice(0, 1);
            if (data.control && typeof MControlNet != 'undefined') {
                let image = data.control.image;
                this.control = { selection: typeof data.control.selection == 'string' ? data.control.selection : 'inherit',
                    values: MControlNet.settings(data.control.values), prepared: !!data.control.prepared,
                    image: image?.kind == 'path' && typeof image.value == 'string' && !image.value.startsWith('data:') ? image : null };
            }
            this.seedLocked = !!data.seedLocked;
            this.clearUserTouched();
            this.aspectPinned = !!data.aspectPinned;
            this.pinnedUpscale = new Set(
                (Array.isArray(data.pinnedUpscale) ? data.pinnedUpscale : [])
                    .filter(key => MState.UpscalePinParams.includes(key))
            );
            this.customRatio = data.customRatio || 0;
            this.archFilter = data.archFilter || '';
            this.promptImages = (data.promptImagePaths || []).map(path => ({ 'kind': 'path', 'value': path }));
            this.initImage = data.initImagePath ? { 'kind': 'path', 'value': data.initImagePath } : null;
            this.videoEndImage = data.videoEndImagePath ? { 'kind': 'path', 'value': data.videoEndImagePath } : null;
            // A blob written before the Coach shipped, or at a future incompatible schema, is discarded rather
            // than misread - the coach re-learns per-checkpoint choices rather than trusting a shape it does
            // not recognize.
            this.promptGuide = (data.promptGuide && data.promptGuide.schemaVersion == 1)
                ? Object.assign(MState.defaultPromptGuide(), data.promptGuide) : MState.defaultPromptGuide();
            // Anything unrecognized falls back to the hub rather than being trusted: a stored target can name
            // a backend that has since been deleted, and "run here" is the safe reading of a bad value.
            this.genTarget = MState.normalizeGenTarget(data.genTarget);
            // A state file written before the target existed can carry a hand-pinned backend id. It is dead
            // now (doGenerate rewrites the key from genTarget on every send) but would still show up in the
            // params readout as a pin that does nothing, so it is dropped on read.
            delete this.params['exactbackendid'];
        }
        catch (e) {
            console.error('state load failed', e);
            // A corrupt/unparseable blob would otherwise be re-read and re-fail on every boot with no sign.
            // Drop it so the client starts clean next time, and say so - the user's prompt and preset
            // selections are gone either way, and finding that out silently is worse.
            try {
                localStorage.removeItem('m_client_state');
            }
            catch (e2) {
                console.error('state reset failed', e2);
            }
            mUI.warn('Saved mobile settings could not be read and have been reset.');
        }
    }
}

/** Upscale params an explicit /simple pick beats the active preset for.
 * refinerupscale and refinerupscalemethod are the Create row. seedvrupscale is the other numeric
 * upscale (same IgnoreIf "1"); the row does not write it, but a pin recorded for it is honored. */
MState.UpscalePinParams = ['refinerupscale', 'refinerupscalemethod', 'seedvrupscale'];

/** Params whose preset apply is a merge, so a later edit must not replace it.
 * LoRA lists are concatenated. Prompt text merges via applyPresetMap {value} wrapping and must not be replaced. */
MState.PresetMergedKeys = ['loras', 'loraweights', 'lorasectionconfinement', 'prompt', 'negativeprompt'];

/** Reference width/height per aspect ratio at a 512 side length. UPSTREAM COUPLING: this table and the
 * scaling math in resolutionFor must stay identical to T2IParamInput.ResolutionAspectReferences (C#) and
 * to aspectRatios in genpage params.js - the server does the real computation, this copy only powers the
 * on-screen readout, so a drift here shows up as a readout that lies about the output size. */
MState.AspectReferences = {
    '1:1': [512, 512],
    '4:3': [576, 448],
    '3:2': [608, 416],
    '8:5': [608, 384],
    '16:9': [672, 384],
    '21:9': [768, 320],
    '3:4': [448, 576],
    '2:3': [416, 608],
    '5:8': [384, 608],
    '9:16': [384, 672],
    '9:21': [320, 768]
};

/** Fork-added aspect ratios the server's table does not carry, label -> width/height. These cannot be sent
 * as an aspectratio value (the server would not recognise them and would silently fall back to raw
 * width/height), so buildGenInput converts them to 'Custom' plus computed pixels. */
MState.ExtraAspects = {
    '3:1': 3 / 1,
    '2:1': 2 / 1,
    '7:4': 7 / 4,
    '7:5': 7 / 5,
    '5:7': 5 / 7,
    '4:7': 4 / 7,
    '1:2': 1 / 2,
    '1:3': 1 / 3
};

mState = new MState();
