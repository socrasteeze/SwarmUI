import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let favorites = readFileSync(new URL('../TagDexFavorites.cs', import.meta.url), 'utf8');
let animaDex = readFileSync(new URL('../TagDexAnimaDex.cs', import.meta.url), 'utf8');

assert.match(favorites, /return\s*\(Read\(user\),\s*Read\(user,\s*RemovalsStoreName\)\)/,
    'Read both stored sets before writing.');
assert.match(favorites, /JsonDocument\.Parse\(raw\)[\s\S]*?ParseNames\(data\.RootElement\)/,
    'Validate stored JSON before use.');
assert.match(favorites, /ParseNames\(JsonElement array\)[\s\S]*?JsonValueKind\.Array[\s\S]*?string\.IsNullOrWhiteSpace/,
    'Require an array and reject empty names.');
assert.match(favorites, /Toggle\([^\n]*\)\s*\{\s*return Change\([\s\S]*?Set\([^\n]*\)\s*\{\s*return Change\(/,
    'Route toggle and set through the same write path.');
assert.match(favorites, /lock\s*\(user\)\s*\{\s*[^;]*ReadForWrite\(user\);[\s\S]*?SaveChange\(user,\s*favorites,\s*removals\)/,
    'Read and write both sets under the user lock.');
assert.match(favorites, /favorited \? removals\.Remove\(key\) : removals\.Add\(key\);\s*if \(changed \|\| removalChanged\)/,
    'Persist removals even when the favorite was already absent, and clear them when it is restored.');
assert.match(favorites, /GenericData\.Upsert\([^;]*?StoreName[^;]*?RemovalsStoreName[^;]*?\);/,
    'Write both sets in one upsert.');

assert.match(animaDex, /lock\s*\(session\.User\)\s*\{\s*[^;]*TagDexFavorites\.ReadForWrite\(session\.User\)/,
    'Reconciliation reads both sets under the user lock.');
assert.match(animaDex, /JsonDocument\.Parse\(text\)[\s\S]*?TryGetProperty\("favorites",\s*out JsonElement values\)[\s\S]*?TagDexFavorites\.ParseNames\(values\)/,
    'Require the remote favorites property and apply shared validation.');
assert.match(animaDex, /!removedNames\.Contains\(name\)\s*&&\s*localNames\.Add\(name\)/,
    'Keep removed favorites out of the local import.');
assert.match(animaDex, /remoteRemovals\.IntersectWith\(remoteNames\)[\s\S]*?remoteRemovals\.Concat\(localNames\.Except\(remoteNames\)\)[\s\S]*?bool favorited = !remoteRemovals\.Contains\(name\);\s*[^;]*SetFavoriteAsync\(cfg,\s*mode,\s*name,\s*favorited\)/,
    'Send removals for remote favorites and restore missing local favorites to the remote.');

console.log('TagDex favorites sync source checks passed.');
