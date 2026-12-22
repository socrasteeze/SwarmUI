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
let modelsScript = new Script(readFileSync(modelsSource, 'utf8') + '\n({ modelsHelpers, currentModelHelper });', { filename: fileURLToPath(modelsSource) });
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

    /** Accepts select options. The test sets the selected value directly. */
    add() {}

    /** Registers the event handler for this test's interaction. */
    addEventListener(name, handler) {
        this.listeners.set(name, handler);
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
function setup({ axisId = 'loras', values = loras, compatByName = {} } = {}) {
    let cursor = -1;
    let elements = new Map();
    let modelNames = axisId == 'model' ? values : [checkpoint, otherCheckpoint];
    let coreModelMap = { LoRA: axisId == 'loras' ? values : loras, 'Stable-Diffusion': modelNames, VAE: values };
    let axes = [
        { name: 'LoRAs', id: 'loras', type: 'list', subtype: 'LoRA', values: [] },
        { name: 'Model', id: 'model', type: 'model', subtype: 'Stable-Diffusion' },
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
        coreModelMap,
        isParamAdvanced: () => false,
        document: { createElement: () => new Element(), addEventListener() {} },
        Option: class {}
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
        showPopover: () => {},
        hidePopover: () => {}
    });
    stubBrowser.runInContext(context);
    let { modelsHelpers, currentModelHelper } = modelsScript.runInContext(context);
    modelsHelpers.loadClassesFromServer({
        'Stable-Diffusion': modelNames.map(name => [`${name}.safetensors`, name == otherCheckpoint ? 'ink' : 'chalk']),
        LoRA: coreModelMap.LoRA.map(name => [`${name}.safetensors`, compatByName[name]])
    }, [{ id: 'chalk' }, { id: 'ink' }], [
        { id: 'chalk', compat_class: 'chalk' }, { id: 'ink', compat_class: 'ink' },
        { id: 'chalk/lora', compat_class: 'chalk' }, { id: 'ink/lora', compat_class: 'ink' }
    ]);
    let grid = script.runInContext(context);
    grid.mainDiv = new Element();
    grid.axisDiv = new Element();
    grid.addAxis();

    /** Selects a parameter in the requested Grid axis. */
    function selectAxis(index, id) {
        let [selector, input] = grid.axisDiv.children[index].children;
        selector.value = id;
        selector.emit('change');
        return input;
    }

    /** Dispatches typing at the given caret position and verifies that the handler restores it. */
    function typeInput(input, text, position) {
        input.innerText = text;
        cursor = position;
        input.emit('input');
        assert.equal(cursor, position, 'the input handler restores the caret');
    }

    let input = selectAxis(0, axisId);

    return {
        input,
        type(text, at = text.length) {
            typeInput(input, text, at);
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
        press(key) {
            input.emit('keydown', { key, preventDefault() {}, stopPropagation() {} });
        },
        rows() {
            return grid.mainDiv.getElementsByClassName('sui_popover_model_button').map(row => row.innerText);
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
    assert.deepEqual(axis.rows(), []);
});

test('Add All preserves the double-pipe separator and inserts values in search order', () => {
    let axis = setup();
    let before = 'control/Stone ||';
    let active = ' nested/folder/Marine';
    let after = '|| control/Stone';
    axis.type(before + active + after, (before + active).length);
    assert.equal(axis.rows()[0], '(Add All)');
    axis.press('Tab');
    assert.deepEqual(axis.input.innerText.split('||').map(value => value.trim()), [
        'control/Stone', 'nested/folder/Marine', 'nested/folder/Marine Wash', 'nested/folder/Marine Layers', 'control/Stone'
    ]);
    assert.deepEqual(axis.rows(), []);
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

test('ranks LoRA compatibility before relevance using the main checkpoint', () => {
    let exact = 'nested/folder/Marine';
    let prefix = 'nested/folder/Marine Wash';
    let wordStart = 'sets/z/Soft-Marine';
    let midword = 'mix/Ultramarine';
    let unknown = 'sets/a/Soft_Marine';
    let axis = setup({ values: [midword, unknown, exact, wordStart, prefix], compatByName: {
        [exact]: 'ink/lora', [prefix]: 'chalk/lora', [wordStart]: 'ink/lora', [midword]: 'chalk/lora'
    } });
    let relevance = ['(Add All)', exact, prefix, unknown, wordStart, midword];
    axis.type('marine');
    assert.deepEqual(axis.rows(), relevance, 'without a checkpoint, relevance sets the order');

    axis.setGridModel(otherCheckpoint);
    axis.setMainModel(checkpoint, 'chalk');
    axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', prefix, midword, exact, unknown, wordStart]);

    axis.setMainModel(otherCheckpoint, 'ink');
    axis.type('marine');
    assert.deepEqual(axis.rows(), ['(Add All)', exact, wordStart, prefix, unknown, midword]);

    axis.clearMainSelection();
    axis.type('marine');
    assert.deepEqual(axis.rows(), relevance, 'a cleared selector ignores the previous checkpoint metadata');

    axis.setMainModel(checkpoint, null);
    axis.type('marine');
    assert.deepEqual(axis.rows(), relevance, 'unknown checkpoint metadata falls back to relevance');
});

test('keeps relevance order when LoRA compatibility metadata is missing', () => {
    let axis = setup();
    axis.setMainModel(checkpoint, 'chalk');
    axis.type('marine wash');
    assert.deepEqual(axis.rows(), ['(Add All)', 'nested/folder/Marine Wash', 'mix/Ultramarine Wash']);
});
