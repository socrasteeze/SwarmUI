/** Shared Classic model matcher. Browser requests and paging are exercised in verify-model-list-cap.mjs. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

let source = readFileSync(new URL('../../../wwwroot/js/util.js', import.meta.url), 'utf8');
let { rankTextSearch, textMatchesSearch } = runInNewContext(`${source}\n({ rankTextSearch, textMatchesSearch });`, {
    document: { addEventListener() {} }
});

let fields = ['SomeFolder/Craterbloom.safetensors', 'Style Pack', 'Lunar Pose'];
assert.equal(textMatchesSearch(fields, 'BLOOM'), true);
assert.equal(textMatchesSearch(fields, 'pack\tBLOOM lunar'), true);
assert.equal(textMatchesSearch(fields, 'bloom somefolder pack'), true);
assert.equal(textMatchesSearch(fields, 'bloom missing'), false);
assert.equal(textMatchesSearch(fields, '   '), true);
assert.equal(textMatchesSearch('Set/Élan Star', 'ÉLAN'), true);

let models = ['Shelf/Megabloom', 'Shelf/Soft(Bloom)', 'Shelf/Bloom Wash', 'Shelf/Bloom', 'Shelf/Bloom Mist'];
assert.deepEqual(Array.from(rankTextSearch(models, 'bloom')), [
    'Shelf/Bloom', 'Shelf/Bloom Wash', 'Shelf/Bloom Mist', 'Shelf/Soft(Bloom)', 'Shelf/Megabloom'
]);
assert.deepEqual(Array.from(rankTextSearch(models, 'MiST\u00a0OOM')), ['Shelf/Bloom Mist']);
assert.deepEqual(Array.from(rankTextSearch(models, 'shelf/bloom mist')), ['Shelf/Bloom Mist']);
assert.deepEqual(Array.from(rankTextSearch(['Shelf/Bloom Mist.safetensors', 'Shelf/Bloom.safetensors'], 'bloom')), [
    'Shelf/Bloom.safetensors', 'Shelf/Bloom Mist.safetensors'
]);
console.log('PASS  shared Classic model search');
