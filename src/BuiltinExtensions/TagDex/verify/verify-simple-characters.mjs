import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

let tagdex = new URL('../Assets/', import.meta.url);
let simple = new URL('../../MobileEnhancements/Assets/m/', import.meta.url);
let browser = await chromium.launch(process.env.SWARM_CHROMIUM ? { executablePath: process.env.SWARM_CHROMIUM } : {});
try {
    let page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.route('http://fixture.local/**', route => new URL(route.request().url()).pathname == '/simple'
        ? route.fulfill({ contentType: 'text/html', body: `<!doctype html>
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <body class="m-body"><div class="m-app">
                <header class="m-header"><span class="m-header-title">Fixture</span><a class="m-header-link" href="#more">More</a></header>
                <main class="m-panels"><section class="m-panel" data-mtab="create"></section></main>
                <nav class="m-bottom-nav"><button class="m-nav-item" data-mdest="create">Create</button></nav>
            </div></body>` })
        : route.fulfill({ status: 404, body: '' }));
    await page.goto('http://fixture.local/simple');
    for (let file of [new URL('m.css', simple), new URL('m_tagdex.css', tagdex)]) {
        await page.addStyleTag({ path: fileURLToPath(file) });
    }
    await page.evaluate(() => {
        let source = 'danbooru_character';
        let customSource = 'custom_character';
        let otherSource = 'e621_character';
        let entries = Array.from({ length: 20 }, (_, i) => ({
            name: `fixture_character_${i}`, trigger: `fixture trigger ${i}`, core_tags: ['fixture tag'],
            count: 25, kind: 'character', favorited: false
        }));
        let custom = { name: 'fixture_custom', trigger: 'fixture custom', custom: { name: 'Fixture Custom' } };
        let other = { name: 'fixture_other', trigger: 'fixture other', kind: 'character', count: 25 };
        let list = { id: 'fixture-list', slug: 'fixture', label: 'Fixture', members: [], eligibleCount: 0, unavailable: [], ineligible: [] };
        let revision = 0;
        window.fixtureCalls = [];
        window.permissions = { hasLoaded: true, hasPermission: () => true };
        window.largeCountStringify = String;
        window.session_id = 'fixture';
        window.mCreate = { insertIntoPrompt: text => fixtureCalls.push(['insert', text]) };
        window.tagDexCharacterEditor = {
            edit: (record, isSimple) => fixtureCalls.push(['custom', record.name, isSimple]),
            editTags: (record, isSimple) => fixtureCalls.push(['tags', record.name, isSimple]),
            characterLists: (record, isSimple) => fixtureCalls.push(['lists', record.name, isSimple])
        };
        window.genericRequest = (route, args, callback) => {
            if (route == 'TagDexListSources') {
                callback({ sources: [
                    { id: source, label: 'Fixture Characters', kind: 'character', present: true },
                    { id: customSource, label: 'Fixture Custom Characters', kind: 'character', present: true, custom: true },
                    { id: otherSource, label: 'Fixture Other Characters', kind: 'character', present: true }
                ] });
            }
            else if (route == 'TagDexSearchEntries') {
                let results = args.source == customSource ? [custom] : (args.source == otherSource ? [other] : entries);
                callback({ results, total: results.length });
            }
            else if (route == 'TagDexToggleFavorite') {
                fixtureCalls.push(['favorite', args.source, args.name]);
                callback({ favorited: true });
            }
            else {
                throw new Error(`Unexpected request: ${route}`);
            }
        };
        window.sendJsonToServer = (route, args, callback) => {
            if (route == 'API/TagDexSetCharacterListMember') {
                fixtureCalls.push(['member', args.id, args.name, args.present]);
                list.members = args.present ? [args.name] : [];
                list.eligibleCount = list.members.length;
                revision++;
            }
            callback(200, { schema: 1, complete: true, canEdit: true, stale: false, revision: String(revision), lists: [structuredClone(list)] });
        };
    });
    for (let file of [new URL('m_ui.js', simple), new URL('tagdex_core.js', tagdex), new URL('m_tagdex.js', tagdex)]) {
        await page.addScriptTag({ path: fileURLToPath(file) });
    }
    await page.evaluate(() => {
        mUI.note = () => {};
        mUI.warn = message => { throw new Error(message); };
        mUI.registerTab('create', () => {});
        mUI.initRouter();
        document.querySelector('.m-header-link').addEventListener('click', event => event.preventDefault());
    });

    let characters = page.locator('.m-nav-item[data-mdest="characters"]');
    let panel = page.locator('.m-panel[data-mtab="characters"]');
    let header = page.locator('.m-header-title');
    await characters.tap();
    await panel.waitFor({ state: 'visible' });
    assert.equal(new URL(page.url()).hash, '#characters');

    let scrollDown = () => panel.evaluate(element => {
        element.scrollTop = 350;
        return element.scrollTop;
    });
    let scrollTop = () => panel.evaluate(element => element.scrollTop);
    assert.equal(await scrollDown(), 350);
    await characters.tap();
    assert.equal(await scrollTop(), 0, 'Active Characters nav tap resets the panel');
    assert.equal(new URL(page.url()).hash, '#characters');
    assert.equal(await scrollDown(), 350);
    await header.tap();
    assert.equal(await scrollTop(), 0, 'Header tap resets the panel');
    assert.equal(await scrollDown(), 350);
    await page.locator('.m-header-link').tap();
    assert.equal(await scrollTop(), 350, 'Header links keep their own action');
    await page.locator('.m-nav-item[data-mdest="create"]').tap();
    await panel.waitFor({ state: 'hidden' });
    await header.tap();
    await characters.tap();
    await panel.waitFor({ state: 'visible' });
    assert.equal(await scrollTop(), 350, 'Switching back keeps the saved Characters position');

    let card = panel.locator('.m-tagdex-card:not(.m-tagdex-custom-card)').first();
    let custom = panel.locator('.m-tagdex-custom-card');
    let star = card.locator('.m-tagdex-favorite-button');
    let trigger = card.locator('.m-tagdex-alltags-button');
    let main = card.getByRole('button', { name: 'Edit tags for fixture_character_0', exact: true });
    assert.equal(await panel.locator('.m-tagdex-edit-button').count(), 0);
    assert.equal(await custom.locator('.m-tagdex-alltags-button').count(), 0);
    let results = panel.locator('.m-tagdex-browse-results');
    let applyView = mode => results.evaluate((element, view) => mTagDex.applyView(element, view), mode);
    let gridTracks = () => results.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').map(parseFloat));
    for (let mode of ['list', 'grid2', 'grid3', 'grid4']) {
        await applyView(mode);
        let [tile, body, t, s] = await Promise.all([card, main, trigger, star].map(control => control.boundingBox()));
        assert.ok(t.y >= body.y + body.height && t.y == s.y, `${mode}: T and star share the row below the body`);
        assert.ok(t.height >= 44 && t.height == s.height && Math.abs(t.width - s.width) <= 1, `${mode}: equal actions`);
        assert.ok(Math.min(t.width, s.width) >= 43.99, `${mode}: both actions are at least 44px wide`);
        assert.ok(Math.abs(t.x - body.x) <= 1 && Math.abs(s.x + s.width - body.x - body.width) <= 1,
            `${mode}: the action row spans the card body`);
        assert.ok(s.x + s.width <= tile.x + tile.width, `${mode}: the actions fit the card`);
        let [solo, soloBody] = await Promise.all([custom.locator('.m-tagdex-favorite-button'), custom.locator('.m-tagdex-card-main')].map(control => control.boundingBox()));
        assert.ok(Math.abs(solo.width - soloBody.width) <= 1, `${mode}: a solo star fills the action row`);
    }
    assert.equal((await gridTracks()).length, 3, 'The narrow grid keeps room for touch targets');
    await page.setViewportSize({ width: 1200, height: 844 });
    let desktopTracks = await gridTracks();
    assert.equal(desktopTracks.length, 4);
    assert.ok(Math.max(...desktopTracks) - Math.min(...desktopTracks) <= 1, 'Desktop grid columns have equal widths');
    await custom.getByRole('button', { name: 'Edit fixture_custom', exact: true }).press('Enter');
    await page.setViewportSize({ width: 390, height: 844 });
    await main.tap();
    await trigger.tap();
    await star.tap();
    await panel.getByLabel('Character List', { exact: true }).selectOption('fixture-list');
    await star.tap();
    assert.equal(await star.getAttribute('aria-pressed'), 'true');
    await card.getByRole('button', { name: 'Lists for fixture_character_0' }).tap();
    await page.evaluate(() => {
        permissions.hasPermission = () => false;
        mTagDex.tabSearch();
    });
    await card.getByRole('button', { name: 'Add fixture_character_0', exact: true }).tap();
    await custom.getByRole('button', { name: 'Add fixture_custom', exact: true }).tap();
    await page.evaluate(() => { permissions.hasPermission = () => true; });
    await panel.getByLabel('Dataset', { exact: true }).selectOption('e621_character');
    await panel.getByRole('button', { name: 'Add fixture_other', exact: true }).tap();
    assert.deepEqual(await page.evaluate(() => fixtureCalls), [
        ['custom', 'Fixture Custom', true], ['tags', 'fixture_character_0', true],
        ['insert', 'fixture trigger 0'], ['favorite', 'danbooru_character', 'fixture_character_0'],
        ['member', 'fixture-list', 'fixture_character_0', true], ['lists', 'fixture_character_0', true],
        ['insert', 'fixture trigger 0, fixture tag'], ['insert', 'fixture custom'], ['insert', 'fixture other']
    ]);
    console.log('TagDex Simple Characters scroll, editors, action routing and layout passed.');
}
finally {
    await browser.close();
}
