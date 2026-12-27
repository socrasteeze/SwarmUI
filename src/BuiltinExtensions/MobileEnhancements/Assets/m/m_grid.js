/** MobileEnhancements standalone client - grid builder.
 *
 * Replaces the generic axis form that used to sit behind the Generate long-press. That form was the classic
 * UI's model shrunk onto a phone: pick a parameter id from a dropdown, then type its values as comma-
 * separated text. It technically covered everything and was usable for nothing - the values that matter most
 * here are LoRA paths and sampler ids, which nobody types correctly from memory on a phone keyboard.
 *
 * This is the same GridGenRun call with a built surface instead: fixed axes, each with a picker suited
 * to its own type. Preset is the shared [Grid Gen] Presets axis (mode gridgenpresets): one selected title
 * per cell, applied on the server on top of the Create tab. The picker groups those titles by the folder
 * in front of the first slash, because the same name is saved in more than one folder. A model axis is
 * deliberately not here - a grid over that is a desk job, and the classic UI is one tap away in More.
 *
 * The axes are the four comparisons worth running from a phone, plus Sampler, which is what "scheduler"
 * usually means in practice - ER-SDE and the DPM family are samplers, and offering only the Scheduler
 * parameter would have quietly answered a different question than the one being asked. Both are here, named
 * as the server names them. */
class MGrid {

    /** The axes offered, in the order they appear. `mode` is the GridGenRun axis id, which is the cleaned
     * T2I parameter id - the server resolves it through the same table the classic UI uses.
     *
     * `separator` is '||' for LoRAs and ',' for the rest, and that is not cosmetic: GridGenCore splits an
     * axis on '||' when the string contains one and on ',' otherwise, and a LoRA axis VALUE can itself be a
     * comma-joined stack of LoRAs. Joining LoRAs with ',' would silently turn one three-LoRA stack into
     * three separate single-LoRA cells. */
    static Axes = [
        { key: 'preset', mode: 'gridgenpresets', label: 'Preset', kind: 'preset', separator: '||' },
        ...MGrid.loraGroup(''),
        ...MGrid.loraGroup('2'),
        { key: 'promptreplace', mode: 'gridgenpromptreplace', label: 'Prompt Replace', kind: 'text', separator: '||' },
        { key: 'aspectratio', mode: 'aspectratio', label: 'Aspect Ratio', kind: 'choice', separator: ',', skip: 'Custom' },
        { key: 'steps', mode: 'steps', label: 'Steps', kind: 'number', separator: ',',
            quick: ['4', '8', '16', '20', '30', '40'] },
        { key: 'cfgscale', mode: 'cfgscale', label: 'CFG Scale', kind: 'number', separator: ',',
            quick: ['1', '1.5', '2', '3.5', '5', '7'] },
        { key: 'sampler', mode: 'sampler', label: 'Sampler', kind: 'choice', separator: ',' },
        { key: 'scheduler', mode: 'scheduler', label: 'Scheduler', kind: 'choice', separator: ',' }
    ];

    /** Each picker owns its Strength and Section. Only the storage keys and labels differ. */
    static loraGroup(suffix) {
        let key = 'loras' + suffix;
        let weight = 'loraweights' + suffix;
        let section = 'loraconfinement' + suffix;
        let label = suffix ? 'LoRA ' + suffix : 'LoRA';
        return [
            { key, mode: 'loras', label: suffix ? 'LoRAs ' + suffix : 'LoRAs', kind: 'lora', separator: '||', weight, section },
            { key: weight, mode: 'loraweights', label: label + ' Strength', kind: 'number', separator: ',', needsLora: key,
                quick: ['0.25', '0.4', '0.5', '0.7', '0.8', '1', '1.25', '1.5'] },
            { key: section, mode: 'lorasectionconfinement', label: label + ' Section', kind: 'choice', separator: ',', needsLora: key }
        ];
    }

    /** Axis values. Absent means no axes. */
    static SelectedKey = 'm_client_grid_selected';

    /** 'grid' or absent. Absent is Single. */
    static ModeKey = 'm_client_grid_mode';

    /** Old contact-sheet row count. Reset still deletes it. Runs are always Auto and never read it. */
    static RowsKey = 'm_client_grid_rows';

    /** Axis keys the user left open. Sections start collapsed, so a missing key is collapsed
     * and only an opened section is stored. */
    static OpenKey = 'm_client_grid_open';

    /** Old merged-image choice. Only a loaded Classic config can now request a grid image. */
    static CompositeKey = 'm_client_grid_composite';

    /** Grid target identity. Absent means Auto. Worker IDs change when a spoke restarts. */
    static BackendKey = 'm_client_grid_backend';

    /** Per-cell seed. Absent means off, which is the default. '1' means on. */
    static RandomSeedKey = 'm_client_grid_random_seed';

    /** Values selected per axis key, saved so a second run that changes one axis does not mean rebuilding
     * all of them, and so Grid mode's Generate button has something to run after a reload. */
    constructor() {
        this.sharedControls = new Set();
        this.config = {};
        this.selected = MGrid.loadSelected(this.sharedControls, this.config);
        this.backend = MGrid.loadBackend();
        /** Grid mode: the Create tab's Generate button runs the saved axes instead of one batch. */
        this.active = MGrid.loadActive();
        /** Axis key -> true when that section was left open. Missing means collapsed. */
        this.openSections = MGrid.loadOpenSections();
        /** True when each cell should draw its own seed. Off reuses one locked seed. */
        this.randomSeedPerGen = MGrid.loadRandomSeed();
        /** The grid sheet element while it is on screen, so a reset can rebuild it in place. */
        this.sheetContent = null;
        this.sheetClose = null;
    }

    /** Drops every persisted Simple grid setting. An absent key is the default. */
    static clearStorage() {
        for (let key of [MGrid.SelectedKey, MGrid.ModeKey, MGrid.RowsKey, MGrid.OpenKey, MGrid.CompositeKey, MGrid.RandomSeedKey, MGrid.BackendKey]) {
            try {
                localStorage.removeItem(key);
            }
            catch (e) {
                /* private mode */
            }
        }
    }

    /** Saved axis values, keeping only known axes and text values. Empty on a missing or damaged entry. */
    static loadSelected(sharedControls = new Set(), config = {}) {
        try {
            let data = JSON.parse(localStorage.getItem(MGrid.SelectedKey) || '{}');
            if (data.config) {
                MGrid.readOutput(data.config, config);
            }
            let selected = {};
            for (let axis of MGrid.Axes) {
                if (Array.isArray(data[axis.key])) {
                    let values = data[axis.key].filter(v => typeof v == 'string');
                    // A saved Prompt Replace file is one string. Expand it so the chips match the cells.
                    if (axis.kind == 'text') {
                        values = MGrid.splitPromptReplace(values);
                    }
                    selected[axis.key] = values;
                }
            }
            // Before simple-9 both pickers used the same controls. Keep a varying list as one
            // sweep until either copy is edited, or reloading an old grid would square its count.
            if (selected.loras2?.length) {
                for (let key of ['loraweights', 'loraconfinement']) {
                    if (!selected[key] || Object.hasOwn(data, key + '2')) {
                        continue;
                    }
                    selected[key + '2'] = [...selected[key]];
                    if (!selected.loras?.length) {
                        delete selected[key];
                    }
                    else if (selected[key].length > 1) {
                        sharedControls.add(key);
                    }
                }
            }
            return selected;
        }
        catch (e) {
            return {};
        }
    }

    /** Stores the axis values. */
    saveSelected() {
        try {
            // Keep empty control keys so a new orphaned selection cannot look like a legacy grid on reload.
            let saved = this.selected.loras2?.length ? { loraweights2: [], loraconfinement2: [], ...this.selected } : this.selected;
            // Preserve the legacy representation of untouched shared sweeps across unrelated edits.
            for (let key of this.sharedControls) {
                delete saved[key + '2'];
            }
            localStorage.setItem(MGrid.SelectedKey, JSON.stringify({ ...saved, config: this.config }));
        }
        catch (e) {
            /* private mode / quota */
        }
    }

    /** Whether Grid mode was left on. */
    static loadActive() {
        try {
            return localStorage.getItem(MGrid.ModeKey) == 'grid';
        }
        catch (e) {
            return false;
        }
    }

    /** Turns Grid mode on or off, saves it, and repaints the Generate button. */
    setActive(active) {
        this.active = active;
        try {
            localStorage.setItem(MGrid.ModeKey, active ? 'grid' : 'single');
        }
        catch (e) {
            /* private mode / quota */
        }
        mCreate.renderGenTarget();
        mCreate.renderGenTargetRows?.();
    }

    /** Whether this session may use the given grid operation. */
    static permitted(permission = 'gridgen_generate_grids') {
        return typeof permissions == 'undefined' || !permissions.hasPermission
            || permissions.hasPermission(permission);
    }

    /** Whether Generate should run the grid: Grid mode is on and the session may use it. */
    isOn() {
        return this.active && MGrid.permitted();
    }

    /** Each control requires a selection in its own picker. */
    needsLoraAxis() {
        return !!this.loraAxisWarning();
    }

    /** Name the required picker even when neither picker has a selection yet. */
    loraAxisWarning() {
        let missing = MGrid.Axes.find(axis => axis.needsLora && this.cellCount(axis) > 0 && !this.valuesFor(axis.needsLora).length);
        if (!missing) {
            return '';
        }
        if (missing.needsLora == 'loras2') {
            return 'Pick from LoRAs 2.';
        }
        return this.valuesFor('loras2').length ? 'Pick from LoRAs.' : 'Pick a LoRA first.';
    }

    /** LoRA axes with at least one selected cell. */
    loraAxes() {
        return MGrid.Axes.filter(axis => axis.kind == 'lora' && this.cellCount(axis) > 0);
    }

    /** The axis definition for a key, or null. */
    static axis(key) {
        for (let axis of MGrid.Axes) {
            if (axis.key == key) {
                return axis;
            }
        }
        return null;
    }

    /** Cells of an axis. A lone Prompt Replace value counts as one so the readout stays "1 image",
     * but isGridAxis still does not send it. */
    cellCount(axis) {
        if (!axis) {
            return 0;
        }
        return this.cellsFor(axis).length;
    }

    /** The one cell of an axis that is not being sent, or null when it is empty or a real grid axis. */
    oneCell(key) {
        let axis = MGrid.axis(key);
        if (this.cellCount(axis) != 1 || this.isGridAxis(axis)) {
            return null;
        }
        return this.cellsFor(axis)[0];
    }

    /** Keep a single LoRA on the grid when one of its controls varies. For two pickers, send even
     * fixed controls with their varying picker so the server can use the actual width of each stack. */
    isGridAxis(axis) {
        if (axis.needsLora == 'loras2' && this.sharedControls.has(axis.key.slice(0, -1))) {
            return false;
        }
        let count = this.cellCount(axis);
        if (count != 1) {
            return count > 1;
        }
        if (axis.kind == 'lora') {
            return this.valuesFor(axis.weight).length > 1 || this.valuesFor(axis.section).length > 1;
        }
        return !!axis.needsLora && this.loraAxes().length > 1 && this.isGridAxis(MGrid.axis(axis.needsLora));
    }

    /** How many axes the payload will actually send. */
    sentAxisCount() {
        let count = 0;
        for (let axis of MGrid.Axes) {
            if (this.isGridAxis(axis)) {
                count++;
            }
        }
        return count;
    }

    /** Simple grid runs save each cell. There is no merged grid image on this sheet. */
    outputType() {
        return 'Just Images';
    }

    /** Whether the saved axes make a runnable grid. */
    isReady() {
        return this.totalImages() >= 2 && !this.needsLoraAxis();
    }

    /** Generate in Grid mode: runs the saved axes, or opens the sheet when they cannot run yet. */
    runOrOpen() {
        if (this.isReady()) {
            this.run(() => {});
        }
        else {
            this.open();
        }
    }

    /** Classic saves virtual second-picker IDs. GridGenRun uses the real mode for both pickers. */
    static configMode(axis) {
        return axis.key.endsWith('2') ? axis.mode + '2' : axis.mode;
    }

    /** Keep Classic-only settings for Save without enabling publishing or overwrites on a Simple run. */
    static readOutput(data, config) {
        config.output_folder_name = typeof data.output_folder_name == 'string' ? data.output_folder_name : 'm-grid';
        config.output_type = ['Grid Image', 'Web Page'].includes(data.output_type) ? data.output_type : 'Just Images';
        config.checkboxes = {};
        for (let [key, value] of Object.entries(data.checkboxes || {})) {
            if (key.startsWith('grid-gen-opt-') && typeof value == 'boolean') {
                config.checkboxes[key] = value;
            }
        }
    }

    /** Replace the picks only after parsing the full config. Report axes this sheet cannot represent. */
    applyConfig(data) {
        if (!Array.isArray(data?.axes)) {
            return null;
        }
        let selected = {};
        let skipped = [];
        for (let item of data.axes) {
            if (typeof item?.mode != 'string' || typeof item.values != 'string') {
                return null;
            }
            let mode = item.mode.toLowerCase().replace(/\s/g, '');
            if (mode == 'loras2strength') {
                mode = 'loraweights2';
            }
            // Older Classic configs used two plain LoRAs axes.
            if (mode == 'loras' && selected.loras) {
                mode = 'loras2';
            }
            let axis = MGrid.Axes.find(a => MGrid.configMode(a) == mode || a.label.toLowerCase().replaceAll(' ', '') == mode);
            if (!axis || selected[axis.key]) {
                skipped.push(item.mode);
                continue;
            }
            let values = item.values.split(item.values.includes('||') ? '||' : ',').map(v => v.trim()).filter(Boolean);
            if (axis.kind == 'text' && values[0]?.includes('=')) {
                // Undo Simple's explicit find=find||find=value form. Keep other Classic pairs intact.
                let find = values[0].split('=')[0];
                if (values[0] == `${find}=${find}` && values.every(v => v.startsWith(find + '=') && v.length > find.length + 1)) {
                    values = values.map(v => v.slice(find.length + 1));
                }
            }
            selected[axis.key] = values;
        }
        this.sharedControls.clear();
        this.selected = selected;
        MGrid.readOutput(data, this.config);
        this.randomSeedPerGen = this.config.checkboxes['grid-gen-opt-random-seed-per-gen'] == true;
        MGrid.saveRandomSeed(this.randomSeedPerGen);
        this.saveSelected();
        return skipped;
    }

    /** Include pinned values too. Classic stores them as one-cell axes. */
    getSaveConfig() {
        let axes = [];
        for (let axis of MGrid.Axes) {
            let cells = this.cellsFor(axis);
            if (!cells.length) {
                continue;
            }
            let values = MGrid.axisValues(axis, cells);
            if (values == null) {
                return null;
            }
            axes.push({ mode: MGrid.configMode(axis), values });
        }
        if (!axes.length) {
            mUI.warn('Fill in at least one axis first.');
            return null;
        }
        return {
            output_folder_name: this.config.output_folder_name ?? 'm-grid',
            output_type: this.config.output_type || 'Just Images',
            checkboxes: {
                'grid-gen-opt-do-overwrite': false,
                'grid-gen-opt-fast-skip': false,
                'grid-gen-opt-generate-page': false,
                'grid-gen-opt-publish-metadata': false,
                'grid-gen-opt-dry-run': false,
                'grid-gen-opt-weight-order': true,
                'grid-gen-opt-continue-on-error': true,
                'grid-gen-opt-show-outputs': true,
                ...this.config.checkboxes,
                'grid-gen-opt-random-seed-per-gen': this.randomSeedPerGen
            },
            axes
        };
    }

    /** Encode cells the same way for saved configs and runs. A trailing || protects a single comma stack. */
    static axisValues(axis, values) {
        if (axis.kind == 'text' && values.length > 1) {
            if (values[0].includes('=')) {
                if (!values.every(v => v.indexOf('=') > 0)) {
                    mUI.warn(`${axis.label}: the first value cannot contain "=".`);
                    return null;
                }
            }
            else {
                // The server needs explicit pairs if any replacement contains '='.
                values = values.map(v => `${values[0]}=${v}`);
            }
        }
        let vals = values.join(values.some(v => v.includes(',')) ? '||' : axis.separator);
        return values.length == 1 && vals.includes(',') ? vals + '||' : vals;
    }

    /** The axes to send, or null after warning why they cannot be sent.
     * Group tags survive socket sorting. A single picker keeps the original untagged format. */
    buildAxes() {
        let warning = this.loraAxisWarning();
        if (warning) {
            mUI.warn(warning);
            return null;
        }
        let axes = [];
        let dual = this.loraAxes().length > 1;
        for (let axis of MGrid.Axes) {
            if (!this.isGridAxis(axis)) {
                continue;
            }
            let vals = MGrid.axisValues(axis, this.cellsFor(axis));
            if (vals == null) {
                return null;
            }
            let sent = { mode: axis.mode, vals };
            if (dual && (axis.kind == 'lora' || axis.needsLora)) {
                sent.loraGroup = this.sharedControls.has(axis.key) ? 'both' : axis.needsLora || axis.key;
            }
            axes.push(sent);
        }
        if (axes.length == 0) {
            mUI.warn('Fill in at least one axis first.');
            return null;
        }
        return axes;
    }

    /** Loads only a stable hub or spoke identity. Missing and damaged settings mean Auto. */
    static loadBackend() {
        try {
            let target = JSON.parse(localStorage.getItem(MGrid.BackendKey));
            if (target?.kind == 'local' || (target?.kind == 'remote' && target.parent != null)) {
                return MState.normalizeGenTarget(target);
            }
        }
        catch (e) {
            /* private mode or malformed setting */
        }
        return { kind: 'auto' };
    }

    /** Updates the shared Grid target from either machine picker. */
    setBackend(target) {
        this.backend = MState.normalizeGenTarget(target);
        let value = JSON.stringify(this.backend);
        try {
            if (this.backend.kind == 'auto') {
                localStorage.removeItem(MGrid.BackendKey);
            }
            else {
                localStorage.setItem(MGrid.BackendKey, value);
            }
        }
        catch (e) {
            /* private mode / quota */
        }
        let select = this.sheetContent?.querySelector('.m-grid-backend');
        if (select) {
            this.renderBackendPicker(select);
        }
        mCreate.renderGenTarget();
        mCreate.renderGenTargetRows?.();
    }

    /** Lists the hub and each usable spoke once, even if it has several workers. */
    renderBackendPicker(select) {
        let targets = [{ kind: 'auto' }];
        for (let row of mState.backendTargets) {
            if (row.usable && !targets.some(target => MState.sameGenTarget(target, row))) {
                targets.push(MState.normalizeGenTarget(row));
            }
        }
        select.replaceChildren();
        for (let target of targets) {
            let option = mUI.el('option', '', MCreate.genTargetName(target, mState.backendTargets));
            option.value = JSON.stringify(target);
            option.selected = MState.sameGenTarget(target, this.backend);
            select.appendChild(option);
        }
    }

    /** Builds the Grid footer's machine selector. */
    backendPicker() {
        let select = mUI.el('select', 'm-choice-select m-grid-backend');
        select.setAttribute('aria-label', 'Grid backend');
        select.addEventListener('change', () => {
            this.setBackend(JSON.parse(select.value));
        });
        this.renderBackendPicker(select);
        mState.refreshBackendTargets(() => {
            this.renderBackendPicker(select);
            mCreate.renderGenTarget();
        });
        return select;
    }

    /** Starts the grid on its own target. onStarted runs once it has been sent. */
    run(onStarted) {
        if (mCreate.actionLock) {
            return;
        }
        let axes = this.buildAxes();
        if (!axes) {
            return;
        }
        let input = mState.buildGenInput();
        if (!`${input['prompt'] || ''}`.trim() && !input['promptimages'] && mState.activePresets.length == 0
            && this.valuesFor('preset').length == 0) {
            mUI.warn('Type a prompt or pick a preset first.');
            return;
        }
        let backend = this.backend;
        let action = mCreate.beginAction();
        // Re-read on every run, as doGenerate does: a spoke's worker id changes whenever the spoke restarts.
        mState.refreshBackendTargets(() => {
            if (mCreate.actionLock != action) {
                return;
            }
            mCreate.renderGenTarget();
            let start = (base) => {
                if (mCreate.actionLock != action) {
                    return;
                }
                let error = typeof mControlNet != 'undefined' ? mControlNet.validateGrid(base, this.valuesFor('preset')) : '';
                if (error) {
                    action.finish();
                    mUI.warn(error);
                    return;
                }
                // A control image has already pinned the backend that holds its model.
                let warning = '';
                if (!base.controlnetimageinput) {
                    delete base.exactbackendid;
                    if (backend.kind != 'auto') {
                        let worker = mState.findBackendTarget(backend);
                        if (worker) {
                            base.exactbackendid = worker.id;
                        }
                        else {
                            warning = `${MCreate.genTargetName(backend, mState.backendTargets)} unavailable. Using Auto.`;
                        }
                    }
                }
                // Re-read so a run from the Generate button matches the stored choice, not a stale copy.
                // Rows stay Auto: a saved row count is ignored, and no gridRows value is sent.
                this.randomSeedPerGen = MGrid.loadRandomSeed();
                let outputType = this.outputType();
                mGen.runGrid(base, axes, {
                    'outputFolderName': this.config.output_folder_name,
                    'outputType': outputType,
                    'randomSeedPerGen': this.randomSeedPerGen,
                    'pinnedGridLoras': this.pinnedGridLoras()
                }, action.finish, () => mCreate.actionLock == action);
                if (warning) {
                    mUI.warn(warning);
                }
                else {
                    let sheet = outputType == 'Just Images' ? ' No combined grid image.' : '';
                    mUI.note(`Grid started: ${this.totalImages()} images.${sheet}`);
                }
                onStarted();
            };
            if (typeof mControlNet != 'undefined' && mControlNet.isAnima(mState.mergedParams())) {
                mControlNet.prepare(() => this.buildBase(), start, action.finish);
            }
            else {
                start(this.buildBase());
            }
        });
    }

    /** True when each cell should draw its own seed. A missing key is off. */
    static loadRandomSeed() {
        try {
            return localStorage.getItem(MGrid.RandomSeedKey) == '1';
        }
        catch (e) {
            return false;
        }
    }

    /** Stores the per-cell seed choice. Off removes the key so the default stays "absent". */
    static saveRandomSeed(on) {
        try {
            if (on) {
                localStorage.setItem(MGrid.RandomSeedKey, '1');
            }
            else {
                localStorage.removeItem(MGrid.RandomSeedKey);
            }
        }
        catch (e) {
            /* private mode / quota */
        }
    }

    /** Sections the user left open. Unknown keys and anything other than true are dropped.
     * A missing or damaged entry is every section collapsed, which is also the first-open default. */
    static loadOpenSections() {
        try {
            let data = JSON.parse(localStorage.getItem(MGrid.OpenKey) || '{}');
            let open = {};
            if (!data || typeof data != 'object' || Array.isArray(data)) {
                return open;
            }
            for (let axis of MGrid.Axes) {
                if (typeof data[axis.key] == 'boolean' && data[axis.key]) {
                    open[axis.key] = true;
                }
            }
            return open;
        }
        catch (e) {
            return {};
        }
    }

    /** Whether this section should open. Default is collapsed. */
    isSectionOpen(key) {
        return this.openSections[key] === true;
    }

    /** Remembers one section. Closing the last open section removes the key so the default stays "absent". */
    setSectionOpen(key, open) {
        if (open) {
            this.openSections[key] = true;
        }
        else {
            delete this.openSections[key];
        }
        try {
            if (Object.keys(this.openSections).length == 0) {
                localStorage.removeItem(MGrid.OpenKey);
            }
            else {
                localStorage.setItem(MGrid.OpenKey, JSON.stringify(this.openSections));
            }
        }
        catch (e) {
            /* private mode / quota */
        }
    }

    /** Clears axes, Grid mode, backend, remembered section state, random seed, and the old rows and
     * merged-image keys, then repaints an open grid sheet and the Generate button.
     * Other client prefs are left alone. Does not turn a merged grid image back on. */
    reset() {
        this.selected = {};
        this.config = {};
        this.sharedControls.clear();
        this.backend = { kind: 'auto' };
        this.active = false;
        this.openSections = {};
        this.randomSeedPerGen = false;
        MGrid.clearStorage();
        if (this.sheetContent && this.sheetContent.isConnected) {
            this.fillSheet(this.sheetContent, this.sheetClose || (() => {}));
        }
        this.syncModeSheet();
        if (typeof mCreate != 'undefined' && mCreate.renderGenTarget) {
            mCreate.renderGenTarget();
            mCreate.renderGenTargetRows?.();
        }
    }

    /** The Generate-on sheet's Single/Grid choice is built once. A reset has to move the highlight
     * itself, or the sheet keeps showing Grid after the mode is already Single. */
    syncModeSheet() {
        for (let group of document.querySelectorAll('.m-gen-mode')) {
            for (let button of group.querySelectorAll('.m-seg-button')) {
                button.classList.toggle('m-selected', (button.textContent == 'Grid') == !!this.active);
            }
        }
    }

    /** Registers the More-tab entry. The Generate long-press still opens this too; the row exists because a
     * long-press is not a discoverable way to reach a whole feature. */
    install() {
        if (typeof mUI == 'undefined' || !mUI.registerMoreItem) {
            return;
        }
        mUI.registerMoreItem('Grid Generate', () => this.open());
    }

    /** Currently-selected values for one axis, always an array. */
    valuesFor(key) {
        return this.selected[key] || [];
    }

    /** Cells of one axis. Prompt Replace expands a `key || a || b` value into one cell per piece, so a
     * pasted grid file counts as the axis it is. Every other axis returns its stored values unchanged. */
    cellsFor(axis) {
        let values = this.valuesFor(axis.key);
        if (axis.kind != 'text') {
            return values;
        }
        return MGrid.splitPromptReplace(values);
    }

    /** Splits prompt-replace values on `||`. A value without that separator stays one cell. Blank pieces
     * are dropped. One remaining cell is not a runnable axis; callers decide that. */
    static splitPromptReplace(values) {
        let cells = [];
        for (let value of values) {
            let text = `${value}`;
            if (!text.includes('||')) {
                if (text.trim() != '') {
                    cells.push(text);
                }
                continue;
            }
            let parts = text.split('||');
            for (let part of parts) {
                let trimmed = part.trim();
                if (trimmed != '') {
                    cells.push(trimmed);
                }
            }
        }
        return cells;
    }

    /** How many images the current selection would produce: the product of the multi-value axes only.
     * A one-cell axis contributes a factor of one. No multi-value axis is one image when
     * something is pinned, and zero when nothing is set. */
    totalImages() {
        let total = 1;
        let multi = 0;
        let fixed = false;
        for (let axis of MGrid.Axes) {
            let count = this.cellCount(axis);
            if (count >= 2 && this.isGridAxis(axis)) {
                total *= count;
                multi++;
            }
            else if (count == 1) {
                fixed = true;
            }
        }
        if (multi == 0) {
            return fixed ? 1 : 0;
        }
        return total;
    }

    /** Each sheet rebuild replaces these controls, so callbacks only act on the current pair. */
    addConfigControls(settings, content, close) {
        let canRead = MGrid.permitted('gridgen_read_grids');
        let canSave = MGrid.permitted('gridgen_save_grids');
        if (!canRead && !canSave) {
            return;
        }
        let load = mUI.el('select', 'm-choice-select m-grid-load');
        load.setAttribute('aria-label', 'Load grid configuration');
        load.add(new Option('Load', ''));
        let save = mUI.el('button', 'm-grid-save', 'Save');
        save.type = 'button';
        settings.append(load, save);
        let current = () => this.sheetContent == content && content.contains(load);
        let busy = pending => {
            load.disabled = pending || !canRead;
            save.disabled = pending || !canSave;
        };
        let fail = message => {
            if (current()) {
                busy(false);
                mUI.warn(message);
            }
        };
        let names;
        let refresh = () => {
            names = null;
            busy(canRead);
            if (!canRead) {
                return;
            }
            genericRequest('GridGenListData', {}, data => {
                if (!current()) {
                    return;
                }
                names = new Set(data.data || []);
                load.length = 1;
                for (let name of names) {
                    load.add(new Option(name, name));
                }
                for (let name of data.history || []) {
                    load.add(new Option(`History - ${name}`, `history/${name}`));
                }
                if (load.length == 1) {
                    load.add(new Option('No saved grids', ''));
                    load.options[1].disabled = true;
                }
                busy(false);
            }, 0, () => fail('Could not list grids.'));
        };
        load.addEventListener('change', () => {
            let gridName = load.value;
            if (!gridName || load.disabled || !current()) {
                return;
            }
            load.value = '';
            busy(true);
            let apply = data => {
                if (!current()) {
                    return;
                }
                let skipped = this.applyConfig(data);
                if (skipped == null) {
                    fail('Invalid grid configuration.');
                    return;
                }
                this.fillSheet(content, close, skipped);
                mCreate.renderGenTarget();
            };
            let failed = () => fail('Could not load grid.');
            if (gridName.startsWith('history/')) {
                let folder = gridName.slice('history/'.length);
                if (!folder || folder == '.' || folder == '..' || /[\\/]/.test(folder)) {
                    failed();
                    return;
                }
                let url = `${getImageOutPrefix()}/Grids/${encodeURIComponent(folder)}/swarm_save_config.json`;
                getJsonDirect(url, (status, data) => status == 200 ? apply(data) : failed(), failed);
            }
            else {
                genericRequest('GridGenGetData', { gridName }, data => apply(data.data), 0, failed);
            }
        });
        save.addEventListener('click', () => {
            if (save.disabled || !current()) {
                return;
            }
            let data = this.getSaveConfig();
            if (!data) {
                return;
            }
            let gridName = window.prompt('Grid name')?.trim();
            if (!gridName) {
                return;
            }
            if (gridName.startsWith('history/')) {
                mUI.warn('Grid names cannot start with history/.');
                return;
            }
            if ((!names || names.has(gridName)) && !window.confirm(`Replace grid "${gridName}" if it exists?`)) {
                return;
            }
            busy(true);
            genericRequest('GridGenSaveData', { gridName, data, isPublic: false }, () => {
                if (current()) {
                    mUI.note('Grid saved.');
                    refresh();
                }
            }, 0, () => fail('Could not save grid.'));
        });
        refresh();
    }

    /** Fills a grid sheet element. `close` dismisses that sheet. Reset calls this again on the open element
     * so the summaries and which sections are open match the cleared defaults without a second sheet. */
    fillSheet(content, close, skipped = []) {
        let previousTitle = content.querySelector('.m-sheet-title');
        let titleId = previousTitle && previousTitle.id ? previousTitle.id : '';
        content.innerHTML = '';
        let title = mUI.el('div', 'm-sheet-title', 'Grid Generate');
        if (titleId) {
            title.id = titleId;
        }
        content.appendChild(title);
        let cards = mUI.el('div', 'm-grid-cards');
        content.appendChild(cards);
        let summaries = {};
        for (let axis of MGrid.Axes) {
            let card = mUI.el('details', 'm-grid-card');
            // Set before the toggle listener, so restoring a remembered section does not write it again.
            if (this.isSectionOpen(axis.key)) {
                card.open = true;
            }
            let head = mUI.el('summary', 'm-grid-card-head');
            // The native disclosure marker is hidden. This chevron is the visible open/closed affordance.
            // The summary itself is still the toggle, so keyboard and screen-reader behavior stays native.
            let chevron = mUI.caret('m-grid-card-chevron');
            head.appendChild(chevron);
            head.appendChild(mUI.el('span', 'm-grid-card-name', axis.label));
            let summary = mUI.el('span', 'm-grid-card-summary');
            head.appendChild(summary);
            summaries[axis.key] = summary;
            card.appendChild(head);
            let body = mUI.el('div', 'm-grid-card-body');
            card.appendChild(body);
            this.buildAxisBody(axis, body, () => {
                if (axis.needsLora) {
                    this.sharedControls.delete(axis.key.replace(/2$/, ''));
                }
                if (axis.kind == 'lora' && !this.valuesFor(axis.key).length) {
                    this.sharedControls.clear();
                }
                this.saveSelected();
                renderSummaries();
                mCreate.renderGenTarget();
            });
            card.addEventListener('toggle', () => {
                this.setSectionOpen(axis.key, card.open);
            });
            cards.appendChild(card);
        }
        let footer = mUI.el('div', 'm-grid-footer');
        let count = mUI.el('div', 'm-grid-count');
        count.setAttribute('aria-live', 'polite');
        footer.appendChild(count);
        let settings = mUI.el('div', 'm-grid-settings');
        settings.appendChild(this.backendPicker());
        footer.appendChild(settings);
        let seedChip = mUI.el('button', 'm-grid-seed-chip', 'Random Seed');
        seedChip.type = 'button';
        let paintSeed = () => {
            seedChip.classList.toggle('m-selected', this.randomSeedPerGen);
            seedChip.setAttribute('aria-pressed', this.randomSeedPerGen ? 'true' : 'false');
        };
        seedChip.addEventListener('click', () => {
            this.randomSeedPerGen = !this.randomSeedPerGen;
            MGrid.saveRandomSeed(this.randomSeedPerGen);
            paintSeed();
        });
        settings.appendChild(seedChip);
        let runButton = mUI.el('button', 'm-generate-button m-grid-run', 'Run Grid');
        footer.appendChild(runButton);
        content.appendChild(footer);
        this.addConfigControls(settings, content, close);
        let renderSummaries = () => {
            for (let axis of MGrid.Axes) {
                let values = this.cellsFor(axis);
                summaries[axis.key].textContent = values.length == 0 ? 'off'
                    : `${values.length}: ${MGrid.summarise(values, axis)}`;
                summaries[axis.key].classList.toggle('m-grid-card-on', values.length > 0);
            }
            let total = this.totalImages();
            let warning = this.loraAxisWarning();
            let combined = total >= 2 && this.outputType() == 'Just Images' ? ', no combined grid image' : '';
            count.textContent = warning ? warning
                : total == 0 ? 'No axes selected.'
                : `${total} image${total == 1 ? '' : 's'}${combined}`;
            paintSeed();
            // Disabled rather than hidden, and the count above says why: a Run button that vanishes reads as
            // a bug, while one that is visibly unavailable next to "No axes selected" explains itself.
            runButton.disabled = !this.isReady();
        };
        renderSummaries();
        if (skipped.length) {
            let message = `Unsupported axes: ${skipped.join(', ')}`;
            count.textContent = message;
            setTimeout(() => {
                if (count.isConnected && count.textContent == message) {
                    renderSummaries();
                }
            }, 4000);
        }
        runButton.type = 'button';
        runButton.addEventListener('click', () => this.run(() => close()));
    }

    /** The grid sheet. */
    open() {
        if (!MGrid.permitted()) {
            mUI.warn('You do not have grid generation permission.');
            return;
        }
        this.randomSeedPerGen = MGrid.loadRandomSeed();
        let content = mUI.el('div', 'm-grid-sheet');
        let close = () => {};
        this.sheetContent = content;
        this.fillSheet(content, () => close());
        close = mUI.openSheet(content, () => {
            if (this.sheetContent == content) {
                this.sheetContent = null;
                this.sheetClose = null;
            }
        });
        this.sheetClose = close;
        return close;
    }

    /** Base parameters for the run: the Create tab as it stands, minus what the grid itself decides.
     *
     * `images` goes because the batch count would multiply every cell. Session (and preset-merged) LoRAs are
     * STACKED with a LoRA axis rather than cleared: GridGenerator registers loras/loraweights as
     * comma-stackable, so each cell appends the axis value onto this base. Same LoRA id in both -> the base
     * entry is dropped so the axis weight/entry wins. Non-LoRA preset params still ride through buildGenInput. */
    buildBase() {
        let base = mState.buildGenInput();
        delete base['images'];
        let axes = this.loraAxes();
        let gridLoras = axes.flatMap(axis => this.cellsFor(axis));
        if (gridLoras.length > 0) {
            let axisIds = [];
            for (let cell of gridLoras) {
                for (let part of MState.toList(cell)) {
                    axisIds.push(part);
                }
            }
            let names = MState.toList(base['loras']);
            let weights = MState.toList(base['loraweights']);
            let tencWeights = axes.length > 1 ? MState.toList(base['loratencweights']) : [];
            let confs = MState.toList(base['lorasectionconfinement']);
            let keepNames = [], keepWeights = [], keepTencWeights = [], keepConfs = [];
            let hadConf = confs.length > 0;
            for (let i = 0; i < names.length; i++) {
                if (axisIds.some(id => MState.sameModel(names[i], id))) {
                    continue;
                }
                keepNames.push(names[i]);
                let weight = weights.length > i ? weights[i] : '1';
                keepWeights.push(weight);
                if (tencWeights.length > 0) {
                    keepTencWeights.push(tencWeights[i] ?? weight);
                }
                if (hadConf) {
                    keepConfs.push(confs.length > i && `${confs[i]}` != '' ? `${confs[i]}` : '0');
                }
            }
            if (keepNames.length == 0) {
                delete base['loras'];
                delete base['loraweights'];
                if (axes.length > 1) {
                    delete base['loratencweights'];
                }
                delete base['lorasectionconfinement'];
            }
            else {
                base['loras'] = keepNames;
                base['loraweights'] = keepWeights;
                if (keepTencWeights.length > 0) {
                    base['loratencweights'] = keepTencWeights;
                }
                if (keepConfs.some(c => c != '0')) {
                    base['lorasectionconfinement'] = keepConfs;
                }
                else {
                    delete base['lorasectionconfinement'];
                }
            }
        }
        this.applyFixed(base);
        return base;
    }

    /** Pin whole cells with their own controls. Only the single-picker path uses trailing base slots. */
    applyFixed(base) {
        let loraAxes = this.loraAxes();
        for (let axis of loraAxes) {
            let weight = this.oneCell(axis.weight);
            let section = this.oneCell(axis.section);
            if (!this.isGridAxis(axis)) {
                this.pinLora(base, this.cellsFor(axis)[0], weight, section);
            }
            else if (loraAxes.length == 1) {
                let width = Math.max(...this.cellsFor(axis).map(cell => MState.toList(cell).length));
                if (weight != null) {
                    this.appendLoraList(base, 'loraweights', weight, '1', width);
                }
                if (section != null) {
                    this.appendLoraList(base, 'lorasectionconfinement', section, '0', width);
                }
            }
        }
        for (let axis of MGrid.Axes) {
            if (axis.kind == 'lora' || axis.needsLora || axis.kind == 'text') {
                continue;
            }
            if (this.cellCount(axis) != 1) {
                continue;
            }
            let value = this.cellsFor(axis)[0];
            if (axis.mode == 'aspectratio' && MState.AspectReferences[value]) {
                base['aspectratio'] = value;
                base['sidelength'] = `${mState.resolveSideLength(base)}`;
                delete base['width'];
                delete base['height'];
            }
            else {
                base[axis.mode] = value;
            }
        }
    }

    /** Enables two-axis stacking on the server and identifies the pinned suffix of the base LoRA list. */
    pinnedGridLoras() {
        let axes = this.loraAxes();
        if (axes.length < 2) {
            return null;
        }
        return axes.filter(axis => !this.isGridAxis(axis))
            .reduce((count, axis) => count + MState.toList(this.cellsFor(axis)[0]).length, 0);
    }

    /** Appends the one LoRA cell onto the base, with its one strength and section when those are set. */
    pinLora(base, cell, weight, section) {
        let names = MState.toList(base['loras']);
        let weights = MState.toList(base['loraweights']);
        while (weights.length < names.length) {
            weights.push('1');
        }
        let confs = MState.toList(base['lorasectionconfinement']);
        for (let name of MState.toList(cell)) {
            names.push(name);
            weights.push(weight != null ? weight : '1');
            if (section != null) {
                while (confs.length < names.length - 1) {
                    confs.push('0');
                }
                confs.push(section);
            }
        }
        base['loras'] = names;
        base['loraweights'] = weights;
        if (section != null) {
            base['lorasectionconfinement'] = confs;
        }
    }

    /** Pads a LoRA-parallel list out to the base LoRAs, then appends `value` once per axis LoRA in the cell. */
    appendLoraList(base, key, value, pad, extra) {
        let list = MState.toList(base[key]);
        let names = MState.toList(base['loras']);
        while (list.length < names.length) {
            list.push(pad);
        }
        for (let i = 0; i < extra; i++) {
            list.push(value);
        }
        base[key] = list;
    }

    /** Fills one axis card. Each kind gets the picker its values actually need. */
    buildAxisBody(axis, body, onChange) {
        let chosen = mUI.el('div', 'm-grid-chosen');
        let renderOptions = null;
        let refreshSelection = () => renderOptions?.();
        let setValues = values => {
            this.selected[axis.key] = values;
            renderChosen();
            refreshSelection();
            onChange();
        };
        let renderChosen = () => {
            chosen.innerHTML = '';
            let values = this.valuesFor(axis.key);
            let shown = axis.kind == 'lora' ? values.slice(0, MGrid.LoraLimit) : values;
            for (let value of shown) {
                let chip = axis.kind == 'lora' ? mUI.el('span', 'm-grid-chip') : mUI.el('span', 'm-grid-chip', MGrid.valueLabel(axis, value));
                if (axis.kind == 'lora') {
                    let model = mCreate.loraByName(value);
                    let thumb = mUI.modelThumb(model, 'm-grid-lora-thumb');
                    if (thumb) {
                        thumb.alt = '';
                        chip.appendChild(thumb);
                    }
                    chip.appendChild(MGrid.tailLabel(MGrid.valueLabel(axis, value)));
                }
                let x = mUI.el('span', 'm-grid-chip-x', '×');
                x.setAttribute('aria-label', `Remove ${value}`);
                x.addEventListener('click', () => {
                    setValues(this.valuesFor(axis.key).filter(v => v != value));
                });
                chip.appendChild(x);
                chosen.appendChild(chip);
            }
            if (shown.length < values.length) {
                chosen.appendChild(mUI.el('span', 'm-list-count', `+${values.length - shown.length}`));
            }
        };
        let toggle = (value) => {
            let values = this.valuesFor(axis.key);
            setValues(values.includes(value) ? values.filter(v => v != value) : values.concat([value]));
        };
        if (axis.kind == 'number' || axis.kind == 'text') {
            let quickRow = mUI.el('div', 'm-grid-quick');
            quickRow.classList.toggle('m-grid-strength', axis.mode == 'loraweights');
            renderOptions = () => {
                quickRow.innerHTML = '';
                for (let value of axis.quick || []) {
                    let button = mUI.el('button', 'm-grid-quick-button', value);
                    button.classList.toggle('m-selected', this.valuesFor(axis.key).includes(value));
                    button.addEventListener('click', () => toggle(value));
                    quickRow.appendChild(button);
                }
            };
            renderOptions();
            body.appendChild(quickRow);
            // The quick row covers the values worth tapping; this covers everything else without making the
            // common case type anything. Accepts a comma list so a whole axis can be pasted in at once.
            let customRow = mUI.el('div', 'm-grid-custom');
            let input = mUI.el('input', 'm-grid-custom-input');
            input.type = 'text';
            input.inputMode = axis.kind == 'text' ? 'text' : 'decimal';
            input.placeholder = axis.kind == 'text' ? 'Value' : 'Values';
            customRow.appendChild(input);
            let add = mUI.el('button', 'm-grid-add-button', 'Add');
            add.type = 'button';
            let commit = () => {
                // Prompt text carries its own commas, so a text value is one whole entry. `||` is the
                // grid-file separator, and that list is the whole axis rather than one value.
                let added = (axis.kind == 'text' ? [`${input.value}`] : `${input.value}`.split(','))
                    .map(v => v.trim()).filter(v => v != '');
                if (axis.kind == 'text') {
                    added = MGrid.splitPromptReplace(added);
                }
                if (added.length == 0) {
                    return;
                }
                let values = this.valuesFor(axis.key);
                for (let value of added) {
                    if (!values.includes(value)) {
                        values = values.concat([value]);
                    }
                }
                this.selected[axis.key] = values;
                input.value = '';
                renderChosen();
                renderOptions();
                onChange();
            };
            add.addEventListener('click', commit);
            // Enter adds the typed value, the same way the button does. Search fields are not this input.
            // IME uses Enter to confirm a candidate (isComposing, or keyCode 229); that must not insert it.
            input.addEventListener('keydown', event => {
                if (event.key != 'Enter') {
                    return;
                }
                if (event.isComposing || event.keyCode == 229) {
                    return;
                }
                event.preventDefault();
                commit();
            });
            customRow.appendChild(add);
            body.appendChild(customRow);
        }
        else if (axis.kind == 'choice') {
            let list = mUI.el('div', 'm-grid-options');
            list.classList.toggle('m-grid-sections', axis.mode == 'lorasectionconfinement');
            renderOptions = () => {
                list.innerHTML = '';
                // The section param is free text on the server, so its choices are the Create tab's own list.
                let meta = axis.mode == 'lorasectionconfinement'
                    ? { values: MCreate.LoraSections.map(s => s[0]), value_names: MCreate.LoraSections.map(s => s[1]) }
                    : mState.paramMeta[axis.mode];
                let options = meta && meta.values ? meta.values : [];
                if (options.length == 0) {
                    list.appendChild(mUI.el('div', 'm-strip-empty',
                        `The server has not reported any ${axis.label.toLowerCase()} values.`));
                    return;
                }
                for (let i = 0; i < options.length; i++) {
                    let value = options[i];
                    if (value == axis.skip) {
                        continue;
                    }
                    let label = meta.value_names && meta.value_names[i] ? meta.value_names[i] : value;
                    let button = mUI.el('button', 'm-grid-option', label);
                    button.classList.toggle('m-selected', this.valuesFor(axis.key).includes(value));
                    button.addEventListener('click', () => toggle(value));
                    list.appendChild(button);
                }
            };
            renderOptions();
            body.appendChild(list);
        }
        else if (axis.kind == 'preset') {
            let search = mUI.el('input', 'm-grid-search');
            search.type = 'search';
            search.placeholder = 'Search presets';
            body.appendChild(search);
            let list = mUI.el('div', 'm-grid-options m-grid-preset-options');
            let settled = (mState.presets || []).length > 0;
            renderOptions = () => {
                list.innerHTML = '';
                let presets = mState.presets || [];
                if (!settled && presets.length == 0) {
                    list.appendChild(mUI.el('div', 'm-strip-empty', 'Loading presets...'));
                    return;
                }
                let term = search.value.trim().toLowerCase();
                let matches = presets.filter(preset => typeof MControlNet == 'undefined' || !MControlNet.isPreset(preset))
                    .filter(preset => MGrid.presetMatches(preset, term));
                if (matches.length == 0) {
                    list.appendChild(mUI.el('div', 'm-strip-empty', presets.length == 0
                        ? 'No presets.' : 'No presets match.'));
                    return;
                }
                // Do not slice before grouping. A flat cap hid every preset past the first 60, including whole later folders.
                // groupPresets keeps starred presets first inside each folder.
                for (let group of MGrid.groupPresets(matches)) {
                    list.appendChild(mUI.el('div', 'm-grid-folder', group.label));
                    for (let preset of group.presets) {
                        let label = MGrid.presetButtonLabel(preset.title);
                        if (preset.is_starred) {
                            label = `\u2605 ${label}`;
                        }
                        let button = mUI.el('button', 'm-grid-option', label);
                        button.title = preset.title;
                        button.dataset.preset = preset.title;
                        button.classList.toggle('m-selected', this.valuesFor(axis.key).includes(preset.title));
                        button.addEventListener('click', () => toggle(preset.title));
                        list.appendChild(button);
                    }
                }
            };
            search.addEventListener('input', () => renderOptions());
            let dismissKb = () => {
                if (document.activeElement == search && search.blur) {
                    search.blur();
                }
            };
            list.addEventListener('scroll', dismissKb, { passive: true });
            // A press would otherwise move focus off the search, and closing the keyboard moves the sheet.
            list.addEventListener('mousedown', e => e.preventDefault());
            renderOptions();
            body.appendChild(list);
            // Boot may have loaded these already. Refresh anyway: a preset saved in the classic UI since
            // boot would otherwise be missing, and the grid is the first place that needs the new title.
            genericRequest('GetMyUserData', { 'includeAutocompletions': false }, data => {
                mState.presets = data.presets || [];
                settled = true;
                renderOptions();
            }, 0, error => {
                settled = true;
                list.innerHTML = '';
                list.appendChild(mUI.el('div', 'm-strip-empty', `Could not load presets: ${error}`));
            });
        }
        else if (axis.kind == 'lora') {
            let tools = mUI.el('div', 'm-grid-lora-tools');
            let search = mUI.el('input', 'm-grid-search');
            search.type = 'search';
            search.placeholder = 'Search LoRAs';
            tools.appendChild(search);
            let clear = mUI.el('button', 'm-grid-add-button m-grid-lora-clear', 'Clear');
            clear.type = 'button';
            clear.setAttribute('aria-label', `Clear ${axis.label}`);
            clear.disabled = !this.valuesFor(axis.key).length;
            clear.addEventListener('click', () => setValues([]));
            tools.appendChild(clear);
            body.appendChild(tools);
            let list = mUI.el('div', 'm-grid-options m-grid-lora-options');
            let buttons = [];
            refreshSelection = () => {
                let selected = new Set(this.valuesFor(axis.key));
                clear.disabled = !selected.size;
                for (let { button, value } of buttons) {
                    button.classList.toggle('m-selected', selected.has(value));
                }
            };
            renderOptions = () => {
                list.innerHTML = '';
                buttons = [];
                if (!mCreate.loraList) {
                    list.appendChild(mUI.el('div', 'm-strip-empty', 'Loading LoRAs...'));
                    return;
                }
                let matches = mState.compatFirst(mState.starredFirst(
                    MCreate.filterModels(mCreate.loraList, search.value), 'LoRA'), 'LoRA');
                if (matches.length == 0) {
                    list.appendChild(mUI.el('div', 'm-strip-empty', 'No LoRAs match.'));
                    return;
                }
                // Bounded like every other picker in this client: the search above is faster than scrolling
                // a full library on a phone, and the count below says what is being held back.
                let shown = matches.slice(0, MGrid.LoraLimit);
                for (let model of shown) {
                    // Stripped, because a preset and the grid axis both store the extension-less form while
                    // ListModels reports 'ill/foo.safetensors'. Sending the listed name would make the axis
                    // value disagree with what the same LoRA looks like everywhere else in the app.
                    let value = MState.stripModelExt(model.name);
                    let button = mUI.el('button', 'm-grid-option');
                    let thumb = mUI.modelThumb(model, 'm-grid-lora-thumb');
                    if (thumb) {
                        thumb.alt = '';
                        button.appendChild(thumb);
                    }
                    button.appendChild(MGrid.tailLabel(mUI.modelName(value)));
                    if (!mState.rowMatchesActive(model, 'LoRA')) {
                        button.classList.add('m-model-unavailable');
                        button.title = 'Incompatible with current model';
                    }
                    button.addEventListener('click', () => toggle(value));
                    buttons.push({ button, value });
                    list.appendChild(button);
                }
                refreshSelection();
                if (matches.length > shown.length) {
                    list.appendChild(mUI.el('div', 'm-list-count',
                        `${matches.length - shown.length} more`));
                }
            };
            MCreate.bindSearchInput(search, () => {
                renderOptions();
                let term = `${search.value || ''}`.trim();
                if (term && mCreate.searchLoraMetadata) {
                    mCreate.searchLoraMetadata(term, () => {
                        if (`${search.value || ''}`.trim().toLowerCase() == term.toLowerCase()) {
                            renderOptions();
                            renderChosen();
                        }
                    });
                }
            });
            // Scrolling the results means hunting a row, so the keyboard gets out of the way. Only a real
            // scroll counts: touchmove also fires on the small finger movement inside an ordinary tap.
            let dismissKb = () => {
                if (document.activeElement == search && search.blur) {
                    search.blur();
                }
            };
            list.addEventListener('scroll', dismissKb, { passive: true });
            // A press would otherwise move focus off the search, and closing the keyboard moves the sheet.
            list.addEventListener('mousedown', e => e.preventDefault());
            renderOptions();
            body.appendChild(list);
            // The Create tab loads this list when its own LoRA sheet is opened, which may never have
            // happened in this session. enrichLoraMetadata indexes the boot corpus immediately, then
            // fetches the first metadata page. Render the corpus now and again when it settles.
            if (!mCreate.loraMetaRootDone) {
                let settled = false;
                mCreate.enrichLoraMetadata((failed, error) => {
                    settled = true;
                    if (failed && (!mCreate.loraList || mCreate.loraList.length == 0)) {
                        list.innerHTML = '';
                        list.appendChild(mUI.el('div', 'm-strip-empty', `Could not load LoRAs: ${error}`));
                        return;
                    }
                    renderOptions();
                    renderChosen();
                });
                if (!settled) {
                    renderOptions();
                }
            }
        }
        body.appendChild(chosen);
        renderChosen();
    }

    /** How many LoRA rows the picker renders at once. Truncation is reported, never silent. */
    static LoraLimit = 100;

    /** A value as it reads on a chip: the last path segment, so 'ill/style/foo' is 'foo'. */
    static shortValue(value) {
        let text = `${value}`;
        let slash = text.lastIndexOf('/');
        return slash >= 0 ? text.substring(slash + 1) : text;
    }

    /** Folder in a preset title ('krea/Realism' -> 'krea'). A title with no slash is a root preset. */
    static presetFolder(title) {
        return MState.presetGroup(title);
    }

    /** Name under a folder header: everything after the first slash. A root title is unchanged. */
    static presetButtonLabel(title) {
        let text = `${title || ''}`;
        let slash = text.indexOf('/');
        if (slash < 0 || slash >= text.length - 1) {
            return text;
        }
        return text.substring(slash + 1);
    }

    /** True when the search is empty or hits the title, its folder, the short name, or the description. */
    static presetMatches(preset, term) {
        if (!term) {
            return true;
        }
        let title = `${preset.title || ''}`;
        let hay = `${title} ${MGrid.presetFolder(title)} ${preset.description || ''} ${MGrid.shortValue(title)}`;
        return hay.toLowerCase().includes(term);
    }

    /** Starred first, then title. The same order the preset list used before folder headers. */
    static comparePresets(a, b) {
        if (!!a.is_starred != !!b.is_starred) {
            return a.is_starred ? -1 : 1;
        }
        return `${a.title}`.localeCompare(`${b.title}`);
    }

    /** Named folders in order, then root titles under Other. Starred still lead inside each folder. */
    static groupPresets(presets) {
        let buckets = new Map();
        for (let preset of presets) {
            let folder = MGrid.presetFolder(preset.title);
            if (!buckets.has(folder)) {
                buckets.set(folder, []);
            }
            buckets.get(folder).push(preset);
        }
        let folders = [...buckets.keys()].filter(folder => folder != '');
        folders.sort((a, b) => a.localeCompare(b));
        if (buckets.has('')) {
            folders.push('');
        }
        let groups = [];
        for (let folder of folders) {
            let items = buckets.get(folder);
            items.sort(MGrid.comparePresets);
            groups.push({ folder: folder, label: folder == '' ? 'Other' : folder, presets: items });
        }
        return groups;
    }

    /** A one-line label that cuts from the start when too long: a LoRA's version is at the end of its name.
     * The bdi keeps the name reading left to right inside the right-to-left box that makes the cut. */
    static tailLabel(text) {
        let label = mUI.el('span', 'm-grid-tail');
        label.appendChild(mUI.el('bdi', '', text));
        return label;
    }

    /** How one axis value reads on a chip or summary. */
    static valueLabel(axis, value) {
        if (axis.mode == 'lorasectionconfinement') {
            return MCreate.loraSectionLabel(value);
        }
        // Preset values are the full title, folder included. Shortening them made krea/Realism and
        // krea-lf/Realism the same chip and the same summary line.
        if (axis.kind == 'preset') {
            return `${value}`;
        }
        return axis.kind == 'text' ? `${value}` : MGrid.shortValue(value);
    }

    /** One line naming an axis's values, truncated by count rather than by characters so the summary never
     * ends mid-name. */
    static summarise(values, axis) {
        let shown = values.slice(0, 3).map(v => MGrid.valueLabel(axis, v));
        return values.length > shown.length ? `${shown.join(', ')}, +${values.length - shown.length}`
            : shown.join(', ');
    }
}

mGrid = new MGrid();
mGrid.install();
