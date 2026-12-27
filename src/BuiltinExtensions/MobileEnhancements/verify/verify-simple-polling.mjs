/** Offline checks for /simple status polling and live preview reattach. */
import assert from 'assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import vm from 'vm';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const readClient = name => readFileSync(`${REPO}/src/BuiltinExtensions/MobileEnhancements/Assets/m/${name}.js`, 'utf8');
const SOURCE = readClient('m_gen');

function check(name, condition, detail = '') {
    assert.equal(condition, true, name);
    console.log(`PASS  ${name}${detail ? `  ${detail}` : ''}`);
}

function makeTestSocket() {
    let documentListeners = {};
    let windowListeners = {};
    let intervals = new Map();
    let nextTimer = 1;
    let requests = [];
    let errors = [];
    let sockets = [];
    class FakeSocket {
        static OPEN = 1;
        static CLOSED = 3;
        constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
        open() { this.readyState = 1; this.onopen?.(); }
        send(data) { this.sent.push(JSON.parse(data)); }
        message(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
        close() { this.readyState = 3; this.onclose?.({ wasClean: true }); }
        lose() { this.readyState = 3; this.onclose?.({ wasClean: false }); }
    }
    let context = {
        console,
        session_id: 'session',
        WebSocket: FakeSocket,
        getWSAddress() { return 'ws://synthetic'; },
        document: {
            hidden: false,
            addEventListener(name, callback) { documentListeners[name] = callback; }
        },
        window: {
            addEventListener(name, callback) { windowListeners[name] = callback; }
        },
        navigator: { wakeLock: null, vibrate: null },
        localStorage: { getItem() { return null; } },
        setTimeout() { return 0; },
        setInterval(callback, delay) {
            let id = nextTimer++;
            intervals.set(id, { callback, delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
        genericRequest(route, data, success, depth, failure) { requests.push({ route, data, success, failure }); },
        showError(error) { errors.push(error); },
        mUI: { warn() { } },
        makeWSRequest() { return null; }
    };
    vm.runInNewContext(`${SOURCE.replace('mGen = new MGenSocket();', 'this.MGenSocket = MGenSocket;')}`, context);
    return {
        context,
        socket: new context.MGenSocket(),
        requests,
        errors,
        sockets,
        intervals,
        hide() { context.document.hidden = true; documentListeners.visibilitychange(); },
        wake() { context.document.hidden = false; documentListeners.visibilitychange(); },
        pageShow() { windowListeners.pageshow(); },
        focus() { windowListeners.focus(); }
    };
}

let fixture = makeTestSocket();
fixture.socket.socket = { readyState: 1 };
let events = [];
fixture.socket.onFrame(kind => events.push(kind));
fixture.wake();
check('wake polls with an open socket', fixture.requests.length == 1 && fixture.requests[0].route == 'GetMyGenerationStatus');
fixture.requests[0].success({ count: 1, jobs: [{ job_id: 'job-1' }] });
check('active work starts one foreground timer', fixture.intervals.size == 1 && fixture.socket.queueTotal == 1);
fixture.pageShow();
check('pageshow reconciles with an open socket', fixture.requests.length == 2);
fixture.requests[1].failure('offline');
check('transport loss remains unknown and keeps polling', fixture.socket.jobs == null && fixture.intervals.size == 1 && events.includes('reconnecting') && fixture.errors.length == 0);
[...fixture.intervals.values()][0].callback();
fixture.requests[2].success({ count: 0, jobs: [] });
check('completion after loss marks history and stops polling', events.includes('finished') && fixture.intervals.size == 0);
fixture.hide();
fixture.socket.jobs = null;
fixture.socket.startPollingIfBusy();
check('hidden pages do not poll', fixture.intervals.size == 0);
fixture.wake();
fixture.requests[3].success({ count: 1, jobs: [{ job_id: 'job-2' }] });
fixture.socket.interrupt(() => {});
check('interrupt sends tracked job IDs only', fixture.requests[4].route == 'InterruptMyGeneration' && fixture.requests[4].data.job_ids[0] == 'job-2');

let fresh = makeTestSocket();
let chip = { textContent: '0', style: { display: 'none' } };
fresh.context.document.querySelector = selector => selector == '.m-queue-chip' ? chip : null;
fresh.context.mGen = fresh.socket;
vm.runInContext(readClient('m_create').split('\nmCreate = new MCreate();')[0] + `
    let classList = { toggle() {} };
    this.create = Object.create(MCreate.prototype);
    Object.assign(create, {
        liveTiles: {},
        previewWrap: { classList },
        previewCanvas: { classList },
        previewCanvasLabel: {},
        previewCanvasBar: { classList, style: { setProperty() {} } },
        previewGrid: { style: { setProperty() {} } },
        lastCompleted: [],
        previewBox: () => ({ width: 390, height: 160, gap: 5 })
    });
    mGen.onFrame((kind, data) => create.onFrame(kind, data));
`, fresh.context);
vm.runInContext(readClient('m_images').split('\nmImages = new MImages();')[0] + `
    this.images = Object.create(MImages.prototype);
    images.panel = { classList: { contains: () => true } };
    images.refresh = () => { images.refreshed = true; };
    mGen.onFrame((kind, data) => images.onFrame(kind, data));
`, fresh.context);
Object.assign(fresh.context, {
    getSession(callback) {
        fresh.context.session_id = 'new-session';
        callback();
    },
    mState: { load() {}, refreshBackendTargets() {} },
    mAutoComplete: { loadSettings() {} }
});
Object.assign(fresh.context.mUI, { registerTab() {}, initRouter() {}, initKeyboardWatch() {} });
vm.runInContext(readClient('m_app'), fresh.context);
let initialStatus = fresh.requests.find(request => request.route == 'GetMyGenerationStatus');
check('app boot requests status after opening a new session', Boolean(initialStatus) && fresh.context.session_id == 'new-session');
initialStatus.success({ count: 1, remaining: 100,
    jobs: [{ job_id: 'previous-session-job', phase: 'running', percent: 42, step: 12, total_steps: 20 }] });
check('boot shows the previous session image count and scalar progress',
    chip.textContent == '100' && chip.style.display == '' && fresh.context.create.previewCanvasLabel.textContent == 'Running · 42% · Step 12/20');
let timer = [...fresh.intervals.values()][0];
check('active images start one three-second poll timer', fresh.intervals.size == 1 && timer.delay == 3000);
let beforeTick = fresh.requests.length;
timer.callback();
timer.callback();
fresh.requests.at(-1).success({ count: 0, remaining: 4, jobs: [] });
check('slow responses do not stack timer requests', fresh.requests.length == beforeTick + 1);
check('positive remaining count updates the chip and keeps polling without jobs',
    chip.textContent == '4' && chip.style.display == '' && fresh.intervals.size == 1);
check('a recovered job disappearing refreshes visible Images', fresh.context.images.refreshed);
timer.callback();
fresh.requests.at(-1).success({ count: 1, remaining: 0, jobs: [{ job_id: 'finalizing-job', phase: 'finalizing' }] });
check('zero remaining images hide the chip and stop the timer while a job finalizes',
    chip.style.display == 'none' && fresh.intervals.size == 0 && fresh.socket.jobs[0]?.job_id == 'finalizing-job');
fresh.focus();
check('focus immediately requests status from idle', fresh.requests.length == beforeTick + 3 && fresh.requests.at(-1).route == 'GetMyGenerationStatus');
fresh.requests.at(-1).success({ count: 1, remaining: 0, planning: true, jobs: [{ job_id: 'new-remote-job' }] });
check('polling continues while a recovered job plans its image count', chip.style.display == 'none' && fresh.intervals.size == 1);
[...fresh.intervals.values()][0].callback();
fresh.requests.at(-1).success({ count: 1, remaining: 7, jobs: [{ job_id: 'new-remote-job' }] });
check('focus recovers work started elsewhere while idle', chip.textContent == '7' && chip.style.display == '' && fresh.intervals.size == 1);


let machines = makeTestSocket();
let machineSheet;
function machineElement(tag, classes, textContent) {
    return {
        textContent, children: [], events: {},
        appendChild(child) { this.children.push(child); },
        replaceChildren() { this.children = []; },
        setAttribute() {},
        addEventListener(name, callback) { this.events[name] = callback; }
    };
}
Object.assign(machines.context, {
    mGen: machines.socket,
    mState: { backendTargets: [{ kind: 'remote', parent: '12', label: 'Fixture peer' }] }
});
Object.assign(machines.context.mUI, {
    el: machineElement,
    openSheet(content, onClose) {
        machineSheet = content;
        return () => { machineSheet = null; onClose(); };
    }
});
vm.runInContext(readClient('m_create').split('\nmCreate = new MCreate();')[0] + `
    this.create = Object.create(MCreate.prototype);
    create.jobMachinesButton = mUI.el('button');
    create.trackedJob = { job_id: 'fixture-job', allowed_machines: ['hub'], available_machines: ['hub', 'spoke:12'] };
`, machines.context);
machines.context.create.openJobMachines();
let machineRows = machineSheet.children[1];
check('a pinned job displays the allowed machine and only offers other available machines',
    machineRows.children.map(row => row.textContent).join() == 'Hub,Add Fixture peer');
let addFixturePeer = machineRows.children[1].events.click;
addFixturePeer();
addFixturePeer();
check('adding a machine sends one job-scoped request',
    machines.requests.length == 1 && machines.requests[0].route == 'SetGenerationJobMachines'
    && machines.requests[0].data.job_id == 'fixture-job' && machines.requests[0].data.machines.join() == 'spoke:12'
    && machines.requests[0].data.mode == 'add');
machines.requests[0].success({});
check('the machine sheet closes and refreshes status after adding',
    machineSheet == null && machines.requests[1]?.route == 'GetMyGenerationStatus');
machines.context.create.trackedJob.allowed_machines = null;
machines.context.create.openJobMachines();
check('an unrestricted job displays Automatic without narrowing the set',
    machineSheet.children[1].children.map(row => row.textContent).join() == 'Automatic');

// The fake transport never connects to a server. All jobs, tiles and previews are synthetic.
let recovered = makeTestSocket();
recovered.context.mGen = recovered.socket;
recovered.context.mImages = { urlToPath() { return null; } };
vm.runInContext(readClient('m_create').split('\nmCreate = new MCreate();')[0] + `
    let classes = { toggle() {}, add() {}, contains() { return false; } };
    this.create = Object.create(MCreate.prototype);
    Object.assign(create, {
        liveTiles: {}, currentRequest: null, lastCompleted: [],
        previewWrap: { classList: classes }, previewCanvas: { classList: classes },
        previewCanvasLabel: {}, previewCanvasBar: { classList: classes, style: { setProperty() {} } },
        previewGrid: { style: { setProperty() {} }, appendChild() {}, innerHTML: '' },
        previewBox: () => ({ width: 390, height: 160, gap: 5 }),
        buildTile() {
            let img = { src: '', naturalWidth: 0, naturalHeight: 0 };
            let bar = { style: {} };
            let tileClasses = new Set();
            return { dataset: {}, classList: { add(name) { tileClasses.add(name); }, contains(name) { return tileClasses.has(name); } }, remove() {}, appendChild() {},
                querySelector(selector) { return selector == 'img' ? img : selector == '.m-tile-progress' ? bar : null; } };
        }
    });
    mGen.onFrame((kind, data) => create.onFrame(kind, data));
`, recovered.context);
let recoveredEvents = [];
recovered.socket.onFrame((kind, data) => recoveredEvents.push({ kind, data }));
recovered.socket.pollStatus();
recovered.requests[0].success({ count: 2, jobs: [
    { job_id: 'job-a', phase: 'running', percent: 20 },
    { job_id: 'job-b', phase: 'running', percent: 40 }
] });
check('poll opens one watcher for the selected recovered job', recovered.sockets.length == 1 && recovered.sockets[0].url == 'ws://synthetic/API/WatchMyGenerationWS');
let watcher = recovered.sockets[0];
recovered.context.session_id = 'renewed-session';
watcher.open();
check('watcher sends the current session and one selected job on open', watcher.sent.length == 1 && watcher.sent[0].session_id == 'renewed-session' && watcher.sent[0].job_id == 'job-a');
let frame = (sequence, progress, active = progress.map(item => item.tile_id)) => ({ job_id: 'job-a', sequence, snapshot: sequence == 0, active_tiles: active, gen_progress: progress });
let tile = (id, request, index, preview) => ({ tile_id: id, request_id: request, batch_index: index, overall_percent: 0.25, current_percent: 0.5, ...(preview ? { preview } : {}) });
let tileA = '1:0:1';
let tileB = '1:1:1';
watcher.message(frame(0, [tile(tileA, 'grid-request', 1)]));
check('progress without a preview keeps the scalar canvas', Object.keys(recovered.context.create.liveTiles).length == 0);
watcher.message(frame(1, [tile(tileA, 'grid-request', 1, 'data:image/png;base64,AA=='), tile(tileB, 'grid-request', 1, 'data:image/png;base64,AQ==')]));
check('split GridGen runs with identical request and batch indices render separate tiles', Object.keys(recovered.context.create.liveTiles).length == 2);
let progressCount = recoveredEvents.filter(event => event.kind == 'progress').length;
watcher.message(frame(1, [tile(tileA, 'grid-request', 1, 'data:image/png;base64,Ag==')]));
check('duplicate sequence is ignored', recoveredEvents.filter(event => event.kind == 'progress').length == progressCount);
watcher.message({ job_id: 'job-b', sequence: 2, snapshot: false, active_tiles: ['other'], gen_progress: [tile('other', 'other', 0, 'data:image/png;base64,Aw==')] });
check('another job frame does not change the selected preview', Object.keys(recovered.context.create.liveTiles).length == 2 && recoveredEvents.filter(event => event.kind == 'progress').length == progressCount);
recovered.context.create.onFrame('image', { job_id: 'job-a', tile_id: tileA, image: 'data:image/png;base64,BA==' });
watcher.message(frame(2, [tile(tileA, 'grid-request', 1, 'data:image/png;base64,BQ==')]));
check('stale preview cannot overwrite a completed image', recovered.context.create.liveTiles[`job-a_${tileA}`].querySelector('img').src == 'data:image/png;base64,BA==');
check('a grid tile that stops running drops its unfinished preview', Object.keys(recovered.context.create.liveTiles).length == 1);
let beforeLoss = recovered.requests.length;
watcher.lose();
check('unexpected watcher close reports reconnecting without a failure banner', recoveredEvents.some(event => event.kind == 'reconnecting') && !recoveredEvents.some(event => event.kind == 'error') && recovered.errors.length == 0);
assert.equal(recovered.requests[beforeLoss].route, 'GetMyGenerationStatus');
recovered.requests[beforeLoss].success({ count: 2, jobs: [{ job_id: 'job-a', phase: 'running' }, { job_id: 'job-b', phase: 'running' }] });
check('poll reattaches a lost watcher without replaying generation', recovered.sockets.length == 2 && recovered.sockets.every(socket => socket.url.endsWith('/WatchMyGenerationWS')));
let reattached = recovered.sockets[1];
reattached.open();
reattached.message(frame(0, [tile(tileB, 'grid-request', 1, 'data:image/png;base64,AA==')]));
check('reattached watcher renders the buffered image from a fresh snapshot', recovered.context.create.liveTiles[`job-a_${tileB}`].querySelector('img').src == 'data:image/png;base64,AA==');
recovered.hide();
check('hiding the page closes the watcher', reattached.readyState == 3);
recovered.wake();
let wakeRequest = recovered.requests[recovered.requests.length - 1];
wakeRequest.success({ count: 1, jobs: [{ job_id: 'job-a', phase: 'running' }] });
check('waking polls and reopens the watcher', recovered.sockets.length == 3);
let finalWatcher = recovered.sockets[2];
finalWatcher.open();
let beforeComplete = recovered.requests.length;
finalWatcher.message({ job_id: 'job-a', complete: true });
check('watcher completion requests authoritative status', recovered.requests.length > beforeComplete && recovered.requests.at(-1).route == 'GetMyGenerationStatus');
recovered.requests.at(-1).success({ count: 0, jobs: [] });
check('authoritative completion finishes without generation replay', recoveredEvents.some(event => event.kind == 'finished') && recovered.sockets.every(socket => socket.url.endsWith('/WatchMyGenerationWS')));
