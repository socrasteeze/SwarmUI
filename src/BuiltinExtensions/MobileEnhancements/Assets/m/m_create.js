/** MobileEnhancements standalone client - Create tab: live preview, preset strip, model picker, prompt +
 * prompt-image strip, quick params, LoRA sheet, advanced chips, generate bar, grid form. All state lives in
 * mState; this file is DOM. The live batch preview lives here rather than on the Images tab so that
 * generating never navigates away from the prompt box - mImages owns history plus the shared viewer. */
class MCreate {

    constructor() {
        /** Cached LoRA model list from ListModels (fetched lazily on first sheet open). */
        this.loraList = null;
        /** LoRA name -> model object, indexed by both the ListModels name and the extension-stripped form
         * (presets and starred_models omit .safetensors). Built with loraList so active-row enrichment is O(1). */
        this.loraMap = null;
        /** Cached checkpoint list from ListModels (fetched lazily on first model sheet open). */
        this.modelList = null;
        /** True when the last ListModels for that list failed, so the sheet offers Retry instead of sitting
         * on "Loading..." forever. Cleared on each attempt. */
        this.modelListError = false;
        this.loraListError = false;
        /** Live preview tiles keyed by job and tile ID. */
        this.liveTiles = {};
        /** Job currently on display, or request ID for older servers. */
        this.currentRequest = null;
        /** The Generate or Stop action awaiting a response, or null. */
        this.actionLock = null;
        /** Backend switch awaiting an API response and list refresh, or null. */
        this.pendingBackendToggle = null;
        /** Selected job shown when the preview canvas has no live tiles. */
        this.trackedJob = null;
        /** Whether the server's job status is temporarily unknown. */
        this.reconnecting = false;
        /** [{url, metadata}] of the last batch that actually finished, for the cancelled-batch fallback. */
        this.lastCompleted = [];
        /** Covered param ids that have dedicated controls (everything else renders as an Advanced chip).
         * width/height are covered because the resolution controls own them - see mState.buildGenInput. */
        this.coveredParams = ['prompt', 'negativeprompt', 'images', 'seed', 'steps', 'cfgscale', 'sampler', 'scheduler', 'aspectratio', 'sidelength', 'width', 'height', 'model', 'loras', 'loraweights', 'promptimages', 'filenameprefix', 'refinerupscale', 'refinerupscalemethod', 'initimage', 'videoendimage'];
        /** Quick picklists keyed by parameter id (sampler, scheduler): {select, label}. */
        this.choiceSelects = {};
        /** Quick numeric steppers keyed by parameter id. */
        this.numberSteppers = {};
        // The preview is built here, detached, rather than in build(). Generation frames can arrive before
        // the Create panel has ever been built (deep-link to #models, then generate), and a tile handler
        // that assumed its container existed is exactly the crash this ordering avoids.
        this.buildPreview();
        this.buildResolvedPrompt();
        this.mountHeaderReset();
        mGen.onFrame((kind, data) => this.onFrame(kind, data));
    }

    /** Mounts Reset Params in the top header, immediately left of More.
     * Done here rather than in build() so a deep link that has not opened Create yet still shows it.
     * The header exists: this script is deferred and runs after the document is parsed. */
    mountHeaderReset() {
        this.resetButton = mUI.el('button', 'm-header-link', 'Reset Params');
        this.resetButton.type = 'button';
        this.resetButton.title = 'Reset params';
        this.resetButton.setAttribute('aria-label', 'Reset Params');
        this.resetButton.addEventListener('click', () => {
            mUI.confirm('Reset prompt, images, model, LoRAs, grid, and all other params to blank?', () => {
                // Clears any suggestions left over from the prompt text this is about to erase - onInput()
                // only recomputes on the box's own 'input' event, and this reset never fires one.
                mAutoComplete.hide();
                mState.resetParams();
                mUI.note('Params reset.');
            });
        });
        let header = document.querySelector('.m-header');
        let moreLink = header ? header.querySelector('a.m-header-link') : null;
        if (moreLink) {
            header.insertBefore(this.resetButton, moreLink);
        }
        else if (header) {
            header.appendChild(this.resetButton);
        }
    }

    /** Builds the (initially detached) live preview block. */
    buildPreview() {
        this.previewWrap = mUI.el('div', 'm-create-preview m-preview-empty');
        this.previewGrid = mUI.el('div', 'm-preview-grid');
        this.previewWrap.appendChild(this.previewGrid);
        // The empty canvas: what stands in for the images before any exist. It is exactly as tall as the grid
        // that replaces it (--m-preview-h, in m.css), which is the point - the space is reserved from first
        // paint, so tapping Generate and then receiving tiles doesn't push the model row, the Generate button
        // and the prompt box down the screen mid-generation.
        // It also carries the queued state: from the instant Generate is tapped until the first frame lands,
        // its label and progress bar are the only sign anything is happening. Queueing behind a loading model
        // can take a while, and without that the screen sits unchanged, indistinguishable from a dead button.
        this.previewCanvas = mUI.el('div', 'm-preview-canvas');
        this.previewCanvasLabel = mUI.el('div', 'm-preview-canvas-label');
        this.previewCanvas.appendChild(this.previewCanvasLabel);
        this.previewCanvasBar = mUI.el('div', 'm-preview-canvas-bar');
        this.previewCanvas.appendChild(this.previewCanvasBar);
        this.previewWrap.appendChild(this.previewCanvas);
        this.jobMachinesButton = mUI.el('button', 'm-job-machines', 'Job machines');
        this.jobMachinesButton.type = 'button';
        this.jobMachinesButton.setAttribute('aria-haspopup', 'dialog');
        this.jobMachinesButton.setAttribute('aria-expanded', 'false');
        this.jobMachinesButton.addEventListener('click', () => this.openJobMachines());
        this.pending = false;
        this.previewRendering = false;
        this.renderPreviewState();
        // The column count depends on the box width. A window resize, or a keyboard that changes it, lands here.
        this.previewObserver = new ResizeObserver(() => this.renderPreviewState());
        this.previewObserver.observe(this.previewWrap);
    }

    /** Width, reserved height, and gap of the live preview, in pixels.
     * The grid is display:none while empty, so a missing height falls back to --m-preview-h. */
    previewBox() {
        let grid = this.previewGrid;
        // The wrap, not the grid: a vertical scrollbar inside the grid would shrink clientWidth and
        // the column count could flip back and forth.
        let width = this.previewWrap.clientWidth;
        let height = grid.clientHeight;
        let gap = parseFloat(getComputedStyle(grid).rowGap);
        if (!Number.isFinite(gap) || gap < 0) {
            gap = 0;
        }
        if (!(height > 0)) {
            let raw = getComputedStyle(this.previewWrap).getPropertyValue('--m-preview-h').trim();
            let value = parseFloat(raw);
            if (Number.isFinite(value)) {
                if (raw.endsWith('dvh') || raw.endsWith('vh')) {
                    height = window.innerHeight * value / 100;
                }
                else {
                    height = value;
                }
            }
        }
        if (!(width > 0)) {
            width = this.previewWrap.clientWidth;
        }
        return { 'width': width, 'height': height, 'gap': gap };
    }

    /** Width/height of one cell. A real preview image wins. Otherwise the Create-tab aspect.
     * A 1px stub is not a real image, so it does not override the Create tab. */
    previewAspectRatio() {
        for (let key in this.liveTiles) {
            let img = this.liveTiles[key].querySelector('img');
            if (img && img.naturalWidth >= 2 && img.naturalHeight >= 2) {
                return img.naturalWidth / img.naturalHeight;
            }
        }
        for (let key in this.liveTiles) {
            let meta = this.liveTiles[key].dataset.metadata;
            if (!meta) {
                continue;
            }
            try {
                let params = (JSON.parse(meta).sui_image_params) || {};
                let w = parseInt(params.width, 10);
                let h = parseInt(params.height, 10);
                if (w > 1 && h > 1) {
                    return w / h;
                }
            }
            catch (e) {
                /* unreadable metadata falls through to the Create tab */
            }
        }
        if (typeof mState != 'undefined') {
            let res = mState.previewResolution();
            if (res && res[0] > 0 && res[1] > 0) {
                return res[0] / res[1];
            }
            let aspect = mState.params['aspectratio'];
            if (aspect && MState.AspectReferences[aspect]) {
                return MState.AspectReferences[aspect][0] / MState.AspectReferences[aspect][1];
            }
            if (aspect && MState.ExtraAspects[aspect]) {
                return MState.ExtraAspects[aspect];
            }
            if (mState.customRatio > 0) {
                return mState.customRatio;
            }
        }
        return 1;
    }

    /** How many columns fit. One tile is always one column. Otherwise each cell is half the reserved
     * height (two rows visible, the rest scroll) and as many of that width fit across as the box allows.
     * ratio is cell width/height, so a portrait cell is narrower and more of them fit. */
    static previewColumns(width, height, ratio, count, gap) {
        if (!(count > 1) || !(width > 0) || !(height > 0)) {
            return 1;
        }
        let space = Number.isFinite(gap) && gap >= 0 ? gap : 0;
        let safeRatio = ratio > 0 ? ratio : 1;
        let cellHeight = Math.max(1, (height - space) / 2);
        let minWidth = Math.max(1, cellHeight * safeRatio);
        let columns = Math.floor((width + space) / (minWidth + space));
        if (columns < 1) {
            columns = 1;
        }
        if (columns > count) {
            columns = count;
        }
        return columns;
    }

    /** Builds the (initially detached, empty) resolved-prompt readout shown below the preview. Kept out of
     * previewWrap so it is its own block in normal flow, appearing once below the images. */
    buildResolvedPrompt() {
        this.resolvedWrap = mUI.el('div', 'm-resolved-prompt m-resolved-empty');
        // The label doubles as the collapse toggle. Collapsed by default so the readout costs one line under
        // the canvas; the choice persists per device.
        let collapsed = true;
        try {
            collapsed = localStorage.getItem('m_client_resolved_collapsed') != '0';
        }
        catch (e) { /* ignore */ }
        let toggle = mUI.el('button', 'm-resolved-label', 'Resolved prompt');
        toggle.type = 'button';
        let applyCollapsed = () => {
            this.resolvedWrap.classList.toggle('m-resolved-collapsed', collapsed);
            toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        };
        toggle.addEventListener('click', () => {
            collapsed = !collapsed;
            applyCollapsed();
            try {
                localStorage.setItem('m_client_resolved_collapsed', collapsed ? '1' : '0');
            }
            catch (e) { /* ignore */ }
        });
        this.resolvedWrap.appendChild(toggle);
        applyCollapsed();
        this.resolvedText = mUI.el('div', 'm-resolved-text');
        this.resolvedWrap.appendChild(this.resolvedText);
        this.resolvedWildcards = mUI.el('div', 'm-resolved-wildcards');
        this.resolvedWrap.appendChild(this.resolvedWildcards);
    }

    /** Shows the server's fully-resolved prompt (post-wildcard, post-<trigger>, etc.) for one completed
     * image - not the raw text still sitting in the prompt box - so wildcard/tag expansion is visible right
     * under the preview without a trip into the full viewer. Updates per completed image in a batch, so on
     * a multi-image batch it ends up showing the last one to finish; wildcards can differ per image (each
     * gets its own wildcard seed), and this box is deliberately singular rather than per-tile to keep it
     * readable on a phone. Silently no-ops on unreadable metadata rather than showing something misleading -
     * see applyMetadata in m_state.js for the same JSON-shape assumptions. */
    updateResolvedPrompt(metadataStr) {
        if (!metadataStr) {
            return;
        }
        try {
            let full = JSON.parse(metadataStr);
            let meta = full.sui_image_params || {};
            let extra = full.sui_extra_data || {};
            let resolved = `${meta.prompt || ''}`;
            this.resolvedText.textContent = resolved;
            this.resolvedWrap.classList.toggle('m-resolved-empty', !resolved);
            let used = extra.used_wildcards || [];
            this.resolvedWildcards.textContent = used.length ? `Wildcards used: ${used.join(', ')}` : '';
        }
        catch (e) {
            console.error('could not parse image metadata for resolved-prompt readout', e);
        }
    }

    /** Marks a batch as requested; cleared by the first frame or by a failure. */
    setPending(pending) {
        this.pending = pending;
        this.renderPreviewState();
    }

    /** Names a scheduler machine from the current backend snapshot. */
    jobMachineName(id) {
        if (id == 'hub') {
            return 'Hub';
        }
        let row = mState.backendTargets.find(row => row.kind == 'remote' && `spoke:${row.parent}` == id);
        return row?.label || id;
    }

    /** Shows and expands the allowed set for the job on display. */
    openJobMachines() {
        let jobId = this.trackedJob?.job_id;
        if (this.jobMachinesButton.hidden || !jobId) {
            return;
        }
        let content = mUI.el('div', 'm-lora-sheet');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Job machines'));
        let rows = mUI.el('div', 'm-model-results');
        content.appendChild(rows);
        let previous = '';
        let sending = false;
        let close = mUI.openSheet(content, () => {
            this.renderJobMachineRows = null;
            this.jobMachinesButton.setAttribute('aria-expanded', 'false');
        });
        this.jobMachinesButton.setAttribute('aria-expanded', 'true');
        this.renderJobMachineRows = () => {
            let job = this.trackedJob;
            if (this.jobMachinesButton.hidden || job.job_id != jobId) {
                close();
                return;
            }
            let allowed = job.allowed_machines;
            let available = allowed ? job.available_machines.filter(id => !allowed.includes(id)) : [];
            let signature = JSON.stringify([allowed, available, sending]);
            if (signature == previous) {
                return;
            }
            previous = signature;
            rows.replaceChildren();
            for (let label of allowed ? allowed.map(id => this.jobMachineName(id)) : ['Automatic']) {
                rows.appendChild(mUI.el('div', 'm-model-result', label));
            }
            for (let id of available) {
                let button = mUI.el('button', 'm-job-machines', `Add ${this.jobMachineName(id)}`);
                button.type = 'button';
                button.disabled = sending;
                button.addEventListener('click', () => {
                    if (sending) {
                        return;
                    }
                    sending = true;
                    this.renderJobMachineRows();
                    genericRequest('SetGenerationJobMachines', { job_id: jobId, machines: [id], mode: 'add' }, () => {
                        close();
                        mGen.pollStatus();
                    }, 0, error => {
                        sending = false;
                        this.renderJobMachineRows?.();
                        mGen.pollStatus();
                        mUI.warn(`Could not add machine: ${error}`);
                    });
                });
                rows.appendChild(button);
            }
        };
        this.renderJobMachineRows();
    }

    /** Syncs the preview's empty/pending classes and the canvas label.
     *
     * The block occupies the same height in every one of these states - idle, queued, generating, done - so
     * none of the transitions between them moves anything below it. */
    renderPreviewState() {
        if (this.previewRendering) {
            return;
        }
        this.previewRendering = true;
        let count = Object.keys(this.liveTiles).length;
        this.previewWrap.classList.toggle('m-preview-empty', count == 0);
        let job = this.trackedJob;
        if (this.jobMachinesButton) {
            this.jobMachinesButton.hidden = this.reconnecting || !Array.isArray(job?.available_machines)
                || !Object.hasOwn(job, 'allowed_machines') || job.phase == 'canceling' || job.phase == 'finalizing';
            this.renderJobMachineRows?.();
        }
        let percent = !this.reconnecting && Number.isFinite(job?.percent) ? Math.round(job.percent) : null;
        let phases = { queued: 'Queued', loading: 'Loading', running: 'Running', finalizing: 'Saving', canceling: 'Stopping' };
        let label = this.reconnecting ? 'Reconnecting' : job ? phases[job.phase] || 'Running' : this.pending ? 'Queued...' : 'No preview yet';
        if (percent != null) {
            label += ` · ${percent}%`;
        }
        if (!this.reconnecting && job?.step != null && job?.total_steps != null) {
            label += ` · Step ${job.step}/${job.total_steps}`;
        }
        this.previewCanvas.classList.toggle('m-preview-canvas-pending', this.pending || !!job || this.reconnecting);
        this.previewCanvasBar.classList.toggle('m-preview-canvas-measured', percent != null);
        this.previewCanvasBar.style.setProperty('--m-job-progress', `${percent || 0}%`);
        this.previewCanvasLabel.textContent = label;
        let box = this.previewBox();
        let ratio = count > 1 ? this.previewAspectRatio() : 1;
        let columns = MCreate.previewColumns(box.width, box.height, ratio, count, box.gap);
        // At most two rows stay inside the reserved canvas. A third row scrolls, same as before.
        // One tile stays a single full-height cell. Two or more rows share that height.
        let rows = Math.min(2, Math.max(1, Math.ceil(count / columns)));
        this.previewGrid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
        this.previewGrid.style.setProperty('--m-preview-cell-h', rows > 1 ? 'calc((var(--m-preview-h) - var(--m-sm)) / 2)' : 'var(--m-preview-h)');
        this.previewRendering = false;
    }

    /** WS frame handling for the live preview tiles. */
    onFrame(kind, data) {
        if (data?.job_id && data.job_id != mGen.previewJobId) {
            return;
        }
        if (kind == 'progress') {
            let request = data.job_id ?? data.request_id;
            let key = `${request}_${data.tile_id ?? data.batch_index}`;
            if (data.watched && !data.preview && !this.liveTiles[key]) {
                return;
            }
            let tile = this.getLiveTile(key, request);
            if (tile.classList.contains('m-tile-done')) {
                return;
            }
            if (data.preview) {
                tile.querySelector('img').src = data.preview;
            }
            if (data.watched) {
                tile.dataset.watchTile = data.tile_id;
            }
            let pct = Math.round((data.overall_percent || 0) * 100);
            tile.querySelector('.m-tile-progress').style.width = `${pct}%`;
            // A worker reading a model for the first time sends no preview for minutes. Its note stays until sampling starts.
            let note = tile.querySelector('.m-tile-note');
            if (data.status_note && !note) {
                tile.appendChild(mUI.el('div', 'm-tile-note', data.status_note));
            }
            else if (note && (data.preview || data.current_percent > 0)) {
                note.remove();
            }
        }
        else if (kind == 'image') {
            let request = data.job_id ?? data.request_id;
            let tile = this.getLiveTile(`${request}_${data.tile_id ?? data.batch_index}`, request);
            let url = data.image.startsWith('data:') ? data.image : `${data.image}`;
            tile.querySelector('img').src = url;
            tile.dataset.metadata = data.metadata || '';
            tile.dataset.url = url;
            // Keep the output-relative path on the tile so Prompt Img never has to reverse a data URI or a
            // View URL. urlToPath returns null for unsaved (data-URI) images, and that is the correct answer
            // - attaching those as kind:'path' is what sent a multi-megabyte string as a "path".
            let path = mImages.urlToPath(url);
            if (path) {
                tile.dataset.fullsrc = path;
            }
            tile.classList.add('m-tile-done');
            tile.querySelector('.m-tile-progress').style.width = '';
            this.updateResolvedPrompt(data.metadata);
            this.snapshotCompleted();
        }
        else if (kind == 'discard') {
            if (data.job_id && data.job_id != this.currentRequest) {
                return;
            }
            for (let key in this.liveTiles) {
                if (data.discard_indices.includes(parseInt(key.split('_').pop()))) {
                    this.liveTiles[key].remove();
                    delete this.liveTiles[key];
                }
            }
            this.renderPreviewState();
        }
        else if (kind == 'status') {
            this.reconnecting = false;
            this.trackedJob = data?.jobs?.find(job => job.job_id == mGen.previewJobId) || null;
            if (this.trackedJob && this.currentRequest != this.trackedJob.job_id) {
                this.pruneWatchedTiles([]);
            }
            this.interruptButton?.classList.toggle('m-interrupt-idle', !mGen.lastJobs.length);
            this.renderPreviewState();
        }
        else if (kind == 'watch-status') {
            this.reconnecting = false;
            this.trackedJob = data;
            this.renderPreviewState();
        }
        else if (kind == 'watch-tiles' && data.job_id == this.currentRequest) {
            if (this.pruneWatchedTiles(data.active_tiles)) {
                this.renderPreviewState();
            }
        }
        else if (kind == 'reconnecting' && !this.reconnecting) {
            this.reconnecting = true;
            this.clearUnfinished();
        }
        else if (kind == 'finished' && mGen.lastJobs.length == 0) {
            this.clearUnfinished();
        }
        else if (kind == 'error') {
            // A failed batch is the same situation as a cancelled one: nothing more is coming for it.
            this.clearUnfinished();
        }
        if (kind == 'progress' || kind == 'image') {
            this.pending = false;
        }
    }

    /** Drops watched previews when their workflows end. Finals from the original socket stay visible. */
    pruneWatchedTiles(activeTiles) {
        let active = new Set(activeTiles);
        let removed = false;
        for (let key in this.liveTiles) {
            let tile = this.liveTiles[key];
            if (tile.dataset.watchTile && !active.has(tile.dataset.watchTile) && !tile.classList.contains('m-tile-done')) {
                tile.remove();
                delete this.liveTiles[key];
                removed = true;
            }
        }
        return removed;
    }

    /** Drops a deleted image from the preview, and from the snapshot an interrupt would restore. The Images
     * tab owns deletion and refreshes its own grid, but the preview here is a separate copy of the same file -
     * so without this a deleted image stayed on screen until the next batch replaced it, which is exactly the
     * stale-thumbnail behaviour the genpage avoids with removeImageBlockFromBatch (outputhistory.js). */
    forgetImage(fullsrc) {
        if (!fullsrc) {
            return;
        }
        let removed = false;
        for (let key in this.liveTiles) {
            let tile = this.liveTiles[key];
            let tilePath = tile.dataset.fullsrc || mImages.urlToPath(tile.dataset.url || '');
            if (tilePath == fullsrc) {
                tile.remove();
                delete this.liveTiles[key];
                removed = true;
            }
        }
        this.lastCompleted = this.lastCompleted.filter(entry => (entry.fullsrc || mImages.urlToPath(entry.url || '')) != fullsrc);
        if (removed) {
            this.renderPreviewState();
        }
    }

    /** Empties the preview grid. */
    clearTiles() {
        this.previewGrid.innerHTML = '';
        this.liveTiles = {};
    }

    /** Records the current batch's finished images, so a batch that gets cancelled before producing
     * anything can fall back to the last one that did rather than leaving the preview blank. */
    snapshotCompleted() {
        let snapshot = [];
        for (let key in this.liveTiles) {
            let tile = this.liveTiles[key];
            if (tile.classList.contains('m-tile-done') && tile.dataset.url) {
                snapshot.push({ 'url': tile.dataset.url, 'metadata': tile.dataset.metadata || '', 'fullsrc': tile.dataset.fullsrc || '' });
            }
        }
        if (snapshot.length > 0) {
            this.lastCompleted = snapshot;
        }
    }

    /** Interrupt: in-flight tiles are never going to arrive, so drop them. If that empties the preview -
     * a batch cancelled before it produced anything - put the last completed batch back rather than
     * leaving a blank panel where an image used to be. */
    clearUnfinished() {
        for (let key in this.liveTiles) {
            if (!this.liveTiles[key].classList.contains('m-tile-done')) {
                this.liveTiles[key].remove();
                delete this.liveTiles[key];
            }
        }
        this.pending = false;
        if (Object.keys(this.liveTiles).length == 0) {
            this.restoreLastCompleted();
        }
        this.renderPreviewState();
    }

    /** Rebuilds the preview from the last completed batch, under a request id no live batch can match, so
     * the next real generation replaces it the same way it would replace any other batch. */
    restoreLastCompleted() {
        this.clearTiles();
        this.currentRequest = 'restored';
        for (let i = 0; i < this.lastCompleted.length; i++) {
            let entry = this.lastCompleted[i];
            let tile = this.buildTile();
            tile.querySelector('img').src = entry.url;
            tile.dataset.url = entry.url;
            tile.dataset.metadata = entry.metadata;
            if (entry.fullsrc) {
                tile.dataset.fullsrc = entry.fullsrc;
            }
            tile.classList.add('m-tile-done');
            this.liveTiles[`restored_${i}`] = tile;
            this.previewGrid.appendChild(tile);
        }
        // Keep the resolved-prompt readout in sync with whatever's back on screen, so an interrupted batch
        // doesn't leave it showing text for an image that's no longer visible.
        if (this.lastCompleted.length > 0) {
            this.updateResolvedPrompt(this.lastCompleted[this.lastCompleted.length - 1].metadata);
        }
    }

    /** One preview cell: image, progress bar, tap-to-open in the shared viewer. */
    buildTile() {
        let tile = mUI.el('div', 'm-preview-cell');
        let img = document.createElement('img');
        img.addEventListener('load', () => {
            if (img.naturalWidth >= 2 && img.naturalHeight >= 2) {
                this.renderPreviewState();
            }
        });
        tile.appendChild(img);
        tile.appendChild(mUI.el('div', 'm-tile-progress'));
        tile.addEventListener('click', () => {
            if (tile.dataset.url) {
                mImages.openViewer({ 'url': tile.dataset.url, 'metadata': tile.dataset.metadata, 'fullsrc': tile.dataset.fullsrc || mImages.urlToPath(tile.dataset.url) });
            }
        });
        return tile;
    }

    /** Gets or creates a tile within the selected job. The first tile of a new job replaces the old job. */
    getLiveTile(key, requestId) {
        if (this.liveTiles[key]) {
            return this.liveTiles[key];
        }
        if (requestId != this.currentRequest) {
            this.currentRequest = requestId;
            this.clearTiles();
        }
        let tile = this.buildTile();
        this.liveTiles[key] = tile;
        this.previewGrid.appendChild(tile);
        this.renderPreviewState();
        return tile;
    }

    /** Builds the Create panel once. */
    build(panel) {
        // Flex column so children keep their natural height rather than being shrunk to fit (see m.css).
        panel.classList.add('m-create-panel');
        panel.appendChild(this.previewWrap);
        panel.appendChild(this.jobMachinesButton);
        panel.appendChild(this.resolvedWrap);
        this.presetRow = mUI.el('div', 'm-preset-row');
        this.archSelect = mUI.el('select', 'm-arch-select');
        this.archSelect.setAttribute('aria-label', 'Preset Folder');
        this.archSelect.addEventListener('change', () => {
            mState.archFilter = this.archSelect.value;
            mState.changed();
        });
        this.presetRow.appendChild(this.archSelect);
        this.presetSelect = mUI.el('select', 'm-preset-select');
        this.presetSelect.setAttribute('aria-label', 'Preset');
        this.presetSelect.addEventListener('change', () => {
            // Single pick: the selection IS the active preset, so picking replaces rather than accumulates.
            // See renderPresets for why this client does not offer the full UI's multi-preset merge.
            let title = this.presetSelect.value;
            this.noteAspectOverride();
            mState.activePresets = title ? [title] : [];
            // A newly chosen preset's aspect is the default again. Tapping the aspect stepper pins over it.
            mState.aspectPinned = false;
            // Upscale Off deletes its key, so the pin set — not the key — is what remembers an explicit
            // pick. Clear it with the selection, or a previous Off would keep stripping the new preset.
            // userTouched is the same idea for every other control edited after the previous preset.
            mState.clearPinnedUpscale();
            mState.clearUserTouched();
            let picked = title ? mState.presets.find(preset => preset.title == title) : null;
            let presetAspect = picked && picked.param_map && picked.param_map['aspectratio'];
            if (presetAspect) {
                mState.params['aspectratio'] = presetAspect;
                mState.customRatio = 0;
            }
            mState.changed();
        });
        this.presetRow.appendChild(this.presetSelect);
        panel.appendChild(this.presetRow);
        // Model and LoRA share one compact picker row.
        this.pickerRow = mUI.el('div', 'm-picker-row');
        this.modelButton = mUI.el('button', 'm-picker-button m-model-button');
        this.modelButton.setAttribute('aria-label', 'Checkpoint');
        this.modelButton.addEventListener('click', () => this.openModelSheet());
        this.pickerRow.appendChild(this.modelButton);
        this.loraButton = mUI.el('button', 'm-picker-button');
        this.loraButton.setAttribute('aria-label', 'LoRA');
        this.loraButton.addEventListener('click', () => this.openLoraSheet());
        this.pickerRow.appendChild(this.loraButton);
        panel.appendChild(this.pickerRow);
        // Generate/Interrupt sit directly ABOVE the prompt box rather than at the foot of the panel. At the
        // foot they were sticky to the bottom of the layout viewport, which is exactly where the on-screen
        // keyboard is - so the one moment you most want to tap Generate (having just finished typing) was
        // the one moment it was buried. Above the prompt it rides along with whatever iOS scrolls into view.
        let genBar = mUI.el('div', 'm-gen-bar');
        // Always on screen at a fixed width, only dimmed while idle. It used to appear and vanish with the
        // queue, which resized Generate under the finger: a cancel tap that landed as the batch finished
        // hit Generate instead and queued another batch.
        this.interruptButton = mUI.el('button', 'm-interrupt-button m-interrupt-idle', '✕');
        this.interruptButton.classList.toggle('m-interrupt-idle', !mGen.lastJobs?.length);
        this.interruptButton.setAttribute('aria-label', 'Cancel generation');
        this.interruptButton.addEventListener('click', () => this.doInterrupt());
        genBar.appendChild(this.interruptButton);
        // Generate and its target caret are one visual control (a split button), so they live in a wrapper
        // that owns the rounded corners - otherwise the caret reads as a separate action sitting beside
        // Generate, which is exactly the confusion the fused shape avoids.
        let genSplit = mUI.el('div', 'm-gen-split');
        this.genButton = mUI.el('button', 'm-generate-button', 'Generate');
        this.wireGenerateButton();
        this.updateActionButtons();
        genSplit.appendChild(this.genButton);
        this.genTargetButton = mUI.el('button', 'm-gen-target');
        this.genTargetLabel = mUI.el('span', 'm-gen-target-label', '');
        this.genTargetButton.appendChild(this.genTargetLabel);
        this.genTargetButton.appendChild(mUI.caret('m-gen-target-caret'));
        this.genTargetButton.setAttribute('aria-haspopup', 'dialog');
        this.genTargetButton.setAttribute('aria-expanded', 'false');
        this.genTargetButton.addEventListener('click', () => this.openGenTargetSheet());
        genSplit.appendChild(this.genTargetButton);
        genBar.appendChild(genSplit);
        panel.appendChild(genBar);
        let promptWrap = mUI.el('div', 'm-prompt-wrap');
        // Suggestions sit above the prompt, directly under Generate. The on-screen keyboard covers
        // everything below the caret, so a strip in the toolbar under the box is not reachable while typing.
        this.promptCompletionHost = mUI.el('div', 'm-prompt-completion');
        promptWrap.appendChild(this.promptCompletionHost);
        this.promptBox = mUI.el('textarea', 'm-prompt-box');
        MCreate.disableBrowserTextSuggestions(this.promptBox);
        this.promptBox.placeholder = 'Prompt';
        this.promptBox.rows = 3;
        this.promptBox.addEventListener('input', () => {
            mState.setParam('prompt', this.promptBox.value);
            this.schedulePromptSave();
            this.autoGrow(this.promptBox);
        });
        this.promptBox.addEventListener('blur', () => this.flushPromptSave());
        this.promptBox.addEventListener('paste', (e) => this.onPaste(e));
        // Remember where the caret was. By the time a trigger chip is tapped the box has long since lost
        // focus to a bottom sheet, so "insert at the cursor" has to mean the last cursor position.
        for (let event of ['keyup', 'click', 'select', 'input', 'blur']) {
            this.promptBox.addEventListener(event, () => {
                this.promptCaret = getTextSelRange(this.promptBox)[0];
            });
        }
        promptWrap.appendChild(this.promptBox);
        this.promptActions = mUI.el('div', 'm-prompt-toolbar');
        this.promptImageAdd = mUI.el('button', 'm-image-add m-prompt-image-add', '+');
        this.promptImageAdd.setAttribute('aria-label', 'Add Prompt Image');
        this.promptImageAdd.addEventListener('click', () => this.openPromptImagePicker());
        this.promptActions.appendChild(this.promptImageAdd);
        this.promptImageClear = mUI.el('button', 'm-picker-button m-prompt-image-clear', 'Clear');
        this.promptImageClear.setAttribute('aria-label', 'Clear Photos');
        this.promptImageClear.title = 'Clear attached prompt photos';
        this.promptImageClear.addEventListener('click', () => {
            mState.promptImages = [];
            mState.changed();
        });
        this.promptActions.appendChild(this.promptImageClear);
        this.promptActions.appendChild(mEnhance.buildPill());
        promptWrap.appendChild(this.promptActions);
        this.imageStrip = mUI.el('div', 'm-image-strip');
        promptWrap.appendChild(this.imageStrip);
        this.ratioRow = mUI.el('div', 'm-ratio-row');
        let exactButton = mUI.el('button', 'm-ratio-button', 'Use image ratio');
        exactButton.addEventListener('click', () => this.applyImageRatio(true));
        this.ratioRow.appendChild(exactButton);
        let closestButton = mUI.el('button', 'm-ratio-button', 'Use closest ratio');
        closestButton.addEventListener('click', () => this.applyImageRatio(false));
        this.ratioRow.appendChild(closestButton);
        promptWrap.appendChild(this.ratioRow);
        panel.appendChild(promptWrap);
        panel.appendChild(this.buildQuickParams());
        let negWrap = mUI.el('details', 'm-neg-wrap');
        this.negSummary = mUI.el('summary', 'm-neg-summary', 'Negative prompt');
        this.negSummary.appendChild(mUI.caret());
        negWrap.appendChild(this.negSummary);
        this.negBox = mUI.el('textarea', 'm-neg-box');
        MCreate.disableBrowserTextSuggestions(this.negBox);
        this.negBox.rows = 2;
        this.negBox.addEventListener('input', () => {
            mState.setParam('negativeprompt', this.negBox.value);
            this.schedulePromptSave();
        });
        this.negBox.addEventListener('blur', () => this.flushPromptSave());
        negWrap.appendChild(this.negBox);
        this.negWrap = negWrap;
        panel.appendChild(negWrap);
        panel.appendChild(this.buildFramesSection());
        if (typeof mControlNet != 'undefined') {
            panel.appendChild(mControlNet.build());
        }
        this.advChips = mUI.el('div', 'm-adv-chips');
        panel.appendChild(this.advChips);
        let fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.multiple = true;
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', () => {
            for (let file of fileInput.files) {
                this.addImageFile(file);
            }
            fileInput.value = '';
        });
        panel.appendChild(fileInput);
        this.fileInput = fileInput;
        mAutoComplete.enableFor(this.promptBox, 'prompt', this.promptCompletionHost);
        mAutoComplete.enableFor(this.negBox, 'negativeprompt');
        if (!this.promptLeaveBound) {
            this.promptLeaveBound = true;
            window.addEventListener('pagehide', () => this.flushPromptSave());
        }
        mState.onChange(() => this.render());
        this.render();
    }

    /** How long a prompt keystroke waits before it is written. A burst collapses to one write. */
    static PromptSavePauseMs = 300;

    /** Persists the prompt after typing pauses. Seed, steps, and every other save() stay immediate. */
    schedulePromptSave() {
        if (this.promptSaveTimer) {
            clearTimeout(this.promptSaveTimer);
        }
        this.promptSaveTimer = setTimeout(() => {
            this.promptSaveTimer = null;
            mState.save();
        }, MCreate.PromptSavePauseMs);
    }

    /** Writes a prompt edit that is still waiting on the pause. */
    flushPromptSave() {
        if (!this.promptSaveTimer) {
            return;
        }
        clearTimeout(this.promptSaveTimer);
        this.promptSaveTimer = null;
        mState.save();
    }

    /** How far a finger may travel and still count as a tap rather than a scroll, in CSS pixels. */
    static TapSlopPx = 10;

    /** How long a press on Generate is held before the grid sheet opens, in milliseconds. */
    static GridHoldMs = 600;

    /** Locks both buttons until this action settles or its safety timer expires. Prompt Enhance owns its timeout. */
    beginAction(stopping = false, onTimeout = null, enhancing = false) {
        if (this.actionLock) {
            return null;
        }
        let action = { stopping, enhancing };
        action.finish = () => {
            if (this.actionLock != action) {
                return;
            }
            clearTimeout(timer);
            this.actionLock = null;
            this.updateActionButtons();
        };
        let timer = enhancing ? null : setTimeout(() => {
            action.finish();
            onTimeout?.();
        }, 12000);
        this.actionLock = action;
        this.updateActionButtons();
        return action;
    }

    /** Reflects the current lock even if the Create panel was built after a grid started. */
    updateActionButtons() {
        if (this.genButton) {
            this.genButton.disabled = !!this.actionLock;
            this.interruptButton.disabled = !!this.actionLock;
            this.interruptButton.textContent = this.actionLock?.stopping ? '…' : '✕';
        }
    }

    /** Stops the jobs shown by the queue chip. */
    doInterrupt() {
        let action = this.beginAction(true);
        if (!action) {
            return;
        }
        try {
            mGen.interrupt(action.finish);
        }
        catch (err) {
            action.finish();
            throw err;
        }
        // If the interrupt is refused, progress can rebuild the unfinished tiles and mGen re-polls status.
        this.clearUnfinished();
    }

    /** Generate on a short press (the saved grid, in Grid mode); a 600ms hold opens the grid form.
     *
     * Pointer events cover mouse and touch. A second listener for touch or click would also run: browsers
     * emit those for the same press, and the batch would start twice or the sheet would open on a click.
     * Travel is tracked, not just the fact of a move. A press that slides off is a scroll, not a tap, and
     * not a hold. A pointer the system takes away is never a tap. */
    wireGenerateButton() {
        let holdTimer = null;
        let held = false;
        let moved = false;
        let tracking = false;
        let startX = 0;
        let startY = 0;
        let cancelHold = () => {
            if (holdTimer) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }
        };
        this.genButton.addEventListener('pointerdown', (e) => {
            if (e.button != 0 || tracking || this.actionLock) {
                return;
            }
            held = false;
            moved = false;
            tracking = true;
            startX = e.clientX;
            startY = e.clientY;
            cancelHold();
            try {
                this.genButton.setPointerCapture(e.pointerId);
            }
            catch (err) {
                /* A synthetic event has no pointer to capture. */
            }
            holdTimer = setTimeout(() => {
                holdTimer = null;
                held = true;
                if (!this.actionLock) {
                    this.openGridSheet();
                }
            }, MCreate.GridHoldMs);
        });
        this.genButton.addEventListener('pointermove', (e) => {
            if (!tracking) {
                return;
            }
            if (Math.abs(e.clientX - startX) > MCreate.TapSlopPx || Math.abs(e.clientY - startY) > MCreate.TapSlopPx) {
                moved = true;
                cancelHold();
            }
        });
        this.genButton.addEventListener('pointerup', (e) => {
            if (e.button != 0 || !tracking) {
                return;
            }
            tracking = false;
            cancelHold();
            if (!held && !moved) {
                e.preventDefault();
                this.doGenerate();
            }
        });
        let cancelPress = () => {
            tracking = false;
            cancelHold();
            moved = true;
        };
        this.genButton.addEventListener('pointercancel', cancelPress);
        this.genButton.addEventListener('lostpointercapture', cancelPress);
        this.genButton.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    /** Applies the selected preset's Auto setting before handing the prompt to the batch or grid. */
    doGenerate() {
        if (this.actionLock) {
            return;
        }
        this.flushPromptSave();
        let prompt = this.promptBox?.value || '';
        if (prompt.trim() && mEnhance.autoEnabled() && prompt != mEnhance.appliedEnhancedText) {
            if (mEnhance.run) {
                return;
            }
            let action = this.beginAction(false, null, true);
            this.renderGenTarget();
            mEnhance.startRun(null, 0, result => {
                action.finish();
                this.renderGenTarget();
                if (result) {
                    mEnhance.applyResult(result);
                    this.generateBatchOrGrid();
                }
            });
            return;
        }
        this.generateBatchOrGrid();
    }

    /** Runs the saved grid or sends one batch after preparing any FL2VA frames. */
    generateBatchOrGrid() {
        if (typeof mGrid != 'undefined' && mGrid.isOn()) {
            mUI.clearError();
            mAutoComplete.hide();
            if (document.activeElement && document.activeElement.blur) {
                document.activeElement.blur();
            }
            mGrid.runOrOpen();
            return;
        }
        let preparing = false;
        let action = this.beginAction(false, () => {
            if (preparing) {
                this.setPending(false);
            }
        });
        let send = (input) => {
            preparing = false;
            mGen.generate(input, action.finish, () => this.actionLock == action);
        };
        let kick = (input) => {
            if (!`${input['prompt'] || ''}`.trim() && !input['promptimages'] && mState.activePresets.length == 0) {
                action.finish();
                mUI.warn('Type a prompt or pick a preset first.');
                return;
            }
            // The header error strip is sticky, so clear it here: from this point the last failure describes an
            // attempt the user has already moved on from. Cleared on the way out rather than on the way in so a
            // rejected input (the guard above) still leaves the reason it was rejected on screen.
            mUI.clearError();
            mAutoComplete.hide();
            if (document.activeElement && document.activeElement.blur) {
                document.activeElement.blur();
            }
            preparing = true;
            this.setPending(true);
            // The snapshot is re-read on every send, not just when the picker opens. A spoke's worker id changes
            // whenever the spoke restarts (see mState.genTarget), so a snapshot taken before that restart would pin
            // the request to a backend that no longer exists and the server refuses it outright. The round trip is
            // one local ListBackends call. Resolved here rather than in buildGenInput so the fallback notice fires
            // once per generation and not on every readout that rebuilds the input dict.
            mState.refreshBackendTargets(() => {
                if (this.actionLock != action) {
                    return;
                }
                this.renderGenTarget();
                let target = mState.resolveGenTarget();
                if (target.id == null) {
                    delete input['exactbackendid'];
                }
                else {
                    input['exactbackendid'] = target.id;
                }
                if (target.fellBack) {
                    mUI.warn(`${MCreate.genTargetName(mState.genTarget, mState.backendTargets)} is not available - running here instead.`);
                }
                if (typeof mControlNet != 'undefined' && mControlNet.isAnima(mState.mergedParams())) {
                    mControlNet.prepare(() => mState.buildGenInput(), prepared => {
                        if (this.actionLock != action) {
                            return;
                        }
                        if (!prepared.controlnetimageinput && target.id != null) {
                            prepared.exactbackendid = target.id;
                        }
                        send(prepared);
                    }, () => {
                        if (this.actionLock == action) {
                            this.setPending(false);
                            action.finish();
                        }
                    });
                }
                else {
                    send(input);
                }
            });
        };
        let afterPrep = () => {
            // Rebuild after prep so initimage/videoendimage pick up any scaled data URIs.
            if (this.actionLock == action) {
                kick(mState.buildGenInput());
            }
        };
        if (typeof mFramePrep != 'undefined' && mFramePrep.isSameFramePreset()) {
            mFramePrep.prepareFramesForGenerate().then(() => {
                if (this.actionLock != action) {
                    return;
                }
                mState.save();
                this.renderFrames();
                afterPrep();
            }).catch(err => {
                console.warn('frame prep failed, sending unscaled', err);
                afterPrep();
            });
            return;
        }
        afterPrep();
    }

    /** Short name for a target, used by the caret label and the fallback warning. Falls back to the stored
     * parent id when the snapshot has no row for it, so a spoke that is down is still named rather than
     * reading as a bare 'Remote'. */
    static genTargetName(target, rows) {
        target = MState.normalizeGenTarget(target);
        if (target.kind == 'auto') {
            return 'Auto';
        }
        if (target.kind == 'local') {
            return 'Hub';
        }
        let row = (rows || []).find(r => r.kind == 'remote' && r.parent == `${target.parent}`);
        return row ? row.label : `Backend ${target.parent}`;
    }

    /** Repaints the caret label from state, and marks it when the chosen target is known to be down. */
    renderGenTarget() {
        if (!this.genTargetButton) {
            return;
        }
        let grid = typeof mGrid != 'undefined' && mGrid.isOn();
        let target = grid ? mGrid.backend : MState.normalizeGenTarget(mState.genTarget);
        let name = MCreate.genTargetName(target, mState.backendTargets);
        this.genTargetLabel.textContent = grid ? `Grid ${name}` : name;
        this.genTargetButton.title = `Generating on ${name}`;
        // The count is on the button because a tap now starts every image in the grid.
        this.genButton.textContent = this.actionLock?.enhancing ? 'Enhancing...' : !grid ? 'Generate'
            : mGrid.isReady() ? `Run Grid (${mGrid.totalImages()})` : 'Set Up Grid';
        let down = target.kind != 'auto' && mState.backendTargets.length > 0 && !mState.findBackendTarget(target);
        this.genTargetButton.classList.toggle('m-gen-target-down', down);
    }

    /** Creates a switch for the configured backend while the rest of the row selects a generation target. */
    backendSwitch(row, label) {
        let control = mUI.el('button', 'm-backend-switch');
        control.type = 'button';
        control.dataset.backendId = row.toggleId;
        control.setAttribute('role', 'switch');
        control.setAttribute('aria-label', `Enable ${label}`);
        let pending = this.pendingBackendToggle;
        let enabled = pending?.backend_id == row.toggleId ? pending.enabled : row.enabled;
        control.setAttribute('aria-checked', `${enabled}`);
        let permitted = typeof permissions != 'undefined' && permissions.hasPermission('toggle_backends');
        control.setAttribute('aria-disabled', `${!permitted || !!pending}`);
        control.appendChild(mUI.el('span', 'm-backend-switch-track'));
        control.addEventListener('click', event => {
            event.stopPropagation();
            if (!permitted || this.pendingBackendToggle) {
                return;
            }
            this.pendingBackendToggle = { 'backend_id': row.toggleId, 'enabled': !row.enabled };
            this.renderGenTargetRows();
            genericRequest('ToggleBackend', { ...this.pendingBackendToggle }, () => {
                mState.refreshBackendTargets(() => {
                    this.pendingBackendToggle = null;
                    this.renderGenTargetRows?.();
                    this.renderGenTarget();
                });
            }, 0, error => {
                this.pendingBackendToggle = null;
                this.renderGenTargetRows?.();
                mUI.error(typeof error == 'string' ? error : 'Could not update backend.');
            });
        });
        return control;
    }

    /** Backend picker for the Generate split button. Shows the hub, configured spokes, and Automatic. */
    openGenTargetSheet() {
        let content = mUI.el('div', 'm-lora-sheet');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Generate on'));
        if (typeof mGrid != 'undefined' && MGrid.permitted()) {
            let modes = mUI.el('div', 'm-seg-group m-gen-mode');
            for (let [active, label] of [[false, 'Single'], [true, 'Grid']]) {
                let button = mUI.el('button', 'm-seg-button', label);
                button.classList.toggle('m-selected', mGrid.active == active);
                button.addEventListener('click', () => {
                    mGrid.setActive(active);
                    for (let other of modes.children) {
                        other.classList.toggle('m-selected', other == button);
                    }
                });
                modes.appendChild(button);
            }
            content.appendChild(modes);
        }
        let results = mUI.el('div', 'm-model-results');
        content.appendChild(results);
        let close = null;
        let selectedTarget = () => typeof mGrid != 'undefined' && mGrid.isOn() ? mGrid.backend : mState.genTarget;
        let pick = (target) => {
            if (typeof mGrid != 'undefined' && mGrid.isOn()) {
                mGrid.setBackend(target);
            }
            else {
                mState.genTarget = MState.normalizeGenTarget(target);
                mState.changed();
            }
            close();
        };
        let renderRows = () => {
            let focusedSwitch = results.contains(document.activeElement) ? document.activeElement.dataset.backendId : null;
            let focusAfterRender = null;
            results.innerHTML = '';
            let rows = mState.backendTargets;
            let add = (target, label, sub, usable, row = null) => {
                let item = mUI.el('div', 'm-model-result');
                let text = mUI.el('div', 'm-model-text');
                text.appendChild(mUI.el('div', 'm-model-name', label));
                if (sub) {
                    text.appendChild(mUI.el('div', 'm-model-sub', sub));
                }
                item.appendChild(text);
                if (MState.sameGenTarget(selectedTarget(), target)) {
                    item.classList.add('m-selected');
                }
                if (usable) {
                    item.addEventListener('click', () => pick(target));
                }
                else {
                    item.classList.add('m-row-disabled');
                }
                if (row?.toggleId != null) {
                    let control = this.backendSwitch(row, label);
                    item.appendChild(control);
                    if (control.dataset.backendId == focusedSwitch) {
                        focusAfterRender = control;
                    }
                }
                results.appendChild(item);
            };
            let locals = rows.filter(row => row.kind == 'local');
            let remotes = rows.filter(row => row.kind == 'remote');
            // With no snapshot the hub is still offered: it is the default, it is where an unpinned request
            // runs anyway, and refusing to draw a row would leave the sheet looking broken.
            if (locals.length == 0) {
                add({ 'kind': 'local' }, 'This machine (hub)', '', true);
            }
            for (let row of locals) {
                add({ 'kind': 'local' }, `${row.label} (hub)`, row.sub, row.usable, row);
            }
            // Deduped by parent: a spoke with several GPUs reports one child each, but the target names the
            // spoke, and whichever of its workers is free resolves at generate time.
            let seen = {};
            for (let row of remotes) {
                if (seen[row.parent]) {
                    continue;
                }
                seen[row.parent] = true;
                let worker = remotes.find(r => r.parent == row.parent && r.usable);
                add({ 'kind': 'remote', 'parent': row.parent }, row.label, worker?.sub || row.sub || 'Not available', !!worker, row);
            }
            if (remotes.length == 0) {
                results.appendChild(mUI.el('div', 'm-strip-empty', 'No peer backends connected.'));
            }
            add({ 'kind': 'auto' }, 'Automatic', '', true);
            focusAfterRender?.focus({ preventScroll: true });
        };
        this.renderGenTargetRows = renderRows;
        renderRows();
        mState.refreshBackendTargets(() => {
            renderRows();
            this.renderGenTarget();
        });
        this.genTargetButton.setAttribute('aria-expanded', 'true');
        close = mUI.openSheet(content, () => {
            this.renderGenTargetRows = null;
            this.genTargetButton.setAttribute('aria-expanded', 'false');
        });
    }

    /** Re-renders every dynamic region from state. */
    render() {
        this.renderArch();
        this.renderPresets();
        this.renderModelButton();
        this.renderGenTarget();
        if (document.activeElement != this.promptBox) {
            this.promptBox.value = mState.params['prompt'] || '';
            this.autoGrow(this.promptBox);
        }
        if (document.activeElement != this.negBox) {
            this.negBox.value = mState.params['negativeprompt'] || '';
        }
        // Opened when the negative prompt BECOMES non-empty - a reuse or a preset just put text in there -
        // rather than on every render. Forcing it open unconditionally meant the section could not be
        // collapsed again for as long as it held any text, and every re-open shoved the whole panel below it
        // down by the height of the box.
        let hasNeg = (mState.params['negativeprompt'] || '') != '';
        if (hasNeg && !this.negWasFilled) {
            this.negWrap.open = true;
        }
        this.negWasFilled = hasNeg;
        this.renderFrames();
        if (typeof mControlNet != 'undefined') {
            mControlNet.render();
        }
        this.renderImageStrip();
        this.renderQuickParams();
        let loras = mState.getLoras();
        this.loraButton.textContent = 'LoRA';
        this.renderAdvChips();
    }

    /** Architecture picker: one entry per preset folder. Hidden unless there are at least two groups to
     * choose between, since a single-group picker is a control that can only ever say one thing. A stored
     * filter naming a group that no longer exists falls back to "all" rather than showing an empty list. */
    renderArch() {
        let groups = mState.presetGroups();
        if (groups.length < 2) {
            this.archSelect.style.display = 'none';
            this.presetRow.classList.add('m-folder-hidden');
            return;
        }
        this.archSelect.style.display = '';
        this.presetRow.classList.remove('m-folder-hidden');
        if (mState.archFilter && !groups.includes(mState.archFilter)) {
            mState.archFilter = '';
        }
        MCreate.syncOptions(this.archSelect, [['', 'All'], ...groups.map(group => [group, group])], mState.archFilter);
    }

    /** Alphabetical preset picklist. Single pick on purpose: the full UI can merge several presets into one
     * generation and this client deliberately cannot. The merge is an order-sensitive stack that nothing on
     * screen could show, so what it produced on a phone was a list where each tap silently added one more
     * invisible layer - and the fork owner never uses it. The selected option IS the active preset;
     * "No preset" clears it. State stays an array so buildGenInput and the preset editor are untouched; it
     * simply never holds more than one entry from here. */
    renderPresets() {
        if (mState.presets.length == 0) {
            MCreate.syncOptions(this.presetSelect, [['', 'No presets']], '');
            this.presetSelect.disabled = true;
            return;
        }
        // An ACTIVE preset always shows, even when the architecture filter would hide it. Filtering it out
        // of the list would not deactivate it - it would keep merging into every generation with no option
        // left on screen to switch it off, which is a trap rather than a filter.
        let visible = mState.presets.filter(preset => typeof MControlNet == 'undefined' || !MControlNet.isPreset(preset))
            .filter(preset => !mState.archFilter
            || MState.presetGroup(preset.title) == mState.archFilter
            || mState.activePresets.includes(preset.title));
        if (visible.length == 0) {
            MCreate.syncOptions(this.presetSelect, [['', 'No presets']], '');
            this.presetSelect.disabled = true;
            return;
        }
        this.presetSelect.disabled = false;
        let entries = [];
        for (let preset of visible) {
            // Shorten labels in the selected folder. An active preset from another folder keeps its path.
            let label = preset.title;
            if (mState.archFilter && label.startsWith(`${mState.archFilter}/`)) {
                label = label.substring(mState.archFilter.length + 1);
            }
            entries.push([preset.title, label]);
        }
        entries.sort((a, b) => MState.PresetNameCollator.compare(a[1], b[1]));
        entries.unshift(['', 'No preset']);
        MCreate.syncOptions(this.presetSelect, entries, mState.activePresets[0] || '');
    }

    /** Model button label. Hidden entirely when the user lacks the model parameter permission, since
     * ListT2IParams only reports parameters the session is allowed to set. The label is only the model
     * name. Red means the sent checkpoint is not the one the other side of the preset merge would use;
     * the reason is the title, so a long parenthetical cannot clip the name. */
    renderModelButton() {
        if (!mState.paramMeta['model']) {
            this.modelButton.style.display = 'none';
            return;
        }
        this.modelButton.style.display = '';
        this.modelButton.classList.remove('m-selected', 'm-overridden');
        this.modelButton.title = '';
        let manual = mState.params['model'];
        // buildGenInput() is what the next generation sends. A model edited after the preset was selected
        // is in userTouched and wins. A model picked earlier is not, so the preset's checkpoint wins.
        let effective = mState.buildGenInput()['model'];
        let presetModel = mState.presetParam('model');
        let same = (a, b) => MState.stripModelExt(`${a || ''}`) == MState.stripModelExt(`${b || ''}`);
        if (!effective) {
            this.modelButton.textContent = 'Checkpoint';
            if (presetModel && mState.userTouched.has('model')) {
                this.modelButton.classList.add('m-overridden');
                this.modelButton.title = 'Cleared over the preset';
            }
            return;
        }
        this.modelButton.textContent = mUI.modelName(effective);
        // Normalised, because a preset stores 'qwen/Foo' where the picker stores 'qwen/Foo.safetensors'.
        if (mState.userTouched.has('model') && presetModel && !same(effective, presetModel)) {
            this.modelButton.classList.add('m-overridden');
            this.modelButton.title = 'Your pick overrides the preset';
            return;
        }
        if (manual && !same(effective, manual)) {
            this.modelButton.classList.add('m-overridden');
            this.modelButton.title = 'Preset overrides your pick';
            return;
        }
        if (manual) {
            this.modelButton.classList.add('m-selected');
            return;
        }
        if (presetModel) {
            this.modelButton.title = 'Set by the active preset';
        }
    }

    /** Paints one control red when its explicit value differs from the active preset's value. */
    markOverridden(el, key, shown) {
        el.classList.toggle('m-overridden', mState.overrideDiffers(key, shown));
    }

    /** Rebuilds a `<select>`'s options only when the list it should show actually changed.
     *
     * render() runs on every state change, and an unconditional `select.innerHTML = ''` destroys the very
     * option the user is looking at - including while that select still holds focus from the tap that just
     * changed it. Chrome hides what that costs behind scroll anchoring; iOS Safari has no scroll anchoring,
     * so a rebuild above the fold shifts the panel under the finger. That is the "changing the aspect ratio
     * jumps the page" report, and it was never about the aspect ratio - every control goes through the same
     * render. Comparing a signature first makes the common case (nothing changed but the selected value) a
     * pure value assignment with no DOM churn at all.
     * `entries` is an array of [value, label] pairs. */
    static syncOptions(select, entries, value) {
        let signature = JSON.stringify(entries);
        if (select.mOptionSignature != signature) {
            select.mOptionSignature = signature;
            select.innerHTML = '';
            for (let entry of entries) {
                let option = document.createElement('option');
                option.value = entry[0];
                option.textContent = entry[1];
                select.appendChild(option);
            }
        }
        if (select.value != value) {
            select.value = value;
        }
    }

    /** How deep the picker listings recurse. The pickers are flat searchable lists, not folder browsers, so
     * this has to reach the bottom of the tree - at the previous depth of 5, anything nested deeper simply
     * did not exist as far as the picker was concerned. */
    static ListDepth = 32;

    /** How many ListModels calls the LoRA metadata queue keeps in flight. */
    static MetadataFetchParallel = 4;

    /** How many LoRA metadata rows one ListModels page asks for. Search uses the same size. */
    static LoraCacheLimit = 500;

    /** ListModels limit for one visible LoRA row. The search is that file's stem, inside its folder. */
    static LoraRowFetchLimit = 10;

    /** Coalesces visible-row metadata responses into fewer paint updates. */
    static LoraMetaPaintMs = 80;

    /** Trailing delay for LoRA search. Clearing the field renders on the same turn. */
    static SearchDebounceMs = 150;

    /**
     * Runs render once after a burst of input, and immediately when the field is cleared.
     * The timer reads the field at fire time, so a later clear cancels a pending filtered render.
     */
    static bindSearchInput(input, render) {
        let timer = null;
        input.addEventListener('input', () => {
            if (timer != null) {
                clearTimeout(timer);
                timer = null;
            }
            if (`${input.value}` == '') {
                render();
                return;
            }
            timer = setTimeout(() => {
                timer = null;
                render();
            }, MCreate.SearchDebounceMs);
        });
    }

    /** LoRA section chip values, in tap order: [section ID, label]. IDs are Swarm's section IDs
     * (T2IParamInput.SectionID_*): 0 every section, 5 base only, 1 refiner only. */
    static LoraSections = [['0', 'Full'], ['5', 'Base'], ['1', 'Refine']];

    /** Chip label for a LoRA's section ID; IDs outside the cycle (eg video sections set by Genpage) show as-is. */
    static loraSectionLabel(confinement) {
        let entry = MCreate.LoraSections.find(item => item[0] == `${confinement}`);
        return entry ? entry[1] : `S${confinement}`;
    }

    /** How many rows a picker renders at once. Truncation is reported rather than silent - see buildCountRow. */
    static ListCap = 120;

    /** Classic model-browser sort. The stored value is ListModels' sortBy: Name, Title, DateCreated, DateModified. */
    static LoraSortModes = [['Name', 'Name'], ['Title', 'Title'], ['DateCreated', 'Date Created'], ['DateModified', 'Date Modified']];

    /** The LoRA sort Classic last saved, or Name. Shared keys, so the two layouts stay on the same choice. */
    static loraSortSetting() {
        let mode = 'Name';
        let reverse = false;
        try {
            let stored = localStorage.getItem('models_LoRA_sort_by');
            if (MCreate.LoraSortModes.some(entry => entry[0] == stored)) {
                mode = stored;
            }
            reverse = localStorage.getItem('models_LoRA_sort_reverse') == 'true';
        }
        catch (e) {
            /* private mode has no storage; Name is the same default Classic uses */
        }
        return { 'mode': mode, 'reverse': reverse };
    }

    /** Orders a LoRA list the way Classic's model browser does.
     * Name and Title are A-Z, then by file name. Dates are newest first.
     * A missing timestamp ranks as oldest, matching ListModels.
     * Reverse flips that whole order. Returns a copy. */
    static sortLoras(list) {
        return MCreate.sortModels(list, MCreate.loraSortSetting());
    }

    /** Orders model rows using the same four modes as Classic. Returns a copy. */
    static sortModels(list, setting) {
        let mode = setting.mode;
        let reverse = setting.reverse;
        let nameOf = (model) => `${model.name || ''}`;
        let titleOf = (model) => model.title ? `${model.title}` : '';
        let timeOf = (model, field) => {
            let n = Number(model[field]);
            if (!Number.isFinite(n) || n <= 0) {
                return 0;
            }
            return n;
        };
        return list.slice().sort((a, b) => {
            let primary = 0;
            if (mode == 'Title') {
                primary = titleOf(a).localeCompare(titleOf(b));
            }
            if (mode == 'DateCreated' || mode == 'DateModified') {
                let field = mode == 'DateCreated' ? 'time_created' : 'time_modified';
                let delta = timeOf(b, field) - timeOf(a, field);
                if (delta != 0) {
                    primary = delta;
                }
            }
            if (primary == 0) {
                primary = nameOf(a).localeCompare(nameOf(b));
            }
            if (reverse) {
                primary = -primary;
            }
            return primary;
        });
    }

    /** Number of rows on one picker page. */
    static PickerPageSize = 100;

    /** Adds explicit Previous/Next controls for a picker result set. */
    buildPager(page, total, onPage) {
        let pages = Math.max(1, Math.ceil(total / MCreate.PickerPageSize));
        let pager = mUI.el('div', 'm-pagination');
        let previous = mUI.el('button', 'm-pagination-button', 'Previous');
        previous.disabled = page == 0;
        previous.addEventListener('click', () => onPage(page - 1));
        pager.appendChild(previous);
        pager.appendChild(mUI.el('span', 'm-pagination-status', `Page ${page + 1} of ${pages}`));
        let next = mUI.el('button', 'm-pagination-button', 'Next');
        next.disabled = page >= pages - 1;
        next.addEventListener('click', () => onPage(page + 1));
        pager.appendChild(next);
        pager.hidden = total <= MCreate.PickerPageSize;
        return pager;
    }

    /** Footer telling you how much of the list you are actually looking at. A cap that says nothing is
     * indistinguishable from models that are missing. */
    buildCountRow(shown, total, noun) {
        if (total == 0) {
            return mUI.el('div', 'm-strip-empty', `No ${noun} match that search.`);
        }
        if (shown >= total) {
            return mUI.el('div', 'm-list-count', `${total} ${noun}`);
        }
        return mUI.el('div', 'm-list-count', `${shown} of ${total} ${noun}`);
    }

    /** Failed-list row with a working Retry, for the model/LoRA sheets. Without this a failed ListModels left
     *  the sheet reading "Loading..." forever: the cached list stays null, so re-opening silently re-fires the
     *  same request and lands on the same dead row, with the only visible sign a toast that has since gone. */
    buildRetryRow(message, onRetry) {
        let wrap = mUI.el('div', 'm-strip-empty', message);
        let retry = mUI.el('button', 'm-model-plain-row', 'Retry');
        retry.addEventListener('click', onRetry);
        wrap.appendChild(retry);
        return wrap;
    }

    /** Search filter shared by the checkpoint picker, the LoRA sheet, and the Models tab.
     * Matches the file name without its folder or weight-file extension, and the metadata title.
     * Trigger phrases and folder names are not searched. */
    static filterModels(list, term) {
        // Every word must appear somewhere, in any order: "aria zen" finds "Aria 4 Outfits - Zenless Zone
        // Zero". Separators in file names (_ - / . () [] ,) count as spaces on both sides.
        let words = MCreate.searchWords(term);
        if (words.length == 0) {
            return list;
        }
        return list.filter(model => {
            // A phone should normalize each 18K-LoRA search corpus once, not once per model per keystroke.
            if (model._mSearchText == null) {
                let stem = MCreate.modelSearchStem(model.name);
                model._mSearchText = ` ${MCreate.searchWords(`${stem} ${model.title || ''}`).join(' ')} `;
            }
            for (let word of words) {
                if (!model._mSearchText.includes(word)) {
                    return false;
                }
            }
            return true;
        });
    }

    /** Lowercased search words, split on whitespace and file-name punctuation. */
    static searchWords(text) {
        return `${text || ''}`.toLowerCase().split(/[\s_\-\/\\.,;:()\[\]{}|'"]+/).filter(word => word.length > 0);
    }

    /** File name with the folder and the weight-file extension removed.
     * loraFileStem drops the folder and the extensions MState.stripModelExt knows. .pth is one more. */
    static modelSearchStem(name) {
        return MCreate.loraFileStem(name).replace(/\.pth$/i, '');
    }

    /** True when search ranking is allowed. Name A-Z is the only sort ranking does not override. */
    static ranksNameSort(setting) {
        return !!setting && setting.mode == 'Name' && !setting.reverse;
    }

    /** Exact file-name matches, then file names that start with the query, then the rest.
     * Both sides are searchWords joined by one space. Order inside a tier stays as it arrived.
     * An empty query returns the same list. */
    static rankSearchMatches(list, term) {
        let query = MCreate.searchWords(term).join(' ');
        if (!query || !list) {
            return list;
        }
        let exact = [];
        let prefix = [];
        let rest = [];
        for (let model of list) {
            let stem = MCreate.searchWords(MCreate.modelSearchStem(model && model.name)).join(' ');
            if (stem == query) {
                exact.push(model);
            }
            else if (stem.startsWith(query)) {
                prefix.push(model);
            }
            else {
                rest.push(model);
            }
        }
        return exact.concat(prefix, rest);
    }

    /** Narrows a picker list to the selected architecture and builds the row that explains what happened.
     * Returns {list, row}, where row is null when there is nothing worth saying - no filter selected, or a
     * filter that turned out to hide nothing. The escape hatch is deliberate: the group's compat classes are
     * inferred from what its presets happen to select, so it can be wrong, and a picker that silently omits
     * a model with no way to get it back is worse than no filter at all. */
    applyArchFilter(list, subtype, state, rerender, group = mState.archFilter) {
        let narrowed = mState.filterByArch(list, subtype, group);
        if (narrowed.length == list.length) {
            return { 'list': list, 'row': null };
        }
        let row = mUI.el('button', 'm-arch-note');
        row.textContent = state.showAll
            ? `Filter by ${group}`
            : `Show all (${list.length - narrowed.length} outside ${group})`;
        row.addEventListener('click', () => {
            state.showAll = !state.showAll;
            rerender();
        });
        return { 'list': state.showAll ? list : narrowed, 'row': row };
    }

    /** Narrows a LoRA list to what the selected checkpoint can load, and builds the row that explains what
     * happened. Same contract and same escape hatch as applyArchFilter: returns {list, row}, row is null when
     * there is nothing worth saying (no checkpoint compat class to go on, or a filter that hid nothing), and
     * the row toggles the filter off. The hatch matters more here than for the arch picker because this
     * filter is never asked for - it follows the checkpoint - so it has to be visible and reversible when a
     * model's metadata turns out to be wrong. */
    applyModelFilter(list, subtype, state, rerender, compats = mState.activeModelCompats()) {
        let narrowed = mState.filterByModelCompat(list, subtype, compats);
        if (narrowed.length == list.length) {
            return { 'list': list, 'row': null };
        }
        let row = mUI.el('button', 'm-arch-note');
        let compat = compats.join(' + ');
        row.textContent = state.showAll
            ? `Filter by ${compat}`
            : `Show all (${list.length - narrowed.length} outside ${compat})`;
        row.addEventListener('click', () => {
            state.showAll = !state.showAll;
            rerender();
        });
        return { 'list': state.showAll ? list : narrowed, 'row': row };
    }

    /** Checkpoint picker sheet. Same shape as the LoRA sheet: search plus a lazily fetched list. */
    openModelSheet() {
        mState.refreshUserData();
        let content = mUI.el('div', 'm-lora-sheet');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Model'));
        let search = document.createElement('input');
        search.type = 'text';
        MCreate.disableBrowserTextSuggestions(search);
        search.placeholder = 'Search checkpoints';
        search.className = 'm-lora-search';
        content.appendChild(search);
        let results = mUI.el('div', 'm-model-results');
        content.appendChild(results);
        let close = null;
        let archState = { 'showAll': false };
        let page = 0;
        let renderResults = () => {
            results.innerHTML = '';
            let clear = mUI.el('button', 'm-model-plain-row', 'Use server default');
            clear.addEventListener('click', () => {
                mState.unsetParam('model');
                mState.changed();
                close();
            });
            results.appendChild(clear);
            if (!this.modelList) {
                results.appendChild(this.modelListError
                    ? this.buildRetryRow('Could not load checkpoints.', () => loadModelList())
                    : mUI.el('div', 'm-strip-empty', 'Loading...'));
                return;
            }
            let arch = this.applyArchFilter(this.modelList, 'Stable-Diffusion', archState, renderResults);
            if (arch.row) {
                results.appendChild(arch.row);
            }
            // This sheet has no sort control, so results stay in list order. Name-sort ranking is on the LoRA sheet and the Models tab.
            let matches = mState.starredFirst(MCreate.filterModels(arch.list, search.value), 'Stable-Diffusion');
            let pages = Math.max(1, Math.ceil(matches.length / MCreate.PickerPageSize));
            page = Math.min(page, pages - 1);
            let start = page * MCreate.PickerPageSize;
            let end = Math.min(start + MCreate.PickerPageSize, matches.length);
            for (let i = start; i < end; i++) {
                let model = matches[i];
                let item = mUI.el('div', 'm-model-result');
                let thumb = mUI.modelThumb(model, 'm-model-thumb');
                if (thumb) {
                    item.appendChild(thumb);
                }
                item.appendChild(mUI.modelText(model, null));
                let star = mUI.starBadge('Stable-Diffusion', model.name);
                if (star) {
                    item.appendChild(star);
                }
                if (mState.params['model'] == model.name) {
                    item.classList.add('m-selected');
                }
                item.addEventListener('click', () => {
                    mState.setParam('model', model.name);
                    mState.changed();
                    close();
                });
                results.appendChild(item);
            }
            results.appendChild(this.buildCountRow(matches.length, matches.length, 'checkpoints'));
            results.appendChild(this.buildPager(page, matches.length, next => {
                page = next;
                renderResults();
            }));
        };
        search.addEventListener('input', () => {
            page = 0;
            renderResults();
        });
        let loadModelList = () => {
            this.modelListError = false;
            renderResults();
            let epoch = this.modelListEpoch || 0;
            genericRequest('ListModels', { 'path': '', 'depth': MCreate.ListDepth, 'subtype': 'Stable-Diffusion', 'sortBy': 'Name', 'allowRemote': true, 'sortReverse': false, 'dataImages': false }, data => {
                if (epoch != (this.modelListEpoch || 0)) {
                    return;
                }
                this.modelList = data.files || [];
                renderResults();
            }, 0, err => {
                if (epoch != (this.modelListEpoch || 0)) {
                    return;
                }
                this.modelListError = true;
                renderResults();
                showError(err);
            });
        };
        this.modelSheetReload = () => {
            loadModelList();
        };
        if (!this.modelList) {
            loadModelList();
        }
        renderResults();
        close = mUI.openSheet(content, () => {
            this.modelSheetReload = null;
        });
    }

    /** Opens the server image browser (or falls back to the phone file input) to fill a frame slot.
     * The server browser supports Output and permitted machine folders. */
    openFramePicker(slot) {
        if (typeof mImageBrowser == 'undefined') {
            slot.fileInput.click();
            return;
        }
        mImageBrowser.open({
            'title': slot.pickTitle || (slot === this.startFrameSlot ? 'Start frame' : (slot === this.endFrameSlot ? 'End frame' : 'Pick frame')),
            'mediaTypes': ['image'],
            'allowPhone': true,
            'onPick': (entry) => {
                slot.setEntry(entry);
                mState.changed();
            }
        });
    }


    /** Same browser as frame slots, but appends to promptImages. Phone multi-select still goes through
     * the hidden file input so several device photos can be added in one go. */
    openPromptImagePicker() {
        if (typeof mImageBrowser == 'undefined') {
            this.fileInput.click();
            return;
        }
        let content = mUI.el('div', 'm-imgbrowser-chooser');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Add image'));
        let close = null;
        let serverBtn = mUI.el('button', 'm-imgbrowser-chooser-btn', 'Browse Folders');
        serverBtn.addEventListener('click', () => {
            if (close) { close(); }
            mImageBrowser.open({
                'title': 'Add prompt image',
                'mediaTypes': ['image'],
                'allowPhone': false,
                'onPick': (entry) => {
                    mState.promptImages.push(entry);
                    mState.changed();
                }
            });
        });
        let phoneBtn = mUI.el('button', 'm-imgbrowser-chooser-btn m-imgbrowser-chooser-secondary', 'From phone');
        phoneBtn.addEventListener('click', () => {
            if (close) { close(); }
            this.fileInput.click();
        });
        content.appendChild(serverBtn);
        content.appendChild(phoneBtn);
        close = mUI.openSheet(content);
    }

    /** Builds one start/end-frame slot: empty "+" opens the server image browser (phone fallback inside
     * the sheet); filled shows a thumbnail with a >=44px remove control. `getEntry`/`setEntry` read/write
     * the matching mState field (initImage or videoEndImage) so this one method serves both slots. */
    buildFrameSlot(label, getEntry, setEntry) {
        let slot = mUI.el('div', 'm-frame-slot');
        slot.appendChild(mUI.el('div', 'm-frame-slot-label', label));
        let body = mUI.el('div', 'm-frame-slot-body');
        slot.appendChild(body);
        // Visible Paste: iOS Safari rarely fires paste on an empty + button / document listener,
        // and long-press on + does not show a system Paste callout. A tap is a user gesture for
        // navigator.clipboard.read(); setEntry still mirrors End when Same-as-start is ON.
        let pasteBtn = mUI.el('button', 'm-frame-paste', 'Paste');
        pasteBtn.type = 'button';
        pasteBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.pasteFrameFromClipboard(slot);
        });
        slot.appendChild(pasteBtn);
        let fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.style.display = 'none';
        fileInput.addEventListener('change', () => {
            let file = fileInput.files[0];
            if (file) {
                this.applyFrameFile(slot, file);
            }
            fileInput.value = '';
        });
        slot.appendChild(fileInput);
        slot.getEntry = getEntry;
        slot.setEntry = setEntry;
        slot.body = body;
        slot.fileInput = fileInput;
        slot.pasteBtn = pasteBtn;
        // Paste/drop onto the slot (or its + / thumb). Goes through setEntry so Start paste
        // mirrors to End when Same-as-start is ON - same path as browser pick / From phone.
        slot.addEventListener('paste', (e) => {
            if (this.applyFrameFromTransfer(slot, e.clipboardData) > 0) {
                e.preventDefault();
                e.stopPropagation();
            }
        });
        slot.setAttribute('tabindex', '0');
        // Long-press: open a tiny sheet (setTimeout clears Safari user-activation, so clipboard.read
        // needs a fresh tap). Right-click calls clipboard.read directly (desktop gesture).
        this.bindFrameLongPress(body, () => {
            slot._suppressNextClick = true;
            this.offerFramePaste(slot);
        });
        slot.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            this.pasteFrameFromClipboard(slot);
        });
        slot.addEventListener('dragover', (e) => {
            if (e.dataTransfer && [...(e.dataTransfer.types || [])].some(t => t == 'Files' || t == 'files')) {
                e.preventDefault();
                slot.classList.add('m-frame-drop-hover');
            }
        });
        slot.addEventListener('dragleave', () => slot.classList.remove('m-frame-drop-hover'));
        slot.addEventListener('drop', (e) => {
            slot.classList.remove('m-frame-drop-hover');
            if (this.applyFrameFromTransfer(slot, e.dataTransfer) > 0) {
                e.preventDefault();
                e.stopPropagation();
            }
        });
        return slot;
    }

    /** Long-press sheet: Paste (fresh gesture for clipboard.read) + Browse. Used because a setTimeout
     * long-press itself is not a Safari user activation for navigator.clipboard.read. */
    offerFramePaste(slot) {
        if (!slot) {
            return;
        }
        let title = slot.pickTitle || (slot === this.startFrameSlot ? 'Start frame' : (slot === this.endFrameSlot ? 'End frame' : 'Frame'));
        let content = mUI.el('div', 'm-imgbrowser-chooser');
        content.appendChild(mUI.el('div', 'm-sheet-title', title));
        let close = null;
        let pasteBtn = mUI.el('button', 'm-imgbrowser-chooser-btn', 'Paste from clipboard');
        pasteBtn.addEventListener('click', () => {
            if (close) {
                close();
            }
            this.pasteFrameFromClipboard(slot);
        });
        let pickBtn = mUI.el('button', 'm-imgbrowser-chooser-btn m-imgbrowser-chooser-secondary', 'Browse / phone');
        pickBtn.addEventListener('click', () => {
            if (close) {
                close();
            }
            this.openFramePicker(slot);
        });
        content.appendChild(pasteBtn);
        content.appendChild(pickBtn);
        close = mUI.openSheet(content);
    }

    /** Long-press (~550ms, cancelled on move) on a frame slot body - iOS empty + has no Paste callout. */
    bindFrameLongPress(el, onLongPress) {
        if (!el || typeof onLongPress != 'function') {
            return;
        }
        let timer = null;
        let startX = 0;
        let startY = 0;
        let clear = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        };
        el.addEventListener('touchstart', (e) => {
            if (!e.touches || e.touches.length != 1) {
                return;
            }
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            clear();
            timer = setTimeout(() => {
                timer = null;
                onLongPress();
            }, 550);
        }, { 'passive': true });
        el.addEventListener('touchmove', (e) => {
            if (!timer || !e.touches || !e.touches[0]) {
                return;
            }
            let t = e.touches[0];
            if (Math.abs(t.clientX - startX) > 12 || Math.abs(t.clientY - startY) > 12) {
                clear();
            }
        }, { 'passive': true });
        el.addEventListener('touchend', clear, { 'passive': true });
        el.addEventListener('touchcancel', clear, { 'passive': true });
    }

    /** Reads the system clipboard for an image (Safari iOS needs this tap as the user gesture) and
     * attaches it via setEntry - same path as browser pick / From phone (Start mirrors End when
     * Same-as-start is ON). Only the frame Paste button / long-press / context menu call this;
     * prompt-focused pastes still go through onPaste on the prompt box. */
    async pasteFrameFromClipboard(slot) {
        if (!slot) {
            return false;
        }
        // Explicit frame Paste: blur prompt/text fields so we do not race prompt onPaste.
        let active = document.activeElement;
        if (active && active !== slot && active !== slot.pasteBtn && active.closest) {
            if (active.closest('.m-prompt') || (active.tagName == 'TEXTAREA') ||
                (active.tagName == 'INPUT' && active.type != 'checkbox' && active.type != 'file' && !slot.contains(active))) {
                active.blur();
            }
        }
        if (navigator.clipboard && typeof navigator.clipboard.read == 'function') {
            try {
                let items = await navigator.clipboard.read();
                for (let i = 0; i < items.length; i++) {
                    let item = items[i];
                    let types = item.types || [];
                    let imageType = null;
                    for (let t = 0; t < types.length; t++) {
                        if (types[t] && types[t].startsWith('image/')) {
                            imageType = types[t];
                            break;
                        }
                    }
                    if (!imageType) {
                        continue;
                    }
                    let blob = await item.getType(imageType);
                    if (!blob) {
                        continue;
                    }
                    let ext = imageType.split('/')[1] || 'png';
                    if (ext.indexOf('+') >= 0) {
                        ext = ext.split('+')[0];
                    }
                    let file = new File([blob], 'clipboard.' + ext, { 'type': imageType });
                    this.applyFrameFile(slot, file);
                    return true;
                }
                mUI.toast('No image on clipboard', 'warn');
                return false;
            }
            catch (err) {
                // NotAllowedError / NotFoundError / insecure context - fall through to guidance.
                console.warn('frame clipboard.read failed', err);
            }
        }
        // Fallback: focus the slot so a subsequent system Paste (if the OS offers one) hits slot paste.
        try {
            slot.focus();
        }
        catch (e) { /* ignore */ }
        mUI.toast('Clipboard blocked - copy an image, then tap Paste again (or use +)', 'warn');
        return false;
    }

    /** First image from a paste/drop DataTransfer into a frame slot. Returns 1 if attached, else 0. */
    applyFrameFromTransfer(slot, data) {
        if (!slot || !data) {
            return 0;
        }
        let file = null;
        let items = data.items || [];
        for (let i = 0; i < items.length; i++) {
            let item = items[i];
            if (item.kind == 'file' && item.type && item.type.startsWith('image/')) {
                file = item.getAsFile();
                if (file) {
                    break;
                }
            }
        }
        if (!file && data.files) {
            for (let i = 0; i < data.files.length; i++) {
                let f = data.files[i];
                if (f.type && f.type.startsWith('image/')) {
                    file = f;
                    break;
                }
            }
        }
        if (!file) {
            return 0;
        }
        this.applyFrameFile(slot, file);
        return 1;
    }

    /** Reads a File to a data URI and sets it on the frame slot via setEntry (mirrors Same-as-start). */
    applyFrameFile(slot, file) {
        if (!slot || !file) {
            return;
        }
        let reader = new FileReader();
        reader.onload = () => {
            slot.setEntry({ 'kind': 'data', 'value': reader.result });
            mState.changed();
        };
        reader.readAsDataURL(file);
    }

    /** Collapsible "Start / end frame" section for image-to-video presets (eg MiniMax H3 FL2VA), styled and
     * behaved like the negative-prompt <details> immediately above it: always present, collapsed by default,
     * auto-opens the first time either slot BECOMES filled (reuse/state restore) but never force-closes.
     * Same-as-start (m_frame_prep.js) defaults ON for FL2VA 360-orbit / same-frame presets so End mirrors
     * Start; the toggle allows an override without leaving /simple. On MiniMax hybrid / FL2VA / Eros,
     * setting or pasting Start also snaps aspect to that frame's closest ratio. End does not.
     * The aspect stepper still overrides after the frame is set. */
    buildFramesSection() {
        let wrap = mUI.el('details', 'm-neg-wrap');
        let summary = mUI.el('summary', 'm-neg-summary', 'Start / end frame');
        summary.appendChild(mUI.caret());
        wrap.appendChild(summary);
        let sameRow = mUI.el('label', 'm-frame-same-row');
        this.sameAsStartInput = document.createElement('input');
        this.sameAsStartInput.type = 'checkbox';
        this.sameAsStartInput.className = 'm-frame-same-check';
        this.sameAsStartInput.addEventListener('change', () => {
            if (typeof mFramePrep != 'undefined') {
                mFramePrep.setSameAsStart(this.sameAsStartInput.checked);
                if (this.sameAsStartInput.checked) {
                    mFramePrep.mirrorStartToEnd();
                }
                mState.changed();
            }
        });
        sameRow.appendChild(this.sameAsStartInput);
        sameRow.appendChild(document.createTextNode(' Same as start'));
        this.sameAsStartRow = sameRow;
        wrap.appendChild(sameRow);
        let row = mUI.el('div', 'm-frame-row');
        this.startFrameSlot = this.buildFrameSlot('Start frame', () => mState.initImage, entry => {
            mState.initImage = entry;
            this.startFrameSeq = (this.startFrameSeq || 0) + 1;
            let seq = this.startFrameSeq;
            // Captured before the async scale. A stepper tap during that wait bumps startAspectGen
            // and must win; setting the frame itself must not bump, or it would cancel its own apply.
            let aspectGen = this.startAspectGen || 0;
            // Scale on attach for same-frame presets so the thumbnail matches what Generate will send.
            // Closest aspect runs after the scale, on the frame that will actually be sent.
            if (entry && typeof mFramePrep != 'undefined' && mFramePrep.isSameFramePreset()) {
                mFramePrep.scaleEntry(entry).then(scaled => {
                    if (seq != this.startFrameSeq) {
                        return;
                    }
                    mState.initImage = scaled;
                    if (mFramePrep.sameAsStartEnabled()) {
                        mFramePrep.mirrorStartToEnd();
                    }
                    this.applyStartFrameAspect(scaled, seq, aspectGen);
                    mState.changed();
                }).catch(() => {
                    if (seq != this.startFrameSeq) {
                        return;
                    }
                    if (mFramePrep.sameAsStartEnabled()) {
                        mFramePrep.mirrorStartToEnd();
                        mState.changed();
                    }
                    this.applyStartFrameAspect(mState.initImage, seq, aspectGen);
                });
                return;
            }
            if (typeof mFramePrep != 'undefined' && mFramePrep.sameAsStartEnabled()) {
                mFramePrep.mirrorStartToEnd();
            }
            this.applyStartFrameAspect(entry, seq, aspectGen);
        });
        this.endFrameSlot = this.buildFrameSlot('End frame', () => mState.videoEndImage, entry => {
            // End never sets aspect. Same-as-start mirrors this slot from Start and must not
            // fight the closest ratio the start frame just applied.
            // A manual End pick is an explicit override of Same-as-start.
            if (entry && typeof mFramePrep != 'undefined' && mFramePrep.sameAsStartEnabled()) {
                mFramePrep.setSameAsStart(false);
                if (this.sameAsStartInput) {
                    this.sameAsStartInput.checked = false;
                }
            }
            mState.videoEndImage = entry;
        });
        row.appendChild(this.startFrameSlot);
        row.appendChild(this.endFrameSlot);
        wrap.appendChild(row);
        this.framesWrap = wrap;
        // One document-level paste: when Create is visible and focus is inside the frames
        // section (not the prompt), a single paste attaches Start (and mirrors End if Same-as-start).
        if (!this._framePasteBound) {
            this._framePasteBound = true;
            document.addEventListener('paste', (e) => {
                if (!this.panel || this.panel.style.display == 'none') {
                    return;
                }
                if (!this.framesWrap || this.framesWrap.hidden || !this.framesWrap.open) {
                    return;
                }
                if (e.target && e.target.closest) {
                    if (e.target.closest('.m-prompt') || e.target.closest('textarea') || e.target.closest('input')) {
                        return;
                    }
                    // Slot handlers already ran for in-slot paste; skip double-attach.
                    if (e.target.closest('.m-frame-slot')) {
                        return;
                    }
                    if (!e.target.closest('.m-neg-wrap') && document.activeElement != this.framesWrap
                        && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('.m-frame-slot'))) {
                        // Only claim pastes clearly aimed at the frames UI (focus inside section).
                        if (!this.framesWrap.contains(document.activeElement) && !this.framesWrap.contains(e.target)) {
                            return;
                        }
                    }
                }
                let slot = this.startFrameSlot;
                if (this.applyFrameFromTransfer(slot, e.clipboardData) > 0) {
                    e.preventDefault();
                }
            });
        }
        return wrap;
    }

    /** Renders one frame slot's filled/empty state from mState. Rebuilds its body's DOM only when the entry
     * actually changed (same signature-gate pattern as renderImageStrip/syncOptions), so an untouched slot
     * never re-decodes its thumbnail and shifts the panel under a finger on iOS. */
    renderFrameSlot(slot) {
        let entry = slot.getEntry();
        let signature = MCreate.mediaIdentity(entry);
        if (slot.signature == signature) {
            return false;
        }
        slot.signature = signature;
        slot.body.innerHTML = '';
        if (!entry) {
            let add = mUI.el('button', 'm-frame-add', '+');
            add.type = 'button';
            add.addEventListener('click', (e) => {
                // Long-press on the slot body sets this so we do not also open the picker.
                if (slot._suppressNextClick) {
                    slot._suppressNextClick = false;
                    e.preventDefault();
                    return;
                }
                this.openFramePicker(slot);
            });
            slot.body.appendChild(add);
        }
        else {
            let tile = mUI.el('div', 'm-frame-tile');
            let img = document.createElement('img');
            img.src = entry.kind == 'data' ? entry.value : `${getImageOutPrefix()}/${entry.value}`;
            tile.appendChild(img);
            let remove = mUI.el('span', 'm-frame-tile-remove', '\u00d7');
            remove.addEventListener('click', (e) => {
                e.stopPropagation();
                slot.setEntry(null);
                mState.changed();
            });
            tile.appendChild(remove);
            slot.body.appendChild(tile);
        }
        return !!entry;
    }

    /** Re-renders both start/end frame slots, and opens the section the first time either slot becomes
     * filled - mirroring the negative-prompt auto-open rule exactly (see render()). Also syncs the
     * Same-as-start toggle visibility/state for FL2VA same-frame presets (m_frame_prep.js). */
    renderFrames() {
        let sameFrame = typeof mFramePrep != 'undefined' && mFramePrep.isSameFramePreset();
        if (this.sameAsStartRow) {
            this.sameAsStartRow.style.display = sameFrame ? '' : 'none';
        }
        if (sameFrame && this.sameAsStartInput && document.activeElement != this.sameAsStartInput) {
            this.sameAsStartInput.checked = mFramePrep.sameAsStartEnabled();
        }
        // Keep End mirrored while Same-as-start is on (covers preset switch + Start restore from localStorage).
        if (sameFrame && typeof mFramePrep != 'undefined' && mFramePrep.sameAsStartEnabled()) {
            if (mFramePrep.mirrorStartToEnd()) {
                // Persist the mirrored End without a full changed() re-render (would re-enter renderFrames).
                mState.save();
            }
        }
        this.renderFrameSlot(this.startFrameSlot);
        this.renderFrameSlot(this.endFrameSlot);
        let hasFrame = !!mState.initImage || !!mState.videoEndImage;
        if (hasFrame && !this.framesWereFilled) {
            this.framesWrap.open = true;
        }
        this.framesWereFilled = hasFrame;
    }

    /** Prompt-image strip: thumbs, remove, and long-press drag reorder (DOM order == request order). */
    renderImageStrip() {
        this.promptImageClear.disabled = mState.promptImages.length == 0;
        // Start and preset changes affect the ratio actions even when the prompt thumbnails are unchanged.
        let frameAspect = typeof MFramePrep != 'undefined' && MFramePrep.isLowResAspectContext() && mState.initImage;
        this.ratioRow.style.display = (mState.promptImages.length > 0 || frameAspect) ? '' : 'none';
        // Same reason as syncOptions: rebuilding unconditionally re-creates every <img> on every state
        // change, which re-decodes the thumbnails and, on a browser with no scroll anchoring, shifts the
        // panel under the finger.
        let signature = MCreate.mediaListIdentity(mState.promptImages);
        if (this.imageStripSignature == signature) {
            return;
        }
        this.imageStripSignature = signature;
        this.imageStrip.innerHTML = '';
        for (let i = 0; i < mState.promptImages.length; i++) {
            let entry = mState.promptImages[i];
            let tile = mUI.el('div', 'm-image-tile');
            tile.dataset.index = `${i}`;
            let img = document.createElement('img');
            img.src = entry.kind == 'data' ? entry.value : `${getImageOutPrefix()}/${entry.value}`;
            tile.appendChild(img);
            // A tap was a no-op here before this existed, so opening the editor doesn't compete with
            // anything - long-press+drag (wireReorder, below) is unaffected, and a real drag never lets a
            // synthetic click fire afterward, so this never fires mid-reorder either.
            tile.addEventListener('click', () => mImageEdit.open(i));
            let remove = mUI.el('span', 'm-image-tile-remove', '\u00d7');
            remove.addEventListener('click', (e) => {
                // Without this the click also bubbles to the tile's own listener above and opens the editor
                // on top of the tile that was just removed from under it.
                e.stopPropagation();
                mState.promptImages.splice(i, 1);
                mState.changed();
            });
            tile.appendChild(remove);
            this.wireReorder(tile);
            this.imageStrip.appendChild(tile);
        }
        this.imageStrip.style.display = mState.promptImages.length > 0 ? '' : 'none';
    }

    /** Locator for one attached image. A path is itself. A data URI contributes its length, not its bytes. */
    static mediaIdentity(entry) {
        if (!entry) {
            return '';
        }
        let kind = `${entry.kind || ''}`;
        let value = entry.value == null ? '' : `${entry.value}`;
        if (kind == 'data' || value.startsWith('data:')) {
            return `data:${value.length}`;
        }
        return `${kind}:${value}`;
    }

    /** Locator for the prompt-image list, in order. */
    static mediaListIdentity(entries) {
        let parts = [];
        for (let i = 0; i < (entries || []).length; i++) {
            parts.push(MCreate.mediaIdentity(entries[i]));
        }
        return parts.join('\n');
    }

    /** Prompt image when one is attached; otherwise the FL2VA start frame, but only for MiniMax
     * hybrid / FL2VA where closest-aspect has to be usable without a prompt image. */
    aspectSourceEntry() {
        if (mState.promptImages.length > 0) {
            return mState.promptImages[0];
        }
        if (typeof MFramePrep != 'undefined' && MFramePrep.isLowResAspectContext() && mState.initImage) {
            return mState.initImage;
        }
        return null;
    }

    /** Natural size of an image entry, or null. Prepared frames already carry width/height. */
    measureEntry(entry, callback) {
        if (!entry) {
            callback(null);
            return;
        }
        let done = (w, h) => callback(w > 0 && h > 0 ? { 'w': w, 'h': h, 'ratio': w / h } : null);
        if (entry.width && entry.height) {
            done(entry.width, entry.height);
            return;
        }
        let img = new Image();
        img.onload = () => done(img.naturalWidth, img.naturalHeight);
        img.onerror = () => callback(null);
        img.src = entry.kind == 'data' ? entry.value : `${getImageOutPrefix()}/${entry.value}`;
    }

    /** Writes a measured box the same way "Use closest ratio" does: snap to the picker ladder,
     * and for MiniMax hybrid / FL2VA outside 360_Orbit set the side length from the image (at least 768, x32).
     * Pins so the pick beats a preset 1:1 or a leftover stepper ratio. */
    applyClosestBox(box) {
        if (!box) {
            return;
        }
        let aspect = MState.closestAspect(box.ratio);
        mState.setParam('aspectratio', aspect);
        mState.customRatio = 0;
        if (typeof MFramePrep != 'undefined' && MFramePrep.isLowResAspectContext() && !MFramePrep.is360OrbitPreset()) {
            let side = MFramePrep.sideLengthForClosest(aspect, box.w, box.h, MState.AspectReferences, MState.ExtraAspects);
            mState.setParam('sidelength', `${side}`);
        }
        mState.aspectPinned = true;
        mState.changed();
    }

    /** Closest aspect of a start frame, for MiniMax hybrid / FL2VA / Eros only. seq/aspectGen were
     * captured when the frame was set: a newer frame, a cleared frame, or a stepper/ratio-button tap
     * during the load aborts this so the later choice wins. End frames must not call this. */
    applyStartFrameAspect(entry, seq, aspectGen) {
        if (!entry || typeof MFramePrep == 'undefined' || !MFramePrep.isLowResAspectContext()) {
            return;
        }
        this.measureEntry(entry, box => {
            if (!box || seq != this.startFrameSeq || mState.initImage != entry) {
                return;
            }
            if ((this.startAspectGen || 0) != (aspectGen || 0)) {
                return;
            }
            this.applyClosestBox(box);
        });
    }

    /** A preset selection, manual aspect or size step, or ratio button cancels an in-flight start-frame aspect apply. */
    noteAspectOverride() {
        this.startAspectGen = (this.startAspectGen || 0) + 1;
    }

    /** Sets the aspect ratio from the primary prompt image, or the start frame for MiniMax hybrid / FL2VA.
     * Exact keeps the image's real ratio (sent as Custom with computed pixels, and still scaled by whatever
     * the Size setting says). Closest snaps to the nearest ratio in the picker. For MiniMax hybrid / FL2VA
     * outside 360_Orbit, that snap also sets the side length from the image, floored at 768 (x32).
     * Setting a start frame calls applyClosestBox on its own, so this button stays an override. */
    applyImageRatio(exact) {
        this.noteAspectOverride();
        let gen = this.startAspectGen;
        this.measureEntry(this.aspectSourceEntry(), box => {
            if ((this.startAspectGen || 0) != gen) {
                return;
            }
            if (!box) {
                mUI.warn('Could not read that image\'s size.');
                return;
            }
            if (exact) {
                mState.setParam('aspectratio', 'Custom');
                mState.customRatio = box.ratio;
                mState.aspectPinned = true;
                mState.changed();
            }
            else {
                this.applyClosestBox(box);
            }
        });
    }

    /** Long-press (150ms) arms a horizontal drag that live-reorders the tile among its siblings; on release
     * the promptImages array is rebuilt from DOM order. We own this DOM, so order is authoritative here. */
    wireReorder(tile) {
        let armTimer = null;
        let dragging = false;
        let startX = 0;
        let startY = 0;
        tile.addEventListener('touchstart', (e) => {
            let touch = e.touches.item(0);
            startX = touch ? touch.clientX : 0;
            startY = touch ? touch.clientY : 0;
            armTimer = setTimeout(() => {
                dragging = true;
                tile.classList.add('m-dragging');
            }, 150);
        }, { passive: true });
        tile.addEventListener('touchmove', (e) => {
            let touch = e.touches.item(0);
            if (!touch) {
                return;
            }
            if (!dragging) {
                if (armTimer) {
                    clearTimeout(armTimer);
                    armTimer = null;
                }
                return;
            }
            // Axis lock. The 150ms arm alone is not intent: a deliberate vertical scroll routinely rests on a
            // tile longer than that before the finger starts moving, and this handler is the ONLY thing that can
            // release it - the branch below preventDefaults every move, and the reorder reads clientX only, so a
            // vertical drag was previously swallowed while doing nothing at all. Scrolling the Create panel from
            // a prompt-image tile was therefore dead. Same TapSlopPx the Generate long-press uses: once the
            // gesture is decisively more vertical than horizontal, disarm and hand the touch back to the scroller.
            let dx = Math.abs(touch.clientX - startX);
            let dy = Math.abs(touch.clientY - startY);
            if (dy > MCreate.TapSlopPx && dy > dx) {
                dragging = false;
                tile.classList.remove('m-dragging');
                this.renderImageStrip();
                return;
            }
            e.preventDefault();
            let x = touch.clientX;
            for (let sibling of this.imageStrip.querySelectorAll('.m-image-tile:not(.m-image-add)')) {
                if (sibling == tile) {
                    continue;
                }
                let rect = sibling.getBoundingClientRect();
                let mid = rect.left + rect.width / 2;
                if (x < mid && tile.compareDocumentPosition(sibling) & Node.DOCUMENT_POSITION_PRECEDING) {
                    this.imageStrip.insertBefore(tile, sibling);
                    break;
                }
                if (x > mid && tile.compareDocumentPosition(sibling) & Node.DOCUMENT_POSITION_FOLLOWING) {
                    this.imageStrip.insertBefore(tile, sibling.nextSibling);
                    break;
                }
            }
        }, { passive: false });
        tile.addEventListener('touchend', () => {
            if (armTimer) {
                clearTimeout(armTimer);
                armTimer = null;
            }
            if (dragging) {
                dragging = false;
                tile.classList.remove('m-dragging');
                let order = [];
                for (let t of this.imageStrip.querySelectorAll('.m-image-tile:not(.m-image-add)')) {
                    order.push(mState.promptImages[parseInt(t.dataset.index)]);
                }
                mState.promptImages = order;
                mState.changed();
            }
        });
        // A touch the system takes away mid-drag (incoming call, notification, gesture escalation) never
        // fires touchend, so without this the tile keeps 'dragging' and its half-transparent styling for the
        // rest of the session. The half-finished DOM order is discarded rather than committed - a cancelled
        // drag should leave the order it started with, and rendering from state is what restores it.
        tile.addEventListener('touchcancel', () => {
            if (armTimer) {
                clearTimeout(armTimer);
                armTimer = null;
            }
            if (dragging) {
                dragging = false;
                tile.classList.remove('m-dragging');
                this.renderImageStrip();
            }
        });
    }

    /** Clipboard paste on the prompt box: image items become prompt images (the user's screenshot-paste
     * flow). Text is deliberately left alone here - this box is where prompts are typed, so a pasted path
     * belongs in the text, not attached as an image. The attachment + button opens the photo library. */
    onPaste(e) {
        // Frame slots handle their own paste (and mirror Same-as-start). Do not also attach as prompt images.
        if (e.target && e.target.closest && e.target.closest('.m-frame-slot')) {
            return;
        }
        if (this.attachFromTransfer(e.clipboardData) > 0) {
            e.preventDefault();
        }
    }

    /** Attaches every image a paste event's DataTransfer carries. Returns how many prompt images it added.
     * This is the clipboard path that always works: a paste event hands the page its own data with no
     * permission prompt and no secure-context rule involved, unlike navigator.clipboard.read. */
    attachFromTransfer(data) {
        if (!data) {
            return 0;
        }
        let count = 0;
        let items = data.items || [];
        for (let i = 0; i < items.length; i++) {
            let item = items[i];
            if (item.kind == 'file' && item.type && item.type.startsWith('image/')) {
                let file = item.getAsFile();
                if (file) {
                    this.addImageFile(file);
                    count++;
                }
            }
        }
        // .files rather than .items is what some browsers populate for a dropped or pasted file, so it is a
        // fallback and not a second pass - counting both would attach the same screenshot twice.
        if (count == 0 && data.files) {
            for (let i = 0; i < data.files.length; i++) {
                let file = data.files[i];
                if (file.type && file.type.startsWith('image/')) {
                    this.addImageFile(file);
                    count++;
                }
            }
        }
        return count;
    }

    /** Reads a File to a data URI and appends it to the prompt images. */
    addImageFile(file) {
        if (!file) {
            return;
        }
        let reader = new FileReader();
        reader.onload = () => {
            mState.promptImages.push({ 'kind': 'data', 'value': reader.result });
            mState.changed();
        };
        reader.readAsDataURL(file);
    }

    /** Quick params row: seed mode, filename prefix, tuning controls, and aspect/size steppers. */
    buildQuickParams() {
        let wrap = mUI.el('div', 'm-quick-wrap');
        let row = mUI.el('div', 'm-quick-row m-seed-prefix-row');
        let seedWrap = mUI.el('div', 'm-quick-item m-seed-control');
        this.seedRandom = mUI.el('button', 'm-seed-random', 'Random');
        this.seedRandom.addEventListener('click', () => {
            mState.seedLocked = true;
            if (!mState.params['seed'] || `${mState.params['seed']}` == '-1') {
                mState.setParam('seed', `${Math.floor(Math.random() * 2147483647)}`);
            }
            else {
                mState.touchParam('seed');
            }
            mState.changed();
            requestAnimationFrame(() => {
                this.seedInput.focus();
                this.seedInput.select();
            });
        });
        seedWrap.appendChild(this.seedRandom);
        this.seedInput = document.createElement('input');
        this.seedInput.type = 'text';
        MCreate.disableBrowserTextSuggestions(this.seedInput);
        this.seedInput.inputMode = 'numeric';
        this.seedInput.className = 'm-seed-input';
        this.seedInput.setAttribute('aria-label', 'Seed');
        this.seedInput.addEventListener('input', () => {
            mState.setParam('seed', this.seedInput.value);
            mState.save();
        });
        seedWrap.appendChild(this.seedInput);
        this.seedClear = mUI.el('button', 'm-seed-clear', '\u00d7');
        this.seedClear.setAttribute('aria-label', 'Use random seed');
        this.seedClear.addEventListener('click', () => {
            mState.seedLocked = false;
            mState.setParam('seed', '-1');
            mState.changed();
        });
        seedWrap.appendChild(this.seedClear);
        row.appendChild(seedWrap);
        this.prefixInput = document.createElement('input');
        this.prefixInput.type = 'text';
        this.prefixInput.id = 'm-generation-file-stem';
        this.prefixInput.name = 'm-generation-file-stem';
        this.prefixInput.className = 'm-file-stem-input';
        this.prefixInput.placeholder = 'File stem';
        this.prefixInput.inputMode = 'text';
        this.prefixInput.setAttribute('aria-label', 'File stem');
        MCreate.disableBrowserTextSuggestions(this.prefixInput);
        this.prefixInput.addEventListener('input', () => {
            let input = this.prefixInput;
            let original = input.value;
            let val = original.replace(/\\/g, '/').replace(/\s/g, '-').toLowerCase();
            if (val != original) {
                let start = original.slice(0, input.selectionStart).toLowerCase().length;
                let end = original.slice(0, input.selectionEnd).toLowerCase().length;
                let direction = input.selectionDirection;
                input.value = val;
                input.setSelectionRange(start, end, direction);
            }
            // Deleting rather than storing '' keeps m_client_state clean and avoids sending a no-op key.
            if (val == '') {
                mState.unsetParam('filenameprefix');
            }
            else {
                mState.setParam('filenameprefix', val);
            }
            // save(), not changed(): a full re-render per keystroke would fight the user's typing.
            mState.save();
        });
        row.appendChild(this.prefixInput);
        wrap.appendChild(row);
        let tuneRow = mUI.el('div', 'm-quick-row m-tune-row');
        tuneRow.appendChild(this.buildNumberStepper('steps', 'Steps', { 'default': 20, 'min': 0, 'max': 500, 'step': 1 }));
        tuneRow.appendChild(this.buildNumberStepper('cfgscale', 'CFG', { 'default': 7, 'min': 0, 'max': 100, 'step': 0.5 }));
        wrap.appendChild(tuneRow);
        // Sampler and scheduler sit under Steps/CFG: they are the other half of the same tuning decision, and
        // without a control here the only way to change them from /simple was a preset. Unset means the
        // server default, shown as the first option, so a session that never touches them sends nothing.
        this.samplerRow = mUI.el('div', 'm-quick-row m-sampler-row');
        this.samplerRow.appendChild(this.buildChoiceSelect('sampler', 'Sampler'));
        this.samplerRow.appendChild(this.buildChoiceSelect('scheduler', 'Scheduler'));
        wrap.appendChild(this.samplerRow);
        // Refiner upscale is a number on the server, but day-to-day use is a few fixed scales - a picklist
        // beats a free-text Advanced chip. Method sits beside it when ComfyUI advertises the dropdown.
        this.upscaleRow = mUI.el('div', 'm-quick-row m-upscale-row');
        this.upscaleRow.hidden = true;
        this.upscaleRow.appendChild(this.buildUpscaleScaleSelect());
        this.upscaleRow.appendChild(this.buildChoiceSelect('refinerupscalemethod', 'Method'));
        wrap.appendChild(this.upscaleRow);
        // Keep framing and size independently adjustable with matching steppers.
        let resRow = mUI.el('div', 'm-quick-row m-res-row');
        resRow.appendChild(this.buildAspectStepper());
        resRow.appendChild(this.buildSideLengthStepper());
        wrap.appendChild(resRow);
        return wrap;
    }

    /** Steps through model-friendly side lengths. Final pixel dimensions remain in the tooltip and accessible description. */
    buildSideLengthStepper() {
        let wrap = mUI.el('div', 'm-number-stepper m-size-stepper');
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', 'Side Length');
        this.sizeStepper = wrap;
        let minus = mUI.el('button', 'm-stepper-button', '\u2212');
        minus.setAttribute('aria-label', 'Decrease size');
        minus.addEventListener('click', () => this.adjustSideLength(-1));
        wrap.appendChild(minus);
        this.sizeValue = mUI.el('span', 'm-stepper-value');
        wrap.appendChild(this.sizeValue);
        let plus = mUI.el('button', 'm-stepper-button', '+');
        plus.setAttribute('aria-label', 'Increase size');
        plus.addEventListener('click', () => this.adjustSideLength(1));
        wrap.appendChild(plus);
        return wrap;
    }

    /** Builds the aspect-ratio stepper. Its choices remain derived from server metadata, with fork extras and
     * a stored unknown value retained so restored sessions never lose their generation dimensions. */
    buildAspectStepper() {
        let wrap = mUI.el('div', 'm-number-stepper m-aspect-stepper');
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', 'Aspect Ratio');
        this.aspectStepper = wrap;
        let minus = mUI.el('button', 'm-stepper-button', '\u2212');
        minus.setAttribute('aria-label', 'Decrease aspect ratio');
        minus.addEventListener('click', () => this.adjustAspect(-1));
        wrap.appendChild(minus);
        this.aspectValue = mUI.el('span', 'm-stepper-value');
        wrap.appendChild(this.aspectValue);
        let plus = mUI.el('button', 'm-stepper-button', '+');
        plus.setAttribute('aria-label', 'Increase aspect ratio');
        plus.addEventListener('click', () => this.adjustAspect(1));
        wrap.appendChild(plus);
        return wrap;
    }

    /** Returns the server's aspect list with fork additions and Custom, preserving a restored unknown value. */
    aspectLadder() {
        let meta = mState.paramMeta['aspectratio'];
        let serverValues = meta && meta.values ? meta.values : ['1:1', '4:3', '3:2', '16:9', '2:3', '9:16'];
        let aspects = serverValues.filter(v => v != 'Custom');
        for (let aspect of Object.keys(MState.ExtraAspects)) {
            if (!aspects.includes(aspect)) {
                aspects.push(aspect);
            }
        }
        let current = mState.params['aspectratio'];
        if (current && current != 'Custom' && !aspects.includes(current)) {
            aspects.push(current);
        }
        aspects.sort((a, b) => {
            let aParts = `${a}`.split(':');
            let bParts = `${b}`.split(':');
            let aRatio = parseFloat(aParts[0]) / parseFloat(aParts[1]);
            let bRatio = parseFloat(bParts[0]) / parseFloat(bParts[1]);
            return aRatio - bRatio;
        });
        aspects.push('Custom');
        return aspects;
    }

    /** Walks the aspect list without wrapping. A new aspect clears a prompt-image matched custom ratio. */
    adjustAspect(direction) {
        this.noteAspectOverride();
        let aspects = this.aspectLadder();
        let current = mState.params['aspectratio'] || aspects[0];
        let at = aspects.indexOf(current);
        let next = aspects[Math.min(aspects.length - 1, Math.max(0, at + direction))];
        if (next == current) {
            return;
        }
        mState.setParam('aspectratio', next);
        mState.customRatio = 0;
        mState.aspectPinned = true;
        mState.changed();
    }

    /** Size shown and stepped from, using the 360-orbit preset default until Size is edited. */
    currentSideLength() {
        if (typeof MFramePrep != 'undefined' && MFramePrep.is360OrbitPreset() && !mState.userTouched.has('sidelength')) {
            return mState.presetParam('sidelength') ?? mState.params['sidelength'];
        }
        return mState.params['sidelength'];
    }

    /** The rungs the size stepper walks, as stored-state strings. Whatever the current size holds and the
     * ladder does not - Auto (''), or a side length reused from an older image - is carried as an extra rung
     * in sorted position so reuse reproduces that image, and drops off once stepped away from. */
    sideLengthLadder() {
        let meta = mState.paramMeta['sidelength'];
        let min = meta && parseInt(meta.min) ? parseInt(meta.min) : 0;
        let max = meta && parseInt(meta.max) ? parseInt(meta.max) : 16384;
        // 1024 floor stays for Krea/Qwen/etc. MiniMax hybrid and FL2VA may step down to 768.
        let lengths = (typeof MFramePrep != 'undefined' && MFramePrep.isLowResAspectContext())
            ? MCreate.MiniMaxSideLengths : MCreate.SideLengths;
        let ladder = lengths.filter(v => v >= min && v <= max);
        if (ladder.length == 0) {
            ladder.push(Math.min(max, Math.max(min, lengths[0])));
        }
        let rungs = ladder.map(v => `${v}`);
        let current = this.currentSideLength();
        if (current != null && !rungs.includes(`${current}`)) {
            // '' parses to NaN -> 0, which lands Auto below every concrete rung. That is the right place for
            // it: stepping down from the smallest size hands back the model's own native resolution.
            let stored = parseInt(current) || 0;
            let at = rungs.findIndex(v => parseInt(v) > stored);
            rungs.splice(at < 0 ? rungs.length : at, 0, `${current}`);
        }
        return rungs;
    }

    /** Walks the size ladder one rung, clamped at both ends rather than wrapping - a '+' that jumps from the
     * largest size back to the smallest would silently undo a deliberate choice. */
    adjustSideLength(direction) {
        this.noteAspectOverride();
        let rungs = this.sideLengthLadder();
        let at = rungs.indexOf(`${this.currentSideLength() ?? ''}`);
        if (at < 0) {
            at = Math.max(0, rungs.indexOf('1024'));
        }
        mState.setParam('sidelength', rungs[Math.min(rungs.length - 1, Math.max(0, at + direction))]);
        mState.changed();
    }

    /** Builds one compact minus/value/plus control. Server metadata remains authoritative; fallback values only
     * cover the short interval before ListT2IParams lands. */
    buildNumberStepper(paramId, label, fallback) {
        let wrap = mUI.el('div', 'm-number-stepper');
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', label);
        wrap.title = label;
        let minus = mUI.el('button', 'm-stepper-button', '\u2212');
        minus.setAttribute('aria-label', `Decrease ${label}`);
        minus.addEventListener('click', () => this.adjustQuickNumber(paramId, -1));
        wrap.appendChild(minus);
        let value = mUI.el('span', 'm-stepper-value');
        wrap.appendChild(value);
        let plus = mUI.el('button', 'm-stepper-button', '+');
        plus.setAttribute('aria-label', `Increase ${label}`);
        plus.addEventListener('click', () => this.adjustQuickNumber(paramId, 1));
        wrap.appendChild(plus);
        this.numberSteppers[paramId] = { 'wrap': wrap, 'value': value, 'fallback': fallback };
        return wrap;
    }

    /** Numeric upscale params that get a fixed-scale picklist rather than a free-text field.
     * The Create row writes refinerupscale. seedvrupscale uses the same ladder in the preset editor
     * and the same preset-pin rules; nothing in this row writes it. */
    static UpscaleScaleParams = ['refinerupscale', 'seedvrupscale'];

    /** Preferred upscale scales. Always used (clipped to min/view_max), then unioned with Examples. */
    static UpscaleScalePrefs = ['1', '1.25', '1.5', '1.75', '2', '2.5', '3', '4'];

    /** Scale options for Refiner/SeedVR upscale: always the preferred ladder clipped to
     * min..view_max (falling back to max), unioned with any Examples and the current value
     * so a preset or typed value is never silently rewritten. Server Examples stay in the
     * list but no longer replace the fuller ladder. */
    static upscaleScaleOptions(meta, current) {
        let options = [];
        let min = Number.isFinite(parseFloat(meta && meta.min)) ? parseFloat(meta.min) : 0.25;
        let viewMax = Number.isFinite(parseFloat(meta && meta.view_max)) ? parseFloat(meta.view_max) : NaN;
        let max = Number.isFinite(viewMax) && viewMax > 0 ? viewMax
            : (Number.isFinite(parseFloat(meta && meta.max)) ? parseFloat(meta.max) : 4);
        for (let scale of MCreate.UpscaleScalePrefs) {
            let n = parseFloat(scale);
            if (n >= min && n <= max) {
                options.push(scale);
            }
        }
        if (meta && meta.examples && meta.examples.length > 0) {
            for (let v of meta.examples) {
                let s = `${v}`;
                if (!options.includes(s)) {
                    options.push(s);
                }
            }
        }
        let cur = current != null && `${current}` != '' ? `${current}` : '';
        if (cur && !options.includes(cur)) {
            options.push(cur);
        }
        options.sort((a, b) => parseFloat(a) - parseFloat(b));
        return options;
    }

    /** Compact scale picklist for refinerupscale. Selecting 1 clears the param (server IgnoreIf is "1"). */
    buildUpscaleScaleSelect() {
        let select = document.createElement('select');
        select.className = 'm-choice-select';
        select.setAttribute('aria-label', 'Upscale');
        select.addEventListener('change', () => {
            let val = select.value;
            // "1" is Off. Deleting the key matches the server IgnoreIf, so metadata does not record an upscale.
            // The pin is what makes that Off beat a preset that still has a scale.
            if (val == '' || val == '1') {
                mState.unsetParam('refinerupscale');
            }
            else {
                mState.setParam('refinerupscale', val);
            }
            mState.pinUpscale('refinerupscale');
            mState.changed();
        });
        this.upscaleScaleSelect = select;
        return select;
    }

    /** Syncs the refiner upscale scale picklist. Hidden when the session does not advertise the param. */
    renderUpscaleScaleSelect() {
        let select = this.upscaleScaleSelect;
        let meta = mState.paramMeta['refinerupscale'];
        if (!meta) {
            select.style.display = 'none';
            return false;
        }
        select.style.display = '';
        // Effective value, so an untouched preset scale is what the picklist shows and what gets sent.
        // A pinned Off has no key after the merge, which is the "Upscale: Off" option.
        let current = `${mState.buildGenInput()['refinerupscale'] ?? ''}`;
        if (current == '') {
            current = '1';
        }
        let scales = MCreate.upscaleScaleOptions(meta, current);
        let entries = scales.map(scale => [scale, scale == '1' ? 'Upscale: Off' : `Upscale: ${scale}x`]);
        MCreate.syncOptions(select, entries, current);
        this.markOverridden(select, 'refinerupscale', current);
        return true;
    }

    /** Builds one labelled picklist for a string param with server-supplied values. Options come from
     * paramMeta in renderQuickParams, so the control is a bare label until ListT2IParams lands. */
    buildChoiceSelect(paramId, label) {
        let select = document.createElement('select');
        select.className = 'm-choice-select';
        select.setAttribute('aria-label', label);
        select.addEventListener('change', () => {
            if (select.value == '') {
                mState.unsetParam(paramId);
            }
            else {
                mState.setParam(paramId, select.value);
            }
            // Upscale Off is a deleted key, so it still needs the pin set. Sampler and scheduler are
            // covered by userTouched from setParam/unsetParam above, including the blank default.
            mState.pinUpscale(paramId);
            mState.changed();
        });
        this.choiceSelects[paramId] = { 'select': select, 'label': label };
        return select;
    }

    /** Syncs one quick picklist from state: the server's value list plus a leading default option, and
     * whatever the state holds that the list does not (a preset's value on a backend that lacks it). */
    renderChoiceSelect(paramId) {
        let control = this.choiceSelects[paramId];
        let meta = mState.paramMeta[paramId];
        if (!meta || !meta.values || meta.values.length == 0) {
            control.select.style.display = 'none';
            return false;
        }
        control.select.style.display = '';
        // Effective rather than raw state, so a preset's sampler reads on the control the way its steps do.
        let current = `${mState.buildGenInput()[paramId] ?? ''}`;
        let names = meta.value_names && meta.value_names.length == meta.values.length ? meta.value_names : meta.values;
        let defaultName = MCreate.paramValueLabel(paramId, meta.default);
        let entries = [['', defaultName || 'default']];
        for (let i = 0; i < meta.values.length; i++) {
            entries.push([meta.values[i], names[i]]);
        }
        if (current != '' && !meta.values.includes(current)) {
            entries.push([current, current]);
        }
        MCreate.syncOptions(control.select, entries, current);
        this.markOverridden(control.select, paramId, current);
        return true;
    }

    /** Moves a quick numeric parameter by its declared increment and clamps it to the server range. */
    adjustQuickNumber(paramId, direction) {
        let control = this.numberSteppers[paramId];
        let meta = mState.paramMeta[paramId] || control.fallback;
        let step = parseFloat(meta.step);
        step = Number.isFinite(step) && step > 0 ? step : control.fallback.step;
        let current = parseFloat(mState.buildGenInput()[paramId]);
        if (!Number.isFinite(current)) {
            current = parseFloat(meta.default);
        }
        if (!Number.isFinite(current)) {
            current = control.fallback.default;
        }
        let min = Number.isFinite(parseFloat(meta.min)) ? parseFloat(meta.min) : control.fallback.min;
        let max = Number.isFinite(parseFloat(meta.max)) ? parseFloat(meta.max) : control.fallback.max;
        let next = Math.min(max, Math.max(min, current + step * direction));
        mState.setParam(paramId, `${parseFloat(next.toFixed(6))}`);
        mState.changed();
    }

    /** Syncs the quick-param controls from state. */
    renderQuickParams() {
        this.seedRandom.style.display = mState.seedLocked ? 'none' : '';
        this.seedInput.style.display = mState.seedLocked ? '' : 'none';
        this.seedClear.style.display = mState.seedLocked ? '' : 'none';
        if (document.activeElement != this.seedInput) {
            this.seedInput.value = `${mState.params['seed'] ?? ''}`;
        }
        // Visibility is recomputed every render rather than decided at build time: this panel can be built
        // before ListT2IParams lands, when paramMeta is still empty, and the row would stay hidden forever.
        // Absent from paramMeta means the session may not set the param (or the extension is disabled).
        this.prefixInput.style.display = mState.paramMeta['filenameprefix'] ? '' : 'none';
        if (document.activeElement != this.prefixInput) {
            this.prefixInput.value = `${mState.params['filenameprefix'] ?? ''}`;
        }
        let metadataReady = Object.keys(mState.paramMeta).length > 0;
        let effective = mState.buildGenInput();
        for (let paramId in this.numberSteppers) {
            let control = this.numberSteppers[paramId];
            let meta = mState.paramMeta[paramId];
            control.wrap.style.display = !metadataReady || meta ? '' : 'none';
            let shown = effective[paramId];
            if (shown == null || shown == '') {
                shown = meta && meta.default != null ? meta.default : control.fallback.default;
            }
            control.value.textContent = `${shown}`;
            this.markOverridden(control.value, paramId, shown);
        }
        let anySampler = false;
        for (let paramId of ['sampler', 'scheduler']) {
            if (this.choiceSelects[paramId]) {
                anySampler = this.renderChoiceSelect(paramId) || anySampler;
            }
        }
        // Hidden outright rather than left as an empty row when the backend offers neither (no ComfyUI).
        this.samplerRow.style.display = anySampler ? '' : 'none';
        let anyUpscale = this.renderUpscaleScaleSelect();
        if (this.choiceSelects['refinerupscalemethod']) {
            anyUpscale = this.renderChoiceSelect('refinerupscalemethod') || anyUpscale;
        }
        this.upscaleRow.style.display = anyUpscale ? '' : 'none';
        this.renderResolutionControls();
    }

    /** Aspect ratio and size, kept in step. The ratio list carries no pixel sizes and the stepper reads out
     * the final width x height, so moving either control shows the real output size without asking the user
     * to reconcile two dropdowns against a third readout. */
    renderResolutionControls() {
        let stateChanged = false;
        let aspectMeta = mState.paramMeta['aspectratio'];
        // Seed the state from the shown default rather than leaving it unset: an absent aspectratio is not
        // the same as the displayed one, and the server would otherwise fall through to raw dimensions.
        if (!mState.params['aspectratio']) {
            mState.params['aspectratio'] = aspectMeta && aspectMeta.default ? aspectMeta.default : '1:1';
            stateChanged = true;
        }
        // Seeded rather than left blank so the default is a concrete, visible 1024 instead of an Auto value
        // that resolves differently per checkpoint.
        let rungs = this.sideLengthLadder();
        if (!mState.params['sidelength'] && mState.params['sidelength'] !== '') {
            mState.params['sidelength'] = rungs.includes('1024') ? '1024' : rungs[0];
            stateChanged = true;
        }
        // Custom is two different things depending on whether a prompt image supplied a ratio, and the label
        // has to say which - one sends matched pixels, the other defers to the full UI.
        this.aspectValue.textContent = mState.params['aspectratio'] != 'Custom' ? mState.params['aspectratio']
            : (mState.customRatio ? 'Matched' : 'Custom');
        this.markOverridden(this.aspectValue, 'aspectratio', mState.params['aspectratio']);
        let side = `${this.currentSideLength() ?? ''}`;
        this.sizeValue.textContent = side == '' ? 'Auto' : side;
        this.markOverridden(this.sizeValue, 'sidelength', side);
        // Read from previewResolution, not from a local recomputation: it derives from a real buildGenInput,
        // so the pixels on screen cannot drift from the ones that get sent.
        let dims = mState.previewResolution();
        let dimensionText = dims ? `${dims[0]} \u00d7 ${dims[1]} pixels` : 'Full UI dimensions';
        this.aspectValue.title = dimensionText;
        this.aspectValue.setAttribute('aria-label', `Aspect Ratio ${this.aspectValue.textContent}. ${dimensionText}`);
        this.sizeValue.title = dimensionText;
        this.sizeValue.setAttribute('aria-label', `Side Length ${this.sizeValue.textContent}. ${dimensionText}`);
        this.aspectStepper.setAttribute('aria-description', dimensionText);
        this.sizeStepper.setAttribute('aria-description', dimensionText);
        if (stateChanged) {
            mState.save();
        }
    }

    /** Advanced chips: every param set by preset/reuse without a dedicated control, X-clearable. */
    renderAdvChips() {
        let keys = Object.keys(mState.params).filter(k => !this.coveredParams.includes(k)
            && !(typeof mControlNet != 'undefined' && mControlNet.isAnima(mState.mergedParams()) && k.startsWith('controlnet')));
        let labels = keys.map(key => {
            let text = `${MCreate.paramLabel(key)}: ${MCreate.paramValueLabel(key, mState.params[key])}`;
            return text.length > 40 ? `${text.substring(0, 38)}\u2026` : text;
        });
        // Rebuilt only when the chips actually differ - see syncOptions for why churn here moves the panel.
        let signature = JSON.stringify([keys, labels]);
        if (this.advChipsSignature == signature) {
            return;
        }
        this.advChipsSignature = signature;
        this.advChips.innerHTML = '';
        for (let i = 0; i < keys.length; i++) {
            let key = keys[i];
            let chip = mUI.el('span', 'm-adv-chip', labels[i]);
            let x = mUI.el('span', 'm-adv-chip-x', '\u00d7');
            x.addEventListener('click', () => {
                mState.unsetParam(key);
                mState.changed();
            });
            chip.appendChild(x);
            this.advChips.appendChild(chip);
        }
        // No "Open full UI" link here - the header and the More tab both already carry one, and on a short
        // Create page it was spending a whole row on a third copy.
    }

    /** A parameter's human name, falling back to its raw id when the server did not report it. */
    static paramLabel(key) {
        let meta = mState.paramMeta[key];
        return meta && meta.name ? meta.name : key;
    }

    /** A parameter value as the server would label it. ListT2IParams splits `id///Display Name` into parallel
     * `values` and `value_names` arrays, so a chip reading 'exactbackendid: 2' can read 'Exact Backend ID:
     * 2: ComfyUI Self-Starting' instead. Falls through to the raw value for params with no name table. */
    static paramValueLabel(key, val) {
        let shown = Array.isArray(val) ? val.join(',') : `${val}`;
        let meta = mState.paramMeta[key];
        if (meta && meta.values && meta.value_names) {
            let index = meta.values.indexOf(shown);
            if (index >= 0 && meta.value_names[index]) {
                return meta.value_names[index];
            }
        }
        return shown;
    }

    /** Backward-compatible alias. The More menu used to own a separate backend picker that wrote
     * `exactbackendid` into params directly; that param is now derived from mState.genTarget on every send,
     * so a second writer would be silently overwritten. Both entry points open the one picker. */
    openBackendSheet() {
        this.openGenTargetSheet();
    }

    /** Inserts text into the prompt at the remembered caret (end of prompt if there isn't one), spacing it
     * off from its neighbours without inventing punctuation. Works on mState rather than the textarea
     * because render() rewrites the box from state whenever it isn't focused - which it never is here, the
     * caller is a chip inside a bottom sheet. */
    insertIntoPrompt(text) {
        let current = `${mState.params['prompt'] || ''}`;
        let caret = this.promptCaret == null ? current.length : Math.min(this.promptCaret, current.length);
        let before = current.substring(0, caret);
        let after = current.substring(caret);
        let insert = text;
        if (before.length > 0 && !/\s$/.test(before)) {
            insert = ` ${insert}`;
        }
        if (after.length > 0 && !/^\s/.test(after)) {
            insert = `${insert} `;
        }
        mState.setParam('prompt', before + insert + after);
        this.promptCaret = (before + insert).length;
        mState.changed();
    }

    /** Inserts the selected card's full trigger phrase at the remembered prompt caret. */
    insertTriggerPhrase(trigger) {
        let phrase = `${trigger || ''}`.trim();
        if (!phrase) {
            return;
        }
        this.insertIntoPrompt(phrase);
        mUI.note('Added trigger words to the prompt.');
    }

    /** Builds the LoRA picker's corpus, indexed by both the full name and the extension-stripped form.
     * Presets and starred_models store `ill/foo`; ListModels reports `ill/foo.safetensors`, and looking up
     * only the full name left every active row as a bare stem with no title or thumbnail.
     *
     * The corpus is the name list from ListT2IParams, not a full ListModels dump. Titles and previews are a
     * metadata overlay: the first LoraCacheLimit rows, plus whatever a search, a folder page, or a visible
     * row (`ensureLoraMetadata`) has fetched. A row with no overlay yet still renders from its name.
     * Compact ListT2IParams ships every LoRA name, class id, and sort timestamp at boot.
     * Re-indexing drops attempted-fetch flags, because the stubs are new and a miss has to be allowed again. */
    indexLoras(list) {
        let models = new Map();
        for (let [name, , created, modified] of (mState.models['LoRA'] || [])) {
            models.set(name, { 'name': name, 'time_created': created, 'time_modified': modified });
        }
        // Keep rich rows, including any that the boot list did not report.
        for (let model of (list || [])) {
            models.set(model.name, model);
        }
        this.loraMetaAttempted = new Set();
        this.loraList = [...models.keys()].sort().map(name => {
            let model = models.get(name);
            if (model._mListed || 'title' in model || 'preview_image' in model || 'trigger_phrase' in model || 'local' in model) {
                model._mListed = true;
                if (!model._mMetaRev) {
                    model._mMetaRev = 1;
                }
            }
            return model;
        });
        this.loraMap = new Map();
        for (let model of this.loraList) {
            this.loraMap.set(model.name, model);
            this.loraMap.set(MState.stripModelExt(model.name), model);
        }
        this.loraSortVersion = (this.loraSortVersion || 0) + 1;
    }

    /** Overlays ListModels metadata (title, preview, trigger) onto the uncapped corpus stubs. */
    mergeLoraMetadata(files) {
        if (!this.loraList || !this.loraMap) {
            this.indexLoras(files);
            return;
        }
        let added = false;
        let touched = false;
        for (let model of (files || [])) {
            let existing = this.loraMap.get(model.name) || this.loraMap.get(MState.stripModelExt(model.name));
            if (existing) {
                for (let prop in model) {
                    existing[prop] = model[prop];
                }
                // Cached search text is the file stem plus the title. A merge can change the title.
                existing._mSearchText = null;
                existing._mListed = true;
                existing._mMetaRev = (existing._mMetaRev || 0) + 1;
                touched = true;
            }
            else {
                model._mListed = true;
                model._mMetaRev = (model._mMetaRev || 0) + 1;
                this.loraList.push(model);
                this.loraMap.set(model.name, model);
                this.loraMap.set(MState.stripModelExt(model.name), model);
                added = true;
                touched = true;
            }
        }
        if (added) {
            this.loraList.sort((a, b) => `${a.name}`.localeCompare(`${b.name}`));
        }
        if (touched) {
            this.loraSortVersion = (this.loraSortVersion || 0) + 1;
        }
    }

    /** Name/title/date order of a LoRA array, cached until the list, sort setting, or metadata version changes.
     * The comparator looks only at the pair, so filtering this copy matches sorting the filtered copy. */
    sortedLoraList(list) {
        let setting = MCreate.loraSortSetting();
        let version = this.loraSortVersion || 0;
        let cache = this.loraSortCache;
        if (cache && cache.list == list && cache.length == list.length && cache.version == version
            && cache.mode == setting.mode && cache.reverse == setting.reverse) {
            return cache.sorted;
        }
        let sorted = MCreate.sortLoras(list);
        this.loraSortCache = {
            'list': list,
            'length': list.length,
            'version': version,
            'mode': setting.mode,
            'reverse': setting.reverse,
            'sorted': sorted
        };
        return sorted;
    }

    /** Folder that contains a LoRA file. `pack/sub/file.safetensors` is `pack/sub`. A root file is `''`. */
    static loraParentFolder(name) {
        let clean = `${name || ''}`.replaceAll('\\', '/');
        let slash = clean.lastIndexOf('/');
        return slash >= 0 ? clean.substring(0, slash) : '';
    }

    /** File stem used as the ListModels search for one row. The extension is stripped. The folder is not. */
    static loraFileStem(name) {
        let clean = `${name || ''}`.replaceAll('\\', '/');
        let slash = clean.lastIndexOf('/');
        let base = slash >= 0 ? clean.substring(slash + 1) : clean;
        return MState.stripModelExt(base);
    }

    /** True when this object already carries ListModels metadata, or a fetch for it already finished.
     * A name-only stub is false. A LoRA that came back with no preview stays true so it is not fetched again. */
    loraMetadataKnown(model) {
        if (!model || !model.name) {
            return true;
        }
        if (model._mListed || 'title' in model || 'preview_image' in model || 'trigger_phrase' in model || 'local' in model) {
            return true;
        }
        if (!this.loraMetaAttempted) {
            return false;
        }
        return this.loraMetaAttempted.has(model.name) || this.loraMetaAttempted.has(MState.stripModelExt(model.name));
    }

    /** True when a queued visible-row fetch belongs to a list the user has already left. */
    loraMetaJobStale(job) {
        if (!job || job.generation == null) {
            return false;
        }
        let current = this.loraMetaScopes ? this.loraMetaScopes[job.scope] : null;
        return current != job.generation;
    }

    /** Drops the in-queue name so a later page can ask for that LoRA. */
    releaseLoraMetaWanted(job) {
        if (job && job.wanted && this.loraMetaQueued) {
            this.loraMetaQueued.delete(job.wanted);
        }
    }

    /** Removes not-yet-started visible-row fetches for one scope. In-flight requests are left to finish. */
    dropStaleLoraMetaJobs(scope) {
        if (!this.loraFetchQueue || this.loraFetchQueue.length == 0) {
            return;
        }
        let kept = [];
        for (let i = 0; i < this.loraFetchQueue.length; i++) {
            let item = this.loraFetchQueue[i];
            if (item.job && item.job.scope == scope && this.loraMetaJobStale(item.job)) {
                this.releaseLoraMetaWanted(item.job);
                continue;
            }
            kept.push(item);
        }
        this.loraFetchQueue = kept;
    }

    /** Bumps one list's generation so its queued row fetches are dropped and its paint is ignored. */
    cancelLoraMetaScope(scope) {
        if (!this.loraMetaScopes) {
            this.loraMetaScopes = {};
        }
        this.loraMetaScopes[scope] = (this.loraMetaScopes[scope] || 0) + 1;
        if (this.loraMetaPaintTarget) {
            delete this.loraMetaPaintTarget[scope];
        }
        this.dropStaleLoraMetaJobs(scope);
    }

    /** Fetches metadata for the LoRA rows actually on screen. At most one page is requested.
     * `scope` is the list (sheet results, active rows, Models page). A later call for that same scope
     * drops queued fetches from the previous page, sort, or search. `onUpdate` runs debounced, and only
     * while that call is still the latest one. It does not run for a closed sheet or a page that moved on. */
    ensureLoraMetadata(models, onUpdate, scope) {
        let scopeName = scope || 'lora';
        if (!this.loraMetaScopes) {
            this.loraMetaScopes = {};
        }
        if (!this.loraMetaAttempted) {
            this.loraMetaAttempted = new Set();
        }
        if (!this.loraMetaQueued) {
            this.loraMetaQueued = new Set();
        }
        let serial = (this.loraMetaScopes[scopeName] || 0) + 1;
        this.loraMetaScopes[scopeName] = serial;
        if (!this.loraMetaPaintTarget) {
            this.loraMetaPaintTarget = {};
        }
        this.loraMetaPaintTarget[scopeName] = { 'serial': serial, 'onUpdate': onUpdate };
        this.dropStaleLoraMetaJobs(scopeName);
        let list = models || [];
        let cap = MCreate.PickerPageSize;
        let queued = 0;
        for (let i = 0; i < list.length && queued < cap; i++) {
            let model = list[i];
            if (!model || !model.name || this.loraMetadataKnown(model)) {
                continue;
            }
            let wanted = `${model.name}`;
            if (this.loraMetaQueued.has(wanted)) {
                continue;
            }
            this.loraMetaQueued.add(wanted);
            queued++;
            this.enqueueLoraFetch({
                'path': MCreate.loraParentFolder(wanted),
                'depth': 1,
                'search': MCreate.loraFileStem(wanted),
                'offset': 0,
                'limit': MCreate.LoraRowFetchLimit,
                'sort': { 'mode': 'Name', 'reverse': false },
                'scope': scopeName,
                'generation': serial,
                'wanted': wanted
            }, (failed, error, data) => {
                this.releaseLoraMetaWanted({ 'wanted': wanted });
                if (!failed) {
                    let files = (data && data.files) || [];
                    let exact = null;
                    for (let f = 0; f < files.length; f++) {
                        if (files[f] && files[f].name == wanted) {
                            exact = files[f];
                            break;
                        }
                    }
                    if (!exact) {
                        for (let f = 0; f < files.length; f++) {
                            if (files[f] && MState.sameModel(files[f].name, wanted)) {
                                exact = files[f];
                                break;
                            }
                        }
                    }
                    if (exact) {
                        this.mergeLoraMetadata([exact]);
                    }
                    this.loraMetaAttempted.add(wanted);
                    this.loraMetaAttempted.add(MState.stripModelExt(wanted));
                }
                let target = this.loraMetaPaintTarget ? this.loraMetaPaintTarget[scopeName] : null;
                if (!target || !this.loraMetaScopes || this.loraMetaScopes[scopeName] != target.serial || !target.onUpdate) {
                    return;
                }
                this.scheduleLoraMetaPaint(scopeName, target.serial, target.onUpdate);
            });
        }
    }

    /** Coalesces visible-row paints. The first response in a burst arms one timer; later responses share it. */
    scheduleLoraMetaPaint(scope, serial, onUpdate) {
        if (!this.loraMetaPaint) {
            this.loraMetaPaint = {};
        }
        this.loraMetaPaint[scope] = { 'serial': serial, 'onUpdate': onUpdate };
        if (this.loraMetaPaintTimer != null) {
            return;
        }
        this.loraMetaPaintTimer = setTimeout(() => {
            this.loraMetaPaintTimer = null;
            let batch = this.loraMetaPaint || {};
            this.loraMetaPaint = {};
            for (let key in batch) {
                let item = batch[key];
                if (!item || !this.loraMetaScopes || this.loraMetaScopes[key] != item.serial) {
                    continue;
                }
                item.onUpdate();
            }
        }, MCreate.LoraMetaPaintMs);
    }

    /** Writes a thumbnail and title block into rows that were painted from name stubs.
     * The row element, its click handler, and its star stay. Scroll and the search field are not touched. */
    paintLoraMetadataRows(root, selector, opts) {
        if (!root || !root.isConnected) {
            return;
        }
        let options = opts || {};
        let rows = root.querySelectorAll(selector);
        for (let i = 0; i < rows.length; i++) {
            let row = rows[i];
            if (!row.isConnected) {
                continue;
            }
            let name = row.dataset.loraName;
            if (!name) {
                continue;
            }
            let model = this.loraByName(name);
            if (!this.loraMetadataKnown(model)) {
                continue;
            }
            let rev = `${model._mMetaRev || 0}`;
            if (row.dataset.loraMetaRev == rev) {
                continue;
            }
            let host = options.topClass ? row.querySelector(`.${options.topClass}`) : row;
            if (!host) {
                continue;
            }
            let thumb = mUI.modelThumb(model, options.thumbClass || null);
            let existingImg = null;
            for (let child = host.firstElementChild; child; child = child.nextElementSibling) {
                if (child.tagName == 'IMG') {
                    existingImg = child;
                    break;
                }
            }
            if (thumb) {
                if (existingImg) {
                    existingImg.replaceWith(thumb);
                }
                else {
                    let placeholder = options.placeholderClass ? host.querySelector(`.${options.placeholderClass}`) : null;
                    if (placeholder) {
                        placeholder.replaceWith(thumb);
                    }
                    else {
                        host.insertBefore(thumb, host.firstChild);
                    }
                }
            }
            let oldText = host.querySelector('.m-model-text');
            if (oldText) {
                let next = mUI.modelText(model, options.onTrigger || null, options.preferTitle !== false, !!options.expandable);
                oldText.replaceWith(next);
            }
            row.dataset.loraMetaRev = rev;
            if (options.after) {
                options.after(row, model);
            }
        }
    }

    /** Queues one LoRA ListModels call. At most MetadataFetchParallel run at once. */
    enqueueLoraFetch(job, done) {
        if (!this.loraFetchQueue) {
            this.loraFetchQueue = [];
            this.loraFetchInFlight = 0;
        }
        this.loraFetchQueue.push({ 'job': job, 'done': done });
        this.pumpLoraFetch();
    }

    /** Starts queued LoRA metadata requests up to the concurrency cap.
     * Refresh pauses this and aborts the XHR so a long TriggerRefresh is not stuck behind thumbnail calls,
     * and so a late response cannot merge onto the list Refresh is replacing. */
    pumpLoraFetch() {
        if (this.loraFetchPaused) {
            return;
        }
        while (this.loraFetchInFlight < MCreate.MetadataFetchParallel && this.loraFetchQueue.length > 0) {
            let item = this.loraFetchQueue.shift();
            if (this.loraMetaJobStale(item.job)) {
                this.releaseLoraMetaWanted(item.job);
                continue;
            }
            let sort = item.job.sort || { 'mode': 'Name', 'reverse': false };
            this.loraFetchInFlight++;
            let epoch = this.loraCatalogEpoch || 0;
            let request = {
                'path': item.job.path,
                'depth': item.job.depth,
                'subtype': 'LoRA',
                'sortBy': sort.mode,
                'allowRemote': true,
                'sortReverse': sort.reverse,
                'dataImages': false,
                'limit': item.job.limit,
                'offset': item.job.offset || 0,
                'search': item.job.search || ''
            };
            if (item.job.searchFields) {
                request['search_fields'] = item.job.searchFields;
            }
            // The callback can run before trackLoraSend returns. A holder avoids reading the binding early.
            let sent = { 'xhr': null };
            sent.xhr = this.trackLoraSend(() => {
                genericRequest('ListModels', request, data => {
                    this.finishLoraFetch(sent.xhr, epoch, () => item.done(false, '', data || {}));
                }, 0, error => {
                    this.finishLoraFetch(sent.xhr, epoch, () => item.done(true, `${error || ''}`, null));
                });
            });
        }
    }

    /** Remembers the XHR genericRequest just opened, so Refresh can abort it. No-op when sendJsonToServer is absent. */
    trackLoraSend(run) {
        let xhr = null;
        let original = typeof sendJsonToServer == 'function' ? sendJsonToServer : null;
        if (original) {
            sendJsonToServer = (url, body, callback, errorCallback, timeout) => {
                xhr = original(url, body, callback, errorCallback, timeout);
                return xhr;
            };
        }
        try {
            run();
        }
        finally {
            if (original) {
                sendJsonToServer = original;
            }
        }
        if (xhr) {
            if (!this.loraFetchXhrs) {
                this.loraFetchXhrs = [];
            }
            this.loraFetchXhrs.push(xhr);
        }
        return xhr;
    }

    /** One LoRA metadata request finished. A response from before the latest Refresh is dropped. */
    finishLoraFetch(xhr, epoch, apply) {
        this.forgetLoraXhr(xhr);
        this.loraFetchInFlight--;
        if (epoch == (this.loraCatalogEpoch || 0) && !this.loraFetchPaused) {
            apply();
        }
        this.pumpLoraFetch();
    }

    /** Drops one finished XHR from the abort list. */
    forgetLoraXhr(xhr) {
        if (!xhr || !this.loraFetchXhrs) {
            return;
        }
        let kept = [];
        for (let i = 0; i < this.loraFetchXhrs.length; i++) {
            if (this.loraFetchXhrs[i] != xhr) {
                kept.push(this.loraFetchXhrs[i]);
            }
        }
        this.loraFetchXhrs = kept;
    }

    /** Stops LoRA metadata traffic for the duration of a model Refresh. */
    pauseLoraFetches() {
        this.loraCatalogEpoch = (this.loraCatalogEpoch || 0) + 1;
        this.loraFetchPaused = true;
        this.modelListEpoch = (this.modelListEpoch || 0) + 1;
        this.cancelLoraMetaScope('sheet-results');
        this.cancelLoraMetaScope('sheet-active');
        this.cancelLoraMetaScope('models-lora');
        if (this.loraFetchQueue) {
            for (let i = 0; i < this.loraFetchQueue.length; i++) {
                this.releaseLoraMetaWanted(this.loraFetchQueue[i].job);
            }
            this.loraFetchQueue = [];
        }
        if (this.loraMetaQueued) {
            this.loraMetaQueued.clear();
        }
        this.loraMetaRootDone = false;
        this.loraMetaRootWaiters = [];
        this.loraSearchWaiters = new Map();
        this.loraSearchLatest = (this.loraSearchLatest || 0) + 1;
        let xhrs = this.loraFetchXhrs || [];
        this.loraFetchXhrs = [];
        for (let i = 0; i < xhrs.length; i++) {
            try {
                xhrs[i].abort();
            }
            catch (e) { /* already finished */ }
        }
    }

    /** Lets LoRA metadata fetches run again after Refresh replaces the lists. */
    resumeLoraFetches() {
        this.loraFetchPaused = false;
    }

    /** More → Refresh. Classic's model Refresh posts TriggerRefresh {strong:true, refreshType:null} and then
     * rebuilds Classic's dropdowns. This page has no Classic scripts, so it ignores that response body
     * (the full, non-compact list) and reloads compact ListT2IParams, the same call Simple boots with.
     * returnData:false skips downloading the list this client does not read. The rescan is unchanged.
     * Does not reload the page, clear the app cache, or restart the server. */
    refreshModels(row) {
        if (this.catalogRefreshBusy) {
            return;
        }
        this.catalogRefreshBusy = true;
        if (row) {
            row.disabled = true;
            row.textContent = 'Refreshing';
        }
        if (mUI.note) {
            mUI.note('Refreshing');
        }
        this.pauseLoraFetches();
        genericRequest('TriggerRefresh', { 'strong': true, 'refreshType': null, 'returnData': false }, () => {
            this.reloadCatalog(row);
        }, 0, err => {
            if (this.isRefreshTransportError(err)) {
                this.reloadCatalog(row, { recovering: true, waitForRefresh: true });
                return;
            }
            // genericRequest exposes only the error text for a JSON rejection.
            if (err == 'Local models refreshed. Refresh remote backends before remote generation.') {
                this.reloadCatalog(row, { recovering: true });
                return;
            }
            this.finishRefresh(row, true, `Could not refresh: ${err || 'request failed'}`);
        });
    }

    /** Checks the transport errors passed through by genericRequest. */
    isRefreshTransportError(err) {
        return err == null || err instanceof ProgressEvent
            || (typeof err == 'string' && (!err.trim() || err == genericServerErrorMsg.get() || err == genericAjaxError.get()));
    }

    /** Reloads the compact catalog. Recovery shares a 90s limit and four retries across both requests. */
    reloadCatalog(row, { recovering = false, waitForRefresh = false } = {}) {
        let retryDelay = 1000;
        let finished = false;
        let deadline;
        let requestTimeout = recovering ? 15000 : 0;
        let finish = (failed, message) => {
            finished = true;
            clearTimeout(deadline);
            this.finishRefresh(row, failed, message);
        };
        let onError = err => {
            if (finished) {
                return;
            }
            if (recovering && retryDelay <= 8000 && this.isRefreshTransportError(err)) {
                setTimeout(load, retryDelay);
                retryDelay *= 2;
                return;
            }
            finish(true, `Could not refresh: ${err || 'request failed'}`);
        };
        let load = () => {
            if (finished) {
                return;
            }
            if (waitForRefresh) {
                // A weak refresh waits for the strong refresh without starting another rescan.
                genericRequest('TriggerRefresh', { 'strong': false, 'refreshType': null, 'returnData': false }, () => {
                    waitForRefresh = false;
                    load();
                }, 0, onError, requestTimeout);
                return;
            }
            genericRequest('ListT2IParams', { 'compact': true }, data => {
                if (finished) {
                    return;
                }
                try {
                    this.resumeLoraFetches();
                    this.applyRefreshedCatalog(data);
                }
                catch (e) {
                    console.error(e);
                    finish(true, 'Could not refresh.');
                    return;
                }
                finish(false, null);
            }, 0, onError, requestTimeout);
        };
        if (recovering) {
            deadline = setTimeout(() => finish(true, 'Could not refresh: request timed out'), 90000);
        }
        load();
    }

    /** Replaces checkpoint and LoRA caches from a compact ListT2IParams response. Keeps the current
     * checkpoint and active LoRAs; it does not rewrite params. */
    applyRefreshedCatalog(data) {
        mState.loadParamMeta(data);
        this.modelList = null;
        this.modelListError = false;
        this.loraListError = false;
        this.loraMetaRootDone = false;
        this.loraMetaRootWaiters = [];
        this.loraFolderCache = new Map();
        this.loraSearchFetched = new Set();
        this.loraSearchWaiters = new Map();
        this.loraSortCache = null;
        this.loraMetaAttempted = new Set();
        if (this.loraMetaQueued) {
            this.loraMetaQueued.clear();
        }
        this.indexLoras([]);
        mState.userDataRefreshedAt = 0;
        if (mState.refreshUserData) {
            mState.refreshUserData();
        }
        if (typeof mModels != 'undefined' && mModels.grid && mModels.refresh) {
            mModels.refresh();
        }
        if (this.modelSheetReload) {
            this.modelSheetReload();
        }
        if (this.loraSheetReload) {
            this.loraSheetReload();
        }
        mState.changed();
    }

    /** Restores the More row. On failure, also lets metadata fetches run again. */
    finishRefresh(row, failed, message) {
        this.catalogRefreshBusy = false;
        this.resumeLoraFetches();
        if (row) {
            row.disabled = false;
            row.textContent = 'Refresh';
        }
        if (failed) {
            if (this.modelSheetReload) {
                this.modelSheetReload();
            }
            if (this.loraSheetReload) {
                this.loraSheetReload();
            }
            if (typeof mModels != 'undefined' && mModels.grid && mModels.refresh) {
                mModels.refresh();
            }
            mUI.warn(message || 'Could not refresh.');
            return;
        }
        if (message) {
            mUI.warn(`${message}`);
            return;
        }
        mUI.note('Refreshed');
    }

    /** Loads titles and previews for the first LoraCacheLimit LoRAs, in the picker's current sort.
     * onDone(failed, errorText) runs once per call. A second call while the first is in flight shares it. */
    enrichLoraMetadata(onDone) {
        if (!this.loraList) {
            this.indexLoras([]);
        }
        if (this.loraMetaRootDone) {
            onDone(false, '');
            return;
        }
        if (!this.loraMetaRootWaiters) {
            this.loraMetaRootWaiters = [];
        }
        this.loraMetaRootWaiters.push(onDone);
        if (this.loraMetaRootWaiters.length > 1) {
            return;
        }
        let sort = MCreate.loraSortSetting();
        this.enqueueLoraFetch({
            'path': '',
            'depth': MCreate.ListDepth,
            'search': '',
            'offset': 0,
            'limit': MCreate.LoraCacheLimit,
            'sort': sort
        }, (failed, error, data) => {
            if (!failed) {
                this.mergeLoraMetadata((data && data.files) || []);
                this.loraMetaRootDone = true;
            }
            let waiters = this.loraMetaRootWaiters || [];
            this.loraMetaRootWaiters = [];
            for (let waiter of waiters) {
                waiter(failed, `${error || ''}`);
            }
        });
    }

    /** One folder page of LoRA metadata, cached per path, sort, and offset. Depth is 1 so subfolders stay navigable. */
    enrichLoraFolder(path, sort, offset, onDone) {
        let mode = sort && sort.mode ? sort.mode : 'Name';
        let reverse = sort && sort.reverse ? '1' : '0';
        let key = `${path || ''}\n${mode}\n${reverse}\n${offset || 0}`;
        if (!this.loraFolderCache) {
            this.loraFolderCache = new Map();
        }
        if (this.loraFolderCache.has(key)) {
            onDone(false, '', this.loraFolderCache.get(key));
            return;
        }
        this.enqueueLoraFetch({
            'path': path || '',
            'depth': 1,
            'search': '',
            'offset': offset || 0,
            'limit': MCreate.LoraCacheLimit,
            'sort': sort || { 'mode': 'Name', 'reverse': false }
        }, (failed, error, data) => {
            if (!failed && data) {
                this.mergeLoraMetadata(data.files || []);
                this.loraFolderCache.set(key, data);
            }
            onDone(failed, `${error || ''}`, data);
        });
    }

    /** Server search for LoRAs whose file name or title matches, merged into the name corpus.
     * search_fields is name_title, so folders and trigger phrases stay out, the same rule as filterModels.
     * Repeated terms share one request. A response for an older term still fills the cache and does not call that term's waiters. */
    searchLoraMetadata(term, onDone) {
        let key = `${term || ''}`.trim().toLowerCase();
        if (!key) {
            if (onDone) {
                onDone(false, '');
            }
            return;
        }
        if (!this.loraSearchFetched) {
            this.loraSearchFetched = new Set();
        }
        if (this.loraSearchFetched.has(key)) {
            if (onDone) {
                onDone(false, '');
            }
            return;
        }
        if (!this.loraSearchWaiters) {
            this.loraSearchWaiters = new Map();
        }
        let existing = this.loraSearchWaiters.get(key);
        if (existing) {
            existing.push(onDone);
            return;
        }
        this.loraSearchSerial = (this.loraSearchSerial || 0) + 1;
        let mine = this.loraSearchSerial;
        this.loraSearchLatest = mine;
        this.loraSearchWaiters.set(key, [onDone]);
        let sort = MCreate.loraSortSetting();
        this.enqueueLoraFetch({
            'path': '',
            'depth': MCreate.ListDepth,
            'search': `${term || ''}`.trim(),
            'searchFields': 'name_title',
            'offset': 0,
            'limit': MCreate.LoraCacheLimit,
            'sort': sort
        }, (failed, error, data) => {
            let waiters = this.loraSearchWaiters.get(key) || [];
            this.loraSearchWaiters.delete(key);
            if (!failed) {
                this.mergeLoraMetadata((data && data.files) || []);
                this.loraSearchFetched.add(key);
            }
            if (mine != this.loraSearchLatest) {
                return;
            }
            for (let waiter of waiters) {
                if (waiter) {
                    waiter(failed, `${error || ''}`);
                }
            }
        });
    }

    /** The cached LoRA model object for a name, or a minimal stand-in before the list has loaded. */
    loraByName(name) {
        if (!this.loraMap) {
            return { 'name': name };
        }
        return this.loraMap.get(name) || this.loraMap.get(MState.stripModelExt(name)) || { 'name': name };
    }

    /** LoRA bottom sheet: active LoRAs with weight pickers (+/- step toggle 0.05|0.5), add-picker from ListModels. */
    openLoraSheet() {
        mState.refreshUserData();
        let content = mUI.el('div', 'm-lora-sheet');
        content.setAttribute('aria-label', 'LoRAs');
        let weightStep = 0.05;
        try {
            let saved = sessionStorage.getItem('m-lora-weight-step');
            if (saved == '0.5' || saved == '0.05') {
                weightStep = parseFloat(saved);
            }
        }
        catch (e) {
            /* sessionStorage may be unavailable */
        }
        let stepToggle = mUI.el('div', 'm-lora-step-toggle m-seg-group');
        stepToggle.setAttribute('aria-label', 'LoRA weight step');
        let syncStepToggle = () => {
            for (let btn of stepToggle.querySelectorAll('.m-seg-button')) {
                btn.classList.toggle('m-selected', parseFloat(btn.dataset.step) == weightStep);
            }
        };
        for (let step of [0.05, 0.5]) {
            let btn = mUI.el('button', 'm-seg-button', `${step}`);
            btn.dataset.step = `${step}`;
            btn.setAttribute('aria-label', `Weight step ${step}`);
            btn.addEventListener('click', () => {
                weightStep = step;
                try {
                    sessionStorage.setItem('m-lora-weight-step', `${step}`);
                }
                catch (e) { /* ignore */ }
                syncStepToggle();
            });
            stepToggle.appendChild(btn);
        }
        syncStepToggle();
        content.appendChild(stepToggle);
        let renderRows;
        let listWrap = mUI.el('div', 'm-lora-rows');
        content.appendChild(listWrap);
        renderRows = () => {
            listWrap.innerHTML = '';
            let loras = mState.getLoras();
            let activeModels = [];
            for (let i = 0; i < loras.length; i++) {
                let row = mUI.el('div', 'm-lora-row');
                let top = mUI.el('div', 'm-lora-row-top');
                // Look the full model up so an active LoRA shows the same thumbnail and trigger phrase as it
                // does in the picker; falls back to a bare name until the lazy ListModels call lands.
                let model = this.loraByName(loras[i].name);
                activeModels.push(model);
                row.dataset.loraName = loras[i].name;
                if (this.loraMetadataKnown(model)) {
                    row.dataset.loraMetaRev = `${model._mMetaRev || 0}`;
                }
                let thumb = mUI.modelThumb(model, 'm-lora-thumb');
                if (thumb) {
                    top.appendChild(thumb);
                }
                top.appendChild(mUI.modelText(model, trigger => mCreate.insertTriggerPhrase(trigger), true));
                let remove = mUI.el('button', 'm-lora-remove', '\u00d7');
                remove.setAttribute('aria-label', `Remove ${mUI.modelName(loras[i].name)}`);
                remove.addEventListener('click', () => {
                    let cur = mState.getLoras();
                    cur.splice(i, 1);
                    mState.setLoras(cur);
                    renderRows();
                });
                top.appendChild(remove);
                row.appendChild(top);
                let weight = mUI.el('div', 'm-lora-weight-picker');
                // Section chip: which part of the generation the LoRA applies to. Tapping cycles Full -> Base ->
                // Refine. Fixed width so the row never shifts as the label changes.
                let section = mUI.el('button', 'm-lora-section-chip', MCreate.loraSectionLabel(loras[i].confinement));
                section.setAttribute('aria-label', `${mUI.modelName(loras[i].name)} applies to: ${MCreate.loraSectionLabel(loras[i].confinement)}. Tap to change.`);
                section.addEventListener('click', () => {
                    let cur = mState.getLoras();
                    let order = MCreate.LoraSections.map(entry => entry[0]);
                    let at = order.indexOf(cur[i].confinement);
                    cur[i].confinement = order[(at + 1) % order.length];
                    mState.setLoras(cur);
                    section.textContent = MCreate.loraSectionLabel(cur[i].confinement);
                    section.setAttribute('aria-label', `${mUI.modelName(cur[i].name)} applies to: ${section.textContent}. Tap to change.`);
                    section.classList.toggle('m-lora-section-confined', cur[i].confinement != '0');
                });
                section.classList.toggle('m-lora-section-confined', loras[i].confinement != '0');
                weight.appendChild(section);
                let minus = mUI.el('button', 'm-lora-weight-button', '\u2212');
                minus.setAttribute('aria-label', `Decrease ${mUI.modelName(loras[i].name)} weight`);
                weight.appendChild(minus);
                let input = document.createElement('input');
                input.type = 'number';
                // No inputMode='decimal' because many mobile keyboards omit the minus key on that layout.
                input.min = '-10';
                input.max = '10';
                input.step = '0.05';
                input.value = `${loras[i].weight}`;
                input.className = 'm-lora-weight-input';
                input.setAttribute('aria-label', `${mUI.modelName(loras[i].name)} weight`);
                weight.appendChild(input);
                let plus = mUI.el('button', 'm-lora-weight-button', '+');
                plus.setAttribute('aria-label', `Increase ${mUI.modelName(loras[i].name)} weight`);
                weight.appendChild(plus);
                // Typed values clamp to [-10, 10]. Plus and minus pass 2, so those buttons still stop at [-2, 2].
                // Both snap to 0.05. A button press on a typed value outside +/-2 pulls it back to that stop.
                let setWeight = (value, limit) => {
                    let next = parseFloat(value);
                    if (!Number.isFinite(next)) {
                        next = 0;
                    }
                    let bound = limit == null ? 10 : limit;
                    next = Math.min(bound, Math.max(-bound, Math.round(next * 20) / 20));
                    if (Object.is(next, -0)) {
                        next = 0;
                    }
                    input.value = `${parseFloat(next.toFixed(2))}`;
                    let cur = mState.getLoras();
                    cur[i].weight = next;
                    mState.setLoras(cur);
                };
                minus.addEventListener('click', () => setWeight((parseFloat(input.value) || 0) - weightStep, 2));
                plus.addEventListener('click', () => setWeight((parseFloat(input.value) || 0) + weightStep, 2));
                input.addEventListener('change', () => setWeight(input.value));
                row.appendChild(weight);
                listWrap.appendChild(row);
            }
            this.ensureLoraMetadata(activeModels, () => {
                this.paintLoraMetadataRows(listWrap, '.m-lora-row', {
                    'topClass': 'm-lora-row-top',
                    'thumbClass': 'm-lora-thumb',
                    'preferTitle': true,
                    'onTrigger': trigger => this.insertTriggerPhrase(trigger)
                });
            }, 'sheet-active');
        };
        renderRows();
        let addWrap = mUI.el('div', 'm-lora-add-wrap');
        let search = document.createElement('input');
        search.type = 'text';
        MCreate.disableBrowserTextSuggestions(search);
        search.placeholder = 'Search LoRAs';
        search.className = 'm-lora-search';
        addWrap.appendChild(search);
        let sortRow = mUI.el('div', 'm-lora-sort');
        let sortSelect = document.createElement('select');
        sortSelect.className = 'm-sort-select';
        sortSelect.setAttribute('aria-label', 'Sort LoRAs');
        for (let entry of MCreate.LoraSortModes) {
            let opt = document.createElement('option');
            opt.value = entry[0];
            opt.textContent = entry[1];
            sortSelect.appendChild(opt);
        }
        let sortSetting = MCreate.loraSortSetting();
        sortSelect.value = sortSetting.mode;
        sortSelect.addEventListener('change', () => {
            try {
                localStorage.setItem('models_LoRA_sort_by', sortSelect.value);
            }
            catch (e) { /* ignore */ }
            page = 0;
            renderResults();
        });
        let reverseBtn = mUI.el('button', 'm-lora-sort-reverse', 'Reverse');
        reverseBtn.type = 'button';
        reverseBtn.setAttribute('aria-pressed', sortSetting.reverse ? 'true' : 'false');
        reverseBtn.classList.toggle('m-selected', sortSetting.reverse);
        reverseBtn.addEventListener('click', () => {
            let on = !reverseBtn.classList.contains('m-selected');
            reverseBtn.classList.toggle('m-selected', on);
            reverseBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
            try {
                localStorage.setItem('models_LoRA_sort_reverse', on ? 'true' : 'false');
            }
            catch (e) { /* ignore */ }
            page = 0;
            renderResults();
        });
        sortRow.appendChild(sortSelect);
        sortRow.appendChild(reverseBtn);
        addWrap.appendChild(sortRow);
        let results = mUI.el('div', 'm-lora-results');
        addWrap.appendChild(results);
        let archState = { 'showAll': false };
        let compatState = { 'showAll': false };
        let page = 0;
        let renderResults = () => {
            results.innerHTML = '';
            if (!this.loraList) {
                results.appendChild(this.loraListError
                    ? this.buildRetryRow('Could not load LoRAs.', () => loadLoraList())
                    : mUI.el('div', 'm-strip-empty', 'Loading...'));
                return;
            }
            let group = mState.userTouched.has('model') ? '' : MState.presetGroup(mState.activePresets[0]);
            let checkpointCompat = null;
            if (!group) {
                let model = mState.buildGenInput()['model'];
                checkpointCompat = mState.compatClassOf('Stable-Diffusion', model);
                if (!checkpointCompat) {
                    let folder = MState.modelFolder(model).toLowerCase();
                    if (folder) {
                        group = mState.presetGroups().find(name => name.toLowerCase() == folder)
                            || (mState.folderCompatClasses().has(folder) ? folder : '');
                    }
                }
            }
            let arch = this.applyArchFilter(this.sortedLoraList(this.loraList), 'LoRA', archState, renderResults,
                group || (checkpointCompat ? '' : mState.archFilter));
            if (arch.row) {
                results.appendChild(arch.row);
            }
            let compat = group ? { 'list': arch.list, 'row': null }
                : this.applyModelFilter(arch.list, 'LoRA', compatState, renderResults, checkpointCompat ? [checkpointCompat] : undefined);
            if (compat.row) {
                results.appendChild(compat.row);
            }
            let active = new Set();
            let curLoras = mState.getLoras();
            for (let i = 0; i < curLoras.length; i++) {
                active.add(MState.stripModelExt(curLoras[i].name));
            }
            let filtered = MCreate.filterModels(compat.list, search.value).filter(m => !active.has(MState.stripModelExt(m.name)));
            if (MCreate.ranksNameSort(MCreate.loraSortSetting())) {
                filtered = MCreate.rankSearchMatches(filtered, search.value);
            }
            let matches = mState.compatFirst(mState.starredFirst(filtered, 'LoRA'), 'LoRA');
            let pages = Math.max(1, Math.ceil(matches.length / MCreate.PickerPageSize));
            page = Math.min(page, pages - 1);
            let start = page * MCreate.PickerPageSize;
            let end = Math.min(start + MCreate.PickerPageSize, matches.length);
            let visible = [];
            for (let i = start; i < end; i++) {
                let model = matches[i];
                visible.push(model);
                let item = mUI.el('div', 'm-model-result');
                item.dataset.loraName = model.name;
                if (this.loraMetadataKnown(model)) {
                    item.dataset.loraMetaRev = `${model._mMetaRev || 0}`;
                }
                let thumb = mUI.modelThumb(model, 'm-model-thumb');
                if (thumb) {
                    item.appendChild(thumb);
                }
                item.appendChild(mUI.modelText(model, null, true));
                if (!mState.rowMatchesActive(model, 'LoRA')) {
                    item.classList.add('m-model-unavailable');
                    item.title = 'Incompatible with current model';
                }
                let star = mUI.starBadge('LoRA', model.name);
                if (star) {
                    item.appendChild(star);
                }
                item.addEventListener('click', () => {
                    let cur = mState.getLoras();
                    if (!cur.some(l => MState.sameModel(l.name, model.name))) {
                        cur.push({ 'name': model.name, 'weight': model.lora_default_weight || 1 });
                        mState.setLoras(cur);
                    }
                    renderRows();
                    renderResults();
                });
                results.appendChild(item);
            }
            results.appendChild(this.buildCountRow(matches.length, matches.length, 'LoRAs'));
            results.appendChild(this.buildPager(page, matches.length, next => {
                page = next;
                renderResults();
            }));
            // A search that only misses because of the arch/compat filters says so, instead of "no match".
            if (search.value.trim() && compat.list.length != this.loraList.length) {
                let hidden = MCreate.filterModels(this.loraList, search.value).filter(m => !active.has(MState.stripModelExt(m.name))).length - matches.length;
                if (hidden > 0) {
                    let reveal = mUI.el('button', 'm-arch-note', `Show ${hidden} filtered match${hidden == 1 ? '' : 'es'}`);
                    reveal.addEventListener('click', () => {
                        archState.showAll = true;
                        compatState.showAll = true;
                        renderResults();
                    });
                    results.appendChild(reveal);
                }
            }
            this.ensureLoraMetadata(visible, () => {
                this.paintLoraMetadataRows(results, '.m-model-result', {
                    'thumbClass': 'm-model-thumb',
                    'preferTitle': true
                });
            }, 'sheet-results');
        };
        MCreate.bindSearchInput(search, () => {
            page = 0;
            renderResults();
            let term = `${search.value || ''}`.trim();
            if (term) {
                this.searchLoraMetadata(term, () => {
                    if (`${search.value || ''}`.trim().toLowerCase() == term.toLowerCase()) {
                        renderResults();
                    }
                });
            }
        });
        content.appendChild(addWrap);
        let loadLoraList = () => {
            this.loraListError = false;
            // Uncapped boot corpus first so search works immediately; titles/previews overlay per folder.
            this.indexLoras([]);
            renderRows();
            renderResults();
            this.enrichLoraMetadata(failed => {
                // Partial folder failures still leave a usable list; only flag Retry when nothing enriched.
                if (failed && !this.loraList.some(model => model.title || model.preview_image || model.trigger_phrase)) {
                    this.loraListError = true;
                    showError('Could not load LoRA metadata.');
                }
                // Active rows re-render too: titles/thumbs/triggers live on the model object, not in params.
                renderRows();
                renderResults();
            });
        };
        if (!this.loraList) {
            loadLoraList();
        }
        renderResults();
        this.loraSheetReload = () => {
            loadLoraList();
        };
        mUI.openSheet(content, () => {
            this.cancelLoraMetaScope('sheet-results');
            this.cancelLoraMetaScope('sheet-active');
            this.loraSheetReload = null;
        });
    }

    /** Opens the grid builder (m_grid.js). Kept as a method here because the Generate long-press and the
     * More-tab row both route through it, and because what this used to be - a parameter dropdown plus a
     * comma-separated text box - lived in this file. That form is gone: see m_grid.js for why a built
     * surface replaced it. */
    openGridSheet() {
        if (typeof mGrid == 'undefined') {
            mUI.warn('The grid builder is unavailable.');
            return;
        }
        mGrid.open();
    }

    /** Disables the browser's text suggestions while leaving Swarm's completion listeners active. */
    static disableBrowserTextSuggestions(input) {
        input.autocomplete = 'off';
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('autocorrect', 'off');
        input.spellcheck = false;
        input.dataset.formType = 'other';
        input.dataset.lpignore = 'true';
    }

    /** Auto-grows a textarea up to ~6 lines.
     *
     * A measurement taken while the Create panel is off screen is discarded rather than applied. render()
     * is wired to mState.onChange, so it runs on any state change from any tab, and a hidden panel
     * (.m-panel is display:none unless .m-tab-active) reports scrollHeight 0 - which pinned the box shut at
     * an inline height:0px and left it that way, since nothing recomputed it when the tab came back. */
    autoGrow(box) {
        if (box.offsetParent === null) {
            return;
        }
        // Measuring costs a reflow at height:auto, during which the panel is momentarily shorter - long
        // enough for a browser without scroll anchoring to clamp the scroll position and never give it back.
        // render() calls this on every state change, so the measurement is skipped unless the text (or the
        // width it has to wrap into) actually moved since the last one.
        let key = `${box.clientWidth}|${box.value}`;
        if (box.mGrownFor === key) {
            return;
        }
        box.mGrownFor = key;
        box.style.height = 'auto';
        box.style.height = `${Math.min(box.scrollHeight, 160)}px`;
    }

    /** Runs on every activation of the Create tab. The prompt box can only be measured with layout, so any
     * growth that happened while the tab was hidden is applied here instead. */
    onShow() {
        if (this.promptBox) {
            this.autoGrow(this.promptBox);
        }
    }
}

/** The size rungs the Create panel's size stepper walks. Floored at 1024 and capped at 1536: every current
 * architecture is 1024-native, the sub-1024 rungs only ever served SD1.x, and past 1536 a base generation
 * costs more than upscaling the same image would. Kept short on purpose - this is a stepper, not a list.
 * MiniMax H3 hybrid and FL2VA are the exception: their canvas floor is 768 (x32), same as FL2VA frame prep,
 * so those presets use MiniMaxSideLengths instead of this list. */
MCreate.SideLengths = [1024, 1152, 1280, 1536];
MCreate.MiniMaxSideLengths = [768, 1024, 1152, 1280, 1536];

mCreate = new MCreate();
