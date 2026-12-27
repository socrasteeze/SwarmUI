/** Offline Models tab harness. All API traffic is handled by the fixture. */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

let asset = name => readFileSync(new URL(`../Assets/m/${name}`, import.meta.url), 'utf8');
let index = asset('index.html');
let assets = [...index.matchAll(/\/Assets\/m\/([^"]+)/g)].map(match => match[1]);
assert.ok(assets.some(asset => asset.startsWith('m.css?')) && assets.some(asset => asset.includes('.js?')));
for (let asset of assets) {
    assert.ok(asset.endsWith('?vary=[VARY]-simple-10'), asset);
}
console.log('PASS  Simple assets use simple-10');

let browser = await chromium.launch(process.env.SWARM_CHROMIUM ? { executablePath: process.env.SWARM_CHROMIUM } : {});
try {
    let page = await browser.newPage({ viewport: { width: 1120, height: 850 } });
    await page.route('**/*', route => route.abort());
    await page.setContent('<body class="m-body"><main class="m-app"><section class="m-panel m-tab-active"></section></main></body>');
    page.setDefaultTimeout(8000);
    await page.addStyleTag({ content: asset('m.css') });
    await page.evaluate(() => { window.mGen = { onFrame: () => {} }; });
    for (let name of ['m_state.js', 'm_ui.js', 'm_create.js', 'm_models.js']) {
        await page.addScriptTag({ content: asset(name) });
    }
    await page.evaluate(() => {
        let image = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
        window.example = {
            name: 'fixtures/example-lora.safetensors', title: 'Example LoRA', author: 'Example Author',
            preview_image: image, local: true, architecture: 'example/lora', compat_class: 'example',
            description: 'Original description', trigger_phrase: 'example phrase', usage_hint: 'Example hint',
            lora_default_weight: '0.65', lora_default_confinement: 'Example confinement', tags: ['example', 'sample'],
            standard_width: 768, standard_height: 1024, date: '2025-01-02', license: 'Example License',
            prediction_type: 'example-prediction', is_negative_embedding: true
        };
        window.checkpoint = { name: 'fixtures/example-checkpoint.safetensors', title: 'Example Checkpoint', local: true };
        window.requests = [];
        Object.defineProperty(window, 'localStorage', { value: { getItem: () => null, setItem: () => {} } });
        window.genericRequest = (route, args, done, _depth, fail) => {
            requests.push({ route, args });
            if (route == 'DescribeModel') {
                let model = args.modelName == example.name ? example : checkpoint;
                done({ model: { ...model } });
            }
            else if (route == 'GetModelHash') {
                done({ hash: '0x0123456789abcd' });
            }
            else if (route == 'ForwardMetadataRequest' && args.url.endsWith('/by-hash/0123456789ab')) {
                done({ response: { modelId: 42, id: 71 } });
            }
            else if (route == 'ForwardMetadataRequest' && args.url.endsWith('/models/42')) {
                done({ response: {
                    name: 'Imported model', creator: { username: 'Imported author' }, tags: ['imported'],
                    modelVersions: [{ id: 70, name: 'First version' }, {
                        id: 71, name: 'Selected version', trainedWords: ['one', 'two'], baseModel: 'Anima',
                        images: [{ type: 'image', url: 'https://image.civitai.com/example.jpg' }]
                    }]
                } });
            }
            else if (route == 'ForwardImageRequest') {
                done({ image: image.replace('AAP///', 'AAAAA') });
            }
            else if (route == 'EditModelMetadata') {
                if (window.failSave) {
                    fail('Fixture save failed.');
                    return;
                }
                let model = args.subtype == 'LoRA' ? example : checkpoint;
                Object.assign(model, {
                    title: args.title, architecture: args.type, compat_class: mState.modelClasses[args.type]?.compat_class,
                    author: args.author, tags: args.tags.split(',').map(tag => tag.trim()),
                    preview_image: args.preview_image || model.preview_image
                });
                done({ success: true });
            }
            else if (route == 'GetMyUserData') {
                done({ starred_models: {} });
            }
            else if (route == 'SetStarredModels') {
                done({ success: true });
            }
            else {
                throw Error(`Unexpected fixture route: ${route}`);
            }
        };
        mUI.note = () => {};
        mState.loadParamMeta({
            models: { LoRA: [[example.name, 'example/lora']], 'Stable-Diffusion': [[checkpoint.name, 'example']] },
            model_classes: {
                'example/lora': { name: 'Example LoRA class', compat_class: 'example' },
                'alternate/lora': { name: 'Alternate LoRA class', compat_class: 'alternate' },
                'example': { name: 'Example checkpoint class', compat_class: 'example' }
            }
        });
        mModels.build(document.querySelector('.m-panel'));
        mModels.subtype = 'LoRA';
        mCreate.indexLoras([{ ...example }]);
        mModels.applyFolderResult({ files: [{ ...example }], folders: [] });
        mCreate.loraFolderCache = new Map([['fixture', { files: [{ ...example }] }]]);
        // Favorite redraws can reuse this fixture folder without issuing a listing request.
        mModels.refresh = () => mModels.renderPage();
    });
    let card = page.locator('.m-model-card');
    let add = card.getByRole('button', { name: 'Add LoRA' });
    let star = card.getByRole('button', { name: 'Add Favorite' });
    await page.setViewportSize({ width: 360, height: 850 });
    let [addBox, starBox, thumbBox] = await Promise.all([add.boundingBox(), star.boundingBox(), card.locator('img').boundingBox()]);
    assert.ok(addBox.width >= 32 && addBox.height >= 32);
    assert.ok(addBox.x >= thumbBox.x && addBox.x + addBox.width <= starBox.x && starBox.x + starBox.width <= thumbBox.x + thumbBox.width);
    await page.evaluate(() => document.querySelector('.m-model-card').addEventListener('click', () => { window.cardBubbled = true; }));
    await add.click();
    await add.click();
    assert.deepEqual(await page.evaluate(() => mState.getLoras().map(row => [row.name, Number(row.weight)])), [['fixtures/example-lora.safetensors', 0.65]]);
    assert.equal(await page.evaluate(() => window.cardBubbled), undefined);
    await star.click();
    assert.equal(await card.getByRole('button', { name: 'Remove Favorite' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('dialog').count(), 0);
    console.log('PASS  Left-side quick-add preserves weight, blocks bubbling, and leaves favorite independent');

    await page.setViewportSize({ width: 1120, height: 850 });
    await card.locator('.m-model-name').click();
    let editor = page.getByRole('dialog', { name: 'Model Editor' });
    await editor.waitFor();
    let title = editor.getByLabel('Title', { exact: true });
    await page.waitForFunction(() => document.activeElement.name == 'title');
    assert.equal(await editor.locator('.m-model-editor-header').textContent(), 'fixtures/example-lora.safetensors');
    assert.equal(await editor.locator('.m-model-editor-thumb').count(), 1);
    for (let [label, value] of [
        ['Title', 'Example LoRA'], ['Author', 'Example Author'], ['Trigger Phrase', 'example phrase'],
        ['Description', 'Original description'], ['Usage Hint', 'Example hint'], ['Default LoRA Weight', '0.65'],
        ['Tags', 'example, sample'], ['Architecture / Compat Class', 'example/lora']
    ]) {
        assert.equal(await editor.getByLabel(label, { exact: true }).inputValue(), value);
    }
    assert.equal(await editor.locator('option[value="alternate/lora"]').count(), 1);
    console.log('PASS  Card opens a labeled editor with full path, preview, editable fields, and desktop focus');

    let url = editor.getByLabel('Civitai URL');
    await url.fill('https://civitai.com/models/42/example?modelVersionId=71');
    await editor.getByRole('button', { name: 'Pull Metadata' }).click();
    assert.equal(await title.inputValue(), 'Imported model - Selected version');
    assert.equal(await editor.getByLabel('Trigger Phrase').inputValue(), 'one; two');
    assert.equal(await editor.getByLabel('Tags').inputValue(), 'imported');
    assert.equal(await editor.getByLabel('Use Civitai thumbnail').isChecked(), false);
    await editor.getByRole('button', { name: 'By Hash' }).click();
    let imports = await page.evaluate(() => requests.filter(request => ['GetModelHash', 'ForwardMetadataRequest'].includes(request.route)));
    assert.deepEqual(imports.map(request => request.route), ['ForwardMetadataRequest', 'GetModelHash', 'ForwardMetadataRequest', 'ForwardMetadataRequest']);
    assert.ok(imports[2].args.url.endsWith('/by-hash/0123456789ab'));
    assert.equal(await page.evaluate(() => requests.some(request => request.route == 'EditModelMetadata')), false);
    console.log('PASS  URL and hash imports use existing endpoints and stage changes without a write');

    assert.equal(await page.evaluate(() => mState.compatClassOf('LoRA', example.name)), 'example');
    await title.fill('Reviewed title');
    await editor.getByLabel('Architecture / Compat Class').selectOption('alternate/lora');
    let save = editor.getByRole('button', { name: 'Save', exact: true });
    await page.evaluate(() => { window.failSave = true; });
    await save.click();
    assert.equal(await editor.getByRole('status').textContent(), 'Fixture save failed.');
    assert.equal(await title.inputValue(), 'Reviewed title');
    await page.evaluate(() => { window.failSave = false; });
    await save.click();
    await page.locator('.m-model-editor').waitFor({ state: 'detached' });
    let result = await page.evaluate(() => ({
        payload: requests.filter(request => request.route == 'EditModelMetadata').at(-1).args,
        title: mCreate.loraByName(example.name).title,
        folderTitle: mCreate.loraFolderCache.get('fixture').files[0].title,
        compat: mState.compatClassOf('LoRA', example.name)
    }));
    assert.equal(await card.locator('.m-model-name').textContent(), 'Reviewed title');
    assert.equal(result.title, 'Reviewed title');
    assert.equal(result.folderTitle, 'Reviewed title');
    assert.equal(result.compat, 'alternate');
    let { payload } = result;
    assert.equal(payload.subtype, 'LoRA');
    assert.equal(payload.model, 'fixtures/example-lora.safetensors');
    assert.equal(payload.lora_default_weight, '0.65');
    assert.equal(payload.lora_default_confinement, 'Example confinement');
    assert.equal(payload.date, '2025-01-02');
    assert.equal(payload.license, 'Example License');
    assert.equal(payload.prediction_type, 'example-prediction');
    assert.equal(payload.is_negative_embedding, true);
    assert.equal(payload.standard_width, 768);
    assert.equal(payload.standard_height, 1024);
    assert.equal('preview_image' in payload, false);
    console.log('PASS  Save retries after failure, preserves metadata and preview, and updates list and caches');

    await card.locator('.m-model-name').click();
    await editor.getByRole('button', { name: 'By Hash' }).click();
    await editor.getByLabel('Use Civitai thumbnail').check();
    await save.click();
    await page.locator('.m-model-editor').waitFor({ state: 'detached' });
    let writes = await page.evaluate(() => requests.filter(request => ['ForwardImageRequest', 'EditModelMetadata'].includes(request.route)).slice(-2));
    assert.deepEqual(writes.map(request => request.route), ['ForwardImageRequest', 'EditModelMetadata']);
    assert.ok(writes[1].args.preview_image.startsWith('data:image/'));
    console.log('PASS  An explicit thumbnail choice sends the imported image with Save');

    await page.evaluate(() => {
        mModels.subtype = 'Stable-Diffusion';
        mModels.applyFolderResult({ files: [{ ...checkpoint }], folders: [] });
    });
    await card.getByRole('button', { name: 'Select checkpoint' }).click();
    assert.equal(await page.evaluate(() => mState.params.model), 'fixtures/example-checkpoint.safetensors');
    await card.locator('.m-model-name').click();
    assert.equal(await editor.getByLabel('Default LoRA Weight').count(), 0);
    await title.fill('Discard this title');
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.m-model-editor').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => checkpoint.title), 'Example Checkpoint');
    console.log('PASS  Checkpoint quick-add selects, checkpoint editor omits LoRA weight, and Cancel discards');
}
finally {
    await browser.close();
}
