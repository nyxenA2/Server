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

console.log('schema selftest: OK');
