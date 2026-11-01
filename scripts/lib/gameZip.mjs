// Shared by add-game.mjs and game-adder: parse a bot zip and write it into the catalog.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = require('../../lib/gamesStore.js');

export const CATEGORY_ARRAY = {
  standard: 'standardGames',
  unique: 'uniqueGames',
  adult: 'adultGames',
  exclusive: 'exclusiveGames',
};

const SERVER_DIR = join(import.meta.dirname, '..', '..');
export const STORAGE_LUA_DIR = join(import.meta.dirname, '..', '..', 'storage', 'lua');
export const STORAGE_MANIFEST_DIR = join(import.meta.dirname, '..', '..', 'storage', 'manifests');
// Matches VPS layout: "Online" for online-fix, lowercase "exclusive" for MAX-only addon.
export const STORAGE_ONLINE_DIR = join(import.meta.dirname, '..', '..', 'storage', 'Online');
export const STORAGE_EXCLUSIVE_DIR = join(import.meta.dirname, '..', '..', 'storage', 'exclusive');

// Extract a bot .zip to a temp dir and parse it: appid from the .lua name, depots from manifest names, cross-checked against the .lua. Caller deletes `extractDir`.
export function extractAndParseZip(zipPath) {
  const extractDir = mkdtempSync(join(tmpdir(), 'nova-add-game-'));
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir}' -Force`,
  ]);

  const files = readdirSync(extractDir);
  const luaFiles = files.filter((f) => f.toLowerCase().endsWith('.lua'));
  const manifestFiles = files.filter((f) => f.toLowerCase().endsWith('.manifest'));
  if (luaFiles.length !== 1) {
    rmSync(extractDir, { recursive: true, force: true });
    throw new Error(`expected exactly one .lua file in the archive, found ${luaFiles.length}`);
  }

  const luaFile = luaFiles[0];
  const appId = basename(luaFile, '.lua');
  if (!/^\d+$/.test(appId)) {
    rmSync(extractDir, { recursive: true, force: true });
    throw new Error(`.lua filename isn't a plain numeric appid: ${luaFile}`);
  }

  const depots = [];
  for (const f of manifestFiles) {
    const m = f.match(/^(\d+)_(\d+)\.manifest$/i);
    if (!m) {
      rmSync(extractDir, { recursive: true, force: true });
      throw new Error(`manifest filename doesn't match "<depotId>_<manifestId>.manifest": ${f}`);
    }
    depots.push({ id: m[1], manifest: m[2] });
  }

  const warnings = [];
  const luaText = readFileSync(join(extractDir, luaFile), 'utf8');
  const luaDepotIds = [...luaText.matchAll(/addappid\((\d+)\s*,\s*0\s*,/g)].map((m) => m[1]);
  const missingFromLua = depots.filter((d) => !luaDepotIds.includes(d.id)).map((d) => d.id);
  const missingFromFiles = luaDepotIds.filter((id) => !depots.some((d) => d.id === id));
  if (missingFromLua.length || missingFromFiles.length) {
    warnings.push(
      `.lua depot keys and .manifest filenames disagree — only in filenames: [${missingFromLua.join(',')}], ` +
      `only in .lua: [${missingFromFiles.join(',')}]`
    );
  }

  return { extractDir, appId, luaFile, manifestFiles, depots, warnings };
}

// Steam content_descriptors for explicit content: 3 Adult Only, 4 Frequent Nudity. Not 1 ("Some Nudity").
const ADULT_DESCRIPTORS = [3, 4];
// Anti-tamper that makes a game exclusive (PCGamingWiki notes, drm_notice), case-insensitive.
const EXCLUSIVE_PROTECTION = ['Denuvo', 'VMProtect', 'Arxan', 'Themida'];
// Steam sells many explicit games censored (descriptors 1/5 or none), so user tags add a second signal; counts are votes, compared with the game's top tag.
const HENTAI_TAG_SHARE = 0.1;
const SEXUAL_TAG_SHARE = 0.25;
const TAG_MIN_VOTES = 10;
// Always-exclusive developers/publishers; substring, case-insensitive.
const ALWAYS_EXCLUSIVE_STUDIOS = ['Rockstar'];
// Full USD price (cents) at or below which a game is standard.
const STANDARD_MAX_CENTS = 1499;

// Hentai tag, or "Some Nudity" (descriptor 1) backed by a strong Sexual Content tag. Nudity alone is not enough (Witcher-style games). Returns the reason or null.
function adultByTags(tags, descriptors) {
  const top = Math.max(0, ...Object.values(tags));
  const share = (name) => (tags[name] >= TAG_MIN_VOTES ? tags[name] / top : 0);
  if (share('Hentai') >= HENTAI_TAG_SHARE) return `теги Steam: Hentai ${tags.Hentai}`;
  if (descriptors.includes(1) && share('Sexual Content') >= SEXUAL_TAG_SHARE) return `descriptor 1 + тег Sexual Content ${tags['Sexual Content']}`;
  return null;
}

// Pick a section from appdetails data + protection names. First match: exclusive studio > adult > exclusive (protection only) > standard (free or <= $14.99) > unique. Returns { category, reason }; category null when Steam gave nothing.
export function classifyGame(data, protection = [], tags = {}) {
  if (!data) return { category: null, reason: 'нет данных Steam' };
  const studio = [...(data.developers ?? []), ...(data.publishers ?? [])].find((name) =>
    ALWAYS_EXCLUSIVE_STUDIOS.some((st) => name.toLowerCase().includes(st.toLowerCase()))
  );
  if (studio) return { category: 'exclusive', reason: `студия: ${studio}` };
  const descriptors = data.content_descriptors?.ids ?? [];
  if (descriptors.some((id) => ADULT_DESCRIPTORS.includes(id)))
    return { category: 'adult', reason: `контент 18+ (descriptors ${descriptors.join(',')})` };
  const tagReason = adultByTags(tags, descriptors);
  if (tagReason) return { category: 'adult', reason: tagReason };
  const drm = data.drm_notice ?? '';
  const found = [...new Set([...protection, ...EXCLUSIVE_PROTECTION.filter((p) => drm.toLowerCase().includes(p.toLowerCase()))])];
  if (found.length) return { category: 'exclusive', reason: `защита: ${found.join(', ')}` };
  if (data.is_free) return { category: 'standard', reason: 'бесплатная' };
  const cents = data.price_overview?.initial;
  if (typeof cents !== 'number') return { category: null, reason: 'нет цены в Steam' };
  const price = `$${(cents / 100).toFixed(2)}`;
  return cents <= STANDARD_MAX_CENTS
    ? { category: 'standard', reason: `цена ${price}` }
    : { category: 'unique', reason: `цена ${price}, защиты нет` };
}

// SteamSpy user tags { name: votes }; {} when unavailable (the rule then falls back to descriptors).
export async function fetchTags(appId) {
  try {
    const r = await fetch(`https://steamspy.com/api.php?request=appdetails&appid=${appId}`, { signal: AbortSignal.timeout(10000) });
    const tags = (/** @type {any} */ (await r.json()))?.tags; // SteamSpy's JSON, shape-checked below
    return tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
  } catch {
    return {};
  }
}

// Anti-tamper per PCGamingWiki (drm_notice is often missing); skips lines saying DRM was removed. [] without a wiki page.
export async function fetchProtection(appId) {
  const headers = { 'User-Agent': 'NovaGameAdder/1.0' };
  try {
    const redirect = await fetch(`https://www.pcgamingwiki.com/api/appid.php?appid=${appId}`, { headers, redirect: 'manual' });
    const page = redirect.headers.get('location')?.match(/\/wiki\/([^?#]+)/)?.[1];
    if (!page) return [];
    const resp = await fetch(
      `https://www.pcgamingwiki.com/w/api.php?action=parse&format=json&prop=wikitext&page=${page}`,
      { headers }
    );
    const wikitext = (/** @type {any} */ (await resp.json()))?.parse?.wikitext?.['*'] ?? '';
    const lines = wikitext
      .split('\n')
      .filter((l) => /\{\{DRM\||Availability\/row/i.test(l) && !/removed/i.test(l));
    return EXCLUSIVE_PROTECTION.filter((p) => lines.some((l) => l.toLowerCase().includes(p.toLowerCase())));
  } catch {
    return [];
  }
}

// Steam appdetails + PCGamingWiki -> { name, category, reason } (cc=us, USD).
export async function fetchSteamInfo(appId) {
  const [json, protection, tags] = await Promise.all([
    fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us`).then((r) => r.json()).catch(() => null),
    fetchProtection(appId),
    fetchTags(appId),
  ]);
  const data = json?.[appId]?.success ? json[appId].data : null;
  return { name: data?.name ?? null, ...classifyGame(data, protection, tags) };
}

// Catalog lives in the server's SQLite (WAL, safe while the server runs); dev machine fills it from games.js / catalog.snapshot.json.
let catalogDb;
function db() {
  if (catalogDb) return catalogDb;
  const Database = require('better-sqlite3');
  catalogDb = new Database(process.env.GRIM_DB_PATH || join(SERVER_DIR, 'grim.db'));
  catalogDb.pragma('journal_mode = WAL');
  catalogDb.pragma('busy_timeout = 5000');
  catalogDb.pragma('foreign_keys = ON');
  store.createTables(catalogDb);
  if (!catalogDb.prepare('SELECT 1 FROM games LIMIT 1').get()) {
    const legacy = store.readLegacy(SERVER_DIR);
    if (legacy) store.replaceAll(catalogDb, legacy);
  }
  return catalogDb;
}

// Category lists read fresh each call: a batch must see games added earlier.
export function loadGamesData() {
  return store.byCategory(store.listAll(db()));
}

// Flat list in catalog order (snapshot content).
export function listGames() {
  return store.listAll(db());
}

// Catalog as snapshot text, one game per line.
export function catalogSnapshot() {
  return store.snapshotText(store.listAll(db()));
}

// { dupeGame } if appId is listed; { collisions } for depots owned by another game (shared depots are real: warning, not reject).
export function checkConflicts(appId, depots, gamesData) {
  const everyGame = [...gamesData.standardGames, ...gamesData.uniqueGames, ...gamesData.adultGames, ...gamesData.exclusiveGames];
  const dupeGame = everyGame.find((g) => g.id === appId) ?? null;
  const collisions = [];
  for (const d of depots) {
    const owner = everyGame.find((g) => (g.depots || []).some((gd) => gd.id === d.id));
    if (owner) collisions.push({ depotId: d.id, ownerName: owner.name, ownerCategory: owner.category });
  }
  return { dupeGame, collisions };
}

// Append a game; throws if the appid exists.
export function insertGameEntry(category, entry) {
  if (!CATEGORY_ARRAY[category]) throw new Error(`unknown category: ${category}`);
  store.insert(db(), { ...entry, category });
}

// Rewrite a game: fn gets a copy, returns the entry or null to remove. Same category keeps position.
export function editGameEntry(id, fn) {
  return store.edit(db(), String(id), fn);
}

// Games removed on the VPS, so Game Adder's merge doesn't resurrect them.
export const REMOVED_GAMES_PATH = join(import.meta.dirname, '..', '..', 'games-removed.json');

// Copy parsed .lua/.manifest files into the gitignored local storage/ staging mirror.
export function stageFiles(extractDir, luaFile, manifestFiles) {
  mkdirSync(STORAGE_LUA_DIR, { recursive: true });
  mkdirSync(STORAGE_MANIFEST_DIR, { recursive: true });
  copyFileSync(join(extractDir, luaFile), join(STORAGE_LUA_DIR, luaFile));
  for (const f of manifestFiles) copyFileSync(join(extractDir, f), join(STORAGE_MANIFEST_DIR, f));
}

export function cleanupExtractDir(extractDir) {
  rmSync(extractDir, { recursive: true, force: true });
}

// Extract a .zip/.rar of online/addon content as-is into storage/Online/<appId>/ (storage/exclusive/<appId>/ for exclusive).
// .zip via PowerShell Expand-Archive; .rar via WinRAR's UnRAR.exe (no built-in alternative).
export function extractOnlineContent(archivePath, appId, category) {
  const destRoot = category === 'exclusive' ? STORAGE_EXCLUSIVE_DIR : STORAGE_ONLINE_DIR;
  const destDir = join(destRoot, appId);
  mkdirSync(destDir, { recursive: true });

  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zip')) {
    execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ]);
  } else if (lower.endsWith('.rar')) {
    const unrarPaths = [
      'C:\\Program Files\\WinRAR\\UnRAR.exe',
      'C:\\Program Files (x86)\\WinRAR\\UnRAR.exe',
    ];
    const unrar = unrarPaths.find(existsSync);
    if (!unrar) throw new Error('UnRAR.exe not found (WinRAR not installed) — can\'t extract .rar');
    // x = extract with paths, -o+ overwrite, -y never wait on stdin.
    execFileSync(unrar, ['x', '-o+', '-y', archivePath, destDir + '\\']);
  } else {
    throw new Error(`unsupported archive type (need .zip or .rar): ${archivePath}`);
  }
  return destDir;
}
