'use strict';
// ManifestHub games missing from the catalog: launcher looks up by name and adds on request.
// Only the .lua is stored; SteamTools fetches manifests.
const fs = require('fs');
const path = require('path');
const db = require('../db');
const store = require('./gamesStore');
const { ROOT, storagePath } = require('./config');
const { catalog, reloadGamesNow } = require('./catalog');

const RAW = 'https://raw.githubusercontent.com/steamtools-games/ManifestHub3';
const UA = { 'User-Agent': 'NovaServer/1.0' };

// SteamTools runs the .lua inside Steam: only its three declaration calls with literal args, so a poisoned upstream file is refused.
const LUA_ARG = String.raw`\s*(?:\d+|"[\w.-]*"|null|nil|true|false)\s*`;
const LUA_LINE = new RegExp(String.raw`^\s*(?:(?:addappid|setManifestid|addtoken)\((?:${LUA_ARG}(?:,${LUA_ARG})*)?\)\s*;?\s*)?(?:--.*)?$`);
function isSafeLua(lua, appId) {
  return typeof lua === 'string' && lua.includes(`addappid(${appId})`) && lua.split(/\r?\n/).every((l) => LUA_LINE.test(l));
}

async function fetchLua(appId) {
  const r = await fetch(`${RAW}/${appId}/${appId}.lua`, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (r.status !== 200) return null;
  const lua = await r.text();
  return isSafeLua(lua, appId) ? lua : null;
}

// Owner-removed games are not re-addable.
function removedIds() {
  try { return new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'games-removed.json'), 'utf8'))); } catch { return new Set(); }
}

async function steamSearch(term) {
  const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&cc=us&l=english`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(5000) });
  const items = (/** @type {any} */ (await r.json())).items ?? []; // Steam's JSON, filtered below
  return items.filter((i) => i.type === 'app' && !/soundtrack|\bost\b|artbook/i.test(i.name)).map((i) => ({ id: String(i.id), name: i.name }));
}

// Up to 5 candidates (appid or title part) with ManifestHub files.
async function lookup(text) {
  const q = String(text).trim().slice(0, 80);
  if (q.length < 2) return [];
  const found = /^\d+$/.test(q) ? [{ id: q, name: null }] : await steamSearch(q);
  const fresh = found.filter((g) => !catalog.KNOWN_APP_IDS.has(g.id) && !removedIds().has(g.id)).slice(0, 8);
  const has = await Promise.all(fresh.map((g) => fetchLua(g.id).then(Boolean, () => false)));
  return fresh.filter((_, i) => has[i]).slice(0, 5);
}

// Steam categories 36/38 online; 1 multi-player unless split-screen (24/37/39). As bot gameOps.hasOnline.
function hasOnline(categories) {
  const ids = new Set((categories || []).map((c) => c.id));
  return ids.has(36) || ids.has(38) || (ids.has(1) && ![24, 37, 39].some((i) => ids.has(i)));
}

// One add at a time: several Steam requests each.
let queue = Promise.resolve();
const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

async function addNow(appId) {
  if (catalog.KNOWN_APP_IDS.has(appId)) return { game: store.getOne(db.raw, appId) };
  if (removedIds().has(appId)) throw Object.assign(new Error('Game is removed from the catalog'), { status: 403 });
  const lua = await fetchLua(appId);
  if (!lua) throw Object.assign(new Error('Not in ManifestHub yet'), { status: 404 });

  const resp = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us`, { headers: UA, signal: AbortSignal.timeout(10000) });
  const data = (await resp.json())?.[appId]?.data;
  if (data?.type !== 'game') throw Object.assign(new Error('Not a game'), { status: 422 });

  const { classifyGame, fetchProtection, fetchTags } = await import('../scripts/lib/gameZip.mjs');
  const [protection, tags] = await Promise.all([fetchProtection(appId), fetchTags(appId)]);
  const { category } = classifyGame(data, protection, tags);
  if (!category) throw Object.assign(new Error('Cannot pick a section for this game'), { status: 422 });

  // File first, catalog row last: failure never leaves a dangling row.
  const dir = path.join(storagePath, 'lua');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${appId}.lua`), lua, { mode: 0o644 });
  store.insert(db.raw, { id: appId, name: data.name, category, online: false, ...(hasOnline(data.categories) && { lobby: true }) });
  reloadGamesNow();
  return { game: store.getOne(db.raw, appId), added: true };
}

const addGame = (appId) => serial(() => addNow(String(appId)));

module.exports = { lookup, addGame, isSafeLua };
