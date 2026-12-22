/** Offline tests for searchable Classic dropdowns, TagDex, and the metadata scanner. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

/** Supplies the element operations used by the real dropdown and suggestions handlers. */
class Element {
    children = [];
    style = {};
    dataset = {};
    listeners = new Map();
    classList = new Set();
    scrollTop = 0;
    offsetTop = 0;
    offsetWidth = 120;
    offsetHeight = 20;
    selectedIndex = -1;
    innerText = '';

    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.classList.contains = name => this.classList.has(name);
        this.classList.remove = name => this.classList.delete(name);
    }

    set className(value) {
        this.classList.clear();
        for (let name of value.split(' ')) {
            this.classList.add(name);
        }
    }
    set innerHTML(value) { this.replaceChildren(); this.innerText = value.replace(/<[^>]*>/g, ''); }
    set textContent(value) { this.innerText = value; }
    get options() { return this.children; }
    getBoundingClientRect() { return { x: 20, y: 30 }; }
    closest() { return null; }
    setAttribute() {}
    focus() {}
    append(...children) { for (let child of children) { this.appendChild(child); } }
    appendChild(child) { child.parent = this; this.children.push(child); }
    replaceChildren() { this.children = []; }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(name, event) { this.listeners.get(name)(event); }
    click() { this.emit('click'); }

    getElementsByClassName(name) {
        let matches = [];
        for (let child of this.children) {
            if (child.classList.has(name)) {
                matches.push(child);
            }
            matches.push(...child.getElementsByClassName(name));
        }
        return matches;
    }

    querySelector(selector) { return this.getElementsByClassName(selector.substring(1))[0]; }
}

let controls = new Map();
let lastChanged;
let approvals = [];
let approveScan = true;
let context = vm.createContext({
    document: {
        createElement: tag => new Element(tag),
        getElementById: id => controls.get(id),
        body: new Element('body'),
        addEventListener() {}
    },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener() {} },
    getComputedStyle: () => ({ fontSize: '16px' }),
    triggerChangeFor: element => { lastChanged = element; },
    confirm: message => { approvals.push(message); return approveScan; }
});

let scripts = [
    'src/wwwroot/js/util.js',
    'src/wwwroot/js/genpage/helpers/ui_improvements.js',
    'src/BuiltinExtensions/TagDex/Assets/tagdex_editor.js'
];
for (let path of scripts) {
    vm.runInContext(readFileSync(path, 'utf8'), context, { filename: path });
}

let utilitySource = readFileSync('src/wwwroot/js/genpage/utiltab.js', 'utf8');
let scannerSource = utilitySource.slice(utilitySource.indexOf('class ModelMetadataScanner'), utilitySource.indexOf('modelMetadataScanner = new ModelMetadataScanner()'));
let modelSource = readFileSync('src/wwwroot/js/genpage/gentab/models.js', 'utf8');
let cleanNameStart = modelSource.indexOf('function cleanModelName(');
let cleanNameSource = modelSource.slice(cleanNameStart, modelSource.indexOf('\n}', cleanNameStart) + 2);
vm.runInContext(`${scannerSource}\n${cleanNameSource}\nglobalThis.ModelMetadataScanner = ModelMetadataScanner;`, context);

let regular = [
    'samples/Ultramarine', 'samples/Soft-Marine', 'samples/Marine Layers', 'samples/Marine',
    'samples/Marinebloom', 'samples/Soft_Marine', 'studio/styles/set/paint/Ultramarine Wash'
];
let midWord = Array.from({ length: 135 }, (_, index) => `samples/Ultramarine ${index}`);
let deep = 'studio/styles/set/paint/archive/ink/Ultramarine Beacon';
let names = [...regular, ...midWord, deep];
let ranked = [regular[3], regular[2], regular[4], regular[1], regular[5], regular[0], regular[6]];

/** Exercises rank order, all terms, a large match set, and a query with a unique deep hit. */
function verifyQueries(search, display = name => name) {
    assert.deepEqual(search('mARinE').slice(0, 7), ranked.map(display));
    assert.deepEqual(search('wASH\tLTRAmar STYLES'), [display(regular[6])]);
    let broad = search('LTRAmar');
    assert.equal(broad.length, midWord.length + 3);
    assert.equal(broad.at(-1), display(deep));
    assert.deepEqual(search('BEAC  ltramar'), [display(deep)]);
    assert.deepEqual(search('wash missing'), []);
}

let dropdowns = [
    ['Main checkpoint', 'current_model'], ['Preset model parameter', 'preset_input_model'],
    ['Utilities base model', 'lora_extractor_base_model'],
    ['Utilities other model', 'lora_extractor_other_model'], ['TensorRT checkpoint', 'tensorrt_model_select'],
    ['YOLO segment model', 'text_prompt_segment_model'], ['Default VAE settings', 'usersettings_vaes.defaultsdxlvae'],
    ['Interrogate WD14 model', 'interrogate_model']
];
let modelParameters = [
    'Model', 'Negative Model', 'Refiner Model', 'Regional Object Inpainting Model', 'Segment Model',
    'Video Model', 'Video Swap Model', 'Video Extend Model', 'Video Extend Swap Model',
    'VAE', 'Refiner VAE', 'ControlNet Model', 'ControlNet Two Model', 'ControlNet Three Model',
    'CLIP-L Model', 'CLIP-G Model', 'CLIP-Vision Model', 'T5-XXL Model', 'LLaVA Model', 'LLaMA Model',
    'Qwen Model', 'Ling Model', 'Mistral Model', 'Gemma Model', 'GPT-OSS Model',
    'Pixel Decoder Model', 'SeedVR Model', 'Use IP-Adapter', 'Use Style Model', 'GLIGEN Model', 'Refiner Upscale Method'
];
for (let label of modelParameters) {
    dropdowns.push([`${label} parameter`, `input_${label.toLowerCase().replace(/[^a-z]/g, '')}`]);
}

for (let [label, id] of dropdowns) {
    test(`${label} uses the shared Classic dropdown search`, () => {
        let select = new Element('select');
        select.id = id;
        let isSegment = id == 'text_prompt_segment_model';
        let display = name => isSegment ? `${name} (YOLOv8)` : name;
        for (let name of names) {
            let option = new Element('option');
            option.value = isSegment ? `yolo-${name}` : name;
            option.innerText = display(name);
            select.appendChild(option);
        }
        assert.ok(context.uiImprover.shouldAlterSelect(select));
        context.uiImprover.onSelectClicked(select, { preventDefault() {}, stopPropagation() {} });
        let popover = context.uiImprover.lastPopover;
        let search = query => {
            popover.textInput.value = query;
            popover.textInput.emit('input');
            return Array.from(popover.possible(), element => element.innerText);
        };
        assert.deepEqual(search(''), names.map(display));
        verifyQueries(search, display);
        search('BEAC ltramar');
        popover.textInput.emit('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
        assert.equal(lastChanged, select);
        assert.equal(select.options.find(option => option.selected).value, isSegment ? `yolo-${deep}` : deep);
        assert.equal(popover.popover, null);
    });
}

let files = names.map(name => `${name}.safetensors`);
test('TagDex Classic searches the current complete LoRA list and inserts a picked name', () => {
    context.coreModelMap = { LoRA: [] };
    let row = context.tagDexCharacterEditor.loraRow({}, [], [], false, () => {});
    let nameField = row.children[0].children[0];
    let suggestions = row.children[1];
    context.coreModelMap = { LoRA: files };
    let search = query => {
        nameField.value = query;
        nameField.emit('input');
        return suggestions.children.map(button => button.innerText);
    };
    verifyQueries(search);
    search('BEAC ltramar');
    suggestions.children[0].click();
    assert.equal(nameField.value, deep);
    assert.equal(suggestions.hidden, true);
});

test('TagDex Simple preserves its prior list and raw substring limit', () => {
    let row = context.tagDexCharacterEditor.loraRow({}, files, files.map(name => name.toLowerCase()), true, () => {});
    let nameField = row.children[0].children[0];
    let suggestions = row.children[1];
    nameField.value = 'ltramar';
    nameField.emit('input');
    assert.equal(suggestions.children.length, 100);
    assert.equal(suggestions.children[0].innerText, regular[0]);
    nameField.value = 'beac ltramar';
    nameField.emit('input');
    assert.equal(suggestions.hidden, true);
});

test('Metadata scanner filters and ranks the full subtype list before asking to scan', () => {
    for (let id of ['button', 'subtype', 'date', 'requirements', 'replace', 'filter', 'result']) {
        controls.set(`util_modelmetadatascanner_${id}`, new Element('input'));
    }
    context.coreModelMap = { LoRA: ['(None)', ...files], VAE: ['samples/Other.safetensors'] };
    let scanner = new context.ModelMetadataScanner();
    let matches;
    scanner.runForList = rows => { matches = Array.from(rows, row => row.name); };
    let search = query => {
        matches = undefined;
        scanner.nameFilter.value = query;
        scanner.run();
        return matches || [];
    };
    scanner.subTypeSelector.value = 'LoRA';
    verifyQueries(search, name => `${name}.safetensors`);
    scanner.subTypeSelector.value = 'all';
    assert.deepEqual(search('studio/*/Ultramarine Beacon.safetensors'), [`${deep}.safetensors`]);
    assert.deepEqual(search('other'), ['samples/Other.safetensors']);
    let approvalCount = approvals.length;
    assert.deepEqual(search('missing'), []);
    assert.equal(approvals.length, approvalCount);
    assert.match(scanner.resultArea.innerText, /No models match/);
    approveScan = false;
    assert.deepEqual(search('beac ltramar'), []);
    assert.match(approvals.at(-1), /1 matching model/);
});
