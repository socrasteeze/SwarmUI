/** MobileEnhancements standalone client - image history surface.
 * History tiles from ListImages (metadata arrives inline per file), explicitly paged, with folder chips.
 * Tap opens a viewer overlay with swipe prev/next and the per-image actions - that viewer is shared,
 * mCreate's live preview tiles open it too. The live batch itself lives on the Create tab (mCreate),
 * not here, so generating never has to navigate away from the prompt box. */
class MImages {

    /** Sort options, label -> the ListImages sortBy/sortReverse pair it maps to. */
    static SortModes = {
        'Newest First': ['Date', false],
        'Oldest First': ['Date', true],
        'Name A-Z': ['Name', true],
        'Name Z-A': ['Name', false]
    };

    constructor() {
        /** Current history folder path ('' = root). */
        this.folder = '';
        /** Current sort mode label (a key of MImages.SortModes), persisted across sessions. */
        let storedSort = localStorage.getItem('m_client_img_sort') || 'Newest First';
        this.sortMode = { 'Newest first': 'Newest First', 'Oldest first': 'Oldest First' }[storedSort] || storedSort;
        if (!MImages.SortModes[this.sortMode]) {
            this.sortMode = 'Newest First';
        }
        /** Parsed history entries: {src, fullsrc, url, metadata}. */
        this.entries = [];
        /** Zero-based explicit result page. */
        this.page = 0;
        /** Total matching direct files reported by the server. */
        this.total = 0;
        /** Whether a refresh is needed on next show (set when images complete while elsewhere). */
        this.dirty = true;
        /** True while a history page request is in flight. */
        this.pageLoading = false;
        /** Bumped on every request so late folder, search, sort, and page responses stay inert. */
        this.listVersion = 0;
        mGen.onFrame((kind, data) => this.onFrame(kind, data));
    }

    /** Direct-folder page size. ListImages treats 1–250 as a page and 0 as the whole folder. */
    static PageSize = 100;

    /** Builds the Images panel once. */
    build(panel) {
        let bar = mUI.el('div', 'm-images-bar');
        this.sortSelect = document.createElement('select');
        this.sortSelect.className = 'm-sort-select';
        this.sortSelect.setAttribute('aria-label', 'Sort images');
        for (let label in MImages.SortModes) {
            let opt = document.createElement('option');
            opt.value = label;
            opt.textContent = label;
            this.sortSelect.appendChild(opt);
        }
        this.sortSelect.value = this.sortMode;
        this.sortSelect.addEventListener('change', () => {
            this.sortMode = this.sortSelect.value;
            localStorage.setItem('m_client_img_sort', this.sortMode);
            this.refresh(true);
        });
        bar.appendChild(this.sortSelect);
        let refreshButton = mUI.el('button', 'm-refresh-button', '⟳');
        refreshButton.setAttribute('aria-label', 'Refresh images');
        refreshButton.addEventListener('click', () => this.refresh());
        bar.appendChild(refreshButton);
        panel.appendChild(bar);
        this.search = document.createElement('input');
        this.search.type = 'search';
        this.search.className = 'm-images-search';
        this.search.placeholder = 'Search images';
        this.search.setAttribute('aria-label', 'Search images');
        this.search.addEventListener('input', () => {
            clearTimeout(this.searchTimer);
            this.listVersion++;
            this.setPagerLoading(true);
            this.searchTimer = setTimeout(() => this.refresh(true), 150);
        });
        panel.appendChild(this.search);
        this.breadcrumb = mUI.el('div', 'm-image-breadcrumb');
        panel.appendChild(this.breadcrumb);
        this.folderChips = mUI.el('div', 'm-folder-chips');
        panel.appendChild(this.folderChips);
        this.grid = mUI.el('div', 'm-image-grid');
        panel.appendChild(this.grid);
        this.pager = mUI.el('div', 'm-pagination');
        this.prevPage = mUI.el('button', 'm-pagination-button', 'Previous');
        this.pageStatus = mUI.el('span', 'm-pagination-status');
        this.nextPage = mUI.el('button', 'm-pagination-button', 'Next');
        this.prevPage.addEventListener('click', () => this.loadPage(this.page - 1));
        this.nextPage.addEventListener('click', () => this.loadPage(this.page + 1));
        this.pager.appendChild(this.prevPage);
        this.pager.appendChild(this.pageStatus);
        this.pager.appendChild(this.nextPage);
        panel.appendChild(this.pager);
        this.panel = panel;
    }

    /** Every activation: refresh history if marked dirty. */
    onShow() {
        if (this.dirty) {
            this.refresh();
        }
    }

    /** WS frame handling: the live tiles belong to mCreate, so all this surface needs to know is that
     * new files exist and the history listing is stale. */
    onFrame(kind, data) {
        if (kind == 'image' || kind == 'wake' || kind == 'finished') {
            this.dirty = true;
            if (kind != 'image' && this.panel && this.panel.classList.contains('m-tab-active') && !document.hidden) {
                this.refresh();
            }
        }
    }

    /** Best-effort conversion of a served image URL back to an output-root-relative path (for star/delete
     * and for attaching the file as a prompt image). Data URIs have no path - those are unsaved bytes, not
     * files. Absolute View URLs are stripped down to the same relative form ListImages reports. */
    urlToPath(url) {
        if (!url || `${url}`.startsWith('data:')) {
            return null;
        }
        let text = `${url}`;
        let prefix = `${getImageOutPrefix()}/`;
        let idx = text.indexOf(prefix);
        if (idx >= 0) {
            return text.substring(idx + prefix.length);
        }
        if (typeof isValidMediaPath == 'function' && isValidMediaPath(text)) {
            return text;
        }
        return null;
    }

    /** Prompt-image entry for a generated or history file. Always kind:'path' with the output-relative
     * path under the output root (raw/..., inputs/..., Starred/..., dated folders, etc.). The server expands
     * any output-relative media path into file bytes; anything else is treated as base64, and ValidateParam interpolates the entire value into the
     * exception - a View URL or a data URI stuffed here is the "string too long" failure. Returns null
     * when the image was never saved (data URI preview, SaveFiles off). */
    promptPathEntry(urlOrPath) {
        let path = this.urlToPath(urlOrPath);
        if (!path || path.startsWith('data:')) {
            return null;
        }
        return { 'kind': 'path', 'value': path };
    }

    /** Reloads the current folder from the first page. */
    refresh(resetPage = false) {
        this.dirty = false;
        if (resetPage) {
            this.page = 0;
            this.entries = [];
            this.total = 0;
            this.breadcrumb.innerHTML = '';
            this.folderChips.innerHTML = '';
            this.grid.innerHTML = '';
            this.grid.appendChild(mUI.el('div', 'm-strip-empty m-images-empty', 'Loading...'));
            this.pageStatus.textContent = 'Loading...';
        }
        this.loadPage(this.page);
    }

    /** Loads one direct-folder page. Each call invalidates every older response. */
    loadPage(page) {
        page = Math.max(0, page);
        let version = ++this.listVersion;
        let [sortBy, sortReverse] = MImages.SortModes[this.sortMode];
        this.pageLoading = true;
        this.setPagerLoading(true);
        genericRequest('ListImages', {
            'path': this.folder,
            'depth': 1,
            'sortBy': sortBy,
            'sortReverse': sortReverse,
            'offset': page * MImages.PageSize,
            'limit': MImages.PageSize,
            'search': this.search.value.trim()
        }, data => {
            if (version != this.listVersion) {
                return;
            }
            this.pageLoading = false;
            this.renderFolders(data.folders || []);
            let prefix = this.folder == '' ? '' : `${this.folder}/`;
            let mapped = (data.files || []).map(f => {
                let fullsrc = `${prefix}${f.src}`;
                let url = `${getImageOutPrefix()}/${fullsrc}`;
                // 'thumb' is what the grid renders; 'url' stays full-resolution for the viewer.
                // The grid draws into ~33vw cells, so pointing it at the original meant downloading and
                // DECODING a full 1024-2048px generation per ~120px tile. iOS holds decoded bitmaps at
                // 4 bytes/px, so a few dozen visible tiles is hundreds of MB of decode memory - which is how
                // a mobile Safari tab dies silently with no error. The server already renders a downscaled
                // preview for exactly this (WebServer.cs, ?preview=true) and the desktop history browser has
                // always used it (outputhistory.js); only this client was asking for originals.
                // Safe to always append: the server honours it only when the user's ImageHistoryUsePreviews
                // setting is on, and falls through to the original bytes for any file it cannot preview
                // (audio, unsupported formats), so this degrades to the previous behaviour rather than breaking.
                return { 'src': f.src, 'fullsrc': fullsrc, 'url': url, 'thumb': `${url}?preview=true`, 'metadata': f.metadata || '' };
            });
            this.entries = mapped;
            this.total = Number.isFinite(Number(data.total)) ? Number(data.total) : mapped.length;
            let pages = Math.max(1, Math.ceil(this.total / MImages.PageSize));
            let validPage = Math.min(page, pages - 1);
            if (validPage != page) {
                this.loadPage(validPage);
                return;
            }
            this.page = validPage;
            this.renderPage();
        }, 0, err => {
            if (version != this.listVersion) {
                return;
            }
            this.pageLoading = false;
            if (this.entries.length == 0) {
                this.grid.innerHTML = '';
                this.grid.appendChild(mUI.el('div', 'm-strip-empty m-images-empty', 'Could not load images. Use Refresh to retry.'));
                this.pageStatus.textContent = 'Unavailable';
            }
            this.setPagerLoading(false);
            mUI.warn(`Could not load history: ${err}`);
        });
    }

    /** Disables navigation during a request without clearing the current truthful page. */
    setPagerLoading(loading) {
        if (!this.pager) {
            return;
        }
        this.prevPage.disabled = loading || this.page == 0;
        this.nextPage.disabled = loading || (this.page + 1) * MImages.PageSize >= this.total;
    }

    /** Renders the folder chip row (".." when inside a folder). */
    renderFolders(folders) {
        this.folderChips.innerHTML = '';
        this.breadcrumb.innerHTML = '';
        // Sorted here rather than trusted from the server: ListImages returns folders descending (its sort is
        // tuned for date-prefixed file names, where Z-A means newest-first), which on a folder strip is just
        // backwards. Matches the genpage history tree, which sorts the same way for the same reason. A copy,
        // because the caller's array is the raw response and this must not depend on render history.
        // 'Starred' is pinned first, matching the genpage history tree - it is the hand-curated folder, so it is
        // the one worth reaching without scrolling the strip.
        folders = [...folders].sort((a, b) => {
            let pinA = a.toLowerCase() == 'starred', pinB = b.toLowerCase() == 'starred';
            if (pinA != pinB) {
                return pinA ? -1 : 1;
            }
            return a.toLowerCase().localeCompare(b.toLowerCase());
        });
        if (this.folder != '') {
            let up = mUI.el('button', 'm-folder-chip m-folder-up', '←');
            up.setAttribute('aria-label', 'Parent folder');
            up.addEventListener('click', () => {
                this.folder = this.folder.includes('/') ? this.folder.substring(0, this.folder.lastIndexOf('/')) : '';
                this.refresh(true);
            });
            this.breadcrumb.appendChild(up);
            this.breadcrumb.appendChild(mUI.el('span', 'm-folder-current', this.folder));
        }
        for (let folder of folders) {
            let chip = mUI.el('button', 'm-folder-chip', folder);
            chip.addEventListener('click', () => {
                this.folder = this.folder == '' ? folder : `${this.folder}/${folder}`;
                this.refresh(true);
            });
            this.folderChips.appendChild(chip);
        }
    }

    /** Renders the current complete API page and updates explicit navigation. */
    renderPage() {
        this.grid.innerHTML = '';
        for (let i = 0; i < this.entries.length; i++) {
            let entry = this.entries[i];
            let tile = mUI.el('div', 'm-image-tile-cell');
            tile.tabIndex = 0;
            tile.setAttribute('role', 'button');
            tile.setAttribute('aria-label', entry.src || entry.fullsrc || 'Image');
            let img = document.createElement('img');
            img.loading = 'lazy';
            // Off the main thread: a page can hold 100 images, and synchronous decode of that many at once is a
            // visible scroll stall on a phone.
            img.decoding = 'async';
            img.src = entry.thumb;
            tile.appendChild(img);
            tile.addEventListener('click', () => this.openViewer(entry, i));
            tile.addEventListener('keydown', e => {
                if (e.key == 'Enter' || e.key == ' ') {
                    e.preventDefault();
                    this.openViewer(entry, i);
                }
            });
            this.grid.appendChild(tile);
        }
        if (this.entries.length == 0) {
            this.grid.appendChild(mUI.el('div', 'm-strip-empty m-images-empty', this.search && this.search.value.trim() ? 'No matching images.' : 'No images.'));
        }
        let pages = Math.max(1, Math.ceil(this.total / MImages.PageSize));
        if (this.pageStatus) {
            this.pageStatus.textContent = `Page ${this.page + 1} of ${pages} · ${this.total}`;
            this.setPagerLoading(false);
        }
        if (this.panel) {
            this.panel.scrollTop = 0;
        }
    }

    /** Renders the current page for callers that previously requested another render chunk. */
    renderMore() {
        this.total = Math.max(this.total, this.entries.length);
        this.renderPage();
    }

    /** Returns only the resolved prompt stored with this image, or an empty string when unavailable. */
    resolvedPrompt(metadata) {
        if (!metadata) {
            return '';
        }
        let full = metadata;
        if (typeof full == 'string') {
            let text = full.trim();
            try {
                full = JSON.parse(text);
            }
            catch (e) {
                return '';
            }
        }
        if (!full || typeof full != 'object') {
            return '';
        }
        let params = full.sui_image_params || full;
        return typeof params.prompt == 'string' ? params.prompt : '';
    }

    /** The positive prompt the user typed. Prefers the pre-merge original, then the stored prompt. */
    userPrompt(metadata) {
        if (!metadata) {
            return '';
        }
        let full = metadata;
        if (typeof full == 'string') {
            try {
                full = JSON.parse(full);
            }
            catch (e) {
                return '';
            }
        }
        if (!full || typeof full != 'object') {
            return '';
        }
        let meta = full.sui_image_params || full;
        let extra = full.sui_extra_data || {};
        if (typeof extra.original_prompt == 'string' && extra.original_prompt) {
            return extra.original_prompt;
        }
        return typeof meta.prompt == 'string' ? meta.prompt : '';
    }

    /** Params object for one image, or null when metadata is missing or not an object.
     * A JSON string is parsed first. Prefers sui_image_params, then the object itself. */
    imageParams(metadata) {
        if (!metadata) {
            return null;
        }
        let full = metadata;
        if (typeof full == 'string') {
            try {
                full = JSON.parse(full);
            }
            catch (e) {
                return null;
            }
        }
        if (!full || typeof full != 'object' || Array.isArray(full)) {
            return null;
        }
        let params = full.sui_image_params || full;
        if (!params || typeof params != 'object' || Array.isArray(params)) {
            return null;
        }
        return params;
    }

    /** File name only, with the folder and a trailing weight-file extension removed. */
    shortModelName(name) {
        if (typeof name != 'string') {
            return '';
        }
        let text = name.trim().replaceAll('\\', '/');
        if (!text) {
            return '';
        }
        let slash = text.lastIndexOf('/');
        if (slash != -1) {
            text = text.substring(slash + 1);
        }
        return text.replace(/\.(safetensors|ckpt|sft|gguf|engine|pt|bin)$/i, '');
    }

    /** List param as an array or as comma-separated text. Empty entries stay so weights keep their index. */
    metadataList(value) {
        if (Array.isArray(value)) {
            let items = [];
            for (let item of value) {
                items.push(item == null ? '' : `${item}`.trim());
            }
            return items;
        }
        if (typeof value == 'number' && !Number.isNaN(value)) {
            return [`${value}`];
        }
        if (typeof value != 'string' || !value.trim()) {
            return [];
        }
        let parts = value.includes('\n|||\n') ? value.split('\n|||\n') : value.split(',');
        let items = [];
        for (let part of parts) {
            items.push(part.trim());
        }
        return items;
    }

    /** Checkpoint and LoRA lines. Empty when the image has neither, so the block can be omitted. */
    modelSummary(metadata) {
        let params = this.imageParams(metadata);
        if (!params) {
            return '';
        }
        let lines = [];
        let model = this.shortModelName(params.model);
        if (model) {
            lines.push(`Checkpoint: ${model}`);
        }
        let loras = this.metadataList(params.loras);
        let weights = this.metadataList(params.loraweights);
        let bits = [];
        for (let i = 0; i < loras.length; i++) {
            let name = this.shortModelName(loras[i]);
            if (!name) {
                continue;
            }
            if (i < weights.length && weights[i] != '') {
                bits.push(`${name}: ${weights[i]}`);
            }
            else {
                bits.push(name);
            }
        }
        if (bits.length > 0) {
            lines.push(`LoRAs: ${bits.join(', ')}`);
        }
        return lines.join('\n');
    }

    /** Copies text. Resolves false when the async API and the textarea fallback both fail. */
    copyText(text) {
        let fallback = () => {
            try {
                let temp = document.createElement('textarea');
                temp.value = text;
                temp.setAttribute('readonly', 'readonly');
                temp.style.position = 'absolute';
                temp.style.left = '-9999px';
                document.body.appendChild(temp);
                temp.select();
                let ok = document.execCommand('copy');
                temp.remove();
                return !!ok;
            }
            catch (e) {
                return false;
            }
        };
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                let pending = navigator.clipboard.writeText(text);
                if (pending && pending.then) {
                    return pending.then(() => true, () => fallback());
                }
                return Promise.resolve(true);
            }
        }
        catch (e) {
            return Promise.resolve(fallback());
        }
        return Promise.resolve(fallback());
    }

    /** Fullscreen viewer overlay: swipe left/right = prev/next history entry, action row below. */
    openViewer(entry, index, viewerState = null) {
        let state = viewerState || {
            'previousFocus': document.activeElement instanceof HTMLElement ? document.activeElement : null,
            'background': [...document.querySelectorAll('.m-app, .m-sheet')].map(element => ({
                'element': element,
                'hadAriaHidden': element.hasAttribute('aria-hidden'),
                'ariaHidden': element.getAttribute('aria-hidden'),
                'inert': !!element.inert
            }))
        };
        for (let item of state.background) {
            item.element.setAttribute('aria-hidden', 'true');
            item.element.inert = true;
        }
        let overlay = mUI.el('div', 'm-viewer');
        overlay.tabIndex = -1;
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', 'Image viewer');
        let imgWrap = mUI.el('div', 'm-viewer-imgwrap');
        let img = document.createElement('img');
        img.src = entry.url;
        imgWrap.appendChild(img);
        overlay.appendChild(imgWrap);
        let resolved = this.resolvedPrompt(entry.metadata);
        if (resolved) {
            let prompt = mUI.el('div', 'm-viewer-prompt', resolved);
            prompt.setAttribute('aria-label', 'Resolved prompt');
            prompt.setAttribute('role', 'note');
            overlay.appendChild(prompt);
        }
        let modelText = this.modelSummary(entry.metadata);
        if (modelText) {
            let models = mUI.el('div', 'm-viewer-models', modelText);
            models.setAttribute('aria-label', 'Checkpoint and LoRAs');
            models.setAttribute('role', 'note');
            overlay.appendChild(models);
        }
        let actions = mUI.el('div', 'm-viewer-actions');
        let closed = false;
        let close = (restore = true) => {
            if (closed) {
                return;
            }
            closed = true;
            overlay.remove();
            if (!restore) {
                return;
            }
            for (let item of state.background) {
                if (item.hadAriaHidden) {
                    item.element.setAttribute('aria-hidden', item.ariaHidden);
                }
                else {
                    item.element.removeAttribute('aria-hidden');
                }
                item.element.inert = item.inert;
            }
            if (state.previousFocus && state.previousFocus.isConnected) {
                state.previousFocus.focus({ preventScroll: true });
            }
        };
        let show = (newEntry, newIndex) => {
            close(false);
            this.openViewer(newEntry, newIndex, state);
        };
        let addAction = (label, handler) => {
            let btn = mUI.el('button', 'm-viewer-action', label);
            btn.addEventListener('click', handler);
            actions.appendChild(btn);
            return btn;
        };
        /** Wraps the two actions that hit the server. Both used to be 3-argument genericRequest calls, which
         * meant a refused star or delete went to the global error path while this sheet sat there looking
         * exactly as it had before the press - no pending state to undo, no message beside the control, and
         * nothing stopping a second press firing the same call again. */
        let serverAction = (btn, label, route, args, onSuccess) => {
            if (btn.disabled) {
                return;
            }
            btn.disabled = true;
            btn.textContent = `${label}...`;
            genericRequest(route, args, data => {
                onSuccess(data);
            }, 0, error => {
                btn.disabled = false;
                btn.textContent = label;
                mUI.warn(`${label} failed: ${error}`);
            });
        };
        addAction('Reuse Params', () => {
            // Same contract as Reset Params: applyMetadata rewrites the prompt boxes via render() without
            // an 'input' event, so clear any leftover autocomplete chips first.
            if (typeof mAutoComplete != 'undefined') {
                mAutoComplete.hide();
            }
            if (entry.metadata && mState.applyMetadata(entry.metadata)) {
                close();
                location.hash = 'create';
            }
            else {
                mUI.warn('No readable parameters on this image.');
            }
        });
        addAction('Copy Prompt', () => {
            let text = this.userPrompt(entry.metadata);
            if (!text) {
                mUI.warn('No prompt on this image.');
                return;
            }
            if (typeof mAutoComplete != 'undefined') {
                mAutoComplete.hide();
            }
            if (mState.setParam) {
                mState.setParam('prompt', text);
            }
            else {
                mState.params['prompt'] = text;
            }
            mState.changed();
            let finish = (copied) => {
                if (copied) {
                    mUI.note('Prompt copied and loaded');
                }
                else {
                    mUI.warn('Prompt loaded (clipboard blocked)');
                }
                close();
                location.hash = 'create';
            };
            this.copyText(text).then(finish, () => finish(false));
        });
        addAction('Prompt Img', () => {
            let attached = this.promptPathEntry(entry.fullsrc || entry.url);
            if (attached) {
                mState.promptImages.push(attached);
                mState.changed();
                close();
                location.hash = 'create';
            }
            else {
                mUI.warn('Could not attach unsaved image.');
            }
        });
        if (typeof mControlNet != 'undefined' && mControlNet.isAnima(mState.mergedParams())) {
            addAction('Control Image', () => {
                let attached = this.promptPathEntry(entry.fullsrc || entry.url);
                if (!attached) {
                    mUI.warn('Image unavailable.');
                    return;
                }
                mState.control.image = attached;
                if (mState.control.selection == 'off') {
                    mState.control.selection = 'pose';
                }
                mState.changed();
                close();
                location.hash = 'create';
            });
        }
        let starLabel = entry.fullsrc && entry.fullsrc.startsWith('Starred/') ? 'Unstar' : 'Star';
        let starButton = addAction(starLabel, () => {
            if (!entry.fullsrc) {
                mUI.warn('Unsaved images cannot be starred.');
                return;
            }
            serverAction(starButton, starLabel, 'ToggleImageStarred', { 'path': entry.fullsrc }, () => {
                this.dirty = true;
                close();
                this.refresh();
            });
        });
        let deleteButton = addAction('Delete', () => {
            if (!entry.fullsrc) {
                mUI.warn('Could not delete unsaved image.');
                return;
            }
            mUI.confirm('Delete this image?', () => {
                serverAction(deleteButton, 'Delete', 'DeleteImage', { 'path': entry.fullsrc }, () => {
                    this.dirty = true;
                    // The Create tab's preview holds its own tile for this file; tell it, or the image lingers
                    // there after it is gone from disk and from this grid.
                    mCreate.forgetImage(entry.fullsrc);
                    close();
                    this.refresh();
                });
            });
        });
        deleteButton.classList.add('m-danger');
        addAction('Close', close);
        overlay.appendChild(actions);
        overlay.addEventListener('keydown', e => {
            if (e.key == 'Escape') {
                e.preventDefault();
                close();
                return;
            }
            if (e.key == 'ArrowLeft' && index != null && index > 0) {
                e.preventDefault();
                show(this.entries[index - 1], index - 1);
                return;
            }
            if (e.key == 'ArrowRight' && index != null && index + 1 < this.entries.length) {
                e.preventDefault();
                show(this.entries[index + 1], index + 1);
                return;
            }
            if (e.key != 'Tab') {
                return;
            }
            let buttons = [...actions.querySelectorAll('button:not([disabled])')];
            if (buttons.length == 0) {
                e.preventDefault();
                overlay.focus({ preventScroll: true });
                return;
            }
            let first = buttons[0];
            let last = buttons[buttons.length - 1];
            if (e.shiftKey && (document.activeElement == overlay || document.activeElement == first)) {
                e.preventDefault();
                last.focus();
            }
            else if (!e.shiftKey && (document.activeElement == overlay || document.activeElement == last)) {
                e.preventDefault();
                first.focus();
            }
        });
        let startX = -1;
        let startY = -1;
        imgWrap.addEventListener('touchstart', (e) => {
            if (e.touches.length == 1) {
                startX = e.touches.item(0).clientX;
                startY = e.touches.item(0).clientY;
            }
            else {
                // Second finger down: this is a pinch, not a swipe. The single-touch check on touchstart alone
                // was not enough - a gesture that BEGAN with one finger had already recorded startX, so
                // spreading to a two-finger zoom and releasing still navigated away from the image being
                // zoomed. Disarming here is what makes the guard hold for the whole gesture.
                startX = -1;
                startY = -1;
            }
        }, { passive: true });
        imgWrap.addEventListener('touchcancel', () => {
            startX = -1;
            startY = -1;
        });
        imgWrap.addEventListener('touchend', (e) => {
            if (startX == -1 || index == null) {
                return;
            }
            let delta = e.changedTouches.item(0).clientX - startX;
            let deltaY = e.changedTouches.item(0).clientY - startY;
            startX = -1;
            startY = -1;
            // Axis lock: a diagonal drag (or a vertical one that drifted sideways past the threshold) should
            // not count as a horizontal swipe. Requiring horizontal travel to exceed vertical is what makes
            // this a swipe rather than "any gesture that happened to move 60px sideways".
            if (Math.abs(delta) > Math.abs(deltaY) && Math.abs(delta) > 60) {
                let next = delta < 0 ? index + 1 : index - 1;
                if (next >= 0 && next < this.entries.length) {
                    show(this.entries[next], next);
                }
            }
        });
        imgWrap.addEventListener('click', (e) => {
            if (e.target == imgWrap) {
                close();
            }
        });
        document.body.appendChild(overlay);
        requestAnimationFrame(() => {
            if (overlay.isConnected) {
                actions.querySelector('button').focus({ preventScroll: true });
            }
        });
    }
}

mImages = new MImages();
