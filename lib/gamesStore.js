'use strict';
// The game catalog in SQLite (tables games + game_depots), replacing the
// hand-edited games.js. Shared by the server (lib/catalog.js, after
// migrations) and by scripts/lib/gameZip.mjs (Game Adder, add-game, the Discord
// bot), which open the database file directly; every function takes `db`.
//
// An entry is the same object games.js used to hold:
//   { id, name, category, online, lobby?, description?, network?, joinArgs?, depots?: [{ id, manifest }] }
// online: the game's «Дополнение» (online-fix) works in the launcher. lobby: a lobby
//   can be made for the game (Steam says it has multiplayer; whether it really works
//   through the emulator is the owner's call, so it can be turned off per game).
// network: how the game's own multiplayer connects, when that matters to lobbies
//   ('photon_cloud': the game's rooms live on Photon servers, players meet by a
//   room code; 'addon': online works only through the game's «Дополнение»
//   (online-fix) — no lobby, the lobby's game mode would break it). joinArgs: launch options that open the game straight into a
//   room, with {code} for the room code (e.g. "--join-code {code}"); only for
//   the rare game that reads one from the command line.
// `pos` keeps the order of the old arrays (and so the order of the lists in
// the launcher): new games go last, a category change moves the game last.
const fs = require('fs');
const path = require('path');

const CATEGORIES = ['standard', 'unique', 'adult', 'exclusive'];
const NETWORKS = ['photon_cloud', 'addon'];
const FIELDS = new Set(['id', 'name', 'category', 'online', 'lobby', 'description', 'network', 'joinArgs', 'depots']);
// Launch options go to the game through Steam: plain words only, no quotes.
const JOIN_ARGS_RE = /^[A-Za-z0-9_+\-./:={} ]{1,200}$/;

function createTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS games (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      category    TEXT NOT NULL CHECK (category IN ('standard','unique','adult','exclusive')),
      online      INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      pos         INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS game_depots (
      game_id  TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      pos      INTEGER NOT NULL,
      depot_id TEXT NOT NULL,
      manifest TEXT NOT NULL,
      PRIMARY KEY (game_id, pos)
    );
    CREATE INDEX IF NOT EXISTS idx_game_depots_depot ON game_depots(depot_id);
  `);
  // Columns added after the table first shipped (migration 'games.network' runs
  // this too); scripts open the database without migrating, so it lives here.
  const cols = new Set(db.prepare('PRAGMA table_info(games)').all().map((c) => c.name));
  if (!cols.has('network')) db.exec('ALTER TABLE games ADD COLUMN network TEXT');
  if (!cols.has('join_args')) db.exec('ALTER TABLE games ADD COLUMN join_args TEXT');
  if (!cols.has('lobby')) db.exec('ALTER TABLE games ADD COLUMN lobby INTEGER NOT NULL DEFAULT 0');
}

// Throws on anything the old file format could not hold, so a typo can't turn
// into a silently dropped field.
function validate(entry) {
  if (!entry || typeof entry !== 'object') throw new Error('game entry must be an object');
  for (const k of Object.keys(entry)) if (!FIELDS.has(k)) throw new Error(`unknown game field: ${k}`);
  if (!/^\d+$/.test(String(entry.id))) throw new Error(`bad game id: ${entry.id}`);
  if (typeof entry.name !== 'string' || !entry.name.trim()) throw new Error('game name is required');
  if (!CATEGORIES.includes(entry.category)) throw new Error(`unknown category: ${entry.category}`);
  if (entry.network !== undefined && !NETWORKS.includes(entry.network)) throw new Error(`unknown network: ${entry.network}`);
  if (entry.joinArgs !== undefined) {
    if (entry.network !== 'photon_cloud') throw new Error('joinArgs needs network photon_cloud');
    if (typeof entry.joinArgs !== 'string' || !JOIN_ARGS_RE.test(entry.joinArgs) || !entry.joinArgs.includes('{code}')) {
      throw new Error(`bad joinArgs: ${entry.joinArgs}`);
    }
  }
  for (const d of entry.depots ?? []) {
    if (!/^\d+$/.test(String(d.id)) || !/^\d+$/.test(String(d.manifest))) throw new Error(`bad depot: ${JSON.stringify(d)}`);
  }
}

function maxPos(db) {
  return db.prepare('SELECT COALESCE(MAX(pos), 0) AS m FROM games').get().m;
}

function writeRow(db, entry, pos) {
  db.prepare('INSERT INTO games (id, name, category, online, lobby, description, network, join_args, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(String(entry.id), entry.name, entry.category, entry.online ? 1 : 0, entry.lobby ? 1 : 0, entry.description ?? null,
      entry.network ?? null, entry.joinArgs ?? null, pos);
  const ins = db.prepare('INSERT INTO game_depots (game_id, pos, depot_id, manifest) VALUES (?, ?, ?, ?)');
  (entry.depots ?? []).forEach((d, i) => ins.run(String(entry.id), i, String(d.id), String(d.manifest)));
}

function toEntry(row, depots) {
  const e = { id: row.id, name: row.name, category: row.category, online: !!row.online };
  if (row.lobby) e.lobby = true;
  if (row.description) e.description = row.description;
  if (row.network) e.network = row.network;
  if (row.join_args) e.joinArgs = row.join_args;
  if (depots?.length) e.depots = depots;
  return e;
}

/** Every game, in catalog order, shaped like the old games.js entries. */
function listAll(db) {
  const depots = new Map();
  for (const d of db.prepare('SELECT game_id, depot_id, manifest FROM game_depots ORDER BY game_id, pos').iterate()) {
    if (!depots.has(d.game_id)) depots.set(d.game_id, []);
    depots.get(d.game_id).push({ id: d.depot_id, manifest: d.manifest });
  }
  return db.prepare('SELECT id, name, category, online, lobby, description, network, join_args FROM games ORDER BY pos').all()
    .map((row) => toEntry(row, depots.get(row.id)));
}

function getOne(db, id) {
  const row = db.prepare('SELECT id, name, category, online, lobby, description, network, join_args FROM games WHERE id = ?').get(String(id));
  if (!row) return null;
  const depots = db.prepare('SELECT depot_id AS id, manifest FROM game_depots WHERE game_id = ? ORDER BY pos').all(row.id);
  return toEntry(row, depots);
}

/** Appends a game. Throws if the id is taken. */
function insert(db, entry) {
  validate(entry);
  db.transaction(() => writeRow(db, entry, maxPos(db) + 1))();
}

/**
 * fn(copy) returns the new entry, or null to remove the game. The same
 * category keeps the position; another category moves the game last.
 * Returns the previous entry.
 */
function edit(db, id, fn) {
  return db.transaction(() => {
    const old = getOne(db, id);
    if (!old) throw new Error(`appid ${id} not in the catalog`);
    const next = fn(structuredClone(old));
    const { pos } = db.prepare('SELECT pos FROM games WHERE id = ?').get(String(id));
    db.prepare('DELETE FROM games WHERE id = ?').run(String(id)); // depots go with it (foreign_keys is on)
    if (next) {
      validate(next);
      writeRow(db, next, next.category === old.category ? pos : maxPos(db) + 1);
    }
    return old;
  })();
}

/** Replaces the whole catalog (import of games.js / the snapshot). */
function replaceAll(db, entries) {
  db.transaction(() => {
    db.exec('DELETE FROM game_depots; DELETE FROM games;');
    entries.forEach((e, i) => { validate(e); writeRow(db, e, i + 1); });
  })();
}

/** { standardGames, uniqueGames, adultGames, exclusiveGames } from a flat list. */
function byCategory(entries) {
  const out = { standardGames: [], uniqueGames: [], adultGames: [], exclusiveGames: [] };
  for (const e of entries) out[`${e.category}Games`].push(e);
  return out;
}

// ── offline copies of the catalog ───────────────────────────────────────────
const SNAPSHOT = 'catalog.snapshot.json';

/** One game per line, so git diffs stay as small as they were with games.js. */
function snapshotText(entries) {
  return `{"games":[\n${entries.map((e) => '  ' + JSON.stringify(e)).join(',\n')}\n]}\n`;
}

/**
 * Where an empty database gets its first catalog from: games.js (the live
 * file on the VPS at migration time), else the committed snapshot. null: none.
 */
function readLegacy(dir) {
  const js = path.resolve(dir, 'games.js');
  if (fs.existsSync(js)) {
    delete require.cache[require.resolve(js)];
    const g = require(js);
    return [...g.standardGames, ...g.uniqueGames, ...g.adultGames, ...g.exclusiveGames];
  }
  const snap = path.resolve(dir, SNAPSHOT);
  if (fs.existsSync(snap)) return JSON.parse(fs.readFileSync(snap, 'utf8')).games;
  return null;
}

module.exports = {
  CATEGORIES, NETWORKS, SNAPSHOT, createTables, validate, listAll, getOne, insert, edit, replaceAll, byCategory,
  snapshotText, readLegacy,
};
