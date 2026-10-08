'use strict';
// The game catalog (SQLite tables games + game_depots, see lib/gamesStore.js)
// and everything derived from it, plus the cached Steam descriptions.
// `catalog` is ONE mutable object: reloadGameData() replaces its fields (Game
// Adder / the bot change the tables from other processes and then ask the server
// to reload, no restart), so readers must always go through `catalog.<field>`
// and never keep a field across a reload.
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
  // depotId -> Set<appId>, so a download token issued for one game can't be used
  // to pull another game's depot manifests (the filename carries a depot id, not
  // an app id). A Set, not a single appId: shared depots (e.g. Rockstar) are
  // legitimately reused across games' listings.
  DEPOT_OWNER: new Map(),
  GAME_NAMES: new Map(),
  KNOWN_APP_IDS: new Set(),
  // Games a lobby can be made for: the catalog's `lobby` flag, or `online` (a game with
  // its «Дополнение» loaded has an online mode by definition).
  LOBBY_IDS: new Set(),
  // appId -> { network, joinArgs } for games whose own multiplayer needs lobby help (gamesStore.js).
  GAME_NETWORK: new Map(),
};

// Recomputes every derived structure from the database — called once at startup
// and again by /api/admin/reload-games, so edits made by other processes show up
// without a pm2 restart.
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

// A live sapphire rental (shop.js /api/rent-game) opens one gated game
// regardless of tier — that is the whole point of renting it.
function hasRental(user, appId) {
  const r = db.getRental(user.email, String(appId));
  return !!r && r.expires_at > Date.now();
}

function userCanDownloadApp(user, appId) {
  // Depot manifests map to a Set of owning games (shared depots): allowed if
  // any owner is.
  if (appId instanceof Set) return [...appId].some((id) => userCanDownloadApp(user, id));
  if (hasRental(user, appId)) return true;
  // Effective tier: an expired plan counts as FREE even before something
  // calls refreshUserStatus and saves the downgrade.
  const tier = String(refreshUserStatus({ ...user }).tier).toUpperCase();

  if (tier === 'STAFF') return !catalog.EXCLUSIVE_IDS.has(String(appId));
  const userRank = TIER_RANK[tier] ?? 0;
  return userRank >= minRankForApp(appId);
}

// ── Steam descriptions ───────────────────────────────────────────────────────
// Загружаем уже известные описания из SQLite сразу при старте — без этого
// steamDescCache был бы пустым после каждого деплоя/перезапуска, и все игры
// показывали бы "NO DESCRIPTION AVAILABLE" до тех пор, пока не закончится
// последовательный прогрев fetchSteamDescsBatch (350мс на игру, может занимать
// много минут на большом каталоге).
const steamDescCache = db.getAllSteamDescs();
let steamDescCount = Object.keys(steamDescCache).length;
function cacheSteamDesc(id, desc) {
  if (steamDescCache[id] === undefined) steamDescCount++;
  steamDescCache[id] = desc;
}

// /api/steam-desc is public, so the cache it fills must be bounded: without this
// an attacker could walk millions of appIds and grow steamDescCache (and the
// steam_desc_cache table) without limit.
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
    // Пишем сразу в SQLite, чтобы при следующем перезапуске уже скачанные
    // описания подхватились моментально, а не ждали повторного прогрева.
    if (steamDescCache[id]) {
      try { db.saveSteamDesc(id, steamDescCache[id]); } catch { /* cache write is best effort */ }
    }
    if (i < appIds.length - 1) await delay(350);
  }
}

const allGameIds = () => [...catalog.uniqueGames, ...catalog.adultGames, ...catalog.exclusiveGames, ...catalog.standardGames].map((x) => x.id);

// First warm-up, a second after startup (the batch skips what is already cached).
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
  // Fire-and-forget: a game added via Game Adder/add-game.mjs has no cached
  // description and would show "недоступно" until the next full restart
  // otherwise. Already-cached ids are skipped inside the batch fetch itself
  // (steamDescCache[id] !== undefined), so this is cheap.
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
