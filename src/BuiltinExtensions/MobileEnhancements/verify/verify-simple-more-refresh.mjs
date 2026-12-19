/**
 * /simple More → Refresh. The row rescans models and LoRAs (TriggerRefresh, strong, no type) and reloads
 * Simple's own compact lists. It must not reload the page, wipe the app cache, or restart the server.
 *
 * The offline half loads the shipped m_*.js files from disk, so it does not use the running server's
 * in-memory asset copy. The live half serves those same files over the live API and runs a real rescan.
 *
 * Run from the repo root:
 *     node src/BuiltinExtensions/MobileEnhancements/verify/verify-simple-more-refresh.mjs
 * Set SWARM_OFFLINE_ONLY=1 to skip the live rescan. Set SWARM_CHROMIUM to override the browser.
 * Exits non-zero if any check fails.
 */
import { chromium } from 'playwright';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve, join } from 'path';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const M = `${REPO}/src/BuiltinExtensions/MobileEnhancements/Assets/m`;
const HUB = process.env.SWARM_URL || 'http://127.0.0.1:8085';

const results = [];
function check(name, pass, detail) {
    results.push({ name, pass: !!pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const browser = await chromium.launch(process.env.SWARM_CHROMIUM ? { executablePath: process.env.SWARM_CHROMIUM } : {});
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', e => pageErrors.push(e.message));
await page.route('**/*', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><body><div id="input_image_browser_upload_container"></div></body></html>',
}));
await page.goto('http://localhost/simple');
await page.clock.install();

for (let script of ['util.js', 'translator.js', 'site.js']) {
    await page.addScriptTag({ path: `${REPO}/src/wwwroot/js/${script}` });
}
await page.addScriptTag({ path: `${M}/m_ui.js` });
await page.addScriptTag({ path: `${M}/m_state.js` });
await page.evaluate(() => {
    window.mGen = { queueTotal: 0, pollStatus() {}, onFrame() {} };
    window.getSession = () => {};
    window.__calls = [];
    window.__loraCbs = [];
    window.__holdRefresh = true;
    window.__holdWeakRefresh = false;
    window.__failRefresh = false;
    window.__failParams = false;
    window.__paramsTransportFailures = 0;
    window.__reloaded = false;
    window.__confirmed = false;
    window.sendJsonToServer = (path, data, callback, errorHandle, timeout) => {
        let url = path.slice('API/'.length);
        let cb = (body, status = 200) => callback(status, body);
        window.__calls.push({ 'url': url, 'data': JSON.parse(JSON.stringify(data)), 'timeout': timeout });
        if (url == 'ListModels') {
            window.__loraCbs.push(cb);
            return;
        }
        if (url == 'TriggerRefresh') {
            if (data.strong == false) {
                if (window.__holdWeakRefresh) {
                    window.__weakRefreshCb = cb;
                    return;
                }
                cb({ 'success': true, 'refreshed': false });
                return;
            }
            if (window.__holdRefresh) {
                window.__refreshCb = cb;
                window.__refreshErr = errorHandle;
                return;
            }
            if (window.__failRefresh) {
                cb({ 'error': 'Permission denied.', 'error_id': 'permission_denied' }, 403);
                return;
            }
            cb({ 'success': true });
            return;
        }
        if (url == 'ListT2IParams') {
            if (window.__failParams) {
                cb({ 'error': 'params failed' }, 500);
                return;
            }
            if (window.__paramsTransportFailures > 0) {
                window.__paramsTransportFailures--;
                errorHandle(new ProgressEvent('timeout'));
                return;
            }
            cb({
                'list': [],
                'models': {
                    'Stable-Diffusion': [['kept.safetensors', 'sdxl']],
                    'LoRA': [['kept-lora.safetensors', 'sdxl', 1, 2]],
                },
                'model_classes': {},
                'wildcards': [],
            });
            return;
        }
        if (url == 'GetMyUserData') {
            cb({ 'presets': [{ 'title': 'after-refresh' }], 'starred_models': { 'LoRA': ['kept-lora.safetensors'] } });
            return;
        }
        if (errorHandle) {
            errorHandle(`unexpected ${url}`);
        }
    };
});
await page.addScriptTag({ path: `${M}/m_create.js` });
let appSource = readFileSync(`${M}/m_app.js`, 'utf8');
check('shipped boot still calls init, which this harness strips', appSource.trimEnd().endsWith('mApp.init();'));
await page.evaluate(source => {
    eval(source.replace('mApp.init();', ''));
    window.mApp.hardRefresh = () => { window.__reloaded = true; };
    window.mApp.restartServer = () => { window.__reloaded = true; };
    window.mUI.confirm = () => { window.__confirmed = true; };
}, appSource);

async function freshPanel() {
    return await page.evaluate(() => {
        document.body.innerHTML = '';
        window.mUI.toastBox = null;
        window.__calls = [];
        window.__loraCbs = [];
        window.__confirmed = false;
        window.__reloaded = false;
        let panel = document.createElement('div');
        document.body.appendChild(panel);
        window.mApp.buildMore(panel);
        let rows = [...panel.querySelectorAll('.m-more-item')];
        window.__refresh = rows.find(row => row.textContent == 'Refresh');
        return rows.map(row => row.textContent);
    });
}

let labels = await freshPanel();
check('no page errors while loading Simple scripts', pageErrors.length == 0, pageErrors.join(' | '));
check('More has a Refresh row', labels.includes('Refresh'));
check('Refresh is distinct from Clear Cache, Reset, and Restart',
    labels.includes('Clear Cache') && labels.includes('Reset Mobile Client') && labels.includes('Restart Server')
    && labels.filter(label => label == 'Refresh').length == 1);
check('Refresh sorts with the other rows', labels.indexOf('Refresh') > labels.indexOf('Open Classic UI')
    && labels.indexOf('Refresh') < labels.indexOf('Reset Mobile Client'));

await page.evaluate(() => {
    window.__applied = [];
    window.__aborted = 0;
    window.mState.params['model'] = 'kept.safetensors';
    window.mState.params['loras'] = ['kept-lora.safetensors'];
    window.mState.params['loraweights'] = ['0.5'];
    window.mState.userDataRefreshedAt = Date.now();
    window.mCreate.loraList = [{ 'name': 'stale.safetensors', 'title': 'STALE', '_mListed': true }];
    window.mCreate.loraMap = new Map([['stale.safetensors', window.mCreate.loraList[0]]]);
    window.mCreate.modelList = [{ 'name': 'old-ckpt.safetensors', 'preview_image': 'old' }];
    window.mCreate.loraFetchXhrs = [{ abort() { window.__aborted++; } }];
    window.mCreate.enqueueLoraFetch({
        'path': '', 'depth': 1, 'search': '', 'offset': 0, 'limit': 1,
        'sort': { 'mode': 'Name', 'reverse': false }, 'wanted': 'stale.safetensors',
    }, (failed, err, data) => { window.__applied.push(data); });
    window.mModels = {
        'grid': document.createElement('div'),
        'refreshCount': 0,
        refresh() { this.refreshCount++; },
    };
    window.mCreate.modelSheetReload = () => { window.__modelSheet = (window.__modelSheet || 0) + 1; };
    window.__modelSheet = 0;
    window.__refresh.click();
});

check('Refresh posts TriggerRefresh like Classic, without the full list body', await page.evaluate(() => {
    let call = window.__calls.find(item => item.url == 'TriggerRefresh');
    return !!call && call.data.strong == true && call.data.refreshType == null && call.data.returnData == false;
}), await page.evaluate(() => JSON.stringify(window.__calls)));
check('the row shows a busy label and ignores a second tap', await page.evaluate(() => {
    window.mCreate.refreshModels(window.__refresh);
    let triggers = window.__calls.filter(item => item.url == 'TriggerRefresh');
    return window.__refresh.disabled && window.__refresh.textContent == 'Refreshing' && triggers.length == 1;
}));
check('in-flight LoRA metadata is aborted and not applied', await page.evaluate(() => {
    let cb = window.__loraCbs[0];
    if (cb) {
        cb({ 'files': [{ 'name': 'stale.safetensors', 'title': 'STALE-LATE' }] });
    }
    let late = (window.mCreate.loraList || []).some(model => model.title == 'STALE-LATE');
    return window.__aborted == 1 && window.__applied.length == 0 && !late && window.mCreate.loraFetchPaused == true;
}), await page.evaluate(() => `aborted=${window.__aborted} applied=${window.__applied.length} paused=${window.mCreate.loraFetchPaused}`));

await page.evaluate(() => { window.__refreshCb({ 'success': true }); });

check('then reloads compact ListT2IParams and user stars', await page.evaluate(() => {
    let params = window.__calls.filter(item => item.url == 'ListT2IParams');
    let user = window.__calls.filter(item => item.url == 'GetMyUserData');
    return params.length == 1 && params[0].data.compact == true && user.length == 1;
}), await page.evaluate(() => JSON.stringify(window.__calls.map(item => item.url))));
check('LoRA and checkpoint caches rebuild, and the Models tab repaints', await page.evaluate(() => {
    let names = (window.mCreate.loraList || []).map(model => model.name);
    let staleTitle = (window.mCreate.loraList || []).some(model => model.title);
    return names.includes('kept-lora.safetensors') && !names.includes('stale.safetensors') && !staleTitle
        && window.mCreate.modelList == null && window.mModels.refreshCount == 1 && window.__modelSheet == 1;
}), await page.evaluate(() => JSON.stringify({
    names: (window.mCreate.loraList || []).map(model => model.name),
    modelList: window.mCreate.modelList,
    refresh: window.mModels.refreshCount,
    sheet: window.__modelSheet,
})));
check('keeps the current checkpoint and active LoRA', await page.evaluate(() =>
    window.mState.params['model'] == 'kept.safetensors'
    && window.mState.params['loras'][0] == 'kept-lora.safetensors'
    && window.mState.params['loraweights'][0] == '0.5'));
check('does not confirm, reload, hard-refresh, or restart', await page.evaluate(() =>
    !window.__confirmed && !window.__reloaded && !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'));
check('busy state ends with a short note', await page.evaluate(() => {
    let toast = document.querySelector('.m-toast');
    return !!toast && toast.textContent == 'Refreshed';
}), await page.evaluate(() => document.querySelector('.m-toast') && document.querySelector('.m-toast').textContent));

await freshPanel();
await page.evaluate(() => {
    window.__holdRefresh = false;
    window.__failRefresh = true;
    window.mUI.warnings = [];
    let orig = window.mUI.warn.bind(window.mUI);
    window.mUI.warn = message => { window.mUI.warnings.push(message); orig(message); };
    window.mModels.grid = null;
    window.mCreate.modelSheetReload = null;
    window.__refresh.click();
});
check('failure restores the row and reports', await page.evaluate(() =>
    !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'
    && window.mUI.warnings.length == 1 && window.mUI.warnings[0] == 'Could not refresh: Permission denied.'
    && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused
    && !window.__calls.some(item => item.url == 'ListT2IParams')
    && window.__calls.filter(item => item.url == 'TriggerRefresh').length == 1
    && !window.__reloaded));
check('a failed param reload also restores the row', await page.evaluate(() => {
    window.__calls = [];
    window.__failRefresh = false;
    window.__failParams = true;
    window.mUI.warnings = [];
    window.__refresh.click();
    return !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'
        && window.__calls.some(item => item.url == 'TriggerRefresh')
        && window.__calls.some(item => item.url == 'ListT2IParams')
        && window.mUI.warnings.some(message => `${message}`.includes('Could not refresh'))
        && !window.__reloaded;
}));

await freshPanel();
check('a lost response keeps Refresh busy while the server finishes and ignores a second tap', await page.evaluate(() => {
    window.__holdRefresh = true;
    window.__holdWeakRefresh = true;
    window.__failParams = false;
    window.mUI.warnings = [];
    window.mState.models = { 'Stable-Diffusion': [['old-ckpt.safetensors', 'sdxl']] };
    window.mCreate.loraList = [{ 'name': 'stale.safetensors' }];
    window.__refresh.click();
    window.__refreshCb(null, 502);
    window.mCreate.refreshModels(window.__refresh);
    let triggers = window.__calls.filter(item => item.url == 'TriggerRefresh');
    return window.__refresh.disabled && window.__refresh.textContent == 'Refreshing'
        && window.mCreate.catalogRefreshBusy && window.mCreate.loraFetchPaused && !window.mUI.warnings.length
        && triggers.length == 2 && triggers[0].data.strong == true && triggers[1].data.strong == false
        && triggers[1].data.returnData == false && !window.__calls.some(item => item.url == 'ListT2IParams');
}));
check('transport recovery applies the compact lists and reports Refreshed', await page.evaluate(() => {
    window.__weakRefreshCb?.({ 'success': true, 'refreshed': false });
    let params = window.__calls.filter(item => item.url == 'ListT2IParams');
    return params.length == 1 && params[0].data.compact == true
        && window.mState.models['Stable-Diffusion'][0][0] == 'kept.safetensors'
        && window.mCreate.loraList.length == 1 && window.mCreate.loraList[0].name == 'kept-lora.safetensors'
        && !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'
        && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused && !window.mUI.warnings.length
        && document.querySelector('.m-toast')?.textContent == 'Refreshed';
}));

await freshPanel();
check('a catalog transport failure keeps Refresh busy during backoff', await page.evaluate(() => {
    window.__holdWeakRefresh = false;
    window.__paramsTransportFailures = 5;
    window.mUI.warnings = [];
    window.__refresh.click();
    window.__refreshErr(new ProgressEvent('error'));
    return window.__refresh.disabled && window.__refresh.textContent == 'Refreshing'
        && window.mCreate.catalogRefreshBusy && window.mCreate.loraFetchPaused && !window.mUI.warnings.length
        && window.__calls.filter(item => item.url == 'ListT2IParams').length == 1;
}));
await page.clock.runFor(90000);
check('repeated catalog transport failures report once and restore the row', await page.evaluate(() => {
    let params = window.__calls.filter(item => item.url == 'ListT2IParams');
    return params.length == 5 && params.every(item => item.data.compact == true && item.timeout > 0)
        && window.__calls.filter(item => item.url == 'TriggerRefresh' && item.data.strong).length == 1
        && !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'
        && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused
        && window.mUI.warnings.length == 1 && window.mUI.warnings[0].startsWith('Could not refresh: ');
}));

await freshPanel();
await page.evaluate(() => {
    window.__paramsTransportFailures = 1;
    window.mUI.warnings = [];
    window.__refresh.click();
    window.__refreshErr();
});
await page.clock.runFor(15000);
check('a later compact retry can recover from an empty refresh error', await page.evaluate(() =>
    window.__calls.filter(item => item.url == 'ListT2IParams').length == 2
    && !window.__refresh.disabled && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused
    && !window.mUI.warnings.length && document.querySelector('.m-toast')?.textContent == 'Refreshed'));

await freshPanel();
await page.evaluate(() => {
    window.__holdWeakRefresh = true;
    window.mUI.warnings = [];
    window.__refresh.click();
    window.__refreshErr(new ProgressEvent('error'));
});
await page.clock.runFor(90000);
check('the recovery deadline releases Refresh and ignores a late acknowledgement', await page.evaluate(() => {
    window.__weakRefreshCb?.({ 'success': true, 'refreshed': false });
    window.__holdWeakRefresh = false;
    return !window.__refresh.disabled && window.__refresh.textContent == 'Refresh'
        && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused
        && !window.__calls.some(item => item.url == 'ListT2IParams')
        && window.mUI.warnings.length == 1 && window.mUI.warnings[0] == 'Could not refresh: request timed out'
        && document.querySelector('.m-toast')?.textContent == window.mUI.warnings[0];
}));

await freshPanel();
check('remote inventory failure still applies the refreshed local catalog', await page.evaluate(() => {
    window.mUI.warnings = [];
    window.__refresh.click();
    window.__refreshCb({
        'error': 'Local models refreshed. Refresh remote backends before remote generation.',
        'error_id': 'remote_inventory_refresh_failed',
        'local_refresh_completed': true,
    });
    return window.__calls.filter(item => item.url == 'TriggerRefresh').length == 1
        && window.__calls.filter(item => item.url == 'ListT2IParams' && item.data.compact).length == 1
        && window.__calls.some(item => item.url == 'GetMyUserData')
        && !window.__refresh.disabled && !window.mCreate.catalogRefreshBusy && !window.mCreate.loraFetchPaused
        && !window.mUI.warnings.some(message => message.startsWith('Could not refresh'));
}));

check('still no page errors', pageErrors.length == 0, pageErrors.join(' | '));

async function liveHub() {
    const liveErrors = [];
    const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        serviceWorkers: 'block',
    });
    const live = await context.newPage();
    live.on('pageerror', error => liveErrors.push(`page: ${error.message}`));
    live.on('console', msg => {
        if (msg.type() == 'error') {
            liveErrors.push(`console: ${msg.text()}`);
        }
    });
    const posts = [];
    live.on('request', request => {
        if (request.method() != 'POST') {
            return;
        }
        let url = request.url();
        if (url.includes('/API/TriggerRefresh') || url.includes('/API/ListT2IParams')) {
            posts.push({ 'url': url, 'body': request.postData() || '' });
        }
    });
    await context.route('**/ExtensionFile/MobileEnhancementsExtension/Assets/m/**', async route => {
        let name = new URL(route.request().url()).pathname.split('/').pop();
        let file = join(M, name);
        if (!existsSync(file)) {
            await route.continue();
            return;
        }
        let type = name.endsWith('.css') ? 'text/css' : 'text/javascript';
        await route.fulfill({
            status: 200,
            contentType: type,
            headers: { 'cache-control': 'no-store' },
            body: readFileSync(file),
        });
    });
    let response = await live.goto(`${HUB}/simple`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    check('live hub opened /simple', response && response.ok(), response ? `${response.status()}` : 'no response');
    let more = live.locator('a.m-header-link[href="#more"]');
    try {
        await more.waitFor({ timeout: 20000 });
    }
    catch (e) {
        check('live hub reached the Simple shell', false, 'More link did not appear (login or boot failure)');
        await context.close();
        return;
    }
    await more.click();
    let refresh = live.locator('button.m-more-item', { hasText: /^Refresh$/ });
    try {
        await refresh.waitFor({ timeout: 20000 });
    }
    catch (e) {
        check('live More shows the disk copy of Refresh', false, 'row missing — route did not replace the cached script');
        await context.close();
        return;
    }
    check('live page is running the new refreshModels', await live.evaluate(() => typeof mCreate.refreshModels == 'function'));
    let before = posts.length;
    await refresh.click();
    try {
        await live.waitForFunction(() => {
            let row = [...document.querySelectorAll('button.m-more-item')].find(item => item.textContent == 'Refreshing' || item.textContent == 'Refresh');
            return row && row.textContent == 'Refreshing';
        }, { timeout: 10000 });
        check('live Refresh shows busy while the rescan runs', true);
    }
    catch (e) {
        check('live Refresh shows busy while the rescan runs', false, 'never showed Refreshing');
    }
    try {
        await live.waitForFunction(() => {
            let row = [...document.querySelectorAll('button.m-more-item')].find(item => item.textContent == 'Refresh');
            return row && !row.disabled;
        }, { timeout: 180000 });
        check('live Refresh finishes and re-enables', true);
    }
    catch (e) {
        check('live Refresh finishes and re-enables', false, 'still busy after 180s');
    }
    let mine = posts.slice(before);
    let trigger = mine.find(item => item.url.includes('/API/TriggerRefresh'));
    let params = mine.filter(item => item.url.includes('/API/ListT2IParams'));
    check('live click sent one TriggerRefresh', mine.filter(item => item.url.includes('/API/TriggerRefresh')).length == 1);
    check('live TriggerRefresh is a strong rescan without the full list', !!trigger
        && trigger.body.includes('"strong":true')
        && trigger.body.includes('"returnData":false')
        && !trigger.body.includes('"refreshType":"wildcards"'));
    check('live click reloaded compact ListT2IParams', params.some(item => item.body.includes('"compact":true')));
    check('live lists were replaced in the page', await live.evaluate(() => Array.isArray(mCreate.loraList) && mCreate.loraList.length > 0));
    let ours = liveErrors.filter(line => !line.includes('favicon') && !line.includes('Failed to load resource'));
    check('live hub had no console errors from the refresh', ours.length == 0, ours.join(' | '));
    await context.close();
}

let offlineFailed = results.some(item => !item.pass);
if (process.env.SWARM_OFFLINE_ONLY == '1') {
    console.log('SKIP  live hub refresh (SWARM_OFFLINE_ONLY=1)');
}
else if (offlineFailed) {
    check('live hub refresh', false, 'skipped because the offline checks failed');
}
else {
    try {
        await liveHub();
    }
    catch (e) {
        check('live hub refresh', false, `${e.message || e}`);
    }
}

await browser.close();
let failed = results.filter(item => !item.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed == 0 ? 0 : 1);
