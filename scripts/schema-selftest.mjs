// Checks the migration runner (schema.js) on in-memory databases.
//   node scripts/schema-selftest.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { applySchema, runMigrations } = require('../schema.js');
const real = require('../migrations.js');

const cols = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
const version = (db) => db.pragma('user_version', { simple: true });

// the real migration list is well formed
assert.ok(Array.isArray(real));
for (const m of real) assert.ok(typeof m.name === 'string' && typeof m.up === 'function', 'every migration has a name and an up()');

// the legacy schema builds on an empty database and the version tracks the list
const fresh = new Database(':memory:');
applySchema(fresh);
assert.ok(cols(fresh, 'users').includes('public_id') && cols(fresh, 'payout_settings').includes('bank'));
assert.equal(version(fresh), real.length);
applySchema(fresh); // idempotent
assert.equal(version(fresh), real.length);

// migrations run in order, once each
const db = new Database(':memory:');
db.exec('CREATE TABLE t (id INTEGER)');
const ran = [];
const list = [
  { name: 'one', up: (d) => { ran.push(1); d.exec('ALTER TABLE t ADD COLUMN a TEXT'); } },
  { name: 'two', up: (d) => { ran.push(2); d.exec('ALTER TABLE t ADD COLUMN b TEXT'); } },
];
runMigrations(db, list);
assert.deepEqual(ran, [1, 2]); assert.deepEqual(cols(db, 't'), ['id', 'a', 'b']); assert.equal(version(db), 2);
runMigrations(db, list);
assert.deepEqual(ran, [1, 2], 'already applied: nothing runs again');

// a later migration is picked up on its own
list.push({ name: 'three', up: (d) => { ran.push(3); d.exec('ALTER TABLE t ADD COLUMN c TEXT'); } });
runMigrations(db, list);
assert.deepEqual(ran, [1, 2, 3]); assert.equal(version(db), 3);

// a failing migration changes nothing, leaves the version alone and throws
list.push({ name: 'broken', up: (d) => { d.exec('ALTER TABLE t ADD COLUMN d TEXT'); throw new Error('boom'); } });
assert.throws(() => runMigrations(db, list), /boom/);
assert.deepEqual(cols(db, 't'), ['id', 'a', 'b', 'c'], 'the half-done ALTER is rolled back');
assert.equal(version(db), 3);

// code older than the database (a rollback): warns, does not touch anything, does not throw
const newer = new Database(':memory:');
newer.pragma('user_version = 9');
const warn = console.warn;
let warned = '';
console.warn = (m) => { warned = m; };
runMigrations(newer, list);
console.warn = warn;
assert.match(warned, /newer than this code/); assert.equal(version(newer), 9);


// ── game catalog (lib/gamesStore.js) ─────────────────────────────────────────
const store = require('../lib/gamesStore.js');
const cat = new Database(':memory:');
cat.pragma('foreign_keys = ON');
applySchema(cat);
const entries = () => store.listAll(cat);
const g = (id, category, depots) => ({ id, name: `Game ${id}`, category, online: false, ...(depots && { depots }) });
store.replaceAll(cat, []);
store.insert(cat, g('1', 'standard', [{ id: '11', manifest: '111' }, { id: '12', manifest: '222' }]));
store.insert(cat, g('2', 'unique'));
store.insert(cat, g('3', 'standard'));
assert.deepEqual(entries().map((e) => e.id), ['1', '2', '3'], 'insertion order is catalog order');
assert.deepEqual(entries()[0].depots, [{ id: '11', manifest: '111' }, { id: '12', manifest: '222' }], 'depots keep order');
assert.equal('depots' in entries()[1], false, 'a game without depots has no depots key');
assert.throws(() => store.insert(cat, g('1', 'adult')), /UNIQUE|constraint/, 'duplicate appid');
assert.throws(() => store.insert(cat, { ...g('4', 'standard'), extra: 1 }), /unknown game field/);
assert.throws(() => store.insert(cat, g('x', 'standard')), /bad game id/);
assert.throws(() => store.insert(cat, g('5', 'nope')), /unknown category/);
assert.throws(() => store.insert(cat, g('6', 'standard', [{ id: '1', manifest: 'zz' }])), /bad depot/);
assert.equal(entries().length, 3, 'a rejected insert changes nothing');

const old = store.edit(cat, '1', (e) => ({ ...e, online: true }));
assert.equal(old.online, false);
assert.deepEqual(entries().map((e) => e.id), ['1', '2', '3'], 'same category keeps the position');
assert.equal(entries()[0].online, true);
assert.equal(entries()[0].depots.length, 2, 'depots survive an edit');
assert.equal(entries()[0].lobby, undefined, 'lobby is off by default');
store.edit(cat, '2', (e) => ({ ...e, lobby: true }));
assert.equal(store.getOne(cat, '2').lobby, true, 'lobby flag round-trips');
store.edit(cat, '2', ({ lobby: _l, ...e }) => e);
assert.equal(store.getOne(cat, '2').lobby, undefined, 'lobby flag turns off');
store.edit(cat, '1', (e) => ({ ...e, category: 'adult' }));
assert.deepEqual(entries().map((e) => e.id), ['2', '3', '1'], 'another category moves the game last');
assert.throws(() => store.edit(cat, '3', (e) => ({ ...e, name: '' })), /name is required/);
assert.equal(store.getOne(cat, '3').name, 'Game 3', 'a failed edit rolls back (the game is not lost)');
store.edit(cat, '2', () => null);
assert.deepEqual(entries().map((e) => e.id), ['3', '1']);
assert.equal(cat.prepare('SELECT COUNT(*) AS n FROM game_depots WHERE game_id = ?').get('2').n, 0);
assert.throws(() => store.edit(cat, '99', (e) => e), /not in the catalog/);
assert.deepEqual(Object.keys(store.byCategory(entries())), ['standardGames', 'uniqueGames', 'adultGames', 'exclusiveGames']);
// Photon games: network + launch options with {code}; checked on write.
store.edit(cat, '3', (e) => ({ ...e, network: 'photon_cloud', joinArgs: '--join-code {code}' }));
assert.deepEqual([store.getOne(cat, '3').network, store.getOne(cat, '3').joinArgs], ['photon_cloud', '--join-code {code}']);
assert.equal('network' in store.getOne(cat, '1'), false, 'no network key on other games');
assert.throws(() => store.edit(cat, '3', (e) => ({ ...e, network: 'lan' })), /unknown network/);
assert.throws(() => store.edit(cat, '3', (e) => ({ ...e, joinArgs: '--join' })), /bad joinArgs/);
assert.throws(() => store.edit(cat, '3', (e) => ({ ...e, joinArgs: '"{code}" & calc' })), /bad joinArgs/);
assert.throws(() => store.edit(cat, '1', (e) => ({ ...e, joinArgs: '{code}' })), /needs network/);
assert.throws(() => store.edit(cat, '1', (e) => ({ ...e, network: 'addon', joinArgs: '{code}' })), /needs network/);
store.edit(cat, '1', (e) => ({ ...e, network: 'addon' }));
assert.equal(store.getOne(cat, '1').network, 'addon');
store.createTables(cat); // idempotent on a database that already has the columns
const snap = store.snapshotText(entries());
assert.deepEqual(JSON.parse(snap).games, entries());
assert.equal(snap.split('\n').length, entries().length + 3, 'one game per line');

console.log('schema selftest: OK');
