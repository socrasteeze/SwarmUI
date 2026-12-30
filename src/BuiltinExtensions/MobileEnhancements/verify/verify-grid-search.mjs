/** Run with Node from the repo root. Uses invented names and the Classic Grid Generator asset. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script, createContext } from 'node:vm';

let source = new URL('../../GridGenerator/Assets/grid_gen.js', import.meta.url);
let script = new Script(readFileSync(source, 'utf8') + '\nextensionGridGen;', { filename: fileURLToPath(source) });
let sharedScripts = ['util.js', 'genpage/helpers/browsers.js'].map(path => {
    let url = new URL(`../../../wwwroot/js/${path}`, import.meta.url);
    return new Script(readFileSync(url, 'utf8'), { filename: fileURLToPath(url) });
});
let modelsSource = new URL('../../../wwwroot/js/genpage/gentab/models.js', import.meta.url);
let modelsScript = new Script(readFileSync(modelsSource, 'utf8') + '\n({ modelsHelpers, currentModelHelper, setFavorites: value => { starredModels = value; } });',
    { filename: fileURLToPath(modelsSource) });
let stubBrowser = new Script('GenPageBrowserClass = class {};');
let checkpoint = 'fiction/checkpoints/Graphite';
let otherCheckpoint = 'fiction/checkpoints/Vermilion';
let loras = [
    'mix/Ultramarine',
    'nested/folder/Marine Wash',
    'sets/z/Soft-Marine',
    'nested/folder/Marine',
    'sets/a/Soft_Marine',
    'studio/Marinebloom',
    'mix/Ultramarine Wash',
    'nested/folder/Marine Layers',
    'control/Stone',
    '(None)'
];

/** Minimal element double for input, popover rows, and keyboard selection. */
class Element {
    children = [];
    options = [];
    listeners = new Map();
    classes = new Set();
    innerText = '';
    style = {};
    dataset = {};
    value = '';
    offsetTop = 0;
    offsetHeight = 20;
    scrollTop = 0;
    classList = {
        add: name => this.classes.add(name),
        contains: name => this.classes.has(name),
        toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name),
        remove: name => this.classes.delete(name)
    };

    /** Accepts the class assignment used for text input and popup rows. */
    set className(value) {
        this.classes = new Set(value.split(/\s+/));
    }

    /** Attaches a child in display order. */
    appendChild(child) {
        child.parent = this;
        this.children.push(child);
    }

    /** Prepends a thumbnail before the row label. */
    prepend(child) {
        child.parent = this;
        this.children.unshift(child);
    }

    /** Read the text label on a result row. */
    get textContent() {
        return this.innerText;
    }

    /** Large axes keep one text node and discard validation markup. */
    set textContent(value) {
        this.innerText = value;
        this.innerHTML = '';
    }

    /** Reset the axis container on config reload. */
    set innerHTML(value) {
        this.html = value;
        this.children = [];
        this.options = [];
    }

    /** Return the input's validation markup. */
    get innerHTML() {
        return this.html;
    }

    /** Removes the element from its parent. */
    remove() {
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
    }

    /** Returns descendants with a class, in display order. */
    getElementsByClassName(name) {
        let matches = [];
        for (let child of this.children) {
            if (child.classList.contains(name)) {
                matches.push(child);
            }
            matches.push(...child.getElementsByClassName(name));
        }
        return matches;
    }

    /** The picker queries single classes for its selection and bulk buttons. */
    querySelectorAll(selector) {
        return this.getElementsByClassName(selector.slice(1));
    }

    /** First matching row, if any. */
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    /** The picker advances after a selection. */
    get nextElementSibling() {
        return this.parent.children[this.parent.children.indexOf(this) + 1] ?? null;
    }

    /** The fixture has no grid settings checkboxes. */
    getElementsByTagName() {
        return [];
    }

    /** Records selector options while the test sets the selected value directly. */
    add(option) {
        this.options.push(option);
    }

    /** Registers the event handler for this test's interaction. */
    addEventListener(name, handler) {
        this.listeners.set(name, handler);
    }

    /** Stores attributes used by the status row. */
    setAttribute(name, value) {
        this[name] = value;
    }

    /** Runs the registered handler. */
    emit(name, event) {
        this.listeners.get(name)(event);
    }

    /** Activates a suggestion. */
    click() {
        this.emit('click');
    }

    /** Gives the popover a fixed anchor. */
    getBoundingClientRect() {
        return { x: 0, y: 0 };
    }
}

/** Creates a Classic Grid and dispatches contenteditable input against invented option lists. */
function setup({ axisId = 'loras', values = loras, compatByName = {}, listLoras, listUnfiltered,
    confirm = () => assert.fail('unexpected confirmation'), favorites = [] } = {}) {
    let cursor = -1;
    let elements = new Map();
    let requests = [];
    let generated = [];
    let errors = [];
    let saved;
    let document = {
        body: new Element(),
        activeElement: null,
        createElement: () => new Element(),
        addEventListener() {},
        getElementById: id => elements.get(id)
    };
    let modelNames = axisId == 'model' ? values : [checkpoint, otherCheckpoint];
    let coreModelMap = { LoRA: ['loras', 'loras2'].includes(axisId) ? values : loras, 'Stable-Diffusion': modelNames, VAE: values };
    let axes = [
        { name: 'LoRAs', id: 'loras', type: 'list', subtype: 'LoRA', values: [] },
        { name: 'LoRA Weights', id: 'loraweights', type: 'list' },
        { name: 'LoRA Section Confinement', id: 'lorasectionconfinement', type: 'list' },
        { name: 'Model', id: 'model', type: 'model', subtype: 'Stable-Diffusion' },
        { name: 'Refiner', id: 'refinermodel', type: 'model', subtype: 'Stable-Diffusion' },
        { name: 'VAE', id: 'vae', type: 'model', subtype: 'VAE' },
        { name: 'Labels', id: 'labels', type: 'dropdown', values }
    ];
    let context = createContext({
        postParamBuildSteps: [],
        sessionReadyCallbacks: [],
        gen_param_types: axes,
        paramTypes: [],
        presets: [],
        queueMicrotask,
        translatable: key => ({ key, get: () => key }),
        coreModelMap,
        window: { confirm },
        isParamAdvanced: () => false,
        isParamEnabled: () => true,
        document,
        Option: class {
            constructor(text, value) {
                this.text = text;
                this.value = value;
            }
        }
    });
    for (let sharedScript of sharedScripts) {
        sharedScript.runInContext(context);
    }
    Object.assign(context, {
        createDiv: (id, classes) => {
            let element = new Element();
            element.id = id;
            element.className = classes;
            return element;
        },
        getCurrentCursorPosition: () => cursor,
        setSelectionRange: (element, start) => { cursor = start; },
        getRequiredElementById: id => {
            if (!elements.has(id)) {
                elements.set(id, new Element());
            }
            return elements.get(id);
        },
        makeImageInput: () => '',
        resetBatchIfNeeded: () => {},
        mainGenHandler: { getBatchId: () => 1 },
        getGenInput: () => ({ model: checkpoint, loras: ['base/Ink'], loraweights: ['0.7'] }),
        showError: message => errors.push(message),
        makeWSRequestT2I: (route, data) => {
            assert.equal(route, 'GridGenRun');
            generated.push(JSON.parse(JSON.stringify(data)));
        },
        triggerChangeFor: element => {
            element.listeners.get('input')?.();
            element.listeners.get('change')?.();
        },
        setTimeout: () => {},
        genericRequest: (route, data, callback) => {
            if (route == 'GridGenGetData') {
                callback({ data: saved });
                return;
            }
            assert.equal(route, 'ListModels');
            assert.equal(data.subtype, 'LoRA');
            assert.equal(data.path, '');
            requests.push({ ...data });
            if (data.compat == '') {
                (listUnfiltered ?? ((_, reply) => reply(listing(coreModelMap.LoRA))))(data, callback);
            }
            else {
                assert.ok(listLoras, 'unexpected filtered request');
                listLoras(data, callback);
            }
        }
    });
    stubBrowser.runInContext(context);
    let { modelsHelpers, currentModelHelper, setFavorites } = modelsScript.runInContext(context);
    setFavorites({ LoRA: favorites });
    modelsHelpers.loadClassesFromServer({
        'Stable-Diffusion': modelNames.map(name => [`${name}.safetensors`, name == otherCheckpoint ? 'ink' : 'chalk']),
        LoRA: coreModelMap.LoRA.map(name => [name.endsWith('.safetensors') ? name : `${name}.safetensors`, compatByName[name]])
    }, ['chalk', 'ink', 'minimax-h3', 'minimax-h3-image'].map(id => ({ id })), [
        { id: 'chalk', compat_class: 'chalk' }, { id: 'ink', compat_class: 'ink' },
        { id: 'chalk/lora', compat_class: 'chalk' }, { id: 'ink/lora', compat_class: 'ink' },
        { id: 'minimax-h3/lora', compat_class: 'minimax-h3' }
    ]);
    let grid = script.runInContext(context);
    // Search now mounts on the document body. This DOM double has no viewport.
    grid.positionSearchPopover = () => {};
    grid.axisDiv = new Element();
    grid.settingsDiv = new Element();
    grid.settingsDiv.appendChild(context.createDiv(null, 'grid-gen-checkboxes'));
    grid.outputType = { value: 'Just Images' };
    grid.outputFolder = { value: 'fiction-grid' };
    grid.outInfoBox = new Element();
    grid.updateOutputInfo = () => {};
    grid.typeChanged = () => {};
    grid.hideLoadModal = () => {};
    grid.addAxis();

    /** Selects a parameter in the requested Grid axis. */
    function selectAxis(index, id) {
        let [selector, input] = grid.axisDiv.children[index].children;
        selector.value = id;
        selector.emit('change');
        return input;
    }

    /** Dispatches typing at the given caret position and verifies that the handler restores it. */
    function typeInput(input, text, position, inputType = 'insertFromPaste') {
        document.activeElement = input;
        input.innerText = text;
        cursor = position;
        input.emit('input', { inputType });
        assert.equal(cursor, position, 'the input handler restores the caret');
    }

    let input = selectAxis(0, axisId);

    return {
        input,
        requests,
        generated,
        errors,
        selectorOptions: () => grid.axisDiv.children[0].children[0].options.map(option => [option.value, option.text]),
        setAxis(index, id, value) {
            selectAxis(index, id).innerText = value;
        },
        generate() {
            grid.doGenerate();
            return generated.at(-1);
        },
        reload(config) {
            saved = config;
            elements.set('grid_gen_load_config_selector', { value: 'fiction-grid' });
            grid.loadModalLoadNow();
        },
        thumbs() {
            return document.body.getElementsByClassName('grid-gen-lora-thumb');
        },
        type(text, at = text.length) {
            typeInput(input, text, at);
        },
        eraseTo(text) {
            typeInput(input, text, text.length, 'deleteContentBackward');
        },
        focus() {
            document.activeElement = input;
            cursor = -1;
            input.emit('focus');
        },
        fill() {
            grid.axisDiv.children[0].children[2].click();
        },
        setGridModel(name) {
            let modelInput = selectAxis(1, 'model');
            typeInput(modelInput, name, name.length);
        },
        setMainModel(name, compat) {
            currentModelHelper.modelSelector.value = name ?? '';
            currentModelHelper.curModel = name ? `${name}.safetensors` : null;
            currentModelHelper.curCompatClass = compat;
        },
        clearMainSelection() {
            currentModelHelper.modelSelector.value = '';
            currentModelHelper.modelSelector.emit('change');
        },
        setRefiner(name) {
            elements.set('input_refinermodel', { value: name });
        },
        press(key) {
            let handled = false;
            input.emit('keydown', { key, preventDefault() { handled = true; }, stopPropagation() {} });
            return handled;
        },
        rows() {
            return document.body.getElementsByClassName('sui_popover_model_button').map(row => row.innerText);
        },
        clickRow(label) {
            document.body.getElementsByClassName('sui_popover_model_button').find(row => row.innerText == label).click();
        },
        hint() {
            return grid.popover?.children.find(row => row.role == 'status')?.innerText;
        }
    };
}

test('ranks exact, phrase prefix, boundary prefix, and midword matches in stable order', () => {
    let axis = setup();
    axis.type('mARinE');
    assert.deepEqual(axis.rows(), [
        '(Add All)', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'studio/Marinebloom',
        'nested/folder/Marine Layers', 'sets/z/Soft-Marine', 'sets/a/Soft_Marine',
        'mix/Ultramarine', 'mix/Ultramarine Wash'
    ]);
    axis.type('lTRAmar');
    assert.deepEqual(axis.rows(), ['(Add All)', 'mix/Ultramarine', 'mix/Ultramarine Wash']);
});

test('keeps alternatives visible beside an exact full path', () => {
    let axis = setup();
    axis.type('nested/folder/Marine');
    assert.deepEqual(axis.rows(), [
        '(Add All)', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers'
    ]);
    axis.type('control/Stone');
    assert.deepEqual(axis.rows(), ['control/Stone']);
});

test('matches every whitespace-separated term in either order across folder paths', () => {
    let axis = setup();
    axis.type('MARine\t  wash');
    assert.deepEqual(axis.rows(), ['(Add All)', 'nested/folder/Marine Wash', 'mix/Ultramarine Wash']);
    axis.type('wash\n FOLDER\u00a0MARINE');
    assert.deepEqual(axis.rows(), ['nested/folder/Marine Wash']);
    axis.type('wash missing');
    assert.deepEqual(axis.rows(), []);
});

test('treats the whole active value as one query with the caret inside a term', () => {
    let axis = setup();
    axis.type('marine', 3);
    assert.ok(axis.rows().includes('mix/Ultramarine'));
    axis.type('marwash', 3);
    assert.deepEqual(axis.rows(), [], 'disjoint fragments do not match one unbroken term');
    axis.type('Folder marine wash\u00a0\n');
    assert.deepEqual(axis.rows(), ['nested/folder/Marine Wash']);
});

test('keyboard selection preserves SKIP and surrounding comma-separated values', () => {
    let axis = setup();
    let before = 'control/Stone,';
    let active = ' SKIP: nested/folder/Marine';
    let after = ', control/Stone';
    axis.type(before + active + after, (before + active).length);
    assert.deepEqual(axis.rows(), [
        '(Add All)', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers'
    ]);
    axis.press('ArrowDown');
    axis.press('ArrowDown');
    axis.press('Enter');
    assert.ok(axis.input.innerText.startsWith(before));
    assert.ok(axis.input.innerText.endsWith(after));
    assert.equal(axis.input.innerText.split(',')[1].trim(), 'SKIP: nested/folder/Marine Wash');
    assert.deepEqual(axis.rows(), [
        '(Add All)', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers'
    ]);
    axis.press('Escape');
    assert.deepEqual(axis.rows(), []);
});

test('Add All preserves the double-pipe separator and inserts values in search order', () => {
    let axis = setup();
    let before = 'control/Stone ||';
    let active = ' nested/folder/Marine';
    let after = '|| control/Stone';
    axis.type(before + active + after, (before + active).length);
    // An exact path is marked as added. The bulk action inserts the remaining suggestions.
    assert.deepEqual(axis.rows(), [
        '(Add All)', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers'
    ]);
    axis.press('Tab');
    assert.deepEqual(axis.input.innerText.split('||').map(value => value.trim()), [
        'control/Stone', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers', 'control/Stone'
    ]);
    assert.deepEqual(axis.rows(), ['nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers']);
    axis.press('Escape');
    assert.deepEqual(axis.rows(), []);
});

test('only additions above 100 LoRAs need confirmation, including Favorites and Fill', () => {
    let names = Array.from({ length: 101 }, (_, i) => `fiction/LoRA ${i}`);
    let prompts = [];
    let accept = false;
    let confirm = message => { prompts.push(message); return accept; };
    let axis = setup({ values: names, favorites: names, confirm });
    axis.focus();
    axis.clickRow('(Add All Favorites: 101)');
    axis.clickRow('(Add All)');
    axis.fill();
    assert.equal(axis.input.innerText, '');
    assert.deepEqual(prompts, Array(3).fill('Add 101 LoRAs to this axis?'));
    accept = true;
    axis.clickRow(names[0]);
    axis.clickRow('(Add All Favorites: 100)');
    assert.equal(prompts.length, 3);
    assert.deepEqual(axis.input.innerText.split(', '), names);
    axis.eraseTo('');
    axis.focus();
    axis.clickRow('(Add All)');
    assert.equal(prompts.length, 4);
    assert.deepEqual(axis.input.innerText.split(', '), names);
});

test('editing and clearing a 14,000-LoRA Classic axis keeps the picker closed', () => {
    let names = Array.from({ length: 14000 }, (_, i) => `fiction/LoRA ${i}`);
    let axis = setup({ values: names, confirm: message => message == 'Add 14000 LoRAs to this axis?' });
    axis.fill();
    assert.equal(axis.input.innerText, names.join(', '));
    assert.equal(axis.input.innerHTML, '');
    axis.eraseTo(names.slice(0, -1).join(', '));
    assert.equal(axis.input.innerText.split(', ').length, 13999);
    assert.deepEqual(axis.rows(), []);
    axis.eraseTo('');
    assert.equal(axis.input.innerText, '');
    assert.deepEqual(axis.rows(), []);
    assert.equal(axis.requests.length, 0);
});

for (let axisId of ['loras', 'model', 'vae', 'labels']) {
    test(`${axisId} axis keeps a deep midword match beyond 100 same-rank rows`, () => {
        let deep = 'fiction/studio/archive/drawer/shelf/chest/Ultramarine Dew';
        let decoys = Array.from({ length: 130 }, (_, index) => `fiction/archive/Ultramarine ${index}`);
        let axis = setup({ axisId, values: [...loras, ...decoys, deep] });
        axis.type('marine');
        assert.deepEqual(axis.rows().slice(1, 7), [
            'nested/folder/Marine', 'nested/folder/Marine Wash', 'studio/Marinebloom',
            'nested/folder/Marine Layers', 'sets/z/Soft-Marine', 'sets/a/Soft_Marine'
        ]);
        axis.type('lTrAmAr');
        assert.equal(axis.rows().length, 134);
        assert.equal(axis.rows().at(-1), deep);
        axis.type('DEW    lTrAmAr\t cHEST');
        assert.deepEqual(axis.rows(), [deep]);
        assert.ok(!axis.input.innerHTML.includes('grid-gen-axis-input-value-invalid'));
    });
}

/** Returns a fixture page in ListModels format. */
function listing(names, total = names.length, depthLimited = false) {
    return { files: names.map(name => ({ name })), returned: names.length, total, depth_limited: depthLimited, scan_succeeded: true };
}

test('filters before ranking and Add All using the main checkpoint and accepted classes', async () => {
    let exact = 'nested/folder/Marine';
    let prefix = 'nested/folder/Marine Wash';
    let wordStart = 'sets/z/Soft-Marine';
    let midword = 'mix/Ultramarine';
    let axis = setup({
        values: [midword, exact, wordStart, prefix],
        compatByName: { [exact]: 'ink/lora', [prefix]: 'chalk/lora', [wordStart]: 'ink/lora', [midword]: 'chalk/lora' },
        listLoras: ({ compat }, reply) => {
            let byClass = { chalk: [midword, prefix], ink: [exact, wordStart] };
            reply(listing(compat.split(',').flatMap(id => byClass[id])));
        }
    });
    axis.setGridModel(otherCheckpoint);
    axis.setMainModel(checkpoint, 'chalk');
    await axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', prefix, midword]);
    assert.equal(axis.press('Tab'), true);
    assert.equal(axis.input.innerText, [prefix, midword].join(', '));

    axis.setMainModel(otherCheckpoint, 'ink');
    await axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, wordStart]);

    await Promise.resolve(); // Let the Classic per-task active class cache clear before changing inputs.
    axis.setRefiner(checkpoint);
    await axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, prefix, wordStart, midword]);
    assert.deepEqual(axis.requests.map(request => request.compat), ['chalk', 'ink', 'chalk,ink']);
});

test('uses relevance order with a cleared or unclassed main checkpoint', async () => {
    let exact = 'nested/folder/Marine';
    let prefix = 'nested/folder/Marine Wash';
    let axis = setup({
        values: [prefix, exact],
        listLoras: ({ compat }, reply) => {
            assert.equal(compat, 'chalk');
            reply(listing([prefix]));
        }
    });
    axis.setMainModel(checkpoint, 'chalk');
    await axis.type('marine');
    assert.deepEqual(axis.rows(), [prefix]);

    axis.setRefiner(checkpoint);
    axis.clearMainSelection();
    axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, prefix], 'a cleared selector ignores the previous checkpoint metadata');

    axis.setMainModel(otherCheckpoint, null);
    axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, prefix], 'unknown checkpoint metadata falls back to relevance');
    assert.deepEqual(axis.requests.map(request => request.compat), ['chalk', ''], 'fallbacks share one unfiltered preview catalog');
});

test('uses browser folder evidence for unclassed LoRAs, including in the empty lookup', async () => {
    let blocked = 'ink-set/archive/Marine Sketch';
    let mixed = 'mixed-set/archive/Marine Sketch';
    let checkpointEvidence = 'checkpoint-set/archive/Marine Sketch';
    let noEvidence = 'unmarked/archive/Marine Sketch';
    let topLevel = 'Marine Sketch';
    let evidence = ['ink-set/Stone', 'mixed-set/Slate', 'mixed-set/Clay'];
    let axis = setup({
        values: [blocked, mixed, checkpointEvidence, noEvidence, topLevel, ...evidence],
        compatByName: { [evidence[0]]: 'ink/lora', [evidence[1]]: 'ink/lora', [evidence[2]]: 'chalk/lora' },
        listLoras: ({ compat, search }, reply) => {
            assert.equal(compat, 'chalk');
            assert.equal(search, '', 'retrieve the browser inclusion set independently of the axis query');
            // ListModels keeps mixed and checkpoint-backed folders with accepted evidence.
            // The blocked folder only has ink. The unmarked folder and root have no evidence.
            reply(listing([checkpointEvidence, mixed, noEvidence, topLevel, evidence[2]]));
        }
    });
    axis.setMainModel(checkpoint, 'chalk');
    await axis.focus();
    assert.deepEqual(axis.rows(), ['(Add All)', mixed, checkpointEvidence, noEvidence, topLevel, evidence[2]]);
    await axis.type('marine sketch');
    assert.deepEqual(axis.rows(), ['(Add All)', mixed, checkpointEvidence, noEvidence, topLevel]);
    await axis.type('');
    assert.deepEqual(axis.rows(), ['(Add All)', mixed, checkpointEvidence, noEvidence, topLevel, evidence[2]]);
    assert.equal(axis.requests.length, 1, 'reuse the filtered catalog as the query changes');
    axis.fill();
    assert.deepEqual(axis.input.innerText.split(', '), [blocked, mixed, checkpointEvidence, noEvidence, topLevel, ...evidence]);
});

test('shows a non-selectable hint for zero compatible matches and validates against all values', async () => {
    let valid = 'fiction/Blue Wash';
    let incompatible = 'fiction/Red Wash';
    let axis = setup({ values: [valid, incompatible], listLoras: (_, reply) => reply(listing([valid])) });
    axis.setMainModel(checkpoint, 'chalk');
    await axis.type(incompatible);
    assert.deepEqual(axis.rows(), []);
    assert.equal(axis.hint(), 'No compatible LoRAs');
    assert.ok(!axis.input.innerHTML.includes('grid-gen-axis-input-value-invalid'));
    for (let key of ['ArrowDown', 'ArrowUp', 'Enter', 'Tab']) {
        assert.equal(axis.press(key), false, `the hint does not handle ${key}`);
    }
    assert.equal(axis.input.innerText, incompatible);
    await axis.type('blue');
    assert.deepEqual(axis.rows(), [valid]);
    assert.equal(axis.hint(), undefined);
});

test('reads every compatibility page and includes deeply nested rows', async () => {
    let root = 'Marine Root.safetensors';
    let shallow = 'fiction/Marine Shallow.safetensors';
    let deep = 'fiction/' + 'tray/'.repeat(20) + 'Marine Deep.safetensors';
    let remote = 'fiction/Marine Remote.safetensors';
    let fillers = Array.from({ length: 5000 }, (_, index) => `fiction/Clay ${String(index).padStart(4, '0')}.safetensors`);
    let axis = setup({
        values: [shallow, deep, root, ...fillers],
        listLoras: ({ offset, search }, reply) => {
            let matches = search == '/' ? [...fillers, remote, shallow, deep] : [...fillers, remote, shallow, root];
            reply(listing(matches.slice(offset, offset + 5000), matches.length, !search));
        }
    });
    axis.setMainModel(checkpoint, 'chalk');
    await axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', shallow, deep, root], 'includes only the root, shallow and deep inventory rows');
    assert.deepEqual(axis.requests.map(request => [request.search, request.offset]), [['', 0], ['', 5000], ['/', 0], ['/', 5000]]);
});

test('follows ListModels compatibility for MiniMax H3 Image', async () => {
    let excluded = 'fiction/Pigment Motion.safetensors';
    let accepted = 'archive/Pigment Still.safetensors';
    let axis = setup({
        values: [excluded, accepted],
        compatByName: { [excluded]: 'minimax-h3/lora' },
        listLoras: ({ compat }, reply) => {
            assert.equal(compat, 'minimax-h3-image');
            reply(listing([accepted]));
        }
    });
    axis.setMainModel(checkpoint, 'minimax-h3-image');
    await axis.type('pigment');
    assert.deepEqual(axis.rows(), [accepted]);
});

test('discards a pending response after the main checkpoint changes', async () => {
    let blue = 'fiction/Blue Wash';
    let red = 'fiction/Red Wash';
    let pending = new Map();
    let axis = setup({
        values: [blue, red],
        listLoras: ({ compat }, reply) => pending.set(compat, reply)
    });
    axis.setMainModel(checkpoint, 'chalk');
    axis.type('wash');
    axis.setMainModel(otherCheckpoint, 'ink');
    axis.type('wash');
    assert.deepEqual(axis.rows(), [], 'no unfiltered rows while compatibility is pending');
    pending.get('ink')(listing([red]));
    await Promise.resolve();
    assert.deepEqual(axis.rows(), [red]);
    pending.get('chalk')(listing([blue]));
    await Promise.resolve();
    assert.deepEqual(axis.rows(), [red], 'the older response cannot replace the current suggestions');
});

test('second LoRA selectors emit grouped real modes and survive config reload', () => {
    let axis = setup();
    let choices = axis.selectorOptions();
    for (let option of [['loras2', 'LoRAs 2'], ['loraweights2', 'LoRAs 2 Weights'], ['lorasectionconfinement2', 'LoRAs 2 Section']]) {
        assert.deepEqual(choices.find(choice => choice[0] == option[0]), option);
    }
    let rawAxes = [
        ['loras', 'control/Stone, mix/Ultramarine || studio/Marinebloom'],
        ['loraweights', '0.5'],
        ['lorasectionconfinement', '1'],
        ['loraweights2', '0.8, 1'],
        ['loras2', 'SKIP: mix/Ultramarine, nested/folder/Marine, sets/z/Soft-Marine'],
        ['lorasectionconfinement2', '2, SKIP: 3']
    ];
    for (let [index, [id, value]] of rawAxes.entries()) {
        axis.setAxis(index, id, value);
    }
    let payload = axis.generate();
    assert.equal(payload.pinnedGridLoras, 0);
    assert.deepEqual(payload.baseParams, { model: checkpoint, loras: ['base/Ink'], loraweights: ['0.7'] });
    assert.deepEqual(payload.gridAxes, rawAxes.map(([mode, vals]) => ({
        mode: mode.replace(/2$/, ''), vals, loraGroup: mode.endsWith('2') ? 'loras2' : 'loras'
    })));
    assert.deepEqual(payload.saveConfig.axes, rawAxes.map(([mode, values]) => ({ mode, values })));
    axis.reload(payload.saveConfig);
    let restored = axis.generate();
    assert.deepEqual(restored.gridAxes, payload.gridAxes);
    assert.deepEqual(restored.saveConfig, payload.saveConfig);
    assert.equal(restored.pinnedGridLoras, 0);
    assert.deepEqual(axis.errors, []);
});

test('Classic can run a Simple save with both pickers and a one-cell stack', () => {
    let url = new URL('../Assets/m/m_grid.js', import.meta.url);
    let simple = new Script(readFileSync(url, 'utf8') + '\nmGrid;', { filename: fileURLToPath(url) }).runInNewContext();
    simple.selected = {
        loras: ['fiction/Ink, fiction/Wash'], loraconfinement: ['3'],
        loras2: ['fiction/Stone', 'fiction/Clay'], loraweights2: ['0.4', '1']
    };
    let classic = setup();
    classic.reload(simple.getSaveConfig());
    let payload = classic.generate();
    assert.deepEqual(payload.gridAxes, [
        { mode: 'loras', vals: 'fiction/Ink, fiction/Wash||', loraGroup: 'loras' },
        { mode: 'lorasectionconfinement', vals: '3', loraGroup: 'loras' },
        { mode: 'loras', vals: 'fiction/Stone||fiction/Clay', loraGroup: 'loras2' },
        { mode: 'loraweights', vals: '0.4,1', loraGroup: 'loras2' }
    ]);
    assert.equal(simple.applyConfig(payload.saveConfig).length, 0);
    assert.deepEqual(structuredClone(simple.getSaveConfig().axes), payload.saveConfig.axes);
});

test('a fixed second picker keeps its controls alongside a varying first picker', () => {
    let axis = setup();
    axis.setAxis(0, 'loras2', 'fiction/Ink, fiction/Wash ||');
    axis.setAxis(1, 'labels', 'a,b');
    axis.setAxis(2, 'loras', 'fiction/Stone, fiction/Clay');
    axis.setAxis(3, 'loraweights2', '0.4');
    let payload = axis.generate();
    assert.deepEqual(payload.gridAxes, [
        { mode: 'loras', vals: 'fiction/Ink, fiction/Wash ||', loraGroup: 'loras2' },
        { mode: 'labels', vals: 'a,b' },
        { mode: 'loras', vals: 'fiction/Stone, fiction/Clay', loraGroup: 'loras' },
        { mode: 'loraweights', vals: '0.4', loraGroup: 'loras2' }
    ]);
    assert.equal(payload.pinnedGridLoras, 0);
    axis.setAxis(2, 'loras', ' ');
    payload = axis.generate();
    assert.ok(!Object.hasOwn(payload, 'pinnedGridLoras'));
    assert.deepEqual(payload.gridAxes, [
        { mode: 'loras', vals: 'fiction/Ink, fiction/Wash ||' },
        { mode: 'labels', vals: 'a,b' },
        { mode: 'loraweights', vals: '0.4' }
    ]);
});

test('duplicate plain axes and single LoRA pickers retain legacy payloads', () => {
    for (let modes of [['loras', 'loras'], ['loras'], ['loras2']]) {
        let axis = setup({ axisId: modes[0] });
        for (let [index, mode] of modes.entries()) {
            axis.setAxis(index, mode, loras[index]);
        }
        let payload = axis.generate();
        assert.deepEqual(payload.gridAxes, modes.map((_, index) => ({ mode: 'loras', vals: loras[index] })));
        assert.ok(!Object.hasOwn(payload, 'pinnedGridLoras'));
        assert.deepEqual(axis.errors, []);
    }
});

test('second LoRA controls require a populated second picker', () => {
    for (let control of ['loraweights2', 'lorasectionconfinement2']) {
        let axis = setup();
        axis.setAxis(0, 'loras', loras[0]);
        axis.setAxis(1, 'loras2', ' ');
        axis.setAxis(2, control, '1');
        assert.equal(axis.generate(), undefined);
        assert.equal(axis.generated.length, 0);
        assert.equal(axis.errors.length, 1);
        assert.match(axis.errors[0], /LoRAs 2/);
    }
});

test('a second picker cannot claim first-picker controls or mix with duplicate first pickers', () => {
    let axis = setup({ axisId: 'loras2' });
    axis.setAxis(0, 'loras2', loras[0]);
    axis.setAxis(1, 'loraweights', '0.7');
    assert.equal(axis.generate(), undefined);
    assert.match(axis.errors[0], /LoRAs /);
    axis.setAxis(2, 'loras', loras[1]);
    axis.setAxis(3, 'loras', loras[2]);
    assert.equal(axis.generate(), undefined);
    assert.match(axis.errors[1], /only once/);
    assert.equal(axis.generated.length, 0);
});

test('LoRAs 2 uses compatibility ranking, lazy thumbnails, and keyboard selection', async () => {
    let [exact, prefix, placeholder, excluded] = ['fiction/Marine', 'fiction/Marine Wash', 'fiction/Marine Layers', 'fiction/Marine Stone'];
    let url = '/ViewSpecial/LoRA/fiction/Marine.safetensors?editid=7';
    let axis = setup({
        axisId: 'loras2',
        values: [prefix, excluded, placeholder, exact],
        listLoras: ({ compat }, reply) => {
            assert.equal(compat, 'chalk');
            reply({
                ...listing([exact, prefix, placeholder]),
                files: [{ name: exact, preview_image: url }, { name: prefix }, { name: placeholder, preview_image: 'imgs/model_placeholder.jpg' }]
            });
        }
    });
    axis.setMainModel(checkpoint, 'chalk');
    await axis.type('SKIP: marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, prefix, placeholder]);
    let thumbs = axis.thumbs();
    assert.equal(thumbs.length, 1);
    assert.equal(thumbs[0].parent.innerText, exact);
    assert.equal(thumbs[0].src, url);
    assert.equal(thumbs[0].loading, 'lazy');
    thumbs[0].emit('error');
    assert.deepEqual(axis.thumbs(), []);
    assert.equal(axis.press('ArrowDown'), true);
    assert.equal(axis.press('Enter'), true);
    assert.equal(axis.input.innerText, 'SKIP: ' + exact);
    await axis.type('marine');
    assert.equal(axis.press('Tab'), true);
    assert.equal(axis.input.innerText, [exact, prefix, placeholder].join(', '));
    await axis.type('');
    axis.fill();
    assert.equal(axis.input.innerText, [prefix, excluded, placeholder, exact].join(', '));
    assert.ok(!axis.input.innerHTML.includes('grid-gen-axis-input-value-invalid'));
    assert.equal(axis.requests.length, 1);
});

test('unfiltered previews decorate immediate LoRA results and never other model types', async () => {
    let name = 'fiction/Marine';
    let url = '/fiction-preview.jpg';
    let pending;
    let axis = setup({
        values: [name],
        listUnfiltered: ({ compat }, reply) => {
            assert.equal(compat, '');
            pending = reply;
        }
    });
    axis.type('marine');
    assert.deepEqual(axis.rows(), [name]);
    assert.deepEqual(axis.thumbs(), []);
    pending({ ...listing([name]), files: [{ name, preview_image: url }] });
    await Promise.resolve();
    assert.equal(axis.thumbs().length, 1);
    assert.equal(axis.thumbs()[0].src, url);
    for (let axisId of ['model', 'vae']) {
        let other = setup({ axisId, values: [name] });
        other.type('marine');
        assert.deepEqual(other.rows(), [name]);
        assert.deepEqual(other.thumbs(), []);
        assert.deepEqual(other.requests, []);
    }
});
