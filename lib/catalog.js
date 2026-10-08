'use strict';
// Game catalog (games + game_depots) and derived data, plus Steam descriptions.
// `catalog` is one mutable object replaced on reload: always read `catalog.<field>`, never keep a field.
const db = require('../db');
const store = require('./gamesStore');
const { TIER_RANK } = require('./config');
const { refreshUserStatus } = require('./auth');
const { prefetchArt } = require('./art');

const idsOf = (arr) => new Set((arr || []).map((g) => String(g.id)));

const catalog = {
  standardGames: [], uniqueGames: [], adultGames: [], exclusiveGames: [], mods: [],
  UNIQUE_IDS: new Set(), ADULT_IDS: new Set(), EXCLUSIVE_IDS: new Set(),
  RENTAL_GAMES: { adult: [], unique: [], exclusive: [] },
  // depotId -> Set<appId>: a token for one game can't pull another's depots; depots are shared.
  DEPOT_OWNER: new Map(),
  GAME_NAMES: new Map(),
  KNOWN_APP_IDS: new Set(),
  // Lobby games: `lobby` flag, or `online` (has an addon).
  LOBBY_IDS: new Set(),
  // appId -> { network, joinArgs } for games needing lobby help.
  GAME_NETWORK: new Map(),
};

// Recompute derived data from the DB (startup and /api/admin/reload-games).
function reloadGameData() {
  const g = store.byCategory(db.getGameCatalog());
  delete require.cache[require.resolve('../mods')];
  g.mods = require('../mods');
  const all = [...g.standardGames, ...g.uniqueGames, ...g.adultGames, ...g.exclusiveGames];
  const depotOwner = new Map();
  for (const game of all) {
    for (const d of game.depots || []) {
      const id = String(d.id);
      if (!depotOwner.has(id)) depotOwner.set(id, new Set());
      depotOwner.get(id).add(String(game.id));
    }
  }
  Object.assign(catalog, {
    standardGames: g.standardGames, uniqueGames: g.uniqueGames, adultGames: g.adultGames, exclusiveGames: g.exclusiveGames, mods: g.mods,
    UNIQUE_IDS: idsOf(g.uniqueGames), ADULT_IDS: idsOf(g.adultGames), EXCLUSIVE_IDS: idsOf(g.exclusiveGames),
    RENTAL_GAMES: { adult: g.adultGames, unique: g.uniqueGames, exclusive: g.exclusiveGames },
    DEPOT_OWNER: depotOwner,
    GAME_NAMES: new Map(all.map((x) => [String(x.id), x.name])),
    KNOWN_APP_IDS: new Set(all.map((x) => String(x.id))),
    LOBBY_IDS: new Set(all.filter((x) => x.lobby || x.online).map((x) => String(x.id))),
    GAME_NETWORK: new Map(all.filter((x) => x.network).map((x) => [String(x.id), { network: x.network, joinArgs: x.joinArgs ?? null }])),
  });
}

function minRankForApp(appId) {
  const id = String(appId);
  if (catalog.EXCLUSIVE_IDS.has(id)) return TIER_RANK.MAX;
  if (catalog.UNIQUE_IDS.has(id))    return TIER_RANK.PRO;
  if (catalog.ADULT_IDS.has(id))     return TIER_RANK.VIP;
  return TIER_RANK.FREE;
}

// A live rental opens a gated game regardless of tier.
function hasRental(user, appId) {
  const r = db.getRental(user.email, String(appId));
  return !!r && r.expires_at > Date.now();
}

function userCanDownloadApp(user, appId) {
  // Shared depots: allowed if any owner is.
  if (appId instanceof Set) return [...appId].some((id) => userCanDownloadApp(user, id));
  if (hasRental(user, appId)) return true;
  // Expired plan counts as FREE before the downgrade is saved.
  const tier = String(refreshUserStatus({ ...user }).tier).toUpperCase();

  if (tier === 'STAFF') return !catalog.EXCLUSIVE_IDS.has(String(appId));
  const userRank = TIER_RANK[tier] ?? 0;
  return userRank >= minRankForApp(appId);
}

// ── Steam descriptions ───────────────────────────────────────────────────────
// Load known descriptions at start: the warm-up is slow and the cache would be empty after restart.
const steamDescCache = db.getAllSteamDescs();
let steamDescCount = Object.keys(steamDescCache).length;
function cacheSteamDesc(id, desc) {
  if (steamDescCache[id] === undefined) steamDescCount++;
  steamDescCache[id] = desc;
}

// Public endpoint: bound the cache against appId walking.
const STEAM_DESC_CACHE_MAX = 20000;
const steamDescCacheFull = () => steamDescCount >= STEAM_DESC_CACHE_MAX;

async function fetchSteamDescsBatch(appIds) {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < appIds.length; i++) {
    const id = appIds[i];
    if (steamDescCache[id] !== undefined) continue;
    try {
      const url = 'https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=us&l=russian';
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(6000),
      });
      const json = await r.json();
      const entry = json[String(id)] || json[id] || {};
      cacheSteamDesc(id, (entry.data && entry.data.short_description) ? entry.data.short_description : null);
    } catch {
      cacheSteamDesc(id, null);
    }
    // Persist at once so restarts keep fetched descriptions.
    if (steamDescCache[id]) {
      try { db.saveSteamDesc(id, steamDescCache[id]); } catch { /* cache write is best effort */ }
    }
    if (i < appIds.length - 1) await delay(350);
  }
}

const allGameIds = () => [...catalog.uniqueGames, ...catalog.adultGames, ...catalog.exclusiveGames, ...catalog.standardGames].map((x) => x.id);

// First warm-up a second after start (skips cached).
function startSteamPrefetch() {
  setTimeout(async () => {
    try {
      const ids = allGameIds();
      console.log('[STEAM] Загружаем описания для ' + ids.length + ' игр...');
      await fetchSteamDescsBatch(ids);
      const loaded = Object.values(steamDescCache).filter(Boolean).length;
      console.log('[STEAM] Готово: ' + loaded + '/' + ids.length);
      await prefetchArt(ids);
    } catch (e) { console.error('[STEAM] Ошибка prefetch:', e.message); }
  }, 1000);
}

const withDescs = (games) => games.map((g) => ({ ...g, description: g.description || steamDescCache[g.id] || null }));

function reloadGamesNow() {
  reloadGameData();
  const counts = {
    standard: catalog.standardGames.length,
    unique: catalog.uniqueGames.length,
    adult: catalog.adultGames.length,
    exclusive: catalog.exclusiveGames.length,
  };
  console.log(`[ADMIN] catalog reloaded —`, counts);
  // Fire-and-forget for new games; cached ids are skipped.
  fetchSteamDescsBatch(allGameIds())
    .then(() => prefetchArt(allGameIds()))
    .catch((e) => console.error('[STEAM] post-reload prefetch failed:', e.message));
  return counts;
}

reloadGameData();

module.exports = {
  catalog, userCanDownloadApp, hasRental, minRankForApp, reloadGamesNow, withDescs, cacheSteamDesc, steamDescCache,
  steamDescCacheFull, STEAM_DESC_CACHE_MAX, fetchSteamDescsBatch, startSteamPrefetch,
};
