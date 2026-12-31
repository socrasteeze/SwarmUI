/**
 * /simple grid builder harness (fork). Covers m_grid.js, the built axis surface that replaced the generic
 * "pick a parameter id, type its values" form behind the Generate long-press. The checks are aimed at the
 * ways a grid can run successfully and measure the wrong thing:
 *
 * 1. The LoRA axis is joined with '||', every other axis with ','. GridGenCore splits an axis on '||' when
 *    the string contains one and on ',' otherwise, and a LoRA axis VALUE can itself be a comma-joined stack
 *    - so joining LoRAs with ',' silently turns one three-LoRA stack into three single-LoRA cells.
 * 2. A LoRA axis STACKS onto session/preset LoRAs (CommaStackable append). Same LoRA id in both -> base entry
 *    is dropped so the grid axis wins. Non-overlapping base LoRAs remain in the base params.
 * 3. The batch count never survives into the base, or every cell is multiplied by it.
 * 7. There is no Rows chooser. A leftover m_client_grid_rows value is ignored: the run does not pass a
 *    positive opts.rows and does not send gridRows. Rows are always Auto.
 * 8. Picking from the LoRA or Preset list keeps the search focused, so the on-screen keyboard stays up and
 *    the sheet does not move. Scrolling the list dismisses it.
 * 9. Reset Params clears every Simple grid setting (axes, Grid mode, the old rows key, remembered open
 *    sections, and random seed) and repaints the sheet and Generate button. It does not bring back a
 *    Rows chooser or a Grid Image control. Other client prefs and the filename prefix stay.
 * 10. Axis sections start collapsed. The header toggles one section, and that choice is restored next open.
 * 11. Enter in an axis value field adds like the Add button. Empty Enter and IME Enter do not. Search fields
 *     are not value fields.
 * 12. There is no Grid Image control. The sheet path always sends Just Images, including when a leftover
 *     m_client_grid_composite value says on, and when more than three axes vary. mGen.runGrid still
 *     defaults an omitted outputType to Grid Image.
 * 14. Random Seed is one toggle chip, default off. On persists. Off clears the key. runGrid sends
 *     randomSeedPerGen true only when it is on. Off and omitted stay false.
 * 16. The Grid Generate sheet opens taller than the 75dvh cap used by other sheets. Dragging the grip
 *     up reaches a full-screen detent. Other sheets keep that cap.
 * 15. The Preset axis lists every generation preset under its folder. It does not stop at the parameter
 *     picker's 100-row cap. Search still filters, and a starred preset still leads inside its folder.
 * 13. The Create live preview picks columns from the box width and the cell aspect. A wide portrait preview
 *     uses at least three columns. A narrow box uses fewer. One image stays one column. Resizing updates it.
 * 4. LoRA axis values are extension-stripped, matching how a LoRA is named everywhere else in the client.
 * 5. The image count is the product of the live axes, and Run is unavailable below two images - a "grid" of
 *    one is a generation.
 * 6. Sampler and Scheduler are both offered, from the server's own value lists. ER-SDE and the DPM family
 *    are SAMPLERS, so a builder that offered only Scheduler would answer a different question than asked.
 *
 * Runs the REAL shipped source: index.html with its server tokens substituted, the real m.css, and the real
 * m_*.js modules, with the Create panel built directly instead of booting (m_app.js is stubbed out, since
 * there is no server here). GridGenRun is intercepted at mGen.runGrid, so the payload is asserted rather
 * than sent.
 *
 * Requires playwright + a chromium build; neither is a repo dependency, so this is opt-in tooling rather than
 * part of the CI gate. Run from the repo root:
 *     node src/BuiltinExtensions/MobileEnhancements/verify/verify-simple-grid.mjs
 * Set SWARM_CHROMIUM to override the browser path. Exits non-zero if any check fails.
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

const CLIENT = ['m.css', 'm_state.js', 'm_gen.js', 'm_ui.js', 'm_autocomplete.js', 'm_coach.js', 'm_enhance.js', 'm_create.js', 'm_grid.js',
    'm_presets.js', 'm_images.js', 'm_models.js'];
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
    window.__sheet = () => [...document.querySelectorAll('.m-sheet')].pop();
    window.__gridCard = name => [...__sheet().querySelectorAll('.m-grid-card')]
        .find(card => card.querySelector('.m-grid-card-name').textContent == name);
    window.genericRequest = (route, args, callback) => {
        if (route == 'ListModels') {
            callback({ files: [
                { name: 'ill/style_a.safetensors', title: 'Style A', architecture: 'anima-2.9b/lora', compat_class: 'anima-2.9b',
                    preview_image: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' },
                { name: 'ill/style_b.safetensors', title: 'Style B', architecture: 'anima/lora', compat_class: 'anima' },
                { name: 'flux/detail.safetensors', title: 'Detail', architecture: 'anima-3.8b/lora', compat_class: 'anima-3.8b' }
            ], folders: [] });
        }
        else if (route == 'GetMyUserData') {
            callback({ presets: window.__gridPresets || [], starred_models: {} });
        }
        else {
            callback({});
        }
    };
});
page.on('pageerror', e => check(`no page errors (${e.message})`, false));

await page.goto('http://localhost/simple');
await page.waitForFunction(() => typeof mCreate != 'undefined' && typeof mGrid != 'undefined');
await page.evaluate(() => {
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    panel.classList.add('m-tab-active');
    mCreate.build(panel);
    // Stands in for ListT2IParams. The sampler list carries the two the request named by hand.
    mState.paramMeta = {
        steps: { name: 'Steps' }, cfgscale: { name: 'CFG Scale' },
        sampler: { name: 'Sampler', values: ['euler', 'dpmpp_2m', 'er_sde'],
            value_names: ['Euler', 'DPM++ 2M', 'ER-SDE'] },
        scheduler: { name: 'Scheduler', values: ['normal', 'karras', 'beta'] },
        aspectratio: { name: 'Aspect Ratio', values: ['1:1', '16:9', 'Custom'],
            value_names: ['1:1 (Square)', '16:9 (Standard Widescreen)', 'Custom'] }
    };
    // The LoRA axis is built when the sheet opens, so the checkpoint has to be in place first.
    mState.models = { 'Stable-Diffusion': [['anima/checkpoint.safetensors', 'anima-29']] };
    mState.modelClasses = { 'anima-29': { compat_class: 'anima-2.9b' } };
    mState.compatCache = {};
    mState.archIdCache = {};
    mState.params['model'] = 'anima/checkpoint.safetensors';
    // Intercepted rather than sent: this is the payload every check below reads.
    window.__grid = null;
    window.__realRunGrid = mGen.runGrid.bind(mGen);
    mGen.runGrid = (base, axes, opts, onSettled) => {
        window.__grid = { base, axes, opts: opts || null };
        onSettled();
    };
});

// ---- Registration and shape ----
const registered = await page.evaluate(() => mUI.moreItems.map(item => item.label));
check('Grid Generate is registered as a More-tab row', registered.includes('Grid Generate'), registered.join(','));

await page.evaluate(() => mGrid.open());
await page.waitForFunction(() => document.querySelectorAll('.m-grid-card').length > 0);
const axisNames = await page.evaluate(() =>
    [...__sheet().querySelectorAll('.m-grid-card-name')].map(e => e.textContent));
check('the requested axes are offered, and only those',
    axisNames.join(',') == 'Preset,LoRAs,LoRA Strength,LoRA Section,LoRAs 2,LoRA 2 Strength,LoRA 2 Section,Prompt Replace,Aspect Ratio,Steps,CFG Scale,Sampler,Scheduler', axisNames.join(','));
const startState = await page.evaluate(() => ({
    count: __sheet().querySelector('.m-grid-count').textContent,
    disabled: __sheet().querySelector('.m-grid-run').disabled,
    hints: __sheet().querySelectorAll('.m-grid-intro, .m-grid-hint').length,
    emptyStrips: [...__sheet().querySelectorAll('.m-grid-chosen')].every(e => getComputedStyle(e).display == 'none'),
    summaries: [...__sheet().querySelectorAll('.m-grid-card-summary')].map(e => e.textContent)
}));
check('it opens with nothing set and Run unavailable',
    startState.disabled && startState.count == 'No axes selected.'
    && startState.summaries.every(s => s == 'off'), JSON.stringify(startState));

check('the grid omits axis instructions and collapses empty selection strips', startState.hints == 0 && startState.emptyStrips, JSON.stringify(startState));

// ---- Sampler and Scheduler read the server's own value lists ----
const samplerOptions = await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Sampler');
    card.open = true;
    return [...card.querySelectorAll('.m-grid-option')].map(e => e.textContent);
});
check('the Sampler axis lists the server values by display name, ER-SDE and DPM++ among them',
    samplerOptions.join(',') == 'Euler,DPM++ 2M,ER-SDE', samplerOptions.join(','));
const schedulerOptions = await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Scheduler');
    card.open = true;
    return [...card.querySelectorAll('.m-grid-option')].map(e => e.textContent);
});
check('the Scheduler axis is offered separately, from its own value list',
    schedulerOptions.join(',') == 'normal,karras,beta', schedulerOptions.join(','));

// ---- Picking values ----
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Sampler');
    let buttons = [...card.querySelectorAll('.m-grid-option')];
    buttons.find(b => b.textContent == 'Euler').click();
    buttons.find(b => b.textContent == 'ER-SDE').click();
});
const samplerPicked = await page.evaluate(() => ({
    selected: mGrid.valuesFor('sampler'),
    summary: [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Sampler')
        .querySelector('.m-grid-card-summary').textContent,
    count: __sheet().querySelector('.m-grid-count').textContent,
    disabled: __sheet().querySelector('.m-grid-run').disabled
}));
check('picking two samplers stores the raw ids, not the display names',
    samplerPicked.selected.join(',') == 'euler,er_sde', samplerPicked.selected.join(','));
check('the collapsed card summary names what is picked', samplerPicked.summary == '2: euler, er_sde', samplerPicked.summary);
check('two values on one axis is a runnable grid',
    samplerPicked.count == '2 images, no combined grid image' && !samplerPicked.disabled, JSON.stringify(samplerPicked));

// A single value on a second axis pins it without making a grid of one.
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Steps');
    card.open = true;
    [...card.querySelectorAll('.m-grid-quick-button')].find(b => b.textContent == '20').click();
    [...card.querySelectorAll('.m-grid-quick-button')].find(b => b.textContent == '30').click();
});
const stepsPicked = await page.evaluate(() => ({
    selected: mGrid.valuesFor('steps'),
    count: __sheet().querySelector('.m-grid-count').textContent
}));
check('the Steps quick row toggles values on', stepsPicked.selected.join(',') == '20,30', stepsPicked.selected.join(','));
check('the count is the product of the live axes', stepsPicked.count == '4 images, no combined grid image', stepsPicked.count);

// Custom values, including a pasted comma list.
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'CFG Scale');
    card.open = true;
    card.querySelector('.m-grid-custom-input').value = '2.5, 4.5 , 2.5';
    card.querySelector('.m-grid-add-button').click();
});
const cfgAdded = await page.evaluate(() => ({
    selected: mGrid.valuesFor('cfgscale'),
    input: [...__sheet().querySelectorAll('.m-grid-custom-input')].map(e => e.value)
}));
check('a pasted comma list adds every value, trimmed and de-duplicated',
    cfgAdded.selected.join('|') == '2.5|4.5', cfgAdded.selected.join('|'));
check('the custom field clears after adding', cfgAdded.input.every(v => v == ''), JSON.stringify(cfgAdded.input));

// Removing via the chip.
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'CFG Scale');
    card.querySelector('.m-grid-chip .m-grid-chip-x').click();
});
check('a chip removes just its own value', await page.evaluate(() => mGrid.valuesFor('cfgscale').join(',') == '4.5'),
    await page.evaluate(() => mGrid.valuesFor('cfgscale').join(',')));

// ---- LoRA axis ----
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'LoRAs');
    card.open = true;
});
await page.waitForFunction(() => __gridCard('LoRAs').querySelector('.m-grid-option'));
const loraNames = await page.evaluate(() =>
    [...__gridCard('LoRAs').querySelectorAll('.m-grid-option')].map(e => e.textContent));
check('the LoRA axis loads the library even though the Create LoRA sheet was never opened',
    loraNames.length == 3, loraNames.join(','));
const loraDim = await page.evaluate(() => [...__gridCard('LoRAs').querySelectorAll('.m-grid-option')].map(e => ({
    name: e.textContent, dim: e.classList.contains('m-model-unavailable')
})));
check('the LoRA axis keeps every Anima-family LoRA and dims none of them',
    loraDim.map(row => row.name).join(',') == 'detail,style_a,style_b'
    && loraDim.map(row => row.dim).join(',') == 'false,false,false',
    JSON.stringify(loraDim));
await page.evaluate(() => {
    // Picked by name, not by index: indexLoras sorts its corpus, so the fixture's declaration order is not
    // the order the options render in.
    let options = [...__gridCard('LoRAs').querySelectorAll('.m-grid-option')];
    for (let want of ['style_a', 'style_b']) {
        options.find(option => option.textContent.includes(want)).click();
    }
});
const lorasPicked = await page.evaluate(() => mGrid.valuesFor('loras'));
check('LoRA values are extension-stripped, as they are named everywhere else',
    lorasPicked.join(',') == 'ill/style_a,ill/style_b', lorasPicked.join(','));

// ---- The payload ----
await page.evaluate(() => {
    // Base state the grid must partly override: a batch count, and LoRAs already active on the Create tab.
    mState.params['prompt'] = 'a cat';
    mState.params['images'] = '4';
    mState.setLoras([{ name: 'ill/preexisting', weight: 0.8 }]);
    __sheet().querySelector('.m-grid-run').click();
});
const payload = await page.evaluate(() => window.__grid);
const byMode = Object.fromEntries(payload.axes.map(a => [a.mode, a.vals]));
check('multi-value axes are sent, and a one-value axis is a fixed param',
    payload.axes.map(a => a.mode).sort().join(',') == 'loras,sampler,steps'
    && !('cfgscale' in byMode) && `${payload.base.cfgscale}` == '4.5',
    JSON.stringify({ axes: payload.axes.map(a => a.mode), cfg: payload.base.cfgscale }));
check('the LoRA axis is joined with || so a stacked value stays one cell',
    byMode.loras == 'ill/style_a||ill/style_b' && payload.axes.every(axis => !('loraGroup' in axis)), byMode.loras);
check('every other axis is joined with a comma',
    byMode.steps == '20,30' && byMode.sampler == 'euler,er_sde',
    JSON.stringify(byMode));
check('the batch count never reaches the base params', !('images' in payload.base), JSON.stringify(Object.keys(payload.base)));
check('a LoRA axis keeps non-overlapping base LoRAs so cells stack session + axis',
    `${payload.base.loras}` == 'ill/preexisting' && `${payload.base.loraweights}` == '0.8',
    JSON.stringify({ loras: payload.base.loras, weights: payload.base.loraweights }));
check('the rest of the Create state still rides along', payload.base.prompt == 'a cat', `${payload.base.prompt}`);

// Same LoRA id on the Create tab and the axis: base entry is dropped, grid wins.
const overlap = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mState.setLoras([
        { name: 'ill/preexisting', weight: 0.8 },
        { name: 'ill/style_a', weight: 0.5 }
    ]);
    mGrid.selected = { loras: ['ill/style_a', 'ill/style_b'] };
    let base = mGrid.buildBase();
    return { loras: base.loras, weights: base.loraweights };
});
check('same LoRA id in session and axis drops the session entry (grid wins)',
    `${overlap.loras}` == 'ill/preexisting' && `${overlap.weights}` == '0.8', JSON.stringify(overlap));

const pinnedWithoutWeights = await page.evaluate(() => {
    let grid = new MGrid();
    grid.selected = { loras: ['ill/style_a'], loraweights: ['0.5'], steps: ['20', '30'] };
    let base = { loras: ['ill/preexisting', 'ill/style_b'] };
    grid.applyFixed(base);
    return base;
});
check('pinning one LoRA pads missing base weights before its fixed Strength',
    pinnedWithoutWeights.loras.join() == 'ill/preexisting,ill/style_b,ill/style_a'
    && pinnedWithoutWeights.loraweights.join() == '1,1,0.5', JSON.stringify(pinnedWithoutWeights));

// ---- Without a LoRA axis the base LoRAs must survive ----
const keptLoras = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mState.setLoras([{ name: 'ill/preexisting', weight: 0.8 }]);
    mGrid.selected = { steps: ['20', '30'] };
    let base = mGrid.buildBase();
    return { loras: base.loras, weights: base.loraweights, images: base.images };
});
check('with no LoRA axis, the Create tab\'s LoRAs are left alone',
    `${keptLoras.loras}` == 'ill/preexisting' && `${keptLoras.weights}` == '0.8', JSON.stringify(keptLoras));
check('the batch count is dropped either way', keptLoras.images == undefined, `${keptLoras.images}`);

// ---- No Rows chooser. A leftover row count and a leftover merged-image flag are ignored. ----
const noRows = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    localStorage.setItem('m_client_grid_rows', '2');
    localStorage.setItem('m_client_grid_composite', '1');
    mState.params.prompt = 'a cat';
    mGrid.selected = { steps: ['20', '30'] };
    mGrid.saveSelected();
    window.__grid = null;
    mGrid.open();
    let sheet = __sheet();
    let labels = [...sheet.querySelectorAll('.m-grid-layout-label, .m-grid-layout-button, .m-grid-composite-button')]
        .map(el => el.textContent);
    sheet.querySelector('.m-grid-run').click();
    let opts = window.__grid && window.__grid.opts;
    let sent = null;
    let previous = mGen.openGenerationSocket;
    mGen.openGenerationSocket = (route, data) => {
        sent = {
            route,
            outputType: data.outputType,
            hasRows: Object.prototype.hasOwnProperty.call(data, 'gridRows'),
            gridRows: data.gridRows
        };
    };
    window.__realRunGrid(window.__grid.base, window.__grid.axes, opts || {});
    mGen.openGenerationSocket = previous;
    return { labels, text: sheet.textContent, opts, sent };
});
check('the sheet has no Rows chooser and no Grid Image control',
    noRows.labels.length == 0
    && !noRows.text.includes('Rows') && !noRows.text.includes('Grid Image')
    && !noRows.text.includes('Random seed per gen'),
    JSON.stringify(noRows.labels));
check('a leftover rows=2 and composite-on value still sends Just Images and no gridRows',
    noRows.opts && noRows.opts.outputType == 'Just Images' && !(noRows.opts.rows > 0)
    && noRows.sent && noRows.sent.outputType == 'Just Images' && noRows.sent.hasRows == false
    && noRows.sent.route == 'GridGenRun',
    JSON.stringify({ opts: noRows.opts, sent: noRows.sent }));

const cellCounts = await page.evaluate(() => ({
    presets: MGenSocket.cellCount('a||b||c||d'),
    loras: MGenSocket.cellCount('ill/style_a||ill/style_b'),
    steps: MGenSocket.cellCount('20,30'),
    one: MGenSocket.cellCount('4.5')
}));
check('an axis joined with || counts one cell per value, and a comma axis still splits on commas',
    cellCounts.presets == 4 && cellCounts.loras == 2 && cellCounts.steps == 2 && cellCounts.one == 1,
    JSON.stringify(cellCounts));

// ---- Preset axis ----
const presetTitles = [
    'anima/TrattoNero-niTratto_steeze',
    'anima/TrattoNero-orenz_steeze',
    'anima/TrattoNero-niTratto_steeze_cfg35',
    'anima/TrattoNero-orenz_steeze_cfg35'
];
const presetOpen = await page.evaluate(titles => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    window.__gridPresets = titles.map(title => ({ title, description: '', param_map: {}, is_starred: false }))
        .concat([{ title: 'other/noise', description: '', param_map: {}, is_starred: false }]);
    mState.presets = window.__gridPresets;
    mState.params['prompt'] = 'a cat';
    mState.params['cfgscale'] = '7';
    mGrid.selected = {};
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Preset');
    card.open = true;
    return [...card.querySelectorAll('.m-grid-option')].map(e => e.dataset.preset);
}, presetTitles);
check('the Preset axis lists saved preset titles, including the four TrattoNero presets',
    presetTitles.every(title => presetOpen.includes(title)) && presetOpen.includes('other/noise'),
    presetOpen.join(','));

const presetSearch = await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Preset');
    card.querySelector('.m-grid-search').value = 'orenz';
    card.querySelector('.m-grid-search').dispatchEvent(new Event('input'));
    let shown = [...card.querySelectorAll('.m-grid-option')].map(e => e.dataset.preset);
    card.querySelector('.m-grid-search').value = '';
    card.querySelector('.m-grid-search').dispatchEvent(new Event('input'));
    return shown;
});
check('preset search matches the title, so orenz shows the two orenz presets',
    presetSearch.join(',') == 'anima/TrattoNero-orenz_steeze,anima/TrattoNero-orenz_steeze_cfg35',
    presetSearch.join(','));

const presetPicked = await page.evaluate(titles => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Preset');
    for (let title of titles) {
        [...card.querySelectorAll('.m-grid-option')].find(b => b.dataset.preset == title).click();
    }
    return {
        selected: mGrid.valuesFor('preset'),
        chips: [...card.querySelectorAll('.m-grid-chip')].map(e => e.childNodes[0].textContent.trim()),
        count: __sheet().querySelector('.m-grid-count').textContent,
        disabled: __sheet().querySelector('.m-grid-run').disabled
    };
}, presetTitles);
check('the four TrattoNero presets can be multi-selected by their full titles',
    presetPicked.selected.join('|') == presetTitles.join('|'), presetPicked.selected.join('|'));
check('preset chips keep the folder, so the same name from two folders stays distinct',
    presetPicked.chips.join('|') == presetTitles.join('|'),
    presetPicked.chips.join('|'));
check('four presets is a runnable grid of four images',
    presetPicked.count == '4 images, no combined grid image' && !presetPicked.disabled, JSON.stringify(presetPicked));

const presetPayload = await page.evaluate(() => {
    window.__grid = null;
    __sheet().querySelector('.m-grid-run').click();
    return window.__grid;
});
check('the Preset axis is sent as gridgenpresets joined with ||, and is not baked into the base',
    presetPayload.axes.length == 1
    && presetPayload.axes[0].mode == 'gridgenpresets'
    && presetPayload.axes[0].vals == presetTitles.join('||')
    && presetPayload.base.prompt == 'a cat'
    && presetPayload.base.cfgscale == '7'
    && !('gridgenpresets' in presetPayload.base),
    JSON.stringify(presetPayload));

const presetEmpty = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.selected = { steps: ['20', '30'] };
    mGrid.open();
    __sheet().querySelector('.m-grid-run').click();
    return window.__grid.axes.map(a => a.mode);
});
check('an empty Preset axis is left out of the run',
    presetEmpty.join(',') == 'steps', presetEmpty.join(','));

const presetFolders = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    window.__gridPresets = [
        { title: 'krea/Realism', description: '', param_map: {}, is_starred: false },
        { title: 'krea-lf/Realism', description: 'krea look', param_map: {}, is_starred: false },
        { title: 'qwen2/Realism', description: '', param_map: {}, is_starred: false },
        { title: 'krea/Starred Look', description: '', param_map: {}, is_starred: true },
        { title: 'Plain Root', description: '', param_map: {}, is_starred: false },
        { title: 'krea/sub/Realism', description: '', param_map: {}, is_starred: false }
    ];
    mState.presets = window.__gridPresets;
    mGrid.selected = {};
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Preset');
    card.open = true;
    let read = () => ({
        headers: [...card.querySelectorAll('.m-grid-folder')].map(e => e.textContent),
        buttons: [...card.querySelectorAll('.m-grid-option')].map(e => ({
            preset: e.dataset.preset,
            label: e.textContent
        }))
    });
    let listed = read();
    let search = card.querySelector('.m-grid-search');
    search.value = 'krea-lf';
    search.dispatchEvent(new Event('input'));
    let lf = read();
    search.value = 'krea';
    search.dispatchEvent(new Event('input'));
    let krea = read();
    search.value = '';
    search.dispatchEvent(new Event('input'));
    [...card.querySelectorAll('.m-grid-option')].find(b => b.dataset.preset == 'krea/Realism').click();
    [...card.querySelectorAll('.m-grid-option')].find(b => b.dataset.preset == 'krea-lf/Realism').click();
    let samplerFolders = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Sampler')
        .querySelectorAll('.m-grid-folder').length;
    let steps = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Steps');
    steps.open = true;
    return {
        listed,
        lf,
        krea,
        summary: card.querySelector('.m-grid-card-summary').textContent,
        chips: [...card.querySelectorAll('.m-grid-chip')].map(e => e.childNodes[0].textContent.trim()),
        samplerFolders,
        stepLabels: [...steps.querySelectorAll('.m-grid-quick-button')].map(e => e.textContent)
    };
});
let presetLabel = Object.fromEntries(presetFolders.listed.buttons.map(b => [b.preset, b.label]));
let kreaOrder = presetFolders.listed.buttons
    .filter(b => b.preset.startsWith('krea/')).map(b => b.preset);
check('preset buttons sit under folder headers, and a root preset is under Other',
    presetFolders.listed.headers.join(',') == 'krea,krea-lf,qwen2,Other'
    && presetLabel['krea/Realism'] == 'Realism'
    && presetLabel['krea-lf/Realism'] == 'Realism'
    && presetLabel['qwen2/Realism'] == 'Realism'
    && presetLabel['krea/sub/Realism'] == 'sub/Realism'
    && presetLabel['Plain Root'] == 'Plain Root',
    JSON.stringify(presetFolders.listed));
check('a starred preset still leads its folder and still wears a star',
    kreaOrder[0] == 'krea/Starred Look' && presetLabel['krea/Starred Look'] == '\u2605 Starred Look',
    JSON.stringify(kreaOrder));
check('preset search matches a folder name, and krea-lf does not also open every krea preset',
    presetFolders.lf.headers.join(',') == 'krea-lf'
    && presetFolders.lf.buttons.map(b => b.preset).join(',') == 'krea-lf/Realism'
    && presetFolders.krea.headers.join(',') == 'krea,krea-lf'
    && presetFolders.krea.buttons.every(b => b.preset.startsWith('krea')),
    JSON.stringify({ lf: presetFolders.lf, krea: presetFolders.krea.headers }));
check('preset chips and the axis summary show the folder, and other axes stay ungrouped',
    presetFolders.chips.join('|') == 'krea/Realism|krea-lf/Realism'
    && presetFolders.summary == '2: krea/Realism, krea-lf/Realism'
    && presetFolders.samplerFolders == 0
    && presetFolders.stepLabels.join(',') == '4,8,16,20,30,40',
    JSON.stringify({ chips: presetFolders.chips, summary: presetFolders.summary, steps: presetFolders.stepLabels }));

const presetUncapped = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    let previous = window.__gridPresets;
    let presets = [];
    for (let i = 0; i < 80; i++) {
        presets.push({
            title: `krea/Look ${String(i).padStart(2, '0')}`,
            description: '',
            param_map: {},
            is_starred: i == 12
        });
    }
    for (let i = 0; i < 25; i++) {
        presets.push({
            title: `krea-lf/Look ${String(i).padStart(2, '0')}`,
            description: '',
            param_map: {},
            is_starred: false
        });
    }
    for (let i = 0; i < 10; i++) {
        presets.push({
            title: `qwen2/Look ${String(i).padStart(2, '0')}`,
            description: '',
            param_map: {},
            is_starred: false
        });
    }
    presets.push({ title: 'Plain Root', description: '', param_map: {}, is_starred: false });
    presets.push({ title: 'Other Root', description: '', param_map: {}, is_starred: true });
    window.__gridPresets = presets;
    mState.presets = presets;
    mGrid.selected = {};
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Preset');
    card.open = true;
    let readGroups = () => {
        let groups = [];
        let current = null;
        for (let child of card.querySelector('.m-grid-preset-options').children) {
            if (child.classList.contains('m-grid-folder')) {
                current = { label: child.textContent, presets: [] };
                groups.push(current);
            }
            else if (child.classList.contains('m-grid-option') && current) {
                current.presets.push(child.dataset.preset);
            }
        }
        return groups;
    };
    let listed = readGroups();
    let footer = [...card.querySelectorAll('.m-list-count')].map(e => e.textContent);
    let search = card.querySelector('.m-grid-search');
    search.value = 'krea';
    search.dispatchEvent(new Event('input'));
    let krea = {
        headers: [...card.querySelectorAll('.m-grid-folder')].map(e => e.textContent),
        count: card.querySelectorAll('.m-grid-option').length,
        footer: [...card.querySelectorAll('.m-list-count')].map(e => e.textContent)
    };
    search.value = 'krea-lf';
    search.dispatchEvent(new Event('input'));
    let lf = {
        headers: [...card.querySelectorAll('.m-grid-folder')].map(e => e.textContent),
        presets: [...card.querySelectorAll('.m-grid-option')].map(e => e.dataset.preset),
        footer: [...card.querySelectorAll('.m-list-count')].map(e => e.textContent)
    };
    window.__gridPresets = previous;
    mState.presets = previous || [];
    return {
        total: presets.length,
        listed,
        footer,
        limit: typeof MPresets != 'undefined' ? MPresets.PickerLimit : null,
        krea,
        lf
    };
});
const uncappedTitles = presetUncapped.listed.flatMap(group => group.presets);
const uncappedByFolder = Object.fromEntries(presetUncapped.listed.map(group => [group.label, group.presets]));
const kreaFolder = uncappedByFolder['krea'] || [];
check('the preset axis lists every preset under its folder, with no 100-row cap footer',
    presetUncapped.total > 100
    && presetUncapped.limit == 100
    && uncappedTitles.length == presetUncapped.total
    && new Set(uncappedTitles).size == presetUncapped.total
    && presetUncapped.listed.map(group => group.label).join(',') == 'krea,krea-lf,qwen2,Other'
    && kreaFolder.length == 80
    && (uncappedByFolder['krea-lf'] || []).length == 25
    && (uncappedByFolder['qwen2'] || []).length == 10
    && (uncappedByFolder['Other'] || []).join(',') == 'Other Root,Plain Root'
    && kreaFolder.every(title => title.startsWith('krea/'))
    && (uncappedByFolder['krea-lf'] || []).every(title => title.startsWith('krea-lf/'))
    && presetUncapped.footer.length == 0,
    JSON.stringify({
        total: presetUncapped.total,
        shown: uncappedTitles.length,
        headers: presetUncapped.listed.map(group => group.label),
        footer: presetUncapped.footer,
        limit: presetUncapped.limit
    }));
check('a starred preset still leads its folder when the list is longer than 100',
    kreaFolder[0] == 'krea/Look 12' && kreaFolder[1] == 'krea/Look 00',
    kreaFolder.slice(0, 3).join(','));
check('preset search still narrows a long list, and krea-lf does not open every krea preset',
    presetUncapped.krea.headers.join(',') == 'krea,krea-lf'
    && presetUncapped.krea.count == 105
    && presetUncapped.krea.footer.length == 0
    && presetUncapped.lf.headers.join(',') == 'krea-lf'
    && presetUncapped.lf.presets.length == 25
    && presetUncapped.lf.presets.every(title => title.startsWith('krea-lf/'))
    && presetUncapped.lf.footer.length == 0,
    JSON.stringify({ krea: presetUncapped.krea, lf: presetUncapped.lf.headers }));

const gridLoraSearch = await page.evaluate(async () => {
    let calls = 0;
    let orig = MCreate.filterModels;
    MCreate.filterModels = (list, term) => {
        calls++;
        return orig(list, term);
    };
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mState.params['model'] = 'anima/checkpoint.safetensors';
    mGrid.selected = {};
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(entry => entry.querySelector('.m-grid-card-name').textContent == 'LoRAs');
    card.open = true;
    let baseline = calls;
    let search = card.querySelector('.m-grid-search');
    for (let value of ['s', 'st', 'sty']) {
        search.value = value;
        search.dispatchEvent(new Event('input'));
    }
    let during = calls;
    await new Promise(resolve => setTimeout(resolve, MCreate.SearchDebounceMs + 80));
    let after = calls;
    let shown = [...card.querySelectorAll('.m-grid-option')].map(elem => elem.textContent);
    let expected = mState.compatFirst(mState.starredFirst(orig(mCreate.loraList, 'sty'), 'LoRA'), 'LoRA')
        .map(model => mUI.modelName(MState.stripModelExt(model.name)));
    search.value = '';
    search.dispatchEvent(new Event('input'));
    let cleared = calls;
    MCreate.filterModels = orig;
    return { baseline, during, after, cleared, shown, expected };
});
// The debounced local render is one filter pass. searchLoraMetadata then re-renders when ListModels
// returns, which this harness answers immediately, so the settled count is two.
check('grid LoRA search debounce renders once for a fast-typed word',
    gridLoraSearch.during == gridLoraSearch.baseline && gridLoraSearch.after == gridLoraSearch.baseline + 2,
    JSON.stringify({ baseline: gridLoraSearch.baseline, during: gridLoraSearch.during, after: gridLoraSearch.after }));
check('debounced grid LoRA search matches the undebounced filter',
    gridLoraSearch.shown.join(',') == gridLoraSearch.expected.join(','),
    `${gridLoraSearch.shown.join(',')} vs ${gridLoraSearch.expected.join(',')}`);
check('clearing the grid LoRA search renders immediately',
    gridLoraSearch.cleared == gridLoraSearch.after + 1, `${gridLoraSearch.cleared} vs ${gridLoraSearch.after}`);

// ---- Permission ----
const denied = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    permissions.hasPermission = () => false;
    mUI.toastBox = null;
    for (let toast of document.querySelectorAll('.m-toast')) {
        toast.remove();
    }
    mGrid.open();
    permissions.hasPermission = () => true;
    return {
        opened: !!document.querySelector('.m-grid-card'),
        toast: document.querySelector('.m-toast') ? document.querySelector('.m-toast').textContent : ''
    };
});
check('no grid permission means no sheet and a reason',
    !denied.opened && denied.toast == 'You do not have grid generation permission.', JSON.stringify(denied));

// ---- Fields are 16px, or iOS zooms the page on focus ----
const fontSizes = await page.evaluate(() => {
    mGrid.open();
    for (let card of __sheet().querySelectorAll('.m-grid-card')) {
        card.open = true;
    }
    return [...__sheet().querySelectorAll('.m-grid-custom-input, .m-grid-search')]
        .map(e => getComputedStyle(e).fontSize);
});
check('every grid input is at least 16px', fontSizes.length > 0 && fontSizes.every(size => parseFloat(size) >= 16), fontSizes.join(','));

// ---- LoRA Strength, LoRA Section, Aspect Ratio, Prompt Replace ----
/** Reopens the sheet with this selection and reports what its Run button would do. */
const gridState = selected => page.evaluate(selected => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.selected = selected;
    window.__grid = null;
    mGrid.open();
    let run = __sheet().querySelector('.m-grid-run');
    return { disabled: run.disabled, count: __sheet().querySelector('.m-grid-count').textContent };
}, selected);
/** Clicks Run and returns the sent axes as mode -> vals. */
const gridSent = async () => {
    await page.evaluate(() => __sheet().querySelector('.m-grid-run').click());
    await page.waitForFunction(() => window.__grid);
    return page.evaluate(() => Object.fromEntries(window.__grid.axes.map(a => [a.mode, a.vals])));
};
const cardOf = name => page.evaluate(name => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == name);
    return [...card.querySelectorAll('.m-grid-option')].map(e => e.textContent);
}, name);

let state = await gridState({ loraweights: ['0.5', '1'] });
check('LoRA Strength with no LoRA axis cannot run, and says why',
    state.disabled && state.count == 'Pick a LoRA first.', JSON.stringify(state));
state = await gridState({ loraconfinement: ['5', '1'] });
check('LoRA Section with no LoRA axis cannot run either', state.disabled, JSON.stringify(state));
state = await gridState({ loraweights2: ['0.4', '0.8'] });
check('a second-axis control names LoRAs 2 even when both pickers are empty',
    state.disabled && state.count == 'Pick from LoRAs 2.', JSON.stringify(state));
for (const label of ['LoRA Section', 'LoRA 2 Section']) {
    const sections = await page.evaluate(label => {
        let card = __gridCard(label);
        card.open = true;
        let buttons = [...card.querySelectorAll('.m-grid-option')];
        let boxes = buttons.map(button => button.getBoundingClientRect());
        let row = buttons[0].parentElement.getBoundingClientRect();
        return {
            labels: buttons.map(button => button.textContent),
            sameRow: boxes.every(box => box.width > 0 && box.height > 0 && Math.abs(box.top - boxes[0].top) < 1),
            equalSize: boxes.every(box => Math.abs(box.width - boxes[0].width) < 1 && Math.abs(box.height - boxes[0].height) < 1),
            fillsRow: Math.abs(boxes[0].left - row.left) < 1 && Math.abs(boxes.at(-1).right - row.right) < 1
        };
    }, label);
    check(`${label} offers the Create tab sections in one full-width row of equal buttons`,
        sections.labels.join() == 'Full,Base,Refine' && sections.sameRow && sections.equalSize && sections.fillsRow, JSON.stringify(sections));
}
for (const [key, other] of [['loraweights', 'loras2'], ['loraconfinement', 'loras2'],
    ['loraweights2', 'loras'], ['loraconfinement2', 'loras']]) {
    state = await gridState({ [other]: ['axis/a', 'axis/b'], [key]: ['1'] });
    check(`${key} cannot run without its own LoRA axis even when the other axis varies`,
        state.disabled && state.count == (other == 'loras' ? 'Pick from LoRAs 2.' : 'Pick from LoRAs.'), JSON.stringify(state));
}

await gridState({ loras: ['first/a'], loras2: ['second/a'] });
const pickedControls = await page.evaluate(() => {
    let strength = __gridCard('LoRA 2 Strength');
    [...strength.querySelectorAll('.m-grid-quick-button')].find(button => button.textContent == '0.5').click();
    strength.querySelector('.m-grid-custom-input').value = '0.6,0.9';
    strength.querySelector('.m-grid-add-button').click();
    __gridCard('LoRA 2 Section').querySelectorAll('.m-grid-option')[2].click();
    return {
        firstStrength: mGrid.valuesFor('loraweights'), firstSection: mGrid.valuesFor('loraconfinement'),
        secondStrength: mGrid.valuesFor('loraweights2'), secondSection: mGrid.valuesFor('loraconfinement2'),
        summary: __gridCard('LoRA 2 Section').querySelector('.m-grid-card-summary').textContent
    };
});
check('second Strength and Section picks stay independent and show the section name',
    pickedControls.firstStrength.length == 0 && pickedControls.firstSection.length == 0
    && pickedControls.secondStrength.join() == '0.5,0.6,0.9' && pickedControls.secondSection.join() == '1'
    && pickedControls.summary == '1: Refine', JSON.stringify(pickedControls));

state = await gridState({ loras: ['ill/style_a'], loraweights: ['0.5', '1'], loraconfinement: ['5', '1'] });
check('with a LoRA picked, the two LoRA axes multiply', !state.disabled && state.count == '4 images, no combined grid image', JSON.stringify(state));
const sectionSummary = await page.evaluate(() => [...__sheet().querySelectorAll('.m-grid-card')]
    .find(c => c.querySelector('.m-grid-card-name').textContent == 'LoRA Section').querySelector('.m-grid-card-summary').textContent);
check('the section summary uses names, not section IDs', sectionSummary == '2: Base, Refine', sectionSummary);
let sent = await gridSent();
check('strength and section go out under their server parameter IDs with raw values',
    sent.loraweights == '0.5,1' && sent.lorasectionconfinement == '5,1' && sent.loras == 'ill/style_a', JSON.stringify(sent));

await gridState({});
await page.evaluate(() => {
    for (let label of ['LoRAs', 'LoRAs 2']) {
        let card = __gridCard(label);
        card.open = true;
        let search = card.querySelector('.m-grid-search');
        search.value = 'style';
        search.dispatchEvent(new Event('input'));
    }
});
await page.waitForFunction(() => ['LoRAs', 'LoRAs 2'].every(label => __gridCard(label).querySelectorAll('.m-grid-option').length == 2));
const pickerThumbs = await page.evaluate(() => {
    let result = [];
    for (let label of ['LoRAs', 'LoRAs 2']) {
        let card = __gridCard(label);
        let rows = [...card.querySelectorAll('.m-grid-option')];
        let rowWith = rows.find(row => row.textContent == 'style_a');
        let rowWithout = rows.find(row => row.textContent == 'style_b');
        let thumb = rowWith.querySelector('img');
        let { width, height } = thumb.getBoundingClientRect();
        rowWith.click();
        let chipThumb = card.querySelector('.m-grid-chip img');
        let chipSize = chipThumb?.getBoundingClientRect();
        result.push({
            count: rows.length, width, height, loading: thumb.loading, preview: thumb.src.startsWith('data:image/gif'),
            noPreview: !rowWithout.querySelector('img'), chip: chipThumb?.loading == 'lazy' && chipThumb.src == thumb.src
                && chipSize.width == 36 && chipSize.height == 36
        });
    }
    return { result, first: mGrid.valuesFor('loras'), second: mGrid.valuesFor('loras2') };
});
check('both pickers search independently and show compact lazy previews on rows and chips',
    pickerThumbs.first.join() == 'ill/style_a' && pickerThumbs.second.join() == 'ill/style_a'
    && pickerThumbs.result.every(row => row.count == 2 && row.width == 36 && row.height == 36
        && row.loading == 'lazy' && row.preview && row.noPreview && row.chip), JSON.stringify(pickerThumbs));

const firstAxis = ['first/a', 'first/b', 'first/c', 'first/d', 'first/e', 'first/f'];
const secondAxis = ['second/a', 'second/b', 'second/c'];
state = await gridState({ loras: firstAxis, loras2: secondAxis, loraweights: ['0.5'], loraconfinement: ['5'],
    loraweights2: ['1.25'], loraconfinement2: ['1'] });
check('six LoRAs crossed with three LoRAs count as 18 images',
    !state.disabled && state.count == '18 images, no combined grid image', JSON.stringify(state));
state = await gridState({ loras: firstAxis, loras2: secondAxis, loraweights: ['0.5', '1'], loraconfinement: ['5', '1'],
    loraweights2: ['0.25', '0.75'], loraconfinement2: ['0', '1'] });
check('the sheet multiplies six by three LoRAs and all four independent two-value controls',
    !state.disabled && state.count == '288 images, no combined grid image', JSON.stringify(state));
const dualPayload = await page.evaluate(() => {
    let build = mState.buildGenInput;
    let openSocket = mGen.openGenerationSocket;
    let request;
    try {
        mState.buildGenInput = () => ({
            loras: ['first/a.safetensors', 'base/keep', 'second/c.safetensors'],
            loraweights: ['0.2', '0.8', '1'],
            loratencweights: ['0.1', '0.7', '0.9'],
            lorasectionconfinement: ['5', '1', '5']
        });
        mGen.openGenerationSocket = (route, data) => { request = { route, ...data }; };
        window.__realRunGrid(mGrid.buildBase(), mGrid.buildAxes(), {
            outputType: mGrid.outputType(), pinnedGridLoras: mGrid.pinnedGridLoras()
        });
        return request;
    }
    finally {
        mState.buildGenInput = build;
        mGen.openGenerationSocket = openSocket;
    }
});
/** Compare axes in payload order, including their group, or null for the legacy path. */
const axisTuples = axes => axes.map(axis => [axis.mode, axis.vals, axis.loraGroup ?? null]);
const sameAxes = (axes, expected) => JSON.stringify(axisTuples(axes)) == JSON.stringify(expected);
check('the socket payload groups each LoRA axis with its own controls and keeps only the unrelated base LoRA',
    dualPayload.route == 'GridGenRun' && dualPayload.pinnedGridLoras == 0
    && sameAxes(dualPayload.gridAxes, [
        ['loras', firstAxis.join('||'), 'loras'], ['loras', secondAxis.join('||'), 'loras2'],
        ['loraweights', '0.5,1', 'loras'], ['lorasectionconfinement', '5,1', 'loras'],
        ['loraweights', '0.25,0.75', 'loras2'], ['lorasectionconfinement', '0,1', 'loras2']
    ])
    && dualPayload.baseParams.loras.join() == 'base/keep'
    && dualPayload.baseParams.loraweights.join() == '0.8'
    && dualPayload.baseParams.loratencweights.join() == '0.7'
    && dualPayload.baseParams.lorasectionconfinement.join() == '1', JSON.stringify(dualPayload));

const loraVariants = await page.evaluate(({ firstAxis, secondAxis }) => {
    let build = mState.buildGenInput;
    mState.buildGenInput = () => ({ loras: ['base/keep'], loraweights: ['0.8'] });
    let snapshot = selected => {
        mGrid.selected = selected;
        return { base: mGrid.buildBase(), axes: mGrid.buildAxes(), pinned: mGrid.pinnedGridLoras(), total: mGrid.totalImages(), ready: mGrid.isReady() };
    };
    try {
        return {
            pinnedSecond: snapshot({ loras: firstAxis, loras2: [secondAxis[0]], loraweights: ['0.5', '0.7'],
                loraconfinement: ['5'], loraweights2: ['1.25'], loraconfinement2: ['1'] }),
            pinnedFirst: snapshot({ loras: ['first/a,first/b'], loras2: secondAxis, loraweights: ['0.5'],
                loraconfinement: ['5'], loraweights2: ['1.25'], loraconfinement2: ['0', '1'] }),
            defaults: snapshot({ loras: firstAxis, loras2: [secondAxis[0]] }),
            secondOnly: snapshot({ loras2: secondAxis, loraweights2: ['0.5'], loraconfinement2: ['5'] }),
            varying: snapshot({ loras: firstAxis, loras2: [secondAxis[0]], loraweights: ['0.5', '0.7'],
                loraconfinement: ['5', '1'], loraweights2: ['1.25', '1.5'], loraconfinement2: ['0', '1'] }),
            onlyOne: snapshot({ loras2: ['second/a,second/b'], loraconfinement2: ['5', '1'] }),
            stacks: snapshot({ loras: ['first/a,first/b', 'first/c'], loras2: ['second/a', 'second/b,second/c'],
                loraweights: ['0.5', '0.75'], loraconfinement2: ['1'] })
        };
    }
    finally {
        mState.buildGenInput = build;
    }
}, { firstAxis, secondAxis });
check('a fixed second LoRA pins with its own controls while first Strength varies',
    loraVariants.pinnedSecond.pinned == 1 && loraVariants.pinnedSecond.total == 12
    && sameAxes(loraVariants.pinnedSecond.axes, [
        ['loras', firstAxis.join('||'), 'loras'], ['loraweights', '0.5,0.7', 'loras'], ['lorasectionconfinement', '5', 'loras']
    ])
    && loraVariants.pinnedSecond.base.loras.join() == 'base/keep,second/a'
    && loraVariants.pinnedSecond.base.loraweights.join() == '0.8,1.25'
    && loraVariants.pinnedSecond.base.lorasectionconfinement.join() == '0,1', JSON.stringify(loraVariants.pinnedSecond));
check('a fixed first LoRA stack pins every member with its own controls while second Section varies',
    loraVariants.pinnedFirst.pinned == 2 && loraVariants.pinnedFirst.total == 6
    && sameAxes(loraVariants.pinnedFirst.axes, [
        ['loras', secondAxis.join('||'), 'loras2'], ['loraweights', '1.25', 'loras2'], ['lorasectionconfinement', '0,1', 'loras2']
    ])
    && loraVariants.pinnedFirst.base.loras.join() == 'base/keep,first/a,first/b'
    && loraVariants.pinnedFirst.base.loraweights.join() == '0.8,0.5,0.5'
    && loraVariants.pinnedFirst.base.lorasectionconfinement.join() == '0,5,5', JSON.stringify(loraVariants.pinnedFirst));
check('omitted controls use defaults and send no control axes',
    loraVariants.defaults.pinned == 1 && loraVariants.defaults.base.loraweights.join() == '0.8,1'
    && (loraVariants.defaults.base.lorasectionconfinement ?? []).every(c => c == '0')
    && sameAxes(loraVariants.defaults.axes, [['loras', firstAxis.join('||'), 'loras']]), JSON.stringify(loraVariants.defaults));
check('the second axis works on its own, including one LoRA with a varying Section',
    loraVariants.secondOnly.ready && loraVariants.secondOnly.total == 3 && loraVariants.secondOnly.pinned == null
    && sameAxes(loraVariants.secondOnly.axes, [['loras', secondAxis.join('||'), null]])
    && loraVariants.secondOnly.base.loraweights.join() == '0.8,0.5'
    && loraVariants.secondOnly.base.lorasectionconfinement.join() == '0,5'
    && loraVariants.onlyOne.ready && loraVariants.onlyOne.total == 2 && loraVariants.onlyOne.pinned == null
    && sameAxes(loraVariants.onlyOne.axes, [['loras', 'second/a,second/b||', null],
        ['lorasectionconfinement', '5,1', null]]), JSON.stringify({ fixed: loraVariants.secondOnly, varying: loraVariants.onlyOne }));
check('both Strength and Section vary independently and keep a one-choice LoRA axis with its own varying controls',
    loraVariants.varying.pinned == 0 && loraVariants.varying.total == 96
    && sameAxes(loraVariants.varying.axes, [
        ['loras', firstAxis.join('||'), 'loras'], ['loraweights', '0.5,0.7', 'loras'], ['lorasectionconfinement', '5,1', 'loras'],
        ['loras', 'second/a', 'loras2'], ['loraweights', '1.25,1.5', 'loras2'], ['lorasectionconfinement', '0,1', 'loras2']
    ]), JSON.stringify(loraVariants.varying));
check('mixed stack lengths stay in their cells and the control axes carry one scalar per value',
    loraVariants.stacks.pinned == 0 && loraVariants.stacks.total == 8
    && loraVariants.stacks.base.loraweights.join() == '0.8'
    && sameAxes(loraVariants.stacks.axes, [
        ['loras', 'first/a,first/b||first/c', 'loras'], ['loraweights', '0.5,0.75', 'loras'],
        ['loras', 'second/a||second/b,second/c', 'loras2'], ['lorasectionconfinement', '1', 'loras2']
    ]), JSON.stringify(loraVariants.stacks));

const savedLoraAxes = await page.evaluate(() => {
    localStorage.setItem(MGrid.SelectedKey, JSON.stringify({ loras: ['first/a'] }));
    let legacy = new MGrid();
    localStorage.setItem(MGrid.SelectedKey, JSON.stringify({ loras2: ['second/b'], loraweights: ['0.5'], loraconfinement: ['1'] }));
    let legacySecond = new MGrid();
    localStorage.setItem(MGrid.SelectedKey, JSON.stringify({ loras: ['first/a'], loras2: ['second/b'], loraweights: ['0.5'], loraconfinement: ['1'] }));
    let legacyBoth = new MGrid();
    let independent = legacyBoth.selected.loraweights !== legacyBoth.selected.loraweights2
        && legacyBoth.selected.loraconfinement !== legacyBoth.selected.loraconfinement2;
    localStorage.setItem(MGrid.SelectedKey, JSON.stringify({ loras: ['first/a'], loras2: ['second/b'], loraweights: ['0.5'],
        loraconfinement: ['1'], loraweights2: [], loraconfinement2: [] }));
    let explicitEmpty = new MGrid();
    mGrid.selected = { loras2: ['second/b'], loraweights: ['0.5', '1'] };
    mGrid.saveSelected();
    let orphanBlocked = new MGrid().needsLoraAxis();
    mGrid.selected = { loras: ['first/a'], loras2: ['second/b'], loraweights: ['0.5'], loraconfinement: ['5'],
        loraweights2: ['1.25'], loraconfinement2: ['1'] };
    mGrid.saveSelected();
    mGrid.setSectionOpen('loras2', true);
    mGrid.setSectionOpen('loraweights2', true);
    mGrid.setSectionOpen('loraconfinement2', true);
    let reloaded = new MGrid();
    let secondOpen = ['loras2', 'loraweights2', 'loraconfinement2'].every(key => reloaded.isSectionOpen(key));
    for (let key of ['loras2', 'loraweights2', 'loraconfinement2']) {
        mGrid.setSectionOpen(key, false);
    }
    return { legacy: legacy.selected, legacySecond: legacySecond.selected, legacyBoth: legacyBoth.selected,
        independent, explicitEmpty: explicitEmpty.selected,
        reloaded: reloaded.selected, secondOpen, orphanBlocked };
});
check('new orphaned first controls stay blocked after reload', savedLoraAxes.orphanBlocked);
check('saved selections and section memory load both axes and their independent controls',
    savedLoraAxes.legacy.loras.join() == 'first/a' && savedLoraAxes.legacy.loras2 == null
    && savedLoraAxes.reloaded.loras.join() == 'first/a' && savedLoraAxes.reloaded.loras2.join() == 'second/b'
    && savedLoraAxes.reloaded.loraweights.join() == '0.5' && savedLoraAxes.reloaded.loraconfinement.join() == '5'
    && savedLoraAxes.reloaded.loraweights2.join() == '1.25' && savedLoraAxes.reloaded.loraconfinement2.join() == '1'
    && savedLoraAxes.secondOpen, JSON.stringify(savedLoraAxes));
check('legacy second-only controls move to the second axis, and legacy dual controls copy to both axes independently',
    savedLoraAxes.legacySecond.loras2.join() == 'second/b'
    && (savedLoraAxes.legacySecond.loraweights ?? []).length == 0 && (savedLoraAxes.legacySecond.loraconfinement ?? []).length == 0
    && savedLoraAxes.legacySecond.loraweights2?.join() == '0.5' && savedLoraAxes.legacySecond.loraconfinement2?.join() == '1'
    && savedLoraAxes.legacyBoth.loraweights.join() == '0.5' && savedLoraAxes.legacyBoth.loraconfinement.join() == '1'
    && savedLoraAxes.legacyBoth.loraweights2?.join() == '0.5' && savedLoraAxes.legacyBoth.loraconfinement2?.join() == '1'
    && savedLoraAxes.independent,
    JSON.stringify(savedLoraAxes));
check('explicitly empty second-axis controls remain empty on reload',
    Array.isArray(savedLoraAxes.explicitEmpty.loraweights2) && savedLoraAxes.explicitEmpty.loraweights2.length == 0
    && Array.isArray(savedLoraAxes.explicitEmpty.loraconfinement2) && savedLoraAxes.explicitEmpty.loraconfinement2.length == 0,
    JSON.stringify(savedLoraAxes.explicitEmpty));

const legacyShared = await page.evaluate(() => {
    localStorage.setItem(MGrid.SelectedKey, JSON.stringify({
        loras: ['first/a', 'first/b'], loras2: ['second/a', 'second/b', 'second/c'],
        loraweights: ['0.5', '1'], loraconfinement: ['5', '1']
    }));
    let legacy = new MGrid();
    let snapshot = grid => ({ total: grid.totalImages(), axes: grid.buildAxes(), selected: grid.selected });
    let initial = snapshot(legacy);
    legacy.saveSelected();
    let restored = new MGrid();
    let persisted = snapshot(restored);
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    restored.open();
    __gridCard('LoRA 2 Strength').open = true;
    [...__gridCard('LoRA 2 Strength').querySelectorAll('.m-grid-quick-button')]
        .find(button => button.textContent == '0.25').click();
    let strengthEdited = snapshot(restored);
    __gridCard('LoRA Section').open = true;
    [...__gridCard('LoRA Section').querySelectorAll('.m-grid-option')]
        .find(button => button.textContent == 'Full').click();
    let bothEdited = snapshot(new MGrid());
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    return { initial, persisted, strengthEdited, bothEdited };
});
const sharedControls = snapshot => axisTuples(snapshot.axes.filter(axis => axis.mode == 'loraweights' || axis.mode == 'lorasectionconfinement')).sort();
const sameControls = (snapshot, expected) => JSON.stringify(sharedControls(snapshot)) == JSON.stringify(expected.sort());
for (const snapshot of [legacyShared.initial, legacyShared.persisted]) {
    check('legacy dual multi-value controls count once and retain shared group tags',
        snapshot.total == 24 && sameControls(snapshot, [
            ['loraweights', '0.5,1', 'both'], ['lorasectionconfinement', '5,1', 'both']
        ]), JSON.stringify(snapshot));
}
check('editing one migrated Strength separates that pair while Section stays shared',
    legacyShared.strengthEdited.total == 72 && sameControls(legacyShared.strengthEdited, [
        ['loraweights', '0.5,1', 'loras'], ['loraweights', '0.5,1,0.25', 'loras2'],
        ['lorasectionconfinement', '5,1', 'both']
    ]), JSON.stringify(legacyShared.strengthEdited));
check('editing migrated Section separates that pair too, and the edited axes survive reload',
    legacyShared.bothEdited.total == 216 && sameControls(legacyShared.bothEdited, [
        ['loraweights', '0.5,1', 'loras'], ['loraweights', '0.5,1,0.25', 'loras2'],
        ['lorasectionconfinement', '5,1,0', 'loras'], ['lorasectionconfinement', '5,1', 'loras2']
    ]), JSON.stringify(legacyShared.bothEdited));

await gridState({ aspectratio: ['1:1', '16:9'] });
check('the Aspect Ratio axis lists the server values without Custom',
    (await cardOf('Aspect Ratio')).join(',') == '1:1 (Square),16:9 (Standard Widescreen)', (await cardOf('Aspect Ratio')).join(','));
sent = await gridSent();
check('the Aspect Ratio axis sends raw ratios', sent.aspectratio == '1:1,16:9', JSON.stringify(sent));

// Typed through the real field: a comma in prompt text must stay inside one value.
await gridState({});
await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Prompt Replace');
    let input = card.querySelector('.m-grid-custom-input');
    let add = card.querySelector('.m-grid-add-button');
    for (let value of ['red hair, tall', 'blue hair, short', 'score=9']) {
        input.value = value;
        add.click();
    }
});
const replaceValues = await page.evaluate(() => mGrid.valuesFor('promptreplace'));
check('a Prompt Replace value keeps its commas',
    replaceValues.join('|') == 'red hair, tall|blue hair, short|score=9', replaceValues.join('|'));
sent = await gridSent();
check('Prompt Replace sends every cell as find=value, split on ||',
    sent.gridgenpromptreplace == 'red hair, tall=red hair, tall||red hair, tall=blue hair, short||red hair, tall=score=9',
    sent.gridgenpromptreplace);

state = await gridState({ promptreplace: ['cat'], steps: ['20', '30'] });
sent = await gridSent();
check('a lone Prompt Replace value replaces nothing, so no axis is sent',
    !('gridgenpromptreplace' in sent) && sent.steps == '20,30', JSON.stringify(sent));

state = await gridState({ promptreplace: ['ARTISTS || @a || @b'] });
check('a Prompt Replace list on its own is a ready grid',
    !state.disabled && state.count == '3 images, no combined grid image', JSON.stringify(state));
sent = await gridSent();
check('that list is sent as find=value for every cell',
    sent.gridgenpromptreplace == 'ARTISTS=ARTISTS||ARTISTS=@a||ARTISTS=@b', sent.gridgenpromptreplace);
state = await gridState({ promptreplace: ['ARTISTS'] });
check('a Prompt Replace key with no replacement values is not ready',
    state.disabled && state.count == '1 image', JSON.stringify(state));
state = await gridState({ promptreplace: [' || '] });
check('a blank Prompt Replace axis is not ready',
    state.disabled && state.count == 'No axes selected.', JSON.stringify(state));
state = await gridState({ promptreplace: ['ARTISTS || @a || @b'], steps: ['20', '30'] });
check('Prompt Replace cells still multiply with another axis',
    !state.disabled && state.count == '6 images, no combined grid image', JSON.stringify(state));
sent = await gridSent();
check('both axes are sent, with the list expanded',
    sent.gridgenpromptreplace == 'ARTISTS=ARTISTS||ARTISTS=@a||ARTISTS=@b' && sent.steps == '20,30', JSON.stringify(sent));

await gridState({});
const pastedReplace = await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Prompt Replace');
    let input = card.querySelector('.m-grid-custom-input');
    input.value = 'ARTISTS || @a || @b, still one';
    card.querySelector('.m-grid-add-button').click();
    return {
        values: mGrid.valuesFor('promptreplace').join('|'),
        disabled: __sheet().querySelector('.m-grid-run').disabled,
        count: __sheet().querySelector('.m-grid-count').textContent
    };
});
check('pasting a key || value list fills the axis and marks it ready',
    pastedReplace.values == 'ARTISTS|@a|@b, still one' && !pastedReplace.disabled && pastedReplace.count == '3 images, no combined grid image',
    JSON.stringify(pastedReplace));
const reloadedReplace = await page.evaluate(() => {
    let previous = localStorage.getItem('m_client_grid_selected');
    localStorage.setItem('m_client_grid_selected', JSON.stringify({ promptreplace: ['ARTISTS || @a || @b'], steps: ['20'] }));
    let loaded = MGrid.loadSelected();
    if (previous == null) {
        localStorage.removeItem('m_client_grid_selected');
    }
    else {
        localStorage.setItem('m_client_grid_selected', previous);
    }
    return loaded;
});
check('a saved Prompt Replace list reloads as one cell per value',
    reloadedReplace.promptreplace.join('|') == 'ARTISTS|@a|@b' && reloadedReplace.steps.join('|') == '20',
    JSON.stringify(reloadedReplace));

await gridState({ promptreplace: ['a=b', 'c'] });
await page.evaluate(() => __sheet().querySelector('.m-grid-run').click());
const blockedFind = await page.evaluate(() => ({
    grid: window.__grid, toast: document.querySelector('.m-toast') ? document.querySelector('.m-toast').textContent : ''
}));
check('find text with "=" is refused with a reason, not sent wrong',
    blockedFind.grid == null && blockedFind.toast.includes('cannot contain'), JSON.stringify(blockedFind));

// ---- Picking a value must not move what is under the finger ----
// Long names, so the chips would wrap onto new rows if the strip allowed it.
const layoutShifts = await page.evaluate(async () => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    let rows = [];
    for (let i = 0; i < 120; i++) {
        rows.push({ name: `ill/a_rather_long_lora_name_for_wrapping_${`${i}`.padStart(2, '0')}.safetensors`,
            title: '', compat_class: 'anima-2.9b', architecture: 'anima-2.9b/lora' });
    }
    mCreate.loraList = rows;
    mGrid.selected = {};
    mGrid.open();
    let sheet = __sheet();
    let card = [...sheet.querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'LoRAs');
    card.open = true;
    let cards = sheet.querySelector('.m-grid-cards');
    let list = card.querySelector('.m-grid-lora-options');
    let frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await frames();
    await new Promise(resolve => setTimeout(resolve, 350));
    cards.scrollTop = 40;
    list.scrollTop = 300;
    await frames();
    let shifts = [];
    for (let i = 20; i < 26; i++) {
        let label = `a_rather_long_lora_name_for_wrapping_${i}`;
        let row = () => [...list.querySelectorAll('.m-grid-option')].find(o => o.textContent == label);
        list.scrollTop = row().offsetTop - list.offsetTop - 60;
        await frames();
        let before = { top: row().getBoundingClientRect().top, list: list.scrollTop, cards: cards.scrollTop, sheet: sheet.getBoundingClientRect().top };
        row().click();
        await frames();
        shifts.push({ row: row().getBoundingClientRect().top - before.top, list: list.scrollTop - before.list,
            cards: cards.scrollTop - before.cards, sheet: sheet.getBoundingClientRect().top - before.sheet });
    }
    return { options: list.querySelectorAll('.m-grid-option').length,
        secondOptions: __gridCard('LoRAs 2').querySelectorAll('.m-grid-option').length,
        shifts, picked: mGrid.valuesFor('loras').length };
});
check('both grid LoRA pickers render at most 100 matches',
    layoutShifts.options == 100 && layoutShifts.secondOptions == 100, `${layoutShifts.options},${layoutShifts.secondOptions}`);
check('six LoRA picks are all recorded', layoutShifts.picked == 6, `${layoutShifts.picked}`);
check('picking a LoRA leaves the tapped row, both scrollers and the sheet where they were',
    layoutShifts.shifts.every(s => Math.abs(s.row) < 1 && s.list == 0 && s.cards == 0 && Math.abs(s.sheet) < 1),
    JSON.stringify(layoutShifts.shifts));

const bulkRemoval = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    let first = MState.stripModelExt(mCreate.loraList[0].name);
    mGrid.selected = { loras: ['fiction/keep'], loras2: [first,
        ...Array.from({ length: 13999 }, (_, i) => `fiction/LoRA ${i}`)] };
    mGrid.open();
    let card = __gridCard('LoRAs 2');
    card.open = true;
    let strip = card.querySelector('.m-grid-chosen');
    let pickedRow = card.querySelector('.m-grid-option.m-selected');
    let clear = card.querySelector('.m-grid-lora-clear');
    let clearHeight = clear.getBoundingClientRect().height;
    let count = strip.querySelectorAll('.m-grid-chip').length;
    let originalSave = mGrid.saveSelected;
    let saves = 0;
    mGrid.saveSelected = () => {
        saves++;
        originalSave.call(mGrid);
    };
    let observer = new MutationObserver(() => {});
    observer.observe(strip, { childList: true });
    try {
        strip.querySelector('.m-grid-chip-x').click();
        let removedOne = mGrid.valuesFor('loras2').length == 13999 && saves == 1
            && pickedRow.isConnected && !pickedRow.classList.contains('m-selected');
        observer.takeRecords();
        clear.click();
        let saved = JSON.parse(localStorage.getItem(MGrid.SelectedKey));
        return { count, removedOne, saves, clearHeight, cleared: clear.disabled && !strip.childElementCount
            && observer.takeRecords().length == 1 && saved.loras2.length == 0 && saved.loras[0] == 'fiction/keep' };
    }
    finally {
        observer.disconnect();
        mGrid.saveSelected = originalSave;
    }
});
check('a 14,000-LoRA Simple axis caps chips, removes one without rebuilding results, and clears in one save',
    bulkRemoval.count == 100 && bulkRemoval.removedOne && bulkRemoval.saves == 2 && bulkRemoval.cleared
    && bulkRemoval.clearHeight >= 44, JSON.stringify(bulkRemoval));

// A Prompt Replace value has no option row to untoggle it, so its x has to stay reachable however long it is.
await gridState({ promptreplace: ['a very long prompt phrase '.repeat(6), 'b'] });
const longChip = await page.evaluate(() => {
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Prompt Replace');
    card.open = true;
    let strip = card.querySelector('.m-grid-chosen');
    let chip = strip.querySelector('.m-grid-chip');
    let x = chip.querySelector('.m-grid-chip-x');
    let sheetWidth = __sheet().getBoundingClientRect().width;
    let clipped = x.getBoundingClientRect().right > chip.getBoundingClientRect().right;
    strip.scrollLeft = strip.scrollWidth;
    return { clipped, scrolls: strip.scrollWidth > strip.clientWidth, sheetWidth, viewport: innerWidth,
        pageOverflow: document.documentElement.scrollWidth > innerWidth, height: strip.getBoundingClientRect().height };
});
check('a long chip scrolls inside its strip with its x unclipped, and the page does not scroll sideways',
    !longChip.clipped && longChip.scrolls && !longChip.pageOverflow && longChip.sheetWidth <= longChip.viewport && longChip.height == 32,
    JSON.stringify(longChip));

// ---- A long LoRA name is cut from the start, so its version stays readable ----
const tailNames = await page.evaluate(async () => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    let longName = 'a_really_long_lora_name_(style)_with_many_words_that_will_not_fit_on_one_row-v1.5';
    let savedLoras = mCreate.loraList;
    mCreate.loraList = [{ name: `ill/${longName}.safetensors`, title: '', compat_class: 'anima-2.9b' },
        { name: 'ill/short_v2.safetensors', title: '', compat_class: 'anima-2.9b' }];
    mGrid.selected = { loras: [`ill/${longName}`] };
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'LoRAs');
    card.open = true;
    await new Promise(resolve => setTimeout(resolve, 350));
    let measure = label => {
        let text = label.querySelector('bdi').firstChild;
        let range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        let first = range.getBoundingClientRect();
        range.setStart(text, text.length - 1);
        range.setEnd(text, text.length);
        let last = range.getBoundingClientRect();
        let box = label.getBoundingClientRect();
        return { firstCut: first.left < box.left - 1, firstAtLeft: Math.abs(first.left - box.left) < 2, lastShown: last.right <= box.right + 1 && last.left >= box.left, firstBeforeLast: first.left < last.left };
    };
    let rows = [...card.querySelectorAll('.m-grid-lora-options .m-grid-tail')];
    let row = rows.find(r => r.textContent == longName);
    let shortRow = rows.find(r => r.textContent == 'short_v2');
    let chip = card.querySelector('.m-grid-chosen .m-grid-chip');
    let x = chip.querySelector('.m-grid-chip-x').getBoundingClientRect();
    let chipBox = chip.getBoundingClientRect();
    let strip = card.querySelector('.m-grid-chosen').getBoundingClientRect();
    mCreate.loraList = savedLoras;
    return { row: measure(row), short: measure(shortRow), chip: measure(chip.querySelector('.m-grid-tail')),
        xInChip: x.right <= chipBox.right + 1, chipFits: chipBox.right <= strip.right + 1, rowText: row.textContent };
});
check('a long LoRA row shows the end of its name, cut at the start, in reading order',
    tailNames.row.firstCut && tailNames.row.lastShown && tailNames.row.firstBeforeLast, JSON.stringify(tailNames.row));
check('a short LoRA row is whole and sits on the left', !tailNames.short.firstCut && tailNames.short.firstAtLeft && tailNames.short.lastShown, JSON.stringify(tailNames.short));
check('a long LoRA chip shows the end of its name and keeps its x on screen',
    tailNames.chip.firstCut && tailNames.chip.lastShown && tailNames.xInChip && tailNames.chipFits, JSON.stringify(tailNames));

// ---- Grid mode: Generate runs the saved axes ----
const modeState = () => page.evaluate(() => ({
    button: mCreate.genButton.textContent,
    target: mCreate.genTargetLabel.textContent,
    sheet: !!document.querySelector('.m-grid-sheet'),
    grid: window.__grid,
    single: window.__single,
    toast: document.querySelector('.m-toast') ? document.querySelector('.m-toast').textContent : ''
}));
/** Clears sheets and spies, applies a selection and repaints. */
const modeSetup = (selected, prompt = 'a cat') => page.evaluate(({ selected, prompt }) => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    window.__grid = null;
    window.__single = 0;
    mGen.generate = (input, onSettled) => { window.__single++; onSettled(); };
    mState.params['prompt'] = prompt;
    mGrid.selected = selected;
    mCreate.renderGenTarget();
}, { selected, prompt });

await modeSetup({ steps: ['20', '30'] });
await page.evaluate(() => mCreate.openGenTargetSheet());
const sheetModes = await page.evaluate(() => {
    let sheet = __sheet();
    let buttons = [...sheet.querySelectorAll('.m-gen-mode .m-seg-button')];
    let labels = buttons.map(b => b.textContent);
    let selectedBefore = buttons.find(b => b.classList.contains('m-selected')).textContent;
    let beforeGen = mCreate.genButton.textContent;
    buttons[1].click();
    return { labels, selectedBefore, beforeGen, active: mGrid.active, stored: localStorage.getItem('m_client_grid_mode'),
        selectedAfter: buttons.find(b => b.classList.contains('m-selected')).textContent, stillOpen: document.contains(sheet) };
});
check('the Generate on sheet offers Single and Grid, starting on Single',
    sheetModes.labels.join(',') == 'Single,Grid' && sheetModes.selectedBefore == 'Single' && sheetModes.beforeGen == 'Generate', JSON.stringify(sheetModes));
check('choosing Grid is saved and leaves the sheet open to pick a backend',
    sheetModes.active && sheetModes.stored == 'grid' && sheetModes.selectedAfter == 'Grid' && sheetModes.stillOpen, JSON.stringify(sheetModes));
let mode = await modeState();
check('Grid mode renames both halves of the button, with the image count', mode.button == 'Run Grid (2)' && mode.target == 'Grid Auto', JSON.stringify(mode));

await modeSetup({ steps: ['20', '30'] });
await page.evaluate(() => mCreate.doGenerate());
await page.waitForFunction(() => window.__grid);
mode = await modeState();
check('a Generate tap runs the saved grid, with no sheet and no single batch',
    !mode.sheet && mode.single == 0 && mode.grid.axes[0].mode == 'steps' && mode.grid.axes[0].vals == '20,30', JSON.stringify(mode.grid.axes));

await modeSetup({});
await page.evaluate(() => mCreate.doGenerate());
mode = await modeState();
check('with nothing saved the button says so, and a tap opens the sheet', mode.button == 'Set Up Grid' && mode.sheet && !mode.grid, JSON.stringify(mode));

await modeSetup({ promptreplace: ['ARTISTS || @a || @b'] });
await page.evaluate(() => mGrid.setActive(true));
mode = await modeState();
check('Grid mode treats a Prompt Replace list as ready', mode.button == 'Run Grid (3)' && mode.target == 'Grid Auto', JSON.stringify(mode));
await page.evaluate(() => mCreate.doGenerate());
await page.waitForFunction(() => window.__grid);
mode = await modeState();
check('a Generate tap runs that Prompt Replace grid',
    !mode.sheet && mode.single == 0 && mode.grid.axes.length == 1
        && mode.grid.axes[0].mode == 'gridgenpromptreplace'
        && mode.grid.axes[0].vals == 'ARTISTS=ARTISTS||ARTISTS=@a||ARTISTS=@b',
    JSON.stringify(mode.grid && mode.grid.axes));

await modeSetup({ promptreplace: ['ARTISTS'] });
await page.evaluate(() => mCreate.doGenerate());
mode = await modeState();
check('a Prompt Replace key alone still opens the sheet', mode.button == 'Set Up Grid' && mode.sheet && !mode.grid, JSON.stringify(mode));

await modeSetup({ loraweights: ['0.5', '1'] });
await page.evaluate(() => mCreate.doGenerate());
mode = await modeState();
check('an axis that cannot run opens the sheet rather than starting', mode.button == 'Set Up Grid' && mode.sheet && !mode.grid, JSON.stringify(mode));

await modeSetup({ steps: ['20', '30'] }, '');
await page.evaluate(() => mCreate.doGenerate());
mode = await modeState();
check('an empty prompt is refused with a reason', !mode.grid && mode.toast.includes('Type a prompt'), JSON.stringify(mode));

// The grid target belongs to the grid, resolves current IDs, and never carries a stale pin for Auto.
await modeSetup({ steps: ['20', '30'] });
const gridBackends = await page.evaluate(async () => {
    let real = window.genericRequest;
    let build = mState.buildGenInput;
    let runGrid = mGen.runGrid;
    let generate = mGen.generate;
    let calls = 0;
    let runs = 0;
    let delay = 0;
    let controlImage = false;
    let inventory = (hub, worker, available = true) => ({
        hub: { id: hub, type: 'comfyui', status: 'running', title: 'Hub GPU', can_load_models: true },
        proxy: { id: 9, type: 'swarmswarmbackend', status: 'running', title: 'Spoke', can_load_models: false },
        child: { id: worker, parent: 9, type: 'comfyui', status: available ? 'running' : 'disabled', can_load_models: true },
        sibling: { id: -98, parent: 9, type: 'comfyui', status: available ? 'running' : 'disabled', can_load_models: true },
        peer: { id: 10, type: 'swarmswarmbackend', title: 'Peer', can_load_models: false },
        peerChild: { id: -101, parent: 10, type: 'comfyui', status: 'running', can_load_models: true },
        offline: { id: 11, type: 'swarmswarmbackend', title: 'Offline', can_load_models: false },
        offlineChild: { id: -111, parent: 11, type: 'comfyui', status: 'disabled', can_load_models: true },
        proxyOnly: { id: 12, type: 'swarmswarmbackend', title: 'Unused', can_load_models: false }
    });
    let fixtures = inventory(7, -91);
    window.genericRequest = (route, args, callback, depth, onError) => {
        if (route != 'ListBackends') {
            return real(route, args, callback, depth, onError);
        }
        calls++;
        if (delay) {
            setTimeout(() => callback(fixtures), delay);
        }
        else {
            callback(fixtures);
        }
    };
    mGen.runGrid = (base, axes, opts, onSettled) => { runs++; runGrid(base, axes, opts, onSettled); };
    mState.buildGenInput = () => controlImage
        ? { prompt: 'a cat', exactbackendid: '-555', controlnetimageinput: 'data:image/png;base64,fixture' }
        : { prompt: 'a cat', exactbackendid: '404' };
    let closeSheets = () => {
        for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
            elem.remove();
        }
    };
    let label = () => mCreate.genTargetLabel.textContent;
    let select = () => mGrid.sheetContent.querySelector('select.m-grid-backend');
    let choose = name => {
        let control = select();
        control.value = [...control.options].find(option => option.textContent == name).value;
        control.dispatchEvent(new Event('change', { bubbles: true }));
    };
    let run = async (doubleTap = false, afterStart = null) => {
        let before = { calls, runs };
        window.__grid = null;
        delay = 20;
        mCreate.doGenerate();
        if (doubleTap) {
            mCreate.doGenerate();
        }
        afterStart?.();
        await new Promise(resolve => setTimeout(resolve, 150));
        delay = 0;
        let base = window.__grid?.base;
        return { calls: calls - before.calls, runs: runs - before.runs,
            sent: !!base, pinned: !!base && Object.hasOwn(base, 'exactbackendid'), pin: base?.exactbackendid,
            toast: document.querySelector('.m-toast')?.textContent, warning: document.querySelector('.m-toast')?.classList.contains('m-toast-warn') };
    };
    try {
        mState.backendTargets = [{ kind: 'remote', parent: '99', label: 'Stale', id: '-99', usable: true }];
        let beforeOpen = calls;
        mGrid.open();
        let control = select();
        let seed = mGrid.sheetContent.querySelector('.m-grid-seed-chip');
        let backendBox = control.getBoundingClientRect();
        let seedBox = seed.getBoundingClientRect();
        let opened = {
            calls: calls - beforeOpen, options: [...control.options].map(option => option.textContent),
            selected: control.selectedOptions[0].textContent, backend: mGrid.backend, label: label(),
            row: backendBox.width > 0 && backendBox.right <= seedBox.left + 1
                && Math.abs(backendBox.top - seedBox.top) < 1 && Math.abs(backendBox.height - seedBox.height) < 1,
            adjacent: control.nextElementSibling == seed,
            key: MGrid.BackendKey
        };
        let auto = await run();
        let socket = mGen.openGenerationSocket;
        try {
            mGen.openGenerationSocket = (route, data) => {
                auto.wire = { route, pinned: Object.hasOwn(data.baseParams, 'exactbackendid') };
            };
            window.__realRunGrid(window.__grid.base, window.__grid.axes, window.__grid.opts);
        }
        finally {
            mGen.openGenerationSocket = socket;
        }
        choose('Hub');
        let hubSelected = { backend: mGrid.backend, label: label() };
        fixtures = inventory(17, -91);
        let hub = await run(true);
        choose('Spoke');
        let remoteSelected = {
            backend: mGrid.backend, label: label(), stored: JSON.parse(localStorage.getItem(MGrid.BackendKey)),
            restored: new MGrid().backend
        };
        closeSheets();
        mGrid.open();
        remoteSelected.reopened = select().selectedOptions[0].textContent;
        let targetRow = name => [...__sheet().querySelectorAll('.m-model-result')]
            .find(row => row.querySelector('.m-model-name')?.textContent == name);
        let selectedRow = () => __sheet().querySelector('.m-model-result.m-selected .m-model-name')?.textContent;
        let mode = name => [...__sheet().querySelectorAll('.m-gen-mode .m-seg-button')]
            .find(button => button.textContent == name).click();
        mCreate.openGenTargetSheet();
        let gridHighlight = selectedRow();
        mode('Single');
        let singleHighlight = selectedRow();
        targetRow('Peer').click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        let singleSelected = { target: mState.genTarget, grid: mGrid.backend, label: label() };
        mCreate.openGenTargetSheet();
        mode('Grid');
        let restoredHighlight = selectedRow();
        targetRow('Peer').click();
        let gridCaret = { stored: MGrid.loadBackend(), footer: select().selectedOptions[0].textContent, label: label(),
            single: mState.genTarget, gridHighlight, singleHighlight, restoredHighlight };
        choose('Spoke');
        fixtures = inventory(17, -93);
        let remote = await run(false, () => choose('Hub'));
        choose('Spoke');
        fixtures = inventory(17, -93, false);
        let unavailable = await run();
        let preference = { backend: mGrid.backend, stored: JSON.parse(localStorage.getItem(MGrid.BackendKey)) };
        closeSheets();
        mGrid.open();
        choose('Hub');
        controlImage = true;
        let controlPinned = await run();
        controlImage = false;
        mGrid.setActive(false);
        let singleLabel = label();
        let singleInput;
        mGen.generate = (input, onSettled) => { singleInput = input; onSettled(); };
        mCreate.doGenerate();
        return { opened, auto, hubSelected, hub, remoteSelected, singleSelected, gridCaret, remote, unavailable, preference,
            controlPinned, singleLabel, singlePin: singleInput?.exactbackendid };
    }
    finally {
        window.genericRequest = real;
        mState.buildGenInput = build;
        mGen.runGrid = runGrid;
        mGen.generate = generate;
        mState.genTarget = { kind: 'local' };
        closeSheets();
        mGrid.reset();
        mGrid.setActive(true);
    }
});
const isBackend = (actual, kind, parent) => actual?.kind == kind
    && (kind != 'remote' ? Object.keys(actual).length == 1 : typeof actual.parent == 'string' && actual.parent == parent
        && Object.keys(actual).length == 2);
check('opening refreshes unique usable backend choices, with Auto left of Random Seed on the same row',
    gridBackends.opened.calls == 1 && gridBackends.opened.options.join() == 'Auto,Hub,Spoke,Peer'
    && gridBackends.opened.selected == 'Auto' && gridBackends.opened.label == 'Grid Auto'
    && isBackend(gridBackends.opened.backend, 'auto') && gridBackends.opened.row && gridBackends.opened.adjacent
    && gridBackends.opened.key == 'm_client_grid_backend', JSON.stringify(gridBackends.opened));
check('Auto refreshes the backend list at send and omits exactbackendid even on stale input',
    gridBackends.auto.calls == 1 && gridBackends.auto.runs == 1 && gridBackends.auto.sent && !gridBackends.auto.pinned
    && gridBackends.auto.wire.route == 'GridGenRun' && !gridBackends.auto.wire.pinned,
    JSON.stringify(gridBackends.auto));
check('a double tap runs one Hub grid using the refreshed local ID',
    isBackend(gridBackends.hubSelected.backend, 'local') && gridBackends.hubSelected.label == 'Grid Hub'
    && gridBackends.hub.calls == 1 && gridBackends.hub.runs == 1 && `${gridBackends.hub.pin}` == '17', JSON.stringify(gridBackends.hub));
check('the selected remote persists its parent ID and resolves the worker for the target at tap time',
    isBackend(gridBackends.remoteSelected.backend, 'remote', '9') && gridBackends.remoteSelected.label == 'Grid Spoke'
    && isBackend(gridBackends.remoteSelected.stored, 'remote', '9') && isBackend(gridBackends.remoteSelected.restored, 'remote', '9')
    && gridBackends.remoteSelected.reopened == 'Spoke'
    && gridBackends.remote.calls == 1 && gridBackends.remote.runs == 1 && `${gridBackends.remote.pin}` == '-93',
    JSON.stringify({ selected: gridBackends.remoteSelected, remote: gridBackends.remote }));
check('Generate on selects the Single backend independently',
    isBackend(gridBackends.singleSelected.target, 'remote', '10') && isBackend(gridBackends.singleSelected.grid, 'remote', '9')
    && gridBackends.singleSelected.label == 'Peer' && gridBackends.singleLabel == 'Peer' && `${gridBackends.singlePin}` == '-101',
    JSON.stringify(gridBackends.singleSelected));
check('the caret highlights the active mode target and shares the Grid setting with the footer',
    gridBackends.gridCaret.gridHighlight == 'Spoke' && gridBackends.gridCaret.singleHighlight?.endsWith('(hub)')
    && gridBackends.gridCaret.restoredHighlight == 'Spoke' && isBackend(gridBackends.gridCaret.stored, 'remote', '10')
    && gridBackends.gridCaret.footer == 'Peer' && gridBackends.gridCaret.label == 'Grid Peer'
    && isBackend(gridBackends.gridCaret.single, 'remote', '10'), JSON.stringify(gridBackends.gridCaret));
check('an unavailable grid backend falls back to Auto with a warning and keeps its saved preference',
    gridBackends.unavailable.sent && !gridBackends.unavailable.pinned && gridBackends.unavailable.warning
    && gridBackends.unavailable.toast.includes('Auto') && isBackend(gridBackends.preference.backend, 'remote', '9')
    && isBackend(gridBackends.preference.stored, 'remote', '9'), JSON.stringify(gridBackends.unavailable));
check('a prepared control image keeps its own backend pin',
    gridBackends.controlPinned.sent && `${gridBackends.controlPinned.pin}` == '-555', JSON.stringify(gridBackends.controlPinned));

// Backend switches use a fake inventory and never send a server request.
const backendSwitches = await page.evaluate(() => {
    let request = window.genericRequest;
    let hasPermission = permissions.hasPermission;
    let fixtures = {
        hub: { id: 0, title: 'Local GPU', enabled: false, status: 'disabled' },
        spoke: { id: 7, title: 'Peer GPU', type: 'swarmswarmbackend', enabled: true, status: 'running', can_load_models: false },
        worker: { id: -1, parent: 7, enabled: true, status: 'running' }
    };
    let reads = 0;
    let toggles = [];
    let reply, reject;
    window.genericRequest = (route, args, success, depth, failure) => {
        if (route == 'ListBackends') {
            reads++;
            success(fixtures);
        }
        else if (route == 'ToggleBackend') {
            toggles.push(args);
            reply = success;
            reject = failure;
        }
        else {
            throw new Error(`Unexpected request: ${route}`);
        }
    };
    let control = name => __sheet().querySelector(`[role="switch"][aria-label="Enable ${name}"]`);
    let status = elem => elem.closest('.m-model-result').querySelector('.m-model-sub').textContent;
    let checked = elem => elem.getAttribute('aria-checked');
    try {
        mGrid.setActive(false);
        mCreate.openGenTargetSheet();
        let peer = () => control('Peer GPU');
        let hub = () => control('Local GPU (hub)');
        let before = { peer: checked(peer()), hub: checked(hub()), count: __sheet().querySelectorAll('[role="switch"]').length,
            width: peer().offsetWidth, height: peer().offsetHeight, right: peer().offsetLeft >= peer().previousElementSibling.offsetLeft
                + peer().previousElementSibling.offsetWidth };
        peer().focus();
        peer().click();
        peer().click();
        let pending = { count: toggles.length, off: checked(peer()) == 'false', focused: document.activeElement == peer(),
            open: mCreate.genTargetButton.getAttribute('aria-expanded'), target: mState.genTarget.kind };
        delete fixtures.worker;
        Object.assign(fixtures.spoke, { enabled: false, status: 'disabled' });
        reply({ result: 'Success.' });
        let disabled = { checked: checked(peer()), status: status(peer()), available: !!mState.findBackendTarget({ kind: 'remote', parent: '7' }) };
        peer().click();
        reject('Settings are locked.');
        let refused = { checked: checked(peer()), error: mUI.errorBar().line.textContent };
        peer().click();
        Object.assign(fixtures.spoke, { enabled: true, status: 'loading' });
        reply({ result: 'Success.' });
        let enabled = { checked: checked(peer()), status: status(peer()) };
        permissions.hasPermission = permission => permission != 'toggle_backends';
        mCreate.renderGenTargetRows();
        peer().click();
        return { before, pending, disabled, refused, enabled, toggles, reads };
    }
    finally {
        __sheet().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        window.genericRequest = request;
        permissions.hasPermission = hasPermission;
        mUI.clearError();
        mGrid.setActive(true);
    }
});
check('configured backends get right-side switches with 44px targets, and Automatic has none',
    backendSwitches.before.peer == 'true' && backendSwitches.before.hub == 'false'
    && backendSwitches.before.count == 2 && backendSwitches.before.right
    && backendSwitches.before.width >= 44 && backendSwitches.before.height >= 44);
check('toggling a usable spoke keeps the sheet, keyboard focus and generation target, and sends once',
    backendSwitches.pending.count == 1 && backendSwitches.pending.off && backendSwitches.pending.focused
    && backendSwitches.pending.open == 'true' && backendSwitches.pending.target == 'local');
check('the parent ID controls the spoke, refreshes visibility and availability, and permission gates requests',
    JSON.stringify(backendSwitches.toggles) == '[{"backend_id":7,"enabled":false},{"backend_id":7,"enabled":true},{"backend_id":7,"enabled":true}]'
    && backendSwitches.reads == 3 && backendSwitches.disabled.checked == 'false' && backendSwitches.disabled.status == 'disabled'
    && !backendSwitches.disabled.available && backendSwitches.enabled.checked == 'true' && backendSwitches.enabled.status == 'loading');
check('a refused switch restores the state and uses the Simple error strip',
    backendSwitches.refused.checked == 'false' && backendSwitches.refused.error == 'Settings are locked.');

// Saved values come back after a reload, and a damaged entry cannot break the page.
const saved = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.selected = {};
    mGrid.open();
    let card = [...__sheet().querySelectorAll('.m-grid-card')]
        .find(c => c.querySelector('.m-grid-card-name').textContent == 'Steps');
    card.open = true;
    let quick = card.querySelector('.m-grid-quick-button');
    quick.click();
    let stored = JSON.parse(localStorage.getItem('m_client_grid_selected'));
    let loaded = MGrid.loadSelected();
    localStorage.setItem('m_client_grid_selected', '{not json');
    let damaged = MGrid.loadSelected();
    localStorage.setItem('m_client_grid_selected', JSON.stringify({ steps: ['8', 5], unknown: ['x'], cfgscale: 'no' }));
    let filtered = MGrid.loadSelected();
    return { stored, loaded, damaged, filtered, activeLoaded: MGrid.loadActive() };
});
check('axis picks are saved and reload, and Grid mode survives a reload',
    saved.stored.steps[0] == '4' && saved.loaded.steps[0] == '4' && saved.activeLoaded, JSON.stringify(saved));
check('a damaged or foreign saved entry is dropped safely',
    Object.keys(saved.damaged).length == 0 && JSON.stringify(saved.filtered) == '{"steps":["8"]}', JSON.stringify(saved));

await page.evaluate(() => {
    mGrid.setActive(false);
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
});
await modeSetup({ steps: ['20', '30'] });
await page.evaluate(() => mCreate.doGenerate());
await page.waitForFunction(() => window.__single > 0);
mode = await modeState();
check('Single mode still generates one batch', mode.button == 'Generate' && mode.target == 'Hub' && mode.single == 1 && !mode.grid, JSON.stringify(mode));

// ---- Sections start collapsed, remember what was left open, and Reset Params puts them back ----
await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    mGrid.reset();
});
const sectionStart = await page.evaluate(() => {
    mGrid.open();
    let cards = [...__sheet().querySelectorAll('.m-grid-card')];
    let allClosed = cards.every(card => !card.open);
    let chevron = cards[0].querySelector('.m-grid-card-chevron');
    let closed = getComputedStyle(chevron).transform;
    let steps = cards.find(card => card.querySelector('.m-grid-card-name').textContent == 'Steps');
    let cfg = cards.find(card => card.querySelector('.m-grid-card-name').textContent == 'CFG Scale');
    steps.querySelector('summary').click();
    let opened = getComputedStyle(steps.querySelector('.m-grid-card-chevron')).transform;
    steps.querySelector('summary').click();
    let closedAgain = !steps.open && !cfg.open && localStorage.getItem('m_client_grid_open') == null;
    steps.querySelector('summary').click();
    return {
        count: cards.length,
        chevrons: cards.filter(card => card.querySelector('.m-grid-card-chevron')).length,
        allClosed,
        stepsOpen: steps.open,
        cfgStillClosed: !cfg.open,
        markerHidden: getComputedStyle(steps.querySelector('summary'), '::marker').content,
        transformChanged: closed != opened && opened != 'none',
        closedAgain
    };
});
check('grid sections start collapsed, with a chevron on every header',
    sectionStart.count == axisNames.length && sectionStart.chevrons == axisNames.length && sectionStart.allClosed
    && (sectionStart.markerHidden == 'none' || sectionStart.markerHidden == '""' || sectionStart.markerHidden == ''),
    JSON.stringify(sectionStart));
check('a section header toggles only that section, and the chevron changes',
    sectionStart.stepsOpen && sectionStart.cfgStillClosed && sectionStart.transformChanged && sectionStart.closedAgain,
    JSON.stringify(sectionStart));

const sectionMemory = await page.evaluate(async () => {
    mGrid.sheetClose();
    await new Promise(resolve => setTimeout(resolve, 400));
    mGrid.open();
    let cards = [...__sheet().querySelectorAll('.m-grid-card')];
    let openOf = name => cards.find(card => card.querySelector('.m-grid-card-name').textContent == name).open;
    let stored = JSON.parse(localStorage.getItem('m_client_grid_open') || '{}');
    return { steps: openOf('Steps'), cfg: openOf('CFG Scale'), sampler: openOf('Sampler'), stored };
});
check('an opened section is remembered after the sheet is closed and opened again',
    sectionMemory.steps && !sectionMemory.cfg && !sectionMemory.sampler && sectionMemory.stored.steps == true
    && sectionMemory.stored.cfgscale == null, JSON.stringify(sectionMemory));

const gridReset = await page.evaluate(() => {
    localStorage.setItem('m_client_haptics', 'off');
    localStorage.setItem('m_client_img_sort', 'Name A-Z');
    localStorage.setItem('m_client_resolved_collapsed', '0');
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    mState.params.prompt = 'a cat';
    mState.params.filenameprefix = 'keep-prefix';
    mGrid.selected = { steps: ['20', '30'], promptreplace: ['cat', 'dog'], loras2: ['ill/style_a', 'ill/style_b'],
        loraweights2: ['0.5'], loraconfinement2: ['1'] };
    mGrid.saveSelected();
    localStorage.setItem('m_client_grid_rows', '3');
    localStorage.setItem('m_client_grid_composite', '1');
    localStorage.setItem('m_client_grid_random_seed', '1');
    mGrid.backend = { kind: 'local' };
    localStorage.setItem(MGrid.BackendKey, JSON.stringify(mGrid.backend));
    mGrid.setActive(true);
    mGrid.openSections = { steps: true, cfgscale: true };
    mGrid.setSectionOpen('steps', true);
    mGrid.setSectionOpen('cfgscale', true);
    mGrid.setSectionOpen('loras2', true);
    mGrid.setSectionOpen('loraweights2', true);
    mGrid.setSectionOpen('loraconfinement2', true);
    mCreate.renderGenTarget();
    let before = { button: mCreate.genButton.textContent, target: mCreate.genTargetLabel.textContent };
    mCreate.openGenTargetSheet();
    let modeBefore = [...__sheet().querySelectorAll('.m-gen-mode .m-seg-button')]
        .find(button => button.classList.contains('m-selected')).textContent;
    mState.resetParams();
    let sheet = mGrid.sheetContent;
    let cards = [...sheet.querySelectorAll('.m-grid-card')];
    let modeButtons = [...document.querySelectorAll('.m-gen-mode .m-seg-button')];
    return {
        before,
        modeBefore,
        prompt: mState.params.prompt,
        prefix: mState.params.filenameprefix,
        selected: mGrid.selected,
        active: mGrid.active,
        open: mGrid.openSections,
        storedSelected: localStorage.getItem('m_client_grid_selected'),
        storedMode: localStorage.getItem('m_client_grid_mode'),
        storedRows: localStorage.getItem('m_client_grid_rows'),
        storedComposite: localStorage.getItem('m_client_grid_composite'),
        storedSeed: localStorage.getItem('m_client_grid_random_seed'),
        storedOpen: localStorage.getItem('m_client_grid_open'),
        backend: mGrid.backend,
        storedBackend: localStorage.getItem(MGrid.BackendKey),
        selectedBackend: sheet.querySelector('select.m-grid-backend').selectedOptions[0].textContent,
        haptics: localStorage.getItem('m_client_haptics'),
        sort: localStorage.getItem('m_client_img_sort'),
        resolved: localStorage.getItem('m_client_resolved_collapsed'),
        loraSort: localStorage.getItem('models_LoRA_sort_by'),
        button: mCreate.genButton.textContent,
        target: mCreate.genTargetLabel.textContent,
        count: sheet.querySelector('.m-grid-count').textContent,
        runDisabled: sheet.querySelector('.m-grid-run').disabled,
        summariesOff: cards.every(card => card.querySelector('.m-grid-card-summary').textContent == 'off'),
        allCollapsed: cards.every(card => !card.open),
        rowsChooser: sheet.querySelectorAll('.m-grid-layout, .m-grid-layout-button').length,
        gridImage: [...sheet.querySelectorAll('button, .m-grid-layout-label')].some(el => el.textContent == 'Grid Image' || el.textContent == 'Rows'),
        seed: sheet.querySelector('.m-grid-seed-chip') ? sheet.querySelector('.m-grid-seed-chip').textContent : '',
        seedOn: sheet.querySelector('.m-grid-seed-chip') && sheet.querySelector('.m-grid-seed-chip').classList.contains('m-selected'),
        modeAfter: modeButtons.filter(button => button.classList.contains('m-selected')).map(button => button.textContent).join(',')
    };
});
check('resetParams clears grid axes, mode, rows, seed, backend and open sections from memory and storage',
    Object.keys(gridReset.selected).length == 0 && gridReset.active == false
    && Object.keys(gridReset.open).length == 0
    && gridReset.storedSelected == null && gridReset.storedMode == null
    && gridReset.storedRows == null && gridReset.storedComposite == null
    && gridReset.storedSeed == null && gridReset.storedOpen == null
    && isBackend(gridReset.backend, 'auto') && gridReset.storedBackend == null && gridReset.selectedBackend == 'Auto', JSON.stringify(gridReset));
check('resetParams leaves the filename prefix and non-grid client prefs',
    gridReset.prefix == 'keep-prefix' && gridReset.prompt == ''
    && gridReset.haptics == 'off' && gridReset.sort == 'Name A-Z'
    && gridReset.resolved == '0' && gridReset.loraSort == 'Name', JSON.stringify(gridReset));
check('an open grid sheet and the Generate button return to the empty Single defaults',
    gridReset.before.button == 'Run Grid (8)' && gridReset.before.target == 'Grid Hub'
    && gridReset.button == 'Generate' && gridReset.target == 'Hub'
    && gridReset.count == 'No axes selected.' && gridReset.runDisabled
    && gridReset.summariesOff && gridReset.allCollapsed
    && gridReset.rowsChooser == 0 && gridReset.gridImage == false
    && gridReset.seed == 'Random Seed' && gridReset.seedOn == false, JSON.stringify(gridReset));
check('an open Generate-on sheet returns to Single',
    gridReset.modeBefore == 'Grid' && gridReset.modeAfter == 'Single', JSON.stringify(gridReset));

const resetButton = await page.evaluate(() => {
    mGrid.selected = { cfgscale: ['1', '2'] };
    mGrid.saveSelected();
    mGrid.setActive(true);
    localStorage.setItem('m_client_grid_rows', '2');
    localStorage.setItem('m_client_grid_composite', '1');
    mGrid.setSectionOpen('sampler', true);
    mState.params.filenameprefix = 'keep-prefix';
    let seen = '';
    let original = window.confirm;
    window.confirm = message => { seen = message; return true; };
    mCreate.resetButton.click();
    window.confirm = original;
    return {
        seen,
        active: mGrid.active,
        selected: mGrid.selected,
        storedRows: localStorage.getItem('m_client_grid_rows'),
        storedComposite: localStorage.getItem('m_client_grid_composite'),
        storedOpen: localStorage.getItem('m_client_grid_open'),
        prefix: mState.params.filenameprefix,
        button: mCreate.genButton.textContent
    };
});
check('the Reset Params button clears the same grid config',
    resetButton.seen.includes('grid') && resetButton.active == false
    && resetButton.storedRows == null && resetButton.storedComposite == null
    && Object.keys(resetButton.selected).length == 0 && resetButton.storedOpen == null
    && resetButton.prefix == 'keep-prefix' && resetButton.button == 'Generate', JSON.stringify(resetButton));

// ---- Enter in a value field adds like the Add button. Search fields are not value fields. ----
const enterAdd = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    mGrid.reset();
    mState.params.prompt = 'a cat';
    window.__grid = null;
    window.__single = 0;
    mGen.generate = (input, onSettled) => { window.__single++; onSettled(); };
    mGrid.open();
    let card = name => [...__sheet().querySelectorAll('.m-grid-card')]
        .find(item => item.querySelector('.m-grid-card-name').textContent == name);
    let enter = (input, patch) => {
        let event = new KeyboardEvent('keydown', {
            key: 'Enter', bubbles: true, cancelable: true,
            isComposing: !!(patch && patch.isComposing)
        });
        if (patch && patch.keyCode != null) {
            Object.defineProperty(event, 'keyCode', { configurable: true, get: () => patch.keyCode });
        }
        input.dispatchEvent(event);
        return { prevented: event.defaultPrevented, keyCode: event.keyCode };
    };
    let replace = card('Prompt Replace').querySelector('.m-grid-custom-input');
    replace.value = 'red || blue';
    let replaceEnter = enter(replace);
    let replaceValues = mGrid.valuesFor('promptreplace').join('|');
    let replaceCleared = replace.value;
    let steps = card('Steps').querySelector('.m-grid-custom-input');
    steps.value = '12, 18, 12';
    let stepsEnter = enter(steps);
    let stepsValues = mGrid.valuesFor('steps').join('|');
    steps.value = '12';
    enter(steps);
    let stepsDeduped = mGrid.valuesFor('steps').join('|');
    steps.value = '   ';
    let emptyEnter = enter(steps);
    let afterEmpty = mGrid.valuesFor('steps').join('|');
    let emptyLeft = steps.value;
    steps.value = '99';
    let composing = enter(steps, { isComposing: true });
    let afterComposing = mGrid.valuesFor('steps').join('|');
    let ime = enter(steps, { keyCode: 229 });
    let afterIme = mGrid.valuesFor('steps').join('|');
    let search = card('LoRAs').querySelector('.m-grid-search');
    search.value = 'style_a';
    let searchEnter = enter(search);
    return {
        replaceEnter, replaceValues, replaceCleared,
        stepsEnter, stepsValues, stepsDeduped,
        emptyEnter, afterEmpty, emptyLeft,
        composing, afterComposing, ime, afterIme,
        searchEnter,
        loras: mGrid.valuesFor('loras').join('|'),
        searchValue: search.value,
        runs: window.__grid,
        single: window.__single
    };
});
check('Enter in Prompt Replace adds like Add, including a || list',
    enterAdd.replaceValues == 'red|blue' && enterAdd.replaceCleared == '' && enterAdd.replaceEnter.prevented,
    JSON.stringify(enterAdd));
check('Enter in another axis adds a comma list, trimmed and de-duplicated',
    enterAdd.stepsValues == '12|18' && enterAdd.stepsDeduped == '12|18' && enterAdd.stepsEnter.prevented,
    JSON.stringify(enterAdd));
check('empty Enter adds nothing and still does not submit',
    enterAdd.afterEmpty == '12|18' && enterAdd.emptyLeft.trim() == '' && enterAdd.emptyEnter.prevented
    && enterAdd.runs == null && enterAdd.single == 0, JSON.stringify(enterAdd));
check('IME composition and keyCode 229 do not add',
    enterAdd.afterComposing == '12|18' && enterAdd.afterIme == '12|18'
    && enterAdd.composing.prevented == false && enterAdd.ime.prevented == false
    && enterAdd.ime.keyCode == 229, JSON.stringify(enterAdd));
check('Enter in a LoRA or Preset search does not add the search text',
    enterAdd.loras == '' && enterAdd.searchEnter.prevented == false, JSON.stringify(enterAdd));

// ---- One-cell axes are base params. More than three varying axes still runs, as Just Images. ----
const folded = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mState.params['prompt'] = 'a cat';
    mState.setLoras([]);
    mGrid.selected = {
        preset: ['a/one', 'a/two', 'a/three', 'a/four', 'a/five'],
        loras: ['ill/style_a', 'ill/style_b'],
        loraweights: ['1'],
        loraconfinement: ['0'],
        promptreplace: ['cat', 'dog', 'wolf', 'fox', 'bird', 'fish', 'frog']
    };
    window.__grid = null;
    mGrid.open();
    let run = __sheet().querySelector('.m-grid-run');
    let count = __sheet().querySelector('.m-grid-count').textContent;
    run.click();
    let payload = window.__grid;
    let modes = payload.axes.map(a => a.mode).sort();
    let weights = MState.toList(payload.base.loraweights);
    let confs = MState.toList(payload.base.lorasectionconfinement);
    return {
        disabled: run.disabled,
        count,
        modes,
        weights: weights[weights.length - 1],
        section: confs[confs.length - 1],
        outputType: payload.opts && payload.opts.outputType,
        rows: payload.opts && payload.opts.rows,
        loraVals: payload.axes.find(a => a.mode == 'loras').vals
    };
});
check('five presets, two LoRAs and seven replacements count as 70, and the one-value LoRA axes do not',
    !folded.disabled && folded.count == '70 images, no combined grid image' && folded.modes.join(',') == 'gridgenpresets,gridgenpromptreplace,loras',
    JSON.stringify(folded));
check('that run sends Just Images with no row count, and the one strength and section are on the base LoRA list',
    folded.outputType == 'Just Images' && !(folded.rows > 0) && folded.weights == '1' && folded.section == '0'
    && folded.loraVals == 'ill/style_a||ill/style_b',
    JSON.stringify(folded));

const justImages = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mState.params['prompt'] = 'a cat';
    mGrid.selected = {
        preset: ['a/one', 'a/two'],
        loras: ['ill/style_a', 'ill/style_b'],
        steps: ['20', '30'],
        sampler: ['euler', 'er_sde']
    };
    window.__grid = null;
    mGrid.open();
    let count = __sheet().querySelector('.m-grid-count').textContent;
    let run = __sheet().querySelector('.m-grid-run');
    run.click();
    return {
        disabled: run.disabled,
        count,
        modes: window.__grid.axes.map(a => a.mode).sort(),
        outputType: window.__grid.opts && window.__grid.opts.outputType,
        rows: window.__grid.opts && window.__grid.opts.rows
    };
});
check('four varying axes still start, as Just Images, and the count says there is no combined image',
    !justImages.disabled && justImages.modes.length == 4 && justImages.outputType == 'Just Images'
    && !(justImages.rows > 0)
    && justImages.count == '16 images, no combined grid image',
    JSON.stringify(justImages));

const wiredOutput = await page.evaluate(() => {
    let sent = [];
    let previous = mGen.openGenerationSocket;
    mGen.openGenerationSocket = (route, data) => { sent.push({ route, outputType: data.outputType, axes: data.gridAxes.length }); };
    window.__realRunGrid({ prompt: 'a cat' }, [
        { mode: 'steps', vals: '20,30' },
        { mode: 'cfgscale', vals: '1,2' },
        { mode: 'sampler', vals: 'euler,er_sde' }
    ], { outputType: 'Grid Image' });
    window.__realRunGrid({ prompt: 'a cat' }, [
        { mode: 'steps', vals: '20,30' },
        { mode: 'cfgscale', vals: '1,2' },
        { mode: 'sampler', vals: 'euler,er_sde' },
        { mode: 'scheduler', vals: 'normal,karras' }
    ], { outputType: 'Just Images' });
    window.__realRunGrid({ prompt: 'a cat' }, [{ mode: 'steps', vals: '20,30' }], {});
    mGen.openGenerationSocket = previous;
    return sent;
});
check('runGrid sends Grid Image, Just Images, or Grid Image when the caller omits it',
    wiredOutput.length == 3
    && wiredOutput[0].outputType == 'Grid Image' && wiredOutput[0].axes == 3
    && wiredOutput[1].outputType == 'Just Images' && wiredOutput[1].axes == 4
    && wiredOutput[2].outputType == 'Grid Image' && wiredOutput[2].route == 'GridGenRun',
    JSON.stringify(wiredOutput));

// ---- Quick-pick buttons share one width. Name rows and chips do not have to. ----
const quickWidths = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.selected = {};
    mGrid.open();
    return ['LoRA Strength', 'LoRA 2 Strength'].map(label => {
        let card = __gridCard(label);
        card.open = true;
        let buttons = [...card.querySelectorAll('.m-grid-quick-button')];
        let widths = buttons.map(button => button.getBoundingClientRect().width);
        let span = Math.max(...widths) - Math.min(...widths);
        return { widths, span, values: buttons.map(button => button.textContent) };
    });
});
check('both LoRA Strength cards offer the same quick-pick values with equal button widths',
    quickWidths.every(row => row.values.join() == '0.25,0.4,0.5,0.7,0.8,1,1.25,1.5'
        && row.span <= 1 && row.widths.every(width => width > 20)),
    JSON.stringify(quickWidths));

// ---- A mouse hold opens the grid sheet. A short click still generates, once. ----
await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    mState.params['prompt'] = 'a cat';
    mGrid.selected = { steps: ['20', '30'] };
    mGrid.setActive(true);
    mCreate.renderGenTarget();
    window.__grid = null;
    window.__runs = 0;
    let orig = mGen.runGrid;
    mGen.runGrid = (base, axes, opts, onSettled) => {
        window.__runs++;
        orig(base, axes, opts, onSettled);
    };
    // Dispatched on the button. A real mouse press in this harness lands on the page body: the preview
    // sits on top of the scrolled Generate row, so elementFromPoint never sees the button.
    let button = document.querySelector('.m-gen-split .m-generate-button');
    window.__pointer = (type, dx) => {
        button.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, composed: true,
            pointerId: 1, pointerType: 'mouse', isPrimary: true,
            button: 0, buttons: type == 'pointerup' || type == 'pointercancel' ? 0 : 1,
            clientX: 20 + (dx || 0), clientY: 20
        }));
    };
});
await page.evaluate(() => window.__pointer('pointerdown'));
await page.waitForTimeout(80);
await page.evaluate(() => window.__pointer('pointerup'));
const shortPress = await page.evaluate(() => ({
    runs: window.__runs,
    sheet: !!document.querySelector('.m-grid-sheet'),
    axes: window.__grid && window.__grid.axes && window.__grid.axes[0] && window.__grid.axes[0].vals
}));
check('a short mouse click runs the saved grid once and does not open the sheet',
    shortPress.runs == 1 && !shortPress.sheet && shortPress.axes == '20,30', JSON.stringify(shortPress));

await page.evaluate(() => {
    window.__grid = null;
    window.__runs = 0;
    window.__pointer('pointerdown');
});
await page.waitForFunction(() => !!document.querySelector('.m-grid-card'));
await page.evaluate(() => window.__pointer('pointerup'));
await page.waitForTimeout(100);
const heldPress = await page.evaluate(() => ({
    runs: window.__runs,
    sheet: !!document.querySelector('.m-grid-card'),
    grid: window.__grid
}));
check('holding the mouse on Generate for about 600ms opens the grid sheet and does not run',
    heldPress.runs == 0 && heldPress.sheet && heldPress.grid == null, JSON.stringify(heldPress));

await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    window.__grid = null;
    window.__runs = 0;
    window.__pointer('pointerdown');
    window.__pointer('pointermove', 40);
});
await page.waitForTimeout(700);
await page.evaluate(() => window.__pointer('pointerup', 40));
const slidPress = await page.evaluate(() => ({
    runs: window.__runs,
    sheet: !!document.querySelector('.m-grid-sheet')
}));
check('a mouse press that slides off Generate does not open the sheet or run',
    slidPress.runs == 0 && !slidPress.sheet, JSON.stringify(slidPress));

await page.evaluate(() => document.querySelector('.m-gen-target').click());
const caretOpened = await page.evaluate(() => ({
    modes: [...document.querySelectorAll('.m-gen-mode .m-seg-button')].map(button => button.textContent).join(','),
    runs: window.__runs
}));
check('the target caret still opens its own sheet and does not run the grid',
    caretOpened.modes == 'Single,Grid' && caretOpened.runs == 0, JSON.stringify(caretOpened));

// ---- The search keyboard stays up through a pick, and goes when the list is scrolled ----
// A real mouse click, not element.click(): only a real press moves focus to the tapped button.
for (const [name, listClass, key] of [
    ['LoRAs', '.m-grid-lora-options', 'loras'],
    ['LoRAs 2', '.m-grid-lora-options', 'loras2'],
    ['Preset', '.m-grid-preset-options', 'preset']
]) {
    await gridState({});
    const target = await page.evaluate(async ({ name, listClass }) => {
        let card = [...__sheet().querySelectorAll('.m-grid-card')]
            .find(c => c.querySelector('.m-grid-card-name').textContent == name);
        card.open = true;
        await new Promise(resolve => setTimeout(resolve, 350));
        let list = card.querySelector(listClass);
        list.style.maxHeight = '120px';
        card.scrollIntoView();
        let rect = list.querySelector('.m-grid-option').getBoundingClientRect();
        window.__search = card.querySelector('.m-grid-search');
        window.__list = list;
        window.__search.focus();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, { name, listClass });
    await page.mouse.click(target.x, target.y);
    const afterPick = await page.evaluate(key => ({ focused: document.activeElement == window.__search, picked: mGrid.valuesFor(key).length }), key);
    check(`picking from ${name} keeps the search field focused`, afterPick.focused && afterPick.picked == 1, JSON.stringify(afterPick));
    const afterScroll = await page.evaluate(async () => {
        let focusedBefore = document.activeElement == window.__search;
        window.__list.scrollTop = 30;
        await new Promise(resolve => setTimeout(resolve, 100));
        return { focusedBefore, focused: document.activeElement == window.__search, top: window.__list.scrollTop };
    });
    check(`scrolling the ${name} list closes the keyboard`, afterScroll.focusedBefore && afterScroll.top > 0 && !afterScroll.focused, JSON.stringify(afterScroll));
}

// ---- Load a Classic config, save a private copy, then switch to history. ----
let configs = await page.evaluate(() => {
    let request = window.genericRequest, direct = window.getJsonDirect, prompt = window.prompt;
    let result = {};
    let axes = {
        gridgenpresets: 'Soft||Bold', loras: 'one,two||three', loraweights: '0.5,1', lorasectionconfinement: '5',
        loras2: 'four', 'loras 2 strength': '0.3,0.7', lorasectionconfinement2: '1',
        gridgenpromptreplace: 'cat=cat||cat=dog', steps: '10,20', model: 'alpha,beta'
    };
    let fixture = {
        output_folder_name: 'trial', output_type: 'Grid Image',
        checkboxes: { 'grid-gen-opt-random-seed-per-gen': true, 'grid-gen-opt-weight-order': false },
        axes: Object.entries(axes).map(([mode, values]) => ({ mode, values }))
    };
    window.genericRequest = (route, args, callback, depth, onError) => {
        if (route == 'GridGenListData') {
            callback({ data: ['Trial', 'Missing'], history: ['Earlier'] });
        }
        else if (route == 'GridGenGetData') {
            if (args.gridName == 'Missing') {
                onError('Missing grid');
                return;
            }
            result.loaded = args.gridName;
            callback({ data: fixture });
        }
        else if (route == 'GridGenSaveData') {
            result.saved = args;
            callback({ success: true });
        }
        else {
            request(route, args, callback, depth, onError);
        }
    };
    window.prompt = () => 'Copy';
    window.getJsonDirect = (url, callback) => {
        result.url = url;
        callback(200, { ...fixture, axes: [{ mode: 'steps', values: '4,8' }] });
    };
    mGrid.selected = { cfgscale: ['2', '3'] };
    mGrid.open();
    let load = () => __sheet().querySelector('.m-grid-load');
    let choose = value => {
        let select = load();
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    result.options = [...load().options].map(option => [option.value, option.textContent]);
    let box = load().getBoundingClientRect();
    let save = __sheet().querySelector('.m-grid-save').getBoundingClientRect();
    result.fits = box.width > 0 && Math.abs(box.width - save.width) < 1 && Math.abs(box.height - save.height) < 1
        && __sheet().scrollWidth <= __sheet().clientWidth;
    choose('Trial');
    result.selected = structuredClone(mGrid.selected);
    result.total = mGrid.totalImages();
    result.skipped = __sheet().querySelector('.m-grid-count').textContent;
    result.summary = __gridCard('Steps').querySelector('.m-grid-card-summary').textContent;
    result.seed = MGrid.loadRandomSeed() && __sheet().querySelector('.m-grid-seed-chip').getAttribute('aria-pressed') == 'true';
    __sheet().querySelector('.m-grid-save').click();
    choose('history/Earlier');
    result.count = __sheet().querySelector('.m-grid-count').textContent;
    result.history = JSON.stringify(mGrid.selected);
    choose('Missing');
    result.kept = JSON.stringify(mGrid.selected) == result.history;
    let socket = mGen.openGenerationSocket;
    mGen.openGenerationSocket = (route, data) => {
        result.output = [route, data.outputFolderName, data.outputType, data.randomSeedPerGen];
    };
    new MGrid().run(() => {});
    window.__realRunGrid(window.__grid.base, window.__grid.axes, window.__grid.opts);
    mGen.openGenerationSocket = socket;
    window.genericRequest = request;
    window.getJsonDirect = direct;
    window.prompt = prompt;
    mGrid.reset();
    return result;
});
check('Load and Save fit the phone sheet at equal size and list saved grids and history',
    configs.fits && configs.options[0][1] == 'Load' && configs.options[1][0] == 'Trial'
    && configs.options.some(([value, label]) => value == 'history/Earlier' && label == 'History - Earlier'),
    JSON.stringify(configs.options));
let picks = configs.selected;
check('loading replaces stale picks, keeps LoRA stacks and controls separate, and expands Prompt Replace',
    configs.loaded == 'Trial' && !picks.cfgscale && !picks.model && picks.preset.join() == 'Soft,Bold'
    && picks.loras.join('|') == 'one,two|three' && picks.loraweights.join() == '0.5,1' && picks.loraconfinement.join() == '5'
    && picks.loras2.join() == 'four' && picks.loraweights2.join() == '0.3,0.7' && picks.loraconfinement2.join() == '1'
    && picks.promptreplace.join() == 'cat,dog' && picks.steps.join() == '10,20', JSON.stringify(picks));
check('loading refreshes the count, summary and stored Random Seed and names the skipped mode',
    configs.total == 64 && configs.summary == '2: 10, 20' && configs.seed && configs.skipped.includes('model'),
    JSON.stringify(configs));
let copy = configs.saved.data;
let savedAxes = Object.fromEntries(copy.axes.map(axis => [axis.mode, axis.values]));
check('a private Classic copy retains output settings, virtual axis IDs, separators and pinned sections',
    configs.saved.gridName == 'Copy' && configs.saved.isPublic === false && copy.output_folder_name == 'trial'
    && copy.output_type == 'Grid Image' && copy.checkboxes['grid-gen-opt-random-seed-per-gen'] === true
    && copy.checkboxes['grid-gen-opt-weight-order'] === false && copy.axes.length == 9
    && savedAxes.gridgenpresets == 'Soft||Bold' && savedAxes.steps == '10,20'
    && savedAxes.loras == 'one,two||three' && savedAxes.loraweights == '0.5,1' && savedAxes.lorasectionconfinement == '5'
    && savedAxes.loras2 == 'four' && savedAxes.loraweights2 == '0.3,0.7' && savedAxes.lorasectionconfinement2 == '1'
    && savedAxes.gridgenpromptreplace == 'cat=cat||cat=dog', JSON.stringify(configs.saved));
check('history loads from the image output prefix and a failed load keeps those picks',
    configs.url == 'View/local/Grids/Earlier/swarm_save_config.json'
    && configs.count.includes('2 images, no combined grid image') && configs.history == '{"steps":["4","8"]}' && configs.kept, configs.history);
check('a reloaded grid sends Just Images with the saved folder and Random Seed',
    configs.output.join() == 'GridGenRun,trial,Just Images,true', JSON.stringify(configs.output));

// ---- Random Seed is one chip. The grid sheet is taller and can drag to full screen. ----
const randomSeed = await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    mGrid.reset();
    mState.params.prompt = 'a cat';
    mGrid.selected = { steps: ['20', '30'], cfgscale: ['1', '2'] };
    mGrid.saveSelected();
    mGrid.open();
    let chip = () => __sheet().querySelector('.m-grid-seed-chip');
    let read = () => ({
        label: chip().textContent,
        pressed: chip().getAttribute('aria-pressed'),
        selected: chip().classList.contains('m-selected'),
        stored: localStorage.getItem('m_client_grid_random_seed'),
        layoutLabels: [...__sheet().querySelectorAll('.m-grid-layout-label')].map(el => el.textContent)
    });
    let reopen = () => {
        for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
            elem.remove();
        }
        mGrid.sheetContent = null;
        mGrid.sheetClose = null;
        mGrid.open();
    };
    let initial = read();
    window.__grid = null;
    __sheet().querySelector('.m-grid-run').click();
    let offFlag = window.__grid && window.__grid.opts && window.__grid.opts.randomSeedPerGen;
    reopen();
    chip().click();
    let on = read();
    window.__grid = null;
    __sheet().querySelector('.m-grid-run').click();
    let onFlag = window.__grid && window.__grid.opts && window.__grid.opts.randomSeedPerGen;
    reopen();
    let persisted = read();
    chip().click();
    let offAgain = read();
    window.__grid = null;
    __sheet().querySelector('.m-grid-run').click();
    let offAgainFlag = window.__grid && window.__grid.opts && window.__grid.opts.randomSeedPerGen;
    reopen();
    mState.resetParams();
    let reset = read();
    let sent = [];
    let previous = mGen.openGenerationSocket;
    mGen.openGenerationSocket = (route, data) => {
        sent.push({ route, flag: data.randomSeedPerGen, outputType: data.outputType });
    };
    window.__realRunGrid({ prompt: 'a cat' }, [{ mode: 'steps', vals: '20,30' }], { randomSeedPerGen: true });
    window.__realRunGrid({ prompt: 'a cat' }, [{ mode: 'steps', vals: '20,30' }], { randomSeedPerGen: false });
    window.__realRunGrid({ prompt: 'a cat' }, [{ mode: 'steps', vals: '20,30' }], {});
    mGen.openGenerationSocket = previous;
    mGrid.reset();
    return { initial, offFlag, on, onFlag, persisted, offAgain, offAgainFlag, reset, sent };
});
check('Random Seed is one chip and defaults to off',
    randomSeed.initial.label == 'Random Seed' && randomSeed.initial.pressed == 'false'
    && randomSeed.initial.selected == false && randomSeed.initial.stored == null
    && randomSeed.initial.layoutLabels.length == 0 && randomSeed.offFlag == false,
    JSON.stringify(randomSeed.initial));
check('turning Random Seed on persists and the run asks for it',
    randomSeed.on.label == 'Random Seed' && randomSeed.on.pressed == 'true' && randomSeed.on.selected
    && randomSeed.on.stored == '1' && randomSeed.onFlag == true
    && randomSeed.persisted.selected && randomSeed.persisted.stored == '1',
    JSON.stringify({ on: randomSeed.on, persisted: randomSeed.persisted, onFlag: randomSeed.onFlag }));
check('turning it off clears the stored key, and Reset Params returns to off',
    randomSeed.offAgain.selected == false && randomSeed.offAgain.pressed == 'false'
    && randomSeed.offAgain.stored == null && randomSeed.offAgainFlag == false
    && randomSeed.reset.label == 'Random Seed' && randomSeed.reset.selected == false
    && randomSeed.reset.stored == null,
    JSON.stringify({ offAgain: randomSeed.offAgain, reset: randomSeed.reset }));
check('runGrid sends randomSeedPerGen true only when on, and false when off or omitted',
    randomSeed.sent.length == 3
    && randomSeed.sent[0].route == 'GridGenRun' && randomSeed.sent[0].flag == true
    && randomSeed.sent[1].flag == false && randomSeed.sent[2].flag == false
    && randomSeed.sent[2].outputType == 'Grid Image',
    JSON.stringify(randomSeed.sent));

await page.evaluate(() => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    mGrid.reset();
    mState.params.prompt = 'a cat';
    mGrid.selected = { steps: ['20', '30'] };
    mGrid.open();
});
await page.waitForTimeout(350);
const midSize = await page.evaluate(() => {
    let sheet = document.querySelector('.m-sheet:has(.m-grid-sheet)');
    let box = sheet.getBoundingClientRect();
    return {
        height: box.height,
        view: window.innerHeight,
        full: sheet.classList.contains('m-sheet-full')
    };
});
check('the Grid Generate sheet opens taller than the 75dvh cap and is not already full screen',
    midSize.height > midSize.view * 0.75 + 8 && midSize.height < midSize.view - 16 && midSize.full == false,
    JSON.stringify(midSize));

const grip = page.locator('.m-sheet:has(.m-grid-sheet) .m-sheet-grip');
const gripBox = await grip.boundingBox();
const gripX = gripBox.x + gripBox.width / 2;
const gripY = gripBox.y + gripBox.height / 2;
await page.mouse.move(gripX, gripY);
await page.mouse.down();
await page.mouse.move(gripX, gripY - 140, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(50);
const fullSize = await page.evaluate(() => {
    let sheet = document.querySelector('.m-sheet:has(.m-grid-sheet)');
    let box = sheet.getBoundingClientRect();
    return { height: box.height, view: window.innerHeight, full: sheet.classList.contains('m-sheet-full'), open: !!sheet };
});
check('dragging the grip up reaches a full-screen detent',
    fullSize.open && fullSize.full && fullSize.height > midSize.height + 20
    && fullSize.height >= fullSize.view - 20 && fullSize.height <= fullSize.view,
    JSON.stringify({ mid: midSize, full: fullSize }));

const fullBox = await grip.boundingBox();
const fullX = fullBox.x + fullBox.width / 2;
const fullY = fullBox.y + fullBox.height / 2;
await page.mouse.move(fullX, fullY);
await page.mouse.down();
await page.mouse.move(fullX, fullY + 120, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(50);
const backMid = await page.evaluate(() => {
    let sheet = document.querySelector('.m-sheet:has(.m-grid-sheet)');
    return {
        open: !!sheet && sheet.classList.contains('m-open'),
        full: sheet.classList.contains('m-sheet-full'),
        height: sheet.getBoundingClientRect().height
    };
});
check('dragging down from full screen returns to the tall default and stays open',
    backMid.open && backMid.full == false && Math.abs(backMid.height - midSize.height) < 2,
    JSON.stringify({ mid: midSize.height, back: backMid }));

const touchDetent = await page.evaluate(() => {
    let grip = document.querySelector('.m-sheet:has(.m-grid-sheet) .m-sheet-grip');
    let rect = grip.getBoundingClientRect();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    let event = (type, clientY, buttons) => new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        pointerId: 7, pointerType: 'touch', isPrimary: true,
        button: 0, buttons, clientX: x, clientY
    });
    grip.dispatchEvent(event('pointerdown', y, 1));
    window.dispatchEvent(event('pointermove', y - 140, 1));
    window.dispatchEvent(event('pointerup', y - 140, 0));
    let sheet = document.querySelector('.m-sheet:has(.m-grid-sheet)');
    return { full: sheet.classList.contains('m-sheet-full'), height: sheet.getBoundingClientRect().height, open: !!sheet };
});
check('a touch drag up on the grip reaches the same full-screen detent',
    touchDetent.open && touchDetent.full && touchDetent.height > midSize.height + 20,
    JSON.stringify(touchDetent));

const plainSheet = await page.evaluate(async () => {
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mGrid.sheetContent = null;
    mGrid.sheetClose = null;
    let probe = mUI.el('div', 'm-plain-probe', 'plain sheet');
    probe.style.minHeight = '80px';
    mUI.openSheet(probe);
    let sheet = __sheet();
    // Snapshot before close(). getComputedStyle is live and goes blank once the sheet is removed.
    let maxHeight = getComputedStyle(sheet).maxHeight;
    let height = sheet.getBoundingClientRect().height;
    let view = window.innerHeight;
    sheet.querySelector('.m-sheet-grip').click();
    await new Promise(resolve => setTimeout(resolve, 300));
    let afterClick = document.querySelectorAll('.m-sheet').length;
    mUI.openSheet(mUI.el('div', 'm-plain-probe', 'plain again'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    let grip = __sheet().querySelector('.m-sheet-grip');
    let y = grip.getBoundingClientRect().top + 8;
    let touch = (type, clientY) => {
        let point = new Touch({ identifier: 1, target: grip, clientX: 40, clientY });
        let init = { bubbles: true, cancelable: true, changedTouches: [point] };
        if (type == 'touchend') {
            init.touches = [];
        }
        else {
            init.touches = [point];
        }
        grip.dispatchEvent(new TouchEvent(type, init));
    };
    touch('touchstart', y);
    touch('touchmove', y + 30);
    touch('touchend', y + 30);
    let stayed = document.querySelectorAll('.m-sheet.m-open').length;
    touch('touchstart', y);
    touch('touchend', y + 90);
    await new Promise(resolve => setTimeout(resolve, 300));
    return {
        hadGrid: !!document.querySelector('.m-grid-sheet'),
        maxHeight,
        height,
        view,
        afterClick,
        stayed,
        afterDrag: document.querySelectorAll('.m-sheet').length
    };
});
check('other sheets keep the 75dvh cap, click-to-close, and downward-touch dismiss',
    plainSheet.hadGrid == false
    && plainSheet.height < plainSheet.view * 0.75
    && Math.abs(parseFloat(plainSheet.maxHeight) - plainSheet.view * 0.75) < 2
    && plainSheet.afterClick == 0
    && plainSheet.stayed == 1
    && plainSheet.afterDrag == 0,
    JSON.stringify(plainSheet));

// ---- Live preview columns follow width and aspect, including a resize. ----
const previewMath = await page.evaluate(() => ({
    wide: MCreate.previewColumns(1100, 400, 2 / 3, 6, 4.8),
    narrow: MCreate.previewColumns(220, 400, 2 / 3, 6, 4.8),
    one: MCreate.previewColumns(1100, 400, 2 / 3, 1, 4.8),
    landscape: MCreate.previewColumns(1100, 400, 21 / 9, 6, 4.8)
}));
check('preview column math fits at least three portrait cells on a wide row, and fewer on a narrow one',
    previewMath.wide >= 3 && previewMath.narrow < previewMath.wide && previewMath.narrow >= 1
    && previewMath.one == 1 && previewMath.landscape < previewMath.wide,
    JSON.stringify(previewMath));

await page.evaluate(() => {
    mCreate.clearTiles();
    mCreate.currentRequest = null;
    mCreate.previewWrap.style.width = '1100px';
    mCreate.previewWrap.style.maxWidth = 'none';
    mCreate.previewWrap.style.setProperty('--m-preview-h', '400px');
    mState.params.aspectratio = '21:9';
    mState.params.sidelength = '1024';
    let pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    for (let i = 0; i < 6; i++) {
        mCreate.onFrame('progress', { request_id: 'preview-layout', batch_index: i, overall_percent: 0.2, preview: pixel });
    }
});
const previewWideLandscape = await page.evaluate(() => {
    let raw = mCreate.previewGrid.style.gridTemplateColumns;
    let match = /repeat\((\d+)/.exec(raw);
    return { columns: match ? parseInt(match[1], 10) : 0, raw, ratio: mCreate.previewAspectRatio() };
});
const portraitUrl = await page.evaluate(() => {
    let canvas = document.createElement('canvas');
    canvas.width = 20;
    canvas.height = 30;
    return canvas.toDataURL('image/png');
});
await page.evaluate(url => {
    mCreate.clearTiles();
    mCreate.currentRequest = null;
    for (let i = 0; i < 6; i++) {
        mCreate.onFrame('progress', { request_id: 'preview-portrait', batch_index: i, overall_percent: 0.2, preview: url });
    }
}, portraitUrl);
await page.waitForFunction(() => {
    let match = /repeat\((\d+)/.exec(mCreate.previewGrid.style.gridTemplateColumns);
    return match && parseInt(match[1], 10) >= 3;
});
const previewWidePortrait = await page.evaluate(() => {
    let raw = mCreate.previewGrid.style.gridTemplateColumns;
    let match = /repeat\((\d+)/.exec(raw);
    let img = mCreate.previewGrid.querySelector('img');
    return {
        columns: match ? parseInt(match[1], 10) : 0,
        raw,
        natural: img ? [img.naturalWidth, img.naturalHeight] : [0, 0]
    };
});
check('a wide preview with portrait cells uses at least three columns',
    previewWidePortrait.columns >= 3 && previewWidePortrait.columns > previewWideLandscape.columns,
    JSON.stringify({ landscape: previewWideLandscape, portrait: previewWidePortrait }));

await page.evaluate(() => { mCreate.previewWrap.style.width = '220px'; });
await page.waitForFunction(() => {
    let match = /repeat\((\d+)/.exec(mCreate.previewGrid.style.gridTemplateColumns);
    return match && parseInt(match[1], 10) < 3;
});
const previewNarrow = await page.evaluate(() => {
    let match = /repeat\((\d+)/.exec(mCreate.previewGrid.style.gridTemplateColumns);
    return match ? parseInt(match[1], 10) : 0;
});
check('a narrow preview uses fewer columns, and resizing the container is what updates them',
    previewNarrow >= 1 && previewNarrow < previewWidePortrait.columns, `${previewNarrow} vs ${previewWidePortrait.columns}`);

await page.evaluate(() => {
    mCreate.clearTiles();
    mCreate.currentRequest = null;
    mCreate.previewWrap.style.width = '1100px';
    mCreate.onFrame('progress', {
        request_id: 'preview-one', batch_index: 0, overall_percent: 0.2,
        preview: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    });
});
const previewOne = await page.evaluate(() => {
    let match = /repeat\((\d+)/.exec(mCreate.previewGrid.style.gridTemplateColumns);
    return {
        columns: match ? parseInt(match[1], 10) : 0,
        height: getComputedStyle(mCreate.previewGrid.querySelector('.m-preview-cell')).height,
        canvas: getComputedStyle(mCreate.previewGrid).height
    };
});
check('a single preview image stays one column',
    previewOne.columns == 1, JSON.stringify(previewOne));

await page.evaluate(() => {
    mCreate.previewWrap.style.width = '';
    mCreate.previewWrap.style.maxWidth = '';
    mCreate.previewWrap.style.removeProperty('--m-preview-h');
    mGrid.reset();
});

await browser.close();
const failed = results.filter(result => !result.pass).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed > 0 ? 1 : 0);
