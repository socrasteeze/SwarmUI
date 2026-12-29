/**
 * /simple Prompt Enhance harness (fork). Guards the Create-panel chrome that replaced Coach:
 *
 * 1. The prompt-header pill is Enhance (not Coach); Coach registers under More > Prompt Coach.
 * 2. applyStatusToButton disables the pill with a reason when no profile resolves; enables it when one does
 *    (unhealthy endpoints still enable, matching desktop).
 * 3. The sheet streams chunks into the preview, enables Apply on a non-empty result, never enables Apply
 *    on conflict/passthrough/empty result, and applyResult writes the prompt + provenance into mState.
 * 4. Tapping the pill opens a bottom sheet (review flow) even while the pill reads as disabled, so the
 *    profile override inside the sheet stays reachable.
 * 5. Synthetic sockets exercise progress, dismissal, and stale frames without a running server.
 *
 * Runs the REAL shipped /simple sources with Playwright, same pattern as verify-simple-coach.mjs.
 *     node src/BuiltinExtensions/MobileEnhancements/verify/verify-simple-enhance.mjs
 */
import { chromium } from 'playwright';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const M = `${REPO}/src/BuiltinExtensions/MobileEnhancements/Assets/m`;
const TAGDEX = `${REPO}/src/BuiltinExtensions/TagDex/Assets`;
const WIDTH = 390, HEIGHT = 844;

const TOAST = '<div class="center-toast toast-error-box" id="center_toast">'
    + '<div class="toast hide" id="error_toast_box"><div class="toast-body" id="error_toast_content"></div></div></div>';
const html = readFileSync(`${M}/index.html`, 'utf8')
    .replace('[HEADEXTRA]', '')
    .replace('[REMAPS]', '[]')
    .replaceAll('[TOAST]', TOAST)
    .replaceAll('[VARY]', '1');

const CLIENT = ['m.css', 'm_state.js', 'm_gen.js', 'm_ui.js', 'm_autocomplete.js', 'm_coach.js', 'm_enhance.js', 'm_create.js',
    'm_grid.js', 'm_presets.js', 'm_images.js', 'm_models.js'];
const FILES = {
    '/js/util.js': `${REPO}/src/wwwroot/js/util.js`,
    '/css/site.css': `${REPO}/src/wwwroot/css/site.css`,
    '/css/themes/modern.css': `${REPO}/src/wwwroot/css/themes/modern.css`,
    '/css/themes/modern_dark.css': `${REPO}/src/wwwroot/css/themes/modern_dark.css`,
    '/ExtensionFile/TagDexExtension/Assets/tagdex_core.js': `${TAGDEX}/tagdex_core.js`,
    '/ExtensionFile/TagDexExtension/Assets/m_tagdex.js': `${TAGDEX}/m_tagdex.js`,
    '/ExtensionFile/TagDexExtension/Assets/m_tagdex.css': `${TAGDEX}/m_tagdex.css`,
};
for (const file of CLIENT) {
    FILES[`/ExtensionFile/MobileEnhancementsExtension/Assets/m/${file}`] = `${M}/${file}`;
}

const results = [];
function check(name, pass, detail) {
    results.push({ name, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const browser = await chromium.launch(process.env.SWARM_CHROMIUM ? { executablePath: process.env.SWARM_CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
await page.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path == '/simple') {
        return route.fulfill({ contentType: 'text/html', body: html });
    }
    const file = FILES[path];
    if (file) {
        return route.fulfill({ contentType: file.endsWith('.css') ? 'text/css' : 'application/javascript', body: readFileSync(file, 'utf8') });
    }
    return route.fulfill({ contentType: 'application/javascript', body: '' });
});

await page.addInitScript(() => {
    window.showError = function (message) { window.__err = message; };
    window.getUserSetting = () => '';
    window.largeCountStringify = value => `${value}`;
    window.getTextSelRange = () => [0, 0];
    window.makeWSRequest = () => null;
    window.getSession = () => {};
    window.getImageOutPrefix = () => 'View/local';
    window.isValidMediaPath = () => true;
    window.permissions = { hasPermission: () => true };
    window.__enhanceStatus = {
        pack_version: 'test',
        profiles: [{ id: 'anima', display: 'Anima', target_model: 'Anima' }],
        endpoints: [{ id: 'writer', kind: 'ollama', model: 'test', enabled: true, healthy: true }],
        resolved: { profile: null, reason: 'No profile for this model', strengths: ['faithful', 'expand', 'full'] }
    };
    window.genericRequest = (route, args, callback) => {
        if (route == 'ListPromptEnhanceStatus') {
            callback(JSON.parse(JSON.stringify(window.__enhanceStatus)));
        }
        else if (route == 'GetMyUserData') {
            callback({ presets: [], starred_models: {} });
        }
        else if (route == 'ListT2IParams') {
            callback({ list: [] });
        }
        else if (route == 'ListModels') {
            callback({ files: [], folders: [] });
        }
        else {
            callback({});
        }
    };
});
page.on('pageerror', e => check(`no page errors (${e.message})`, false));

await page.goto('http://localhost/simple');
await page.waitForFunction(() => typeof mCreate != 'undefined' && typeof mEnhance != 'undefined' && typeof mCoach != 'undefined');
await page.evaluate(() => {
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    panel.classList.add('m-tab-active');
    mCreate.build(panel);
});

const chrome = await page.evaluate(() => {
    let enhance = document.querySelector('.m-enhance-pill');
    let coach = document.querySelector('.m-coach-pill');
    let more = (mUI.moreItems || []).some(item => item.label == 'Prompt Coach');
    return {
        enhanceOnToolbar: !!(enhance && enhance.parentElement.classList.contains('m-prompt-toolbar')),
        coachGone: !coach,
        moreCoach: more,
        sheets: document.querySelectorAll('.m-sheet').length
    };
});
check('Enhance pill sits on the prompt toolbar', chrome.enhanceOnToolbar && chrome.sheets == 0, JSON.stringify(chrome));
check('Coach pill is gone from the prompt toolbar', chrome.coachGone, JSON.stringify(chrome));
check('Prompt Coach is registered under More', chrome.moreCoach, JSON.stringify(chrome));

// Status: no profile -> disabled label/title; with profile -> enabled (even if unhealthy).
const disabled = await page.evaluate(() => {
    mEnhance.applyStatusToButton({
        resolved: { profile: null, reason: 'No writer profile available for the current model.' },
        endpoints: []
    });
    return { enabled: mEnhance.buttonEnabled, text: mEnhance.pillEl.textContent, title: mEnhance.pillEl.title,
        disabledClass: mEnhance.pillEl.classList.contains('m-enhance-pill-disabled') };
});
check('no resolved profile disables the Enhance pill with a reason',
    !disabled.enabled && disabled.disabledClass && disabled.title.includes('No writer profile'), JSON.stringify(disabled));

const enabledUnhealthy = await page.evaluate(() => {
    mEnhance.applyStatusToButton({
        resolved: { profile: 'anima', reason: null },
        endpoints: [{ id: 'writer', healthy: false }]
    });
    return { enabled: mEnhance.buttonEnabled, text: mEnhance.pillEl.textContent, title: mEnhance.pillEl.title,
        disabledClass: mEnhance.pillEl.classList.contains('m-enhance-pill-disabled') };
});
check('resolved profile with unhealthy endpoint still enables Enhance',
    enabledUnhealthy.enabled && !enabledUnhealthy.disabledClass && enabledUnhealthy.title == 'No Prompt Enhance writer endpoint is currently reachable.',
    JSON.stringify(enabledUnhealthy));

const enabledHealthy = await page.evaluate(() => {
    mEnhance.applyStatusToButton({
        resolved: { profile: 'anima', reason: null },
        endpoints: [{ id: 'writer', healthy: true }]
    });
    return { enabled: mEnhance.buttonEnabled, title: mEnhance.pillEl.title };
});
check('resolved profile with healthy endpoint enables Enhance',
    enabledHealthy.enabled && enabledHealthy.title == 'Profile: Anima', JSON.stringify(enabledHealthy));

// Drive the real sheet with synthetic sockets, including events emitted during close().
await page.evaluate(() => {
    window.__enhanceCalls = [];
    window.__stubEnhanceSocket = () => {
        window.makeWSRequest = (route, payload, frame, depth, error) => {
            let socket = new EventTarget();
            socket.payload = payload;
            socket.frame = frame;
            socket.error = error;
            socket.closeCount = 0;
            socket.close = () => {
                socket.closeCount += 1;
                socket.onClose?.();
                socket.dispatchEvent(new Event('close'));
            };
            window.__enhanceCalls.push(socket);
            return socket;
        };
    };
    window.__stubEnhanceSocket();
});

// Frame handling and Apply go through the live review controls.
const frames = await page.evaluate(() => {
    mEnhance.open();
    let { content, status, preview, notes, applyBtn, progress } = mEnhance.sheet;
    let socket = window.__enhanceCalls.at(-1);
    socket.frame({ status: 'running' });
    socket.frame({ chunk: 'hello ' });
    socket.frame({ chunk: 'world' });
    let mid = { preview: preview.value, apply: mEnhance.applyEnabled };

    socket.frame({
        result: 'enhanced prompt text',
        notes: 'note line',
        original: 'raw idea',
        profile: 'anima',
        pack_version: '1',
        writer_model: 'w',
        endpoint: 'writer',
        cached: false,
        strength: 'full'
    });
    let afterResult = {
        preview: preview.value,
        apply: mEnhance.applyEnabled,
        notes: notes.textContent,
        notesShown: notes.style.display != 'none',
        idle: progress.hidden && !content.hasAttribute('aria-busy') && !status.textContent.includes('Writing')
    };

    mState.params['prompt'] = 'raw idea';
    mCreate.promptBox.value = 'raw idea';
    applyBtn.click();
    let applied = {
        prompt: mState.params['prompt'],
        box: mCreate.promptBox.value,
        provenance: JSON.parse(mState.params['promptenhanceprovenance'] || 'null')
    };

    return { mid, afterResult, applied };
});
check('chunks accumulate in the preview before a result',
    frames.mid.preview == 'hello world' && !frames.mid.apply, JSON.stringify(frames.mid));
check('a result frame enables Apply and shows notes',
    frames.afterResult.apply && frames.afterResult.preview == 'enhanced prompt text' && frames.afterResult.notesShown && frames.afterResult.idle,
    JSON.stringify(frames.afterResult));
check('Apply writes prompt + provenance',
    frames.applied.prompt == 'enhanced prompt text' && frames.applied.box == 'enhanced prompt text'
    && frames.applied.provenance && frames.applied.provenance.original == 'raw idea',
    JSON.stringify(frames.applied));

let canonical = '{"high_level_description":"A blue observatory.","compositional_deconstruction":{"background":"","elements":[]}}';
for (let prefix of ['', '<lora:sample-style:0.7> __star__ ']) {
    let result = prefix + canonical;
    let applied = await page.evaluate(result => {
        window.__stubEnhanceSocket();
        mEnhance.open();
        let sheet = mEnhance.sheet;
        let socket = window.__enhanceCalls.at(-1);
        socket.frame({ result, profile: 'ideogram-4', writer_model: 'fixture-writer', endpoint: 'fixture-endpoint' });
        let enabled = sheet.applyBtn.getAttribute('aria-disabled') == 'false' && sheet.preview.value == result;
        sheet.applyBtn.click();
        return { enabled, prompt: mState.params['prompt'], box: mCreate.promptBox.value };
    }, result);
    let label = prefix ? 'tagged Ideogram JSON' : 'bare Ideogram JSON';
    check(label + ' enables Simple Apply and displays the exact result', applied.enabled, JSON.stringify(applied));
    check('Simple Apply writes exact ' + label, applied.prompt == result && applied.box == result, JSON.stringify(applied));
}

// Pill opens a sheet even while disabled (profile override lives inside).
const opened = await page.evaluate(() => {
    mEnhance.applyStatusToButton({
        resolved: { profile: null, reason: 'No writer profile available for the current model.' },
        endpoints: []
    });
    window.makeWSRequest = () => null;
    mEnhance.open();
    let sheet = mEnhance.sheet.content;
    let profileSelect = sheet && sheet.querySelector('.m-enhance-select');
    return {
        sheets: document.querySelectorAll('.m-sheet').length,
        hasSheet: !!sheet,
        hasProfileSelect: !!profileSelect,
        idle: mEnhance.sheet.progress.hidden && !sheet.hasAttribute('aria-busy')
    };
});
check('tapping Enhance opens the review sheet even when disabled',
    opened.hasSheet && opened.sheets >= 1 && opened.hasProfileSelect, JSON.stringify(opened));
check('a null transport clears the loader and busy state', opened.idle);

const writer = await page.evaluate(() => {
    localStorage.removeItem('promptenhance_endpoint');
    mEnhance.endpointOverride = null;
    mEnhance.sheet.close();
    window.__enhanceStatus.endpoints = [
        { id: 'orca-27b', label: 'Orca 27B', model: 'hub/orca', enabled: true, healthy: true },
        { id: 'gemma-4-12b', model: 'google/gemma-4-12b', enabled: true, healthy: false },
        { id: 'off', model: 'skipped', enabled: false, healthy: true }
    ];
    window.__enhanceCalls = [];
    window.makeWSRequest = (route, data) => {
        window.__enhanceCalls.push(data);
        return { addEventListener() {}, close() {} };
    };
    mEnhance.refreshStatus();
    mEnhance.open();
    let sheet = mEnhance.sheet && mEnhance.sheet.content;
    let select = mEnhance.sheet && mEnhance.sheet.writerSelect;
    let labels = select ? [...select.options].map(option => option.textContent) : [];
    let first = window.__enhanceCalls[0] || null;
    select.value = 'gemma-4-12b';
    select.dispatchEvent(new Event('change'));
    let second = window.__enhanceCalls[1] || null;
    let result = {
        row: !!(sheet && sheet.querySelector('.m-enhance-writer')),
        labels,
        value: mEnhance.sheet && mEnhance.sheet.writerSelect && mEnhance.sheet.writerSelect.value,
        stored: localStorage.getItem('promptenhance_endpoint'),
        first: first && first.endpoint_override,
        second: second && second.endpoint_override,
        calls: window.__enhanceCalls.length
    };
    mEnhance.sheet.close();
    return result;
});
check('the enhance sheet builds a Writer select from enabled endpoints',
    writer.row && writer.labels.length == 2 && writer.labels[0] == 'Orca 27B' && writer.labels[1] == 'gemma-4-12b (unreachable)',
    JSON.stringify(writer));
check('opening the sheet sends the stored writer, and choosing one sends that id',
    writer.first == 'orca-27b' && writer.second == 'gemma-4-12b' && writer.stored == 'gemma-4-12b' && writer.value == 'gemma-4-12b',
    JSON.stringify(writer));

const editPayload = await page.evaluate(() => {
    let { initImage, videoEndImage, promptImages } = mState;
    let writeMode = mEnhance.writeMode;
    let fixture = value => ({ kind: 'path', value: 'raw/' + value + '.png' });
    try {
        mState.initImage = fixture('frame-start');
        mState.videoEndImage = fixture('frame-end');
        mState.promptImages = ['picture-1', 'picture-2', 'picture-3', 'picture-4', 'picture-5'].map(fixture);
        mEnhance.writeMode = 'auto';
        window.__stubEnhanceSocket();
        mEnhance.open();
        return window.__enhanceCalls.at(-1).payload;
    }
    finally {
        mEnhance.sheet?.close();
        mEnhance.writeMode = writeMode;
        Object.assign(mState, { initImage, videoEndImage, promptImages });
    }
});
check('Simple edit websocket sends frames and up to four prompt images with matching roles',
    editPayload.mode == 'auto' && editPayload.resolved_mode == 'edit'
    && JSON.stringify(editPayload.images) == JSON.stringify(['raw/frame-start.png', 'raw/frame-end.png', 'raw/picture-1.png',
        'raw/picture-2.png', 'raw/picture-3.png', 'raw/picture-4.png'])
    && editPayload.image_roles == 'init,end,picture,picture,picture,picture' && !('video_image_roles' in editPayload),
    JSON.stringify(editPayload));

const progress = await page.evaluate(() => {
    window.__stubEnhanceSocket();
    mEnhance.open();
    let { content, status, progress, preview } = mEnhance.sheet;
    let socket = window.__enhanceCalls.at(-1);
    let before = status.textContent;
    socket.frame({ heartbeat: true });
    let heartbeatIgnored = before == status.textContent && !preview.value;
    socket.frame({ status: 'running' });
    let waiting = status.textContent;
    socket.frame({ chunk: 'partial draft' });
    socket.frame({ status: 'running' });
    return {
        before, waiting, writing: status.textContent, heartbeatIgnored,
        bar: !progress.hidden && status.nextElementSibling == progress
            && progress.getAttribute('role') == 'progressbar' && !!progress.getAttribute('aria-label')
            && !progress.hasAttribute('aria-valuenow') && content.getAttribute('aria-busy') == 'true',
        animation: getComputedStyle(progress).animationName
    };
});
check('active progress is named, indeterminate and animated below the status',
    progress.bar && progress.animation == 'm-pending-slide', JSON.stringify(progress));
check('progress phases follow the writer and ignore heartbeat frames',
    progress.before.startsWith('Contacting writer') && progress.waiting.startsWith('Waiting for first token')
    && progress.writing.startsWith('Writing') && progress.heartbeatIgnored, JSON.stringify(progress));
await page.waitForFunction(() => /Writing · [1-9]\d*s$/.test(mEnhance.sheet.status.textContent), null, { timeout: 5000 });
check('elapsed seconds update while no frames arrive', true);
await page.emulateMedia({ reducedMotion: 'reduce' });
const reduced = await page.evaluate(() => {
    let bar = mEnhance.sheet.progress;
    let style = getComputedStyle(bar);
    return !bar.hidden && style.animationName == 'none' && style.backgroundColor != 'rgba(0, 0, 0, 0)';
});
check('reduced motion keeps a static visible bar', reduced);
await page.emulateMedia({ reducedMotion: 'no-preference' });

const race = await page.evaluate(() => {
    let errorBar = mUI.errorBar();
    let errorText = () => errorBar.bar.style.display == 'none' ? '' : errorBar.line.textContent;
    let clean = sheet => sheet.progress.hidden && !sheet.content.hasAttribute('aria-busy')
        && !sheet.status.textContent && !sheet.preview.value
        && [sheet.notes, sheet.conflict, sheet.passthrough].every(node => node.style.display == 'none' && !node.textContent);
    let oldSocket = window.__enhanceCalls.at(-1);
    let oldSheet = mEnhance.sheet;
    let late = socket => {
        socket.frame({ chunk: 'late chunk' });
        socket.frame({ result: 'late result', notes: 'late notice' });
        socket.error('late error');
        socket.dispatchEvent(new Event('close'));
    };
    oldSocket.onClose = () => late(oldSocket);
    mUI.clearError();
    oldSheet.writeSelect.value = 'edit';
    oldSheet.writeSelect.dispatchEvent(new Event('change'));
    late(oldSocket);
    let mode = clean(oldSheet) && oldSheet.content.isConnected && oldSocket.closeCount == 1
        && window.__enhanceCalls.at(-1).payload.mode == 'edit'
        && mEnhance.sheet.preview.value == '' && !mEnhance.applyEnabled && mEnhance.pillEl.disabled && !errorText();

    let checks = [];
    for (let [frame, node, action] of [
        [{ result: 'draft', notes: 'review note' }, 'notes', sheet => {
            sheet.profileSelect.selectedIndex = 1;
            sheet.profileSelect.dispatchEvent(new Event('change'));
        }],
        [{ conflict: 'conflict notice' }, 'conflict', sheet => {
            sheet.strengthSelect.value = 'faithful';
            sheet.strengthSelect.dispatchEvent(new Event('change'));
        }],
        [{ result: ' ' }, 'passthrough', sheet => {
            sheet.writerSelect.selectedIndex = 1;
            sheet.writerSelect.dispatchEvent(new Event('change'));
        }],
        [{ passthrough: true, reason: 'No model selected' }, 'passthrough', sheet => {
            [...sheet.content.querySelectorAll('button')].find(button => button.textContent == 'Reroll').click();
        }]
    ]) {
        let sheet = mEnhance.sheet;
        let socket = window.__enhanceCalls.at(-1);
        socket.frame(frame);
        let settled = !mEnhance.run && sheet.progress.hidden && !mEnhance.pillEl.disabled
            && sheet[node].style.display != 'none' && !!sheet[node].textContent
            && mEnhance.applyEnabled == !!frame.notes;
        action(sheet);
        late(socket);
        checks.push(settled && clean(sheet) && !mEnhance.applyEnabled && mEnhance.pillEl.disabled && !errorText());
    }
    let reroll = window.__enhanceCalls.at(-1).payload.seed > 0;

    let dismissals = [];
    for (let selector of ['.m-sheet-backdrop', '.m-sheet-grip']) {
        let sheet = mEnhance.sheet;
        let socket = window.__enhanceCalls.at(-1);
        let trigger = selector == '.m-sheet-backdrop'
            ? sheet.content.parentElement.previousElementSibling : sheet.content.parentElement.querySelector(selector);
        trigger.click();
        late(socket);
        dismissals.push(!mEnhance.sheet && clean(sheet) && sheet.content.isConnected
            && socket.closeCount == 1 && !mEnhance.pillEl.disabled && !errorText());
        mEnhance.open();
    }
    let socket = window.__enhanceCalls.at(-1);
    socket.error('active error');
    let error = !mEnhance.run && mEnhance.sheet.progress.hidden && !mEnhance.pillEl.disabled
        && mEnhance.sheet.passthrough.textContent.includes('active error') && errorText() == 'active error';
    mEnhance.open();
    socket = window.__enhanceCalls.at(-1);
    let cleared = !errorText();
    socket.dispatchEvent(new Event('close'));
    let closed = !mEnhance.run && mEnhance.sheet.progress.hidden && !mEnhance.pillEl.disabled
        && errorText().includes('closed before a result');
    showError('unrelated error');
    mEnhance.open();
    let preserved = errorText() == 'unrelated error';
    socket = window.__enhanceCalls.at(-1);
    socket.frame({ needs_input: 'more detail needed' });
    let needsInput = !mEnhance.run && mEnhance.sheet.progress.hidden && !mEnhance.applyEnabled
        && mEnhance.sheet.conflict.textContent.includes('more detail needed');
    return { mode, checks, reroll, dismissals, error, closed, needsInput, cleared, preserved };
});
check('Mode restarts and stale socket events cannot affect the new run', race.mode);
check('Profile, Strength, Writer and Reroll clear outgoing notices and ignore late frames', race.checks.every(Boolean), JSON.stringify(race.checks));
check('Reroll sends a nonzero seed', race.reroll);
check('backdrop and grip dismiss immediately and ignore late socket events', race.dismissals.every(Boolean), JSON.stringify(race.dismissals));
check('active error and unexpected close both clear the loader', race.error && race.closed, JSON.stringify(race));
check('retry clears only the previous Enhance error in the header', race.cleared && race.preserved);
check('needs input shows a conflict and clears the loader', race.needsInput);

const writerFailure = await page.evaluate(() => {
    mEnhance.open();
    let sheet = mEnhance.sheet;
    let socket = window.__enhanceCalls.at(-1);
    let original = mCreate.promptBox.value;
    socket.frame({ chunk: 'partial reply' });
    socket.frame({ passthrough: true, reason: 'Example Writer (HTTP 500): runner exited. Try Another Writer.' });
    let alert = sheet.passthrough;
    return !mEnhance.run && !mEnhance.applyEnabled && sheet.progress.hidden && !sheet.preview.value
        && mCreate.promptBox.value == original && alert.getAttribute('role') == 'alert'
        && alert.textContent.includes('Example Writer (HTTP 500): runner exited. Try Another Writer.')
        && alert.getBoundingClientRect().bottom < sheet.profileSelect.getBoundingClientRect().top;
});
check('a writer failure shows a named HTTP error above the controls and keeps the prompt', writerFailure);

const writerTimeout = await page.evaluate(() => {
    mEnhance.open();
    let sheet = mEnhance.sheet;
    let socket = window.__enhanceCalls.at(-1);
    let expire;
    let original = window.setTimeout;
    window.setTimeout = (callback, delay) => {
        if (delay == 35000) {
            expire = callback;
            return;
        }
        return original(callback, delay);
    };
    socket.frame({ status: 'running', writer_label: 'Example Writer' });
    socket.frame({ heartbeat: true });
    window.setTimeout = original;
    expire();
    socket.frame({ result: 'late reply' });
    return !mEnhance.run && sheet.progress.hidden && !sheet.preview.value
        && sheet.passthrough.textContent.includes('Example Writer: Writer not responding.');
});
check('lost heartbeats stop progress and show an error even without a close event', writerTimeout);

await page.setViewportSize({ width: 320, height: HEIGHT });
const toggle = await page.evaluate(async () => {
    mEnhance.sheet.close();
    mState.presets = ['fixtures/example-a', 'fixtures-A/plain'].map(title => ({ title, param_map: {} }));
    mCreate.renderPresets();
    let select = async title => {
        mCreate.presetSelect.value = title;
        mCreate.presetSelect.dispatchEvent(new Event('change'));
        await new Promise(requestAnimationFrame);
    };
    let read = () => {
        let { autoToggle } = mEnhance.sheet;
        return [autoToggle.textContent, autoToggle.getAttribute('aria-checked'), autoToggle.disabled];
    };
    mEnhance.open();
    await new Promise(requestAnimationFrame);
    let { content, writerSelect, autoToggle } = mEnhance.sheet;
    await Promise.all(content.parentElement.getAnimations().map(animation => animation.finished));
    let writer = writerSelect.getBoundingClientRect(), auto = autoToggle.getBoundingClientRect();
    let layout = writer.right < auto.left && writer.top == auto.top && Math.abs(writer.width - auto.width) < 1
        && writer.height == auto.height && auto.height >= 44 && autoToggle.getAttribute('role') == 'switch'
        && autoToggle.getAttribute('aria-label') == 'Auto' && auto.right <= innerWidth && auto.bottom <= innerHeight;
    let none = read();
    await select('fixtures/example-a');
    let suffix = read();
    autoToggle.click();
    await select('fixtures-A/plain');
    let plain = read();
    autoToggle.click();
    await select('fixtures/example-a');
    let savedOff = read();
    mEnhance.sheet.close();
    await select('fixtures-A/plain');
    mEnhance.open();
    let savedOn = read();
    return { layout, writer, auto, none, suffix, plain, savedOff, savedOn };
});
await page.setViewportSize({ width: WIDTH, height: HEIGHT });
check('Writer and Auto share a row with equal phone-size controls and an accessible switch', toggle.layout,
    toggle.layout ? '' : JSON.stringify([toggle.writer, toggle.auto]));
check('Auto defaults to On for a case-insensitive -A suffix and Off for other or no presets',
    JSON.stringify([toggle.suffix, toggle.plain, toggle.none]) == '[["On","true",false],["Off","false",false],["Off","false",true]]',
    JSON.stringify(toggle));
check('Auto retains each preset setting across switches and sheet reopen',
    JSON.stringify([toggle.savedOff, toggle.savedOn]) == '[["Off","false",false],["On","true",false]]', JSON.stringify(toggle));

const auto = await page.evaluate(() => {
    mEnhance.sheet.close();
    window.__enhanceCalls.length = 0;
    let batches = [], grids = [];
    mGen.generate = (input, done) => { batches.push(input); done(); };
    mGen.runGrid = (input, axes, options, done) => { grids.push(input); done(); };
    let tap = () => {
        for (let event of ['pointerdown', 'pointerup']) {
            mCreate.genButton.dispatchEvent(new PointerEvent(event, { button: 0, pointerId: 1 }));
        }
    };
    let type = text => {
        mCreate.promptBox.value = text;
        mCreate.promptBox.dispatchEvent(new Event('input'));
    };
    let reply = (text, original) => ({ result: JSON.stringify({ positive_prompt: text }), original });
    let title = 'fixtures/example-A';
    mState.presets.push({ title, param_map: { model: 'example.safetensors' } });
    mState.activePresets = [title];
    mState.params.images = '3';
    type('a blue kite');
    tap();
    tap();
    let socket = window.__enhanceCalls.at(-1);
    let busy = window.__enhanceCalls.length == 1 && !batches.length && !mEnhance.sheet
        && mCreate.genButton.disabled && mCreate.genButton.textContent == 'Enhancing...'
        && socket.payload.prompt == 'a blue kite' && socket.payload.model == 'example.safetensors';
    socket.frame({ status: 'running', writer_label: 'Example Writer' });
    socket.frame({ chunk: 'partial' });
    socket.frame(reply('A blue kite over dunes.\r\nLow sun.', 'a blue kite'));
    let batch = batches.length == 1 && batches[0].images == 3 && batches[0].prompt == 'A blue kite over dunes.\nLow sun.'
        && JSON.parse(batches[0].promptenhanceprovenance).original == 'a blue kite'
        && mCreate.promptBox.value == batches[0].prompt && mCreate.genButton.textContent == 'Generate';
    tap();
    type(' ');
    tap();
    mState.activePresets = ['fixtures/example-a'];
    type('plain idea');
    tap();
    let skips = window.__enhanceCalls.length == 1 && batches.length == 4 && batches.at(-1).prompt == 'plain idea';

    mState.activePresets = ['fixtures-A/plain'];
    mGrid.active = true;
    mGrid.selected = { steps: ['8', '16'] };
    mCreate.renderGenTarget();
    type('a paper boat');
    tap();
    socket = window.__enhanceCalls.at(-1);
    socket.frame(reply('A paper boat in a puddle.', 'a paper boat'));
    let grid = window.__enhanceCalls.length == 2 && grids.length == 1 && grids[0].prompt == 'A paper boat in a puddle.'
        && mCreate.genButton.textContent == 'Run Grid (2)';

    let failures = [];
    for (let [send, reason] of [
        [s => s.frame({ passthrough: true, reason: 'Example Writer: runner exited' }), 'Example Writer: runner exited'],
        [s => s.frame({ passthrough: true, reason: 'No writer profile for this model' }), 'No writer profile'],
        [s => s.frame({ result: ' ', writer_model: 'Example Writer' }), 'Example Writer returned an empty reply'],
        [s => s.error('Example Writer: offline', { error_id: 'prompt_enhance_unavailable' }), 'Example Writer: offline'],
        [s => s.error('Example Writer: cancelled', { error_id: 'prompt_enhance_cancelled', writer_model: 'fixture' }), 'Example Writer: cancelled'],
        [s => s.frame({ conflict: 'Prompt conflict.' }), 'Prompt conflict.'],
        [s => s.frame({ needs_input: 'Add a subject.' }), 'Add a subject.']
    ]) {
        type('raw idea');
        tap();
        socket = window.__enhanceCalls.at(-1);
        send(socket);
        socket.frame(reply('Late reply.', 'raw idea'));
        let error = mUI.errorBar();
        failures.push(!mCreate.genButton.disabled && grids.length == 1 && batches.length == 4
            && mCreate.promptBox.value == 'raw idea' && error.bar.style.display != 'none' && error.line.textContent.includes(reason));
    }
    let failedCleanly = reason => {
        let error = mUI.errorBar();
        return !mEnhance.run && !mCreate.genButton.disabled && mCreate.genButton.textContent == 'Run Grid (2)'
            && grids.length == 1 && batches.length == 4 && mCreate.promptBox.value == 'raw idea'
            && error.bar.style.display != 'none' && error.line.textContent.includes(reason);
    };
    let effectiveModel = mEnhance.effectiveModel;
    mEnhance.effectiveModel = () => { throw new Error('Setup failed'); };
    try {
        tap();
    }
    finally {
        mEnhance.effectiveModel = effectiveModel;
    }
    let setupFailed = failedCleanly('Could not start Prompt Enhance.');
    let expire;
    let setTimer = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
        if (delay == 150000) {
            expire = callback;
            return;
        }
        return setTimer(callback, delay, ...args);
    };
    try {
        tap();
    }
    finally {
        window.setTimeout = setTimer;
    }
    expire?.();
    window.__enhanceCalls.at(-1).frame(reply('Late reply.', 'raw idea'));
    return { busy, batch, skips, grid, failures, setupFailed, timedOut: failedCleanly('Writer not responding.') };
});
check('a -A Generate tap locks the button and sends one writer request for the preset model', auto.busy);
check('success applies the prompt and provenance before sending the full batch', auto.batch);
check('already-applied prompts, empty prompts, and presets with Auto Off generate directly', auto.skips);
check('Auto On enhances a preset without the suffix once for the entire grid', auto.grid);
check('writer failures and requests for input show the header error and block generation', auto.failures.every(Boolean), JSON.stringify(auto.failures));
check('a synchronous setup failure releases Generate and blocks generation', auto.setupFailed);
check('a silent writer times out, releases Generate and ignores late results', auto.timedOut);

await browser.close();

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
