'use strict';
// Games that are in ManifestHub3 but not in the catalog yet: the launcher finds
// them by name (lookup) and adds one on request (addGame). Only the .lua is
// stored, no depots: the launcher installs just the .lua and SteamTools fetches
// the manifests itself, same as the bot's steamtools.games source.
const fs = require('fs');
const path = require('path');
const db = require('../db');
const store = require('./gamesStore');
const { ROOT, storagePath } = require('./config');
const { catalog, reloadGamesNow } = require('./catalog');

const RAW = 'https://raw.githubusercontent.com/steamtools-games/ManifestHub3';
const UA = { 'User-Agent': 'NovaServer/1.0' };

async function fetchLua(appId) {
  const r = await fetch(`${RAW}/${appId}/${appId}.lua`, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (r.status !== 200) return null;
  const lua = await r.text();
  return lua.includes(`addappid(${appId})`) ? lua : null;
}

// Games the owner removed from the catalog on purpose (bot panel): not re-addable.
function removedIds() {
  try { return new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'games-removed.json'), 'utf8'))); } catch { return new Set(); }
}

async function steamSearch(term) {
  const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&cc=us&l=english`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(5000) });
  const items = (await r.json()).items ?? [];
  return items.filter((i) => i.type === 'app' && !/soundtrack|\bost\b|artbook/i.test(i.name)).map((i) => ({ id: String(i.id), name: i.name }));
}

// Catalog-missing candidates for what the user typed (an appid or part of a title) that
// ManifestHub has files for: [{ id, name }], at most 5.
async function lookup(text) {
  const q = String(text).trim().slice(0, 80);
  if (q.length < 2) return [];
  const found = /^\d+$/.test(q) ? [{ id: q, name: null }] : await steamSearch(q);
  const fresh = found.filter((g) => !catalog.KNOWN_APP_IDS.has(g.id) && !removedIds().has(g.id)).slice(0, 8);
  const has = await Promise.all(fresh.map((g) => fetchLua(g.id).then(Boolean, () => false)));
  return fresh.filter((_, i) => has[i]).slice(0, 5);
}

// Steam categories: 36 Online PvP, 38 Online Co-op; 1 Multi-player counts only when it isn't
// purely split-screen (24/37/39). Same rule as the bot's gameOps.hasOnline.
function hasOnline(categories) {
  const ids = new Set((categories || []).map((c) => c.id));
  return ids.has(36) || ids.has(38) || (ids.has(1) && ![24, 37, 39].some((i) => ids.has(i)));
}

// One add at a time: each is several Steam requests, and two users asking for the same game must not collide.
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

  const { classifyGame, fetchProtection } = await import('../scripts/lib/gameZip.mjs');
  const { category } = classifyGame(data, await fetchProtection(appId));
  if (!category) throw Object.assign(new Error('Cannot pick a section for this game'), { status: 422 });

  // File first, catalog row last: a failed run leaves an unreferenced .lua, never a dangling row.
  const dir = path.join(storagePath, 'lua');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${appId}.lua`), lua, { mode: 0o644 });
  store.insert(db.raw, { id: appId, name: data.name, category, online: false, ...(hasOnline(data.categories) && { lobby: true }) });
  reloadGamesNow();
  return { game: store.getOne(db.raw, appId), added: true };
}

const addGame = (appId) => serial(() => addNow(String(appId)));

module.exports = { lookup, addGame };
