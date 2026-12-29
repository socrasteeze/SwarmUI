
class GridGenClass {

    mainDiv = null;
    axisDiv = null;
    settingsDiv = null;
    lastAxisId = 0;
    popover = null;
    popoverInput = null;
    appendAt = null;
    searchRevision = 0;
    loraCompatLookup = null;
    /** Bulk LoRA additions above this count need confirmation. */
    loraBulkLimit = 100;
    excludedParams = ['images', 'batchsize', 'refinersavebeforerefine'];
    inputFilesCache = null;
    secondLoraAxes = { loras: 'LoRAs 2', loraweights: 'LoRAs 2 Weights', lorasectionconfinement: 'LoRAs 2 Section' };

    /** Resolve virtual second-picker axis IDs to their real parameter IDs. */
    realAxisMode(mode) {
        let base = mode.slice(0, -1);
        return mode.endsWith('2') && Object.hasOwn(this.secondLoraAxes, base) ? base : mode;
    }

    fillSelectorOptions(selector) {
        selector.add(new Option('', '', true, true));
        let opts = [...gen_param_types];
        opts.sort((a, b) => {
            if (a.id == 'model') {
                return -1;
            }
            if (b.id == 'model') {
                return 1;
            }
            if (a.id == 'prompt') {
                return -1;
            }
            if (b.id == 'prompt') {
                return 1;
            }
            if (a.id.startsWith('gridgen') && !b.id.startsWith('gridgen')) {
                return -1;
            }
            if (!a.id.startsWith('gridgen') && b.id.startsWith('gridgen')) {
                return 1;
            }
            if (!a.visible && b.visible) {
                return 1;
            }
            if (a.visible && !b.visible) {
                return -1;
            }
            if (isParamAdvanced(a) && !isParamAdvanced(b)) {
                return 1;
            }
            if (!isParamAdvanced(a) && isParamAdvanced(b)) {
                return -1;
            }
            if (a.group == b.group) {
                return a.priority - b.priority;
            }
            let aPrio = a.group ? a.group.priority : a.priority;
            let bPrio = b.group ? b.group.priority : b.priority;
            return aPrio - bPrio;

        });
        for (let option of opts) {
            if (!option.extra_hidden && !this.excludedParams.includes(option.id)) {
                selector.add(new Option(option.name, option.id));
                if (Object.hasOwn(this.secondLoraAxes, option.id)) {
                    selector.add(new Option(this.secondLoraAxes[option.id], option.id + '2'));
                }
            }
        }
    }

    rebuildAxes() {
        if (!this.axisDiv) {
            return;
        }
        for (let selector of this.axisDiv.getElementsByClassName('grid-gen-selector')) {
            let curVal = selector.value;
            selector.innerHTML = '';
            this.fillSelectorOptions(selector);
            selector.value = curVal;
        }
    }

    /** Compare picker values and favorites using the same model path rules. */
    modelKey(name) {
        return name.trim().replace(/\.(safetensors|ckpt|sft|gguf|engine|pth|pt|bin)$/i, '').replaceAll('\\', '/').toLowerCase();
    }

    /** Confirms large additions after the picker excludes already-selected LoRAs. */
    confirmLoraAddition(count) {
        return count <= this.loraBulkLimit || window.confirm(`Add ${count} LoRAs to this axis?`);
    }

    /** Count every member of a stack, including skipped choices, on other LoRA pickers. */
    otherLoraKeys(input) {
        let used = new Set();
        for (let axis of this.listAxes()) {
            let selector = axis.getElementsByClassName('grid-gen-selector')[0];
            let box = axis.getElementsByClassName('grid-gen-axis-input')[0];
            if (box != input && this.realAxisMode(selector.value) == 'loras') {
                for (let value of box.innerText.split(/,|\|\|/)) {
                    used.add(this.modelKey(value.trim().replace(/^SKIP:/, '')));
                }
            }
        }
        return used;
    }

    /** Use the main checkpoint to enable filtering, and the Classic browser's accepted classes to filter. */
    getLoraSearchCompat() {
        let { modelSelector, curModel, curCompatClass } = currentModelHelper;
        if (!modelSelector.value || !curModel || !curCompatClass || curCompatClass == 'unknown'
            || !Object.hasOwn(modelsHelpers.compatClasses, curCompatClass)
            || cleanModelName(modelSelector.value) != cleanModelName(curModel)) {
            return '';
        }
        return getAcceptedModelCompatClasses().join(',');
    }

    /** Keep only names and preview URLs from the browser's paged LoRA inventory. */
    getLoraPreviews(compat) {
        let lookup = this.loraCompatLookup;
        if (lookup?.compat == compat && lookup.models == modelsHelpers.models) {
            return lookup.result;
        }
        lookup = { compat, models: modelsHelpers.models };
        this.loraCompatLookup = lookup;
        lookup.result = new Promise(resolve => {
            let previews = new Map();
            let fail = () => {
                if (this.loraCompatLookup == lookup) {
                    this.loraCompatLookup = null;
                }
                resolve(null);
            };
            let loadPage = (offset, search) => {
                genericRequest('ListModels', { path: '', depth: 20, subtype: 'LoRA', compat, offset, search }, data => {
                    let returned = data.returned ?? data.files.length;
                    let next = offset + returned;
                    if (next < data.total && !returned) {
                        fail();
                        return;
                    }
                    for (let file of data.files) {
                        previews.set(file.name, file.preview_image);
                    }
                    if (next < data.total) {
                        loadPage(next, search);
                    }
                    else if (!search && data.depth_limited) {
                        // A nonempty search crosses the depth limit. Every deeper path contains '/'.
                        loadPage(0, '/');
                    }
                    else {
                        resolve(previews);
                    }
                }, 0, fail, 15000);
            };
            loadPage(0, '');
        });
        return lookup.result;
    }

    /** Decorate existing rows without replacing a keyboard selection or inserting placeholder art. */
    addLoraPreviews(popover, previews) {
        for (let button of [...popover.getElementsByClassName('grid-gen-lora-row')]) {
            let url = previews.get(button.textContent);
            if (!url || /(?:^|\/)(?:model_placeholder|legacy_ckpt)\.jpg(?:\?|$)/i.test(url)) {
                continue;
            }
            let thumb = document.createElement('img');
            thumb.className = 'grid-gen-lora-thumb';
            thumb.alt = '';
            thumb.loading = 'lazy';
            thumb.decoding = 'async';
            thumb.addEventListener('error', () => thumb.remove());
            thumb.src = url;
            button.prepend(thumb);
        }
    }

    /** Cancel pending compatibility lookups as well as the visible picker. */
    closeSearchPopover() {
        this.searchRevision++;
        this.popoverInput = null;
        this.appendAt = null;
        if (this.popover) {
            this.popover.remove();
            this.popover = null;
        }
    }

    /** Keep the search popover aligned with the visible part of its input. */
    positionSearchPopover() {
        if (this.popover?.dataset.visible != 'true') {
            return;
        }
        let input = this.popoverInput;
        if (!input?.isConnected || getComputedStyle(input).visibility != 'visible') {
            this.closeSearchPopover();
            return;
        }
        let rect = input.getBoundingClientRect();
        let viewportWidth = document.documentElement.clientWidth;
        let viewportHeight = document.documentElement.clientHeight;
        let left = Math.max(0, rect.left);
        let width = Math.min(rect.right, viewportWidth) - left;
        if (width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= viewportHeight) {
            this.closeSearchPopover();
            return;
        }
        this.popover.style.width = `${width}px`;
        this.popover.style.left = `${left}px`;
        let height = this.popover.getBoundingClientRect().height;
        let top = rect.bottom + 6;
        if (top + height > viewportHeight) {
            top = rect.top - height - 6;
        }
        this.popover.style.top = `${Math.max(0, Math.min(top, viewportHeight - height))}px`;
    }

    /** Keep one set of rows and previews alive while the user adds matching values. */
    showSearchResults(names, hint, previews, mode, modelSubtype, separator, insert) {
        let input = this.popoverInput;
        let isPicker = mode.id == 'loras';
        let key = modelSubtype ? this.modelKey : name => name.trim();
        let excluded = isPicker ? this.otherLoraKeys(input) : new Set();
        let starred = modelSubtype && typeof starredModels != 'undefined' ? starredModels?.[modelSubtype] : null;
        let stars = new Set((starred ?? []).map(key));
        let favorites = [];
        let others = [];
        for (let name of names) {
            let id = key(name);
            if (!id || excluded.has(id)) {
                continue;
            }
            excluded.add(id);
            let button = createDiv(null, 'sui_popover_model_button');
            button.innerText = name;
            button.title = name;
            if (mode.subtype == 'LoRA') {
                button.classList.add('grid-gen-lora-row');
            }
            let row = { name, id, button, added: false };
            button.addEventListener('click', () => add([row]));
            (stars.has(id) ? favorites : others).push(row);
        }
        let rows = favorites.concat(others);
        if (!rows.length && !hint) {
            return;
        }
        // Own visibility locally. Registering with showPopover would dismiss on captured row and input clicks.
        let popover = createDiv('popover_grid_search', 'sui-popover sui-popover-visible sui_popover_model sui_popover_scrollable');
        this.popover = popover;
        popover.dataset.visible = 'true';
        popover.addEventListener('mousedown', e => e.preventDefault());
        if (hint) {
            let row = document.createElement('small');
            row.setAttribute('role', 'status');
            row.innerText = hint;
            popover.appendChild(row);
        }
        for (let row of rows) {
            popover.appendChild(row.button);
        }
        let add = choices => {
            let taken = isPicker ? this.otherLoraKeys(input) : new Set();
            let additions = choices.filter(row => !row.added && !taken.has(row.id));
            if (!additions.length || (isPicker && !this.confirmLoraAddition(additions.length))) {
                return;
            }
            insert(additions.map(row => row.name));
            refresh(additions.at(-1), taken);
            this.positionSearchPopover();
            this.scrollSearchSelection();
        };
        let header = (label, choices) => {
            let button = createDiv(null, 'sui_popover_model_button_add_all sui_popover_model_button');
            button.innerText = label;
            button.addEventListener('click', () => add(choices));
            popover.prepend(button);
        };
        // An exact match under the caret can itself be replaced. Recheck the committed text.
        let refresh = (last, taken) => {
            let used = new Set(input.innerText.split(isPicker ? /,|\|\|/ : separator)
                .map(value => key(value.trim().replace(/^SKIP:\s*/, ''))));
            let available = [];
            if (taken?.size) {
                rows = rows.filter(row => {
                    if (taken.has(row.id)) {
                        row.button.remove();
                        return false;
                    }
                    return true;
                });
            }
            for (let row of rows) {
                let added = used.has(row.id);
                if (added != row.added) {
                    row.added = added;
                    row.button.classList.toggle('grid-gen-added', added);
                    row.button.setAttribute('aria-disabled', added);
                }
                if (!added) {
                    available.push(row);
                }
            }
            popover.querySelector('.sui_popover_model_button_selected')?.classList.remove('sui_popover_model_button_selected');
            for (let button of popover.querySelectorAll('.sui_popover_model_button_add_all')) {
                button.remove();
            }
            let remaining = available.filter(row => stars.has(row.id));
            if (remaining.length) {
                header(`(Add All Favorites: ${remaining.length})`, remaining);
            }
            if (available.length > 1) {
                header('(Add All)', available);
            }
            let selected = last ? last.button.nextElementSibling : popover.querySelector('.sui_popover_model_button_add_all');
            while (selected?.classList.contains('grid-gen-added')) {
                selected = selected.nextElementSibling;
            }
            selected ??= (available[0] ?? last ?? rows[0])?.button;
            selected?.classList.add('sui_popover_model_button_selected');
        };
        refresh();
        if (previews) {
            this.addLoraPreviews(popover, previews);
        }
        document.body.appendChild(popover);
        this.positionSearchPopover();
    }

    /** Keep keyboard focus visible after navigation or a change to the bulk rows. */
    scrollSearchSelection() {
        let selected = this.popover?.querySelector('.sui_popover_model_button_selected');
        if (!selected) {
            return;
        }
        if (selected.offsetTop + selected.offsetHeight > this.popover.scrollTop + this.popover.clientHeight) {
            this.popover.scrollTop = selected.offsetTop + selected.offsetHeight - this.popover.clientHeight + 6;
        }
        else if (selected.offsetTop < this.popover.scrollTop) {
            this.popover.scrollTop = selected.offsetTop;
        }
    }

    addAxis() {
        let id = this.lastAxisId++;
        let wrapper = createDiv(null, 'grid-gen-axis-wrapper');
        let axisTypeSelector = document.createElement('select');
        axisTypeSelector.className = 'grid-gen-selector';
        axisTypeSelector.id = `grid-gen-axis-type-${id}`;
        this.fillSelectorOptions(axisTypeSelector);
        let inputBox = document.createElement('div');
        inputBox.className = 'grid-gen-axis-input';
        inputBox.id = `grid-gen-axis-input-${id}`;
        let mode = null;
        let getFillable = () => {
            if (!mode) {
                return null;
            }
            if (mode.type == 'model' || mode.subtype in coreModelMap) {
                return (coreModelMap[mode.subtype || 'Stable-Diffusion'] ?? mode.values ?? []).filter(m => m != '(None)');
            }
            if (mode.type == 'image' || mode.type == 'image_list') {
                return this.inputFilesCache.filter(f => !isAudioExt(f));
            }
            if (mode.type == 'video' || mode.type == 'video_list') {
                return this.inputFilesCache.filter(f => isVideoExt(f));
            }
            if (mode.type == 'audio' || mode.type == 'audio_list') {
                return this.inputFilesCache.filter(f => isAudioExt(f));
            }
            if (mode.values) {
                return mode.values;
            }
            else if (mode.type == 'boolean') {
                return ['true', 'false'];
            }
            else if (mode.examples) {
                return mode.examples;
            }
            return null;
        }
        /** Paints validation hints and value chips on normal-sized axes. */
        let renderValues = (parts, separator) => {
            let html = '';
            for (let i in parts) {
                let title = '';
                let clazz = 'grid-gen-axis-input-value';
                let cleanPart = parts[i].trim();
                if (cleanPart.startsWith('SKIP:')) {
                    clazz += ' grid-gen-axis-input-value-skipped';
                    title += "(This value is skipped)";
                }
                else if (mode) {
                    cleanPart = cleanPart.toLowerCase();
                    if (mode.values || mode.type == 'model' || mode.type == 'boolean') {
                        let searchRank = createTextSearch(cleanPart);
                        let matched = getFillable().filter(f => searchRank(f) >= 0);
                        if (matched.length == 0) {
                            title += "This value does not appear in the available value set. Are you sure it's correct?";
                            clazz += ' grid-gen-axis-input-value-invalid';
                        }
                        else if (matched.length == 1) {
                            title += `Perfect match: ${matched[0]}`;
                        }
                        else {
                            let firstMatch = matched.filter(f => f.toLowerCase().startsWith(cleanPart));
                            if (firstMatch.length == 1) {
                                title += `StartsWith match: ${firstMatch[0]}`;
                            }
                            else {
                                let exactMatch = matched.filter(f => f.toLowerCase() == cleanPart);
                                if (exactMatch.length == 1) {
                                    title += `Exact match: ${exactMatch[0]}`;
                                }
                                else {
                                    title += `Multiple possible matches: ${matched.join(' || ')}`;
                                }
                            }
                        }
                    }
                    else if (['integer', 'decimal'].includes(mode.type) && ['..', '...', '....'].includes(cleanPart)) {
                    }
                    else if (mode.type == 'integer') {
                        let ival = parseInt(cleanPart);
                        if (isNaN(ival) || cleanPart.includes('.')) {
                            title += "This value is not a valid integer number.";
                            clazz += ' grid-gen-axis-input-value-invalid';
                        }
                        else if (ival < mode.min || ival > mode.max) {
                            title += `The value ${ival} is outside the range of ${mode.min} to ${mode.max}`;
                            clazz += ' grid-gen-axis-input-value-invalid';
                        }
                    }
                    else if (mode.type == 'decimal') {
                        let fval = parseFloat(cleanPart);
                        if (isNaN(fval)) {
                            title += "This value is not a valid decimal number.";
                            clazz += ' grid-gen-axis-input-value-invalid';
                        }
                        else if (fval < mode.min || fval > mode.max) {
                            title += `The value ${fval} is outside the range of ${mode.min} to ${mode.max}`;
                            clazz += ' grid-gen-axis-input-value-invalid';
                        }
                    }
                }
                html += `<span class="${clazz}" title="${escapeHtmlNoBr(title)}">${escapeHtmlNoBr(parts[i])}</span>` + (i == parts.length - 1 ? '' : `<span class="grid-gen-axis-input-separator">${separator}</span>`);
            }
            inputBox.innerHTML = html;
        };
        let largeLoraInput = false;
        let updateInput = (showSuggestions = true) => {
            let lastSelection = getCurrentCursorPosition(inputBox.id);
            let text = inputBox.innerText;
            let separator = text.includes('||') ? '||' : ',';
            let parts = text.split(separator);
            largeLoraInput = mode?.id == 'loras'
                && (separator == ',' ? parts.length : text.split(/,|\|\|/).length) > this.loraBulkLimit;
            if (largeLoraInput) {
                // Native contenteditable deletion is slow across thousands of styled value nodes.
                inputBox.textContent = text;
            }
            else {
                renderValues(parts, separator);
            }
            if (lastSelection != -1) {
                let searchable = showSuggestions ? getFillable() : null;
                if (searchable) {
                    this.closeSearchPopover();
                    this.popoverInput = inputBox;
                    let revision = this.searchRevision;
                    let isLora = mode.subtype == 'LoRA';
                    let modelSubtype = isLora || mode.type == 'model' || mode.subtype in coreModelMap
                        ? mode.subtype || 'Stable-Diffusion' : null;
                    // In pipe mode a comma can separate members of a single LoRA stack.
                    let tokenSeparator = mode.id == 'loras' ? /,|\|\|/ : separator;
                    let before = text.slice(0, lastSelection);
                    let after = text.slice(lastSelection);
                    let start = before.length - before.split(tokenSeparator).pop().length;
                    let end = lastSelection + after.split(tokenSeparator)[0].length;
                    let areaPre = text.slice(0, start);
                    let areaPost = text.slice(end);
                    let query = text.slice(start, end).trim();
                    let skipPrefix = query.startsWith('SKIP:') ? 'SKIP: ' : '';
                    if (skipPrefix) {
                        query = query.substring('SKIP:'.length).trim();
                    }
                    let joiner = separator == '||' ? ' || ' : ', ';
                    // Only committed values go into the editable text. The rows retain the original query.
                    let insert = values => {
                        let prefix = areaPre ? areaPre.trimEnd() + ' ' : '';
                        let replacement = values.map(value => skipPrefix + value).join(joiner);
                        let committed = prefix + replacement;
                        inputBox.innerText = committed + areaPost;
                        this.appendAt = committed.length;
                        areaPre = committed + joiner;
                        setSelectionRange(inputBox, committed.length, committed.length);
                        updateInput(false);
                    };
                    // rankTextSearch also accepts interior substrings. A folder query must start at the root.
                    let matches = names => {
                        if (modelSubtype) {
                            let path = query.replaceAll('\\', '/').toLowerCase();
                            if (path.endsWith('/')) {
                                return names.filter(name => name.replaceAll('\\', '/').toLowerCase().startsWith(path));
                            }
                            return rankTextSearch(names, path, name => name.replaceAll('\\', '/'));
                        }
                        return rankTextSearch(names, query);
                    };
                    let render = (names, hint = '', previews = null) => {
                        this.showSearchResults(names, hint, previews, mode, modelSubtype, separator, insert);
                    };
                    let compat = isLora ? this.getLoraSearchCompat() : '';
                    if (compat) {
                        let models = modelsHelpers.models;
                        this.getLoraPreviews(compat).then(previews => {
                            if (revision != this.searchRevision || document.activeElement != inputBox
                                || getCurrentCursorPosition(inputBox.id) != lastSelection
                                || models != modelsHelpers.models || compat != this.getLoraSearchCompat()) {
                                return;
                            }
                            if (!previews) {
                                render([], 'Could not load compatible LoRAs');
                                return;
                            }
                            let compatible = searchable.filter(name => previews.has(name));
                            let possible = matches(compatible);
                            render(possible, query && !possible.length ? 'No compatible LoRAs' : '', previews);
                        });
                    }
                    else {
                        render(matches(searchable));
                        // Without a known checkpoint, names are usable before the previews arrive.
                        if (isLora && this.popover) {
                            let popover = this.popover;
                            this.getLoraPreviews('').then(previews => {
                                if (previews && this.popover == popover && revision == this.searchRevision) {
                                    this.addLoraPreviews(popover, previews);
                                }
                            });
                        }
                    }
                }
                setSelectionRange(inputBox, lastSelection, lastSelection);
            }
        };
        inputBox.addEventListener('keydown', e => {
            let active = this.popoverInput == inputBox;
            let selected = active ? this.popover?.querySelector('.sui_popover_model_button_selected') : null;
            if (e.key == 'Escape' && active) {
                this.closeSearchPopover();
            }
            else if ((e.key == 'Tab' || (e.key == 'Enter' && !e.shiftKey)) && selected) {
                selected.click();
            }
            else if (e.key == 'ArrowDown' && selected) {
                let possible = [...this.popover.getElementsByClassName('sui_popover_model_button')];
                let selectedIndex = possible.findIndex(e => e.classList.contains('sui_popover_model_button_selected'));
                possible[selectedIndex].classList.remove('sui_popover_model_button_selected');
                possible[(selectedIndex + 1) % possible.length].classList.add('sui_popover_model_button_selected');
                this.scrollSearchSelection();
            }
            else if (e.key == 'ArrowUp' && selected) {
                let possible = [...this.popover.getElementsByClassName('sui_popover_model_button')];
                let selectedIndex = possible.findIndex(e => e.classList.contains('sui_popover_model_button_selected'));
                possible[selectedIndex].classList.remove('sui_popover_model_button_selected');
                possible[(selectedIndex + possible.length - 1) % possible.length].classList.add('sui_popover_model_button_selected');
                this.scrollSearchSelection();
            }
            else if (e.key == 'Home') {
                setSelectionRange(inputBox, 0, 0);
            }
            else if (e.key == 'End') {
                setSelectionRange(inputBox, inputBox.innerText.length, inputBox.innerText.length);
            }
            else {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            return false;
        });
        inputBox.addEventListener('blur', () => {
            if (this.popoverInput == inputBox) {
                this.closeSearchPopover();
            }
        });
        inputBox.addEventListener('input', e => {
            if (mode?.id == 'loras' && e?.inputType?.startsWith('delete') && (largeLoraInput || !inputBox.innerText.trim())) {
                if (this.popoverInput == inputBox) {
                    this.closeSearchPopover();
                }
                updateInput(false);
                return;
            }
            // Typing at the saved insertion point starts a new search without editing the last pick.
            if (this.popoverInput == inputBox && this.appendAt != null && e.inputType == 'insertText'
                && e.data && !/^[,|\s]/.test(e.data) && getCurrentCursorPosition(inputBox.id) == this.appendAt + e.data.length) {
                let text = inputBox.innerText;
                let joiner = text.includes('||') ? ' || ' : ', ';
                inputBox.innerText = text.slice(0, this.appendAt) + joiner + text.slice(this.appendAt);
                let caret = this.appendAt + joiner.length + e.data.length;
                setSelectionRange(inputBox, caret, caret);
            }
            updateInput();
        });
        inputBox.addEventListener('focus', () => {
            if (mode?.subtype == 'LoRA' && !inputBox.innerText.trim()) {
                if (getCurrentCursorPosition(inputBox.id) == -1) {
                    setSelectionRange(inputBox, 0, 0);
                }
                updateInput();
            }
        });
        inputBox.contentEditable = true;
        let fillButton = document.createElement('button');
        fillButton.style.visibility = 'hidden';
        fillButton.innerText = 'Fill';
        fillButton.className = 'basic-button grid-gen-axis-fill-button';
        fillButton.title = 'Fill with available values';
        fillButton.addEventListener('click', () => {
            let toFill = getFillable();
            if (!toFill || (mode.id == 'loras' && !this.confirmLoraAddition(toFill.length))) {
                return;
            }
            toFill = toFill.join(' || ');
            let text = inputBox.innerText.trim();
            if (!toFill.includes(',') && !text.includes('||')) {
                toFill = toFill.replaceAll(' || ', ', ');
            }
            if (text == '') {
                inputBox.innerText = toFill;
            }
            else if (text.includes(',') && toFill.includes('||')) {
                inputBox.innerText = text.replaceAll(',', ' ||') + ' || ' + toFill;
            }
            else {
                inputBox.innerText = text + (toFill.includes('||') ? ' || ' : ', ') + toFill;
            }
            updateInput();
        });
        axisTypeSelector.addEventListener('change', () => {
            let modeId = this.realAxisMode(axisTypeSelector.value);
            mode = gen_param_types.find(e => e.id == modeId);
            if (mode && (mode.values || mode.type == 'model')) {
                fillButton.innerText = 'Fill';
                fillButton.style.visibility = 'visible';
                fillButton.title = 'Fill with available values';
            }
            else if (mode && mode.type == 'boolean') {
                fillButton.innerText = 'Fill';
                fillButton.style.visibility = 'visible';
                fillButton.title = 'Fill with "true" and "false"';
            }
            else if (mode && ['image', 'video', 'audio', 'image_list', 'video_list', 'audio_list'].includes(mode.type)) {
                fillButton.innerText = 'Fill';
                fillButton.style.visibility = 'visible';
                fillButton.title = 'Fill with input files';
                if (!this.inputFilesCache) {
                    genericRequest('ListImages', {'path': 'inputs/', 'depth': 10, 'sortBy': 'Name', 'sortReverse': false}, data => {
                        this.inputFilesCache = data.files.map(f => `inputs/${f.src}`);
                        updateInput();
                    });
                }
            }
            else if (mode && mode.examples) {
                fillButton.innerText = 'Examples';
                fillButton.style.visibility = 'visible';
                fillButton.title = 'Fill with example values';
            }
            else {
                fillButton.style.visibility = 'hidden';
            }
            if (Array.from(this.axisDiv.getElementsByClassName('grid-gen-selector')).filter(e => e.value == '').length == 0) {
                this.addAxis();
            }
        });
        wrapper.appendChild(axisTypeSelector);
        wrapper.appendChild(inputBox);
        wrapper.appendChild(fillButton);
        this.axisDiv.appendChild(wrapper);
    }

    typeChanged() {
        let type = this.outputType.value;
        getRequiredElementById('grid-gen-page-config').style.display = type == 'Web Page' ? 'block' : 'none';
        localStorage.setItem('gridgen_output_type', type);
        this.updateOutputInfo();
    }

    listAxes() {
        return this.axisDiv.getElementsByClassName('grid-gen-axis-wrapper');
    }

    /** Keep virtual IDs in saveConfig. Only GridGenRun needs real modes and picker groups. */
    buildGridAxes() {
        let gridAxes = [];
        for (let axis of this.listAxes()) {
            let mode = axis.getElementsByClassName('grid-gen-selector')[0].value;
            let vals = axis.getElementsByClassName('grid-gen-axis-input')[0].innerText;
            if (mode && (vals.trim() || this.realAxisMode(mode) == mode)) {
                gridAxes.push({ mode, vals });
            }
        }
        // Older grids can repeat plain LoRA axes. Preserve their original request exactly.
        if (!gridAxes.some(axis => this.realAxisMode(axis.mode) != axis.mode)) {
            return { gridAxes };
        }
        gridAxes = gridAxes.filter(axis => axis.vals.trim() || !Object.hasOwn(this.secondLoraAxes, axis.mode));
        let related = gridAxes.filter(axis => Object.hasOwn(this.secondLoraAxes, this.realAxisMode(axis.mode)));
        let active = new Set(related.map(axis => axis.mode));
        if (active.size != related.length) {
            showError('Use each LoRA picker and control axis only once.');
            return null;
        }
        if (!active.has('loras2') && (active.has('loraweights2') || active.has('lorasectionconfinement2'))) {
            showError('Pick LoRAs 2 before adding its controls.');
            return null;
        }
        if (!active.has('loras') && (active.has('loraweights') || active.has('lorasectionconfinement'))) {
            showError('Pick LoRAs before adding its controls.');
            return null;
        }
        let grouped = active.has('loras') && active.has('loras2');
        for (let axis of related) {
            let real = this.realAxisMode(axis.mode);
            if (grouped) {
                axis.loraGroup = axis.mode == real ? 'loras' : 'loras2';
            }
            axis.mode = real;
        }
        // Classic sends even fixed selections as one-cell axes. None are pinned to the base.
        return grouped ? { gridAxes, pinnedGridLoras: 0 } : { gridAxes };
    }

    doGenerate() {
        let axes = this.buildGridAxes();
        if (!axes) {
            return;
        }
        if (!axes.gridAxes.length) {
            showError('No axes defined.');
            return;
        }
        resetBatchIfNeeded();
        let batch_id = mainGenHandler.getBatchId();
        let startTime = Date.now();
        let generatedCount = 0;
        let getOpt = (o) => getRequiredElementById('grid-gen-opt-' + o).checked;
        let type = this.outputType.value;
        this.updateOutputInfo();
        let inData = {
            'baseParams': getGenInput(),
            'outputFolderName': this.lastPath,
            'doOverwrite': getOpt('do-overwrite'),
            'fastSkip': getOpt('fast-skip'),
            'generatePage': getOpt('generate-page'),
            'publishGenMetadata': getOpt('publish-metadata'),
            'dryRun': getOpt('dry-run'),
            'weightOrder': getOpt('weight-order'),
            'outputType': type,
            'continueOnError': getOpt('continue-on-error'),
            'showOutputs': getOpt('show-outputs'),
            'randomSeedPerGen': getOpt('random-seed-per-gen'),
            'saveConfig': this.getSaveConfig(),
            ...axes
        };
        let timeLastGenHit = [Date.now()];
        let path = this.lastPath;
        let images = {};
        let discardable = {};
        makeWSRequestT2I('GridGenRun', inData, data => {
            mainGenHandler.internalHandleData(data, images, discardable, timeLastGenHit, inData.baseParams, null, null, false);
            if (data.image) {
                generatedCount++;
                let timeProgress = Math.round((Date.now() - startTime) / 1000);
                let rate = Math.round(generatedCount / timeProgress * 100) / 100;
                let message = `${rate} images per second`;
                if (rate < 1) {
                    rate = 1 / rate;
                    rate = Math.round(rate * 100) / 100;
                    message = `${rate} seconds per image`;
                }
                if (type == 'Web Page') {
                    this.outInfoBox.innerHTML = `<b>Running at ${message}</b> Output saved to <a href="${getImageOutPrefix()}/Grids/${path}/index.html" target="_blank">${getImageOutPrefix()}/Grids/<code>${path}</code></a>`;
                }
                else {
                    this.outInfoBox.innerHTML = `<b>Running at ${message}</b>`;
                }
            }
            else if (data.success) {
                if (type == 'Web Page') {
                    this.outInfoBox.innerHTML = `<b>Completed!</b> Output saved to <a href="${getImageOutPrefix()}/Grids/${path}/index.html" target="_blank">${getImageOutPrefix()}/Grids/<code>${path}</code></a>`;
                }
                else {
                    this.outInfoBox.innerHTML = `<b>Completed!</b>`;
                }
                playCompletionAudio();
            }
        });
    }

    doGenWrapper() {
        currentModelHelper.ensureCurrentModel(() => {
            if (document.getElementById('current_model').value == '') {
                showError("Cannot generate, no model selected.");
                return;
            }
            this.doGenerate();
        });
    }

    register() {
        document.addEventListener('click', e => {
            if (this.popoverInput && !this.popoverInput.contains(e.target) && !this.popover?.contains(e.target)) {
                this.closeSearchPopover();
            }
        }, true);
        window.addEventListener('resize', () => this.positionSearchPopover());
        window.addEventListener('scroll', e => {
            if (e.target != this.popover) {
                this.positionSearchPopover();
            }
        }, true);
        this.mainDiv = registerNewTool('grid_generator', 'Grid Generator', 'Generate Grid', () => this.doGenWrapper());
        this.axisDiv = createDiv('grid-gen-axis-area', 'grid-gen-axis-area');
        this.settingsDiv = createDiv('grid-gen-settings-area', 'grid-gen-settings-area');
        this.settingsDiv.innerHTML =
            `<br><label for="grid_generate_type">Output Type: </label><select id="grid_generate_type" onchange="extensionGridGen.typeChanged()"><option>Just Images</option><option>Grid Image</option><option selected>Web Page</option></select>&emsp;<button class="basic-button" onclick="extensionGridGen.saveGridConfig()">Save Grid Config</button>&emsp;<button class="basic-button" onclick="extensionGridGen.loadGridConfig()">Load Grid Config</button>
            ${modalHeader('gridgen_load_modal', 'Grid Generator: Load Config')}
                <div class="modal-body">
                    <p>Load grid config...</p>
                    <select id="grid_gen_load_config_selector">
                    </select>
                </div>
                <div class="modal-footer">
                    <button type="button" class="btn btn-danger" onclick="extensionGridGen.loadModalDelete()">Delete Grid Config</button>
                    <button type="button" class="btn btn-primary" onclick="extensionGridGen.loadModalLoadNow()">Load Grid Config</button>
                    <button type="button" class="btn btn-secondary" onclick="extensionGridGen.hideLoadModal()">Cancel</button>
                </div>
            ${modalFooter()}
            ${modalHeader('gridgen_save_modal', 'Grid Generator: Save Config')}
                <div class="modal-body">
                    <p>Save grid config...</p>
                    <input type="text" id="grid_gen_save_config_name" placeholder="Config Name..." class="auto-input-text">
                    <br><label for="grid_gen_save_is_public">Share Grid With All Users</label> <input type="checkbox" id="grid_gen_save_is_public">
                </div>
                <div class="modal-footer">
                    <button type="button" class="btn btn-primary" onclick="extensionGridGen.saveModalSaveNow()">Save Grid Config</button>
                    <button type="button" class="btn btn-secondary" onclick="extensionGridGen.hideSaveModal()">Cancel</button>
                </div>
            ${modalFooter()}
            <div id="grid-gen-info-box">...</div>
            <div id="grid-gen-page-config">
                ${makeTextInput(null, 'grid-gen-output-folder-name', '', 'Output Folder Name', 'Name of the folder to save this grid under in your History tab.\nYou can use auto-fills [date], [time], [year], [month], [day], [hour], [minute], [second]', '', 'normal', 'Output folder name...', false, true)}
            </div>
            <br>
            <div class="grid-gen-checkboxes">
                ${makeCheckboxInput(null, 'grid-gen-opt-do-overwrite', '', 'Overwrite Existing Files', 'If checked, will overwrite any already-generated images.', false, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-fast-skip', '', 'Fast Skip', 'If checked, uses faster skipping algorithm (prevents validation of skipped axes).', false, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-generate-page', '', 'Generate Page', 'If unchecked, will prevent regenerating the page for the grid.', true, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-publish-metadata', '', 'Publish Generation Metadata', 'If unchecked, will hide the image generation metadata.', true, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-dry-run', '', 'Dry Run', 'If checked, will not actually generate any images - useful to validate your grid.', false, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-weight-order', '', 'Allow Reordering', 'If checked, the grid generator will reorder processing order of axes to maximize generation speed.\nIf unchecked, will be ordered such that the topmost axis will loop first, then the next axis will advance by one and loop the axis above again, etc.', true, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-continue-on-error', '', 'Continue On Error', 'If checked, if any generations failure, those will be skipped and the grid will continue.', false, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-show-outputs', '', 'Show Outputs', 'If checked, shows the images on-page as they come in. If not checked, only the final result is shown.', true, false, true)}&emsp;
                ${makeCheckboxInput(null, 'grid-gen-opt-random-seed-per-gen', '', 'Random seed per gen', 'If checked, each generation gets its own random seed when Seed is -1, and its own random Variation Seed when that is -1. A Seed axis value, or any seed that is not -1, is left as set. Off reuses one locked seed for the whole grid.', false, false, true)}&emsp;
            </div>
            <div class="hoverable-minor-hint-text">
                When using numbered parameters, you can type for example "<code>1, 2, .., 10</code>" to automatically have the "<code>..</code>" part filled in.
                &emsp;You can prefix any value with "<code>SKIP:</code>" (in all caps) to automatically skip that value (but keep it listed in the grid).&emsp;<a href="https://github.com/mcmonkeyprojects/SwarmUI/blob/master/src/BuiltinExtensions/GridGenerator/README.md" target="_blank">Full README/docs here</a>
            </div>`;
        this.mainDiv.appendChild(this.settingsDiv);
        this.mainDiv.appendChild(this.axisDiv);
        this.outInfoBox = document.getElementById('grid-gen-info-box');
        this.outputFolder = document.getElementById('grid-gen-output-folder-name');
        this.outputType = document.getElementById('grid_generate_type');
        this.outputType.value = localStorage.getItem('gridgen_output_type') || 'Web Page';
        this.outputFolder.addEventListener('input', () => { this.typeChanged(); this.updateOutputInfo() });
        this.outputFolder.value = `grid-[date]-[time]`;
        this.updateOutputInfo();
        this.typeChanged();
        this.addAxis();
    }

    parseOutputPath() {
        let today = new Date();
        let path = this.outputFolder.value;
        function pad(n) {
            return n < 10 ? '0' + n : n;
        }
        path = path.replaceAll('[date]', `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`)
            .replaceAll('[time]', `${pad(today.getHours())}-${pad(today.getMinutes())}-${pad(today.getSeconds())}`)
            .replaceAll('[year]', `${today.getFullYear()}`)
            .replaceAll('[month]', `${pad(today.getMonth() + 1)}`)
            .replaceAll('[day]', `${pad(today.getDate())}`)
            .replaceAll('[hour]', `${pad(today.getHours())}`)
            .replaceAll('[minute]', `${pad(today.getMinutes())}`)
            .replaceAll('[second]', `${pad(today.getSeconds())}`);
        this.lastPath = path;
        return path;
    }

    updateOutputInfo() {
        this.lastPath = this.parseOutputPath();
        if (this.outputType.value == 'Web Page') {
            genericRequest('GridGenDoesExist', { 'folderName': this.lastPath }, data => {
                let prefix = data.exists ? '<span class="gridgen_warn">Output WILL OVERRIDE existing folder</span>' : 'Output will be saved to';
                this.outInfoBox.innerHTML = `${prefix} <a href="${getImageOutPrefix()}/Grids/${this.lastPath}/index.html" target="_blank">${getImageOutPrefix()}/Grids/<code>${this.lastPath}</code></a>`;
            });
        }
        else {
            this.outInfoBox.innerHTML = '...';
        }
    };

    saveGridConfig() {
        $('#gridgen_save_modal').modal('show');
    }

    loadGridConfig() {
        genericRequest('GridGenListData', {}, data => {
            let selector = document.getElementById('grid_gen_load_config_selector');
            selector.innerHTML = '';
            for (let config of data.data) {
                selector.add(new Option(config, config));
            }
            for (let config of data.history) {
                selector.add(new Option(`History - ${config}`, `history/${config}`));
            }
            $('#gridgen_load_modal').modal('show');
        });
    }

    loadModalDelete() {
        let gridName = document.getElementById('grid_gen_load_config_selector').value;
        genericRequest('GridGenDeleteData', { 'gridName': gridName }, data => {
            this.hideLoadModal();
            this.outInfoBox.innerHTML = `<b>Config deleted!</b>`;
            setTimeout(() => this.updateOutputInfo(), 5000);
        });
    }

    loadModalLoadNow() {
        let gridName = document.getElementById('grid_gen_load_config_selector').value;
        let applyData = (data) => {
            this.hideLoadModal();
            this.outputFolder.value = data.output_folder_name;
            this.outputType.value = data.output_type;
            this.typeChanged();
            for (let opt of this.settingsDiv.getElementsByClassName('grid-gen-checkboxes')[0].getElementsByTagName('input')) {
                if (data.checkboxes[opt.id] != null) {
                    opt.checked = data.checkboxes[opt.id];
                }
            }
            this.axisDiv.innerHTML = '';
            this.lastAxisId = 0;
            this.addAxis();
            for (let axis of data.axes) {
                let wrapper = this.listAxes()[this.listAxes().length - 1];
                let selector = wrapper.getElementsByClassName('grid-gen-selector')[0];
                selector.value = typeof axis.mode == 'string' && axis.mode.toLowerCase() == 'loras 2 strength' ? 'loraweights2' : axis.mode;
                triggerChangeFor(selector);
                let input = wrapper.getElementsByClassName('grid-gen-axis-input')[0];
                input.innerText = axis.values;
                triggerChangeFor(input);
            }
            this.outInfoBox.innerHTML = `<b>Config loaded!</b>`;
            setTimeout(() => this.updateOutputInfo(), 5000);
        }
        if (gridName.startsWith('history/')) {
            getJsonDirect(`${getImageOutPrefix()}/Grids/${gridName.substring('history/'.length)}/swarm_save_config.json`, (_, resp) => {
                applyData(resp);
            });
        }
        else {
            genericRequest('GridGenGetData', { 'gridName': gridName }, data => applyData(data.data));
        }
    }

    getSaveConfig() {
        let axes = [];
        for (let axis of this.listAxes()) {
            let type = axis.getElementsByClassName('grid-gen-selector')[0].value;
            let input = axis.getElementsByClassName('grid-gen-axis-input')[0].innerText;
            if (type != '' && input.trim() != '') {
                axes.push({ 'mode': type, 'values': input });
            }
        }
        let checkboxes = {};
        for (let opt of this.settingsDiv.getElementsByClassName('grid-gen-checkboxes')[0].getElementsByTagName('input')) {
            checkboxes[opt.id] = opt.checked;
        }
        return {
            'axes': axes,
            'checkboxes': checkboxes,
            'output_folder_name': this.outputFolder.value,
            'output_type': this.outputType.value,
        };
    }

    saveModalSaveNow() {
        let gridName = getRequiredElementById('grid_gen_save_config_name').value;
        if (!gridName) {
            return;
        }
        let isPublic = getRequiredElementById('grid_gen_save_is_public').checked;
        let data = this.getSaveConfig();
        genericRequest('GridGenSaveData', { 'gridName': gridName, 'data': data, 'isPublic': isPublic }, data => {
            this.outInfoBox.innerHTML = `<b>Config saved!</b>`;
            setTimeout(() => this.updateOutputInfo(), 5000);
        });
        this.hideSaveModal();
    }

    hideLoadModal() {
        $('#gridgen_load_modal').modal('hide');
    }

    hideSaveModal() {
        $('#gridgen_save_modal').modal('hide');
    }
}

let extensionGridGen = new GridGenClass();

postParamBuildSteps.push(() => extensionGridGen.rebuildAxes());
sessionReadyCallbacks.push(() => {
    if (permissions.hasPermission('gridgen_generate_grids')) {
        extensionGridGen.register();
    }
});
