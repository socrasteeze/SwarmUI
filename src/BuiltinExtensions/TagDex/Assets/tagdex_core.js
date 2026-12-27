/** TagDex - shared index, matcher, and entry builder.
 *
 * Surface-agnostic on purpose: the genpage prompt hook (tagdex_prompt.js), the Characters browse tab
 * (tagdex_tab.js), and the /simple client all drive this one singleton.
 *
 * The index is held as a flat string plus typed-array offsets rather than an array of objects. At ~30k entries
 * across two datasets, the object form would mean ~120k live strings resident on a phone, and matching would be
 * 30k JS-level String.includes() calls per keystroke. Here a keystroke is one native indexOf() sweep over a single
 * ~1 MB string, and display objects are materialized only for the handful of rows actually shown.
 *
 * Coupling: the entry objects returned by entryAt() must satisfy the contract in
 * genpage/gentab/prompttools.js onInput() (~lines 356-408). In particular the presence of a 'tag' key is what makes
 * that code splice at the start of the current word instead of at the last '<'. Re-check after upstream merges.
 */
class TagDexCoreClass {

    constructor() {
        /** 'unloaded' | 'loading' | 'ready' | 'empty' | 'failed'. Everything degrades to inert when not 'ready'. */
        this.status = 'unloaded';
        /** Loaded shards, one per active dataset. */
        this.shards = [];
        /** Server-reported dataset list, or null before the first load. */
        this.sources = null;
        /** The user's TagDex preferences, with the same defaults the server uses. */
        this.prefs = { active_sources: ['danbooru_character'], display_min_count: 20, lean_min_count: 100, typeahead_enabled: true, quota_with_list: 8, quota_alone: 25 };
        /** Incremental narrowing cache, mirroring the trick upstream uses in prompttools.js getPossibleList. */
        this.lastWord = null;
        this.lastHits = null;
        /** Ceiling on hits collected in one sweep. Meaningful rather than arbitrary: the blob is sorted by post
         * count descending, so stopping early yields the most popular matches, not a random subset. */
        this.scanCap = 400;
        /** Callbacks waiting on the in-flight load. */
        this.pending = [];
    }

    /** Refresh loaded typeahead data after a dataset change. An old fetch must finish first. */
    reloadIndex() {
        if (this.status == 'unloaded') {
            return;
        }
        if (this.status == 'loading') {
            this.ensureLoaded(() => this.reloadIndex());
            return;
        }
        this.status = 'unloaded';
        this.shards = [];
        this.lastWord = null;
        this.lastHits = null;
        this.ensureLoaded();
    }

    /** Kicks off the index load if it has not started. Safe to call repeatedly and from anywhere. */
    ensureLoaded(callback = null) {
        if (callback) {
            if (this.status == 'ready' || this.status == 'empty' || this.status == 'failed') {
                callback();
                return;
            }
            this.pending.push(callback);
        }
        if (this.status != 'unloaded') {
            return;
        }
        this.status = 'loading';
        genericRequest('TagDexListSources', {}, data => {
            this.sources = data.sources;
            if (data.prefs) {
                this.prefs = Object.assign(this.prefs, data.prefs);
            }
            let wanted = [];
            for (let i = 0; i < this.sources.length; i++) {
                let source = this.sources[i];
                if (source.present && this.prefs.active_sources.includes(source.id)) {
                    wanted.push(source);
                }
            }
            if (wanted.length == 0) {
                this.finish('empty');
                return;
            }
            this.loadShards(wanted, 0);
        }, 0, () => this.finish('failed'));
    }

    /** Loads each active dataset's blob in sequence, then flips status to ready. */
    loadShards(wanted, index) {
        if (index >= wanted.length) {
            this.finish(this.shards.length > 0 ? 'ready' : 'empty');
            return;
        }
        let source = wanted[index];
        let min = this.prefs.lean_min_count;
        let version = source.index_version || `m${min}`;
        // The URL carries a fingerprint of the loaded dataset, and the response is served immutable, so a repeat
        // visit costs no network at all while a rebuilt dataset re-fetches automatically.
        fetch(`/TagDexIndex/${encodeURIComponent(source.id)}/${encodeURIComponent(version)}?min=${min}`, { credentials: 'same-origin' })
            .then(response => response.ok ? response.text() : Promise.reject(response.status))
            .then(text => {
                this.addShard(source, text);
                this.loadShards(wanted, index + 1);
            })
            .catch(() => {
                console.log(`[TagDex] Could not load index for ${source.id}.`);
                this.loadShards(wanted, index + 1);
            });
    }

    /** Settles the load and drains any waiting callbacks. */
    finish(status) {
        this.status = status;
        let waiting = this.pending;
        this.pending = [];
        for (let i = 0; i < waiting.length; i++) {
            waiting[i]();
        }
    }

    /** Parses one dataset blob into a shard: the raw text, per-record offsets, and the lowercase search haystack. */
    addShard(source, text) {
        if (!text || text.length == 0) {
            return;
        }
        let recStart = [];
        let hayParts = [];
        let pos = 0;
        while (pos < text.length) {
            let end = text.indexOf('\n', pos);
            if (end < 0) {
                end = text.length;
            }
            if (end > pos) {
                recStart.push(pos);
                let firstTab = text.indexOf('\t', pos);
                let name = firstTab < 0 || firstTab > end ? text.substring(pos, end) : text.substring(pos, firstTab);
                let copyright = '';
                if (firstTab >= 0 && firstTab < end) {
                    let secondTab = text.indexOf('\t', firstTab + 1);
                    if (secondTab >= 0 && secondTab < end) {
                        let thirdTab = text.indexOf('\t', secondTab + 1);
                        if (thirdTab >= 0 && thirdTab < end) {
                            copyright = text.substring(secondTab + 1, thirdTab);
                        }
                    }
                }
                hayParts.push(`${name}\t${copyright}`);
            }
            pos = end + 1;
        }
        if (recStart.length == 0) {
            return;
        }
        // Sentinel so entryAt() can slice the last record without a special case.
        recStart.push(text.length + 1);
        let hayStart = new Int32Array(recStart.length);
        let hay = '';
        let offset = 0;
        let pieces = [];
        for (let i = 0; i < hayParts.length; i++) {
            hayStart[i] = offset;
            pieces.push('\n');
            pieces.push(hayParts[i]);
            offset += hayParts[i].length + 1;
        }
        hayStart[hayParts.length] = offset;
        hay = pieces.join('').toLowerCase();
        this.shards.push({
            id: source.id,
            kind: source.kind,
            label: source.label,
            tagType: source.kind == 'artist' ? 1 : 4,
            raw: text,
            recStart: Int32Array.from(recStart),
            hay: hay,
            hayStart: hayStart,
            count: hayParts.length
        });
    }

    /** Total indexed entries across all shards. */
    totalEntries() {
        let total = 0;
        for (let i = 0; i < this.shards.length; i++) {
            total += this.shards[i].count;
        }
        return total;
    }

    /** Finds which entry a haystack offset falls inside, by binary search over the offset table. */
    entryIndexAt(shard, pos) {
        let low = 0;
        let high = shard.count - 1;
        while (low < high) {
            let mid = (low + high + 1) >> 1;
            if (shard.hayStart[mid] <= pos) {
                low = mid;
            }
            else {
                high = mid - 1;
            }
        }
        return low;
    }

    /** Classifies how good a match at `pos` is for entry `index`.
     * A match at the very start of the name and a match right after an underscore count equally as 'strong'. Booru
     * names put the distinguishing word last ("hatsune_miku", "kirisame_marisa"), so ranking a raw prefix above a
     * word-boundary hit would surface mikuma_(kancolle) at 1,245 posts ahead of hatsune_miku at 103,500 for "miku".
     * A mid-word hit, or a hit in the copyright rather than the name, stays weak. */
    isStrongMatch(shard, index, pos) {
        let start = shard.hayStart[index] + 1;
        if (pos == start) {
            return true;
        }
        let tab = shard.hay.indexOf('\t', start);
        if (tab >= 0 && pos > tab) {
            return false;
        }
        return shard.hay.charCodeAt(pos - 1) == 95;
    }

    /** Substring search across every shard. Returns {shard, index, strong} hits in blob order - which is already
     * post-count descending, so no sort is ever needed. */
    match(word) {
        let query = word.toLowerCase().replaceAll(' ', '_');
        if (query.length < 2 || this.status != 'ready') {
            return [];
        }
        if (this.lastWord && query.startsWith(this.lastWord) && this.lastHits) {
            let narrowed = [];
            for (let i = 0; i < this.lastHits.length; i++) {
                let hit = this.lastHits[i];
                let start = hit.shard.hayStart[hit.index] + 1;
                let stop = hit.shard.hayStart[hit.index + 1];
                let found = hit.shard.hay.indexOf(query, start);
                if (found >= start && found < stop) {
                    narrowed.push({ shard: hit.shard, index: hit.index, strong: this.isStrongMatch(hit.shard, hit.index, found) });
                }
            }
            this.lastWord = query;
            this.lastHits = narrowed;
            return narrowed;
        }
        let hits = [];
        for (let s = 0; s < this.shards.length; s++) {
            let shard = this.shards[s];
            let pos = 0;
            while (hits.length < this.scanCap) {
                pos = shard.hay.indexOf(query, pos);
                if (pos < 0) {
                    break;
                }
                let index = this.entryIndexAt(shard, pos);
                hits.push({ shard: shard, index: index, strong: this.isStrongMatch(shard, index, pos) });
                pos = shard.hayStart[index + 1];
                if (pos <= 0) {
                    break;
                }
            }
        }
        this.lastWord = query;
        this.lastHits = hits;
        return hits;
    }

    /** Splits one record out of a shard's blob. Fields: name, trigger, copyright, coreTags, count. */
    fieldsAt(shard, index) {
        let start = shard.recStart[index];
        let end = shard.recStart[index + 1] - 1;
        if (end > shard.raw.length) {
            end = shard.raw.length;
        }
        return shard.raw.substring(start, end).split('\t');
    }

    /** Builds the record shape the browse tab and /simple sheet consume. */
    recordAt(hit) {
        let fields = this.fieldsAt(hit.shard, hit.index);
        let tags = fields[3] ? fields[3].split(',').map(t => t.trim()).filter(t => t.length > 0) : [];
        return {
            source: hit.shard.id,
            kind: hit.shard.kind,
            tagType: hit.shard.tagType,
            name: fields[0],
            trigger: fields[1] || fields[0].replaceAll('_', ' '),
            copyright: fields[2] || '',
            tags: tags,
            count: parseInt(fields[4]) || 0
        };
    }

    /** Builds the suggestion-entry object for the prompt autocomplete popover.
     * Contract per prompttools.js onInput(): 'raw' enters the rich branch, 'name' is what gets inserted, and the
     * presence of 'tag' both colors the row and switches the splice anchor to the current word. */
    entryAt(hit, plainOnly = false) {
        let record = this.recordAt(hit);
        let entry = {
            raw: true,
            name: record.trigger,
            tag: record.tagType,
            tagdex: record
        };
        let display = record.trigger;
        let dash = display.indexOf(',');
        let primary = dash > 0 ? display.substring(0, dash) : display;
        let secondary = record.copyright ? record.copyright.replaceAll('_', ' ') : '';
        if (plainOnly) {
            // The /simple chip renderer reads 'clean' and ignores 'clean_html'. On the genpage the two are mutually
            // exclusive - prompttools.js lets 'clean' overwrite 'clean_html' - so exactly one is ever set.
            entry.clean = secondary ? `${primary} - ${secondary}` : primary;
        }
        else {
            let html = escapeHtmlNoBr(primary);
            if (secondary) {
                html += ` <span class="parens">${escapeHtmlNoBr(secondary)}</span>`;
            }
            entry.clean_html = html;
        }
        if (record.count > 0) {
            entry.count_display = largeCountStringify(record.count);
        }
        return entry;
    }

    /** Reads the effective match mode from whichever autocomplete host is asking. */
    readMatchMode(host) {
        if (host && host.matchMode) {
            return host.matchMode;
        }
        try {
            return getUserSetting('autocomplete.matchmode');
        }
        catch (e) {
            return 'Bucketed';
        }
    }

    /** Escapes bare parentheses so "saber (fate)" is not read as prompt weighting.
     * Parentheses already escaped, and parentheses inside a <...> tag, are left alone: a LoRA name
     * such as <lora:folder/name (v2):0.8> must reach the server unchanged. */
    escapePromptParens(text) {
        let source = `${text || ''}`;
        let out = '';
        let depth = 0;
        for (let i = 0; i < source.length; i++) {
            let ch = source[i];
            if (ch == '\\' && depth == 0 && i + 1 < source.length && (source[i + 1] == '(' || source[i + 1] == ')')) {
                out += ch + source[i + 1];
                i++;
                continue;
            }
            if (ch == '<') {
                depth++;
            }
            else if (ch == '>' && depth > 0) {
                depth--;
            }
            else if (depth == 0 && (ch == '(' || ch == ')')) {
                out += '\\';
            }
            out += ch;
        }
        return out;
    }

    /** Returns the part of a trigger that still needs inserting at the host's current word boundary.
     *
     * The stock completers search and replace one space-delimited word. A TagDex trigger can span several words,
     * so accepting `hatsune miku, vocaloid` after typing `hatsune mi` used to retain the completed first word and
     * insert the whole trigger after it. Narrowing only TagDex's inserted value keeps the host's own matching and
     * splice rules intact: `miku` still inserts the full trigger, while `hatsune mi` inserts only its remaining
     * `miku, vocaloid` tail. */
    insertionForPrompt(trigger, prompt, wordIndex) {
        if (!trigger || wordIndex <= 0 || wordIndex >= prompt.length) {
            return trigger;
        }
        let current = prompt.substring(wordIndex).toLowerCase();
        let before = prompt.substring(0, wordIndex);
        let beforeLow = before.toLowerCase();
        let triggerLow = trigger.toLowerCase();
        for (let i = 1; i < trigger.length; i++) {
            if (!/\s/.test(trigger[i - 1]) || /\s/.test(trigger[i])) {
                continue;
            }
            if (!triggerLow.substring(i).startsWith(current)) {
                continue;
            }
            let prefix = triggerLow.substring(0, i);
            if (!beforeLow.endsWith(prefix)) {
                continue;
            }
            let prefixStart = before.length - prefix.length;
            if (prefixStart > 0 && /[A-Za-z0-9_]/.test(before[prefixStart - 1])) {
                continue;
            }
            return trigger.substring(i);
        }
        return trigger;
    }

    /** Merges character suggestions into an autocomplete host's result list.
     * The only thing required of `host` is findLastWordIndex(), which both PromptTabCompleteClass and MAutoComplete
     * expose identically. Using the host's own copy is load-bearing: the caller computes the splice offset with its
     * findLastWordIndex, so a divergent copy here would splice at the wrong place. */
    augment(host, box, base, plainOnly = false, limit = 50) {
        if (this.status != 'ready' || !this.prefs.typeahead_enabled) {
            return base;
        }
        let prompt = getTextContent(box).substring(0, getTextSelRange(box)[0]);
        // Inside an unclosed '<...', the user is writing a prompt tag like <lora: or <wildcard:, and `base` is
        // already the prefix-completer list. Mirrors the check in prompttools.js getPossibleList (~274-281).
        let lastBrace = prompt.lastIndexOf('<');
        if (lastBrace != -1 && prompt.lastIndexOf('>') < lastBrace) {
            return base;
        }
        let wordIndex = host.findLastWordIndex(prompt);
        let word = prompt.substring(wordIndex);
        if (word.length < 2) {
            return base;
        }
        let hits = this.match(word);
        if (hits.length == 0) {
            return base;
        }
        let prefixOnly = this.readMatchMode(host) == 'StartsWith';
        let quota = base && base.length > 0 ? this.prefs.quota_with_list : this.prefs.quota_alone;
        let seen = new Set();
        if (base) {
            for (let i = 0; i < base.length; i++) {
                if (base[i] && base[i].low) {
                    seen.add(base[i].low);
                }
            }
        }
        let front = [];
        let backfill = [];
        for (let i = 0; i < hits.length && front.length + backfill.length < quota; i++) {
            let hit = hits[i];
            if (!hit.strong && prefixOnly) {
                continue;
            }
            let entry = this.entryAt(hit, plainOnly);
            // Escape after the prefix trim. The trim compares the raw trigger to what was typed;
            // escaping first would make "saber (f" fail to line up with "saber \(fate\)".
            entry.name = this.escapePromptParens(this.insertionForPrompt(entry.name, prompt, wordIndex));
            if (seen.has(entry.tagdex.name)) {
                continue;
            }
            seen.add(entry.tagdex.name);
            if (hit.strong) {
                front.push(entry);
            }
            else {
                backfill.push(entry);
            }
        }
        if (front.length == 0 && backfill.length == 0) {
            return base;
        }
        let merged = front.concat(base || []).concat(backfill);
        // Each host bounds its own suggestion list.
        if (merged.length > limit) {
            merged = merged.slice(0, limit);
        }
        return merged;
    }
}

tagDexCore = new TagDexCoreClass();

/** Session-scoped named character lists shared by both pickers and prompt completers. */
class TagDexCharacterListsClass {
    /** The only dataset named lists accept. */
    static Source = 'danbooru_character';

    constructor() {
        this.session = null;
        this.snapshot = null;
        this.pendingRead = null;
        this.pendingWrite = null;
        this.events = new EventTarget();
    }

    /** Drops cached data and in-flight work when the session changes or the page is left. */
    reset(session) {
        this.session = session;
        this.pendingRead = null;
        this.pendingWrite = null;
        this.publish(null);
    }

    /** Guards lookups and responses against the current session, including reauthentication. */
    scope() {
        let session = typeof session_id == 'undefined' ? null : session_id;
        if (this.session != session) {
            this.reset(session);
        }
        return session;
    }

    /** Returns only the current session's snapshot. */
    current() {
        this.scope();
        return this.snapshot;
    }

    /** Updates listeners only when the snapshot or the picker annotations change. */
    publish(snapshot) {
        let previous = this.snapshot;
        this.snapshot = snapshot;
        if (previous?.revision != snapshot?.revision || previous?.complete != snapshot?.complete
            || previous?.canEdit != snapshot?.canEdit || previous?.stale != snapshot?.stale
            || snapshot?.lists.some((list, i) => list.eligibleCount != previous?.lists[i]?.eligibleCount
                || JSON.stringify(list.unavailable) != JSON.stringify(previous?.lists[i]?.unavailable)
                || JSON.stringify(list.ineligible) != JSON.stringify(previous?.lists[i]?.ineligible))) {
            this.events.dispatchEvent(new Event('change'));
        }
    }

    /** Keeps typed API errors and prevents the generic wrapper from replaying edits after reauthentication. */
    request(route, payload, session) {
        return new Promise(resolve => {
            sendJsonToServer(`API/${route}`, { ...payload, session_id: session }, (status, data) => resolve(data), () => resolve(null), 10000);
        }).catch(() => null);
    }

    /** Checks the picker envelope before publishing it. */
    isSnapshot(data) {
        return data?.schema === 1 && typeof data.complete == 'boolean' && typeof data.canEdit == 'boolean'
            && typeof data.stale == 'boolean' && Array.isArray(data.lists)
            && (data.complete ? typeof data.revision == 'string' && data.revision.length > 0 : data.revision === null && data.lists.length == 0)
            && data.lists.every(list => list && typeof list.id == 'string' && typeof list.label == 'string'
                && typeof list.slug == 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(list.slug)
                && Number.isSafeInteger(list.eligibleCount) && Array.isArray(list.members)
                && Array.isArray(list.unavailable) && Array.isArray(list.ineligible));
    }

    /** Refreshes at most once in flight, and retains the last successful read during a network failure. */
    refresh() {
        let session = this.scope();
        if (!session || this.pendingWrite) {
            return Promise.resolve(this.snapshot);
        }
        if (this.pendingRead) {
            return this.pendingRead;
        }
        let read = this.request('TagDexGetCharacterLists', {}, session).then(data => {
            if (session != this.scope() || this.pendingRead != read) {
                return null;
            }
            this.pendingRead = null;
            if (this.isSnapshot(data)) {
                this.publish(data);
                return data;
            }
            if (data?.error_id == 'invalid_session_id') {
                this.reset(session);
                getSession();
            }
            else if (this.snapshot) {
                this.publish({ ...this.snapshot, stale: true });
            }
            return null;
        });
        this.pendingRead = read;
        return read;
    }

    /** Commits one desired state. After an uncertain result, reads back once and only reports success if applied. */
    async write(route, payload, expected, applied) {
        let session = this.scope();
        if (!session || !this.snapshot?.canEdit) {
            return 'Character lists are read-only.';
        }
        if (this.pendingWrite) {
            return 'Another list edit is in progress.';
        }
        this.pendingRead = null;
        let write = this.request(route, { ...payload, revision: expected }, session);
        this.pendingWrite = write;
        let data = await write;
        if (session != this.scope() || this.pendingWrite != write) {
            return 'Session changed. Reopen the list.';
        }
        this.pendingWrite = null;
        if (data?.complete && this.isSnapshot(data)) {
            this.publish(data);
            this.refresh();
            return '';
        }
        if (data?.error_id == 'invalid_session_id') {
            this.reset(session);
            getSession();
            return 'Session changed. Reopen the list.';
        }
        if (!data?.error || data.error_id == 'stale_revision' || data.error_id == 'offline') {
            let latest = await this.refresh();
            if (latest?.complete && applied(latest.lists.find(list => list.id == payload.id))) {
                return '';
            }
            if (latest?.revision != null && latest.revision != expected) {
                return 'The lists changed. Reopen the editor to review the latest state.';
            }
            return data?.error || 'Could not confirm the list edit.';
        }
        return data.error || 'Could not save the list edit.';
    }

    /** Autocomplete stays local. Named options carry display labels and insert only the prompt token. */
    modes(prefix, characters, simple) {
        let query = (prefix || '').toLowerCase();
        let modes = characters ? ['favorite', 'random', 'favorites'] : ['favorite', 'random'];
        let matches = modes.filter(mode => mode.startsWith(query));
        if (characters) {
            for (let list of this.current()?.lists || []) {
                if (!list.slug.startsWith(query)) {
                    continue;
                }
                let label = `${list.slug} · ${list.label}`;
                let option = { raw: true, name: `<characters:${list.slug}>` };
                if (simple) {
                    option.clean = label;
                }
                else {
                    option.clean_html = escapeHtmlNoBr(label);
                }
                matches.push(option);
                if (matches.length >= 25) {
                    break;
                }
            }
        }
        return matches;
    }

    /** Shows the exact prompt slug and the number of members eligible for generation. */
    listLabel(list) {
        return `${list.label} (${list.slug}) · ${list.eligibleCount}/${list.members.length}`;
    }

    /** Sets the requested membership against the current list revision. */
    setMember(id, name, present) {
        let snapshot = this.current();
        if (!snapshot?.lists.some(list => list.id == id)) {
            return Promise.resolve('That character list does not exist.');
        }
        return this.write('TagDexSetCharacterListMember', { id, name, present }, snapshot.revision,
            list => list && list.members.includes(name) == present);
    }

    /** Builds the list picker and keeps the view switch available independently. */
    mount(host, view, { simple, favorites, changeFavorites, change, insert, edit, signal }) {
        let makeButton = (label, action) => {
            let button = document.createElement('button');
            button.type = 'button';
            button.className = simple ? 'm-tagdex-action' : 'basic-button';
            button.textContent = label;
            button.addEventListener('click', action);
            return button;
        };
        let row = document.createElement('div');
        row.className = 'tagdex-list-controls';
        let select = document.createElement('select');
        select.className = simple ? 'tagdex-list-filter' : 'tagdex-list-filter tagdex-select auto-dropdown';
        select.setAttribute('aria-label', 'Character List');
        let note = document.createElement('div');
        note.className = 'tagdex-list-notice';
        note.setAttribute('role', 'status');
        let value = '';
        let displayedCardEditing = false;
        let list = () => this.current()?.lists.find(item => item.id == value);
        let add = makeButton('New', () => edit(null));
        add.setAttribute('aria-label', 'New Character List');
        let manage = makeButton('Manage', () => edit(list()));
        manage.setAttribute('aria-label', 'Manage Character List');
        let prompt = makeButton('Insert', () => {
            let active = list();
            if (active) {
                insert(`<characters:${active.slug}>`);
            }
        });
        prompt.setAttribute('aria-label', 'Insert Character List Prompt Tag');
        let choose = valueToSelect => {
            value = select.value = valueToSelect;
            prompt.disabled = manage.disabled = !list();
            change(value);
        };
        let render = () => {
            let data = this.current();
            let editing = data?.canEdit == true;
            let cardEditing = editing && data.lists.length > 0;
            let visible = editing || data?.complete || data?.stale;
            host.hidden = !visible;
            host.classList.toggle('tagdex-list-read-only', !editing);
            add.hidden = manage.hidden = !editing;
            note.textContent = data?.stale ? (data.complete ? 'Showing the last available lists.' : 'Character lists have not synced.') : '';
            let options = [new Option('No list', '')];
            for (let item of data?.lists || []) {
                options.push(new Option(this.listLabel(item), item.id));
            }
            select.replaceChildren(...options);
            let active = list();
            if (value && !active) {
                choose('');
            }
            else {
                select.value = value;
                prompt.disabled = manage.disabled = !active;
                if (active || displayedCardEditing != cardEditing) {
                    change(value);
                }
            }
            displayedCardEditing = cardEditing;
        };
        row.append(select, add, manage, prompt);
        host.append(row, note);
        select.addEventListener('change', () => choose(select.value));
        view.addEventListener('click', () => {
            favorites = !favorites;
            view.setAttribute('aria-pressed', `${favorites}`);
            if (simple) {
                view.textContent = favorites ? '★ Favorites' : 'All';
            }
            changeFavorites(favorites);
        });
        this.events.addEventListener('change', render, { signal });
        render();
    }
}

let tagDexCharacterLists = new TagDexCharacterListsClass();
if (typeof getSession == 'function') {
    let getSwarmSession = getSession;
    getSession = callback => getSwarmSession(() => {
        if (tagDexCharacterLists.session != session_id) {
            tagDexCharacterLists.refresh();
        }
        callback?.();
    });
}
window.addEventListener('focus', () => tagDexCharacterLists.refresh());
window.addEventListener('pagehide', () => tagDexCharacterLists.reset(null));
window.addEventListener('pageshow', event => {
    if (event.persisted) {
        tagDexCharacterLists.refresh();
    }
});
