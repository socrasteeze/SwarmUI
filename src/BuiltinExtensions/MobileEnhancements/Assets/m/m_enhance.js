/** MobileEnhancements standalone client - Prompt Enhance for /simple.
 * Rewrites the typed idea via the same ListPromptEnhanceStatus / EnhancePrompt API the desktop
 * promptenhance.js uses, presented as a slim pill beside the Prompt heading and a bottom sheet.
 * Coach (and its Tags tools) remains reachable from More > Prompt Coach.
 */
class MEnhance {

    constructor() {
        /** The Enhance pill in the Create prompt header. */
        this.pillEl = null;
        /** Whether a resolved profile is available (unhealthy endpoints still leave this true). */
        this.buttonEnabled = false;
        /** Title / reason text mirrored onto the pill. */
        this.buttonReason = 'Loading Prompt Enhance status...';
        /** Manual profile override id, or '' for automatic. Session-only, same rule as desktop: a model
         * change clears it, and a saved localStorage value is not read (that was sticking MiniMax H3 onto
         * a later Krea preset). */
        this.profileOverride = '';
        /** Effective model the current override was chosen against, or null before the first status check. */
        this.trackedModel = null;
        /** Display name of the profile automatic resolution last chose. */
        this.resolvedDisplay = '';
        /** Video profile status and the model and override it applies to. */
        this.statusProfileKey = null;
        this.statusIsVideo = null;
        try {
            localStorage.removeItem('promptenhance_profile_override');
        }
        catch (e) {
            // Storage can be unavailable. The override is memory-only either way.
        }
        /** Enhance Strength: faithful / expand / full. */
        this.strength = this.pref('strength', 'full');
        /** Writer endpoint id. Same localStorage key and default as the desktop panel. */
        this.endpointOverride = this.pref('endpoint', 'orca-27b');
        /** Writer select while the sheet is open, or null. */
        this.endpointSelect = null;
        /** Enabled endpoints from the last status reply. */
        this.writerEndpoints = [];
        /** Writer mode saved under the same localStorage key as the desktop control. */
        this.writeMode = this.normalizeWriteMode(this.pref('write_mode', 'auto'));
        /** Profiles list from the last successful status reply (for the sheet select). */
        this.profiles = [];
        /** Allowed strengths from the last status reply. */
        this.allowedStrengths = ['faithful', 'expand', 'full'];
        /** The active EnhancePrompt run, or null. */
        this.run = null;
        /** Last Enhance error sent to the shared header. Leave errors from other actions alone. */
        this.lastError = null;
        /** Most recent terminal result frame, or null. */
        this.lastResult = null;
        /** Whether Apply is currently allowed. */
        this.applyEnabled = false;
        /** Live sheet DOM bits while a sheet is open; null when closed. */
        this.sheet = null;
        /** Debounce / sequencing for ListPromptEnhanceStatus, matching desktop. */
        this.statusTimer = null;
        this.lastStatusCall = 0;
        this.statusRequestSeq = 0;
        this.statusBackend = null;
        /** Prompt text most recently applied, so provenance clears when the user edits away from it. */
        this.appliedEnhancedText = null;
        this.clearProvenanceListener = null;
        this.pillListenerBound = false;
    }

    pref(key, fallback) {
        let stored = localStorage.getItem(`promptenhance_${key}`);
        return stored == null ? fallback : stored;
    }

    setPref(key, value) {
        localStorage.setItem(`promptenhance_${key}`, value);
    }

    /** Uses the saved Simple Auto setting or the selected preset's suffix default. */
    autoEnabled(title = mState.activePresets[0]) {
        if (!title) {
            return false;
        }
        let fallback = title.toLowerCase().endsWith('-a') ? 'on' : 'off';
        return this.pref(`simple_auto_${title}`, fallback) == 'on';
    }

    /** Shows the selected preset's setting while the sheet is open. */
    renderAutoToggle() {
        let toggle = this.sheet?.autoToggle;
        if (!toggle) {
            return;
        }
        let title = mState.activePresets[0];
        let enabled = this.autoEnabled(title);
        toggle.disabled = !title;
        toggle.setAttribute('aria-checked', String(enabled));
        toggle.textContent = enabled ? 'On' : 'Off';
    }

    /** Effective checkpoint the same way Coach / Create resolve it. */
    effectiveModel() {
        try {
            return (mState.buildGenInput()['model'] || '') + '';
        }
        catch (e) {
            return (mState.params['model'] || '') + '';
        }
    }

    /** Uses the stable remote parent even when the backend snapshot is absent. */
    effectiveBackend() {
        let target = MState.normalizeGenTarget(mState.genTarget);
        if (target.kind == 'remote') {
            return `${target.parent}`;
        }
        let resolved = mState.resolveGenTarget();
        return resolved.id == null ? '' : `${resolved.id}`;
    }

    /** Normalizes a stored writer mode across both profile types. */
    normalizeWriteMode(mode) {
        let value = `${mode == null ? '' : mode}`.trim().toLowerCase();
        return ['auto', 't2i', 'edit', 'first_frame', 'reference'].includes(value) ? value : 'auto';
    }

    /** A mode saved for the other profile type acts as Auto. */
    selectedWriteMode(isVideo) {
        let mode = this.normalizeWriteMode(this.writeMode);
        if (isVideo ? mode == 't2i' || mode == 'edit' : mode == 'first_frame' || mode == 'reference') {
            return 'auto';
        }
        return mode;
    }

    /** Auto is edit when the generation already has a reference image, otherwise text-to-image. */
    resolvedWriteMode(hasImages) {
        let mode = this.normalizeWriteMode(this.writeMode);
        if (mode == 'edit' || mode == 't2i') {
            return mode;
        }
        return hasImages ? 'edit' : 't2i';
    }

    /** Uses current status, with a fallback for an explicit H3 override awaiting status. */
    isVideoProfile() {
        let key = JSON.stringify([this.effectiveModel(), this.profileOverride]);
        if (this.statusProfileKey == key && this.statusIsVideo != null) {
            return this.statusIsVideo;
        }
        return this.profileOverride == 'minimax-h3';
    }

    /** Collects images and roles from the same generation input. Video uses four slots total.
     * Image edits include the frames and up to four prompt images so the server can select by role. */
    referenceImages(isVideo = false) {
        let images = [];
        let roles = [];
        let limit = 4;
        let add = (role, value) => {
            if (images.length >= limit || value == null || `${value}` == '') {
                return;
            }
            images.push(`${value}`);
            roles.push(role);
            if (!isVideo && role != 'picture') {
                limit++;
            }
        };
        try {
            let input = mState.buildGenInput();
            if (input) {
                add('init', input['initimage']);
                add('end', input['videoendimage']);
                let prompts = input['promptimages'];
                if (Array.isArray(prompts)) {
                    for (let i = 0; i < prompts.length; i++) {
                        add('picture', prompts[i]);
                    }
                }
                else {
                    add('picture', prompts);
                }
                return { images, roles };
            }
        }
        catch (e) {
            // Fall through to the raw client state.
        }
        try {
            if (mState.initImage) {
                add('init', mState.initImage.value);
            }
            if (mState.videoEndImage) {
                add('end', mState.videoEndImage.value);
            }
            let list = mState.promptImages || [];
            for (let i = 0; i < list.length; i++) {
                if (list[i]) {
                    add('picture', list[i].value);
                }
            }
        }
        catch (e) {
            // No generation state yet.
        }
        return { images, roles };
    }

    /** Mode fields for EnhancePrompt. Image profiles attach images only in edit mode.
     * MiniMax H3 stays in t2i and still attaches init, end, and prompt images. */
    enhanceRequestFields() {
        let isVideo = this.isVideoProfile();
        let { images, roles } = this.referenceImages(isVideo);
        let mode = isVideo ? 'auto' : this.selectedWriteMode(false);
        let resolved = isVideo ? 't2i' : this.resolvedWriteMode(images.length > 0);
        let fields = { 'mode': mode, 'resolved_mode': resolved };
        if (images.length > 0 && (resolved == 'edit' || isVideo)) {
            fields['images'] = images;
            fields[isVideo ? 'video_image_roles' : 'image_roles'] = roles.join(',');
        }
        return fields;
    }

    /** Reads video task, duration, references, and H3 writer style from the next generation input. */
    videoRequestFields() {
        let input = mState.buildGenInput();
        let hasStart = !!input['initimage'];
        let hasEnd = !!input['videoendimage'];
        let task = hasStart && hasEnd ? 'FL2VA' : hasEnd ? 'L2VA' : hasStart ? 'I2VA' : 'T2VA';
        let frames = parseInt(input[input['videomodel'] ? 'videoframes' : 'text2videoframes']);
        if (!(frames > 0)) {
            frames = 124;
        }
        frames = 5 + Math.ceil(Math.max(0, frames - 5) / 17) * 17;
        let fps = parseInt(input['videofps']);
        if (!(fps > 0)) {
            fps = 24;
        }
        let hasReferences = false;
        let referenceKeys = ['promptimages', 'promptaudios', 'promptvideos'];
        for (let j = 0; j < referenceKeys.length; j++) {
            let value = input[referenceKeys[j]];
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    hasReferences = hasReferences || !!value[i];
                }
            }
            else {
                hasReferences = hasReferences || !!value;
            }
        }
        let fields = { 'video_task': task, 'video_duration': (frames - 1) / fps, 'video_has_references': hasReferences };
        if (this.isVideoProfile()) {
            let style = this.selectedWriteMode(true);
            if (style == 'auto') {
                let titles = mState.activePresets || [];
                let prefersFirstFrame = titles.some(title => /FL2VA/i.test(title));
                let prefersReference = titles.some(title => /Ref2VA/i.test(title));
                style = this.autoVideoStyle(task, hasReferences, prefersFirstFrame, prefersReference);
            }
            fields['video_style'] = style;
        }
        return fields;
    }

    /** Applies a single preset preference. With both preferences, actual slots decide when present. */
    autoVideoStyle(task, hasReferences, prefersFirstFrame, prefersReference) {
        let hasFrames = task != 'T2VA';
        if (prefersReference && (!prefersFirstFrame || (!hasFrames && !hasReferences))) {
            return 'reference';
        }
        if (prefersFirstFrame && !prefersReference) {
            return 'first_frame';
        }
        return hasReferences ? 'reference' : hasFrames ? 'first_frame' : 'auto';
    }

    /** Updates the choices for the current profile and the image profile's Auto label. */
    fillWriteModeSelect(select) {
        if (!select) {
            return;
        }
        let isVideo = this.isVideoProfile();
        let entries = isVideo ? [['first_frame', 'First Frame'], ['reference', 'Reference']] : [['t2i', 'T2I'], ['edit', 'Edit']];
        if (select.options[1]?.value != entries[0][0]) {
            select.replaceChildren();
            for (let [value, label] of [['auto', 'Auto'], ...entries]) {
                let option = document.createElement('option');
                option.value = value;
                option.textContent = label;
                select.appendChild(option);
            }
        }
        let isEdit = !isVideo && this.resolvedWriteMode(this.referenceImages().images.length > 0) == 'edit';
        select.options[0].textContent = isVideo ? 'Auto' : isEdit ? 'Auto (Edit)' : 'Auto (T2I)';
        select.value = this.selectedWriteMode(isVideo);
    }

    /** Current prompt text from the Create box when present, else from state. */
    currentPrompt() {
        if (typeof mCreate != 'undefined' && mCreate.promptBox) {
            return mCreate.promptBox.value || '';
        }
        return mState.params['prompt'] || '';
    }

    /** Builds the slim pill that replaces Coach beside the Prompt heading. */
    buildPill() {
        let pill = mUI.el('button', 'm-enhance-pill');
        pill.type = 'button';
        pill.setAttribute('aria-haspopup', 'dialog');
        pill.addEventListener('click', () => this.open());
        this.pillEl = pill;
        this.renderPill();
        if (!this.pillListenerBound) {
            this.pillListenerBound = true;
            mState.onChange(() => {
                this.renderAutoToggle();
                this.scheduleStatusRefresh();
            });
        }
        this.scheduleStatusRefresh();
        return pill;
    }

    renderPill() {
        if (!this.pillEl) {
            return;
        }
        if (this.run) {
            this.pillEl.textContent = 'Enhancing...';
            this.pillEl.disabled = true;
            this.pillEl.classList.add('m-enhance-pill-busy');
            this.pillEl.setAttribute('aria-busy', 'true');
            return;
        }
        this.pillEl.disabled = false;
        this.pillEl.classList.remove('m-enhance-pill-busy');
        this.pillEl.removeAttribute('aria-busy');
        this.pillEl.textContent = this.buttonEnabled ? 'Enhance' : 'Enhance \u00B7 No Profile';
        this.pillEl.title = this.buttonReason;
        this.pillEl.classList.toggle('m-enhance-pill-disabled', !this.buttonEnabled);
    }

    /** Drops a manual profile override when the effective checkpoint changes. */
    syncProfileOverride(model) {
        if (this.trackedModel != null && this.trackedModel != model) {
            this.profileOverride = '';
            if (this.sheet && this.sheet.profileSelect) {
                this.sheet.profileSelect.value = '';
            }
        }
        this.trackedModel = model;
    }

    setButtonEnabled(enabled, reason) {
        this.buttonEnabled = enabled;
        this.buttonReason = reason || '';
        this.renderPill();
    }

    /** Clears writer state when the selected backend changes. */
    syncStatusBackend() {
        let backend = this.effectiveBackend();
        if (this.statusBackend != backend) {
            this.statusBackend = backend;
            this.statusRequestSeq += 1;
            this.writerEndpoints = [];
            this.statusProfileKey = null;
            this.endpointOverride = this.pref('endpoint', 'orca-27b');
            this.fillWriterSelect();
        }
    }

    scheduleStatusRefresh() {
        this.syncStatusBackend();
        let now = Date.now();
        let wait = Math.max(0, 1000 - (now - this.lastStatusCall));
        if (this.statusTimer) {
            clearTimeout(this.statusTimer);
        }
        this.statusTimer = setTimeout(() => {
            this.statusTimer = null;
            this.lastStatusCall = Date.now();
            this.refreshStatus();
        }, wait);
    }

    refreshStatus() {
        this.syncStatusBackend();
        let model = this.effectiveModel();
        this.syncProfileOverride(model);
        this.statusRequestSeq += 1;
        let requestSeq = this.statusRequestSeq;
        let isVideo = this.isVideoProfile();
        let mode = isVideo ? 'auto' : this.selectedWriteMode(false);
        let local = isVideo ? 't2i' : this.resolvedWriteMode(this.referenceImages().images.length > 0);
        let statusKey = JSON.stringify([model, this.profileOverride]);
        let backend = this.effectiveBackend();
        this.statusBackend = backend;
        genericRequest('ListPromptEnhanceStatus', { 'exactbackendid': backend, 'model': model, 'profile_override': this.profileOverride, 'mode': mode, 'resolved_mode': local }, data => {
            if (requestSeq != this.statusRequestSeq || backend != this.effectiveBackend()) {
                return;
            }
            this.statusProfileKey = statusKey;
            this.statusIsVideo = data.resolved && typeof data.resolved.is_video == 'boolean' ? data.resolved.is_video : null;
            this.applyStatusToButton(data);
            if (this.sheet && this.sheet.writeSelect) {
                this.fillWriteModeSelect(this.sheet.writeSelect);
            }
            this.profiles = data.profiles || [];
            this.allowedStrengths = (data.resolved && data.resolved.strengths) || ['faithful', 'expand', 'full'];
            this.applyWriterEndpoints(data.endpoints || []);
            if (this.sheet && this.sheet.content && this.sheet.content.isConnected) {
                this.fillProfileSelect(this.sheet.profileSelect);
                this.applyStrengthOptions(this.sheet.strengthSelect);
            }
        }, 0, error => {
            if (requestSeq != this.statusRequestSeq || backend != this.effectiveBackend()) {
                return;
            }
            console.warn(`Prompt Enhance: status check failed: ${error}`);
            this.setButtonEnabled(false, `${error}`);
        });
    }

    applyStatusToButton(data) {
        let display = '';
        let profiles = (data && data.profiles) || this.profiles || [];
        if (data && data.resolved && data.resolved.profile) {
            for (let i = 0; i < profiles.length; i++) {
                if (profiles[i].id == data.resolved.profile) {
                    display = profiles[i].display || profiles[i].id;
                    break;
                }
            }
            if (!display) {
                display = data.resolved.profile;
            }
        }
        this.resolvedDisplay = display;
        if (!data.resolved || !data.resolved.profile) {
            this.setButtonEnabled(false, (data.resolved && data.resolved.reason) || 'No writer profile available for the current model.');
            return;
        }
        let endpoints = data.endpoints || [];
        let knownDown = true;
        let sawEnabled = false;
        for (let i = 0; i < endpoints.length; i++) {
            if (endpoints[i].enabled === false) {
                continue;
            }
            sawEnabled = true;
            if (endpoints[i].healthy !== false) {
                knownDown = false;
                break;
            }
        }
        if (endpoints.length > 0 && !sawEnabled) {
            knownDown = true;
        }
        let reason = data.unavailable_reason || (knownDown ? 'No Prompt Enhance writer endpoint is currently reachable.'
            : `Profile: ${display}`);
        this.setButtonEnabled(true, reason);
    }

    fillProfileSelect(select) {
        if (!select) {
            return;
        }
        let previous = select.value;
        select.innerHTML = '';
        let auto = document.createElement('option');
        auto.value = '';
        auto.textContent = (this.profileOverride == '' && this.resolvedDisplay) ? `Automatic (${this.resolvedDisplay})` : 'Automatic';
        select.appendChild(auto);
        for (let i = 0; i < this.profiles.length; i++) {
            let option = document.createElement('option');
            option.value = this.profiles[i].id;
            option.textContent = this.profiles[i].display;
            select.appendChild(option);
        }
        let want = previous != null && previous !== '' ? previous : this.profileOverride;
        select.value = [...select.options].some(o => o.value == want) ? want : '';
    }

    applyStrengthOptions(select) {
        if (!select) {
            return;
        }
        let allowed = this.allowedStrengths || ['faithful', 'expand', 'full'];
        for (let i = 0; i < select.options.length; i++) {
            select.options[i].disabled = !allowed.includes(select.options[i].value);
        }
        select.value = this.strength;
    }

    /** Id sent as endpoint_override. Empty only when no writer is selected. */
    writerEndpointId() {
        if (this.endpointOverride == null) {
            this.endpointOverride = this.pref('endpoint', 'orca-27b');
        }
        return this.statusBackend == this.effectiveBackend() && this.writerEndpoints.some(endpoint => endpoint.id == this.endpointOverride) ? this.endpointOverride : '';
    }

    /** Visible Writer option: label, else the model name after the last slash, else the id. */
    writerOptionLabel(endpoint) {
        let label = '';
        if (endpoint.label) {
            label = ('' + endpoint.label).trim();
        }
        if (!label && endpoint.model) {
            let model = ('' + endpoint.model).trim();
            let slash = model.lastIndexOf('/');
            label = slash >= 0 ? model.substring(slash + 1) : model;
        }
        if (!label) {
            label = '' + (endpoint.id || '');
        }
        if (endpoint.healthy === false) {
            label = label + ' (unreachable)';
        }
        return label;
    }

    /** Rebuilds the Writer select from the enabled endpoints chosen by applyWriterEndpoints. */
    fillWriterSelect() {
        let select = this.endpointSelect;
        if (!select) {
            return;
        }
        select.innerHTML = '';
        let enabled = this.writerEndpoints || [];
        for (let i = 0; i < enabled.length; i++) {
            let option = document.createElement('option');
            option.value = enabled[i].id;
            option.textContent = this.writerOptionLabel(enabled[i]);
            select.appendChild(option);
        }
        select.value = this.endpointOverride || '';
    }

    /** Aligns the stored writer id with enabled status endpoints and refreshes the select. */
    applyWriterEndpoints(endpoints) {
        let enabled = [];
        let list = endpoints || [];
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].enabled !== false) {
                enabled.push(list[i]);
            }
        }
        this.writerEndpoints = enabled;
        let stored = this.endpointOverride;
        if (stored == null) {
            stored = this.pref('endpoint', 'orca-27b');
        }
        let chosen = '';
        let sawStored = false;
        let sawDefault = false;
        for (let i = 0; i < enabled.length; i++) {
            if (enabled[i].id == stored) {
                sawStored = true;
            }
            if (enabled[i].id == 'orca-27b') {
                sawDefault = true;
            }
        }
        if (enabled.length == 0) {
            chosen = '';
        }
        else if (sawStored) {
            chosen = stored;
        }
        else if (sawDefault) {
            chosen = 'orca-27b';
        }
        else {
            chosen = enabled[0].id;
        }
        this.endpointOverride = chosen;
        this.fillWriterSelect();
    }

    /** Opens the enhance sheet and starts a request. Always reachable so a missing auto-profile can be fixed
     * via the profile override dropdown inside the sheet (same contract as desktop). A non-zero seed is a reroll. */
    open(seed = 0) {
        if (this.run) {
            return;
        }
        this.sheet?.close();
        if (this.lastError && mUI.errorBar()?.line.textContent == this.lastError) {
            mUI.clearError();
        }
        this.lastError = null;
        let content = mUI.el('div', 'm-enhance-sheet');
        content.setAttribute('aria-label', 'Prompt Enhance');
        content.appendChild(mUI.el('div', 'm-enhance-title', 'Prompt Enhance'));
        let status = mUI.el('div', 'm-enhance-status');
        content.appendChild(status);
        let progress = mUI.el('div', 'm-enhance-progress');
        progress.hidden = true;
        progress.setAttribute('role', 'progressbar');
        progress.setAttribute('aria-label', 'Prompt Enhance progress');
        content.appendChild(progress);
        let passthrough = mUI.el('div', 'm-enhance-passthrough');
        passthrough.setAttribute('role', 'alert');
        passthrough.style.display = 'none';
        content.appendChild(passthrough);

        // Mode, Profile and Strength share one row, three equal columns.
        let controls = mUI.el('div', 'm-enhance-controls');
        let modeRow = mUI.el('div', 'm-enhance-row');
        modeRow.appendChild(mUI.el('label', 'm-enhance-label', 'Mode'));
        let writeSelect = document.createElement('select');
        writeSelect.className = 'm-enhance-select';
        writeSelect.setAttribute('aria-label', 'Mode');
        this.fillWriteModeSelect(writeSelect);
        modeRow.appendChild(writeSelect);
        controls.appendChild(modeRow);

        let profileRow = mUI.el('div', 'm-enhance-row');
        profileRow.appendChild(mUI.el('label', 'm-enhance-label', 'Profile'));
        let profileSelect = document.createElement('select');
        profileSelect.className = 'm-enhance-select';
        profileSelect.setAttribute('aria-label', 'Profile');
        this.fillProfileSelect(profileSelect);
        profileRow.appendChild(profileSelect);
        controls.appendChild(profileRow);

        let strengthRow = mUI.el('div', 'm-enhance-row');
        strengthRow.appendChild(mUI.el('label', 'm-enhance-label', 'Strength'));
        let strengthSelect = document.createElement('select');
        strengthSelect.className = 'm-enhance-select';
        strengthSelect.setAttribute('aria-label', 'Strength');
        for (let entry of [['faithful', 'Faithful'], ['expand', 'Expand'], ['full', 'Full Scene']]) {
            let option = document.createElement('option');
            option.value = entry[0];
            option.textContent = entry[1];
            strengthSelect.appendChild(option);
        }
        strengthSelect.value = this.strength;
        this.applyStrengthOptions(strengthSelect);
        strengthRow.appendChild(strengthSelect);
        controls.appendChild(strengthRow);

        let writerRow = mUI.el('div', 'm-enhance-writer');
        let writerField = mUI.el('div', 'm-enhance-row');
        writerField.appendChild(mUI.el('label', 'm-enhance-label', 'Writer'));
        let writerSelect = document.createElement('select');
        writerSelect.className = 'm-enhance-select';
        writerSelect.setAttribute('aria-label', 'Writer');
        this.endpointSelect = writerSelect;
        this.fillWriterSelect();
        writerField.appendChild(writerSelect);
        writerRow.appendChild(writerField);
        let autoField = mUI.el('div', 'm-enhance-row');
        autoField.appendChild(mUI.el('span', 'm-enhance-label', 'Auto'));
        let autoToggle = mUI.el('button', 'm-enhance-select m-enhance-auto');
        autoToggle.type = 'button';
        autoToggle.setAttribute('role', 'switch');
        autoToggle.setAttribute('aria-label', 'Auto');
        autoField.appendChild(autoToggle);
        writerRow.appendChild(autoField);
        controls.appendChild(writerRow);
        content.appendChild(controls);

        let preview = document.createElement('textarea');
        preview.className = 'm-enhance-preview';
        preview.rows = 6;
        preview.setAttribute('aria-label', 'Enhanced prompt');
        preview.readOnly = true;
        content.appendChild(preview);

        let notes = mUI.el('div', 'm-enhance-notes');
        notes.style.display = 'none';
        content.appendChild(notes);
        let conflict = mUI.el('div', 'm-enhance-conflict');
        conflict.style.display = 'none';
        content.appendChild(conflict);

        let actions = mUI.el('div', 'm-enhance-actions');
        let applyBtn = mUI.el('button', 'm-enhance-apply m-enhance-apply-disabled', 'Apply');
        applyBtn.type = 'button';
        applyBtn.setAttribute('aria-disabled', 'true');
        let keepBtn = mUI.el('button', 'm-enhance-secondary', 'Keep Original');
        keepBtn.type = 'button';
        let closeBtn = mUI.el('button', 'm-enhance-secondary', 'Close');
        closeBtn.type = 'button';
        let rerollBtn = mUI.el('button', 'm-enhance-secondary', 'Reroll');
        rerollBtn.type = 'button';
        actions.appendChild(applyBtn);
        actions.appendChild(rerollBtn);
        actions.appendChild(keepBtn);
        actions.appendChild(closeBtn);
        content.appendChild(actions);

        let s = this.sheet = {
            content, status, progress, preview, notes, conflict, passthrough, applyBtn,
            profileSelect, strengthSelect, writeSelect, writerSelect, autoToggle
        };
        this.renderAutoToggle();
        this.lastResult = null;
        this.applyEnabled = false;
        s.close = mUI.openSheet(content, () => {
            if (this.sheet != s) {
                return;
            }
            this.finishRun(this.run);
            this.lastResult = null;
            this.setApplyEnabled(false);
            s.preview.value = '';
            s.status.textContent = '';
            for (let notice of [s.notes, s.conflict, s.passthrough]) {
                notice.style.display = 'none';
                notice.textContent = '';
            }
            this.endpointSelect = null;
            this.sheet = null;
        });

        /** Dismisses this review and starts a fresh request using the current controls. */
        let restart = seed => {
            s.close();
            this.open(seed);
        };
        keepBtn.addEventListener('click', () => {
            if (this.sheet != s) {
                return;
            }
            this.clearProvenance();
            s.close();
        });
        closeBtn.addEventListener('click', s.close);
        applyBtn.addEventListener('click', () => {
            if (this.sheet != s || !this.applyEnabled || !this.lastResult) {
                return;
            }
            this.applyResult(this.lastResult);
            s.close();
            mUI.note('Prompt enhanced.');
        });
        rerollBtn.addEventListener('click', () => {
            if (this.sheet == s) {
                // A non-zero seed makes the server skip its cache and write the prompt again.
                restart(1 + Math.floor(Math.random() * 2147483646));
            }
        });
        profileSelect.addEventListener('change', () => {
            if (this.sheet != s) {
                return;
            }
            this.profileOverride = profileSelect.value;
            this.trackedModel = this.effectiveModel();
            s.close();
            this.refreshStatus();
            this.open();
        });
        writeSelect.addEventListener('change', () => {
            if (this.sheet != s) {
                return;
            }
            this.writeMode = this.normalizeWriteMode(writeSelect.value);
            this.setPref('write_mode', this.writeMode);
            restart();
        });
        strengthSelect.addEventListener('change', () => {
            if (this.sheet != s) {
                return;
            }
            this.strength = strengthSelect.value;
            this.setPref('strength', this.strength);
            restart();
        });
        writerSelect.addEventListener('change', () => {
            if (this.sheet != s) {
                return;
            }
            this.endpointOverride = writerSelect.value;
            if (this.endpointOverride) {
                this.setPref('endpoint', this.endpointOverride);
            }
            restart();
        });
        autoToggle.addEventListener('click', () => {
            let title = mState.activePresets[0];
            if (this.sheet == s && title) {
                this.setPref(`simple_auto_${title}`, this.autoEnabled(title) ? 'off' : 'on');
                this.renderAutoToggle();
            }
        });

        this.startRun(s, seed);
    }

    /** Sends one request for review or, without a sheet, ahead of Generate. */
    startRun(s, seed, onComplete = null) {
        let run = this.run = { sheet: s, onComplete, phase: 'Contacting writer', started: performance.now(), socket: null, writer: 'Writer' };
        let socket;
        try {
            let model = this.effectiveModel();
            this.syncProfileOverride(model);
            if (s) {
                s.content.setAttribute('aria-busy', 'true');
                s.progress.hidden = false;
                this.renderProgress(run);
                run.timer = setInterval(() => this.renderProgress(run), 1000);
            }
            this.renderPill();
            this.watchRun(run, 150000);
            let endpoint = this.writerEndpointId();
            let selected = this.writerEndpoints.find(writer => writer.id == endpoint) || this.writerEndpoints[0];
            run.writer = selected?.label || selected?.model || run.writer;
            let payload = {
                'prompt': this.currentPrompt(),
                'model': model,
                'exactbackendid': this.effectiveBackend(),
                'profile_override': this.profileOverride,
                'endpoint_override': endpoint,
                'strength': this.strength,
                'seed': seed,
                ...this.videoRequestFields(),
                ...this.enhanceRequestFields()
            };
            // An invalid session must settle this request instead of opening an untracked socket.
            socket = makeWSRequest('EnhancePrompt', payload, data => this.handleFrame(run, data), Number.POSITIVE_INFINITY, (error, data) => {
                let message = `${error?.get?.() || error}`;
                let detail = data?.error_id == 'prompt_enhance_unavailable' || data?.writer_model ? message : `${run.writer}: ${message}`;
                if (this.showFailure(run, detail) && s) {
                    this.lastError = message;
                    showError(message);
                }
            });
        }
        catch (e) {
            // Request preparation or WebSocket construction can fail before the socket is returned.
        }
        if (this.run != run) {
            socket?.close();
            return;
        }
        if (!socket) {
            this.showFailure(run, `${run.writer}: Could not start Prompt Enhance.`);
            return;
        }
        run.socket = socket;
        socket.addEventListener('close', () => {
            run.socket = null;
            let message = `${run.writer}: The Prompt Enhance connection closed before a result.`;
            if (this.showFailure(run, message) && s) {
                this.lastError = message;
                showError(message);
            }
        });
    }

    /** Detects a lost connection even when the browser has not dispatched a close event. */
    watchRun(run, delay) {
        clearTimeout(run.watchdog);
        run.watchdog = setTimeout(() => this.showFailure(run, `${run.writer}: Writer not responding.`), delay);
    }

    /** Settles the run and shows the failure in the sheet or the header. */
    showFailure(run, reason) {
        if (!this.finishRun(run)) {
            return false;
        }
        let s = run.sheet;
        if (!s) {
            this.lastError = `Not enhanced: ${reason}`;
            mUI.error(this.lastError);
            return true;
        }
        s.preview.value = '';
        s.passthrough.textContent = `Not enhanced: ${reason}`;
        s.passthrough.style.display = '';
        this.setApplyEnabled(false);
        return true;
    }

    /** Updates the elapsed time and current writer phase while the run owns the sheet. */
    renderProgress(run) {
        if (this.run == run && run.sheet) {
            let seconds = Math.floor((performance.now() - run.started) / 1000);
            run.sheet.status.textContent = `${run.phase} · ${seconds}s`;
        }
    }

    /** Invalidates the current run before closing its socket and settling the pending Generate, if any. */
    finishRun(run, result = null) {
        if (!run || this.run != run) {
            return false;
        }
        this.run = null;
        clearInterval(run.timer);
        clearTimeout(run.watchdog);
        if (run.sheet) {
            run.sheet.status.textContent = '';
            run.sheet.progress.hidden = true;
            run.sheet.content.removeAttribute('aria-busy');
        }
        this.renderPill();
        run.socket?.close();
        run.onComplete?.(result);
        return true;
    }

    setApplyEnabled(enabled) {
        this.applyEnabled = enabled;
        if (!this.sheet) {
            return;
        }
        this.sheet.applyBtn.classList.toggle('m-enhance-apply-disabled', !enabled);
        this.sheet.applyBtn.setAttribute('aria-disabled', String(!enabled));
    }


    /** If a writer reply is a JSON object (optionally inside a markdown fence) with positive_prompt (or a
     * close synonym), return that bare prompt string. Plain text is left unchanged. Defensive: Classic and
     * /simple Apply must never paste a raw JSON object into the prompt field when the 27B writer returns
     * the Output:json schema shape. */
    unwrapEnhanceResult(text) {
        if (text == null) {
            return text;
        }
        let original = text + '';
        let trimmed = original.trim();
        if (trimmed.startsWith('```')) {
            let firstNl = trimmed.indexOf('\n');
            if (firstNl >= 0) {
                let body = trimmed.slice(firstNl + 1);
                let fence = body.lastIndexOf('```');
                if (fence >= 0) {
                    trimmed = body.slice(0, fence).trim();
                }
            }
        }
        if (!trimmed.startsWith('{')) {
            return original;
        }
        try {
            let obj = JSON.parse(trimmed);
            if (!obj || typeof obj != 'object' || Array.isArray(obj)) {
                return original;
            }
            let keys = ['positive_prompt', 'prompt', 'enhanced_prompt', 'rewritten_prompt'];
            for (let i = 0; i < keys.length; i++) {
                let val = obj[keys[i]];
                if (typeof val == 'string') {
                    return val;
                }
                // Case-insensitive fallback for unusual writer casing.
                for (let k in obj) {
                    if (Object.prototype.hasOwnProperty.call(obj, k) && k.toLowerCase() == keys[i] && typeof obj[k] == 'string') {
                        return obj[k];
                    }
                }
            }
        }
        catch (e) {
            return original;
        }
        return original;
    }

    /** Displays stream frames from the active request. */
    handleFrame(run, data) {
        if (this.run != run || !data) {
            return;
        }
        // The server sends a heartbeat every ten seconds during a cold load.
        this.watchRun(run, 35000);
        if (data.heartbeat == true) {
            return;
        }
        let s = run.sheet;
        if (data.status == 'running') {
            run.writer = data.writer_label || data.writer_model || run.writer;
            if (run.phase == 'Contacting writer') {
                run.phase = 'Waiting for first token';
                this.renderProgress(run);
            }
            return;
        }
        if (data.chunk != null) {
            if (data.chunk && run.phase != 'Writing') {
                run.phase = 'Writing';
                this.renderProgress(run);
            }
            if (s) {
                s.preview.value += data.chunk;
            }
            return;
        }
        if (data.result != null) {
            data.result = this.unwrapEnhanceResult(data.result);
            if ((data.result + '').trim() == '') {
                this.showFailure(run, `${data.writer_model || run.writer} returned an empty reply.`);
                return;
            }
            if (!s) {
                this.finishRun(run, data);
                return;
            }
            this.finishRun(run);
            this.lastResult = data;
            s.preview.value = data.result;
            if (data.notes) {
                s.notes.style.display = '';
                s.notes.textContent = data.notes;
            }
            if (data.strength_note) {
                s.notes.style.display = '';
                s.notes.textContent = s.notes.textContent ? `${s.notes.textContent}\n${data.strength_note}` : data.strength_note;
            }
            s.status.textContent = `${data.profile} \u00B7 ${data.writer_model} \u00B7 ${data.endpoint}${data.cached ? ' (cached)' : ''}`;
            this.setApplyEnabled(true);
            return;
        }
        if (!s && (data.conflict != null || data.needs_input != null)) {
            this.showFailure(run, `${run.writer}: ${data.conflict ?? data.needs_input}`);
            return;
        }
        if (data.conflict != null) {
            this.finishRun(run);
            s.preview.value = '';
            s.conflict.style.display = '';
            s.conflict.textContent = data.conflict;
            this.setApplyEnabled(false);
            return;
        }
        if (data.needs_input != null) {
            this.finishRun(run);
            s.preview.value = '';
            s.conflict.style.display = '';
            s.conflict.textContent = `${data.needs_input}\nprofile miss - not applied`;
            this.setApplyEnabled(false);
            return;
        }
        if (data.passthrough != null) {
            this.showFailure(run, data.reason);
        }
    }

    applyResult(data) {
        let promptText = this.unwrapEnhanceResult(data.result);
        if (typeof mCreate != 'undefined' && mCreate.promptBox) {
            mCreate.promptBox.value = promptText;
            promptText = mCreate.promptBox.value;
            if (typeof mCreate.autoGrow == 'function') {
                mCreate.autoGrow(mCreate.promptBox);
            }
        }
        mState.params['prompt'] = promptText;
        mState.save();
        this.recordProvenance({
            'original': data.original,
            'profile': data.profile,
            'pack_version': data.pack_version,
            'writer_model': data.writer_model,
            'endpoint': data.endpoint,
            'cached': data.cached,
            'strength': data.strength
        });
        this.armProvenanceClearOnEdit(promptText);
        this.appliedEnhancedText = promptText;
    }

    recordProvenance(info) {
        try {
            mState.params['promptenhanceprovenance'] = JSON.stringify(info);
            mState.save();
        }
        catch (e) {
            console.warn('Prompt Enhance: failed to record provenance', e);
        }
    }

    clearProvenance() {
        if ('promptenhanceprovenance' in mState.params) {
            delete mState.params['promptenhanceprovenance'];
            mState.save();
        }
        this.appliedEnhancedText = null;
        this.disarmProvenanceClearOnEdit();
    }

    armProvenanceClearOnEdit(appliedText) {
        this.disarmProvenanceClearOnEdit();
        if (typeof mCreate == 'undefined' || !mCreate.promptBox) {
            return;
        }
        let box = mCreate.promptBox;
        let listener = () => {
            if (box.value != appliedText) {
                this.clearProvenance();
            }
        };
        this.clearProvenanceListener = listener;
        box.addEventListener('input', listener);
    }

    disarmProvenanceClearOnEdit() {
        if (this.clearProvenanceListener && typeof mCreate != 'undefined' && mCreate.promptBox) {
            mCreate.promptBox.removeEventListener('input', this.clearProvenanceListener);
        }
        this.clearProvenanceListener = null;
    }
}

let mEnhance = new MEnhance();
