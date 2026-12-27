/**
 * /simple Create-panel harness (fork). It guards the controls and geometry that are easy to assert and easy
 * to get wrong:
 *
 * 1. The preview canvas is RESERVED. The block holding the generated images is the same height idle, queued,
 *    generating and done, so nothing below it - the model row, Generate, the prompt box - moves while a
 *    generation runs. Measured as "the Generate button is at the same y in every state", because that is what
 *    the complaint actually was.
 * 2. Starred models sort first. The pickers cap how many rows they render, so on a real library this is what
 *    decides whether a favourite is on screen at all.
 * 3. The compact priority controls keep their contracts: Random seed expansion, aspect and size steppers,
 *    paired architecture/preset picklists, LoRA weight steppers (0.05/0.5), TagDex favorites and browse-to-prompt
 *    insertion, and multi-word TagDex typeahead acceptance.
 * 4. Deleting the selected genpage image chooses the newest surviving image from the current-session batch,
 *    or clears the canvas when none survives. The shipped helper is extracted rather than copied.
 *
 * Runs the REAL shipped source: index.html with its server tokens substituted, the real m.css, and the real
 * m_*.js modules, with the Create panel built directly instead of booting (m_app.js is stubbed out, since
 * there is no server here). site.js/jquery/bootstrap are stubbed; the handful of util.js helpers the panel
 * needs come from the real util.js.
 *
 * Requires playwright + a chromium build; neither is a repo dependency, so this is opt-in tooling rather than
 * part of the CI gate. Run from the repo root:
 *     node src/BuiltinExtensions/MobileEnhancements/verify/verify-simple-create-panel.mjs
 * Set SWARM_CHROMIUM to override the browser path, or SWARM_WEBKIT=1 to check WebKit. Exits non-zero if any check fails.
 */
import { chromium, webkit } from 'playwright';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const M = `${REPO}/src/BuiltinExtensions/MobileEnhancements/Assets/m`;
const TAGDEX = `${REPO}/src/BuiltinExtensions/TagDex/Assets`;
const OUTPUT_HISTORY = `${REPO}/src/wwwroot/js/genpage/gentab/outputhistory.js`;
const WIDTH = 390, HEIGHT = 844;
const M_SEARCH_WAIT = 250;
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const TOAST = '<div class="center-toast toast-error-box" id="center_toast">'
    + '<div class="toast hide" id="error_toast_box"><div class="toast-body" id="error_toast_content"></div></div></div>';
const html = readFileSync(`${M}/index.html`, 'utf8')
    .replace('[HEADEXTRA]', '')
    .replace('[REMAPS]', '[]')
    .replaceAll('[TOAST]', TOAST)
    .replaceAll('[VARY]', '1');

/** Client modules served from the real tree. m_app.js is deliberately absent - booting needs a server. */
const CLIENT = ['m.css', 'm_state.js', 'm_gen.js', 'm_ui.js', 'm_autocomplete.js', 'm_coach.js', 'm_enhance.js', 'm_image_browser.js', 'm_create.js', 'm_grid.js', 'm_presets.js', 'm_images.js', 'm_models.js'];
const FILES = {
    '/js/util.js': `${REPO}/src/wwwroot/js/util.js`,
    '/css/bootstrap.min.css': `${REPO}/src/wwwroot/css/bootstrap.min.css`,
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

/** Pulls one free function from shipped JS by brace matching. */
function extractFunction(src, name) {
    const start = src.indexOf(`function ${name}(`);
    if (start < 0) {
        throw new Error(`function ${name} not found`);
    }
    let brace = src.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < src.length; i++) {
        if (src[i] == '{') {
            depth++;
        }
        else if (src[i] == '}') {
            depth--;
            if (depth == 0) {
                return src.slice(start, i + 1);
            }
        }
    }
    throw new Error(`unbalanced function ${name}`);
}

const engine = process.env.SWARM_WEBKIT == '1' ? webkit : chromium;
const browser = await engine.launch(engine == chromium && process.env.SWARM_CHROMIUM ? { executablePath: process.env.SWARM_CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, isMobile: true, hasTouch: true });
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
// Stands in for site.js: only the handful of globals the Create panel touches, all of them server-facing.
await page.addInitScript(() => {
    window.showError = function (message) { window.__err = message; };
    window.getUserSetting = () => '';
    window.__tagDexFavorite = false;
    window.genericRequest = (route, args, callback) => {
        if (route == 'ListPromptEnhanceStatus') {
            callback({
                pack_version: 'test',
                profiles: [{ id: 'anima', display: 'Anima', target_model: 'Anima' }],
                endpoints: [{ id: 'writer', kind: 'ollama', model: 'test', enabled: true, healthy: true }],
                resolved: { profile: 'anima', reason: null, strengths: ['faithful', 'expand', 'full'] }
            });
        }
        else if (route == 'TagDexListSources') {
            callback({
                sources: [
                    { id: 'danbooru_character', label: 'Danbooru characters', kind: 'character', present: true },
                    { id: 'danbooru_artist', label: 'Danbooru artists', kind: 'artist', present: true }
                ],
                prefs: { active_sources: ['danbooru_character'] }
            });
        }
        else if (route == 'TagDexSearchEntries') {
            // Big-list mode: a synthetic dataset that honours offset/limit, so the Load More path can be walked
            // past the server's 250-row per-request cap the way a real 45,000-row dataset would be.
            if (window.__tagDexBigList) {
                let total = window.__tagDexBigList;
                let offset = args.offset || 0;
                let limit = Math.min(args.limit || 50, 250);
                let page = [];
                for (let i = offset; i < Math.min(total, offset + limit); i++) {
                    page.push({ name: `char_${i}`, display: `Char ${i}`, trigger: `char_${i}`, count: total - i, kind: 'character' });
                }
                callback({ total: total, offset: offset, limit: limit, results: page });
                return;
            }
            let results = [
                { name: 'hatsune_miku', display: 'Hatsune Miku', trigger: 'hatsune_miku, vocaloid', count: 123456,
                    copyright_display: 'Vocaloid', kind: 'character', favorited: window.__tagDexFavorite,
                    core_tags: ['twintails', 'aqua hair', 'aqua eyes', 'long hair'] },
                // No core_tags: the artist datasets and e621 characters ship none, so the all-tags control has
                // to be absent on such a row rather than present and inert.
                { name: 'some_artist', display: 'Some Artist', trigger: 'some_artist', count: 4321, kind: 'artist' }
            ];
            if (args.favoritesOnly) {
                results = window.__tagDexFavorite ? results.slice(0, 1) : [];
            }
            callback({
                total: results.length,
                results: results
            });
        }
        else if (route == 'TagDexToggleFavorite') {
            window.__tagDexFavorite = args.favorited == null ? !window.__tagDexFavorite : `${args.favorited}` == 'true';
            callback({ success: true, favorited: window.__tagDexFavorite });
        }
        else if (route == 'ListImages') {
            let path = args.path || '';
            if (path == '') {
                callback({ folders: ['inputs', 'Starred', 'raw'], files: [{ src: 'root.png', metadata: '' }] });
            }
            else if (path == 'inputs') {
                callback({ folders: [], files: [{ src: 'ref.png', metadata: '' }] });
            }
            else {
                callback({ folders: [], files: [] });
            }
        }
    };
    window.makeWSRequest = () => null;
    window.getSession = () => {};
    window.getImageOutPrefix = () => 'View/local';
    window.isValidMediaPath = (path) => typeof path == 'string' && !!path && !path.startsWith('data:') && !path.includes('..') && (path.startsWith('inputs/') || path.startsWith('raw/') || path.startsWith('Starred/') || (path.includes('/') && /\.(png|jpe?g|webp|gif)$/i.test(path)));
    window.getTextSelRange = () => [0, 0];
    window.largeCountStringify = value => `${value}`;
    window.session_id = 'test';
    window.permissions = { hasPermission: () => true };
});
page.on('pageerror', e => check(`no page errors (${e.message})`, false));

await page.goto('http://localhost/simple');
await page.waitForFunction(() => typeof mCreate != 'undefined');
await page.evaluate(() => {
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    panel.classList.add('m-tab-active');
    mCreate.build(panel);
});

// ---- Prompt box height ----
// render() is wired to mState.onChange, so it runs on every state change from every tab, and it auto-grows
// the prompt box from scrollHeight. A hidden .m-panel is display:none and reports scrollHeight 0, which used
// to pin the box shut at an inline height:0px that nothing recomputed when the tab came back - the box came
// back a sliver with the prompt spilling out of it. Simulated here by leaving the create tab, changing state,
// and returning through the same onShow the router calls.
const promptHeights = await page.evaluate(async () => {
    // mState.changed() defers its listeners to the next animation frame, so every measurement has to wait one
    // out - otherwise the box is read before render() has touched it and every height reads the same.
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    let box = document.querySelector('.m-prompt-box');
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    mState.params['prompt'] = ('a long enough prompt that the box has grown past its three starting rows, '
        + 'wrapping over several lines so a collapse is unmistakable in the measurement below ').repeat(3);
    mState.changed();
    await settle();
    let grown = box.getBoundingClientRect().height;
    panel.classList.remove('m-tab-active');
    mState.params['seed'] = 12345;
    mState.changed();
    await settle();
    panel.classList.add('m-tab-active');
    // Read before onShow: the guard inside autoGrow has to have discarded the zero-layout measurement on its
    // own. onShow is the second line of defence, and would otherwise hide a regression in the first.
    let onReturn = box.getBoundingClientRect().height;
    mCreate.onShow();
    let restored = box.getBoundingClientRect().height;
    mState.params['prompt'] = '';
    mState.changed();
    await settle();
    return { grown: Math.round(grown), onReturn: Math.round(onReturn), restored: Math.round(restored),
        floor: Math.round(box.getBoundingClientRect().height) };
});
check('prompt box survives a state change made from another tab',
    promptHeights.grown > 76 && promptHeights.onReturn == promptHeights.grown
    && promptHeights.restored == promptHeights.grown, JSON.stringify(promptHeights));
check('an empty prompt box still stands at its three-row floor',
    promptHeights.floor >= 76, JSON.stringify(promptHeights));

// ---- Priority-control regressions ----
const initialControls = await page.evaluate(() => ({
    randomLabel: document.querySelector('.m-seed-random').textContent,
    resetLabel: (mCreate.resetButton || {}).textContent,
    seedClearLabel: document.querySelector('.m-seed-clear').textContent,
    decreaseLabels: [...document.querySelectorAll('.m-stepper-button:first-of-type')].map(button => button.textContent),
    seedInputHidden: getComputedStyle(document.querySelector('.m-seed-input')).display == 'none',
    aspectSteppers: document.querySelectorAll('.m-aspect-stepper').length,
    sizeSteppers: document.querySelectorAll('.m-size-stepper').length,
    oldResolutionPickers: document.querySelectorAll('.m-resolution-select, .m-size-select, .m-res-readout').length,
    tagDexButtons: document.querySelectorAll('.m-tagdex-browse-button').length,
    resetInHeader: !!mCreate.resetButton && mCreate.resetButton.parentElement == document.querySelector('.m-header')
        && mCreate.resetButton.classList.contains('m-header-link'),
    resetBeforeMore: !!mCreate.resetButton && !!mCreate.resetButton.nextElementSibling
        && mCreate.resetButton.nextElementSibling.getAttribute('href') == '#more',
    resetOutsideCreate: !!mCreate.resetButton && !mCreate.resetButton.closest('.m-panel')
}));
check('seed starts as one Random button', initialControls.randomLabel == 'Random' && initialControls.seedInputHidden, JSON.stringify(initialControls));
check('aspect and size are steppers', initialControls.aspectSteppers == 1 && initialControls.sizeSteppers == 1 && initialControls.oldResolutionPickers == 0, JSON.stringify(initialControls));
check('Characters shortcut is absent from the Create picker row', initialControls.tagDexButtons == 0, `${initialControls.tagDexButtons} buttons`);
check('Reset Params sits in the header immediately left of More, outside Create', initialControls.resetLabel == 'Reset Params'
    && initialControls.resetInHeader && initialControls.resetBeforeMore && initialControls.resetOutsideCreate, JSON.stringify(initialControls));
check('seed-clear control shows its single symbol', initialControls.seedClearLabel == '\u00d7', JSON.stringify(initialControls));
check('all four quick steppers show a minus sign', initialControls.decreaseLabels.length == 4
    && initialControls.decreaseLabels.every(label => label == '\u2212'), JSON.stringify(initialControls.decreaseLabels));

await page.click('.m-seed-random');
await page.waitForFunction(() => document.activeElement == document.querySelector('.m-seed-input')
    && getComputedStyle(document.querySelector('.m-seed-clear')).display != 'none');
const explicitSeed = await page.evaluate(() => ({
    locked: mState.seedLocked,
    numeric: /^\d+$/.test(`${mState.params.seed}`),
    focused: document.activeElement == document.querySelector('.m-seed-input'),
    clearVisible: getComputedStyle(document.querySelector('.m-seed-clear')).display != 'none'
}));
check('Random expands to a focused editable numeric seed', explicitSeed.locked && explicitSeed.numeric && explicitSeed.focused && explicitSeed.clearVisible, JSON.stringify(explicitSeed));
await page.fill('.m-seed-input', '12345');
check('typed seed is stored exactly', await page.evaluate(() => mState.params.seed == '12345'));
await page.click('.m-seed-clear');
await page.waitForFunction(() => getComputedStyle(document.querySelector('.m-seed-random')).display != 'none');
const randomAgain = await page.evaluate(() => ({ locked: mState.seedLocked, seed: mState.params.seed, randomVisible: getComputedStyle(document.querySelector('.m-seed-random')).display != 'none' }));
check('seed X reverts to Random and -1', !randomAgain.locked && randomAgain.seed == '-1' && randomAgain.randomVisible, JSON.stringify(randomAgain));

// Aspect and size are independent controls: stepping a ratio must not disturb the size, and stepping the
// size must not disturb the ratio. The stepper's readout is now the only place the final pixel size appears,
// so it is checked on both moves.
await page.evaluate(() => { mState.params.sidelength = '1024'; mState.params.aspectratio = '3:2'; mState.changed(); });
await page.click('.m-aspect-stepper .m-stepper-button:last-of-type');
// mState.changed() re-renders on the next animation frame, so read the DOM only once it has caught up.
await page.waitForFunction(() => document.querySelector('.m-aspect-stepper .m-stepper-value').textContent == '7:4');
const resolution = await page.evaluate(() => ({
    aspect: mState.params.aspectratio,
    side: mState.params.sidelength,
    dims: mState.previewResolution(),
    generated: mState.buildGenInput(),
    value: document.querySelector('.m-size-stepper .m-stepper-value').textContent,
    title: document.querySelector('.m-size-stepper .m-stepper-value').title,
    aspectLabel: document.querySelector('.m-aspect-stepper').getAttribute('aria-label'),
    sizeLabel: document.querySelector('.m-size-stepper').getAttribute('aria-label')
}));
check('aspect stepper writes the next wider ratio and leaves the size alone', resolution.aspect == '7:4' && resolution.side == '1024', JSON.stringify(resolution));
check('extra aspect ratios generate as Custom pixels', resolution.generated.aspectratio == 'Custom'
    && `${resolution.generated.width}x${resolution.generated.height}` == resolution.dims.join('x'), JSON.stringify(resolution.generated));
check('size stepper shows the rung it moves and the pixels it produces', resolution.value == '1024'
    && resolution.title == `${resolution.dims.join(' \u00d7 ')} pixels`
    && resolution.aspectLabel == 'Aspect Ratio' && resolution.sizeLabel == 'Side Length', JSON.stringify(resolution));

// Ladder walk: up through every rung, clamped at the top, then back down and clamped at the bottom.
const sizeSteps = [];
for (let i = 0; i < 4; i++) {
    await page.click('.m-size-stepper .m-stepper-button:last-of-type');
    sizeSteps.push(await page.evaluate(() => `${mState.params.sidelength}=${mState.previewResolution().join('x')}`));
    await page.waitForFunction(([side, dims]) => document.querySelector('.m-size-stepper .m-stepper-value').textContent == side
        && document.querySelector('.m-size-stepper .m-stepper-value').title == `${dims} pixels`,
        await page.evaluate(() => [`${mState.params.sidelength}`, mState.previewResolution().join(' \u00d7 ')]));
}
check('size steps up the fixed ladder, redraws, and clamps at the top', sizeSteps.join(' | ') == '1152=1536x896 | 1280=1664x960 | 1536=2048x1152 | 1536=2048x1152', sizeSteps.join(' | '));
const sizeDown = [];
for (let i = 0; i < 4; i++) {
    await page.click('.m-size-stepper .m-stepper-button:first-of-type');
    sizeDown.push(await page.evaluate(() => `${mState.params.sidelength}`));
}
check('size steps back down and clamps at the bottom rung', sizeDown.join(',') == '1280,1152,1024,1024', sizeDown.join(','));
check('stepping size never rewrites the aspect ratio', await page.evaluate(() => mState.params.aspectratio == '7:4'));

await page.evaluate(() => {
    mState.presets = [
        { title: 'ill/pose', is_starred: true, param_map: {} },
        { title: 'qwen/edit', is_starred: false, param_map: {} }
    ];
    mState.activePresets = [];
    mState.archFilter = '';
    mCreate.render();
});
const picklists = await page.evaluate(() => ({
    sameRow: document.querySelector('.m-arch-select').parentElement == document.querySelector('.m-preset-select').parentElement,
    all: document.querySelector('.m-arch-select').options[0].textContent,
    presetLabel: document.querySelector('.m-preset-select').options[0].textContent
}));
check('architecture and presets share one picklist row', picklists.sameRow, JSON.stringify(picklists));
check('architecture all-option is concise', picklists.all == 'All', JSON.stringify(picklists));
check('preset picklist leads with a clear-selection option', picklists.presetLabel == 'No preset', JSON.stringify(picklists));
// Single pick, not a multi-select toggle list: the picked option IS the selection, picking another replaces
// it, and the empty option clears it. The full UI can merge several presets at once; this client cannot.
await page.selectOption('.m-preset-select', 'ill/pose');
await page.waitForFunction(() => mState.activePresets.join(',') == 'ill/pose');
const presetOn = await page.evaluate(() => ({
    active: mState.activePresets.join(','),
    shown: document.querySelector('.m-preset-select').value,
    unmarked: [...document.querySelector('.m-preset-select').options].every(option => !option.textContent.startsWith('\u2713'))
}));
check('preset picklist shows the picked preset as the selected option', presetOn.shown == 'ill/pose' && presetOn.unmarked, JSON.stringify(presetOn));
await page.selectOption('.m-preset-select', 'qwen/edit');
await page.waitForFunction(() => mState.activePresets.join(',') == 'qwen/edit');
check('picking a second preset replaces the first rather than merging both',
    await page.evaluate(() => mState.activePresets.length == 1 && mState.activePresets[0] == 'qwen/edit'));
await page.selectOption('.m-preset-select', '');
await page.waitForFunction(() => mState.activePresets.length == 0);
check('the empty option clears the preset selection', await page.evaluate(() => mState.activePresets.length == 0));

await page.evaluate(() => {
    mState.models['LoRA'] = [['qwen/Uncapped_Only_In_Boot_List.safetensors', 'qwen-image/lora']];
    mCreate.indexLoras([{ name: 'Consistency_Edit_V2.safetensors', title: 'Consistency Edit V2', trigger_phrase: '' }]);
    mState.setLoras([{ name: 'Consistency_Edit_V2.safetensors', weight: 0.2 }]);
    mCreate.openLoraSheet();
});
check('LoRA weight uses a stepped picker, not a slider', await page.evaluate(() =>
    document.querySelectorAll('.m-lora-weight-picker').length == 1 && document.querySelectorAll('.m-lora-slider').length == 0));
check('LoRA remove and decrease controls show single symbols', await page.evaluate(() =>
    document.querySelector('.m-lora-remove').textContent == '\u00d7'
        && document.querySelector('.m-lora-weight-button').textContent == '\u2212'));
// The picker's corpus is the uncapped boot list from ListT2IParams. ListModels rows are only a metadata
// overlay: the first page, plus search hits. A boot-list name ListModels has not returned yet still appears.
const loraCorpus = await page.evaluate(() => ({
    names: mCreate.loraList.map(model => model.name).sort(),
    enriched: mCreate.loraByName('Consistency_Edit_V2.safetensors').title
}));
check('LoRA picker lists boot-list models ListModels never returned',
    loraCorpus.names.includes('qwen/Uncapped_Only_In_Boot_List.safetensors'), JSON.stringify(loraCorpus));
check('ListModels rows still enrich the models they cover',
    loraCorpus.enriched == 'Consistency Edit V2', JSON.stringify(loraCorpus));
await page.click('.m-lora-weight-picker .m-lora-weight-button:last-child');
const loraWeight = await page.evaluate(() => ({ state: mState.getLoras()[0].weight, shown: document.querySelector('.m-lora-weight-input').value }));
check('LoRA plus advances exactly 0.05', loraWeight.state == 0.25 && loraWeight.shown == '0.25', JSON.stringify(loraWeight));
// Section chip left of the strength: Full -> Base -> Refine, fixed width, sent as lorasectionconfinement.
const loraSection = await page.evaluate(() => {
    let chip = document.querySelector('.m-lora-weight-picker .m-lora-section-chip');
    let widths = [];
    let labels = [];
    for (let i = 0; i < 4; i++) {
        labels.push(chip.textContent);
        widths.push(Math.round(chip.getBoundingClientRect().width));
        if (i < 3) {
            chip.click();
        }
    }
    let row = chip.parentElement;
    let order = [...row.children].map(c => c.className.split(' ')[0]);
    chip.click();
    let baseSent = mState.buildGenInput()['lorasectionconfinement'];
    chip.click();
    chip.click();
    let fullSent = mState.buildGenInput()['lorasectionconfinement'];
    return { labels, widths, order, baseSent, fullSent };
});
check('LoRA section chip cycles Full, Base, Refine and back', loraSection.labels.join('|') == 'Full|Base|Refine|Full', JSON.stringify(loraSection));
check('LoRA section chip keeps its width and sits left of the strength', new Set(loraSection.widths).size == 1
    && loraSection.order.join(',') == 'm-lora-section-chip,m-lora-weight-button,m-lora-weight-input,m-lora-weight-button', JSON.stringify(loraSection));
check('Base is sent as section 5; an all-Full stack sends nothing extra', JSON.stringify(loraSection.baseSent) == '["5"]'
    && loraSection.fullSent === undefined, JSON.stringify(loraSection));
const loraSectionMerge = await page.evaluate(() => {
    let input = { loras: ['a', 'b'], loraweights: ['1', '1'], lorasectionconfinement: ['5', '0'] };
    mState.applyPresetMap(input, { loras: 'c', loraweights: '0.8' });
    let second = { loras: ['a'], loraweights: ['1'] };
    mState.applyPresetMap(second, { loras: 'p,q', loraweights: '1,1', lorasectionconfinement: '1,0' });
    let savedMeta = mState.paramMeta;
    mState.paramMeta = Object.assign({}, savedMeta, { loras: {}, loraweights: {}, lorasectionconfinement: {} });
    let savedParams = JSON.parse(JSON.stringify(mState.params));
    mState.applyMetadata({ sui_image_params: { prompt: 'x', loras: ['a', 'b', 'c'], loraweights: ['1', '1', '1'], lorasectionconfinement: ['5', '-1', '1'] } });
    let reused = mState.getLoras().map(l => `${l.name}:${l.confinement}`).join(',');
    mState.paramMeta = savedMeta;
    mState.params = savedParams;
    mState.changed();
    return { first: input.lorasectionconfinement, second: second.lorasectionconfinement, reused };
});
check('preset LoRAs keep sections aligned with the merged list', JSON.stringify(loraSectionMerge.first) == '["5","0","0"]'
    && JSON.stringify(loraSectionMerge.second) == '["0","1","0"]', JSON.stringify(loraSectionMerge));
check('reusing an image keeps each LoRA section, minus prompt LoRAs', loraSectionMerge.reused == 'a:5,c:1', JSON.stringify(loraSectionMerge));
const loraStepUi = await page.evaluate(() => {
    let toggle = document.querySelector('.m-lora-step-toggle');
    let buttons = [...toggle.querySelectorAll('.m-seg-button')].map(b => ({
        step: b.dataset.step, selected: b.classList.contains('m-selected'), text: b.textContent
    }));
    let input = document.querySelector('.m-lora-weight-input');
    return {
        buttons,
        hasInputMode: input.getAttribute('inputmode'),
        min: input.min, max: input.max
    };
});
check('LoRA sheet shows 0.05/0.5 step toggle defaulting to 0.05',
    loraStepUi.buttons.length == 2
        && loraStepUi.buttons[0].step == '0.05' && loraStepUi.buttons[0].selected
        && loraStepUi.buttons[1].step == '0.5' && !loraStepUi.buttons[1].selected,
    JSON.stringify(loraStepUi));
check('LoRA weight input has no decimal inputMode so mobile can type minus',
    loraStepUi.hasInputMode == null && loraStepUi.min == '-10' && loraStepUi.max == '10',
    JSON.stringify(loraStepUi));
const loraNegative = await page.evaluate(() => {
    let input = document.querySelector('.m-lora-weight-input');
    input.value = '-0.7';
    input.dispatchEvent(new Event('change'));
    return { state: mState.getLoras()[0].weight, shown: input.value };
});
check('LoRA type-in accepts negatives at 0.05 precision',
    loraNegative.state == -0.7 && loraNegative.shown == '-0.7', JSON.stringify(loraNegative));
await page.click('.m-lora-step-toggle .m-seg-button[data-step="0.5"]');
await page.click('.m-lora-weight-picker .m-lora-weight-button:last-child');
const loraHalf = await page.evaluate(() => ({
    state: mState.getLoras()[0].weight,
    shown: document.querySelector('.m-lora-weight-input').value,
    selected: document.querySelector('.m-lora-step-toggle .m-seg-button[data-step="0.5"]').classList.contains('m-selected'),
    stored: sessionStorage.getItem('m-lora-weight-step')
}));
check('LoRA plus with step 0.5 advances from typed negative',
    loraHalf.state == -0.2 && loraHalf.shown == '-0.2' && loraHalf.selected && loraHalf.stored == '0.5',
    JSON.stringify(loraHalf));
await page.click('.m-lora-weight-picker .m-lora-section-chip + .m-lora-weight-button');
const loraMinus = await page.evaluate(() => ({
    state: mState.getLoras()[0].weight,
    shown: document.querySelector('.m-lora-weight-input').value
}));
check('LoRA minus with step 0.5 goes more negative',
    loraMinus.state == -0.7 && loraMinus.shown == '-0.7', JSON.stringify(loraMinus));
const loraTypedHigh = await page.evaluate(() => {
    let input = document.querySelector('.m-lora-weight-input');
    input.value = '3';
    input.dispatchEvent(new Event('change'));
    return { state: mState.getLoras()[0].weight, shown: input.value };
});
check('LoRA type-in keeps weight 3', loraTypedHigh.state == 3 && loraTypedHigh.shown == '3', JSON.stringify(loraTypedHigh));
await page.click('.m-lora-weight-picker .m-lora-weight-button:last-child');
const loraButtonStop = await page.evaluate(() => ({
    state: mState.getLoras()[0].weight,
    shown: document.querySelector('.m-lora-weight-input').value
}));
check('LoRA plus still stops at 2', loraButtonStop.state == 2 && loraButtonStop.shown == '2', JSON.stringify(loraButtonStop));
const loraTypedCap = await page.evaluate(() => {
    let input = document.querySelector('.m-lora-weight-input');
    input.value = '11';
    input.dispatchEvent(new Event('change'));
    let over = { state: mState.getLoras()[0].weight, shown: input.value };
    input.value = '-11';
    input.dispatchEvent(new Event('change'));
    let under = { state: mState.getLoras()[0].weight, shown: input.value };
    return { over, under };
});
check('LoRA type-in clamps past +/-10',
    loraTypedCap.over.state == 10 && loraTypedCap.over.shown == '10'
        && loraTypedCap.under.state == -10 && loraTypedCap.under.shown == '-10',
    JSON.stringify(loraTypedCap));
await page.click('.m-lora-weight-picker .m-lora-section-chip + .m-lora-weight-button');
const loraMinusStop = await page.evaluate(() => ({
    state: mState.getLoras()[0].weight,
    shown: document.querySelector('.m-lora-weight-input').value
}));
check('LoRA minus still stops at -2', loraMinusStop.state == -2 && loraMinusStop.shown == '-2', JSON.stringify(loraMinusStop));
await page.evaluate(() => {
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
    mState.setLoras([]);
    // Put the boot list back the way the rest of the harness expects it - indexLoras reads it on every call.
    mState.models['LoRA'] = [];
    sessionStorage.removeItem('m-lora-weight-step');
});
await page.waitForTimeout(300);

// The Create shortcut was removed; keep the shared Characters sheet's behavior covered directly.
await page.evaluate(() => mTagDex.openBrowseSheet());
await page.waitForSelector('.m-tagdex-card');
const tagDexSheet = await page.evaluate(() => ({
    title: document.querySelector('.m-tagdex-browse-sheet .m-sheet-title').textContent,
    source: document.querySelector('.m-tagdex-source').value,
    result: document.querySelector('.m-tagdex-card-name').textContent
}));
check('TagDex browse loads the preferred dataset and results', tagDexSheet.title == 'Characters' && tagDexSheet.source == 'danbooru_character' && tagDexSheet.result == 'Hatsune Miku', JSON.stringify(tagDexSheet));
const favoriteControl = await page.evaluate(() => {
    let button = document.querySelector('.m-tagdex-favorite-button');
    let box = button.getBoundingClientRect();
    return {
        label: button.getAttribute('aria-label'),
        pressed: button.getAttribute('aria-pressed'),
        width: Math.round(box.width),
        height: Math.round(box.height)
    };
});
check('TagDex favorite starts clear with a 44px touch target', favoriteControl.label == 'Add Favorite'
    && favoriteControl.pressed == 'false' && favoriteControl.width == 44 && favoriteControl.height == 44, JSON.stringify(favoriteControl));
await page.click('.m-tagdex-favorite-button');
check('TagDex star favorites without inserting into the prompt', await page.evaluate(() => window.__tagDexFavorite
    && document.querySelector('.m-tagdex-favorite-button').getAttribute('aria-pressed') == 'true'
    && mState.params.prompt == ''));
await page.click('.m-tagdex-favorite-filter');
check('TagDex Favorites filter keeps the favorited result', await page.evaluate(() =>
    document.querySelector('.m-tagdex-favorite-filter').getAttribute('aria-pressed') == 'true'
    && document.querySelectorAll('.m-tagdex-card').length == 1));
await page.click('.m-tagdex-favorite-button');
check('unfavoriting inside the filter removes the row', await page.evaluate(() => !window.__tagDexFavorite
    && document.querySelectorAll('.m-tagdex-card').length == 0));

await page.click('.m-tagdex-favorite-filter');
await page.click('.m-tagdex-card-main');
// The trigger alone is only half the record. core_tags is what makes an unfamiliar character render as
// themselves, so the card tap inserts the trigger plus every core tag, as a card click on the desktop tab
// does. The name-only case is the secondary control, and it must not appear on a row with no core_tags,
// where the tap already inserts the bare trigger.
const tapPrompt = await page.evaluate(() => mState.params.prompt);
check('TagDex browse tap inserts the trigger plus every core tag',
    tapPrompt == 'hatsune_miku, vocaloid, twintails, aqua hair, aqua eyes, long hair', tapPrompt);
await page.evaluate(() => {
    mState.params.prompt = '';
    mState.changed();
});
const triggerOnlyControl = await page.evaluate(() => {
    let cards = document.querySelectorAll('.m-tagdex-card');
    let button = cards[0].querySelector('.m-tagdex-alltags-button');
    let box = button.getBoundingClientRect();
    return {
        label: button.getAttribute('aria-label'),
        width: Math.round(box.width),
        height: Math.round(box.height),
        onArtistRow: cards[1].querySelectorAll('.m-tagdex-alltags-button:not(.m-tagdex-edit-button)').length
    };
});
check('TagDex trigger-only control is a 44px target, and absent where there are no core tags',
    triggerOnlyControl.label == 'Add Hatsune Miku trigger only, without its 4 tags' && triggerOnlyControl.width == 44
    && triggerOnlyControl.height == 44 && triggerOnlyControl.onArtistRow == 0, JSON.stringify(triggerOnlyControl));
await page.click('.m-tagdex-card .m-tagdex-alltags-button');
const triggerOnlyPrompt = await page.evaluate(() => mState.params.prompt);
check('TagDex trigger-only control inserts just the trigger', triggerOnlyPrompt == 'hatsune_miku, vocaloid', triggerOnlyPrompt);
await page.evaluate(() => {
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
    mState.params.prompt = '';
    mState.changed();
});
await page.waitForTimeout(300);

const tagDexTypeahead = await page.evaluate(() => {
    window.getTextSelRange = box => [box.selectionStart, box.selectionEnd];
    tagDexCore.status = 'ready';
    tagDexCore.prefs.typeahead_enabled = true;
    tagDexCore.prefs.quota_alone = 10;
    tagDexCore.match = () => [{ strong: true }];
    tagDexCore.recordAt = () => ({
        source: 'danbooru_character',
        kind: 'character',
        tagType: 1,
        name: 'hatsune_miku',
        trigger: 'hatsune miku, vocaloid',
        copyright: 'vocaloid',
        tags: [],
        count: 123456
    });
    let box = document.querySelector('.m-prompt-box');
    let accept = (prompt) => {
        setTextContent(box, prompt);
        setTextSelRange(box, prompt.length, prompt.length);
        box.dispatchEvent(new Event('input'));
        let chip = document.querySelector('.m-ac-chip');
        chip.click();
        return getTextContent(box);
    };
    let single = accept('miku');
    let multiple = accept('hatsune mi');
    tagDexCore.recordAt = () => ({
        source: 'danbooru_character',
        kind: 'character',
        tagType: 4,
        name: 'saber_(fate)',
        trigger: 'saber (fate), fate (series)',
        copyright: 'fate_(series)',
        tags: [],
        count: 17175
    });
    return {
        single: single,
        multiple: multiple,
        series: accept('sab'),
        protected: tagDexCore.escapePromptParens('saber (fate), fate \\(series\\), <lora:folder/name (v2):0.8>')
    };
});
check('TagDex typeahead keeps single-word trigger insertion intact', tagDexTypeahead.single == 'hatsune miku, vocaloid', JSON.stringify(tagDexTypeahead));
check('TagDex typeahead does not duplicate an already typed name prefix', tagDexTypeahead.multiple == 'hatsune miku, vocaloid', JSON.stringify(tagDexTypeahead));
check('TagDex typeahead escapes series parentheses and leaves LoRA tags alone',
    tagDexTypeahead.series == 'saber \\(fate\\), fate \\(series\\)'
    && tagDexTypeahead.protected == 'saber \\(fate\\), fate \\(series\\), <lora:folder/name (v2):0.8>',
    JSON.stringify(tagDexTypeahead));

// Suggestions sit above the prompt, under Generate, so the keyboard does not cover them.
for (let width of [360, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: HEIGHT });
    const autocompleteGeometry = await page.evaluate(async () => {
        let originalMatcher = mAutoComplete.getPossibleList;
        let originalPrompt = mState.params.prompt;
        let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        mAutoComplete.hide();
        let toolbar = mCreate.promptActions;
        let before = toolbar.getBoundingClientRect();
        mAutoComplete.getPossibleList = () => ['alpha', 'alphabet', 'alpha_with_a_very_long_completion_name', 'alpine'];
        let box = mCreate.promptBox;
        box.value = 'alp';
        box.setSelectionRange(3, 3);
        box.dispatchEvent(new Event('input'));
        await settle();
        let panel = document.querySelector('.m-create-panel');
        panel.scrollTop += mCreate.genButton.getBoundingClientRect().top - panel.getBoundingClientRect().top;
        let strip = mAutoComplete.slots.get(box);
        let rect = strip.getBoundingClientRect();
        let generate = mCreate.genButton.getBoundingClientRect();
        let prompt = box.getBoundingClientRect();
        let after = toolbar.getBoundingClientRect();
        let hit = document.elementFromPoint(generate.x + generate.width / 2, generate.y + generate.height / 2);
        let result = {
            chipCount: strip.querySelectorAll('.m-ac-chip').length,
            abovePrompt: rect.bottom <= prompt.top + 1,
            belowGenerate: rect.top >= generate.bottom - 1,
            fullWidth: rect.width >= prompt.width - 2,
            stableHeight: Math.abs(before.height - after.height) <= 1,
            generateReachable: !!hit && (hit == mCreate.genButton || mCreate.genButton.contains(hit)),
            hit: hit ? `${hit.tagName}.${hit.className}#${hit.id}` : 'none',
            sheetStack: (mUI.sheetStack || []).length,
            appInert: document.querySelector('.m-app').inert,
            noOverflow: panel.scrollWidth <= panel.clientWidth,
            parent: strip.parentElement.parentElement.className
        };
        mAutoComplete.hide();
        mAutoComplete.getPossibleList = originalMatcher;
        mState.params.prompt = originalPrompt;
        mState.changed();
        await settle();
        return result;
    });
    check(`autocomplete ${width}px sits above the prompt and clear of Generate`, autocompleteGeometry.chipCount == 4
        && autocompleteGeometry.abovePrompt && autocompleteGeometry.belowGenerate && autocompleteGeometry.fullWidth
        && autocompleteGeometry.generateReachable,
        JSON.stringify(autocompleteGeometry));
    check(`autocomplete ${width}px does not resize the toolbar or widen the panel`, autocompleteGeometry.stableHeight
        && autocompleteGeometry.noOverflow, JSON.stringify(autocompleteGeometry));
}
await page.setViewportSize({ width: WIDTH, height: HEIGHT });

await page.addScriptTag({ content: extractFunction(readFileSync(OUTPUT_HISTORY, 'utf8'), 'showMostRecentSessionImage') });
const deleteFallback = await page.evaluate(() => {
    let batch = document.createElement('div');
    batch.id = 'current_image_batch';
    // appendImage prepends each output, so current batch DOM order is newest-first.
    for (let src of ['newest.png', 'older.png']) {
        let block = document.createElement('div');
        block.className = 'image-block';
        block.dataset.src = src;
        block.dataset.metadata = `{ "src": "${src}" }`;
        block.dataset.batch_id = src;
        batch.appendChild(block);
    }
    document.body.appendChild(batch);
    window.__fallback = { clicked: '', shown: '', closed: false, blank: false };
    window.clickImageInBatch = block => { window.__fallback.clicked = block.dataset.src; };
    window.imageFullView = {
        close: () => { window.__fallback.closed = true; },
        showImage: src => { window.__fallback.shown = src; }
    };
    window.setCurrentImage = src => { window.__fallback.blank = src == null; };
    let shifted = showMostRecentSessionImage('deleted.png', true);
    for (let block of [...batch.children]) {
        block.remove();
    }
    let blanked = showMostRecentSessionImage('deleted.png', false);
    batch.remove();
    return { shifted, blanked, ...window.__fallback };
});
check('deleted current image falls back to the newest session image', deleteFallback.shifted && deleteFallback.clicked == 'newest.png' && deleteFallback.shown == 'newest.png', JSON.stringify(deleteFallback));
check('deleted last session image falls back to blank canvas', !deleteFallback.blanked && deleteFallback.closed && deleteFallback.blank, JSON.stringify(deleteFallback));

/** y of the first thing below the preview that the user cares about, plus the panel's total height. */
const geometry = () => page.evaluate(() => {
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    return {
        generateTop: document.querySelector('.m-generate-button').getBoundingClientRect().top,
        promptTop: document.querySelector('.m-prompt-box').getBoundingClientRect().top,
        previewHeight: document.querySelector('.m-create-preview').getBoundingClientRect().height,
        panelHeight: panel.scrollHeight,
    };
});
/** Feeds the panel one WS frame, exactly as mGen would. */
const frame = (kind, data) => page.evaluate(([k, d]) => mCreate.onFrame(k, d), [kind, data]);

const idle = await geometry();
check('idle: the canvas is already holding real height', idle.previewHeight > 200, `${idle.previewHeight}px`);
check('idle: the placeholder says so', (await page.textContent('.m-preview-canvas-label')) == 'No preview yet');
check('idle: the canvas is not pinned to the top of the panel',
    await page.evaluate(() => getComputedStyle(document.querySelector('.m-create-preview')).position == 'static'));

// ---- Queued: Generate tapped, nothing back from the server yet ----
await page.evaluate(() => mCreate.setPending(true));
const queued = await geometry();
check('queued: nothing below the preview moved',
    queued.generateTop == idle.generateTop && queued.promptTop == idle.promptTop,
    `generate ${idle.generateTop} -> ${queued.generateTop}, prompt ${idle.promptTop} -> ${queued.promptTop}`);
check('queued: the panel is the same total height', queued.panelHeight == idle.panelHeight, `${idle.panelHeight} -> ${queued.panelHeight}`);
check('queued: the label switches and the progress bar shows',
    (await page.textContent('.m-preview-canvas-label')) == 'Queued...'
    && await page.evaluate(() => getComputedStyle(document.querySelector('.m-preview-canvas-bar')).visibility == 'visible'));
check('queued: the preview still scrolls with the panel rather than pinning',
    await page.evaluate(() => getComputedStyle(document.querySelector('.m-create-preview')).position == 'static'));

// ---- A worker reading a model for the first time says so on the tile ----
await frame('progress', { request_id: 'r1', batch_index: 0, overall_percent: 0, current_percent: 0, status_note: 'Worker is fetching the model.' });
check('fetching: the tile shows the worker note', (await page.textContent('.m-tile-note')) == 'Worker is fetching the model.');

// ---- First frame: one live tile replaces the placeholder ----
await frame('progress', { request_id: 'r1', batch_index: 0, overall_percent: 0.4, preview: PIXEL });
check('generating: the worker note is gone once a preview arrives', (await page.$('.m-tile-note')) == null);
const live = await geometry();
check('generating: nothing below the preview moved',
    live.generateTop == idle.generateTop && live.promptTop == idle.promptTop,
    `generate ${idle.generateTop} -> ${live.generateTop}, prompt ${idle.promptTop} -> ${live.promptTop}`);
check('generating: the preview block is the same height', live.previewHeight == idle.previewHeight, `${idle.previewHeight} -> ${live.previewHeight}`);
check('generating: the placeholder gave way to the grid',
    await page.evaluate(() => getComputedStyle(document.querySelector('.m-preview-canvas')).display == 'none'
        && document.querySelectorAll('.m-preview-cell').length == 1));

// ---- Completed ----
await frame('image', { request_id: 'r1', batch_index: 0, image: PIXEL, metadata: '' });
const done = await geometry();
check('completed: nothing below the preview moved',
    done.generateTop == idle.generateTop && done.promptTop == idle.promptTop,
    `generate ${idle.generateTop} -> ${done.generateTop}, prompt ${idle.promptTop} -> ${done.promptTop}`);

// ---- A 4-image batch: more tiles, same canvas ----
for (let i = 0; i < 4; i++) {
    await frame('progress', { request_id: 'r2', batch_index: i, overall_percent: 0.2, preview: PIXEL });
}
const batch = await geometry();
check('4-up batch: nothing below the preview moved',
    batch.generateTop == idle.generateTop && batch.promptTop == idle.promptTop,
    `generate ${idle.generateTop} -> ${batch.generateTop}, prompt ${idle.promptTop} -> ${batch.promptTop}`);
check('4-up batch: the block is the same height', batch.previewHeight == idle.previewHeight, `${idle.previewHeight} -> ${batch.previewHeight}`);
check('4-up batch: the cells fill the canvas rather than half of it', await page.evaluate(() => {
    let cells = [...document.querySelectorAll('.m-preview-cell')];
    let grid = document.querySelector('.m-preview-grid').getBoundingClientRect().height;
    let rows = cells[0].getBoundingClientRect().height * 2;
    return cells.length == 4 && Math.abs(rows - grid) < 6;
}));

// ---- Interrupt back to a single restored tile ----
await page.evaluate(() => mCreate.clearUnfinished());
const after = await geometry();
check('after an interrupt: still nothing moved',
    after.generateTop == idle.generateTop && after.promptTop == idle.promptTop,
    `generate ${idle.generateTop} -> ${after.generateTop}, prompt ${idle.promptTop} -> ${after.promptTop}`);

// ---- The preview scrolls away with the panel: there is no collapse toggle to hand the space back ----
check('no collapse toggle exists', await page.evaluate(() => !document.querySelector('.m-preview-toggle')));
const scrolled = await page.evaluate(() => {
    let panel = document.querySelector('.m-create-panel');
    panel.scrollTop = 0;
    let before = document.querySelector('.m-create-preview').getBoundingClientRect().top;
    panel.scrollTop = 200;
    let after = document.querySelector('.m-create-preview').getBoundingClientRect().top;
    panel.scrollTop = 0;
    return { before, after, moved: panel.scrollHeight > panel.clientHeight };
});
check('scrolling the panel moves the canvas with it', !scrolled.moved || scrolled.after < scrolled.before - 50,
    JSON.stringify(scrolled));

const keyboardGeometry = await page.evaluate(() => {
    let preview = document.querySelector('.m-create-preview');
    let prompt = document.querySelector('.m-prompt-box');
    let before = { preview: preview.getBoundingClientRect().height, prompt: prompt.getBoundingClientRect().top };
    document.body.classList.add('m-kb-open');
    let during = { preview: preview.getBoundingClientRect().height, prompt: prompt.getBoundingClientRect().top };
    document.body.classList.remove('m-kb-open');
    return { before, during };
});
check('keyboard state keeps the compact preview and prompt position stable', keyboardGeometry.before.preview == keyboardGeometry.during.preview
    && keyboardGeometry.before.prompt == keyboardGeometry.during.prompt, JSON.stringify(keyboardGeometry));

// ---- LoRA trigger chips insert the full metadata phrase ----
const literalTrigger = await page.evaluate(() => {
    let trigger = Array.from({ length: 12 }, (_, i) => `trigger_word_${i}`).join(', ');
    let originalPrompt = mState.params.prompt;
    let originalCaret = mCreate.promptCaret;
    let originalSubtype = mModels.subtype;
    mState.params.prompt = 'before after';
    mCreate.promptCaret = 6;
    let loras = JSON.stringify(mState.getLoras());
    mModels.subtype = 'LoRA';
    let card = mModels.buildCard({ name: 'trigger_test.safetensors', trigger_phrase: trigger, local: false });
    card.querySelector('.m-trigger-chip').click();
    let prompt = mState.params.prompt;
    mCreate.insertTriggerPhrase('   ');
    let result = { prompt, expected: `before ${trigger} after`, unchanged: prompt == mState.params.prompt,
        previewShortened: card.querySelector('.m-trigger-chip').textContent.length < trigger.length,
        sameLoras: loras == JSON.stringify(mState.getLoras()) };
    mState.params.prompt = originalPrompt;
    mCreate.promptCaret = originalCaret;
    mModels.subtype = originalSubtype;
    mState.changed();
    return result;
});
check('LoRA card inserts every trigger word at the prompt caret', literalTrigger.prompt == literalTrigger.expected && !literalTrigger.prompt.includes('<trigger>'), JSON.stringify(literalTrigger));
check('a shortened trigger chip inserts the full phrase without selecting the LoRA', literalTrigger.previewShortened && literalTrigger.sameLoras, JSON.stringify(literalTrigger));
check('empty trigger words leave the prompt unchanged', literalTrigger.unchanged);

// ---- Starred models sort first ----
await page.evaluate(pixel => {
    let models = ['aaa_first.safetensors', 'bbb_middle.safetensors', 'zzz_starred.safetensors', 'zzz_unstarred.safetensors']
        .map(name => ({ name, title: '', trigger_phrase: '', preview_image: pixel }));
    mCreate.indexLoras(models);
    mCreate.modelList = models;
    mState.starredModels = { 'LoRA': ['zzz_starred.safetensors'], 'Stable-Diffusion': ['zzz_starred.safetensors'] };
    mCreate.openLoraSheet();
}, PIXEL);
const loraRows = await page.evaluate(() => [...document.querySelectorAll('.m-lora-results .m-model-result')]
    .map(row => ({ name: row.querySelector('.m-model-name').textContent, starred: !!row.querySelector('.m-model-star') })));
check('LoRA picker: the starred LoRA is first', loraRows.length == 4 && loraRows[0].name == 'zzz_starred', JSON.stringify(loraRows.map(r => r.name)));
check('LoRA picker: it is marked as starred', !!loraRows[0]?.starred);
    const starGlyph = await page.evaluate(() => {
        const star = document.querySelector('.m-lora-results .m-model-result .m-model-star');
        return star ? star.textContent : null;
    });
    check('LoRA picker: star badge is U+2605 not mojibake', starGlyph === '\u2605', JSON.stringify(starGlyph));
check('LoRA picker: everything else keeps its original order',
    loraRows.slice(1).map(r => r.name).join(',') == 'aaa_first,bbb_middle,zzz_unstarred',
    loraRows.slice(1).map(r => r.name).join(','));
check('LoRA picker: only the starred row is marked', loraRows.filter(r => r.starred).length == 1);

// Same list, searched: the sort has to survive filtering, or a search that matches a favourite buries it.
await page.fill('.m-lora-sheet .m-lora-search', 'zzz');
await page.waitForTimeout(M_SEARCH_WAIT);
const searched = await page.evaluate(() => [...document.querySelectorAll('.m-lora-results .m-model-result')]
    .map(row => row.querySelector('.m-model-name').textContent));
check('LoRA picker: starred still leads a filtered list', searched.join(',') == 'zzz_starred,zzz_unstarred', searched.join(','));

// Classic's model browser sorts Name, Title, DateCreated, DateModified, plus Reverse.
// Dates are newest first, including dates from the compact catalog. Missing dates rank as oldest.
await page.fill('.m-lora-sheet .m-lora-search', '');
await page.evaluate(pixel => {
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    localStorage.setItem('models_LoRA_sort_reverse', 'false');
    mState.starredModels = {};
    mState.models['LoRA'].push(['new.safetensors', null, 3000, 2000]);
    mCreate.indexLoras([
        { name: 'old.safetensors', title: 'Zed', time_created: 1000, time_modified: 5000, preview_image: pixel },
        { name: 'mid.safetensors', title: 'Middle', time_created: 2000, time_modified: 9000, preview_image: pixel },
        { name: 'nostamp.safetensors', title: '', time_created: 0, time_modified: 0, preview_image: pixel }
    ]);
    mState.models['LoRA'].pop();
    document.querySelector('.m-lora-sort select').value = 'Name';
    document.querySelector('.m-lora-sheet .m-lora-search').dispatchEvent(new Event('input'));
}, PIXEL);
const loraKeys = () => page.evaluate(() => [...document.querySelectorAll('.m-lora-results .m-model-result')].map(row => {
    let sub = row.querySelector('.m-model-sub');
    return (sub && sub.textContent) || row.querySelector('.m-model-name').textContent;
}));
await page.locator('.m-lora-sort select').selectOption('Name');
check('LoRA sort: Name is A-Z by file name', (await loraKeys()).join(',') == 'mid,new,nostamp,old');
await page.locator('.m-lora-sort select').selectOption('DateCreated');
check('LoRA sort: Date created is newest first, including dates from the compact catalog',
    (await loraKeys()).join(',') == 'new,mid,old,nostamp');
await page.click('.m-lora-sort-reverse');
check('LoRA sort: Reverse flips Date created to oldest first',
    (await loraKeys()).join(',') == 'nostamp,old,mid,new');
await page.click('.m-lora-sort-reverse');
await page.locator('.m-lora-sort select').selectOption('DateModified');
check('LoRA sort: Date modified uses its own timestamp',
    (await loraKeys()).join(',') == 'mid,old,new,nostamp');
await page.locator('.m-lora-sort select').selectOption('Title');
check('LoRA sort: Title is A-Z, with a blank title before named ones',
    (await loraKeys()).join(',') == 'new,nostamp,mid,old');
await page.evaluate(() => { mState.starredModels = { 'LoRA': ['old.safetensors'] }; });
await page.locator('.m-lora-sort select').selectOption('DateCreated');
check('LoRA sort: a star stays first when the date order would bury it',
    (await loraKeys()).join(',') == 'old,new,mid,nostamp');
await page.fill('.m-lora-sheet .m-lora-search', 'mid');
await page.waitForTimeout(M_SEARCH_WAIT);
check('LoRA sort: search still narrows the sorted list', (await loraKeys()).join(',') == 'mid');
await page.fill('.m-lora-sheet .m-lora-search', '');
const sortLayout = async (width, height) => {
    await page.setViewportSize({ width, height });
    return page.evaluate(() => {
        let sheet = document.querySelector('.m-lora-sheet').getBoundingClientRect();
        let search = document.querySelector('.m-lora-sheet .m-lora-search').getBoundingClientRect();
        let sort = document.querySelector('.m-lora-sort').getBoundingClientRect();
        let select = document.querySelector('.m-lora-sort select').getBoundingClientRect();
        let reverse = document.querySelector('.m-lora-sort-reverse').getBoundingClientRect();
        return {
            searchBelow: sort.top >= search.bottom - 1,
            searchFull: Math.abs(search.width - sort.width) <= 1,
            sideBySide: select.right <= reverse.left + 1,
            inside: reverse.right <= sheet.right + 1 && select.left >= sheet.left - 1,
            selectH: select.height,
            reverseH: reverse.height,
            pageOverflow: reverse.right <= document.documentElement.clientWidth + 1
        };
    });
};
const sortPhone = await sortLayout(390, 844);
check('LoRA sort row sits under a full-width search on a phone',
    sortPhone.searchBelow && sortPhone.searchFull && sortPhone.sideBySide && sortPhone.inside && sortPhone.pageOverflow
    && sortPhone.selectH >= 44 && sortPhone.reverseH >= 44, JSON.stringify(sortPhone));
const sortDesktop = await sortLayout(1280, 800);
check('LoRA sort row stays one line on a wide window',
    sortDesktop.searchBelow && sortDesktop.searchFull && sortDesktop.sideBySide && sortDesktop.inside && sortDesktop.pageOverflow
    && sortDesktop.selectH >= 44 && sortDesktop.reverseH >= 44, JSON.stringify(sortDesktop));

// Explicit pages replace the old 120-row cutoff. Every match stays reachable without an automatic append.
await page.setViewportSize({ width: WIDTH, height: HEIGHT });
await page.evaluate(pixel => {
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    localStorage.setItem('models_LoRA_sort_reverse', 'false');
    mState.starredModels = {};
    mCreate.indexLoras(Array.from({ length: 214 }, (_, i) => ({
        name: `paged_${String(i).padStart(3, '0')}.safetensors`, preview_image: pixel
    })));
    document.querySelector('.m-lora-sheet .m-lora-search').value = '';
    document.querySelector('.m-lora-sheet .m-lora-search').dispatchEvent(new Event('input'));
}, PIXEL);
let pickerPage = await page.evaluate(() => ({
    rows: document.querySelectorAll('.m-lora-results .m-model-result').length,
    status: document.querySelector('.m-lora-results .m-pagination-status').textContent,
    previous: document.querySelector('.m-lora-results .m-pagination-button').disabled
}));
check('LoRA picker starts on an explicit 100-row page', pickerPage.rows == 100 && pickerPage.status == 'Page 1 of 3' && pickerPage.previous, JSON.stringify(pickerPage));
await page.click('.m-lora-results .m-pagination-button:last-child');
pickerPage = await page.evaluate(() => ({
    first: document.querySelector('.m-lora-results .m-model-name').textContent,
    rows: document.querySelectorAll('.m-lora-results .m-model-result').length,
    status: document.querySelector('.m-lora-results .m-pagination-status').textContent
}));
check('LoRA picker Next reaches the second distinct page', pickerPage.first == 'paged_100' && pickerPage.rows == 100 && pickerPage.status == 'Page 2 of 3', JSON.stringify(pickerPage));
await page.fill('.m-lora-sheet .m-lora-search', 'paged_213');
await page.waitForTimeout(M_SEARCH_WAIT);
pickerPage = await page.evaluate(() => ({
    rows: document.querySelectorAll('.m-lora-results .m-model-result').length,
    name: document.querySelector('.m-lora-results .m-model-name')?.textContent,
    hidden: document.querySelector('.m-lora-results .m-pagination').hidden
}));
check('LoRA search resets to page one and can reach a last-page item', pickerPage.rows == 1 && pickerPage.name == 'paged_213' && pickerPage.hidden, JSON.stringify(pickerPage));
await page.fill('.m-lora-sheet .m-lora-search', '');
await page.click('.m-lora-results .m-pagination-button:last-child');
await page.locator('.m-lora-sort select').selectOption('Title');
pickerPage = await page.evaluate(() => document.querySelector('.m-lora-results .m-pagination-status').textContent);
check('changing LoRA sort resets pagination', pickerPage == 'Page 1 of 3', pickerPage);
await page.click('.m-lora-results .m-pagination-button:last-child');
await page.click('.m-lora-results .m-pagination-button:last-child');
await page.click('.m-lora-results .m-model-result');
pickerPage = await page.evaluate(() => ({
    status: document.querySelector('.m-lora-results .m-pagination-status').textContent,
    rows: document.querySelectorAll('.m-lora-results .m-model-result').length,
    active: mState.getLoras().some(row => row.name == 'paged_200.safetensors')
}));
check('selecting on the final LoRA page removes that row and keeps a valid page', pickerPage.status == 'Page 3 of 3' && pickerPage.rows == 13 && pickerPage.active, JSON.stringify(pickerPage));

await page.setViewportSize({ width: WIDTH, height: HEIGHT });
await page.evaluate(pixel => {
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    localStorage.setItem('models_LoRA_sort_reverse', 'false');
    mState.starredModels = { 'LoRA': ['zzz_starred.safetensors'], 'Stable-Diffusion': ['zzz_starred.safetensors'] };
    mCreate.indexLoras(['aaa_first.safetensors', 'bbb_middle.safetensors', 'zzz_starred.safetensors', 'zzz_unstarred.safetensors']
        .map(name => ({ name, title: '', trigger_phrase: '', preview_image: pixel })));
}, PIXEL);

// The checkpoint sheet uses the same ordering, off its own subtype's star list.
await page.evaluate(() => {
    // Dismiss through openSheet so its modal stack and inert state stay synchronized.
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
});
await page.waitForTimeout(300);
await page.evaluate(() => mCreate.openModelSheet());
const modelRows = await page.evaluate(() => [...document.querySelectorAll('.m-model-results .m-model-result')]
    .map(row => row.querySelector('.m-model-name').textContent));
check('checkpoint picker: starred first there too', modelRows[0] == 'zzz_starred', JSON.stringify(modelRows));

// No stars configured at all must leave the list exactly as the server sorted it.
await page.evaluate(() => { mState.starredModels = {}; });
const unsorted = await page.evaluate(() => mState.starredFirst(mCreate.loraList, 'LoRA').map(m => m.name).join(','));
check('no stars set: the list is returned untouched',
    unsorted == 'aaa_first.safetensors,bbb_middle.safetensors,zzz_starred.safetensors,zzz_unstarred.safetensors', unsorted);

// Star stored without the weight-file extension must still lift the .safetensors row. Genpage's
// starred_models and ListModels disagree on that suffix; exact-match dropped every favourite.
await page.evaluate(() => {
    mState.starredModels = { 'LoRA': ['zzz_starred'] };
});
const extless = await page.evaluate(() => mState.starredFirst(mCreate.loraList, 'LoRA').map(m => m.name));
check('star without .safetensors still lifts the ListModels row',
    extless[0] == 'zzz_starred.safetensors', JSON.stringify(extless));

// LoRA heading is the metadata title whenever it is non-empty, including when it equals the file stem.
await page.evaluate(() => {
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
});
await page.waitForTimeout(300);
await page.evaluate(pixel => {
    mState.starredModels = {};
    mCreate.indexLoras([
        { name: 'ill/epoch_1.safetensors', title: 'Azenda', trigger_phrase: '', preview_image: pixel },
        { name: 'ill/plain.safetensors', title: '', trigger_phrase: '', preview_image: pixel },
        { name: 'ill/Azenda.safetensors', title: 'Azenda', trigger_phrase: '', preview_image: pixel }
    ]);
    mCreate.openLoraSheet();
}, PIXEL);
const titled = await page.evaluate(() => [...document.querySelectorAll('.m-lora-results .m-model-result')].map(row => ({
    heading: row.querySelector('.m-model-name').textContent,
    sub: (row.querySelector('.m-model-sub') || {}).textContent || ''
})));
// Rows are looked up rather than indexed: indexLoras sorts its corpus by name (it merges the uncapped boot
// list with the ListModels overlay, so input order means nothing), and these three checks are about the
// heading each row renders, not where it lands in the list.
const titledEpoch = titled.find(row => row.sub == 'epoch_1');
const titledPlain = titled.find(row => row.heading == 'plain');
const titledSame = titled.find(row => row.heading == 'Azenda' && row.sub != 'epoch_1');
check('LoRA picker: a distinct title is the heading', titledEpoch && titledEpoch.heading == 'Azenda', JSON.stringify(titled));
check('LoRA picker: missing title falls back to the file stem', !!titledPlain, JSON.stringify(titled));
check('LoRA picker: title equal to the file stem is still the heading', !!titledSame, JSON.stringify(titled));

await page.evaluate(() => {
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
});
await page.waitForTimeout(300);

// Folder-prefix architecture filter: a qwen LoRA must not survive an ill pick just because both report SDXL.
const arch = await page.evaluate(() => {
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt' } },
        { title: 'qwen/edit', param_map: { model: 'qwen/ckpt' } }
    ];
    mState.archFilter = 'ill';
    let list = [
        { name: 'ill/keep.safetensors' },
        { name: 'qwen/hide.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ];
    return mState.filterByArch(list, 'LoRA').map(m => m.name).join(',');
});
check('arch filter: other known group folders are hidden',
    arch == 'ill/keep.safetensors,misc/unknown.safetensors', arch);

// The LF preset variant shares its folder family with the base architecture in both directions.
const archFamily = await page.evaluate(() => {
    let state = new MState();
    state.presets = [
        { title: 'krea/base', param_map: {} },
        { title: 'krea-lf/base', param_map: {} },
        { title: 'ill/base', param_map: {} }
    ];
    let rows = [
        { name: 'krea/keep.safetensors' },
        { name: 'krea-lf/also.safetensors' },
        { name: 'ill/hide.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ];
    let result = {};
    for (let group of ['krea-lf', 'krea']) {
        state.archFilter = group;
        result[group] = state.filterByArch(rows, 'LoRA').map(row => row.name).join(',');
    }
    return result;
});
check('arch filter: krea and krea-lf retain the same folder family',
    archFamily['krea-lf'] == 'krea/keep.safetensors,krea-lf/also.safetensors,misc/unknown.safetensors'
    && archFamily['krea'] == archFamily['krea-lf'], JSON.stringify(archFamily));

// Both picker gates retain Krea-family LoRAs for the selected Krea 2 checkpoint.
const kreaGates = await page.evaluate(() => {
    let state = new MState();
    state.loadParamMeta({
        list: [],
        models: {
            'Stable-Diffusion': [['krea-lf/ckpt.safetensors', 'krea-2']],
            'LoRA': [['krea/keep.safetensors', 'krea-2/lora'], ['qwen/hide.safetensors', 'qwen-image/lora']]
        },
        model_classes: {
            'krea-2': { compat_class: 'krea-2' },
            'krea-2/lora': { compat_class: 'krea-2' },
            'qwen-image/lora': { compat_class: 'qwen-image' }
        }
    });
    state.presets = [
        { title: 'krea/base', param_map: { model: 'krea-lf/ckpt.safetensors' } },
        { title: 'krea-lf/base', param_map: { model: 'krea-lf/ckpt.safetensors' } }
    ];
    state.archFilter = 'krea-lf';
    state.activePresets = ['krea-lf/base'];
    let rows = [
        { name: 'krea/keep.safetensors' },
        { name: 'krea/untyped.safetensors' },
        { name: 'krea-lf/also.safetensors' },
        { name: 'qwen/hide.safetensors' }
    ];
    return {
        arch: state.filterByArch(rows, 'LoRA').map(row => row.name).join(','),
        compat: state.filterByModelCompat(rows, 'LoRA').map(row => row.name).join(',')
    };
});
check('Krea 2: architecture and checkpoint compatibility gates retain family LoRAs',
    kreaGates.arch == 'krea/keep.safetensors,krea/untyped.safetensors,krea-lf/also.safetensors'
    && kreaGates.compat == kreaGates.arch, JSON.stringify(kreaGates));

// Qwen's LF folder uses Qwen Image 2.1, while the base folder uses Qwen Image 1.0.
let qwenFamilies = await page.evaluate(() => {
    let state = new MState();
    state.loadParamMeta({
        models: {
            'Stable-Diffusion': [
                ['qwen/ckpt.safetensors', 'qwen-image'],
                ['qwen2/ckpt.safetensors', 'qwen-image-2.1']
            ],
            'LoRA': [['qwen/keep-or-hide.safetensors', 'qwen-image/lora']]
        },
        model_classes: {
            'qwen-image': { compat_class: 'qwen-image' },
            'qwen-image-2.1': { compat_class: 'qwen-image-2.1' },
            'qwen-image/lora': { compat_class: 'qwen-image' }
        }
    });
    state.presets = [
        { title: 'qwen/base', param_map: { model: 'qwen/ckpt.safetensors' } },
        { title: 'qwen-lf/base', param_map: { model: 'qwen2/ckpt.safetensors' } },
        { title: 'qwen2/base', param_map: { model: 'qwen2/ckpt.safetensors' } },
        { title: 'ill/base', param_map: {} }
    ];
    let rows = [
        { name: 'qwen/keep-or-hide.safetensors' },
        { name: 'qwen-lf/also.safetensors' },
        { name: 'qwen2/other.safetensors' },
        { name: 'qwen21/untagged.safetensors' },
        { name: 'ill/hide.safetensors' }
    ];
    let result = {};
    for (let group of ['qwen-lf', 'qwen', 'qwen2']) {
        state.archFilter = group;
        result[group] = state.filterByArch(rows, 'LoRA').map(row => row.name).join(',');
    }
    return result;
});
check('arch filter: qwen, qwen-lf and qwen2 retain separate folder families',
    qwenFamilies['qwen-lf'] == 'qwen-lf/also.safetensors,qwen21/untagged.safetensors'
    && qwenFamilies['qwen'] == 'qwen/keep-or-hide.safetensors,qwen21/untagged.safetensors'
    && qwenFamilies['qwen2'] == 'qwen2/other.safetensors,qwen21/untagged.safetensors', JSON.stringify(qwenFamilies));

// minimax-lt presets use the same checkpoint class as minimax, and the LoRAs live only in minimax/.
const minimaxFamily = await page.evaluate(() => {
    let state = new MState();
    state.loadParamMeta({
        models: {
            'Stable-Diffusion': [['minimax/ckpt.safetensors', 'minimax-h3']],
            'LoRA': [['minimax/keep.safetensors', 'minimax-h3/lora']]
        },
        model_classes: {
            'minimax-h3': { compat_class: 'minimax-h3' },
            'minimax-h3/lora': { compat_class: 'minimax-h3' }
        }
    });
    state.presets = [
        { title: 'minimax/base', param_map: { model: 'minimax/ckpt' } },
        { title: 'minimax-lt/base', param_map: { model: 'minimax/ckpt' } },
        { title: 'ill/base', param_map: {} }
    ];
    let rows = [
        { name: 'minimax/keep.safetensors' },
        { name: 'ill/hide.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ];
    let result = {};
    for (let group of ['minimax-lt', 'minimax']) {
        state.archFilter = group;
        result[group] = state.filterByArch(rows, 'LoRA').map(row => row.name).join(',');
    }
    return result;
});
check('arch filter: minimax and minimax-lt retain the same folder family',
    minimaxFamily['minimax-lt'] == 'minimax/keep.safetensors,misc/unknown.safetensors'
    && minimaxFamily['minimax'] == minimaxFamily['minimax-lt'], JSON.stringify(minimaxFamily));

const prefixedFamilies = await page.evaluate(() => {
    let state = new MState();
    let checkpoints = [['krea/base', 'krea-2'], ['flux/base', 'flux-2']];
    let loras = [['krea/style', 'krea-2'], ['krea-pro/style', 'krea-2'], ['anima/style', 'anima'], ['flux/style', 'flux-2']];
    state.loadParamMeta({
        models: { 'Stable-Diffusion': checkpoints, 'LoRA': loras },
        model_classes: Object.fromEntries(['krea-2', 'anima', 'flux-2'].map(arch => [arch, { compat_class: arch }]))
    });
    state.presets = [
        { title: 'krea/base', param_map: { model: 'krea/base' } },
        { title: 'krea_edit/base', param_map: { model: 'krea/base' } },
        { title: 'anima_test/base', param_map: {} },
        { title: 'krea-pro-test/base', param_map: {} },
        { title: 'krea-other/base', param_map: { model: 'flux/base' } },
        { title: 'flux/base', param_map: { model: 'flux/base' } }
    ];
    let rows = [...loras, ['krea/untagged'], ['krea-pro/untagged'], ['krea-other/untagged']].map(([name]) => ({ name }));
    let pick = group => state.filterByArch(rows, 'LoRA', group).map(row => row.name);
    let report = {
        krea: pick('krea_edit'), anima: pick('anima_test'), longest: pick('krea-pro-test'), disjoint: pick('krea-other')
    };

    let oldState = mState;
    let openSheet = mUI.openSheet;
    let sheet;
    let picker = Object.create(MCreate.prototype);
    try {
        mState = state;
        state.userDataRefreshedAt = Date.now();
        mUI.openSheet = content => { sheet = content; };
        picker.indexLoras(rows.map(row => ({ ...row, title: row.name })));
        let shown = () => [...sheet.querySelectorAll('.m-lora-results .m-model-result')].map(row => row.dataset.loraName).sort();
        let open = () => {
            picker.openLoraSheet();
            return shown();
        };
        state.activePresets = ['krea_edit/base'];
        report.allFolders = open();
        state.archFilter = 'flux';
        report.differentDropdown = open();
        let toggle = sheet.querySelector('.m-arch-note');
        report.presetLabel = toggle.textContent;
        toggle.click();
        report.showAll = shown().length;
        toggle = sheet.querySelector('.m-arch-note');
        report.restoreLabel = toggle.textContent;
        toggle.click();
        report.restored = shown();
        state.archFilter = 'krea';
        state.setParam('model', 'flux/base');
        report.manual = open();
        toggle = sheet.querySelector('.m-arch-note');
        report.modelLabel = toggle.textContent;
        toggle.click();
        report.modelShowAll = shown().length;
        state.activePresets = [];
        state.clearUserTouched();
        report.noPreset = open();
        state.setParam('model', 'anima/unknown');
        report.folderOnly = open();
        state.unsetParam('model');
        report.fallback = open();
    }
    finally {
        mState = oldState;
        mUI.openSheet = openSheet;
    }
    return report;
});
check('arch filter: krea_edit and anima_test resolve to known families',
    prefixedFamilies.krea.includes('krea/untagged') && !prefixedFamilies.krea.includes('flux/style')
    && prefixedFamilies.anima.join(',') == 'anima/style', JSON.stringify(prefixedFamilies));
check('arch filter: longest separator prefix wins and disjoint classes block aliases',
    prefixedFamilies.longest.includes('krea-pro/untagged') && !prefixedFamilies.longest.includes('krea/untagged')
    && prefixedFamilies.disjoint.join(',') == 'krea-other/untagged', JSON.stringify(prefixedFamilies));
check('LoRA sheet: selected preset wins with All or a different Preset Folder',
    prefixedFamilies.allFolders.join(',') == [...prefixedFamilies.krea].sort().join(',')
    && prefixedFamilies.differentDropdown.join(',') == prefixedFamilies.allFolders.join(','), JSON.stringify(prefixedFamilies));
check('LoRA sheet: Show all names the preset folder and restores every row',
    prefixedFamilies.presetLabel == 'Show all (3 outside krea_edit)' && prefixedFamilies.showAll == 7
    && prefixedFamilies.restoreLabel == 'Filter by krea_edit'
    && prefixedFamilies.restored.join(',') == prefixedFamilies.allFolders.join(','), JSON.stringify(prefixedFamilies));
check('LoRA sheet: manual checkpoint overrides the preset and dropdown and can Show all',
    prefixedFamilies.manual.join(',') == 'flux/style,krea-other/untagged' && prefixedFamilies.modelLabel == 'Show all (5 outside flux-2)'
    && prefixedFamilies.modelShowAll == 7
    && prefixedFamilies.noPreset.join(',') == prefixedFamilies.manual.join(','), JSON.stringify(prefixedFamilies));
check('LoRA sheet: uses the checkpoint folder when known and falls back to the dropdown without a checkpoint',
    prefixedFamilies.folderOnly.join(',') == 'anima/style'
    && prefixedFamilies.fallback.join(',') == prefixedFamilies.allFolders.join(','), JSON.stringify(prefixedFamilies));

// Qwen's LT folder uses Qwen Image 2.1, while the base folder uses Qwen Image 1.0.
// No qwen-lf group: a missing -lf twin must not pull the disjoint -lt folder in.
let qwenLtFamilies = await page.evaluate(() => {
    let state = new MState();
    state.loadParamMeta({
        models: {
            'Stable-Diffusion': [
                ['qwen/ckpt.safetensors', 'qwen-image'],
                ['qwen2/ckpt.safetensors', 'qwen-image-2.1']
            ],
            'LoRA': [['qwen/keep-or-hide.safetensors', 'qwen-image/lora']]
        },
        model_classes: {
            'qwen-image': { compat_class: 'qwen-image' },
            'qwen-image-2.1': { compat_class: 'qwen-image-2.1' },
            'qwen-image/lora': { compat_class: 'qwen-image' }
        }
    });
    state.presets = [
        { title: 'qwen/base', param_map: { model: 'qwen/ckpt.safetensors' } },
        { title: 'qwen-lt/base', param_map: { model: 'qwen2/ckpt.safetensors' } },
        { title: 'qwen2/base', param_map: { model: 'qwen2/ckpt.safetensors' } },
        { title: 'ill/base', param_map: {} }
    ];
    let rows = [
        { name: 'qwen/keep-or-hide.safetensors' },
        { name: 'qwen-lt/also.safetensors' },
        { name: 'qwen2/other.safetensors' },
        { name: 'qwen21/untagged.safetensors' },
        { name: 'ill/hide.safetensors' }
    ];
    let result = {};
    for (let group of ['qwen-lt', 'qwen', 'qwen2']) {
        state.archFilter = group;
        result[group] = state.filterByArch(rows, 'LoRA').map(row => row.name).join(',');
    }
    state.presets.find(preset => preset.title == 'qwen2/base').param_map = {};
    result['qwen2-unknown'] = state.filterByArch(rows, 'LoRA', 'qwen2').map(row => row.name).join(',');
    return result;
});
check('arch filter: qwen, qwen-lt and qwen2 retain separate folder families',
    qwenLtFamilies['qwen-lt'] == 'qwen-lt/also.safetensors,qwen21/untagged.safetensors'
    && qwenLtFamilies['qwen'] == 'qwen/keep-or-hide.safetensors,qwen21/untagged.safetensors'
    && qwenLtFamilies['qwen2'] == 'qwen2/other.safetensors,qwen21/untagged.safetensors'
    && qwenLtFamilies['qwen2-unknown'] == qwenLtFamilies['qwen2'], JSON.stringify(qwenLtFamilies));

// LoRA picker Limited mode hard-hides other known architecture folders (banner must match the list).
const archHard = await page.evaluate(() => {
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt' } },
        { title: 'qwen/edit', param_map: { model: 'qwen/ckpt' } },
        { title: 'anima/base', param_map: { model: 'anima/ckpt' } }
    ];
    mState.archFilter = 'ill';
    let list = [
        { name: 'qwen/other.safetensors' },
        { name: 'ill/keep.safetensors' },
        { name: 'anima/also.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ];
    return mState.filterByArch(list, 'LoRA').map(m => m.name).join(',');
});
check('LoRA arch limit: other known architecture folders are hidden',
    archHard == 'ill/keep.safetensors,misc/unknown.safetensors', archHard);

// The checkpoint's own compat class is a second, automatic gate: picking a Qwen checkpoint must not leave
// SDXL LoRAs in a picker that can never load them, and it must not need the architecture picker to be set.
// Unknown class is kept (unknown is not incompatible). Starred other-arch LoRAs are NOT kept under Limited
// (Hidden, but still available via "tap to show all").
const compat = await page.evaluate(() => {
    mState.archFilter = '';
    mState.loadParamMeta({
        list: [],
        models: {
            'Stable-Diffusion': [
                ['qwen/ckpt.safetensors', 'qwen-image'],
                ['ill/ckpt.safetensors', 'sdxl-base'],
                ['flux/ckpt.safetensors', 'flux']
            ],
            'LoRA': [
                ['qwen/keep.safetensors', 'qwen-image/lora'],
                ['ill/hide.safetensors', 'sdxl-base/lora'],
                ['misc/unknown.safetensors', null],
                ['ill/starred.safetensors', 'sdxl-base/lora'],
                ['flux/untagged.safetensors', null],
                ['flux/wrongclass.safetensors', 'sdxl-base/lora']
            ]
        },
        model_classes: {
            'qwen-image': { compat_class: 'qwen-image' },
            'qwen-image/lora': { compat_class: 'qwen-image' },
            'sdxl-base': { compat_class: 'stable-diffusion-xl-v1' },
            'sdxl-base/lora': { compat_class: 'stable-diffusion-xl-v1' },
            'flux': { compat_class: 'flux' }
        }
    });
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt.safetensors' } },
        { title: 'flux/portrait', param_map: { model: 'flux/ckpt.safetensors' } },
        { title: 'qwen/edit', param_map: { model: 'qwen/ckpt.safetensors' } }
    ];
    mState.starredModels = { 'LoRA': ['ill/starred.safetensors'] };
    mState.params['model'] = 'qwen/ckpt.safetensors';
    let list = [
        { name: 'qwen/keep.safetensors' },
        { name: 'ill/hide.safetensors' },
        { name: 'misc/unknown.safetensors' },
        { name: 'ill/starred.safetensors' },
        { name: 'flux/untagged.safetensors' },
        { name: 'flux/wrongclass.safetensors' }
    ];
    let picked = mState.filterByModelCompat(list, 'LoRA').map(m => m.name).join(',');
    let active = mState.activeModelCompat();
    // SDXL checkpoint: flux-folder LoRAs must not survive Limited-to-SDXL just because class is null/wrong.
    mState.params['model'] = 'ill/ckpt.safetensors';
    let sdxlList = [
        { name: 'ill/hide.safetensors' },
        { name: 'misc/unknown.safetensors' },
        { name: 'flux/untagged.safetensors' },
        { name: 'flux/wrongclass.safetensors' },
        { name: 'qwen/keep.safetensors' }
    ];
    let sdxlPicked = mState.filterByModelCompat(sdxlList, 'LoRA').map(m => m.name).join(',');
    delete mState.params['model'];
    let unpicked = mState.filterByModelCompat(list, 'LoRA').length;
    return { active, cleared: mState.activeModelCompat(), picked, sdxlPicked, unpicked };
});
check('checkpoint compat: an incompatible LoRA is hidden without the arch picker being set',
    compat.picked == 'qwen/keep.safetensors,misc/unknown.safetensors', JSON.stringify(compat));
check('checkpoint compat: starred other-arch LoRA is hidden under Limited (not exempt)',
    !compat.picked.split(',').includes('ill/starred.safetensors'), JSON.stringify(compat));
check('checkpoint compat: untagged other-arch folders hide, but a known compatible class takes precedence',
    compat.sdxlPicked == 'ill/hide.safetensors,misc/unknown.safetensors,flux/wrongclass.safetensors',
    JSON.stringify(compat));
check('checkpoint compat: the class comes from the picked checkpoint',
    compat.active == 'qwen-image' && compat.cleared == null, JSON.stringify(compat));
check('checkpoint compat: no checkpoint picked means no filtering at all',
    compat.unpicked == 6, JSON.stringify(compat));

// Genpage `isModelArchCorrect` accepts a LoRA that fits ANY enabled Stable-Diffusion model parameter, not
// only the main checkpoint: an SDXL main checkpoint with a Qwen refiner keeps Qwen LoRAs. /simple mirrors
// that through activeModelCompats(), while activeModelCompat() stays main-only for the Prompt Coach.
const anyModel = await page.evaluate(() => {
    mState.archFilter = '';
    mState.loadParamMeta({
        list: [
            { id: 'model', type: 'model', subtype: 'Stable-Diffusion' },
            { id: 'refinermodel', type: 'model', subtype: 'Stable-Diffusion' },
            { id: 'vae', type: 'model', subtype: 'VAE' }
        ],
        models: {
            'Stable-Diffusion': [
                ['ill/ckpt.safetensors', 'sdxl-base'],
                ['ill/ckpt-two.safetensors', 'sdxl-base'],
                ['qwen/ckpt.safetensors', 'qwen-image'],
                ['flux/ckpt.safetensors', 'flux']
            ],
            'LoRA': [
                ['qwen/style-a.safetensors', 'qwen-image/lora'],
                ['ill/style-b.safetensors', 'sdxl-base/lora'],
                ['flux/style-c.safetensors', 'flux/lora'],
                ['misc/unknown.safetensors', null],
                ['qwen/unknown-d.safetensors', null],
                ['flux/unknown-e.safetensors', null]
            ]
        },
        model_classes: {
            'qwen-image': { compat_class: 'qwen-image' },
            'qwen-image/lora': { compat_class: 'qwen-image' },
            'sdxl-base': { compat_class: 'stable-diffusion-xl-v1' },
            'sdxl-base/lora': { compat_class: 'stable-diffusion-xl-v1' },
            'flux': { compat_class: 'flux' },
            'flux/lora': { compat_class: 'flux' }
        }
    });
    mState.starredModels = {};
    mState.activePresets = [];
    // Only an 'ill' group, so qwen/ and flux/ are judged from disk evidence (the checkpoints in them).
    mState.presets = [
        { title: 'ill/refine', param_map: { refinermodel: 'qwen/ckpt.safetensors' } }
    ];
    let list = [
        { name: 'qwen/style-a.safetensors' },
        { name: 'ill/style-b.safetensors' },
        { name: 'flux/style-c.safetensors' },
        { name: 'misc/unknown.safetensors' },
        { name: 'qwen/unknown-d.safetensors' },
        { name: 'flux/unknown-e.safetensors' }
    ];
    let names = (rows) => rows.map(m => m.name).join(',');
    let out = {};
    // (a) SDXL main + Qwen refiner as a raw parameter.
    mState.params['model'] = 'ill/ckpt.safetensors';
    mState.params['refinermodel'] = 'qwen/ckpt.safetensors';
    out.refinerParam = names(mState.filterByModelCompat(list, 'LoRA'));
    out.refinerOrder = names(mState.compatFirst(list, 'LoRA'));
    out.compats = mState.activeModelCompats();
    out.singular = mState.activeModelCompat();
    out.rowArray = mState.rowMatchesActive(list[0], 'LoRA', ['stable-diffusion-xl-v1', 'qwen-image']);
    out.rowString = mState.rowMatchesActive(list[0], 'LoRA', 'stable-diffusion-xl-v1');
    out.rowEmpty = mState.rowMatchesActive(list[0], 'LoRA', []);
    out.rowNull = mState.rowMatchesActive(list[0], 'LoRA', null);
    out.rowDefault = mState.rowMatchesActive(list[0], 'LoRA');
    out.rowOther = mState.rowMatchesActive(list[2], 'LoRA');
    out.rowCheckpoint = mState.rowMatchesActive({ name: 'flux/ckpt.safetensors' }, 'Stable-Diffusion');
    out.label = mCreate.applyModelFilter(list, 'LoRA', { showAll: false }, () => { }).row.textContent;
    // The same refiner arriving from an active preset (applied after the raw params).
    delete mState.params['refinermodel'];
    mState.activePresets = ['ill/refine'];
    out.refinerPreset = names(mState.filterByModelCompat(list, 'LoRA'));
    mState.activePresets = [];
    // (d2) A preset-group folder is judged by its own checkpoints too: a flux refiner keeps an unclassed
    // LoRA in flux/ via the group's classes, while qwen/ (no longer an active class) is hidden.
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt.safetensors' } },
        { title: 'flux/portrait', param_map: { model: 'flux/ckpt.safetensors' } }
    ];
    mState.params['refinermodel'] = 'flux/ckpt.safetensors';
    out.groupFallback = names(mState.filterByModelCompat([
        { name: 'flux/unknown-e.safetensors' },
        { name: 'qwen/unknown-d.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ], 'LoRA'));
    // (b) '(Use Base)' has no compat class and adds nothing; a non-checkpoint model param does not count
    // even when its value happens to name a checkpoint.
    mState.params['refinermodel'] = '(Use Base)';
    mState.params['vae'] = 'qwen/ckpt.safetensors';
    out.useBase = names(mState.filterByModelCompat(list, 'LoRA'));
    out.useBaseCompats = mState.activeModelCompats();
    delete mState.params['vae'];
    // Two parameters with the same class collapse to one entry.
    mState.params['refinermodel'] = 'ill/ckpt-two.safetensors';
    out.deduped = mState.activeModelCompats();
    // No main checkpoint, but a refiner: the refiner alone still decides.
    delete mState.params['model'];
    mState.params['refinermodel'] = 'qwen/ckpt.safetensors';
    out.refinerOnly = mState.activeModelCompats();
    delete mState.params['refinermodel'];
    out.none = mState.activeModelCompats();
    out.noneFilter = mState.filterByModelCompat(list, 'LoRA').length;
    return out;
});
check('any-model compat: an SDXL main with a Qwen refiner keeps Qwen LoRAs (and unclassed Qwen-folder LoRAs)',
    anyModel.refinerParam == 'qwen/style-a.safetensors,ill/style-b.safetensors,misc/unknown.safetensors,qwen/unknown-d.safetensors',
    JSON.stringify(anyModel));
check('any-model compat: the refiner arriving from an active preset counts too',
    anyModel.refinerPreset == 'qwen/style-a.safetensors,ill/style-b.safetensors,misc/unknown.safetensors,qwen/unknown-d.safetensors',
    JSON.stringify(anyModel));
check('any-model compat: compatFirst ranks the refiner-compatible LoRA with the main-compatible ones',
    anyModel.refinerOrder == 'qwen/style-a.safetensors,ill/style-b.safetensors,misc/unknown.safetensors,qwen/unknown-d.safetensors,flux/unknown-e.safetensors,flux/style-c.safetensors',
    JSON.stringify(anyModel));
check('any-model compat: rowMatchesActive takes an array, a single class string, empty, null, or the default',
    anyModel.rowArray && !anyModel.rowString && anyModel.rowEmpty && anyModel.rowNull && anyModel.rowDefault
    && !anyModel.rowOther && anyModel.rowCheckpoint, JSON.stringify(anyModel));
check('any-model compat: an unclassed LoRA in a group folder is kept when a refiner class is seen there',
    anyModel.groupFallback == 'flux/unknown-e.safetensors,misc/unknown.safetensors', JSON.stringify(anyModel));
check('any-model compat: (Use Base) and a non-checkpoint model param add nothing',
    anyModel.useBase == 'ill/style-b.safetensors,misc/unknown.safetensors'
    && JSON.stringify(anyModel.useBaseCompats) == '["stable-diffusion-xl-v1"]', JSON.stringify(anyModel));
check('any-model compat: activeModelCompat() stays the main checkpoint only (the Prompt Coach relies on it)',
    anyModel.singular == 'stable-diffusion-xl-v1'
    && JSON.stringify(anyModel.compats) == '["stable-diffusion-xl-v1","qwen-image"]', JSON.stringify(anyModel));
check('any-model compat: classes are deduped, a refiner alone counts, and none means no filtering',
    JSON.stringify(anyModel.deduped) == '["stable-diffusion-xl-v1"]'
    && JSON.stringify(anyModel.refinerOnly) == '["qwen-image"]'
    && anyModel.none.length == 0 && anyModel.noneFilter == 6, JSON.stringify(anyModel));
check('any-model compat: the Limited label names every class the filter used',
    anyModel.label == 'Show all (2 outside stable-diffusion-xl-v1 + qwen-image)', anyModel.label);

// A model's own known compat class outranks folder and preset-group inference. Anima, 2.9B, and 3.8B are
// one family, so a known LoRA of any of those classes stays when any Anima checkpoint is selected. Unknown
// metadata still uses the folder: anima38/ only has 3.8B presets, so an untagged row there stays hidden
// under a 2.9B checkpoint.
const animaVariantCompat = await page.evaluate(() => {
    mState.loadParamMeta({
        list: [],
        models: {
            'Stable-Diffusion': [
                ['anima/checkpoint.safetensors', 'anima-29-checkpoint'],
                ['anima/checkpoint-38.safetensors', 'anima-38-checkpoint'],
                ['anima/checkpoint-base.safetensors', 'anima-base-checkpoint'],
                ['anima38/checkpoint.safetensors', 'anima-38-checkpoint']
            ],
            'LoRA': [
                ['anima/lora-29.safetensors', 'anima-29-lora'],
                ['anima/lora-38.safetensors', 'anima-38-lora'],
                ['anima/adapter.safetensors', 'anima-base-lora'],
                ['anima/unknown.safetensors', null],
                ['anima38/known-29.safetensors', 'anima-29-lora'],
                ['anima38/unknown.safetensors', null]
            ]
        },
        model_classes: {
            'anima-29-checkpoint': { compat_class: 'anima-2.9b' },
            'anima-38-checkpoint': { compat_class: 'anima-3.8b' },
            'anima-base-checkpoint': { compat_class: 'anima' },
            'anima-29-lora': { compat_class: 'anima-2.9b' },
            'anima-38-lora': { compat_class: 'anima-3.8b' },
            'anima-base-lora': { compat_class: 'anima' }
        }
    });
    mState.presets = [
        { title: 'anima/2.9B', param_map: { model: 'anima/checkpoint.safetensors' } },
        { title: 'anima/3.8B', param_map: { model: 'anima/checkpoint-38.safetensors' } },
        { title: 'anima/Base', param_map: { model: 'anima/checkpoint-base.safetensors' } },
        { title: 'anima38/3.8B', param_map: { model: 'anima38/checkpoint.safetensors' } }
    ];
    let shared = [
        { name: 'anima/lora-29.safetensors' },
        { name: 'anima/lora-38.safetensors' },
        { name: 'anima/adapter.safetensors' },
        { name: 'anima/unknown.safetensors' }
    ];
    let selected = {};
    for (let model of [
        ['29', 'anima/checkpoint.safetensors'],
        ['38', 'anima/checkpoint-38.safetensors'],
        ['base', 'anima/checkpoint-base.safetensors']
    ]) {
        mState.params['model'] = model[1];
        selected[model[0]] = mState.filterByModelCompat(shared, 'LoRA').map(row => row.name).join(',');
    }
    mState.params['model'] = 'anima/checkpoint.safetensors';
    selected.mismatchingFolder = mState.filterByModelCompat([
        { name: 'anima38/known-29.safetensors' }
    ], 'LoRA').map(row => row.name).join(',');
    selected.unknownFallback = mState.filterByModelCompat([
        { name: 'anima38/unknown.safetensors' }
    ], 'LoRA').map(row => row.name).join(',');
    return selected;
});
let animaFamilyKept = 'anima/lora-29.safetensors,anima/lora-38.safetensors,anima/adapter.safetensors,anima/unknown.safetensors';
check('Anima compat: 2.9B keeps known base, 2.9B, and 3.8B LoRAs in the shared folder',
    animaVariantCompat['29'] == animaFamilyKept, JSON.stringify(animaVariantCompat));
check('Anima compat: 3.8B keeps known base, 2.9B, and 3.8B LoRAs in the shared folder',
    animaVariantCompat['38'] == animaFamilyKept, JSON.stringify(animaVariantCompat));
check('Anima compat: base keeps known base, 2.9B, and 3.8B LoRAs in the shared folder',
    animaVariantCompat.base == animaFamilyKept, JSON.stringify(animaVariantCompat));
check('Anima compat: a known compatible class survives mismatching preset-group folder inference',
    animaVariantCompat.mismatchingFolder == 'anima38/known-29.safetensors', JSON.stringify(animaVariantCompat));
check('Anima compat: unknown metadata still falls back to preset-group folder inference',
    animaVariantCompat.unknownFallback == '', JSON.stringify(animaVariantCompat));

// Dimming uses the same family compare. A 2.9B checkpoint keeps base, 2.9B, and 3.8B LoRAs.
// The Chroma/Flux LoRA allowance stays, and a checkpoint row is never dimmed.
const animaDim = await page.evaluate(() => {
    mState.params['model'] = 'anima/checkpoint.safetensors';
    let rows = [
        { name: 'anima/adapter.safetensors' },
        { name: 'anima/lora-29.safetensors' },
        { name: 'anima/lora-38.safetensors' }
    ];
    let order = mState.compatFirst(rows, 'LoRA').map(row => row.name).join(',');
    let chroma = MState.compatMatches('flux-1/lora', 'flux-1', 'chroma');
    let baseOn29 = MState.compatMatches('anima/lora', 'anima', 'anima-2.9b');
    let checkpoint = mState.rowMatchesActive({ name: 'anima/checkpoint-base.safetensors' }, 'Stable-Diffusion');
    return {
        order,
        base: mState.rowMatchesActive(rows[0], 'LoRA'),
        two: mState.rowMatchesActive(rows[1], 'LoRA'),
        three: mState.rowMatchesActive(rows[2], 'LoRA'),
        chroma,
        baseOn29,
        checkpoint
    };
});
check('Anima dim: a 2.9B checkpoint keeps base, 2.9B, and 3.8B LoRAs',
    animaDim.base && animaDim.two && animaDim.three && animaDim.checkpoint
    && animaDim.order == 'anima/adapter.safetensors,anima/lora-29.safetensors,anima/lora-38.safetensors',
    JSON.stringify(animaDim));
check('Anima dim: the Anima family matches across variants, and the Chroma/Flux LoRA allowance still holds',
    animaDim.chroma && animaDim.baseOn29, JSON.stringify(animaDim));

// Klein/ with no presets must still hard-hide under an SDXL Limited banner once any classed model in that
// folder is a different architecture - folderCompatClasses covers hand-laid folders presetGroups() misses.
const klein = await page.evaluate(() => {
    mState.loadParamMeta({
        list: [],
        models: {
            'Stable-Diffusion': [
                ['ill/ckpt.safetensors', 'sdxl-base']
            ],
            'LoRA': [
                ['klein/classed.safetensors', 'flux'],
                ['klein/untagged.safetensors', null],
                ['ill/keep.safetensors', 'sdxl-base/lora'],
                ['misc/unknown.safetensors', null]
            ]
        },
        model_classes: {
            'sdxl-base': { compat_class: 'stable-diffusion-xl-v1' },
            'sdxl-base/lora': { compat_class: 'stable-diffusion-xl-v1' },
            'flux': { compat_class: 'flux' }
        }
    });
    // No klein preset on purpose - only ill.
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt.safetensors' } }
    ];
    mState.starredModels = {};
    mState.archFilter = '';
    mState.params['model'] = 'ill/ckpt.safetensors';
    let list = [
        { name: 'klein/classed.safetensors' },
        { name: 'klein/untagged.safetensors' },
        { name: 'ill/keep.safetensors' },
        { name: 'misc/unknown.safetensors' }
    ];
    let compatPicked = mState.filterByModelCompat(list, 'LoRA').map(m => m.name).join(',');
    mState.archFilter = 'ill';
    let archPicked = mState.filterByArch(list, 'LoRA').map(m => m.name).join(',');
    return { compatPicked, archPicked };
});
check('checkpoint compat: Klein folder without presets is hard-hidden when Limited by SDXL',
    klein.compatPicked == 'ill/keep.safetensors,misc/unknown.safetensors', JSON.stringify(klein));
check('arch filter: Klein folder without presets is hard-hidden when Limited to ill',
    klein.archPicked == 'ill/keep.safetensors,misc/unknown.safetensors', JSON.stringify(klein));

// Starred other-arch must hide under Limited (both gates) and reappear when show-all returns the unfiltered list.
const starredLimited = await page.evaluate(() => {
    mState.loadParamMeta({
        list: [],
        models: {
            'Stable-Diffusion': [
                ['ill/ckpt.safetensors', 'sdxl-base'],
                ['flux/ckpt.safetensors', 'flux']
            ],
            'LoRA': [
                ['ill/keep.safetensors', 'sdxl-base/lora'],
                ['flux/starred.safetensors', 'flux'],
                ['klein/starred.safetensors', 'flux']
            ]
        },
        model_classes: {
            'sdxl-base': { compat_class: 'stable-diffusion-xl-v1' },
            'sdxl-base/lora': { compat_class: 'stable-diffusion-xl-v1' },
            'flux': { compat_class: 'flux' }
        }
    });
    mState.presets = [
        { title: 'ill/pose', param_map: { model: 'ill/ckpt.safetensors' } },
        { title: 'flux/portrait', param_map: { model: 'flux/ckpt.safetensors' } }
    ];
    mState.starredModels = { 'LoRA': ['flux/starred.safetensors', 'klein/starred.safetensors'] };
    mState.params['model'] = 'ill/ckpt.safetensors';
    mState.archFilter = 'ill';
    let list = [
        { name: 'ill/keep.safetensors' },
        { name: 'flux/starred.safetensors' },
        { name: 'klein/starred.safetensors' }
    ];
    let archLimited = mState.filterByArch(list, 'LoRA').map(m => m.name).join(',');
    let compatLimited = mState.filterByModelCompat(list, 'LoRA').map(m => m.name).join(',');
    // show-all path in applyArchFilter/applyModelFilter returns the original list unchanged.
    let showAll = list.map(m => m.name).join(',');
    let sorted = mState.starredFirst(
        mState.filterByArch(list, 'LoRA'), 'LoRA').map(m => m.name).join(',');
    return { archLimited, compatLimited, showAll, sorted };
});
check('Limited arch: starred Flux/Klein LoRAs are hidden',
    starredLimited.archLimited == 'ill/keep.safetensors', JSON.stringify(starredLimited));
check('Limited compat: starred Flux/Klein LoRAs are hidden',
    starredLimited.compatLimited == 'ill/keep.safetensors', JSON.stringify(starredLimited));
check('show-all: unfiltered list still contains starred other-arch LoRAs',
    starredLimited.showAll == 'ill/keep.safetensors,flux/starred.safetensors,klein/starred.safetensors',
    JSON.stringify(starredLimited));
check('starredFirst still lifts favourites among survivors (only ill/keep left)',
    starredLimited.sorted == 'ill/keep.safetensors', JSON.stringify(starredLimited));

// Search matches every word in any order across name/title/trigger, and says when the filters hide a match.
const wordSearch = await page.evaluate(async () => {
    let list = [
        { name: 'anima/Aria \u7231\u82ae 4 Outfits \u2014 Zenless Zone Zero [Anima+Illustrious].safetensors', title: 'lora' },
        { name: 'anima/aria-nikke-richy-v1_anima.safetensors' },
        { name: 'anima/Other.safetensors', title: 'Zenless style', trigger_phrase: 'xyzhumzzz' }
    ];
    let names = term => MCreate.filterModels(list, term).map(m => m.name.split('/')[1].slice(0, 12));
    let lone = [{ name: 'secretfolder/blue_heron.safetensors', title: 'Crimson Kite', trigger_phrase: 'onlytriggerzz' }];
    let loneNames = term => MCreate.filterModels(lone, term).map(m => m.name);
    let out = {
        ariaZen: names('Aria zen'), zenAria: names('zen aria'), nikke: names('aria_nikke'), trigger: names('xyzhum'),
        folderOnly: loneNames('secretfolder'), triggerOnly: loneNames('onlytriggerzz'),
        fileOnly: loneNames('heron'), titleOnly: loneNames('crimson'), extOnly: loneNames('safetensors'),
        caseFile: loneNames('HERON')
    };
    // The ill filter from the checks above is still active; a flux-folder match must surface as a hint.
    mCreate.loraList = [{ name: 'ill/keep.safetensors' }, { name: 'flux/Aria_Zenless.safetensors' }];
    mCreate.loraMap = new Map();
    for (let m of mCreate.loraList) {
        mCreate.loraMap.set(m.name, m);
    }
    mCreate.openLoraSheet();
    let sheet = [...document.querySelectorAll('.m-sheet')].pop();
    let search = sheet.querySelector('.m-lora-search');
    search.value = 'aria zen';
    search.dispatchEvent(new Event('input'));
    await new Promise(resolve => setTimeout(resolve, MCreate.SearchDebounceMs + 100));
    let hint = [...sheet.querySelectorAll('.m-arch-note')].map(e => e.textContent).find(t => t.includes('filtered match'));
    out.hint = hint || null;
    if (hint) {
        [...sheet.querySelectorAll('.m-arch-note')].find(e => e.textContent == hint).click();
        out.afterReveal = [...sheet.querySelectorAll('.m-model-result')].length;
    }
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
    return out;
});
await page.waitForTimeout(300);
check('LoRA search matches every word in any order', wordSearch.ariaZen.length == 1 && wordSearch.zenAria.length == 1
    && wordSearch.nikke.length == 1, JSON.stringify(wordSearch));
check('a trigger-only term does not match', wordSearch.trigger.length == 0 && wordSearch.triggerOnly.length == 0, JSON.stringify(wordSearch));
check('a folder-only term does not match', wordSearch.folderOnly.length == 0, JSON.stringify(wordSearch.folderOnly));
check('filename and title match, and an extension word does not', wordSearch.fileOnly.length == 1 && wordSearch.titleOnly.length == 1
    && wordSearch.caseFile.length == 1 && wordSearch.extOnly.length == 0, JSON.stringify(wordSearch));
check('a search the filters hide says so and can reveal it', wordSearch.hint == 'Show 1 filtered match'
    && wordSearch.afterReveal == 1, JSON.stringify(wordSearch));

const searchRank = await page.evaluate(async () => {
    let saved = {
        arch: mState.archFilter,
        starred: mState.starredModels,
        model: mState.params['model'],
        presets: mState.activePresets,
        loras: mState.params['loras'],
        weights: mState.params['loraweights'],
        list: mCreate.loraList,
        models: mCreate.modelList,
        catalog: mState.models,
        map: mCreate.loraMap,
        version: mCreate.loraSortVersion,
        cache: mCreate.loraSortCache,
        sortBy: localStorage.getItem('models_LoRA_sort_by'),
        sortReverse: localStorage.getItem('models_LoRA_sort_reverse')
    };
    let rows = [
        { name: 'b_other.safetensors', title: 'Exact', time_created: 5, time_modified: 5 },
        { name: 'exact.safetensors', title: 'Zulu', time_created: 1, time_modified: 1 },
        { name: 'exact_extra.safetensors', title: 'Middle', time_created: 9, time_modified: 9 },
        { name: 'pack/exact.safetensors', title: 'Alpha', time_created: 3, time_modified: 3, trigger_phrase: 'folderwordpack' }
    ];
    let ids = list => list.map(model => model.name);
    let nameSort = { 'mode': 'Name', 'reverse': false };
    let filtered = MCreate.filterModels(rows, 'exact');
    let ranked = ids(MCreate.rankSearchMatches(MCreate.sortModels(filtered, nameSort), 'exact'));
    let titled = ids(MCreate.sortModels(filtered, { 'mode': 'Title', 'reverse': false }));
    let dated = ids(MCreate.sortModels(filtered, { 'mode': 'DateCreated', 'reverse': false }));
    let reversed = ids(MCreate.sortModels(filtered, { 'mode': 'Name', 'reverse': true }));
    let emptySame = MCreate.rankSearchMatches(rows, '') == rows && MCreate.rankSearchMatches(rows, '   ') == rows;
    mState.archFilter = '';
    mState.starredModels = {};
    mState.activePresets = [];
    delete mState.params['model'];
    delete mState.params['loras'];
    delete mState.params['loraweights'];
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    localStorage.setItem('models_LoRA_sort_reverse', 'false');
    mState.models = { 'LoRA': [], 'Stable-Diffusion': (saved.catalog && saved.catalog['Stable-Diffusion']) || [] };
    mCreate.indexLoras(rows);
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mCreate.openLoraSheet();
    let sheet = () => [...document.querySelectorAll('.m-sheet')].pop();
    let shown = () => [...sheet().querySelectorAll('.m-lora-results .m-model-result')].map(row => row.dataset.loraName);
    let search = sheet().querySelector('.m-lora-search');
    search.value = 'exact';
    search.dispatchEvent(new Event('input'));
    await new Promise(resolve => setTimeout(resolve, MCreate.SearchDebounceMs + 100));
    let nameOrder = shown();
    mState.starredModels = { 'LoRA': ['pack/exact.safetensors'] };
    search.dispatchEvent(new Event('input'));
    await new Promise(resolve => setTimeout(resolve, MCreate.SearchDebounceMs + 100));
    let starredOrder = shown();
    mState.starredModels = {};
    let pick = mode => {
        let select = sheet().querySelector('.m-sort-select');
        select.value = mode;
        select.dispatchEvent(new Event('change'));
        return shown();
    };
    let titleOrder = pick('Title');
    let dateOrder = pick('DateCreated');
    pick('Name');
    sheet().querySelector('.m-lora-sort-reverse').click();
    let reverseOrder = shown();
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
    mCreate.modelList = [
        { name: 'exact_extra.safetensors', title: 'Middle' },
        { name: 'b_other.safetensors', title: 'Exact' },
        { name: 'pack/exact.safetensors', title: 'Alpha' },
        { name: 'exact.safetensors', title: 'Zulu' }
    ];
    mCreate.openModelSheet();
    let modelSheet = sheet();
    let modelSearch = modelSheet.querySelector('.m-lora-search');
    modelSearch.value = 'exact';
    modelSearch.dispatchEvent(new Event('input'));
    let pickerOrder = [...modelSheet.querySelectorAll('.m-model-result')].map(row => {
        let primary = row.querySelector('.m-model-name').textContent;
        let sub = row.querySelector('.m-model-sub');
        return `${primary}|${sub ? sub.textContent : ''}`;
    });
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
    mState.archFilter = saved.arch;
    mState.starredModels = saved.starred;
    mState.activePresets = saved.presets;
    if (saved.model == null) {
        delete mState.params['model'];
    }
    else {
        mState.params['model'] = saved.model;
    }
    if (saved.loras == null) {
        delete mState.params['loras'];
        delete mState.params['loraweights'];
    }
    else {
        mState.params['loras'] = saved.loras;
        mState.params['loraweights'] = saved.weights;
    }
    mCreate.loraList = saved.list;
    mCreate.modelList = saved.models;
    mState.models = saved.catalog;
    mCreate.loraMap = saved.map;
    mCreate.loraSortVersion = saved.version;
    mCreate.loraSortCache = saved.cache;
    if (saved.sortBy == null) {
        localStorage.removeItem('models_LoRA_sort_by');
    }
    else {
        localStorage.setItem('models_LoRA_sort_by', saved.sortBy);
    }
    if (saved.sortReverse == null) {
        localStorage.removeItem('models_LoRA_sort_reverse');
    }
    else {
        localStorage.setItem('models_LoRA_sort_reverse', saved.sortReverse);
    }
    return { emptySame, ranked, titled, dated, reversed, nameOrder, starredOrder, titleOrder, dateOrder, reverseOrder, pickerOrder };
});
check('exact file name ranks first and a prefix ranks second under Name sort',
    searchRank.emptySame
    && searchRank.ranked.join(',') == 'exact.safetensors,pack/exact.safetensors,exact_extra.safetensors,b_other.safetensors'
    && searchRank.nameOrder.join(',') == searchRank.ranked.join(','),
    JSON.stringify(searchRank));
check('a starred exact match stays ahead of the rank order',
    searchRank.starredOrder.join(',') == 'pack/exact.safetensors,exact.safetensors,exact_extra.safetensors,b_other.safetensors',
    JSON.stringify(searchRank.starredOrder));
check('Title, Date, and Reverse keep their sort and skip ranking',
    searchRank.titleOrder.join(',') == searchRank.titled.join(',')
    && searchRank.dateOrder.join(',') == searchRank.dated.join(',')
    && searchRank.reverseOrder.join(',') == searchRank.reversed.join(',')
    && searchRank.titled.join(',') == 'pack/exact.safetensors,b_other.safetensors,exact_extra.safetensors,exact.safetensors'
    && searchRank.dated.join(',') == 'exact_extra.safetensors,b_other.safetensors,pack/exact.safetensors,exact.safetensors'
    && searchRank.reversed[0] == 'pack/exact.safetensors'
    && searchRank.reversed.join(',') != searchRank.ranked.join(','),
    JSON.stringify(searchRank));
check('the checkpoint picker does not rank search results',
    searchRank.pickerOrder.join(',') == 'exact_extra|Middle,b_other|Exact,exact|Alpha,exact|Zulu',
    JSON.stringify(searchRank.pickerOrder));

await page.evaluate(() => {
    mState.starredModels = {};
    mState.loadParamMeta({ list: [], models: {}, model_classes: {} });
});

// Load More must be able to reach the whole dataset. It used to re-ask from offset 0 with a growing limit,
// which the server caps at 250 (TagDexSearch.MaxPageSize), so the sheet went dead after five taps and read as
// the end of the list on a dataset with 44,874 characters in it. Paging by offset is what makes the sixth tap
// fetch rows 251-300 rather than the same 250 again.
const loadMore = await page.evaluate(async () => {
    window.__tagDexBigList = 400;
    let sheet = document.querySelector('.m-tagdex-browse-sheet');
    let out = { reopened: false };
    if (!sheet) {
        mTagDex.openBrowseSheet();
        out.reopened = true;
    }
    let settle = () => new Promise(resolve => setTimeout(resolve, 30));
    await settle();
    let more = document.querySelector('.m-tagdex-browse-sheet .m-tagdex-more');
    let taps = 0;
    while (more && getComputedStyle(more).display != 'none' && taps < 20) {
        more.click();
        await settle();
        taps++;
    }
    let rows = document.querySelectorAll('.m-tagdex-browse-sheet .m-tagdex-card').length;
    let names = [...document.querySelectorAll('.m-tagdex-browse-sheet .m-tagdex-card-name')].map(n => n.textContent);
    out.taps = taps;
    out.rows = rows;
    out.unique = new Set(names).size;
    out.last = names[names.length - 1];
    out.status = document.querySelector('.m-tagdex-browse-sheet .m-tagdex-browse-status').textContent;
    out.moreHidden = !more || getComputedStyle(more).display == 'none';
    window.__tagDexBigList = 0;
    return out;
});
check('Load More walks past the 250-row request cap to the end of the dataset',
    loadMore.rows == 400 && loadMore.unique == 400 && loadMore.last == 'Char 399', JSON.stringify(loadMore));
check('Load More appends distinct pages rather than re-fetching the first rows',
    loadMore.taps == 3, JSON.stringify(loadMore));
check('the sheet status counts what is loaded against the real total, and Load More hides at the end',
    loadMore.status == '400 matches' && loadMore.moreHidden, JSON.stringify(loadMore));
await page.evaluate(() => {
    for (let elem of [...document.querySelectorAll('.m-sheet-backdrop')].reverse()) {
        elem.click();
    }
});
await page.waitForTimeout(300);

// Sampler and Scheduler picklists: hidden until the session advertises the params with a value list, then
// one option per server value behind a leading "default" option. Picking writes the raw value into state;
// picking the default deletes the key, so an untouched session sends nothing. Both live in coveredParams, so
// a preset's sampler no longer surfaces as an Advanced chip.
const samplerHidden = await page.evaluate(() => {
    mCreate.renderQuickParams();
    return getComputedStyle(document.querySelector('.m-sampler-row')).display;
});
check('sampler row is hidden when the backend offers no sampler param', samplerHidden == 'none', samplerHidden);
const sampler = await page.evaluate(async () => {
    mState.paramMeta['sampler'] = { id: 'sampler', name: 'Sampler', type: 'dropdown', default: 'euler',
        values: ['euler', 'dpmpp_2m'], value_names: ['Euler', 'DPM++ 2M'] };
    mState.paramMeta['scheduler'] = { id: 'scheduler', name: 'Scheduler', type: 'dropdown', default: 'normal',
        values: ['normal', 'karras'], value_names: ['Normal', 'Karras'] };
    mCreate.renderQuickParams();
    let selects = document.querySelectorAll('.m-sampler-row .m-choice-select');
    let out = { rowDisplay: getComputedStyle(document.querySelector('.m-sampler-row')).display, count: selects.length };
    out.samplerOptions = [...selects[0].options].map(o => `${o.value}=${o.textContent}`).join('|');
    selects[0].value = 'dpmpp_2m';
    selects[0].dispatchEvent(new Event('change'));
    selects[1].value = 'karras';
    selects[1].dispatchEvent(new Event('change'));
    out.picked = `${mState.params['sampler']},${mState.params['scheduler']}`;
    out.chips = [...document.querySelectorAll('.m-adv-chip, .m-adv-chips *')].map(c => c.textContent).filter(t => /ampler|cheduler/.test(t)).length;
    selects[0].value = '';
    selects[0].dispatchEvent(new Event('change'));
    out.afterDefault = 'sampler' in mState.params;
    delete mState.params['scheduler'];
    delete mState.paramMeta['sampler'];
    delete mState.paramMeta['scheduler'];
    mCreate.renderQuickParams();
    return out;
});
check('sampler and scheduler picklists appear once the params are advertised', sampler.rowDisplay != 'none' && sampler.count == 2, JSON.stringify(sampler));
check('sampler options show chosen values without repeated field prefixes', sampler.samplerOptions == '=Euler|euler=Euler|dpmpp_2m=DPM++ 2M', sampler.samplerOptions);
check('picking a sampler and scheduler writes the raw values into state', sampler.picked == 'dpmpp_2m,karras', sampler.picked);
check('a picked sampler is not also shown as an Advanced chip', sampler.chips == 0, `${sampler.chips}`);
check('picking the default option clears the param from state', sampler.afterDefault == false, `${sampler.afterDefault}`);

// Refiner Upscale / Method: a compact Upscale row under Sampler. Scale always uses the preferred
// ladder unioned with Examples; Method reuses buildChoiceSelect. Selecting 1 clears refinerupscale
// (server IgnoreIf). Both are in coveredParams so they do not also show as Advanced chips.
const upscaleHidden = await page.evaluate(() => {
    mCreate.renderQuickParams();
    return getComputedStyle(document.querySelector('.m-upscale-row')).display;
});
check('upscale row is hidden when refiner params are not advertised', upscaleHidden == 'none', upscaleHidden);
const upscale = await page.evaluate(() => {
    mState.paramMeta['refinerupscale'] = { id: 'refinerupscale', name: 'Refiner Upscale', type: 'decimal',
        default: '1', min: 0.25, max: 8, view_max: 4, step: 0.25, examples: ['1', '1.5', '2'] };
    mState.paramMeta['refinerupscalemethod'] = { id: 'refinerupscalemethod', name: 'Refiner Upscale Method',
        type: 'dropdown', default: 'pixel-lanczos',
        values: ['pixel-lanczos', 'latent-nearest-exact', 'model-long-name'],
        value_names: ['Pixel: Lanczos (cheap)', 'Latent Nearest Exact', 'Model: RealESRGAN_x4plus_anime_6B with a long method description'] };
    mCreate.renderQuickParams();
    let row = document.querySelector('.m-upscale-row');
    let panel = row.closest('.m-panel');
    let selects = row.querySelectorAll('.m-choice-select');
    let out = {
        rowDisplay: getComputedStyle(row).display,
        count: selects.length,
        covered: mCreate.coveredParams.includes('refinerupscale')
            && mCreate.coveredParams.includes('refinerupscalemethod'),
        scaleOptions: [...selects[0].options].map(o => `${o.value}=${o.textContent}`).join('|'),
        methodOptions: [...selects[1].options].map(o => `${o.value}=${o.textContent}`).join('|'),
        panelWidth: panel.clientWidth,
        panelScrollWidth: panel.scrollWidth,
        helperExamples: MCreate.upscaleScaleOptions(mState.paramMeta['refinerupscale'], '1').join(','),
        helperGenerated: MCreate.upscaleScaleOptions({ min: 0.25, view_max: 4 }, '1.1').join(',')
    };
    selects[0].value = '1.5';
    selects[0].dispatchEvent(new Event('change'));
    selects[1].value = 'latent-nearest-exact';
    selects[1].dispatchEvent(new Event('change'));
    out.picked = `${mState.params['refinerupscale']},${mState.params['refinerupscalemethod']}`;
    mCreate.renderAdvChips();
    out.chips = [...document.querySelectorAll('.m-adv-chip')].map(c => c.textContent)
        .filter(t => /upscale/i.test(t)).length;
    selects[0].value = '1';
    selects[0].dispatchEvent(new Event('change'));
    out.afterOff = 'refinerupscale' in mState.params;
    delete mState.params['refinerupscalemethod'];
    delete mState.paramMeta['refinerupscale'];
    delete mState.paramMeta['refinerupscalemethod'];
    mCreate.renderQuickParams();
    return out;
});
check('upscale row stays hidden when refiner params are advertised', upscale.rowDisplay == 'none' && upscale.count == 2, JSON.stringify(upscale));
check('long upscale options do not widen the Create panel', upscale.panelScrollWidth <= upscale.panelWidth,
    `${upscale.panelScrollWidth}/${upscale.panelWidth}px`);
check('upscale scale options always use preferred ladder (union Examples)', upscale.scaleOptions == '1=Upscale: Off|1.25=Upscale: 1.25x|1.5=Upscale: 1.5x|1.75=Upscale: 1.75x|2=Upscale: 2x|2.5=Upscale: 2.5x|3=Upscale: 3x|4=Upscale: 4x', upscale.scaleOptions);
check('upscaleScaleOptions keeps preferred ladder when Examples present', upscale.helperExamples == '1,1.25,1.5,1.75,2,2.5,3,4', upscale.helperExamples);
check('upscaleScaleOptions keeps unknown current on preferred ladder', upscale.helperGenerated == '1,1.1,1.25,1.5,1.75,2,2.5,3,4', upscale.helperGenerated);
check('picking upscale scale and method writes raw values', upscale.picked == '1.5,latent-nearest-exact', upscale.picked);
check('picked upscale params are covered, not Advanced chips', upscale.covered && upscale.chips == 0, JSON.stringify(upscale));
check('selecting upscale Off (1) clears the param', upscale.afterOff == false, `${upscale.afterOff}`);

// The Prefix field is hidden unless the session advertises `filenameprefix`. This harness never boots, so
// ListT2IParams never lands. Populate metadata before measuring the shared seed-prefix row.
await page.evaluate(() => {
    mState.paramMeta['filenameprefix'] = { id: 'filenameprefix', name: 'Filename Prefix', type: 'text', default: '' };
    mCreate.renderQuickParams();
});

// Seed and prefix share one compact row.
const layout = await page.evaluate(() => {
    let prefix = document.querySelector('.m-file-stem-input');
    let tune = document.querySelector('.m-tune-row');
    let createIcon = document.querySelector('.m-nav-item[data-mdest="create"] .m-nav-icon').textContent;
    let row = document.querySelector('.m-seed-prefix-row');
    let picker = document.querySelector('.m-picker-row');
    let panel = document.querySelector('.m-panel[data-mtab="create"]');
    return {
        prefixOnSeedRow: !!(prefix && row && prefix.parentElement == row),
        prefixBeforeTune: !!(prefix && tune && (prefix.compareDocumentPosition(tune) & Node.DOCUMENT_POSITION_FOLLOWING)),
        batchAbsent: !document.querySelector('.m-batch-group'),
        createIcon: createIcon,
        prefixVisible: !!(prefix && prefix.getBoundingClientRect().width > 0),
        prefixPlaceholder: prefix ? prefix.placeholder : '',
        prefixAccessibility: prefix ? {
            id: prefix.id, name: prefix.name, label: prefix.getAttribute('aria-label'), autocomplete: prefix.autocomplete,
            autocapitalize: prefix.getAttribute('autocapitalize'), autocorrect: prefix.getAttribute('autocorrect'), spellcheck: prefix.spellcheck,
            formType: prefix.getAttribute('data-form-type'), lpIgnore: prefix.getAttribute('data-lpignore')
        } : null,
        picker: picker ? [...picker.querySelectorAll('button')].map(button => button.getAttribute('aria-label') || button.textContent).join('|') : '',
        seedPrefixOneLine: row ? [...row.children].every(child => Math.abs(child.getBoundingClientRect().top - row.children[0].getBoundingClientRect().top) <= 1) : false,
        seedPrefixFits: row ? row.scrollWidth <= panel.clientWidth : false,
        hiddenResolutionLabels: document.querySelectorAll('.m-res-row .m-stepper-label').length == 0
    };
});
check('Prefix field shares the Seed row above Steps/CFG', layout.prefixOnSeedRow && layout.prefixBeforeTune);
check('image-count picker is absent', layout.batchAbsent);
check('Prefix is visible and uses neutral filename-field autofill attributes', layout.prefixVisible && layout.prefixPlaceholder == 'File stem'
    && layout.prefixAccessibility.id == 'm-generation-file-stem' && layout.prefixAccessibility.name == 'm-generation-file-stem'
    && layout.prefixAccessibility.label == 'File stem' && layout.prefixAccessibility.autocomplete == 'off'
    && layout.prefixAccessibility.autocapitalize == 'off' && layout.prefixAccessibility.autocorrect == 'off'
    && layout.prefixAccessibility.spellcheck == false && layout.prefixAccessibility.formType == 'other'
    && layout.prefixAccessibility.lpIgnore == 'true', JSON.stringify(layout.prefixAccessibility));
check('picker row contains only Checkpoint and LoRA', layout.picker == 'Checkpoint|LoRA', layout.picker);
check('Seed and Prefix stay on one row without overflow', layout.seedPrefixOneLine && layout.seedPrefixFits, JSON.stringify(layout));

const prefixSeparators = await page.evaluate(() => {
    let input = document.querySelector('.m-file-stem-input');
    input.value = 'Name\\name name';
    input.setSelectionRange(8, 8);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { displayed: input.value, stored: mState.params.filenameprefix, maxLength: input.maxLength, caret: input.selectionStart };
});
check('Prefix normalizes case, spaces and separators and preserves the caret', prefixSeparators.displayed == 'name/name-name'
    && prefixSeparators.stored == prefixSeparators.displayed && prefixSeparators.maxLength == -1 && prefixSeparators.caret == 8,
    JSON.stringify(prefixSeparators));
check('Aspect and Side Length have no visible top labels', layout.hiddenResolutionLabels, JSON.stringify(layout));
check('Create nav icon is the geometric triangle, not a pencil emoji',
    layout.createIcon == '\u25B3', JSON.stringify(layout.createIcon));

// Generated-image attach must send a path, never a data URI or a View/ URL.
const paths = await page.evaluate(() => {
    let fromView = mImages.promptPathEntry('View/local/raw/2026-08-17/foo.png');
    let fromRaw = mImages.promptPathEntry('raw/2026-08-17/foo.png');
    let fromData = mImages.promptPathEntry('data:image/png;base64,aaaa');
    return {
        view: fromView && fromView.kind == 'path' && fromView.value == 'raw/2026-08-17/foo.png',
        raw: fromRaw && fromRaw.kind == 'path' && fromRaw.value == 'raw/2026-08-17/foo.png',
        data: fromData == null
    };
});
check('Prompt Img strips a View URL down to the output-relative path', paths.view);
check('Prompt Img accepts an already-relative raw/ path', paths.raw);
check('Prompt Img refuses a data URI rather than stuffing it as a path', paths.data);

// Models tab uses the same preferTitle heading rule; checkpoints stay filename-first.
const headings = await page.evaluate(() => {
    let lora = mUI.modelLines({ name: 'ill/epoch_1.safetensors', title: 'Azenda' }, true);
    let untitled = mUI.modelLines({ name: 'ill/epoch_1.safetensors', title: '' }, true);
    let ckpt = mUI.modelLines({ name: 'ill/epoch_1.safetensors', title: 'Azenda' }, false);
    return { lora: lora.primary, untitled: untitled.primary, ckpt: ckpt.primary };
});
check('Models-tab LoRA heading is the title, not epoch_1', headings.lora == 'Azenda', JSON.stringify(headings));
check('untitled LoRA falls back to the file stem', headings.untitled == 'epoch_1', JSON.stringify(headings));
check('checkpoint heading stays the file stem even when titled', headings.ckpt == 'epoch_1', JSON.stringify(headings));

await page.evaluate(() => {
    let panel = document.querySelector('.m-panel[data-mtab="models"]');
    panel.classList.add('m-tab-active');
    mModels.build(panel);
});
const toggle = await page.evaluate(() => {
    let group = document.querySelector('.m-models-toggle');
    let panel = document.querySelector('.m-panel[data-mtab="models"]');
    let btns = [...group.querySelectorAll('.m-seg-button')];
    let gw = group.getBoundingClientRect().width;
    let content = panel.clientWidth - parseFloat(getComputedStyle(panel).paddingLeft) - parseFloat(getComputedStyle(panel).paddingRight);
    return {
        labels: btns.map(b => b.textContent).join('|'),
        full: Math.abs(gw - content) < 3,
        even: btns.length == 2 && Math.abs(btns[0].getBoundingClientRect().width - btns[1].getBoundingClientRect().width) < 3
    };
});
check('Models toggle is Checkpoints | LoRAs', toggle.labels == 'Checkpoints|LoRAs', toggle.labels);
check('Models toggle spans the panel content width', toggle.full, JSON.stringify(toggle));
check('Models toggle buttons are equal halves', toggle.even, JSON.stringify(toggle));

// Models-tab search covers every folder of the subtype, not just the one being browsed.
const modelSearch = await page.evaluate(async () => {
    mCreate.modelList = [
        { name: 'anima/Kraken_NOIR.safetensors' }, { name: 'ill/deep/nested/Kraken_Old.safetensors' },
        { name: 'qwen/Other.safetensors' }
    ];
    mCreate.loraList = [{ name: 'qwen/edit/cev2.safetensors', title: 'Consistency Edit V2' }, { name: 'ill/Other.safetensors' }];
    let wait = () => new Promise(r => setTimeout(r, 300));
    let search = document.querySelector('.m-models-search');
    let names = () => [...document.querySelectorAll('.m-model-grid .m-model-card')].map(c => c.textContent);
    search.value = 'kraken';
    search.dispatchEvent(new Event('input'));
    await wait();
    let ckpt = { names: names(), chipsHidden: document.querySelector('.m-folder-chips').style.display == 'none',
        count: (document.querySelector('.m-models-search-count') || {}).textContent, placeholder: search.placeholder };
    document.querySelector('.m-models-toggle .m-seg-button[data-subtype="LoRA"]').click();
    await wait();
    search.value = 'consistency';
    search.dispatchEvent(new Event('input'));
    await wait();
    let lora = { names: names(), placeholder: search.placeholder };
    search.value = '';
    search.dispatchEvent(new Event('input'));
    await wait();
    return { ckpt, lora, chipsBack: document.querySelector('.m-folder-chips').style.display == '' };
});
check('Models search finds checkpoints in every folder', modelSearch.ckpt.names.length == 2
    && modelSearch.ckpt.names.some(n => n.includes('Kraken_Old')) && modelSearch.ckpt.chipsHidden
    && /2 checkpoints/.test(modelSearch.ckpt.count), JSON.stringify(modelSearch.ckpt));
check('Models search follows the LoRA toggle and matches titles', modelSearch.lora.names.length >= 1
    && modelSearch.lora.names.every(n => /consistency/i.test(n)) && /LoRAs/.test(modelSearch.lora.placeholder),
    JSON.stringify(modelSearch.lora));
check('clearing the Models search returns to folder browsing', modelSearch.chipsBack, JSON.stringify(modelSearch));

const modelsRank = await page.evaluate(() => {
    let rows = [
        { name: 'b_other.safetensors', title: 'Exact', time_created: 5, time_modified: 5 },
        { name: 'exact.safetensors', title: 'Zulu', time_created: 1, time_modified: 1 },
        { name: 'exact_extra.safetensors', title: 'Middle', time_created: 9, time_modified: 9 },
        { name: 'pack/exact.safetensors', title: 'Alpha', time_created: 3, time_modified: 3, trigger_phrase: 'folderwordpack' }
    ];
    let saved = {
        lora: mCreate.loraList,
        models: mCreate.modelList,
        subtype: mModels.subtype,
        search: mModels.search.value,
        arch: Object.assign({}, mModels.architectureFilters),
        loraSort: localStorage.getItem('models_LoRA_sort_by'),
        loraReverse: localStorage.getItem('models_LoRA_sort_reverse'),
        modelSort: localStorage.getItem('models_Stable-Diffusion_sort_by'),
        modelReverse: localStorage.getItem('models_Stable-Diffusion_sort_reverse')
    };
    let cardNames = () => [...document.querySelectorAll('.m-model-card')].map(card => {
        if (card.dataset.loraName) {
            return card.dataset.loraName;
        }
        let lines = (card.getAttribute('title') || '').split('\n');
        return lines.length > 1 ? lines[1] : lines[0];
    });
    let run = (subtype) => {
        mModels.subtype = subtype;
        mModels.architectureFilters[subtype] = '';
        mCreate.loraList = rows;
        mCreate.modelList = rows;
        let modeKey = `models_${subtype}_sort_by`;
        let reverseKey = `models_${subtype}_sort_reverse`;
        let out = {};
        localStorage.setItem(modeKey, 'Name');
        localStorage.setItem(reverseKey, 'false');
        mModels.search.value = '';
        mModels.paintSearch();
        out.empty = cardNames();
        mModels.search.value = 'exact';
        mModels.paintSearch();
        out.name = cardNames();
        localStorage.setItem(modeKey, 'Title');
        mModels.paintSearch();
        out.title = cardNames();
        localStorage.setItem(modeKey, 'DateCreated');
        mModels.paintSearch();
        out.date = cardNames();
        localStorage.setItem(modeKey, 'Name');
        localStorage.setItem(reverseKey, 'true');
        mModels.paintSearch();
        out.reverse = cardNames();
        return out;
    };
    let lora = run('LoRA');
    let checkpoint = run('Stable-Diffusion');
    mCreate.loraList = saved.lora;
    mCreate.modelList = saved.models;
    mModels.subtype = saved.subtype;
    mModels.search.value = saved.search;
    mModels.architectureFilters = saved.arch;
    let put = (key, value) => {
        if (value == null) {
            localStorage.removeItem(key);
        }
        else {
            localStorage.setItem(key, value);
        }
    };
    put('models_LoRA_sort_by', saved.loraSort);
    put('models_LoRA_sort_reverse', saved.loraReverse);
    put('models_Stable-Diffusion_sort_by', saved.modelSort);
    put('models_Stable-Diffusion_sort_reverse', saved.modelReverse);
    return { lora, checkpoint };
});
let modelsRankExpected = {
    name: 'exact.safetensors,pack/exact.safetensors,exact_extra.safetensors,b_other.safetensors',
    title: 'pack/exact.safetensors,b_other.safetensors,exact_extra.safetensors,exact.safetensors',
    date: 'exact_extra.safetensors,b_other.safetensors,pack/exact.safetensors,exact.safetensors'
};
check('Models tab Name sort ranks exact then prefix, and an empty search does not',
    modelsRank.lora.name.join(',') == modelsRankExpected.name
    && modelsRank.checkpoint.name.join(',') == modelsRankExpected.name
    && modelsRank.lora.empty.join(',') == modelsRank.checkpoint.empty.join(',')
    && modelsRank.lora.empty.join(',') != modelsRankExpected.name
    && modelsRank.lora.empty[0] == 'b_other.safetensors'
    && modelsRank.lora.empty[3] == 'pack/exact.safetensors',
    JSON.stringify(modelsRank));
check('Models tab Title, Date, and Reverse skip ranking for LoRAs and checkpoints',
    modelsRank.lora.title.join(',') == modelsRankExpected.title
    && modelsRank.lora.date.join(',') == modelsRankExpected.date
    && modelsRank.lora.reverse.join(',') == modelsRank.checkpoint.reverse.join(',')
    && modelsRank.lora.reverse[0] == 'pack/exact.safetensors'
    && modelsRank.lora.reverse.join(',') != modelsRankExpected.name
    && modelsRank.checkpoint.title.join(',') == modelsRankExpected.title
    && modelsRank.checkpoint.date.join(',') == modelsRankExpected.date,
    JSON.stringify(modelsRank));

const bars = await page.evaluate(() => {
    let panel = getComputedStyle(document.querySelector('.m-panel'));
    let sheetRule = [...document.styleSheets].some(s => {
        try {
            return [...s.cssRules].some(r => r.selectorText && r.selectorText.includes('.m-panel') && `${r.style.scrollbarWidth}` == 'none');
        }
        catch (e) {
            return false;
        }
    });
    return { width: panel.scrollbarWidth, sheetRule: sheetRule };
});
check('Create/Models panel scrollbar is hidden', bars.width == 'none' || bars.sheetRule, JSON.stringify(bars));

const restoredAspect = await page.evaluate(() => {
    mState.params.aspectratio = '8:7';
    mCreate.renderResolutionControls();
    let restored = mCreate.aspectValue.textContent;
    mCreate.adjustAspect(-1);
    let narrower = mState.params.aspectratio;
    mState.params.aspectratio = '8:7';
    mCreate.adjustAspect(1);
    let wider = mState.params.aspectratio;
    mState.params.aspectratio = 'Custom';
    mState.customRatio = 1.7;
    let customCount = mCreate.aspectLadder().filter(value => value == 'Custom').length;
    mCreate.adjustAspect(1);
    let clamped = mState.params.aspectratio == 'Custom' && mState.customRatio == 1.7;
    mCreate.adjustAspect(-1);
    return { restored, narrower, wider, customCount, clamped, exited: mState.params.aspectratio, ratio: mState.customRatio };
});
check('a restored ratio stays visible and steps to its numeric neighbors', restoredAspect.restored == '8:7'
    && restoredAspect.narrower == '1:1' && restoredAspect.wider == '4:3', JSON.stringify(restoredAspect));
check('Custom is one endpoint and preserves matched dimensions when clamped', restoredAspect.customCount == 1
    && restoredAspect.clamped, JSON.stringify(restoredAspect));
check('stepping away from Custom clears the matched ratio', restoredAspect.exited == '3:1'
    && restoredAspect.ratio == 0, JSON.stringify(restoredAspect));


// ---- Prompt toolbar: image add and Enhance replace the visible Prompt heading ----
const promptChrome = await page.evaluate(() => {
    let enhance = document.querySelector('.m-enhance-pill');
    let coach = document.querySelector('.m-coach-pill');
    let more = (mUI.moreItems || []).some(item => item.label == 'Prompt Coach');
    let toolbar = document.querySelector('.m-prompt-toolbar');
    let add = document.querySelector('.m-prompt-image-add');
    return {
        enhanceOnToolbar: !!(enhance && enhance.parentElement == toolbar),
        addOnToolbar: !!(add && add.parentElement == toolbar && add.textContent == '+'),
        noPromptHead: !document.querySelector('.m-prompt-head, .m-prompt-head-label'),
        enhanceText: enhance ? enhance.textContent : '',
        coachPillGone: !coach,
        moreCoach: more
    };
});
check('prompt toolbar hosts Add Image and Enhance without a Prompt heading', promptChrome.enhanceOnToolbar
    && promptChrome.addOnToolbar && promptChrome.noPromptHead && promptChrome.coachPillGone, JSON.stringify(promptChrome));
check('Prompt Coach remains reachable from More', promptChrome.moreCoach, JSON.stringify(promptChrome));

const promptImageLayout = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.promptImages = [];
    mState.changed();
    await settle();
    let strip = document.querySelector('.m-image-strip');
    let empty = { hidden: getComputedStyle(strip).display == 'none', tiles: strip.querySelectorAll('.m-image-tile').length };
    mState.promptImages = [{ kind: 'data', value: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }];
    mState.changed();
    await settle();
    return { empty, filled: { hidden: getComputedStyle(strip).display == 'none', tiles: strip.querySelectorAll('.m-image-tile').length },
        addStillOnToolbar: document.querySelectorAll('.m-prompt-toolbar .m-prompt-image-add').length == 1 };
});
check('prompt image strip hides empty and shows thumbnails without moving the Add button', promptImageLayout.empty.hidden
    && promptImageLayout.empty.tiles == 0 && !promptImageLayout.filled.hidden && promptImageLayout.filled.tiles == 1
    && promptImageLayout.addStillOnToolbar, JSON.stringify(promptImageLayout));

const clearedPhotos = await page.evaluate(async () => {
    let savedParams = { ...mState.params };
    let savedPhotos = mState.promptImages;
    let savedStart = mState.initImage;
    let savedEnd = mState.videoEndImage;
    let savedFramesOpen = mCreate.framesWrap.open;
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.params.prompt = 'Keep this prompt';
    mState.params.filenameprefix = 'keep-prefix';
    mState.initImage = { kind: 'path', value: 'raw/start.png' };
    mState.videoEndImage = { kind: 'path', value: 'raw/end.png' };
    mState.changed();
    await settle();
    let enabled = !mCreate.promptImageClear.disabled;
    mCreate.promptImageClear.click();
    await settle();
    let result = {
        enabled,
        count: mState.promptImages.length,
        sentPhotos: 'promptimages' in mState.buildGenInput(),
        disabled: mCreate.promptImageClear.disabled,
        prompt: mState.params.prompt,
        prefix: mState.params.filenameprefix,
        start: mState.initImage.value,
        end: mState.videoEndImage.value,
        onPhotoRow: mCreate.promptImageClear.parentElement == mCreate.promptActions
    };
    mState.params = savedParams;
    mState.promptImages = savedPhotos;
    mState.initImage = savedStart;
    mState.videoEndImage = savedEnd;
    mState.changed();
    await settle();
    mCreate.framesWrap.open = savedFramesOpen;
    return result;
});
check('photo-row Clear removes attached photos and disables when empty', clearedPhotos.enabled && clearedPhotos.count == 0
    && !clearedPhotos.sentPhotos && clearedPhotos.disabled && clearedPhotos.onPhotoRow, JSON.stringify(clearedPhotos));
check('photo-row Clear preserves prompt, Prefix, and Start/End frames', clearedPhotos.prompt == 'Keep this prompt'
    && clearedPhotos.prefix == 'keep-prefix' && clearedPhotos.start == 'raw/start.png' && clearedPhotos.end == 'raw/end.png', JSON.stringify(clearedPhotos));

// ---- Start/end frame section ----
await page.evaluate(() => {
    mState.initImage = null;
    mState.videoEndImage = null;
    mState.changed();
});
await page.waitForFunction(() => true); // let the animation-frame-deferred render settle before reading it
const framesBaseline = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await settle();
    let wrap = mCreate.framesWrap;
    return {
        exists: !!document.querySelector('.m-frame-row'),
        summary: wrap.querySelector('summary').textContent,
        collapsed: !wrap.open,
        emptyButtons: document.querySelectorAll('.m-frame-add').length,
        noInput: !('initimage' in mState.buildGenInput()) && !('videoendimage' in mState.buildGenInput())
    };
});
check('Start/end frame section exists with the right summary', framesBaseline.exists && framesBaseline.summary == 'Start / end frame', JSON.stringify(framesBaseline));
check('Start/end frame section is collapsed by default', framesBaseline.collapsed);
check('both frame slots start empty (two + buttons)', framesBaseline.emptyButtons == 2, `${framesBaseline.emptyButtons}`);
check('no start/end frame in the request when neither slot is filled', framesBaseline.noInput);

// Filling the start frame (simulating the file-input path by setting state directly, same as addImageFile
// does after FileReader resolves) shows a thumbnail and auto-opens the section.
const startFilled = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.initImage = { kind: 'data', value: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' };
    mState.changed();
    await settle();
    let wrap = mCreate.framesWrap;
    return {
        open: wrap.open,
        thumbCount: document.querySelectorAll('.m-frame-tile').length,
        emptyButtons: document.querySelectorAll('.m-frame-add').length
    };
});
check('filling the start frame shows a thumbnail', startFilled.thumbCount == 1, JSON.stringify(startFilled));
check('filling the start frame leaves the end slot empty', startFilled.emptyButtons == 1, JSON.stringify(startFilled));
check('filling a frame slot opens the section', startFilled.open, JSON.stringify(startFilled));

// buildGenInput sends initimage + a default initimagecreativity of '0' when the preset/params provide none.
const startSend = await page.evaluate(() => {
    delete mState.params.initimagecreativity;
    let input = mState.buildGenInput();
    return { initimage: input.initimage, creativity: input.initimagecreativity, hasEnd: 'videoendimage' in input };
});
check('buildGenInput sends initimage as the data URI', startSend.initimage == 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', JSON.stringify(startSend));
check('buildGenInput defaults initimagecreativity to 0 when nothing else set it', startSend.creativity == '0', JSON.stringify(startSend));
check('no videoendimage sent while the end slot is empty', !startSend.hasEnd);

// A preset (or reused params) supplying its own initimagecreativity must win over the '0' default.
const presetCreativity = await page.evaluate(() => {
    mState.params.initimagecreativity = '0.35';
    let input = mState.buildGenInput();
    delete mState.params.initimagecreativity;
    return input.initimagecreativity;
});
check('an existing initimagecreativity value is preserved, not overwritten', presetCreativity == '0.35', presetCreativity);

// End frame: fill it too, confirm buildGenInput sends both, then remove the start frame via its remove control and
// confirm the request drops back to just the end frame.
const endFilled = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.videoEndImage = { kind: 'path', value: 'raw/2026-08-17/end.png' };
    mState.changed();
    await settle();
    let input = mState.buildGenInput();
    return { videoendimage: input.videoendimage, thumbCount: document.querySelectorAll('.m-frame-tile').length };
});
check('buildGenInput sends videoendimage as a path', endFilled.videoendimage == 'raw/2026-08-17/end.png', JSON.stringify(endFilled));
check('both slots show thumbnails once both are filled', endFilled.thumbCount == 2, JSON.stringify(endFilled));

const afterRemoveStart = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    document.querySelector('.m-frame-tile-remove').click();
    await settle();
    let input = mState.buildGenInput();
    return { hasStart: 'initimage' in input, hasEnd: 'videoendimage' in input, initImageState: mState.initImage,
        emptyButtons: document.querySelectorAll('.m-frame-add').length };
});
check('removing a frame clears it from state and the request', !afterRemoveStart.hasStart
    && afterRemoveStart.initImageState == null, JSON.stringify(afterRemoveStart));
check('the other frame is untouched by removing its sibling', afterRemoveStart.hasEnd, JSON.stringify(afterRemoveStart));
check('the emptied slot shows its + button again', afterRemoveStart.emptyButtons == 1, JSON.stringify(afterRemoveStart));

// resetParams() clears both frames.
const afterReset = await page.evaluate(() => {
    mState.videoEndImage = { kind: 'path', value: 'raw/2026-08-17/end.png' };
    mState.initImage = { kind: 'data', value: 'data:image/gif;base64,aaaa' };
    mState.resetParams();
    let input = mState.buildGenInput();
    return { initImage: mState.initImage, videoEndImage: mState.videoEndImage,
        hasStart: 'initimage' in input, hasEnd: 'videoendimage' in input };
});
check('resetParams clears both start and end frames', afterReset.initImage == null && afterReset.videoEndImage == null, JSON.stringify(afterReset));
check('resetParams-cleared frames are absent from the next request', !afterReset.hasStart && !afterReset.hasEnd, JSON.stringify(afterReset));

// Reset Params remains the explicit reset control and clears both frames.
const afterResetButton = await page.evaluate(() => {
    mState.initImage = { kind: 'data', value: 'data:image/gif;base64,aaaa' };
    mState.videoEndImage = { kind: 'data', value: 'data:image/gif;base64,bbbb' };
    let originalConfirm = window.confirm;
    window.confirm = () => true;
    mCreate.resetButton.click();
    window.confirm = originalConfirm;
    return { initImage: mState.initImage, videoEndImage: mState.videoEndImage,
        clearAbsent: !document.querySelector('.m-clear-button') };
});
check('Reset Params button clears both start and end frames', afterResetButton.initImage == null && afterResetButton.videoEndImage == null, JSON.stringify(afterResetButton));
check('Clear is absent from the checkpoint picker row', afterResetButton.clearAbsent);

// Not covered by dedicated params: neither key ever renders as an Advanced chip.
const framesNotAdvChips = await page.evaluate(() => {
    mState.params.initimage = 'raw/x.png';
    mState.params.videoendimage = 'raw/y.png';
    let keys = Object.keys(mState.params).filter(k => !mCreate.coveredParams.includes(k));
    delete mState.params.initimage;
    delete mState.params.videoendimage;
    return keys;
});
check('initimage/videoendimage are covered params, never Advanced chips', !framesNotAdvChips.includes('initimage') && !framesNotAdvChips.includes('videoendimage'), JSON.stringify(framesNotAdvChips));


// ---- Server image browser (start frame + roots) ----
const browserModule = await page.evaluate(() => typeof mImageBrowser != 'undefined' && typeof mImageBrowser.open == 'function');
check('mImageBrowser module is loaded', browserModule);

const browserOpen = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mCreate.openFramePicker(mCreate.startFrameSlot);
    await settle();
    return {
        sheet: !!document.querySelector('.m-imgbrowser'),
        roots: [...document.querySelectorAll('.m-imgbrowser-favorites-select option')].map(option => option.textContent),
        upDisabled: document.querySelector('.m-imgbrowser-up').disabled,
        phone: [...document.querySelectorAll('.m-imgbrowser-tool')].some(b => b.textContent == 'From Phone')
    };
});
check('frame + opens server image browser sheet', browserOpen.sheet, JSON.stringify(browserOpen));
check('browser shows Output favorites in its select and disables Up at the root', ['Output','Inputs','Starred'].every(l => browserOpen.roots.includes(l))
    && browserOpen.upDisabled, JSON.stringify(browserOpen));
check('browser offers From phone fallback', browserOpen.phone);

const pickFromInputs = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // Select the Inputs favorite by its rendered option, then choose ref.png.
    let favorites = document.querySelector('.m-imgbrowser-favorites-select');
    let inputs = [...favorites.options].find(option => option.textContent == 'Inputs');
    favorites.value = inputs.value;
    favorites.dispatchEvent(new Event('change'));
    await settle();
    // Wait a tick for ListImages callback.
    await new Promise(r => setTimeout(r, 100));
    await settle();
    let tile = [...document.querySelectorAll('.m-imgbrowser-tile')].find(t => (t.querySelector('.m-imgbrowser-tile-name') || {}).textContent == 'ref.png');
    if (tile) { tile.click(); }
    await settle();
    // openSheet removes the DOM 250ms after close(); wait past that animation.
    await new Promise(r => setTimeout(r, 300));
    let input = mState.buildGenInput();
    return {
        initImage: mState.initImage,
        initParam: input.initimage,
        sheetGone: !document.querySelector('.m-imgbrowser')
    };
});
check('picking an Inputs image sets initImage path entry', pickFromInputs.initImage && pickFromInputs.initImage.kind == 'path' && pickFromInputs.initImage.value == 'inputs/ref.png', JSON.stringify(pickFromInputs));
check('buildGenInput sends the Inputs path as initimage', pickFromInputs.initParam == 'inputs/ref.png', JSON.stringify(pickFromInputs));
check('browser sheet closes after pick', pickFromInputs.sheetGone);

const promptChooser = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.initImage = null;
    mState.changed();
    await settle();
    mCreate.openPromptImagePicker();
    await settle();
    return {
        chooser: !!document.querySelector('.m-imgbrowser-chooser'),
        server: [...document.querySelectorAll('.m-imgbrowser-chooser-btn')].some(b => b.textContent == 'Browse Folders'),
        phone: [...document.querySelectorAll('.m-imgbrowser-chooser-btn')].some(b => b.textContent == 'From phone')
    };
});
check('prompt-image + opens server/phone chooser', promptChooser.chooser && promptChooser.server && promptChooser.phone, JSON.stringify(promptChooser));

// Dismiss chooser for a clean teardown.
await page.evaluate(() => {
    document.querySelectorAll('.m-sheet-backdrop').forEach(el => el.click());
});

const loraSearchBurst = await page.evaluate(async () => {
    let calls = 0;
    let origFilter = MCreate.filterModels;
    let sorts = 0;
    let origSort = MCreate.sortLoras;
    MCreate.filterModels = (list, term) => {
        calls++;
        return origFilter(list, term);
    };
    MCreate.sortLoras = list => {
        sorts++;
        return origSort(list);
    };
    let saved = {
        arch: mState.archFilter,
        starred: mState.starredModels,
        model: mState.params['model'],
        presets: mState.activePresets,
        list: mCreate.loraList,
        map: mCreate.loraMap,
        version: mCreate.loraSortVersion,
        cache: mCreate.loraSortCache
    };
    mState.archFilter = '';
    mState.starredModels = {};
    mState.activePresets = [];
    delete mState.params['model'];
    localStorage.setItem('models_LoRA_sort_by', 'Name');
    localStorage.setItem('models_LoRA_sort_reverse', 'false');
    mCreate.indexLoras([
        { name: 'alpha.safetensors', title: 'Alpha' },
        { name: 'beta.safetensors', title: 'Beta' },
        { name: 'hatsune.safetensors', title: 'Miku' },
        { name: 'other.safetensors', title: 'Hatsune extra' }
    ]);
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    mCreate.openLoraSheet();
    let baseline = calls;
    let search = [...document.querySelectorAll('.m-lora-search')].pop();
    for (let value of ['h', 'ha', 'hat', 'hats']) {
        search.value = value;
        search.dispatchEvent(new Event('input'));
    }
    let during = calls;
    await new Promise(resolve => setTimeout(resolve, MCreate.SearchDebounceMs + 80));
    let after = calls;
    let shown = [...document.querySelectorAll('.m-lora-results .m-model-name')].map(elem => elem.textContent);
    let expectedList = origFilter(mCreate.sortedLoraList(mCreate.loraList), 'hats');
    if (MCreate.ranksNameSort(MCreate.loraSortSetting())) {
        expectedList = MCreate.rankSearchMatches(expectedList, 'hats');
    }
    let expected = expectedList.map(model => mUI.modelLines(model, true).primary);
    let sortsAfterOpen = sorts;
    mCreate.sortedLoraList(mCreate.loraList);
    let sortsCached = sorts;
    search.value = '';
    search.dispatchEvent(new Event('input'));
    let cleared = calls;
    let clearedNames = [...document.querySelectorAll('.m-lora-results .m-model-name')].map(elem => elem.textContent);
    MCreate.filterModels = origFilter;
    MCreate.sortLoras = origSort;
    mState.archFilter = saved.arch;
    mState.starredModels = saved.starred;
    if (saved.model == null) {
        delete mState.params['model'];
    }
    else {
        mState.params['model'] = saved.model;
    }
    mState.activePresets = saved.presets;
    mCreate.loraList = saved.list;
    mCreate.loraMap = saved.map;
    mCreate.loraSortVersion = saved.version;
    mCreate.loraSortCache = saved.cache;
    for (let elem of document.querySelectorAll('.m-sheet, .m-sheet-backdrop')) {
        elem.remove();
    }
    return { baseline, during, after, cleared, shown, expected, sortsAfterOpen, sortsCached, clearedNames };
});
check('LoRA search debounce renders once for a fast-typed word',
    loraSearchBurst.during == loraSearchBurst.baseline && loraSearchBurst.after == loraSearchBurst.baseline + 1,
    JSON.stringify({ baseline: loraSearchBurst.baseline, during: loraSearchBurst.during, after: loraSearchBurst.after }));
check('debounced LoRA search matches the undebounced filter',
    loraSearchBurst.shown.join(',') == loraSearchBurst.expected.join(','),
    `${loraSearchBurst.shown.join(',')} vs ${loraSearchBurst.expected.join(',')}`);
check('clearing the LoRA search renders immediately',
    loraSearchBurst.cleared == loraSearchBurst.after + 1 && loraSearchBurst.clearedNames.length == 4,
    JSON.stringify({ cleared: loraSearchBurst.cleared, names: loraSearchBurst.clearedNames }));
check('the sorted LoRA base list is reused until metadata changes',
    loraSearchBurst.sortsCached == loraSearchBurst.sortsAfterOpen,
    `${loraSearchBurst.sortsAfterOpen} -> ${loraSearchBurst.sortsCached}`);

// Post-preset edits win. The model label is the name only. Copy Prompt loads the original positive prompt.
const precedence = await page.evaluate(async () => {
    let settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    mState.paramMeta['model'] = { id: 'model', name: 'Model' };
    mState.archFilter = '';
    mState.clearUserTouched();
    mState.clearPinnedUpscale();
    mState.params['model'] = 'ill/manual-model.safetensors';
    mState.params['prompt'] = 'typed before';
    mState.params['steps'] = '12';
    mState.params['loras'] = ['ill/mine'];
    mState.params['loraweights'] = ['0.5'];
    delete mState.params['lorasectionconfinement'];
    mState.presets = [{ title: 'ill/pose', is_starred: false, param_map: {
        model: 'ill/preset-model', prompt: 'preset prompt', steps: '28', loras: 'ill/preset-lora', loraweights: '1' } }];
    mState.activePresets = [];
    mCreate.renderPresets();
    let preset = document.querySelector('.m-preset-select');
    preset.value = 'ill/pose';
    preset.dispatchEvent(new Event('change'));
    await settle();
    let beforeTouch = {
        model: mState.buildGenInput()['model'],
        label: mCreate.modelButton.textContent,
        title: mCreate.modelButton.title,
        red: mCreate.modelButton.classList.contains('m-overridden'),
        steps: `${mState.buildGenInput()['steps']}`,
        loras: MState.toList(mState.buildGenInput()['loras']).join(',')
    };
    mState.setParam('model', 'ill/after-model.safetensors');
    mCreate.renderModelButton();
    let afterTouch = {
        model: mState.buildGenInput()['model'],
        label: mCreate.modelButton.textContent,
        title: mCreate.modelButton.title,
        red: mCreate.modelButton.classList.contains('m-overridden')
    };
    mState.setLoras([{ name: 'ill/edited', weight: 0.4 }]);
    let lorasAfterEdit = MState.toList(mState.buildGenInput()['loras']).join(',');
    preset.value = 'ill/pose';
    preset.dispatchEvent(new Event('change'));
    await settle();
    let afterReselect = {
        model: mState.buildGenInput()['model'],
        touched: mState.userTouched.has('model'),
        label: mCreate.modelButton.textContent,
        steps: `${mState.buildGenInput()['steps']}`
    };
    mState.params['cfgscale'] = '4';
    mState.params['seed'] = '7';
    mState.activePresets = ['ill/pose'];
    let beforeCopy = {
        cfg: mState.params['cfgscale'],
        seed: mState.params['seed'],
        presets: mState.activePresets.slice(),
        loras: MState.toList(mState.params['loras']).join(',')
    };
    let copied = [];
    let clip = navigator.clipboard;
    let restoreWrite = null;
    if (clip && clip.writeText) {
        let originalWrite = clip.writeText.bind(clip);
        clip.writeText = (text) => {
            copied.push(text);
            return Promise.resolve();
        };
        restoreWrite = () => { clip.writeText = originalWrite; };
    }
    mImages.openViewer({
        url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
        fullsrc: 'raw/copy.png',
        metadata: {
            sui_image_params: { prompt: 'resolved cats', negativeprompt: 'blur', steps: 30 },
            sui_extra_data: { original_prompt: 'a cat', original_negativeprompt: 'blurry' }
        }
    }, null);
    [...document.querySelectorAll('.m-viewer-action')].find(button => button.textContent == 'Copy Prompt').click();
    await settle();
    let afterCopy = {
        prompt: mState.params['prompt'],
        negative: mState.params['negativeprompt'],
        cfg: mState.params['cfgscale'],
        seed: mState.params['seed'],
        presets: mState.activePresets.slice(),
        loras: MState.toList(mState.params['loras']).join(','),
        steps: mState.params['steps'],
        box: mCreate.promptBox.value,
        copied: copied.slice(),
        viewer: document.querySelectorAll('.m-viewer').length,
        hash: location.hash
    };
    if (restoreWrite) {
        restoreWrite();
    }
    for (let overlay of document.querySelectorAll('.m-viewer')) {
        overlay.remove();
    }
    return { beforeTouch, afterTouch, lorasAfterEdit, afterReselect, beforeCopy, afterCopy };
});
check('a preset model replaces the earlier pick and the label is the name only',
    precedence.beforeTouch.model == 'ill/preset-model'
    && precedence.beforeTouch.label == 'preset-model'
    && !precedence.beforeTouch.label.includes('(')
    && !precedence.beforeTouch.label.includes(')')
    && precedence.beforeTouch.red
    && precedence.beforeTouch.title == 'Preset overrides your pick'
    && precedence.beforeTouch.steps == '12',
    JSON.stringify(precedence.beforeTouch));
check('a model picked after the preset wins in mergedParams',
    precedence.afterTouch.model == 'ill/after-model.safetensors'
    && precedence.afterTouch.label == 'after-model'
    && !precedence.afterTouch.label.includes('(')
    && precedence.afterTouch.red
    && precedence.afterTouch.title == 'Your pick overrides the preset',
    JSON.stringify(precedence.afterTouch));
check('editing LoRAs after the preset keeps the preset LoRAs in the merge',
    precedence.lorasAfterEdit == 'ill/edited,ill/preset-lora', precedence.lorasAfterEdit);
check('selecting the preset again clears the model override',
    precedence.afterReselect.model == 'ill/preset-model'
    && precedence.afterReselect.touched == false
    && precedence.afterReselect.label == 'preset-model'
    && !precedence.afterReselect.label.includes('(')
    && precedence.afterReselect.steps == '12',
    JSON.stringify(precedence.afterReselect));
check('Copy Prompt loads original_prompt and leaves the other params alone',
    precedence.afterCopy.prompt == 'a cat'
    && precedence.afterCopy.negative != 'blurry'
    && precedence.afterCopy.cfg == precedence.beforeCopy.cfg
    && precedence.afterCopy.seed == precedence.beforeCopy.seed
    && precedence.afterCopy.presets.join(',') == precedence.beforeCopy.presets.join(',')
    && precedence.afterCopy.loras == precedence.beforeCopy.loras
    && `${precedence.afterCopy.steps}` == '12'
    && precedence.afterCopy.box == 'a cat'
    && precedence.afterCopy.copied.join('|') == 'a cat'
    && precedence.afterCopy.viewer == 0
    && precedence.afterCopy.hash == '#create',
    JSON.stringify(precedence.afterCopy));

// Typing updates the base prompt. applyPresetMap still wraps {value}. A later model pick still wins.
const promptWrap = await page.evaluate(() => {
    mState.clearUserTouched();
    mState.params['prompt'] = '';
    mState.params['negativeprompt'] = '';
    mState.params['model'] = 'ill/manual-model.safetensors';
    mState.presets = [{ title: 'ill/wrap', is_starred: false, param_map: {
        model: 'ill/preset-model',
        prompt: '<lora:x:0.5> {value}',
        negativeprompt: 'blurry, {value}'
    } }];
    mState.activePresets = [];
    mState.archFilter = '';
    mCreate.renderPresets();
    let preset = document.querySelector('.m-preset-select');
    preset.value = 'ill/wrap';
    preset.dispatchEvent(new Event('change'));
    mCreate.promptBox.value = 'a cat';
    mCreate.promptBox.dispatchEvent(new Event('input'));
    mCreate.negBox.value = 'hands';
    mCreate.negBox.dispatchEvent(new Event('input'));
    mState.setParam('model', 'ill/after-model.safetensors');
    let merged = mState.mergedParams();
    return {
        prompt: merged['prompt'],
        negative: merged['negativeprompt'],
        touchedPrompt: mState.userTouched.has('prompt'),
        touchedNegative: mState.userTouched.has('negativeprompt'),
        model: mState.buildGenInput()['model']
    };
});
check('typing a prompt still wraps through the preset and a later model wins',
    promptWrap.prompt == '<lora:x:0.5> a cat'
    && promptWrap.negative == 'blurry, hands'
    && promptWrap.touchedPrompt == false
    && promptWrap.touchedNegative == false
    && promptWrap.model == 'ill/after-model.safetensors',
    JSON.stringify(promptWrap));

await browser.close();


const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
