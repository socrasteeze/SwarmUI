/** Offline checks for the Simple Generate and Stop lock. No browser or server is required. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let readSource = filename => readFileSync(new URL(`../Assets/m/${filename}`, import.meta.url), 'utf8');
let genSource = readSource('m_gen.js');
let createSource = readSource('m_create.js').replace(/\nmCreate = new MCreate\(\);\s*$/, '\n');
let gridSource = readSource('m_grid.js').replace(/\nmGrid.install\(\);\s*$/, '\n');

/** Loads the production classes with fake buttons, timers, and transport. */
function makeFixture() {
    let timers = new Map();
    let nextTimer = 1;
    let requests = [];
    let sockets = [];
    let messages = [];
    let warnings = [];
    let errors = [];
    let generateEvents = new Map();
    let genButton = {
        disabled: false,
        addEventListener(name, callback) { generateEvents.set(name, callback); },
        setPointerCapture() { }
    };
    let state = {
        prompt: 'A cat',
        activePresets: [],
        buildGenInput() { return { prompt: this.prompt, images: 1 }; },
        save() { },
        refreshBackendTargets(callback) { callback(); },
        resolveGenTarget() { return { id: null, fellBack: false }; }
    };
    let context = vm.createContext({
        console: { error() { }, warn() { } },
        document: { activeElement: null, addEventListener() { } },
        window: { addEventListener() { } },
        navigator: {},
        localStorage: { getItem() { return null; } },
        WebSocket: { OPEN: 1, CLOSED: 3 },
        session_id: 'synthetic-session',
        mState: state,
        genButton,
        MState: { toList: value => value ? value.split(',') : [] },
        mUI: { clearError() { }, note() { }, warn: value => warnings.push(value) },
        mAutoComplete: { hide() { } },
        showError: error => errors.push(error),
        setTimeout(callback, delay) {
            let timer = nextTimer++;
            timers.set(timer, { callback, delay });
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); },
        genericRequest(route, data, success, depth, failure) { requests.push({ route, data, success, failure }); },
        makeWSRequest(route, data, receive, depth, fail) {
            let socket = {
                route, receive, fail, readyState: 1,
                send(value) { messages.push(JSON.parse(value)); },
                addEventListener() { }
            };
            messages.push(data);
            sockets.push(socket);
            return socket;
        }
    });
    vm.runInContext(genSource, context);
    vm.runInContext(createSource + `
Object.assign(MCreate.prototype, {
    buildPreview() { },
    buildResolvedPrompt() { },
    mountHeaderReset() { },
    flushPromptSave() { },
    renderFrames() { },
    renderGenTarget() { },
    renderPreviewState() { },
    restoreLastCompleted() { }
});
mCreate = new MCreate();
mCreate.genButton = genButton;
mCreate.interruptButton = { disabled: false, textContent: '✕', classList: { toggle() { } } };
mCreate.genTargetButton = { disabled: false };
mCreate.wireGenerateButton();
`, context);
    vm.runInContext(gridSource, context);
    return { mCreate: context.mCreate, mGen: context.mGen, mGrid: context.mGrid,
        context, state, timers, requests, sockets, messages, warnings, errors, generateEvents };
}

/** Checks that the controls agree and the target caret stays available. */
function checkButtons(fixture, disabled, stopLabel = '✕') {
    let { genButton, interruptButton, genTargetButton } = fixture.mCreate;
    assert.equal(genButton.disabled, disabled, 'Generate disabled');
    assert.equal(interruptButton.disabled, disabled, 'Stop disabled');
    assert.equal(interruptButton.textContent, stopLabel, 'Stop label');
    assert.equal(genTargetButton.disabled, false, 'Target caret stays enabled');
}

/** Advances only the safety timer. The socket watcher uses a different delay. */
function expireLock(fixture) {
    let lockTimers = [...fixture.timers].filter(([, timer]) => timer.delay >= 10000 && timer.delay <= 15000);
    assert.equal(lockTimers.length, 1, 'one safety timeout between 10 and 15 seconds');
    let [id, timer] = lockTimers[0];
    fixture.timers.delete(id);
    timer.callback();
    checkButtons(fixture, false);
}

let single = makeFixture();
let completePrep;
let prepCalls = 0;
single.context.mFramePrep = {
    isSameFramePreset: () => true,
    prepareFramesForGenerate() {
        prepCalls++;
        return new Promise(resolve => { completePrep = resolve; });
    }
};
let pointer = { button: 0, clientX: 0, clientY: 0, pointerId: 1, preventDefault() { } };
single.generateEvents.get('pointerdown')(pointer);
checkButtons(single, false);
single.generateEvents.get('pointerup')(pointer);
checkButtons(single, true);
single.mCreate.doGenerate();
single.mCreate.doInterrupt();
assert.equal(prepCalls, 1);
assert.equal(single.messages.length, 0);
assert.equal(single.requests.length, 0);
completePrep();
await Promise.resolve();
assert.equal(single.messages.length, 1);
checkButtons(single, true);
single.mCreate.doGenerate();
assert.equal(single.messages.length, 1);
single.mGen.applyStatus({ status: { waiting_gens: 1 } });
checkButtons(single, true);
single.sockets[0].receive({ status: { waiting_gens: 1 } });
checkButtons(single, false);
delete single.context.mFramePrep;
single.mCreate.doGenerate();
assert.equal(single.sockets.length, 1, 'next Generate reuses the open socket');
assert.equal(single.messages.length, 2);
checkButtons(single, true);
single.sockets[0].receive({ socket_intention: 'close' });
single.sockets[0].receive({ discard_indices: [0] });
checkButtons(single, true);
single.sockets[0].receive({ status: { waiting_gens: 2 } });
checkButtons(single, false);
single.mCreate.doGenerate();
checkButtons(single, true);
single.sockets[0].fail('synthetic failure');
checkButtons(single, false);
assert.match(single.errors[0], /synthetic failure/);
console.log('PASS Generate locks across frame prep and WebSocket send, then releases on status or error');

let grid = makeFixture();
let resolveTarget;
grid.state.refreshBackendTargets = callback => { resolveTarget = callback; };
grid.mGrid.active = true;
grid.mGrid.selected = { steps: ['20', '30'] };
grid.mCreate.doGenerate();
checkButtons(grid, true);
grid.mCreate.doGenerate();
resolveTarget();
assert.equal(grid.sockets.length, 1);
assert.equal(grid.sockets[0].route, 'GridGenRun');
assert.equal(grid.messages[0].gridAxes[0].vals, '20,30');
checkButtons(grid, true);
grid.mCreate.doGenerate();
assert.equal(grid.sockets.length, 1);
grid.sockets[0].receive({ status: { waiting_gens: 2 } });
checkButtons(grid, false);
console.log('PASS Grid Generate uses the same lock and releases on its first server status');

for (let outcome of ['success', 'failure']) {
    let stop = makeFixture();
    stop.mCreate.doInterrupt();
    checkButtons(stop, true, '…');
    stop.mCreate.doInterrupt();
    stop.mCreate.doGenerate();
    assert.equal(stop.requests.length, 1);
    assert.equal(stop.requests[0].route, 'InterruptAll');
    assert.equal(stop.requests[0].data.other_sessions, false);
    assert.equal(stop.messages.length, 0);
    stop.requests[0][outcome]('synthetic reply');
    checkButtons(stop, false);
    assert.equal(stop.requests[1].route, 'GetCurrentStatus');
    assert.equal(stop.warnings.length, outcome == 'failure' ? 1 : 0);
    console.log(`PASS Stop releases both controls on ${outcome} and re-polls status`);
}

let timeout = makeFixture();
timeout.mCreate.doInterrupt();
checkButtons(timeout, true, '…');
expireLock(timeout);
timeout.mCreate.doGenerate();
timeout.requests[0].success({});
checkButtons(timeout, true);
expireLock(timeout);
timeout.mCreate.doInterrupt();
timeout.sockets[0].receive({ status: { waiting_gens: 1 } });
checkButtons(timeout, true, '…');
timeout.requests.filter(request => request.route == 'InterruptAll')[1].success({});
checkButtons(timeout, false);
console.log('PASS Safety timeout restores both controls and late replies cannot release a newer action');

let slowPrep = makeFixture();
let finishLate;
slowPrep.context.mFramePrep = {
    isSameFramePreset: () => true,
    prepareFramesForGenerate: () => new Promise(resolve => { finishLate = resolve; })
};
slowPrep.mCreate.doGenerate();
expireLock(slowPrep);
finishLate();
await Promise.resolve();
assert.equal(slowPrep.messages.length, 0);
checkButtons(slowPrep, false);
console.log('PASS Frame prep that finishes after the timeout cannot submit a batch');
