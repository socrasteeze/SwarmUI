/** Behavioral checks for /simple fallback status polling. */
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
    let context = {
        console,
        session_id: 'session',
        WebSocket: { OPEN: 1, CLOSED: 3 },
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
        intervals,
        hide() { context.document.hidden = true; documentListeners.visibilitychange(); },
        wake() { context.document.hidden = false; documentListeners.visibilitychange(); },
        pageShow() { windowListeners.pageshow(); }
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
fresh.context.document.querySelector = () => chip;
fresh.context.mGen = fresh.socket;
vm.runInContext(readClient('m_app').split('\nmApp = new MApp();')[0] + '\nnew MApp().wireHeader();', fresh.context);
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
fresh.socket.pollStatus();
fresh.requests[0].success({ count: 1, jobs: [{ job_id: 'previous-session-job', phase: 'running', percent: 42, step: 12, total_steps: 20 }] });
check('a fresh session shows the recovered count and scalar progress with no socket',
    chip.textContent == '1' && chip.style.display == '' && fresh.context.create.previewCanvasLabel.textContent == 'Running · 42% · Step 12/20');
[...fresh.intervals.values()][0].callback();
fresh.requests[1].success({ count: 0, jobs: [] });
check('a recovered job disappearing refreshes visible Images', fresh.context.images.refreshed && chip.style.display == 'none');
