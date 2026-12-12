/** MobileEnhancements standalone client - Models tab.
 * Open the editor from a card, or use + to select a checkpoint or add a LoRA.
 * A local card with no real preview and no CivitAI model link in its
 * description exposes Load CivitAI preview: hash lookup, then the first still image (or a video frame)
 * saved through SaveModelPreviewImage. That writes a JPEG beside the model and updates the preview cache
 * only. It does not call EditModelMetadata, so tags and the .swarm.json sidecar stay untouched. */
class MModels {

    constructor() {
        /** Current subtype ('Stable-Diffusion' or 'LoRA'). */
        this.subtype = 'Stable-Diffusion';
        /** Current folder path within the subtype. */
        this.folder = '';
        /** True while a Load CivitAI preview run is in flight, so a second tap does not stack requests. */
        this.civitaiBusy = false;
        /** Current folder's starred-first model rows. */
        this.folderModels = [];
        /** Warning shown when ListModels reports a capped folder result that this tab cannot page. */
        this.folderIncomplete = false;
        /** Server files accumulated for the current folder, before the starred reorder. */
        this.folderServerFiles = [];
        /** Match count reported for the current folder. */
        this.folderTotal = 0;
        /** True when the current LoRA folder still has pages past folderServerFiles. */
        this.folderHasMore = false;
        /** True while renderPage is drawing a search result rather than the open folder. */
        this.showingSearch = false;
        /** Current page in either the folder or global-search result set. */
        this.page = 0;
        /** Monotonic token that invalidates stale folder listing callbacks. */
        this.folderRequestVersion = 0;
        /** Architecture selections are independent for checkpoints and LoRAs. */
        this.architectureFilters = {};
        /** Uncapped name-to-architecture index for the current subtype. */
        this.architectureMap = new Map();
        /** Prevents overlapping writes to SwarmUI's complete favorites dictionary. */
        this.favoriteBusy = false;
    }

    /** Builds the Models panel once. */
    build(panel) {
        let toggle = mUI.el('div', 'm-seg-group m-models-toggle');
        for (let [label, sub] of [['Checkpoints', 'Stable-Diffusion'], ['LoRAs', 'LoRA']]) {
            let btn = mUI.el('button', 'm-seg-button', label);
            btn.dataset.subtype = sub;
            btn.addEventListener('click', () => {
                this.subtype = sub;
                this.folder = '';
                this.page = 0;
                this.refresh();
            });
            toggle.appendChild(btn);
        }
        panel.appendChild(toggle);
        this.toggle = toggle;
        // Searches the whole subtype, not the current folder: the point is finding a model without knowing
        // which folder it is in. Reuses the Create-tab picker lists, so both surfaces match the same way.
        this.search = document.createElement('input');
        this.search.type = 'search';
        this.search.className = 'm-lora-search m-models-search';
        this.search.addEventListener('input', () => {
            // The debounce only delays the replacement search. It must not leave the old folder request
            // eligible to repaint the grid during that 150ms window.
            this.invalidateFolderRender();
            this.grid.innerHTML = '';
            this.page = 0;
            clearTimeout(this.searchTimer);
            this.searchTimer = setTimeout(() => this.refresh(), 150);
        });
        panel.appendChild(this.search);
        let architectureRow = mUI.el('div', 'm-models-sort');
        this.architectureSelect = document.createElement('select');
        this.architectureSelect.className = 'm-sort-select m-models-architecture';
        this.architectureSelect.setAttribute('aria-label', 'Architecture');
        this.architectureSelect.addEventListener('change', () => {
            this.architectureFilters[this.subtype] = this.architectureSelect.value;
            this.page = 0;
            this.refresh();
        });
        architectureRow.appendChild(this.architectureSelect);
        panel.appendChild(architectureRow);
        this.sortRow = mUI.el('div', 'm-models-sort');
        this.sortSelect = document.createElement('select');
        this.sortSelect.className = 'm-sort-select';
        this.sortSelect.setAttribute('aria-label', 'Sort models');
        for (let entry of MModels.SortModes) {
            let option = document.createElement('option');
            option.value = entry[0];
            option.textContent = entry[1];
            this.sortSelect.appendChild(option);
        }
        this.sortSelect.addEventListener('change', () => {
            this.saveSortSetting(this.sortSelect.value, this.sortReverse.classList.contains('m-selected'));
            this.page = 0;
            this.refresh();
        });
        this.sortReverse = mUI.el('button', 'm-models-sort-reverse', 'Reverse');
        this.sortReverse.type = 'button';
        this.sortReverse.addEventListener('click', () => {
            let selected = !this.sortReverse.classList.contains('m-selected');
            this.sortReverse.classList.toggle('m-selected', selected);
            this.sortReverse.setAttribute('aria-pressed', selected ? 'true' : 'false');
            this.saveSortSetting(this.sortSelect.value, selected);
            this.page = 0;
            this.refresh();
        });
        this.sortRow.appendChild(this.sortSelect);
        this.sortRow.appendChild(this.sortReverse);
        panel.appendChild(this.sortRow);
        this.breadcrumb = mUI.el('div', 'm-model-breadcrumb');
        panel.appendChild(this.breadcrumb);
        this.folderChips = mUI.el('div', 'm-folder-chips');
        panel.appendChild(this.folderChips);
        this.grid = mUI.el('div', 'm-model-grid');
        panel.appendChild(this.grid);
        this.pager = mUI.el('div', 'm-pagination');
        this.prevPage = mUI.el('button', 'm-pagination-button', 'Previous');
        this.nextPage = mUI.el('button', 'm-pagination-button', 'Next');
        this.pageStatus = mUI.el('span', 'm-pagination-status');
        this.prevPage.addEventListener('click', () => this.changePage(-1));
        this.nextPage.addEventListener('click', () => this.changePage(1));
        this.pager.appendChild(this.prevPage);
        this.pager.appendChild(this.pageStatus);
        this.pager.appendChild(this.nextPage);
        panel.appendChild(this.pager);
        this.panel = panel;
        mState.onChange(() => {
            if (this.architectureInventory != mState.models || this.architectureClasses != mState.modelClasses) {
                this.updateArchitectures();
            }
            this.updateFavoriteButtons();
        });
    }

    /** Every activation: fetch fresh (models change rarely; the call is cheap at depth 1). */
    onShow() {
        mState.refreshUserData();
        this.refresh();
    }

    /** Reflects confirmed SwarmUI favorites on the visible card buttons. */
    updateFavoriteButtons() {
        for (let button of this.grid.querySelectorAll('.m-model-favorite')) {
            let favorite = mState.isStarred(button.dataset.subtype, button.dataset.model);
            button.textContent = favorite ? '\u2605' : '\u2606';
            button.setAttribute('aria-pressed', favorite ? 'true' : 'false');
            button.setAttribute('aria-label', favorite ? 'Remove Favorite' : 'Add Favorite');
            button.title = favorite ? 'Remove favorite' : 'Add favorite';
            button.disabled = this.favoriteBusy;
        }
    }

    /** Reads the latest complete dictionary before saving through Classic's favorites API. */
    toggleFavorite(subtype, name) {
        if (this.favoriteBusy) {
            return;
        }
        let favorite = !mState.isStarred(subtype, name);
        this.favoriteBusy = true;
        this.updateFavoriteButtons();
        let fail = err => {
            this.favoriteBusy = false;
            this.updateFavoriteButtons();
            mUI.warn(`Could not save favorite: ${err || 'request failed'}`);
        };
        genericRequest('GetMyUserData', { 'includeAutocompletions': false }, data => {
            let favorites = data.starred_models || {};
            let names = (favorites[subtype] || []).filter(entry => MState.starKey(entry) != MState.starKey(name));
            if (favorite) {
                names.push(name);
            }
            if (names.length > 0) {
                favorites[subtype] = names;
            }
            else {
                delete favorites[subtype];
            }
            genericRequest('SetStarredModels', favorites, () => {
                this.favoriteBusy = false;
                mState.starredModels = favorites;
                mState.changed();
                this.updateFavoriteButtons();
                this.refresh();
            }, 0, fail);
        }, 0, fail);
    }

    /** Fetches and renders the current folder. */
    refresh() {
        this.invalidateFolderRender();
        for (let btn of this.toggle.querySelectorAll('.m-seg-button')) {
            btn.classList.toggle('m-selected', btn.dataset.subtype == this.subtype);
        }
        let isLora = this.subtype == 'LoRA';
        if (!isLora && mCreate.cancelLoraMetaScope) {
            mCreate.cancelLoraMetaScope('models-lora');
        }
        let sort = this.sortSetting();
        this.sortSelect.value = sort.mode;
        this.sortReverse.classList.toggle('m-selected', sort.reverse);
        this.sortReverse.setAttribute('aria-pressed', sort.reverse ? 'true' : 'false');
        this.search.placeholder = isLora ? 'Search LoRAs' : 'Search checkpoints';
        this.updateArchitectures();
        if (this.search.value.trim() || this.architectureFilters[this.subtype]) {
            this.breadcrumb.style.display = 'none';
            this.renderSearch();
            return;
        }
        this.breadcrumb.style.display = '';
        this.folderChips.style.display = '';
        this.grid.innerHTML = '';
        this.grid.appendChild(mUI.el('div', 'm-strip-empty', 'Loading...'));
        let version = this.folderRequestVersion;
        if (isLora && mCreate.enrichLoraFolder) {
            mCreate.enrichLoraFolder(this.folder, sort, 0, (failed, error, data) => {
                if (version != this.folderRequestVersion) {
                    return;
                }
                if (failed) {
                    mUI.warn(`Could not list models: ${error}`);
                    return;
                }
                this.applyFolderResult(data || {});
            });
            return;
        }
        genericRequest('ListModels', { 'path': this.folder, 'depth': 1, 'subtype': this.subtype, 'sortBy': sort.mode, 'allowRemote': true, 'sortReverse': sort.reverse, 'dataImages': false }, data => {
            if (version != this.folderRequestVersion) {
                return;
            }
            this.applyFolderResult(data || {});
        }, 0, err => {
            if (version != this.folderRequestVersion) {
                return;
            }
            mUI.warn(`Could not list models: ${err}`);
        });
    }

    /** Renders one folder response. LoRA pages that stop early offer Load more; other subtypes keep the cap note. */
    applyFolderResult(data) {
        this.renderFolders(data.folders || []);
        this.grid.innerHTML = '';
        this.showingSearch = false;
        this.folderServerFiles = (data.files || []).slice();
        this.folderTotal = data.total != null ? data.total : this.folderServerFiles.length;
        this.folderHasMore = this.subtype == 'LoRA' && this.folderServerFiles.length < this.folderTotal;
        // Starred first, same as the Create-tab pickers and the genpage's own browsers. The folder result
        // remains complete, then renders in pages: a favourite belongs in the first visible page even
        // when the folder has hundreds of rows.
        this.folderModels = mState.compatFirst(mState.starredFirst(this.folderServerFiles, this.subtype), this.subtype);
        this.updateArchitectures();
        if (this.folderModels.length == 0) {
            this.grid.appendChild(mUI.el('div', 'm-strip-empty', 'No models.'));
            this.pager.hidden = true;
            return;
        }
        this.folderIncomplete = data.complete === false && !this.folderHasMore;
        this.renderPage();
    }

    /** Appends the next page of the open LoRA folder. */
    loadMoreFolder() {
        if (this.folderMoreBusy || !this.folderHasMore || !mCreate.enrichLoraFolder) {
            return;
        }
        this.folderMoreBusy = true;
        let version = this.folderRequestVersion;
        let sort = this.sortSetting();
        mCreate.enrichLoraFolder(this.folder, sort, this.folderServerFiles.length, (failed, error, data) => {
            this.folderMoreBusy = false;
            if (version != this.folderRequestVersion) {
                return;
            }
            if (failed) {
                mUI.warn(`Could not list models: ${error}`);
                return;
            }
            let seen = {};
            for (let file of this.folderServerFiles) {
                seen[file.name] = true;
            }
            for (let file of ((data && data.files) || [])) {
                if (!seen[file.name]) {
                    this.folderServerFiles.push(file);
                    seen[file.name] = true;
                }
            }
            this.folderTotal = data && data.total != null ? data.total : this.folderTotal;
            this.folderHasMore = this.folderServerFiles.length < this.folderTotal;
            this.folderModels = mState.compatFirst(mState.starredFirst(this.folderServerFiles, this.subtype), this.subtype);
            this.renderPage();
        });
    }

    /** Clears folder-listing state and prevents an older request from changing the current view. */
    invalidateFolderRender() {
        this.folderRequestVersion++;
        this.folderModels = [];
        this.folderIncomplete = false;
        this.folderHasMore = false;
        this.folderServerFiles = [];
        this.pager.hidden = true;
    }

    /** Builds architecture choices from the uncapped inventory and available rich metadata. */
    updateArchitectures() {
        this.architectureInventory = mState.models;
        this.architectureClasses = mState.modelClasses;
        let architectures = new Set();
        this.architectureMap = new Map();
        for (let entry of (mState.models[this.subtype] || [])) {
            let architecture = entry[1] || '__unknown__';
            this.architectureMap.set(MState.stripModelExt(entry[0]), architecture);
            architectures.add(architecture);
        }
        let cached = this.subtype == 'LoRA' ? mCreate.loraList : mCreate.modelList;
        for (let model of [...(cached || []), ...this.folderModels]) {
            architectures.add(this.architectureOf(model));
        }
        let selected = this.architectureFilters[this.subtype] || '';
        if (selected) {
            architectures.add(selected);
        }
        let label = architecture => architecture == '__unknown__' ? 'Unknown' : (mState.modelClasses[architecture] || {}).name || architecture;
        this.architectureSelect.innerHTML = '';
        let all = document.createElement('option');
        all.value = '';
        all.textContent = 'All architectures';
        this.architectureSelect.appendChild(all);
        for (let architecture of [...architectures].sort((a, b) => label(a).localeCompare(label(b)))) {
            let option = document.createElement('option');
            option.value = architecture;
            option.textContent = label(architecture);
            this.architectureSelect.appendChild(option);
        }
        this.architectureSelect.value = selected;
    }

    /** Uses rich metadata first, then the boot inventory for LoRA rows awaiting enrichment. */
    architectureOf(model) {
        return model.architecture || this.architectureMap.get(MState.stripModelExt(model.name)) || '__unknown__';
    }

    /** Number of cards on one explicit page. */
    static PageSize = 100;

    /** Sort choices shared with Classic. */
    static SortModes = [['Name', 'Name'], ['Title', 'Title'], ['DateCreated', 'Date Created'], ['DateModified', 'Date Modified']];

    /** Reads the current subtype's Classic-compatible sort setting. */
    sortSetting() {
        let mode = 'Name';
        let reverse = false;
        try {
            let stored = localStorage.getItem(`models_${this.subtype}_sort_by`);
            if (MModels.SortModes.some(entry => entry[0] == stored)) {
                mode = stored;
            }
            reverse = localStorage.getItem(`models_${this.subtype}_sort_reverse`) == 'true';
        }
        catch (e) { /* storage can be unavailable */ }
        return { 'mode': mode, 'reverse': reverse };
    }

    /** Saves the same keys Classic reads. */
    saveSortSetting(mode, reverse) {
        try {
            localStorage.setItem(`models_${this.subtype}_sort_by`, mode);
            localStorage.setItem(`models_${this.subtype}_sort_reverse`, reverse ? 'true' : 'false');
        }
        catch (e) { /* storage can be unavailable */ }
    }

    /** Renders one complete page and updates the explicit controls. */
    renderPage(models = this.folderModels) {
        let pages = Math.max(1, Math.ceil(models.length / MModels.PageSize));
        this.page = Math.min(this.page, pages - 1);
        this.grid.innerHTML = '';
        let start = this.page * MModels.PageSize;
        let end = Math.min(start + MModels.PageSize, models.length);
        for (let i = start; i < end; i++) {
            this.grid.appendChild(this.buildCard(models[i]));
        }
        if (!this.showingSearch && this.folderHasMore) {
            let more = mUI.el('div', 'm-models-search-count m-list-count', `${this.folderServerFiles.length} of ${this.folderTotal}`);
            let button = mUI.el('button', 'm-model-plain-row', 'Load more');
            button.type = 'button';
            button.addEventListener('click', () => this.loadMoreFolder());
            more.appendChild(button);
            this.grid.appendChild(more);
        }
        else if (!this.showingSearch && this.folderIncomplete) {
            this.grid.appendChild(mUI.el('div', 'm-models-search-count m-list-count', 'Folder listing truncated.'));
        }
        this.pager.hidden = models.length <= MModels.PageSize;
        this.prevPage.disabled = this.page == 0;
        this.nextPage.disabled = this.page >= pages - 1;
        this.pageStatus.textContent = `Page ${this.page + 1} of ${pages} · ${models.length}`;
        this.pageModels = models;
        if (this.subtype == 'LoRA' && mCreate.ensureLoraMetadata) {
            let visible = [];
            for (let n = start; n < end; n++) {
                visible.push(models[n]);
            }
            mCreate.ensureLoraMetadata(visible, () => {
                if (this.subtype != 'LoRA' || !this.grid || !this.grid.isConnected) {
                    return;
                }
                mCreate.paintLoraMetadataRows(this.grid, '.m-model-card', {
                    'thumbClass': null,
                    'preferTitle': true,
                    'expandable': true,
                    'placeholderClass': 'm-model-card-placeholder',
                    'onTrigger': trigger => mCreate.insertTriggerPhrase(trigger),
                    'after': (row, model) => {
                        let civit = row.querySelector('.m-model-civitai-btn');
                        if (civit && !this.shouldOfferCivitaiPreview(model)) {
                            civit.remove();
                        }
                        let title = [model.title, model.name, model.author, model.trigger_phrase].filter(Boolean).join('\n');
                        row.title = title;
                        row.setAttribute('aria-label', title.replaceAll('\n', '. '));
                    }
                });
                this.scheduleTriggerFit();
            }, 'models-lora');
        }
    }

    /** Moves one page without issuing another request. */
    changePage(delta) {
        this.page = Math.max(0, this.page + delta);
        this.renderPage(this.pageModels || this.folderModels);
        this.sortRow.scrollIntoView({ 'block': 'start' });
    }

    /** Search results across every folder of the current subtype. The lists are loaded on first search and
     * cached on mCreate, which the pickers share; explicit pages keep every cached match reachable. */
    renderSearch() {
        this.paintSearch();
        let term = `${this.search.value || ''}`.trim();
        if (this.subtype == 'LoRA' && term && mCreate.searchLoraMetadata) {
            mCreate.searchLoraMetadata(term, () => {
                if (`${this.search.value || ''}`.trim().toLowerCase() != term.toLowerCase()) {
                    return;
                }
                this.paintSearch();
            });
        }
    }

    /** Draws the current search from the local corpus. Does not fetch. */
    paintSearch() {
        this.folderChips.style.display = 'none';
        this.grid.innerHTML = '';
        this.showingSearch = true;
        let isLora = this.subtype == 'LoRA';
        let list = isLora ? mCreate.loraList : mCreate.modelList;
        if (!list) {
            this.grid.appendChild(mUI.el('div', 'm-strip-empty', 'Loading...'));
            this.loadSearchList();
            return;
        }
        let architecture = this.architectureFilters[this.subtype];
        let sort = this.sortSetting();
        let matches = MCreate.filterModels(list, this.search.value);
        if (architecture) {
            matches = matches.filter(model => this.architectureOf(model) == architecture);
        }
        matches = MCreate.sortModels(matches, sort);
        if (MCreate.ranksNameSort(sort)) {
            matches = MCreate.rankSearchMatches(matches, this.search.value);
        }
        matches = mState.compatFirst(mState.starredFirst(matches, this.subtype), this.subtype);
        this.renderPage(matches);
        if (this.pager.hidden) {
            let count = mCreate.buildCountRow(matches.length, matches.length, isLora ? 'LoRAs' : 'checkpoints');
            count.classList.add('m-models-search-count');
            this.grid.appendChild(count);
        }
    }

    /** Loads the list the current search needs, once, then redraws if the search is still showing. */
    loadSearchList() {
        let redraw = () => {
            if (this.search.value.trim() || this.architectureFilters[this.subtype]) {
                this.refresh();
            }
        };
        if (this.subtype == 'LoRA') {
            if (this.loadingLoras) {
                return;
            }
            this.loadingLoras = true;
            // The uncapped name list is searchable immediately; titles and triggers fill in as folders land.
            mCreate.indexLoras([]);
            redraw();
            mCreate.enrichLoraMetadata(() => {
                this.loadingLoras = false;
                redraw();
            });
            return;
        }
        if (this.loadingModels) {
            return;
        }
        this.loadingModels = true;
        genericRequest('ListModels', { 'path': '', 'depth': MCreate.ListDepth, 'subtype': 'Stable-Diffusion', 'sortBy': 'Name', 'allowRemote': true, 'sortReverse': false, 'dataImages': false }, data => {
            this.loadingModels = false;
            mCreate.modelList = data.files || [];
            redraw();
        }, 0, err => {
            this.loadingModels = false;
            mUI.warn(`Could not list models: ${err}`);
        });
    }

    /** Folder chips with a back chip when nested. */
    renderFolders(folders) {
        this.folderChips.innerHTML = '';
        this.breadcrumb.innerHTML = '';
        if (this.folder != '') {
            let up = mUI.el('button', 'm-folder-chip m-folder-up', '\u2190');
            up.addEventListener('click', () => {
                this.folder = this.folder.includes('/') ? this.folder.substring(0, this.folder.lastIndexOf('/')) : '';
                this.page = 0;
                this.refresh();
            });
            this.breadcrumb.appendChild(up);
            this.breadcrumb.appendChild(mUI.el('span', 'm-folder-current', this.folder));
        }
        for (let folder of folders) {
            let chip = mUI.el('button', 'm-folder-chip', folder);
            chip.addEventListener('click', () => {
                this.folder = this.folder == '' ? folder : `${this.folder}/${folder}`;
                this.page = 0;
                this.refresh();
            });
            this.folderChips.appendChild(chip);
        }
    }

    /** SaveModelPreviewImage / ForwardMetadataRequest / GetModelHash share edit_model_metadata. Fail open before the
     * session lands (same pattern as presets/restart), so a slow boot does not hide the button forever. */
    canEditMetadata() {
        return typeof permissions == 'undefined' || !permissions.hasPermission
            || permissions.hasPermission('edit_model_metadata');
    }

    /** SwarmUI's generic model image. A card still showing this has no real preview. */
    static PlaceholderPreview = 'imgs/model_placeholder.jpg';

    /** True when preview_image is a saved or served image, not blank and not the generic placeholder. */
    hasRealPreview(model) {
        let preview = `${model.preview_image || ''}`.trim();
        if (!preview) {
            return false;
        }
        let path = preview.split('?')[0].split('#')[0].replace(/\\/g, '/');
        if (path == MModels.PlaceholderPreview || path.endsWith(`/${MModels.PlaceholderPreview}`) || path.endsWith('/model_placeholder.jpg')) {
            return false;
        }
        return true;
    }

    /** Load CivitAI preview is only for a local card that still needs an image.
     * Hidden when a real preview is already present, or when the description already holds a CivitAI model
     * link (the same link guessCivitUrl reads). A trigger phrase, title, or author does not hide it: those
     * often ship in the file, and the button only saves a preview. */
    shouldOfferCivitaiPreview(model) {
        if (model.local === false || !this.canEditMetadata()) {
            return false;
        }
        if (this.hasRealPreview(model) || this.guessCivitUrl(model)) {
            return false;
        }
        return true;
    }

    /** One model card with separate editor, quick-add, favorite, and trigger actions.
     * Checkpoints stay file-name first; LoRAs prefer the metadata title - see mUI.modelLines.
     * Local models that still need a preview get Load CivitAI preview (stopPropagation so it does not select/add). */
    buildCard(model) {
        let card = mUI.el('div', 'm-model-card');
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        if (this.subtype == 'LoRA') {
            card.dataset.loraName = model.name;
            if (mCreate.loraMetadataKnown && mCreate.loraMetadataKnown(model)) {
                card.dataset.loraMetaRev = `${model._mMetaRev || 0}`;
            }
        }
        let thumb = mUI.modelThumb(model, null);
        if (thumb) {
            card.appendChild(thumb);
        }
        else {
            let placeholder = mUI.el('div', 'm-model-card-placeholder');
            placeholder.setAttribute('role', 'img');
            placeholder.setAttribute('aria-label', 'No preview');
            card.appendChild(placeholder);
        }
        card.title = [model.title, model.name, model.author, model.trigger_phrase].filter(Boolean).join('\n');
        card.setAttribute('aria-label', card.title.replace(/\n/g, '. '));
        if (!mState.rowMatchesActive(model, this.subtype)) {
            card.classList.add('m-model-unavailable');
            card.title = `${card.title}\nIncompatible with current model`;
            card.setAttribute('aria-label', `${card.getAttribute('aria-label')}. Incompatible with current model`);
        }
        let subtype = this.subtype;
        let add = mUI.el('button', 'm-model-quick-add', '+');
        add.type = 'button';
        add.title = subtype == 'LoRA' ? 'Add LoRA' : 'Select checkpoint';
        add.setAttribute('aria-label', add.title);
        add.addEventListener('click', e => {
            e.stopPropagation();
            this.activateModel(model, subtype, card);
        });
        card.appendChild(add);
        let favorite = mState.isStarred(subtype, model.name);
        let star = mUI.el('button', 'm-model-favorite', favorite ? '\u2605' : '\u2606');
        star.type = 'button';
        star.dataset.subtype = subtype;
        star.dataset.model = model.name;
        star.setAttribute('aria-pressed', favorite ? 'true' : 'false');
        star.setAttribute('aria-label', favorite ? 'Remove Favorite' : 'Add Favorite');
        star.title = favorite ? 'Remove favorite' : 'Add favorite';
        star.disabled = this.favoriteBusy;
        star.addEventListener('click', e => {
            e.stopPropagation();
            this.toggleFavorite(subtype, model.name);
        });
        card.appendChild(star);
        card.appendChild(mUI.modelText(model, trigger => mCreate.insertTriggerPhrase(trigger), this.subtype == 'LoRA', true));
        if (this.shouldOfferCivitaiPreview(model)) {
            let civitBtn = mUI.el('button', 'm-model-civitai-btn', 'Load CivitAI preview');
            civitBtn.type = 'button';
            civitBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.openCivitaiLoad(model);
            });
            card.appendChild(civitBtn);
        }
        if (this.subtype == 'Stable-Diffusion' && mState.params['model'] == model.name) {
            card.classList.add('m-selected');
        }
        card.addEventListener('click', e => {
            if (e.target.closest('button, a, input, select, textarea')) {
                return;
            }
            this.openEditor(model, subtype);
        });
        card.addEventListener('keydown', e => {
            if (e.target == card && (e.key == 'Enter' || e.key == ' ')) {
                e.preventDefault();
                this.openEditor(model, subtype);
            }
        });
        if (card.querySelector('.m-trigger-more')) {
            this.scheduleTriggerFit();
        }
        return card;
    }

    /** Sets the checkpoint or adds the LoRA at its default weight, the former card action. */
    activateModel(model, subtype, card) {
        if (subtype == 'Stable-Diffusion') {
            if (mState.setParam) {
                mState.setParam('model', model.name);
            }
            else {
                mState.params['model'] = model.name;
            }
            mState.changed();
            mUI.note(`Model set: ${mUI.modelName(model.name)}`);
            for (let other of this.grid.querySelectorAll('.m-model-card')) {
                other.classList.remove('m-selected');
            }
            card.classList.add('m-selected');
            return;
        }
        let cur = mState.getLoras();
        if (!cur.some(l => MState.sameModel(l.name, model.name))) {
            cur.push({ 'name': model.name, 'weight': model.lora_default_weight || 1 });
            mState.setLoras(cur);
        }
        mUI.note(`LoRA added: ${mUI.modelLines(model, true).primary}`);
    }

    /** Opens the editor with a fresh, complete model description. */
    openEditor(card, subtype) {
        if (this.editorSaving) {
            mUI.note('Saving model metadata…');
            return;
        }
        let content = mUI.el('form', 'm-model-editor');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Model Editor'));
        let header = mUI.el('div', 'm-model-editor-header');
        let thumb = mUI.modelThumb({ 'preview_image': card.preview_image || MModels.PlaceholderPreview }, 'm-model-editor-thumb');
        thumb.alt = '';
        header.append(thumb, mUI.el('div', '', card.name));
        content.appendChild(header);
        let fields = mUI.el('fieldset', 'm-model-editor-fields');
        let inputs = {};
        /** Adds a labeled field to the grid or import row. */
        let field = (parent, key, label, tag = 'input', wide = false) => {
            let wrapper = mUI.el('label', `m-model-editor-field${wide ? ' m-model-editor-wide' : ''}`, label);
            let input = document.createElement(tag);
            input.name = key;
            if (tag == 'select') {
                input.setAttribute('aria-label', label);
            }
            wrapper.appendChild(input);
            parent.appendChild(wrapper);
            inputs[key] = input;
            return input;
        };
        let title = field(fields, 'title', 'Title');
        field(fields, 'author', 'Author');
        field(fields, 'trigger_phrase', 'Trigger Phrase', 'input', true);
        field(fields, 'description', 'Description', 'textarea', true).rows = 3;
        field(fields, 'usage_hint', 'Usage Hint');
        if (subtype == 'LoRA') {
            field(fields, 'lora_default_weight', 'Default LoRA Weight').inputMode = 'decimal';
        }
        field(fields, 'tags', 'Tags');
        let architecture = field(fields, 'type', 'Architecture / Compat Class', 'select');
        let imports = mUI.el('div', 'm-model-editor-import m-model-editor-wide');
        let url = field(imports, 'civitai_url', 'Civitai URL');
        url.inputMode = 'url';
        let pull = mUI.el('button', 'm-edit-cancel-button', 'Pull Metadata');
        let byHash = mUI.el('button', 'm-edit-cancel-button', 'By Hash');
        pull.type = byHash.type = 'button';
        imports.append(pull, byHash);
        let replaceLabel = mUI.el('label', 'm-model-editor-replace m-model-editor-wide');
        let replace = document.createElement('input');
        replace.type = 'checkbox';
        replaceLabel.append(replace, document.createTextNode('Use Civitai thumbnail'));
        replaceLabel.hidden = true;
        fields.append(imports, replaceLabel);
        let status = mUI.el('div', 'm-model-editor-status', 'Loading model…');
        status.setAttribute('role', 'status');
        let actions = mUI.el('div', 'm-edit-actions');
        let cancel = mUI.el('button', 'm-edit-cancel-button', 'Cancel');
        cancel.type = 'button';
        let save = mUI.el('button', 'm-edit-save-button', 'Save');
        save.type = 'submit';
        actions.append(cancel, save);
        content.append(fields, status, actions);
        let closed = false;
        let draft = card;
        let editable = false;
        let importedImage = '';
        let busy = true;
        let close = mUI.openSheet(content, () => { closed = true; });
        cancel.addEventListener('click', close);
        /** Updates controls and status together for each asynchronous request. */
        let setStatus = (message, pending = false) => {
            busy = pending;
            fields.disabled = save.disabled = busy || !editable;
            status.textContent = message;
        };
        /** Populates editable fields from DescribeModel without defaulting missing data from the tile. */
        let fill = model => {
            for (let key of ['title', 'author', 'trigger_phrase', 'description', 'usage_hint', 'tags', 'lora_default_weight']) {
                if (inputs[key]) {
                    inputs[key].value = key == 'tags' && Array.isArray(model.tags) ? model.tags.join(', ') : (model[key] ?? '');
                }
            }
            this.fillEditorArchitectures(architecture, model.architecture || '', subtype);
            url.value = this.guessCivitUrl(model);
            byHash.disabled = !model.hash && !/\.(safetensors|sft)$/i.test(model.name);
        };
        fill(card);
        setStatus('Loading model…', true);
        genericRequest('DescribeModel', { 'modelName': card.name, 'subtype': subtype }, data => {
            if (closed) {
                return;
            }
            if (!data.model) {
                setStatus('Model details unavailable.');
                return;
            }
            draft = data.model;
            editable = draft.local !== false && this.canEditMetadata();
            fill(draft);
            if (draft.preview_image) {
                thumb.src = draft.preview_image;
            }
            imports.hidden = !editable;
            setStatus(editable ? '' : 'Read-only model');
            if (editable && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
                requestAnimationFrame(() => {
                    if (!closed && document.activeElement == content.parentElement) {
                        title.focus({ preventScroll: true });
                    }
                });
            }
        }, 0, error => {
            if (!closed) {
                setStatus(error || 'Could not load model details.');
            }
        });
        /** Loads Civitai values into the draft. Preview replacement requires a separate opt-in. */
        let importMetadata = link => {
            if (closed) {
                return;
            }
            let [id, version] = this.parseCivitaiUrl(link);
            if (!id && !version) {
                setStatus('Enter a valid Civitai URL.');
                return;
            }
            setStatus('Pulling metadata…', true);
            this.fetchCivitaiMetadata(id, version, (metadata, _image, error, imageUrl) => {
                if (closed) {
                    return;
                }
                if (!metadata) {
                    setStatus(error || 'Could not pull Civitai metadata.');
                    return;
                }
                for (let key of ['title', 'author', 'trigger_phrase', 'description', 'usage_hint', 'tags']) {
                    if (metadata[`modelspec.${key}`] != null) {
                        inputs[key].value = metadata[`modelspec.${key}`];
                    }
                }
                importedImage = imageUrl || '';
                replace.checked = false;
                replaceLabel.hidden = !importedImage;
                setStatus('Metadata ready for review.');
            }, false);
        };
        pull.addEventListener('click', () => importMetadata(url.value));
        url.addEventListener('keydown', event => {
            if (event.key == 'Enter') {
                event.preventDefault();
                pull.click();
            }
        });
        byHash.addEventListener('click', () => {
            setStatus('Searching by hash…', true);
            let lookup = hash => {
                if (closed) {
                    return;
                }
                if (!hash) {
                    setStatus('Model hash unavailable.');
                    return;
                }
                this.searchCivitaiForHash(hash, link => {
                    if (closed) {
                        return;
                    }
                    if (link) {
                        url.value = link;
                        importMetadata(link);
                    }
                    else {
                        setStatus('No Civitai match for this hash.');
                    }
                });
            };
            if (draft.hash) {
                lookup(draft.hash);
            }
            else {
                genericRequest('GetModelHash', { 'modelName': draft.name, 'subtype': subtype }, data => {
                    draft.hash = data.hash;
                    lookup(data.hash);
                }, 0, error => {
                    if (!closed) {
                        setStatus(error || 'Could not get model hash.');
                    }
                });
            }
        });
        content.addEventListener('submit', event => {
            event.preventDefault();
            if (busy || !editable || closed || this.editorSaving) {
                return;
            }
            let payload = this.editorPayload(draft, subtype, inputs);
            let fail = error => {
                this.editorSaving = false;
                if (!closed) {
                    setStatus(error || 'Could not save model.');
                }
                else {
                    mUI.warn('Could not save model.');
                }
            };
            let submit = () => {
                if (closed) {
                    this.editorSaving = false;
                    return;
                }
                setStatus('Saving model…', true);
                this.saveEditorMetadata(draft, payload, () => {
                    this.editorSaving = false;
                    if (!closed) {
                        close();
                        let stars = this.grid?.querySelectorAll('.m-model-favorite') || [];
                        for (let star of stars) {
                            if (star.dataset.model == draft.name) {
                                star.closest('.m-model-card').focus({ preventScroll: true });
                                break;
                            }
                        }
                    }
                    mUI.note('Model metadata saved.');
                }, fail);
            };
            this.editorSaving = true;
            if (replace.checked && importedImage) {
                setStatus('Loading thumbnail…', true);
                genericRequest('ForwardImageRequest', { 'url': importedImage }, data => {
                    if (!data.image?.startsWith('data:image/')) {
                        fail('Civitai thumbnail unavailable.');
                        return;
                    }
                    payload.preview_image = data.image;
                    submit();
                }, 0, fail);
            }
            else {
                submit();
            }
        });
    }

    /** Offers the same subtype-compatible architecture IDs as the Classic editor. */
    fillEditorArchitectures(select, current, subtype) {
        let suffixes = subtype == 'LoRA' ? ['lora', 'lora-depth', 'lora-canny'] : ['', 'inpaint', 'tensorrt', 'depth', 'canny', 'kontext'];
        let classes = mState.modelClasses || {};
        let ids = Object.keys(classes).filter(id => suffixes.includes(id.includes('/') ? id.split('/').pop() : ''));
        if (current && !ids.includes(current)) {
            ids.push(current);
        }
        let label = id => classes[id]?.name || id;
        ids.sort((a, b) => label(a).localeCompare(label(b)));
        select.replaceChildren(new Option('Current / Unknown', ''));
        for (let id of ids) {
            select.appendChild(new Option(label(id), id));
        }
        select.value = current;
    }

    /** Builds the full metadata payload from the description and the edited fields. */
    editorPayload(model, subtype, inputs) {
        return {
            'model': model.name,
            'subtype': subtype,
            'title': inputs.title.value,
            'author': inputs.author.value,
            'type': inputs.type.value || model.architecture || '',
            'description': inputs.description.value,
            'standard_width': model.standard_width || 0,
            'standard_height': model.standard_height || 0,
            'usage_hint': inputs.usage_hint.value,
            'date': model.date ?? '',
            'license': model.license ?? '',
            'trigger_phrase': inputs.trigger_phrase.value,
            'prediction_type': model.prediction_type ?? '',
            'tags': inputs.tags.value,
            'is_negative_embedding': model.is_negative_embedding ?? false,
            'lora_default_weight': inputs.lora_default_weight?.value ?? model.lora_default_weight ?? '',
            'lora_default_confinement': model.lora_default_confinement ?? ''
        };
    }

    /** Saves via the standard endpoint, then reads back the server's normalized values. */
    saveEditorMetadata(original, payload, done, fail) {
        genericRequest('EditModelMetadata', payload, data => {
            if (!data.success) {
                fail('Could not save model.');
                return;
            }
            let finish = model => {
                this.applyEditorSave(model, payload.subtype);
                done();
            };
            let fallback = () => {
                let model = { ...original };
                for (let key of ['title', 'author', 'description', 'usage_hint', 'trigger_phrase', 'lora_default_weight']) {
                    model[key] = payload[key];
                }
                model.tags = payload.tags.split(',').map(tag => tag.trim()).filter(Boolean);
                model.architecture = payload.type;
                let modelClass = mState.modelClasses[model.architecture];
                model.class = modelClass?.name || original.class;
                model.compat_class = modelClass?.compat_class || original.compat_class;
                model.preview_image = payload.preview_image || original.preview_image;
                finish(model);
            };
            genericRequest('DescribeModel', { 'modelName': payload.model, 'subtype': payload.subtype }, result => {
                if (result.model) {
                    finish(result.model);
                }
                else {
                    fallback();
                }
            }, 0, fallback);
        }, 0, fail);
    }

    /** Updates the inventory, picker caches, and visible Models results from a confirmed save. */
    applyEditorSave(model, subtype) {
        mState.updateModelArchitecture(subtype, model.name, model.architecture || '');
        let patch = list => {
            let row = (list || []).find(entry => entry.name == model.name);
            if (row) {
                Object.assign(row, model);
                row._mSearchText = null;
            }
        };
        if (subtype == 'LoRA') {
            mCreate.mergeLoraMetadata([model]);
            for (let result of (mCreate.loraFolderCache?.values() || [])) {
                patch(result.files);
            }
        }
        else {
            patch(mCreate.modelList);
        }
        if (this.subtype == subtype && this.grid) {
            patch(this.folderServerFiles);
            patch(this.folderModels);
            patch(this.pageModels);
            this.updateArchitectures();
            if (this.showingSearch) {
                this.paintSearch();
            }
            else {
                let sorted = MCreate.sortModels(this.folderModels, this.sortSetting());
                this.folderModels = mState.compatFirst(mState.starredFirst(sorted, subtype), subtype);
                this.renderPage();
            }
        }
        mState.changed();
    }

    /** Coalesces one measurement so more appears only when the two-line clamp still hides text. */
    scheduleTriggerFit() {
        if (this.triggerFitQueued) {
            return;
        }
        this.triggerFitQueued = true;
        requestAnimationFrame(() => {
            this.triggerFitQueued = false;
            this.fitTriggerExpands();
        });
    }

    /** Reveals more on a clamped trigger that still hides text. A shortened preview keeps more. */
    fitTriggerExpands() {
        if (!this.grid) {
            return;
        }
        let rows = this.grid.querySelectorAll('.m-trigger-block');
        for (let i = 0; i < rows.length; i++) {
            let more = rows[i].querySelector('.m-trigger-more');
            let text = rows[i].querySelector('.m-trigger-chip-text');
            if (!more || !text || rows[i].classList.contains('m-trigger-open')) {
                continue;
            }
            if (more.dataset.force == '1') {
                more.hidden = false;
                continue;
            }
            if (text.clientHeight <= 0) {
                continue;
            }
            more.hidden = text.scrollHeight <= text.clientHeight + 1;
        }
    }

    /** Opens the Load CivitAI preview sheet and saves one still image for a local model card. */
    openCivitaiLoad(model) {
        if (this.civitaiBusy) {
            mUI.warn('CivitAI preview load already in progress.');
            return;
        }
        if (!this.canEditMetadata()) {
            mUI.warn('You do not have permission to edit model metadata.');
            return;
        }
        if (model.local === false) {
            mUI.warn('Remote models cannot be edited here.');
            return;
        }
        let content = mUI.el('div', 'm-model-civitai-sheet');
        content.appendChild(mUI.el('div', 'm-sheet-title', 'Load CivitAI preview'));
        content.appendChild(mUI.el('div', 'm-model-civitai-name', mUI.modelLines(model, this.subtype == 'LoRA').primary));
        let status = mUI.el('div', 'm-model-civitai-status', 'Starting...');
        content.appendChild(status);
        let actions = mUI.el('div', 'm-edit-actions');
        let closeBtn = mUI.el('button', 'm-edit-cancel-button', 'Close');
        closeBtn.type = 'button';
        actions.appendChild(closeBtn);
        content.appendChild(actions);
        let close = mUI.openSheet(content);
        closeBtn.addEventListener('click', () => close());
        let setStatus = (text) => { status.textContent = text; };
        this.civitaiBusy = true;
        this.runCivitaiLoad(model, setStatus, (ok, message) => {
            this.civitaiBusy = false;
            setStatus(message);
            if (ok) {
                mUI.note(message);
                close();
                this.refresh();
            }
            else {
                mUI.warn(message);
            }
        });
    }

    /** Hash (or description URL) -> version metadata -> first still image or video frame ->
     * SaveModelPreviewImage. setStatus updates the sheet; done(ok, message) finishes. */
    runCivitaiLoad(model, setStatus, done) {
        let subtype = this.subtype;
        let finishErr = (msg) => done(false, msg);
        let afterUrl = (civitUrl) => {
            if (!civitUrl) {
                finishErr('No CivitAI match for this model hash.');
                return;
            }
            setStatus('Loading metadata from CivitAI...');
            let [id, versId] = this.parseCivitaiUrl(civitUrl);
            if (!id && !versId) {
                finishErr('Invalid CivitAI URL.');
                return;
            }
            this.fetchCivitaiMetadata(id, versId, (metadata, img, errMsg, imageUrl) => {
                if (!metadata) {
                    finishErr(`Failed to load metadata.${errMsg ? ' ' + errMsg : ''}`);
                    return;
                }
                if (!img && !imageUrl) {
                    finishErr('No preview image on CivitAI.');
                    return;
                }
                setStatus('Saving preview...');
                this.saveCivitaiPreview(model, subtype, img, imageUrl, (ok, msg) => {
                    done(ok, msg);
                });
            });
        };
        let urlGuess = this.guessCivitUrl(model);
        if (urlGuess) {
            setStatus('Using CivitAI URL from description...');
            afterUrl(urlGuess);
            return;
        }
        let withHash = (hash) => {
            if (!hash) {
                finishErr('Could not get a hash for this model.');
                return;
            }
            model.hash = hash;
            setStatus('Searching CivitAI by hash...');
            this.searchCivitaiForHash(hash, afterUrl);
        };
        if (model.hash) {
            withHash(model.hash);
            return;
        }
        setStatus('Computing hash...');
        genericRequest('GetModelHash', { 'modelName': model.name, 'subtype': subtype }, data => {
            withHash(data.hash);
        }, 0, err => {
            finishErr(`Could not get hash: ${err || 'request failed'}`);
        });
    }

    /** Same guess Classic edit-metadata uses: first civitai.red / civitai.com models link in description. */
    guessCivitUrl(model) {
        let description = model.description || '';
        let civitUrlStartIndex = description.indexOf('<a href="https://civitai.red/models/');
        let prefixLen = '<a href="'.length;
        if (civitUrlStartIndex < 0) {
            civitUrlStartIndex = description.indexOf('<a href="https://civitai.com/models/');
        }
        if (civitUrlStartIndex < 0) {
            return '';
        }
        let start = civitUrlStartIndex + prefixLen;
        let end = description.indexOf('"', start);
        if (end < 0) {
            return '';
        }
        let civitUrl = description.substring(start, end);
        if (civitUrl.startsWith('https://civitai.com/')) {
            civitUrl = `https://civitai.red/${civitUrl.substring('https://civitai.com/'.length)}`;
        }
        if (!civitUrl.startsWith('https://civitai.red/models/')) {
            return '';
        }
        return civitUrl;
    }

    /** Hash -> civitai.red model URL, or null. Same ForwardMetadataRequest by-hash route Classic uses. */
    searchCivitaiForHash(hash, callback) {
        if (hash.startsWith('0x')) {
            hash = hash.substring(2);
        }
        hash = hash.substring(0, 12);
        genericRequest('ForwardMetadataRequest', { 'url': `https://civitai.red/api/v1/model-versions/by-hash/${hash}` }, (rawData) => {
            if (!rawData.response || rawData.response['error']) {
                callback(null);
                return;
            }
            callback(`https://civitai.red/models/${rawData.response.modelId}?modelVersionId=${rawData.response.id}`);
        }, 0, () => {
            callback(null);
        });
    }

    /** Parses model and version IDs from the same Civitai URL forms as Classic. */
    parseCivitaiUrl(url) {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return [null, null];
        }
        if (parsed.protocol != 'https:' || !['civitai.red', 'civitai.com', 'civitai.green'].includes(parsed.host)) {
            return [null, null];
        }
        let model = parsed.pathname.match(/^\/models\/(\d+)(\/|$)/);
        if (model) {
            let version = parsed.searchParams.get('modelVersionId');
            return !version || /^\d+$/.test(version) ? [model[1], version] : [null, null];
        }
        let version = parsed.pathname.match(/^\/api\/(?:v1\/model-versions|download\/models)\/(\d+)\/?$/);
        return [null, version ? version[1] : null];
    }

    /** Fetches models/{id}, picks the matching version, and returns the first still-image URL
     * (or a video-frame data URL). Does not write metadata. */
    fetchCivitaiMetadata(id, versId, callback, allowVideoPreview = true) {
        let doError = (msg) => callback(null, null, msg);
        let loadByVersOnly = () => {
            genericRequest('ForwardMetadataRequest', { 'url': `https://civitai.red/api/v1/model-versions/${versId}` }, (rawData) => {
                let vers = rawData.response;
                if (!vers || !vers.modelId) {
                    doError();
                    return;
                }
                this.fetchCivitaiMetadata(vers.modelId, versId, callback, allowVideoPreview);
            }, 0, () => doError());
        };
        if (!id && versId) {
            loadByVersOnly();
            return;
        }
        genericRequest('ForwardMetadataRequest', { 'url': `https://civitai.red/api/v1/models/${id}` }, (rawWrap) => {
            let rawData = rawWrap.response;
            if (!rawData || !rawData.modelVersions || !rawData.modelVersions.length) {
                doError();
                return;
            }
            let rawVersion = rawData.modelVersions[0];
            if (versId) {
                let matched = rawData.modelVersions.find(v => String(v.id) == String(versId));
                if (!matched) {
                    doError('Civitai version not found.');
                    return;
                }
                rawVersion = matched;
            }
            let url = versId
                ? `https://civitai.red/models/${id}?modelVersionId=${versId}`
                : `https://civitai.red/models/${id}`;
            let metadata = {
                'modelspec.title': `${rawData.name} - ${rawVersion.name}`,
                'modelspec.description': `From <a href="${url}" target="_blank">${url}</a>\n${rawVersion.description || ''}\n${rawData.description || ''}\n`,
                'modelspec.date': rawVersion.createdAt || ''
            };
            if (rawData.creator && rawData.creator.username) {
                metadata['modelspec.author'] = rawData.creator.username;
            }
            if (rawVersion.trainedWords && rawVersion.trainedWords.length) {
                metadata['modelspec.trigger_phrase'] = rawVersion.trainedWords.join('; ');
            }
            if (rawData.tags && rawData.tags.length) {
                metadata['modelspec.tags'] = rawData.tags.join(', ');
            }
            if (['Illustrious', 'Pony', 'NoobAI', 'Anima'].includes(rawVersion.baseModel)) {
                metadata['modelspec.usage_hint'] = rawVersion.baseModel;
            }
            let imgs = rawVersion.images ? rawVersion.images.filter(img => img.type == 'image') : [];
            let applyPreview = (img, imageUrl) => callback(metadata, img || '', null, imageUrl || '');
            if (imgs.length > 0) {
                applyPreview('', imgs[0].url);
                return;
            }
            let videos = rawVersion.images ? rawVersion.images.filter(img => img.type == 'video') : [];
            if (allowVideoPreview && videos.length > 0) {
                this.previewFromCivitaiVideo(videos[0].url, (frame) => applyPreview(frame, ''));
                return;
            }
            applyPreview('', '');
        }, 0, () => doError());
    }

    /** Grabs one frame from a CivitAI preview video via ForwardImageRequest (CORS-safe), matching Classic. */
    previewFromCivitaiVideo(url, done) {
        genericRequest('ForwardImageRequest', { 'url': url }, (data) => {
            if (!data.image) {
                done('');
                return;
            }
            let video = document.createElement('video');
            video.crossOrigin = 'Anonymous';
            video.preload = 'auto';
            video.onloadedmetadata = () => { video.currentTime = 0.001; };
            video.onseeked = () => {
                let canvas = document.createElement('canvas');
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                done(canvas.toDataURL());
            };
            video.onerror = () => done('');
            video.src = data.image;
        }, 0, () => done(''));
    }

    /** Writes one preview through SaveModelPreviewImage. image is a data URL (video frame); imageUrl is
     * a still image the server fetches. Never sends title, tags, or other metadata. */
    saveCivitaiPreview(model, subtype, image, imageUrl, done) {
        let payload = { 'model': model.name, 'subtype': subtype };
        if (image) {
            payload['image'] = image;
        }
        else if (imageUrl) {
            payload['url'] = imageUrl;
        }
        else {
            done(false, 'No preview image on CivitAI.');
            return;
        }
        genericRequest('SaveModelPreviewImage', payload, (data) => {
            let preview = data && data.preview_image ? data.preview_image : (image || '');
            this.patchCachedPreview(model.name, subtype, preview);
            done(true, 'CivitAI preview saved.');
        }, 0, err => {
            done(false, `Could not save preview: ${err || 'request failed'}`);
        });
    }

    /** Updates preview_image on the Create-tab picker cache. Leaves title, tags, and description alone. */
    patchCachedPreview(name, subtype, img) {
        if (!img) {
            return;
        }
        let list = subtype == 'LoRA' ? mCreate.loraList : mCreate.modelList;
        if (!list) {
            return;
        }
        let row = list.find(m => MState.sameModel(m.name, name));
        if (row) {
            row.preview_image = img;
        }
    }
}

mModels = new MModels();
