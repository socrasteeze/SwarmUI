/**
 * Plain-Node regression harness for promptenhance.js - no Playwright, no jsdom, no browser at all.
 *
 * Mirrors the mechanics of src/BuiltinExtensions/MobileEnhancements/verify/verify-genpage-loras.mjs: every
 * method under test is pulled out of the real source file by brace-matching (not retyped or reimplemented),
 * then run against a minimal stand-in for the handful of DOM properties and global helpers that specific
 * method actually touches (a fake element exposes .value/.innerText/.style/.classList/.title; global stubs
 * cover document.getElementById and triggerChangeFor). That harness used a real browser (via Playwright)
 * because it was testing jQuery/select2 integration; nothing here touches jQuery, select2, or real layout,
 * so a plain Node object model is enough to exercise the actual logic in each method.
 *
 * Covers the six behaviors the panel contract requires:
 *   1. streaming chunks accumulate in order into the preview (handleFrame, repeated 'chunk' frames)
 *   2. a 'result' frame enables Apply (handleFrame -> setApplyEnabled)
 *   3. a 'conflict' frame never enables Apply (handleFrame -> showConflict -> setApplyEnabled(false))
 *   4. a 'passthrough' frame shows the marker (handleFrame -> showPassthrough)
 *   5. apply() writes the prompt textbox and the provenance JSON (apply -> recordProvenance)
 *   6. a status response with resolved.profile null disables the button with the reason in its title
 *      (applyStatusToButton -> setButtonEnabled)
 *
 * Extended for a later fix pass: an empty/whitespace-only result is treated like passthrough rather than
 * enabling Apply (handleFrame); "notes" render in their own block rather than the preview (handleFrame); and
 * an unhealthy-but-resolved status no longer disables the button, only explains health in its title
 * (applyStatusToButton).
 *
 * Further extended: refreshStatus()'s request-sequence guard against out-of-order ListPromptEnhanceStatus
 * replies - two overlapping requests resolving out of order leave the button in the state of the
 * later-dispatched request, not the later-resolving one, and a stale error reply does not clobber a newer
 * successful reply either.
 *
 * Run with: node src/BuiltinExtensions/PromptEnhance/verify/verify-promptenhance.mjs
 * Exits non-zero if any check fails.
 */
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE_PATH = `${REPO}/src/BuiltinExtensions/PromptEnhance/Assets/promptenhance.js`;
const source = readFileSync(SOURCE_PATH, 'utf8');
let simpleSource = readFileSync(`${REPO}/src/BuiltinExtensions/MobileEnhancements/Assets/m/m_enhance.js`, 'utf8');
let mState = null;
let mUI = null;
let MState = { normalizeGenTarget: () => ({ kind: 'local' }) };

// `buildHost`'s `eval` runs lexically inside this module, so any free variable an extracted method reads
// (recordProvenance reads `document` and `triggerChangeFor` as globals, exactly like the real page does) must
// be declared at this same top level to be in scope - a `let` re-declared inside a test's own block would
// shadow these and never be seen by code eval'd from inside buildHost(). Tests that need different fake
// behavior reassign these (no `let`) rather than redeclaring them.
let document = { getElementById: () => null };
let triggerChangeFor = () => {};
// Read by runAutoEnhance (getRequiredElementById('current_model').value) and by the generate-click tests
// (makeWSRequest, MouseEvent) - reassigned per test the same way document/triggerChangeFor are above.
let getRequiredElementById = () => ({ value: '' });
let getParamById = () => null;
let gen_param_types = [];
let isParamEnabled = () => true;
let getInputVal = input => input.value;
// Generation input the writer-mode image check reads. Null unless a test sets a function.
let getGenInput = null;
let makeWSRequest = () => null;
let setTimeout = (...args) => globalThis.setTimeout(...args).unref();
class EventTargetWithClose extends EventTarget {
    close() {
        this.dispatchEvent(new Event('close'));
    }
}
// Read by refreshStatus() (genericRequest('ListPromptEnhanceStatus', ...)). Reassigned per test the same way
// makeWSRequest is above, so a test can capture the dispatched callbacks and invoke them in whatever order it
// wants to exercise.
let genericRequest = () => {};
let MouseEvent = function(type, init) {
    this.type = type;
    Object.assign(this, init || {});
};
// Read by pref()/setPref() (mode and profile-override persistence). A plain in-memory stand-in for the
// browser's localStorage, keyed the same way.
let localStorage = {
    store: {},
    getItem(key) { return Object.prototype.hasOwnProperty.call(this.store, key) ? this.store[key] : null; },
    setItem(key, value) { this.store[key] = String(value); },
    removeItem(key) { delete this.store[key]; }
};
// Preset list the desktop effective-model lookup reads. Null unless a test sets it.
let currentPresets = null;
// Read by open()'s makeWSRequest error callback. Reassigned per test the same way the others above.
let showError = () => {};

/** Pulls one class method (by name) out of `src` by brace-matching, starting from its "\n    name(" signature
 * line through the end of its body (inclusive). Returns text usable as an object-literal shorthand method,
 * eg "name(args) {\n ... \n}". Throws if the method or a balanced closing brace cannot be found. */
function extractMethod(src, name) {
    let sigIdx = src.indexOf(`\n    ${name}(`);
    if (sigIdx < 0) {
        throw new Error(`method ${name} not found in source`);
    }
    // This method tests JSON object text and therefore contains literal "{" characters. The simple brace
    // counter below intentionally serves the older methods, but cannot distinguish those string bytes from
    // code. Its next class-level doc block is the exact method boundary.
    if (name == 'unwrapEnhanceResult' || name == 'effectiveBackend') {
        let nextDoc = src.indexOf('\n    /**', sigIdx + 1);
        if (nextDoc < 0) {
            throw new Error(`method ${name} has no following class member`);
        }
        return src.slice(sigIdx + 1, nextDoc).trimEnd();
    }
    let i = src.indexOf('{', sigIdx);
    let depth = 0;
    for (let j = i; j < src.length; j++) {
        if (src[j] == '{') {
            depth++;
        }
        else if (src[j] == '}') {
            depth--;
            if (depth == 0) {
                return src.slice(sigIdx + 1, j + 1);
            }
        }
    }
    throw new Error(`unbalanced braces extracting method ${name}`);
}

/** Builds an object out of a set of extracted methods, so they can call each other via `this.otherMethod()`
 * exactly as they do in the real class - eval runs in this function's scope, so the assembled methods still
 * close over whatever fake globals (document, triggerChangeFor) this file has declared at the point of call. */
function buildHost(methodNames, extraProps, methodSource = source) {
    methodNames = [...methodNames];
    if (methodSource == source && methodNames.some(name => name == 'open' || name == 'runAutoEnhance')) {
        methodNames.push('requestEnhancement');
    }
    if (methodSource == simpleSource && methodNames.includes('startRun')) {
        methodNames.push('watchRun', 'showFailure');
    }
    if (methodNames.some(name => name == 'handleFrame' || name == 'applyResult' || name == 'runAutoEnhance')
        && !methodNames.includes('unwrapEnhanceResult')) {
        methodNames.push('unwrapEnhanceResult');
    }
    if (methodNames.some(name => name == 'open' || name == 'runAutoEnhance') && !methodNames.includes('videoRequestFields')) {
        methodNames.push('videoRequestFields');
    }
    if (methodNames.some(name => ['open', 'refreshStatus', 'runAutoEnhance', 'enhanceRequestFields', 'videoRequestFields', 'syncWriteModeLabel', 'fillWriteModeSelect'].includes(name))) {
        let extras = ['enhanceRequestFields', 'referenceImages', 'resolvedWriteMode', 'normalizeWriteMode', 'fillWriteModeSelect', 'isVideoProfile', 'selectedWriteMode', 'autoVideoStyle', 'effectiveModel'];
        if (methodSource == source) {
            extras.push('syncWriteModeLabel', 'syncCaptionStyle', 'isIdeogramProfile', 'captionStyleValue', 'normalizeCaptionStyle');
        }
        for (let extra of extras) {
            if (!methodNames.includes(extra)) {
                methodNames.push(extra);
            }
        }
    }
    if (methodNames.some(name => name == 'open' || name == 'refreshStatus' || name == 'runAutoEnhance')) {
        if (!methodNames.includes('effectiveModel')) {
            methodNames.push('effectiveModel');
        }
        if (!methodNames.includes('syncProfileOverride')) {
            methodNames.push('syncProfileOverride');
        }
    }
    if (methodSource == source && methodNames.some(name => name == 'open' || name == 'handleFrame' || name == 'close' || name == 'runAutoEnhance') && !methodNames.includes('setEnhanceBusy')) {
        methodNames.push('setEnhanceBusy');
    }
    if (methodNames.some(name => name == 'refreshStatus' || name == 'applyWriterEndpoints' || name == 'onWriterChanged' || name == 'fillWriterSelect')) {
        for (let extra of ['applyWriterEndpoints', 'fillWriterSelect', 'writerOptionLabel', 'pref', 'setPref']) {
            if (!methodNames.includes(extra)) {
                methodNames.push(extra);
            }
        }
    }
    if (methodNames.some(name => name == 'open' || name == 'runAutoEnhance' || name == 'onWriterChanged')) {
        if (!methodNames.includes('writerEndpointId')) {
            methodNames.push('writerEndpointId');
        }
        if (!methodNames.includes('pref')) {
            methodNames.push('pref');
        }
    }
    if (methodNames.some(name => ['open', 'runAutoEnhance', 'refreshStatus', 'writerEndpointId', 'syncStatusBackend'].includes(name))) {
        for (let extra of ['effectiveBackend', 'syncStatusBackend']) {
            if (!methodNames.includes(extra)) {
                methodNames.push(extra);
            }
        }
    }
    let pieces = [];
    for (let i = 0; i < methodNames.length; i++) {
        pieces.push(extractMethod(methodSource, methodNames[i]));
    }
    let host = Object.assign({ statusBackend: '', writerEndpoints: [{ id: 'orca-27b' }], endpointOverride: 'orca-27b', statusRequestSeq: 0 }, extraProps);
    eval(`Object.assign(host, {${pieces.join(',')}});`);
    return host;
}

/** Fake select that keeps its options in DOM order. */
function makeModeSelect() {
    return {
        ...makeFakeElement(),
        options: [],
        appendChild(option) { this.options.push(option); },
        replaceChildren() { this.options = []; }
    };
}

/** A fake classList backed by a Set, exposing the same add/remove/contains surface the real one does. */
function makeFakeClassList(initial) {
    let set = new Set(initial || []);
    return {
        add(c) { set.add(c); },
        remove(c) { set.delete(c); },
        contains(c) { return set.has(c); }
    };
}

/** A fake DOM element carrying only the properties the methods under test actually read or write. */
function makeFakeElement() {
    return {
        value: '',
        innerText: '',
        title: '',
        style: { display: '' },
        classList: makeFakeClassList(),
        addEventListener: () => {},
        removeEventListener: () => {},
        setAttribute() {},
        removeAttribute() {},
        dispatched: [],
        dispatchEvent(evt) { this.dispatched.push(evt); }
    };
}

/** A fake click event carrying only what onGenerateClick reads/calls: 'altKey', and counters for whether
 * stopPropagation/preventDefault were invoked. */
function makeFakeClickEvent(altKey) {
    return {
        altKey: altKey || false,
        stoppedCount: 0,
        preventedCount: 0,
        stopPropagation() { this.stoppedCount++; },
        preventDefault() { this.preventedCount++; }
    };
}

/** Builds a host exercising the generate-click interceptor and the auto-enhance path behind it
 * (onGenerateClick -> runAutoEnhance -> applyResult/showConflict/showPassthrough -> dispatchGenerateClick),
 * with sensible fakes for every property those methods touch. `overrides` replaces individual defaults. */
function buildAutoEnhanceHost(overrides) {
    let defaults = {
        mode: 'auto',
        buttonEnabled: true,
        reentryGuard: false,
        autoRunning: false,
        profileOverride: '',
        strength: 'full',
        appliedEnhancedText: null,
        lastResult: null,
        applyEnabled: false,
        generateButtonOriginalText: null,
        clearProvenanceListener: null,
        promptBox: makeFakeElement(),
        generateButton: makeFakeElement(),
        panel: { classList: makeFakeClassList() },
        previewArea: makeFakeElement(),
        notesBlock: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        statusLine: makeFakeElement()
    };
    return buildHost(
        ['onGenerateClick', 'runAutoEnhance', 'setGenerateButtonBusy', 'dispatchGenerateClick', 'applyResult',
            'recordProvenance', 'armProvenanceClearOnEdit', 'resetPanel', 'showPanel', 'showConflict',
            'showPassthrough', 'setApplyEnabled', 'setStatus'],
        Object.assign(defaults, overrides));
}

const results = [];
function check(name, pass, detail) {
    results.push({ name, pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

// ====================================================================================================
// Part 1: streaming chunks accumulate in order into the preview
// ====================================================================================================
{
    let host = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        running: true,
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement()
    });
    host.handleFrame({ status: 'running', profile: 'anima', writer_model: 'qwen3:8b', endpoint: 'laptop' });
    host.handleFrame({ heartbeat: true });
    check('a heartbeat leaves the active stream alone', host.running && !host.previewArea.value);
    let chunks = ['a ', 'cat ', 'sitting ', 'on ', 'a ', 'wall'];
    for (let i = 0; i < chunks.length; i++) {
        host.handleFrame({ chunk: chunks[i] });
    }
    check('chunks accumulate into the preview, in the order they arrived', host.previewArea.value == chunks.join(''), `preview="${host.previewArea.value}"`);
    check('a leading "running" status frame does not touch the preview', !host.previewArea.value.includes('running'), `preview="${host.previewArea.value}"`);
}

// ====================================================================================================
// Part 2: a 'result' frame enables Apply
// ====================================================================================================
{
    let host = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    host.applyButton.classList.add('prompt-enhance-disabled');
    host.handleFrame({
        result: 'a photograph of a cat sitting on a garden wall, soft morning light',
        original: 'cat on a wall', profile: 'anima', pack_version: '1.0.0', writer_model: 'qwen3:8b', endpoint: 'laptop', cached: false
    });
    check('a result frame is written into the preview verbatim', host.previewArea.value == 'a photograph of a cat sitting on a garden wall, soft morning light', `preview="${host.previewArea.value}"`);
    check('a result frame enables Apply', host.applyEnabled === true, `applyEnabled=${host.applyEnabled}`);
    check('...and clears the disabled class from the Apply button', !host.applyButton.classList.contains('prompt-enhance-disabled'), `classes still has prompt-enhance-disabled=${host.applyButton.classList.contains('prompt-enhance-disabled')}`);
    check('the result frame is retained for apply() to use later', host.lastResult != null && host.lastResult.profile == 'anima', JSON.stringify(host.lastResult));

    let canonical = '{"high_level_description":"A blue observatory.","compositional_deconstruction":{"background":"","elements":[]}}';
    for (let prefix of ['', '<lora:sample-style:0.7> __star__ ']) {
        let result = prefix + canonical;
        let ideogramHost = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'apply', 'applyResult', 'recordProvenance', 'armProvenanceClearOnEdit', 'close'], {
            previewArea: makeFakeElement(), statusLine: makeFakeElement(), applyButton: makeFakeElement(),
            applyEnabled: false, lastResult: null, promptBox: makeFakeElement(),
            panel: { classList: makeFakeClassList(['prompt-enhance-panel-open']) }, socket: null, running: false
        });
        ideogramHost.handleFrame({ result, profile: 'ideogram-4', writer_model: 'fixture-writer', endpoint: 'fixture-endpoint' });
        let label = prefix ? 'tagged Ideogram JSON' : 'bare Ideogram JSON';
        check(label + ' enables Classic Apply and displays the exact result', ideogramHost.applyEnabled && ideogramHost.previewArea.value == result, ideogramHost.previewArea.value);
        ideogramHost.apply();
        check('Classic Apply writes exact ' + label, ideogramHost.promptBox.value == result, ideogramHost.promptBox.value);
    }

    // An empty result string is not a success: it must be treated like passthrough, never enabling Apply.
    let emptyHost = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    emptyHost.handleFrame({ result: '   ', profile: 'anima', pack_version: '1.0.0', writer_model: 'qwen3:8b', endpoint: 'laptop', cached: false });
    check('an empty (whitespace-only) result never enables Apply', emptyHost.applyEnabled === false, `applyEnabled=${emptyHost.applyEnabled}`);
    check('...and shows the passthrough marker instead', emptyHost.passthroughBlock.innerText.includes('empty reply'), `passthroughBlock="${emptyHost.passthroughBlock.innerText}"`);

    // "notes" (the split-out NOTES: lines) render in their own muted block, never inside the preview.
    let notesHost = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        notesBlock: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    notesHost.handleFrame({ result: 'a cat sitting on a wall', notes: 'NOTES: assumed a house cat', profile: 'anima', pack_version: '1.0.0', writer_model: 'qwen3:8b', endpoint: 'laptop', cached: false });
    check('notes render in their own block', notesHost.notesBlock.innerText == 'NOTES: assumed a house cat', `notesBlock="${notesHost.notesBlock.innerText}"`);
    check('...and are never mixed into the preview text', notesHost.previewArea.value == 'a cat sitting on a wall', `preview="${notesHost.previewArea.value}"`);
}

// ====================================================================================================
// Part 3: a 'conflict' frame never enables Apply (and neither does 'needs_input')
// ====================================================================================================
{
    let host = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    // Non-vacuous: prove Apply really can be turned on by this same handleFrame, before proving conflict keeps it off.
    host.handleFrame({ result: 'placeholder', profile: 'p', pack_version: 'v', writer_model: 'm', endpoint: 'e', cached: false });
    check('(setup) Apply is enabled before the conflict frame arrives', host.applyEnabled === true, `applyEnabled=${host.applyEnabled}`);
    host.handleFrame({ conflict: 'CONFLICT: two mutually exclusive characters were requested in one image' });
    check('a conflict frame disables Apply', host.applyEnabled === false, `applyEnabled=${host.applyEnabled}`);
    check('...and renders the conflict line into the red block', host.conflictBlock.innerText.includes('CONFLICT: two mutually exclusive characters'), `conflictBlock="${host.conflictBlock.innerText}"`);
    check('...and the conflict block is shown (display is not "none")', host.conflictBlock.style.display != 'none', `display="${host.conflictBlock.style.display}"`);
    check('...and clears the streamed preview so a stale draft cannot be mistaken for a real result', host.previewArea.value == '', `preview="${host.previewArea.value}"`);

    // needs_input: same hard stop, plus the "profile miss" annotation.
    let host2 = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    host2.handleFrame({ needs_input: 'NEEDS INPUT: which character should be in frame?' });
    check('a needs_input frame also never enables Apply', host2.applyEnabled === false, `applyEnabled=${host2.applyEnabled}`);
    check('...and appends the "profile miss - not applied" annotation', host2.conflictBlock.innerText.includes('profile miss - not applied'), `conflictBlock="${host2.conflictBlock.innerText}"`);
}

// ====================================================================================================
// Part 4: a 'passthrough' frame shows the marker (and never enables Apply)
// ====================================================================================================
{
    let host = buildHost(['handleFrame', 'setStatus', 'setApplyEnabled', 'showConflict', 'showPassthrough'], {
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null
    });
    host.running = true;
    host.statusLine.innerText = 'Enhancing...';
    host.previewArea.value = 'partial result';
    host.handleFrame({ passthrough: true, reason: 'Example Writer (HTTP 500): runner exited. Try Another Writer.' });
    check('a failed writer shows its name, HTTP status and diagnostic', host.passthroughBlock.innerText == 'Not enhanced: Example Writer (HTTP 500): runner exited. Try Another Writer.', `marker="${host.passthroughBlock.innerText}"`);
    check('a failed writer clears the busy text and partial preview', !host.running && !host.statusLine.innerText && !host.previewArea.value);
    check('...and the marker is shown (display is not "none")', host.passthroughBlock.style.display != 'none', `display="${host.passthroughBlock.style.display}"`);
    check('...and passthrough never enables Apply', host.applyEnabled === false, `applyEnabled=${host.applyEnabled}`);
}

// ====================================================================================================
// Part 5: apply() writes the prompt textbox and the provenance JSON into the hidden param element
// ====================================================================================================
{
    let triggerChangeForCalls = [];
    let fakeElementsById = {
        'input_promptenhanceprovenance': makeFakeElement()
    };
    triggerChangeFor = (elem) => { triggerChangeForCalls.push(elem); };
    document = { getElementById: (id) => fakeElementsById[id] || null };

    let host = buildHost(['apply', 'applyResult', 'recordProvenance', 'armProvenanceClearOnEdit', 'close'], {
        applyEnabled: true,
        appliedEnhancedText: null,
        lastResult: {
            result: 'a photograph of a cat sitting on a garden wall, soft morning light',
            original: 'cat on a wall',
            profile: 'anima',
            pack_version: '1.0.0',
            writer_model: 'qwen3:8b',
            endpoint: 'laptop',
            cached: true,
            strength: 'full'
        },
        promptBox: makeFakeElement(),
        panel: { classList: makeFakeClassList(['prompt-enhance-panel-open']) },
        socket: null,
        running: false
    });
    host.apply();

    check('apply() writes the result into the prompt textbox', host.promptBox.value == 'a photograph of a cat sitting on a garden wall, soft morning light', `promptBox.value="${host.promptBox.value}"`);
    check('apply() fires a change/input notification on the textbox (via triggerChangeFor)', triggerChangeForCalls.includes(host.promptBox), `calls=${triggerChangeForCalls.length}`);

    let provenanceElem = fakeElementsById['input_promptenhanceprovenance'];
    let provenance = provenanceElem.value ? JSON.parse(provenanceElem.value) : null;
    check('apply() records provenance as JSON in the hidden param element', provenance != null, `value="${provenanceElem.value}"`);
    check('...with the original prompt, profile, pack version, writer model, endpoint, cached flag and strength', provenance
        && provenance.original == 'cat on a wall'
        && provenance.profile == 'anima'
        && provenance.pack_version == '1.0.0'
        && provenance.writer_model == 'qwen3:8b'
        && provenance.endpoint == 'laptop'
        && provenance.cached === true
        && provenance.strength == 'full',
        JSON.stringify(provenance));
    check('...and triggers a change notification on the provenance element too', triggerChangeForCalls.includes(provenanceElem), `calls=${triggerChangeForCalls.length}`);
    check('apply() closes the panel afterward', !host.panel.classList.contains('prompt-enhance-panel-open'), `open=${host.panel.classList.contains('prompt-enhance-panel-open')}`);
    check('apply() remembers the applied text, so a later generate click is not re-enhanced against it', host.appliedEnhancedText == 'a photograph of a cat sitting on a garden wall, soft morning light', `appliedEnhancedText="${host.appliedEnhancedText}"`);

    // Contrast: apply() must be a no-op when Apply is not enabled (eg still mid-stream, or after a conflict).
    let triggerChangeForCalls2 = [];
    let host2 = buildHost(['apply', 'applyResult', 'recordProvenance', 'armProvenanceClearOnEdit', 'close'], {
        applyEnabled: false,
        appliedEnhancedText: null,
        lastResult: { result: 'should not be used' },
        promptBox: makeFakeElement(),
        panel: { classList: makeFakeClassList(['prompt-enhance-panel-open']) },
        socket: null,
        running: false
    });
    // Re-bind the fake globals for this scope (document/triggerChangeFor are read by recordProvenance only,
    // which apply() must not reach when disabled).
    triggerChangeFor = (elem) => { triggerChangeForCalls2.push(elem); };
    host2.apply();
    check('apply() does nothing when Apply is not enabled', host2.promptBox.value == '' && triggerChangeForCalls2.length == 0, `promptBox.value="${host2.promptBox.value}", calls=${triggerChangeForCalls2.length}`);
}

// ====================================================================================================
// Part 6: a status response with resolved.profile null disables the button with the reason in its title
// ====================================================================================================
{
    let host = buildHost(['applyStatusToButton', 'setButtonEnabled'], {
        button: makeFakeElement(),
        buttonEnabled: true
    });
    host.button.classList.remove('prompt-enhance-disabled'); // start enabled, to prove this call is what disables it
    host.applyStatusToButton({
        pack_version: '1.0.0',
        profiles: [],
        endpoints: [{ id: 'laptop', url: 'http://127.0.0.1:11434', kind: 'ollama', model: 'qwen3:8b', enabled: true, healthy: true }],
        resolved: { profile: null, reason: "No writer profile for model class 'stable-diffusion-xl-v1'" }
    });
    check('resolved.profile == null disables the button', host.buttonEnabled === false, `buttonEnabled=${host.buttonEnabled}`);
    check('...and sets the reason as the button title', host.button.title == "No writer profile for model class 'stable-diffusion-xl-v1'", `title="${host.button.title}"`);
    check('...and applies the disabled class', host.button.classList.contains('prompt-enhance-disabled'), `classes has disabled=${host.button.classList.contains('prompt-enhance-disabled')}`);

    // Contrast: a resolved profile with a healthy endpoint enables the button (proves the check above is non-vacuous).
    let host2 = buildHost(['applyStatusToButton', 'setButtonEnabled'], {
        button: makeFakeElement(),
        buttonEnabled: false
    });
    host2.applyStatusToButton({
        pack_version: '1.0.0',
        profiles: [{ id: 'anima', display: 'Anima', target_model: 'Anima' }],
        endpoints: [{ id: 'laptop', url: 'http://127.0.0.1:11434', kind: 'ollama', model: 'qwen3:8b', enabled: true, healthy: true }],
        resolved: { profile: 'anima', reason: '' }
    });
    check('(contrast) a resolved profile with a healthy endpoint enables the button', host2.buttonEnabled === true, `buttonEnabled=${host2.buttonEnabled}`);

    // An unhealthy endpoint leaves the button actionable and exposes the reason in its title.
    let host3 = buildHost(['applyStatusToButton', 'setButtonEnabled'], {
        button: makeFakeElement(),
        buttonEnabled: false
    });
    host3.applyStatusToButton({
        pack_version: '1.0.0',
        profiles: [{ id: 'anima', display: 'Anima', target_model: 'Anima' }],
        endpoints: [{ id: 'laptop', kind: 'ollama', model: 'qwen3:8b', enabled: true, healthy: false }],
        resolved: { profile: 'anima', reason: '' }
    });
    check('a resolved profile with no healthy endpoint still enables the button', host3.buttonEnabled === true, `buttonEnabled=${host3.buttonEnabled}`);
    check('...and the title explains the endpoint is not reachable', host3.button.title == 'No Prompt Enhance writer endpoint is currently reachable.', `title="${host3.button.title}"`);
}

// ====================================================================================================
// Part 7: mode 'off' hides the Enhance button; the mode select itself is never hidden
// ====================================================================================================
{
    let host = buildHost(['setMode', 'applyModeToButtonVisibility', 'setPref'], {
        mode: 'review',
        button: makeFakeElement()
    });
    host.setMode('off');
    check('mode "off" hides the Enhance button', host.button.style.display == 'none', `display="${host.button.style.display}"`);
    check('...and the mode is persisted (localStorage, prefixed like interrogate.js\'s prefs)', localStorage.getItem('promptenhance_mode') == 'off', `stored="${localStorage.getItem('promptenhance_mode')}"`);
    host.setMode('auto');
    check('switching back to "auto" shows the button again', host.button.style.display == '', `display="${host.button.style.display}"`);
}

// ====================================================================================================
// Part 8: mode 'auto' intercepts the generate click exactly once and re-dispatches on result
// ====================================================================================================
{
    let promptBox = makeFakeElement();
    promptBox.value = 'a cat';
    let host = buildAutoEnhanceHost({ promptBox: promptBox });
    let reentryDuringDispatch = null;
    host.generateButton.innerText = 'Generate';
    host.generateButton.dispatchEvent = function(evt) {
        reentryDuringDispatch = host.reentryGuard;
        this.dispatched.push(evt);
    };
    let capturedInData = null;
    let capturedOnFrame = null;
    makeWSRequest = (url, inData, onFrame) => {
        capturedInData = inData;
        capturedOnFrame = onFrame;
        return new EventTargetWithClose();
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });

    let event = makeFakeClickEvent(false);
    host.onGenerateClick(event);
    check('the click is intercepted exactly once (stopPropagation and preventDefault each called once)', event.stoppedCount == 1 && event.preventedCount == 1, `stopped=${event.stoppedCount} prevented=${event.preventedCount}`);
    check('exactly one EnhancePrompt request is sent, carrying the current prompt', capturedInData != null && capturedInData.prompt == 'a cat', `inData=${JSON.stringify(capturedInData)}`);
    check('...and carrying the current strength preference', capturedInData != null && capturedInData.strength == 'full', `inData=${JSON.stringify(capturedInData)}`);
    check('...and carrying the stored writer endpoint, defaulting to orca-27b', capturedInData != null && capturedInData.endpoint_override == 'orca-27b', `inData=${JSON.stringify(capturedInData)}`);
    check('the generate button is not re-clicked while the request is still in flight', host.generateButton.dispatched.length == 0, `dispatched=${host.generateButton.dispatched.length}`);
    check('the generate button shows an "Enhancing..." busy state while it runs', host.generateButton.innerText == 'Enhancing...', `innerText="${host.generateButton.innerText}"`);

    capturedOnFrame({ result: 'a photograph of a cat', original: 'a cat', profile: 'anima', pack_version: '1.0.0', writer_model: 'm', endpoint: 'writer', cached: false });
    check('on result: the prompt box is written with the enhanced text (the existing apply path)', host.promptBox.value == 'a photograph of a cat', `promptBox.value="${host.promptBox.value}"`);
    check('on result: the generate click is re-dispatched exactly once', host.generateButton.dispatched.length == 1, `dispatched=${host.generateButton.dispatched.length}`);
    check('...under the re-entry guard (true during the synthetic dispatch)', reentryDuringDispatch === true, `reentryGuard during dispatch=${reentryDuringDispatch}`);
    check('...and the guard is back off once the synthetic dispatch returns', host.reentryGuard === false, `reentryGuard=${host.reentryGuard}`);
    check('the busy state is cleared again once the result arrives', host.generateButton.innerText == 'Generate', `innerText="${host.generateButton.innerText}"`);

    let secondClick = makeFakeClickEvent(false);
    host.onGenerateClick(secondClick);
    check('a second click on the now-applied prompt is left completely untouched - never re-enhanced against its own output', secondClick.stoppedCount == 0 && secondClick.preventedCount == 0 && host.generateButton.dispatched.length == 1, `stopped=${secondClick.stoppedCount}, dispatched=${host.generateButton.dispatched.length}`);
}

// ====================================================================================================
// Part 9: a conflict in auto mode blocks generation entirely
// ====================================================================================================
{
    let promptBox = makeFakeElement();
    promptBox.value = 'two mutually exclusive subjects';
    let host = buildAutoEnhanceHost({ promptBox: promptBox });
    let capturedOnFrame = null;
    makeWSRequest = (url, inData, onFrame) => {
        capturedOnFrame = onFrame;
        return new EventTargetWithClose();
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });

    host.onGenerateClick(makeFakeClickEvent(false));
    capturedOnFrame({ conflict: 'CONFLICT: too many subjects for one image.' });
    check('a conflict in auto mode never re-dispatches the generate click - generation is blocked', host.generateButton.dispatched.length == 0, `dispatched=${host.generateButton.dispatched.length}`);
    check('...and shows the existing red block with the conflict line', host.conflictBlock.innerText == 'CONFLICT: too many subjects for one image.', `conflictBlock="${host.conflictBlock.innerText}"`);
    check('...with the panel actually shown so the user sees it', host.panel.classList.contains('prompt-enhance-panel-open'), `open=${host.panel.classList.contains('prompt-enhance-panel-open')}`);
    check('the original prompt is left untouched (nothing was applied)', host.promptBox.value == 'two mutually exclusive subjects', `promptBox.value="${host.promptBox.value}"`);
}

// ====================================================================================================
// Part 10: passthrough (and a transport error) in auto mode generates anyway, fail-open
// ====================================================================================================
{
    let promptBox = makeFakeElement();
    promptBox.value = 'a cat';
    let host = buildAutoEnhanceHost({ promptBox: promptBox });
    let capturedOnFrame = null;
    makeWSRequest = (url, inData, onFrame) => {
        capturedOnFrame = onFrame;
        return new EventTargetWithClose();
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });

    host.onGenerateClick(makeFakeClickEvent(false));
    capturedOnFrame({ passthrough: true, reason: 'No writer endpoint is reachable' });
    check('a passthrough in auto mode still generates, with the original prompt untouched', host.generateButton.dispatched.length == 1 && host.promptBox.value == 'a cat', `dispatched=${host.generateButton.dispatched.length}, promptBox.value="${host.promptBox.value}"`);
    check('...and shows the existing "Not enhanced" marker', host.passthroughBlock.innerText == 'Not enhanced: No writer endpoint is reachable', `passthroughBlock="${host.passthroughBlock.innerText}"`);

    let promptBox2 = makeFakeElement();
    promptBox2.value = 'a dog';
    let host2 = buildAutoEnhanceHost({ promptBox: promptBox2 });
    makeWSRequest = (url, inData, onFrame, depth, onError) => {
        onError('connection refused');
        return new EventTargetWithClose();
    };
    host2.onGenerateClick(makeFakeClickEvent(false));
    check('a transport error in auto mode also fails open: generates anyway with the original prompt', host2.generateButton.dispatched.length == 1 && host2.promptBox.value == 'a dog', `dispatched=${host2.generateButton.dispatched.length}, promptBox.value="${host2.promptBox.value}"`);
    check('...and shows the "Not enhanced" marker carrying the error text', host2.passthroughBlock.innerText == 'Not enhanced: Writer: connection refused', `passthroughBlock="${host2.passthroughBlock.innerText}"`);
}

{
    let socket = new EventTargetWithClose();
    let timer;
    let sendFrame;
    let host = buildAutoEnhanceHost({ writerEndpoints: [{ id: 'orca-27b', label: 'Example Writer' }] });
    host.promptBox.value = 'a dog';
    makeWSRequest = (route, data, onFrame) => {
        sendFrame = onFrame;
        return socket;
    };
    let originalSetTimeout = setTimeout;
    setTimeout = callback => { timer = callback; };
    host.onGenerateClick(makeFakeClickEvent(false));
    sendFrame({ heartbeat: true });
    timer();
    setTimeout = originalSetTimeout;
    sendFrame({ result: 'late reply' });
    check('a lost heartbeat settles Classic Auto once and discards a late reply', !host.autoRunning
        && host.promptBox.value == 'a dog' && host.generateButton.dispatched.length == 1
        && host.passthroughBlock.innerText == 'Not enhanced: Example Writer: Writer not responding.');
}

// ====================================================================================================
// A -A preset overrides the Classic mode and requires a successful rewrite.
{
    let provenance = makeFakeElement();
    document = { getElementById: () => provenance };
    let calls = [];
    makeWSRequest = (route, payload, frame, depth, error) => {
        calls.push({ payload, frame, error });
        return new EventTargetWithClose();
    };
    currentPresets = [{ title: 'fixtures/example-A', param_map: { model: 'example.safetensors' } }];
    let host = buildAutoEnhanceHost({ mode: 'off', buttonEnabled: false });
    host.promptBox.value = 'a blue kite';
    host.onGenerateClick(makeFakeClickEvent(false));
    let extra = makeFakeClickEvent(false);
    host.onGenerateClick(extra);
    check('-A overrides Off and awaits one request for the preset model', calls.length == 1
        && calls[0].payload.prompt == 'a blue kite' && calls[0].payload.model == 'example.safetensors'
        && host.generateButton.innerText == 'Enhancing...' && extra.preventedCount == 1);
    calls[0].frame({ result: '{"positive_prompt":"A blue kite over dunes."}', original: 'a blue kite' });
    host.onGenerateClick(makeFakeClickEvent(false));
    host.promptBox.value = ' ';
    host.onGenerateClick(makeFakeClickEvent(false));
    check('-A applies the result and provenance before generating, and skips applied or empty prompts',
        calls.length == 1 && host.generateButton.dispatched.length == 1
        && host.appliedEnhancedText == 'A blue kite over dunes.' && JSON.parse(provenance.value).original == 'a blue kite');

    currentPresets = [{ title: 'fixtures\\example-a', param_map: {} }];
    for (let [name, reply, reason] of [
        ['writer crash', call => call.frame({ passthrough: true, reason: 'Example Writer: runner exited' }), 'Example Writer: runner exited'],
        ['no profile', call => call.frame({ passthrough: true, reason: 'No writer profile for this model' }), 'No writer profile'],
        ['empty result', call => call.frame({ result: ' ', writer_model: 'Example Writer' }), 'Example Writer returned an empty reply'],
        ['transport error', call => call.error('Connection lost'), 'Writer: Connection lost'],
        ['unavailable', call => call.error('Example Writer: offline', { error_id: 'prompt_enhance_unavailable' }), 'Example Writer: offline'],
        ['cancelled', call => call.error('Example Writer: cancelled', { error_id: 'prompt_enhance_cancelled', writer_model: 'fixture' }), 'Example Writer: cancelled']
    ]) {
        let failedHost = buildAutoEnhanceHost({ mode: 'review' });
        failedHost.promptBox.value = 'raw idea';
        failedHost.onGenerateClick(makeFakeClickEvent(false));
        reply(calls.at(-1));
        check(`-A overrides Review and blocks generation on ${name}`, !failedHost.autoRunning
            && failedHost.generateButton.dispatched.length == 0 && failedHost.promptBox.value == 'raw idea'
            && failedHost.passthroughBlock.innerText.includes(reason));
    }
    currentPresets = [{ title: 'fixtures-A/example', param_map: {} }];
    let plainHost = buildAutoEnhanceHost({ mode: 'review' });
    plainHost.promptBox.value = 'raw idea';
    let plainClick = makeFakeClickEvent(false);
    plainHost.onGenerateClick(plainClick);
    check('a suffix on a preset folder leaves Review alone', plainClick.preventedCount == 0);
    currentPresets = null;
    document = { getElementById: () => null };
}

// Part 11: the profile-override dropdown enables the button when automatic resolution returned null
// ====================================================================================================
{
    let host = buildHost(['applyStatusToButton', 'setButtonEnabled'], {
        button: makeFakeElement(),
        buttonEnabled: true
    });
    // Automatic resolution finds nothing - eg a plain SDXL checkpoint outside any folder/class map.
    host.applyStatusToButton({
        profiles: [{ id: 'illustriousxl', display: 'IllustriousXL', target_model: 'IllustriousXL' }],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
        resolved: { profile: null, reason: "No writer profile for model class 'stable-diffusion-xl-v1'" }
    });
    check('(setup) automatic resolution finding nothing disables the button', host.buttonEnabled === false, `buttonEnabled=${host.buttonEnabled}`);
    // The user picks a profile in the panel's override <select>; the resulting status re-check (now carrying
    // profile_override) resolves and re-enables the button - the escape hatch for unmapped models.
    host.applyStatusToButton({
        profiles: [{ id: 'illustriousxl', display: 'IllustriousXL', target_model: 'IllustriousXL' }],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
        resolved: { profile: 'illustriousxl', reason: null }
    });
    check('selecting a profile override re-enables the button that automatic resolution had disabled', host.buttonEnabled === true, `buttonEnabled=${host.buttonEnabled}`);
}

// ====================================================================================================
// Part 12: the profile-override <select> is filled with 'Automatic' plus every registered profile, once
// ====================================================================================================
{
    document = { createElement: () => ({}) };
    let select = { children: [], dataset: {}, appendChild(opt) { this.children.push(opt); } };
    let host = buildHost(['populateProfileOptions'], {
        profileSelect: select,
        profileOverride: ''
    });
    host.populateProfileOptions([{ id: 'anima', display: 'Anima', target_model: 'Anima' }, { id: 'illustriousxl', display: 'IllustriousXL', target_model: 'IllustriousXL' }]);
    check('the "Automatic" default option is added first', select.children[0].value == '' && select.children[0].innerText == 'Automatic', JSON.stringify(select.children[0]));
    check('every registered profile is added as an option', select.children.length == 3 && select.children[1].value == 'anima' && select.children[2].value == 'illustriousxl', `count=${select.children.length}`);
    host.populateProfileOptions([{ id: 'anima', display: 'Anima', target_model: 'Anima' }]);
    check('a repeated call does not re-add options (the registry does not change at runtime)', select.children.length == 3, `count=${select.children.length}`);
}

// ====================================================================================================
// Part 13: refreshStatus()'s request-sequence guard against an out-of-order (or stale-error) reply
// ====================================================================================================
{
    document = { getElementById: () => null, createElement: () => ({}) };
    let fakeProfileSelect = () => ({ children: [], dataset: {}, appendChild(opt) { this.children.push(opt); } });
    let capturedCalls = [];
    genericRequest = (route, data, onSuccess, priority, onError) => {
        capturedCalls.push({ onSuccess, onError });
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });

    let host = buildHost(['refreshStatus', 'applyStatusToButton', 'setButtonEnabled', 'populateProfileOptions', 'applyStrengthOptions'], {
        button: makeFakeElement(),
        buttonEnabled: false,
        profileOverride: '',
        statusRequestSeq: 0,
        profileSelect: fakeProfileSelect(),
        strengthSelect: { options: [] }
    });
    host.button.classList.add('prompt-enhance-disabled');

    // Two overlapping requests dispatched back to back (eg a model change followed almost immediately by a
    // profile-override change, both landing inside the debounce window) - index 1 is the later-dispatched one.
    host.refreshStatus();
    host.refreshStatus();
    check('(setup) two overlapping ListPromptEnhanceStatus requests were dispatched', capturedCalls.length == 2, `count=${capturedCalls.length}`);

    // They resolve OUT OF ORDER: the later-dispatched request answers first (disabling the button), and the
    // earlier-dispatched request answers last - which, unguarded, would re-enable the button on top of it.
    capturedCalls[1].onSuccess({
        profiles: [],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
        resolved: { profile: null, reason: "No writer profile for model class 'stable-diffusion-xl-v1'" }
    });
    check('the later-dispatched request (resolving first) disables the button', host.buttonEnabled === false, `buttonEnabled=${host.buttonEnabled}`);
    capturedCalls[0].onSuccess({
        profiles: [],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
        resolved: { profile: 'illustriousxl', reason: null }
    });
    check('the earlier-dispatched request (resolving last) is stale and does not clobber the newer state', host.buttonEnabled === false, `buttonEnabled=${host.buttonEnabled}`);
    check('...the button is left in the state of the later-dispatched request, not the later-resolving one', host.button.title == "No writer profile for model class 'stable-diffusion-xl-v1'", `title="${host.button.title}"`);

    // The same guard applies to the error callback: a stale error reply must not clobber a newer, already-
    // successful reply.
    capturedCalls = [];
    let host2 = buildHost(['refreshStatus', 'applyStatusToButton', 'setButtonEnabled', 'populateProfileOptions', 'applyStrengthOptions'], {
        button: makeFakeElement(),
        buttonEnabled: false,
        profileOverride: '',
        statusRequestSeq: 0,
        profileSelect: fakeProfileSelect(),
        strengthSelect: { options: [] }
    });
    host2.refreshStatus();
    host2.refreshStatus();
    // The later-dispatched request resolves successfully first...
    capturedCalls[1].onSuccess({
        profiles: [],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
        resolved: { profile: 'anima', reason: null }
    });
    check('(setup) the later-dispatched request enables the button', host2.buttonEnabled === true, `buttonEnabled=${host2.buttonEnabled}`);
    // ...then the earlier-dispatched request's stale connection failure arrives afterward.
    capturedCalls[0].onError('connection refused');
    check('a stale error reply does not clobber a newer successful reply', host2.buttonEnabled === true, `buttonEnabled=${host2.buttonEnabled}`);
}

// ====================================================================================================
// Part 14: the Strength preference round-trips through pref()/setPref(), keyed 'promptenhance_strength' -
// the same mechanism mode/profile_override already use (see Part 7)
// ====================================================================================================
{
    localStorage.store = {};
    let host = buildHost(['pref', 'setPref'], {});
    check('pref("strength", "full") falls back to the default when nothing is stored', host.pref('strength', 'full') == 'full', `pref=${host.pref('strength', 'full')}`);
    host.setPref('strength', 'expand');
    check('setPref("strength", ...) persists under the "promptenhance_strength" key', localStorage.getItem('promptenhance_strength') == 'expand', `stored="${localStorage.getItem('promptenhance_strength')}"`);
    check('pref("strength", "full") now returns the persisted value, surviving a reload', host.pref('strength', 'full') == 'expand', `pref=${host.pref('strength', 'full')}`);
}

// ====================================================================================================
// Part 15: buildStrengthOptions() fills the Strength <select> with the three fixed levels, in order, and
// restores the persisted strength as the selected value
// ====================================================================================================
{
    document = { createElement: () => ({}) };
    let select = { children: [], value: '', appendChild(opt) { this.children.push(opt); } };
    let host = buildHost(['buildStrengthOptions'], {
        strengthSelect: select,
        strength: 'expand'
    });
    host.buildStrengthOptions();
    check('all three fixed strength options are added, in order', select.children.length == 3 && select.children[0].value == 'faithful' && select.children[1].value == 'expand' && select.children[2].value == 'full', `count=${select.children.length}`);
    check('the persisted strength is restored as the selected value', select.value == 'expand', `value="${select.value}"`);
}

// ====================================================================================================
// Part 16: applyStrengthOptions() disables (without removing) any option resolved.strengths omits - the
// edit-profile cap excludes 'full'
// ====================================================================================================
{
    let options = [
        { value: 'faithful', disabled: false },
        { value: 'expand', disabled: false },
        { value: 'full', disabled: false }
    ];
    let host = buildHost(['applyStrengthOptions'], { strengthSelect: { options: options } });
    host.applyStrengthOptions(['faithful', 'expand']);
    check('"full" is disabled when resolved.strengths omits it (the edit-profile cap)', options[2].disabled === true, `options=${JSON.stringify(options)}`);
    check('...but "full" is not removed from the select, only disabled', options.length == 3, `count=${options.length}`);
    check('"faithful" and "expand" stay enabled', options[0].disabled === false && options[1].disabled === false, `options=${JSON.stringify(options)}`);
    host.applyStrengthOptions(['faithful', 'expand', 'full']);
    check('every option is re-enabled once the cap is lifted (eg after a model swap)', options.every(o => o.disabled === false), `options=${JSON.stringify(options)}`);
}

// ====================================================================================================
// Part 17: refreshStatus() wires a status reply's resolved.strengths into applyStrengthOptions() - the
// stored strength preference is never touched by this, only which options are selectable
// ====================================================================================================
{
    document = { getElementById: () => null, createElement: () => ({}) };
    let fakeProfileSelect = () => ({ children: [], dataset: {}, appendChild(opt) { this.children.push(opt); } });
    let strengthOptions = [
        { value: 'faithful', disabled: false },
        { value: 'expand', disabled: false },
        { value: 'full', disabled: false }
    ];
    genericRequest = (route, data, onSuccess) => {
        onSuccess({
            profiles: [],
            endpoints: [{ id: 'writer', kind: 'ollama', model: 'm', enabled: true, healthy: true }],
            resolved: { profile: 'qwen-image-edit-2511', reason: null, strengths: ['faithful', 'expand'] }
        });
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });
    let host = buildHost(['refreshStatus', 'applyStatusToButton', 'setButtonEnabled', 'populateProfileOptions', 'applyStrengthOptions'], {
        button: makeFakeElement(),
        buttonEnabled: false,
        profileOverride: '',
        statusRequestSeq: 0,
        profileSelect: fakeProfileSelect(),
        strengthSelect: { options: strengthOptions }
    });
    host.refreshStatus();
    check('a status reply naming an edit profile disables the "full" option via applyStrengthOptions', strengthOptions[2].disabled === true, `options=${JSON.stringify(strengthOptions)}`);
    check('...and leaves "faithful"/"expand" enabled', strengthOptions[0].disabled === false && strengthOptions[1].disabled === false, `options=${JSON.stringify(strengthOptions)}`);
}

// ====================================================================================================
// Part 18: the review path (open()) also sends 'strength' in its EnhancePrompt request, from the same
// this.strength preference the auto-enhance path (Part 8) reads
// ====================================================================================================
{
    let capturedInData = null;
    makeWSRequest = (url, inData) => {
        capturedInData = inData;
        return new EventTargetWithClose();
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });
    localStorage.setItem('promptenhance_endpoint', 'orca-27b');
    let promptBox = makeFakeElement();
    promptBox.value = 'a dragon';
    let host = buildHost(['open', 'resetPanel', 'showPanel', 'setStatus', 'handleFrame', 'showConflict', 'showPassthrough', 'setApplyEnabled'], {
        promptBox: promptBox,
        panel: { classList: makeFakeClassList() },
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        notesBlock: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        applyEnabled: false,
        lastResult: null,
        running: false,
        autoRunning: false,
        settled: false,
        socket: null,
        profileOverride: '',
        strength: 'expand'
    });
    host.open();
    check('open() sends the current strength preference in its EnhancePrompt request', capturedInData != null && capturedInData.strength == 'expand', `inData=${JSON.stringify(capturedInData)}`);
    check('...alongside the current prompt and profile override', capturedInData != null && capturedInData.prompt == 'a dragon' && capturedInData.profile_override == '', `inData=${JSON.stringify(capturedInData)}`);
    check('open() sends the stored writer endpoint', capturedInData != null && capturedInData.endpoint_override == 'orca-27b', `inData=${JSON.stringify(capturedInData)}`);
}

// ====================================================================================================
// Part 19: a manual profile override lasts only until the effective model changes, and a preset's model
// wins over the dropdown. This is the MiniMax H3 stickiness bug: a saved H3 override plus a Krea preset.
// ====================================================================================================
{
    getRequiredElementById = () => ({ value: 'h3/minimax.safetensors' });
    currentPresets = [{ param_map: { model: 'krea/krea2_raw.safetensors' } }];
    let host = buildHost(['effectiveModel'], {});
    check('a preset model replaces the dropdown model for profile resolution', host.effectiveModel() == 'krea/krea2_raw.safetensors', `model="${host.effectiveModel()}"`);
    currentPresets = [{ param_map: { model: 'prefix {value}' } }];
    check('a {value} preset template is not treated as a checkpoint name', host.effectiveModel() == 'h3/minimax.safetensors', `model="${host.effectiveModel()}"`);
    currentPresets = null;

    let select = { value: 'minimax-h3', options: [{ value: '', innerText: 'Automatic' }] };
    let calls = [];
    genericRequest = (route, data) => { calls.push(data); };
    getRequiredElementById = () => ({ value: 'krea/krea2_raw.safetensors' });
    let host2 = buildHost(['refreshStatus', 'syncProfileOverride', 'effectiveModel', 'applyStatusToButton', 'setButtonEnabled', 'populateProfileOptions', 'applyStrengthOptions'], {
        button: makeFakeElement(),
        buttonEnabled: false,
        profileOverride: 'minimax-h3',
        trackedModel: 'h3/minimax.safetensors',
        profileSelect: select,
        statusRequestSeq: 0,
        strengthSelect: { options: [] }
    });
    host2.refreshStatus();
    check('changing the model clears a session H3 override back to automatic', host2.profileOverride == '' && select.value == '', `override="${host2.profileOverride}" select="${select.value}"`);
    check('the status request after that change does not send the old override', calls.length == 1 && calls[0].profile_override == '' && calls[0].model == 'krea/krea2_raw.safetensors', JSON.stringify(calls[0]));
    check('the status request also sends the writer mode', calls[0].mode == 'auto' && calls[0].resolved_mode == 't2i', JSON.stringify(calls[0]));
}

// ====================================================================================================
// Part 20: writer mode. Auto is edit when the generation has an init image or prompt images.
// ====================================================================================================
{
    getGenInput = () => ({ initimage: 'init-bytes', videoendimage: 'end-bytes', promptimages: ['p1', '', 'p2', null, 'p3', 'p4', 'p5'] });
    let host = buildHost(['enhanceRequestFields'], { writeMode: 'auto', profileOverride: '', statusIsVideo: false });
    host.statusProfileKey = JSON.stringify([host.effectiveModel(), host.profileOverride]);
    let fields = host.enhanceRequestFields();
    check('auto with an init image resolves to edit', fields.mode == 'auto' && fields.resolved_mode == 'edit', JSON.stringify(fields));
    check('Classic sends frames and up to four prompt images with matching image roles',
        JSON.stringify(fields.images) == JSON.stringify(['init-bytes', 'end-bytes', 'p1', 'p2', 'p3', 'p4'])
        && fields.image_roles == 'init,end,picture,picture,picture,picture' && !('video_image_roles' in fields), JSON.stringify(fields));
    host.writeMode = 't2i';
    let forced = host.enhanceRequestFields();
    check('explicit t2i sends neither images nor roles', forced.mode == 't2i' && forced.resolved_mode == 't2i'
        && !('images' in forced) && !('image_roles' in forced), JSON.stringify(forced));
    host.writeMode = 'edit';
    getGenInput = () => ({});
    let editOnly = host.enhanceRequestFields();
    check('explicit edit stays edit with no images to attach', editOnly.resolved_mode == 'edit' && editOnly.images == null, JSON.stringify(editOnly));
    host.writeMode = 'auto';
    let plain = host.enhanceRequestFields();
    check('auto with no images resolves to t2i', plain.mode == 'auto' && plain.resolved_mode == 't2i' && plain.images == null, JSON.stringify(plain));
    getGenInput = null;

    let select = makeModeSelect();
    getGenInput = () => ({ promptimages: ['only-prompt'] });
    let labelHost = buildHost(['syncWriteModeLabel'], { writeMode: 'auto', writeModeSelect: select, panelWriteModeSelect: null });
    labelHost.syncWriteModeLabel();
    check('the Auto option shows the resolved mode', select.options[0].textContent == 'Auto (Edit)', select.options[0].textContent);
    getGenInput = null;
}

// ====================================================================================================
// Part 21: edit profile files and the server mapping, read from source. No live server.
// ====================================================================================================
{
    let root = `${REPO}/src/BuiltinExtensions/PromptEnhance`;
    let profiles = readFileSync(`${root}/PromptEnhanceProfiles.cs`, 'utf8');
    let client = readFileSync(`${root}/PromptEnhanceClient.cs`, 'utf8');
    let api = readFileSync(`${root}/PromptEnhanceAPI.cs`, 'utf8');
    let unload = readFileSync(`${root}/PromptEnhanceUnload.cs`, 'utf8');
    let extension = readFileSync(`${root}/PromptEnhanceExtension.cs`, 'utf8');
    let version = readFileSync(`${root}/Assets/profiles/VERSION`, 'utf8').trim();
    check('pack version is 1.6.8+ideogram-magic-align', version == '1.6.8+ideogram-magic-align', version);
    check('klein 9b maps to its edit profile', profiles.includes('["flux2-klein-9b"] = "flux2-klein-9b.edit"'), '');
    check('qwen image 2.1 maps to its edit profile', profiles.includes('["qwen-image-2.1"] = "qwen-image-2.1.edit"'), '');
    check('krea 2 maps to its reference profile', profiles.includes('["krea-2"] = "krea-2.reference"'), '');
    check('the three edit profiles are registered as edit profiles', profiles.includes('"flux2-klein-9b.edit"') && profiles.includes('"qwen-image-2.1.edit"') && profiles.includes('"krea-2.reference"'), '');
    check('a non-video base profile without an edit file gets the generic edit appendix', profiles.includes('profile.Text + GenericEditAppendix'), '');
    check('enhance keeps the 5m fallback and selects 0 for Ollama unload', client.includes('EnhanceKeepAlive = "5m"') && client.includes('endpoint.Kind == "ollama" && unloadAfter ? "0" : EnhanceKeepAlive'), '');
    check('enhance dispatch sends the selected keep_alive in Ollama chat', api.includes('PromptEnhanceClient.KeepAliveFor(endpoint)') && client.includes('["keep_alive"] = request.KeepAlive'), '');
    check('reference images are capped at 4 and 768px', client.includes('MaxReferenceImages = 4') && client.includes('MaxReferenceSide = 768'), '');
    check('ollama messages carry an images field', client.includes('user["images"] = images'), '');
    check('generation hooks the unload on PreGenerateEvent', extension.includes('PreGenerateEvent += PromptEnhanceUnload.OnPreGenerate'), '');
    check('unload reads /api/ps and posts keep_alive 0', unload.includes('/api/ps') && unload.includes('["keep_alive"] = 0') && unload.includes('/api/generate'), '');
    check('unload is not awaited on the generation path', unload.includes('Task.Run(() => UnloadAsync(endpoint))') && unload.includes('DebounceMs = 5000'), '');
    let klein = readFileSync(`${root}/Assets/profiles/flux2-klein-9b.edit.system.md`, 'utf8');
    let qwen = readFileSync(`${root}/Assets/profiles/qwen-image-2.1.edit.system.md`, 'utf8');
    let krea = readFileSync(`${root}/Assets/profiles/krea-2.reference.system.md`, 'utf8');
    check('klein edit profile exists and speaks in natural sentences about image 1', existsSync(`${root}/Assets/profiles/flux2-klein-9b.edit.system.md`) && klein.includes('natural sentences') && klein.includes('image 1'), '');
    check('qwen edit profile names add, remove, replace and keeps quoted original-language text', qwen.includes('add, remove, replace') && qwen.includes('original language'), '');
    check('krea reference profile describes the first reference image because krea is not a true edit model', krea.includes('not a true edit model') && krea.includes('first reference image'), '');
    let kreaT2i = readFileSync(`${root}/Assets/profiles/krea-2.system.md`, 'utf8');
    let order = 'Keep any LoRA or artist trigger words the user already wrote at the very front. Then, when a part is present or you are adding it, use this order: medium and shot (for a stylized or illustration request, name the medium or style here)';
    let ban = 'Do not add empty quality padding the user did not write, including masterpiece, best quality, 8k';
    let allowed = 'cinematic, photorealistic, bokeh, or dramatic lighting are allowed only when they describe a real look';
    for (let asset of [[kreaT2i, 'krea-2.system.md'], [krea, 'krea-2.reference.system.md']]) {
        check(asset[1] + ' uses 80 to 180 words and not the old 40 to 120 length', asset[0].includes('about 80 to 180 words') && asset[0].includes('not past about 180') && !asset[0].includes('40 to 120'), '');
        check(asset[1] + ' keeps triggers first and the new clause order', asset[0].includes(order), '');
        check(asset[1] + ' narrows the quality-word ban and still bans camera brands', asset[0].includes(ban) && asset[0].includes(allowed) && asset[0].includes('Canon, Sony, Nikon'), '');
    }
    check('krea expand and full directives use 80 to 180 words', client.includes('one natural-language paragraph of about 80 to 180 words') && client.includes('not past about 180') && !client.includes('about 40 to 120 words'), '');
    let faithfulLine = client.split('\n').filter(line => line.includes('public const string KreaFaithfulDirective'))[0];
    check('krea faithful directive has no 80-word floor', faithfulLine.includes('Only fix grammar') && faithfulLine.includes('only add a missing medium, light, or shot size') && !faithfulLine.includes('80 to 180') && !faithfulLine.includes('reach about 80'), '');
    check('unshield takes a profile id and both api paths pass it', client.includes('Unshield(string reply, List<string> extracted, string profileId = null)') && api.includes('Unshield(cachedUnwrapped, extracted, profile.ID)') && api.includes('Unshield(promptPart, extracted, profile.ID)'), '');
    check('ideogram 4 maps by class and compat', profiles.includes('["ideogram-4"] = "ideogram-4"') && profiles.includes('public const string DefaultCaptionStyle = "json"'), '');
    check('ideogram json edit is a known edit profile', profiles.includes('"ideogram-4.edit"') && profiles.includes('["ideogram-4"] = "ideogram-4.edit"'), '');
    check('ideogram json replies skip unwrap and prepend tags', api.includes('CanonicalizeIdeogramJson') && api.includes('PrependIdeogramTokens') && api.includes('Writer returned no usable JSON caption'), '');
    let ideogramJson = readFileSync(`${root}/Assets/profiles/ideogram-4.system.md`, 'utf8');
    let ideogramProse = readFileSync(`${root}/Assets/profiles/ideogram-4.prose.system.md`, 'utf8');
    let ideogramEdit = readFileSync(`${root}/Assets/profiles/ideogram-4.edit.system.md`, 'utf8');
    check('ideogram json asset is the caption shape without aspect ratio or bbox', ideogramJson.includes('"high_level_description"') && ideogramJson.includes('No `aspect_ratio`') && ideogramJson.includes('No `bbox`') && ideogramJson.includes('photograph'), '');
    check('ideogram prose asset is one paragraph', ideogramProse.includes('one long natural-language paragraph') && ideogramProse.includes('No JSON'), '');
    check('ideogram edit asset drops target canvas', ideogramEdit.includes('instruction_caption') && ideogramEdit.includes('no `target_canvas`'), '');
    let ideogramEditTypes = {
        content_change_instructions: [
            'object_reference:object_modify', 'object_reference:object_move', 'object_add', 'object_remove',
            'character_reference:character_modify', 'character_reference:character_move', 'character_add', 'character_remove',
            'text_reference:text_modify', 'text_reference:text_move', 'text_add', 'text_remove',
            'perspective_shift', 'spot_change', 'background_variation', 'color_palette', 'layout_reference', 'background_removal',
            'ui_change', 'inpainting', 'upscale', 'resolution_changes', 'aspect_ratio_changes', 'general_edits'
        ],
        content_that_stay_the_same: [
            'object_reference:object_same', 'character_reference:character_same', 'text_reference:text_same',
            'background_reference', 'layout_reference', 'style_reference'
        ],
        style_change_instructions: ['style_reference', 'style_transfer', 'color_palette'],
        style_that_stay_the_same: ['style_reference', 'color_palette']
    };
    let sections = ideogramEdit.split(/^\s*#+\s+`?([a-z_]+)`?\s*$|^\s*#+\s+[^\r\n]+$/m);
    for (let [group, expectedTypes] of Object.entries(ideogramEditTypes)) {
        let index = sections.indexOf(group);
        let tokens = new Set(index < 0 ? [] : sections[index + 1].match(/[a-z_]+(?::[a-z_]+)?/g));
        let missing = expectedTypes.filter(type => !tokens.has(type));
        check('ideogram edit asset lists all ' + group + ' types', missing.length == 0, missing.join(', '));
    }
    check('ideogram edit asset permits requested additions', !/Do not invent new objects/i.test(ideogramEdit), '');
    check('classic sends caption_style', source.includes("'caption_style': this.captionStyleValue()"), '');
}


// ====================================================================================================
// Part 22: both clients use profile status for the switcher and isolate the shared preference.
// ====================================================================================================
{
    let input = { model: 'fixture-video-model', initimage: 'first-frame' };
    getRequiredElementById = () => ({ value: input.model });
    getGenInput = () => ({ ...input });
    mState = { params: {}, buildGenInput: () => ({ ...input }), resolveGenTarget: () => ({ id: null }) };
    currentPresets = [];
    let isVideo = false;
    let statusInput;
    genericRequest = (route, data, callback) => {
        statusInput = data;
        callback({
            profiles: [],
            resolved: { profile: isVideo ? 'minimax-h3' : 'anima', resolved_mode: isVideo ? 't2i' : 'edit', is_video: isVideo }
        });
    };
    for (let methodSource of [source, simpleSource]) {
        let classic = methodSource == source;
        let client = classic ? 'Classic' : 'Simple';
        let select = makeModeSelect();
        let panel = makeModeSelect();
        input.model = 'fixture-video-model';
        isVideo = true;
        let host = buildHost(['refreshStatus', 'videoRequestFields'], {
            profileOverride: '', trackedModel: input.model,
            applyStatusToButton: () => {}, populateProfileOptions: () => {}, applyStrengthOptions: () => {},
            writeModeSelect: classic ? select : null, panelWriteModeSelect: classic ? panel : null,
            sheet: classic ? null : { writeSelect: select }
        }, methodSource);
        let optionLabels = control => control.options.map(option => option.textContent).join('/');
        for (let mode of ['t2i', 'edit']) {
            localStorage.setItem('promptenhance_write_mode', mode);
            host.writeMode = host.pref('write_mode', 'auto');
            host.refreshStatus();
            let fields = host.enhanceRequestFields();
            check(client + ' H3 treats stored ' + mode + ' as Auto', select.value == 'auto' && fields.mode == 'auto'
                && fields.resolved_mode == 't2i' && host.videoRequestFields().video_style == 'first_frame', JSON.stringify(fields));
        }
        check(client + ' H3 switcher shows Auto / First Frame / Reference', optionLabels(select) == 'Auto/First Frame/Reference'
            && (!classic || optionLabels(panel) == optionLabels(select)), optionLabels(select));
        check(client + ' H3 Auto uploads its init frame with the init role', host.enhanceRequestFields().images?.[0] == 'first-frame'
            && host.enhanceRequestFields().video_image_roles == 'init', '');

        isVideo = false;
        input.model = 'fixture-image-model';
        for (let mode of ['first_frame', 'reference']) {
            localStorage.setItem('promptenhance_write_mode', mode);
            host.writeMode = host.pref('write_mode', 'auto');
            host.refreshStatus();
            let fields = host.enhanceRequestFields();
            check(client + ' image profile ignores stored ' + mode, select.value == 'auto' && fields.mode == 'auto'
                && fields.resolved_mode == 'edit' && fields.images?.[0] == 'first-frame' && fields.image_roles == 'init'
                && !('video_style' in host.videoRequestFields()) && statusInput.mode == 'auto' && statusInput.resolved_mode == 'edit'
                && localStorage.getItem('promptenhance_write_mode') == mode, JSON.stringify(fields));
        }
        check(client + ' image switcher shows Auto (Edit) / T2I / Edit', optionLabels(select) == 'Auto (Edit)/T2I/Edit'
            && (!classic || optionLabels(panel) == optionLabels(select)), optionLabels(select));
        delete input.initimage;
        host.refreshStatus();
        check(client + ' image switcher shows Auto (T2I) without images', select.options[0].textContent == 'Auto (T2I)', optionLabels(select));
        input.initimage = 'first-frame';

        isVideo = true;
        host.profileOverride = 'minimax-h3';
        host.refreshStatus();
        check(client + ' profile override refills the switcher and restores its matching preference',
            optionLabels(select) == 'Auto/First Frame/Reference' && select.value == 'reference', optionLabels(select));
        check(client + ' H3 status keeps the image writer fields in their existing contract',
            statusInput.mode == 'auto' && statusInput.resolved_mode == 't2i', JSON.stringify(statusInput));
    }
    localStorage.removeItem('promptenhance_write_mode');
    currentPresets = null;
    getGenInput = null;
    mState = null;
}

// ====================================================================================================
// Part 23: video styles, actual frame slots, preset titles, and image order.
// ====================================================================================================
{
    let cases = [
        ['video model alone', 'auto', {}, [], 'T2VA', 'auto', false],
        ['start only', 'auto', { initimage: 'first-frame' }, [], 'I2VA', 'first_frame', false],
        ['end only', 'auto', { videoendimage: 'last-frame' }, [], 'L2VA', 'first_frame', false],
        ['both frames', 'auto', { initimage: 'first-frame', videoendimage: 'last-frame' }, [], 'FL2VA', 'first_frame', false],
        ['prompt image', 'auto', { promptimages: ['p1'] }, [], 'T2VA', 'reference', true],
        ['prompt audio', 'auto', { promptaudios: 'audio-fixture' }, [], 'T2VA', 'reference', true],
        ['prompt video', 'auto', { promptvideos: ['video-fixture'] }, [], 'T2VA', 'reference', true],
        ['empty references', 'auto', { promptimages: ['', null], promptaudios: [] }, [], 'T2VA', 'auto', false],
        ['frames and prompt references', 'auto', { initimage: 'first-frame', videoendimage: 'last-frame', promptimages: ['p1'] }, [], 'FL2VA', 'reference', true],
        ['First Frame with prompt references', 'first_frame', { initimage: 'first-frame', promptimages: ['p1'] }, ['Ref2VA'], 'I2VA', 'first_frame', true],
        ['Reference with empty slots', 'reference', {}, ['FL2VA'], 'T2VA', 'reference', false],
        ['Reference with an end frame', 'reference', { videoendimage: 'last-frame' }, [], 'L2VA', 'reference', false],
        ['FL2VA title with empty slots', 'auto', {}, ['Example fl2va'], 'T2VA', 'first_frame', false],
        ['Ref2VA title with empty slots', 'auto', {}, ['Example ref2va'], 'T2VA', 'reference', false],
        ['FL2VA title with conflicting refs', 'auto', { promptimages: ['p1'] }, ['FL2VA'], 'T2VA', 'first_frame', true],
        ['Ref2VA title with a conflicting frame', 'auto', { initimage: 'first-frame' }, ['Ref2VA'], 'I2VA', 'reference', false],
        ['both titles with a frame', 'auto', { initimage: 'first-frame' }, ['FL2VA', 'Ref2VA'], 'I2VA', 'first_frame', false],
        ['both titles with references', 'auto', { promptimages: ['p1'] }, ['FL2VA', 'Ref2VA'], 'T2VA', 'reference', true],
        ['both titles with empty slots', 'auto', {}, ['FL2VA / Ref2VA'], 'T2VA', 'reference', false]
    ];
    let input = {};
    getRequiredElementById = () => ({ value: input.model });
    getGenInput = () => ({ ...input, videoframes: '22', videofps: '12' });
    mState = { params: { videoframes: '22', videofps: '12' }, buildGenInput: () => ({ ...input }) };
    for (let methodSource of [source, simpleSource]) {
        let client = methodSource == source ? 'Classic' : 'Simple';
        let host = buildHost(['videoRequestFields'], { profileOverride: '', statusIsVideo: true }, methodSource);
        for (let [label, mode, params, titles, task, style, hasReferences] of cases) {
            input = { model: 'fixture-ref2va-model', videomodel: 'fixture-ref2va-model', videoframes: '125', videofps: '25', ...params };
            currentPresets = [{ param_map: { videoframes: '125', videofps: '25' } }, ...titles.map(title => ({ title }))];
            mState.activePresets = titles;
            host.statusProfileKey = JSON.stringify([host.effectiveModel(), host.profileOverride]);
            host.writeMode = mode;
            let fields = host.videoRequestFields();
            check(client + ' ' + label + ' resolves ' + task + ' / ' + style,
                fields.video_style == style && fields.video_task == task && fields.video_has_references == hasReferences
                && fields.video_duration == 140 / 25, JSON.stringify(fields));
        }
        input = { model: 'fixture-ref2va-model', initimage: 'first-frame', videoendimage: 'last-frame', promptimages: ['p1', 'p2', 'p3'] };
        for (let mode of ['first_frame', 'reference']) {
            host.writeMode = mode;
            let fields = host.enhanceRequestFields();
            check(client + ' ' + mode + ' uploads two keyframes followed by pictures, capped at four',
                JSON.stringify(fields.images) == JSON.stringify(['first-frame', 'last-frame', 'p1', 'p2'])
                && fields.video_image_roles == 'init,end,picture,picture' && !('image_roles' in fields)
                && fields.resolved_mode == 't2i', JSON.stringify(fields));
        }
    }
    document = { createElement: makeModeSelect };
    mUI = { el: makeModeSelect, openSheet: () => () => {} };
    mState.resolveGenTarget = () => ({ id: null });
    let payload;
    makeWSRequest = (route, data) => {
        payload = data;
        return { addEventListener: () => {} };
    };
    let host = buildHost(['open', 'startRun', 'renderProgress', 'renderAutoToggle', 'autoEnabled'], {
        writeMode: 'first_frame', profileOverride: 'minimax-h3', strength: 'full',
        fillProfileSelect: () => {}, applyStrengthOptions: () => {}, renderPill: () => {}, currentPrompt: () => 'A synthetic prompt'
    }, simpleSource);
    host.fillWriterSelect = () => {};
    host.open();
    clearInterval(host.run.timer);
    check('Simple sends H3 video style and image roles on the actual websocket request',
        payload?.video_style == 'first_frame' && payload?.video_task == 'FL2VA' && payload?.video_has_references
        && payload?.images?.length == 4 && payload?.video_image_roles == 'init,end,picture,picture', JSON.stringify(payload));

    mState.buildGenInput = () => { throw new Error('form unavailable'); };
    mState.initImage = { kind: 'path', value: 'first-frame' };
    mState.videoEndImage = { kind: 'path', value: 'last-frame' };
    mState.promptImages = [{ kind: 'path', value: 'prompt-reference' }];
    let fallback = host.referenceImages();
    check('Simple fallback preserves init/end/prompt image order and roles',
        JSON.stringify(fallback.images) == JSON.stringify(['first-frame', 'last-frame', 'prompt-reference'])
        && fallback.roles.join(',') == 'init,end,picture', JSON.stringify(fallback));
    document = { createElement: () => ({}), getElementById: () => null };
    mUI = null;
    mState = null;
    currentPresets = null;
    getGenInput = null;
}

// ====================================================================================================
// Part 24: server source contracts, paired with the executable capability/header NUnit cases.
// ====================================================================================================
{
    let root = REPO + '/src/BuiltinExtensions/PromptEnhance';
    let api = readFileSync(root + '/PromptEnhanceAPI.cs', 'utf8');
    let client = readFileSync(root + '/PromptEnhanceClient.cs', 'utf8');
    let profiles = readFileSync(root + '/PromptEnhanceProfiles.cs', 'utf8');
    check('the API threads video_style and reference presence into the header decision',
        api.includes('string video_style = "auto"') && api.includes('bool video_has_references = false')
        && api.includes('WorkflowForVideoProfile(profile.ID, model, videoHasReferences, videoStyle)'), '');
    check('filename markers remain on the unused capability helper', client.includes('Contains("ref2va", StringComparison.OrdinalIgnoreCase)') && client.includes('Contains("hybrid", StringComparison.OrdinalIgnoreCase)') && client.includes('Contains("erosmax", StringComparison.OrdinalIgnoreCase)'), '');
    check('H3 prepares images in t2i and uses actual reference presence for the image-order note',
        api.includes('resolvedMode == "edit" || (h3 && hasImages)') && api.includes('BuildH3ImageOrderNote(videoTask, videoImageRoles, videoHasReferences, preparedImages.Count)'), '');
    check('hybrid FL2VA without references keeps the task path and no Workflow line', client.includes('if (!string.IsNullOrWhiteSpace(workflow))') && client.includes('Task: {(VideoTasks.Contains(normalized) ? normalized : "T2VA")}'), '');
    check('video headers remain gated by KnownVideoProfileIDs', api.includes('if (PromptEnhanceProfiles.KnownVideoProfileIDs.Contains(profile.ID))'), '');
    check('both API paths resolve profile mode before applying edit mode', (api.match(/ResolveWriteModeForProfile\(profile,/g) || []).length == 2 && profiles.includes('return "t2i";'), '');
    check('status exposes video metadata without a client profile list', api.includes('["is_video"] = profile is not null && PromptEnhanceProfiles.KnownVideoProfileIDs.Contains(profile.ID)') && !source.includes('KnownVideoProfileIDs') && !simpleSource.includes('KnownVideoProfileIDs'), '');
}


// ====================================================================================================
// Part 25: the Writer select is built from enabled status endpoints and chooses endpoint_override.
// ====================================================================================================
{
    check('the panel markup builds a Writer select', source.includes('id="prompt_enhance_writer_select"') && source.includes('>Writer</label>'), '');
    document = {
        getElementById: () => null,
        createElement() {
            return { value: '', innerText: '' };
        }
    };
    localStorage.removeItem('promptenhance_endpoint');
    let select = {
        value: '',
        options: [],
        set innerHTML(value) {
            if (value == '') {
                this.options = [];
            }
        },
        appendChild(option) {
            this.options.push(option);
        }
    };
    getRequiredElementById = () => ({ value: 'some_model.safetensors' });
    let promptBox = makeFakeElement();
    promptBox.value = 'a cat';
    let calls = [];
    makeWSRequest = (url, inData) => {
        calls.push(inData);
        return new EventTargetWithClose();
    };
    let host = buildHost(['applyWriterEndpoints', 'onWriterChanged', 'open', 'close', 'resetPanel', 'showPanel', 'setStatus', 'setApplyEnabled'], {
        endpointSelect: select,
        endpointOverride: null,
        writerEndpoints: [],
        promptBox: promptBox,
        panel: { classList: makeFakeClassList(['prompt-enhance-panel-open']) },
        previewArea: makeFakeElement(),
        statusLine: makeFakeElement(),
        notesBlock: makeFakeElement(),
        conflictBlock: makeFakeElement(),
        passthroughBlock: makeFakeElement(),
        applyButton: makeFakeElement(),
        button: makeFakeElement(),
        applyEnabled: false,
        lastResult: null,
        running: false,
        autoRunning: false,
        settled: false,
        socket: null,
        profileOverride: '',
        strength: 'full'
    });
    localStorage.setItem('promptenhance_endpoint', 'retired');
    host.applyWriterEndpoints([
        { id: 'orca-27b', label: 'Orca 27B', model: 'hub/orca', enabled: true, healthy: true },
        { id: 'gemma-4-12b', model: 'google/gemma-4-12b', enabled: true, healthy: false },
        { id: 'off', model: 'skipped', enabled: false, healthy: true }
    ]);
    check('Writer options are the enabled endpoints, with a label and an unreachable suffix', select.options.length == 2
        && select.options[0].value == 'orca-27b' && select.options[0].innerText == 'Orca 27B'
        && select.options[1].value == 'gemma-4-12b' && select.options[1].innerText == 'gemma-4-12b (unreachable)',
        JSON.stringify(select.options));
    check('a missing stored id selects orca-27b without changing the saved choice', host.endpointOverride == 'orca-27b' && select.value == 'orca-27b'
        && localStorage.getItem('promptenhance_endpoint') == 'retired', `override=${host.endpointOverride}`);
    select.value = 'gemma-4-12b';
    host.onWriterChanged();
    check('choosing a Writer re-sends EnhancePrompt with that endpoint id', calls.length == 1 && calls[0].endpoint_override == 'gemma-4-12b'
        && localStorage.getItem('promptenhance_endpoint') == 'gemma-4-12b', `calls=${JSON.stringify(calls)}`);
    host.endpointOverride = 'retired';
    host.setPref('endpoint', 'retired');
    host.applyWriterEndpoints([
        { id: 'gemma-4-12b', label: 'Gemma 4 12B', enabled: true, healthy: null }
    ]);
    check('a stored id missing from the list falls back to the first enabled endpoint', host.endpointOverride == 'gemma-4-12b'
        && select.options.length == 1 && select.options[0].innerText == 'Gemma 4 12B' && select.value == 'gemma-4-12b',
        `override=${host.endpointOverride} label=${select.options[0] && select.options[0].innerText}`);
}

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
