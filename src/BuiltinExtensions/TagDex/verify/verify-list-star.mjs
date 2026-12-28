import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';

// Minimal DOM for the picker and stars. All list traffic goes through the real client.
class Element extends EventTarget {
    children = [];
    attributes = new Map();
    classList = { toggle() {} };
    disabled = false;
    dataset = {};

    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    replaceChildren(...children) { this.children = children; }
    after(child) { this.append(child); }
    getAttribute(name) { return this.attributes.get(name); }
    setAttribute(name, value) { this.attributes.set(name, value); }
}

let requests = [];
let controls = new Map();
let snapshot;
let revision = 0;
let listId = 'test-list';
let source = 'danbooru_character';
let record = { name: 'test_character', kind: 'character', favorited: true, count: 25 };

function control(id) {
    if (!controls.has(id)) {
        let element = new Element();
        element.parentElement = new Element();
        controls.set(id, element);
    }
    return controls.get(id);
}

function newSnapshot(members, canEdit = true) {
    return { schema: 1, complete: true, stale: false, canEdit, revision: String(++revision), lists: [
        { id: listId, slug: 'test', label: 'Test', members, eligibleCount: members.length, unavailable: [], ineligible: [] }
    ] };
}

let context = createContext({
    window: new EventTarget(), EventTarget, Event, Option: class {},
    document: { createElement: () => new Element() },
    mUI: { el: (tag, className, textContent) => Object.assign(new Element(), { className, textContent }), warn: assert.fail },
    getRequiredElementById: control, largeCountStringify: String, escapeHtmlNoBr: String, showError: assert.fail,
    session_id: 'test',
    sendJsonToServer(route, payload, callback) {
        if (route == 'API/TagDexSetCharacterListMember') {
            let { id, name, present } = payload;
            assert.equal(payload.revision, snapshot.revision);
            requests.push([route, id, name, present]);
            snapshot = newSnapshot(present ? [name] : []);
        }
        else {
            assert.equal(route, 'API/TagDexGetCharacterLists');
        }
        callback(200, snapshot);
    },
    genericRequest(route, payload, callback) {
        requests.push([route, payload.source, payload.name]);
        callback({ favorited: false });
    }
});
for (let file of ['tagdex_core.js', 'tagdex_tab.js', 'm_tagdex.js']) {
    runInContext(readFileSync(new URL(`../Assets/${file}`, import.meta.url), 'utf8'), context, { filename: file });
}
let lists = runInContext('tagDexCharacterLists', context);
let gen = context.tagDexTab;
let simple = context.mTagDex;
let simpleHost = new Element();
let simpleResults = new Element();
let simpleCtx = { listId: '' };
let genStar;

function renderCards() {
    let [, attrs, glyph] = gen.describe({ data: record }).description.match(/^<button ([^>]+)>([^<]+)<\/button>/);
    let star = new Element();
    for (let [, key, value] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) {
        star.setAttribute(key, value);
    }
    star.dataset = { tagdexfavorite: star.getAttribute('data-tagdexfavorite'), tagdexlist: star.getAttribute('data-tagdexlist') };
    star.disabled = attrs.endsWith(' disabled');
    star.textContent = glyph == '&#9733;' ? '★' : '☆';
    star.closest = selector => selector == '.tagdex-favorite-button' ? star : null;
    genStar = star;
}

function simpleStar() {
    return simpleResults.children[0].children.find(child => child.className == 'm-tagdex-favorite-button');
}

function select(picker, id) {
    picker.value = id;
    picker.dispatchEvent(new Event('change'));
}

async function click(star, genpage, expected) {
    let event = new Event('click', { cancelable: true });
    if (genpage) {
        Object.defineProperty(event, 'target', { value: star });
        control('tagdex_browser_container').dispatchEvent(event);
    }
    else {
        star.dispatchEvent(event);
    }
    await setImmediate();
    assert.deepEqual(requests.splice(0), expected ? [expected] : []);
}

function checkStars(filled, disabled = false) {
    for (let star of [genStar, simpleStar()]) {
        assert.equal(star.disabled, disabled);
        assert.equal(star.textContent, filled ? '★' : '☆');
        assert.equal(star.getAttribute('aria-pressed'), String(filled));
    }
}

lists.scope();
lists.publish(snapshot = newSnapshot([]));
gen.browser = { update: renderCards };
gen.buildControls();
lists.mount(simpleHost, new Element(), {
    simple: true, change: id => simple.refreshBrowseLists(simpleCtx, simpleResults, id)
});
simpleResults.append(simple.buildBrowseRow({ ...record }, source));
let genPicker = control('tagdex_favorites').parentElement.children[0].children[0].children[0];
let simplePicker = simpleHost.children[0].children[0];
let staleGenStar = genStar;
select(genPicker, listId);
select(simplePicker, listId);
checkStars(false);
await click(staleGenStar, true);

for (let genpage of [true, false]) {
    for (let present of [true, false]) {
        await click(genpage ? genStar : simpleStar(), genpage, ['API/TagDexSetCharacterListMember', listId, record.name, present]);
        checkStars(present);
    }
}

for (let members of [[record.name], []]) {
    lists.publish(snapshot = newSnapshot(members, false));
    checkStars(members.length > 0, true);
    await click(genStar, true);
    await click(simpleStar(), false);
}

for (let fixture of [
    { source, record, selected: '' },
    { source, record: { ...record, custom: {} }, selected: listId },
    { source: 'danbooru_artist', record: { ...record, kind: 'artist' }, selected: listId },
    { source: 'e621_character', record, selected: listId }
]) {
    record = fixture.record;
    gen.source = fixture.source;
    simpleResults.replaceChildren(simple.buildBrowseRow({ ...record }, fixture.source));
    select(genPicker, fixture.selected);
    select(simplePicker, fixture.selected);
    checkStars(true);
    for (let genpage of [true, false]) {
        let star = genpage ? genStar : simpleStar();
        await click(star, genpage, ['TagDexToggleFavorite', fixture.source, record.name]);
        assert.equal(star.getAttribute('aria-pressed'), 'false');
    }
}

console.log('TagDex list stars passed on Genpage and Simple.');
