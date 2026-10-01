// Shared by scripts/add-game.mjs (CLI, one game at a time) and
// scripts/game-adder (the desktop batch tool) — parsing/validating a bot
// zip and writing it into games.js is identical either way, only how many
// times it's called and where the input comes from differs.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const CATEGORY_ARRAY = {
  standard: 'standardGames',
  unique: 'uniqueGames',
  adult: 'adultGames',
  exclusive: 'exclusiveGames',
};

export const GAMES_PATH = join(import.meta.dirname, '..', '..', 'games.js');
export const STORAGE_LUA_DIR = join(import.meta.dirname, '..', '..', 'storage', 'lua');
export const STORAGE_MANIFEST_DIR = join(import.meta.dirname, '..', '..', 'storage', 'manifests');
// Capitalization matches the real VPS layout (server.js's fileGate/
// rewriteOnlineUrlForExclusive) — "Online" for the regular online-fix
// content every tier gets, "exclusive" (lowercase, on purpose, matches
// games.js's own category name) for MAX-only addon content.
export const STORAGE_ONLINE_DIR = join(import.meta.dirname, '..', '..', 'storage', 'Online');
export const STORAGE_EXCLUSIVE_DIR = join(import.meta.dirname, '..', '..', 'storage', 'exclusive');

/// Extracts a bot .zip into a scratch temp dir and parses it: appid from the
/// lone .lua's filename, depots from `<depotId>_<manifestId>.manifest`
/// filenames, cross-checked against the .lua's own addappid()/
/// setManifestid() calls. Caller must delete the returned `extractDir` when
/// done with `luaFile`/`manifestFiles` (kept around so the caller can stage
/// them into storage/ after the human confirms the entry).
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

// Steam content_descriptors ids that mean explicit sexual content
// (3 = Adult Only Sexual Content, 4 = Frequent Nudity or Sexual Content).
// 1 ("Some Nudity") is deliberately left out — that's The Witcher, not hentai.
const ADULT_DESCRIPTORS = [3, 4];
// Anti-tamper protection that makes a game "exclusive", matched
// case-insensitively against PCGamingWiki DRM notes and Steam's drm_notice.
const EXCLUSIVE_PROTECTION = ['Denuvo', 'VMProtect', 'Arxan', 'Themida'];
// Developers/publishers whose games are always exclusive, overriding every
// other rule (18+, price, missing price). Substring match, case-insensitive.
const ALWAYS_EXCLUSIVE_STUDIOS = ['Rockstar'];
// Full (pre-discount) USD price at or below which a game is standard, in cents.
const STANDARD_MAX_CENTS = 1499;

/// Picks a section from a Steam appdetails `data` object plus the anti-tamper
/// names currently on the game (`protection`, from fetchProtection). First
/// match wins: always-exclusive studio > adult > exclusive (protection only — never price) >
/// standard (free or <= $14.99) > unique. Returns { category, reason };
/// category null when Steam gave nothing to decide on (delisted/unreleased).
export function classifyGame(data, protection = []) {
  if (!data) return { category: null, reason: 'нет данных Steam' };
  const studio = [...(data.developers ?? []), ...(data.publishers ?? [])].find((name) =>
    ALWAYS_EXCLUSIVE_STUDIOS.some((st) => name.toLowerCase().includes(st.toLowerCase()))
  );
  if (studio) return { category: 'exclusive', reason: `студия: ${studio}` };
  const descriptors = data.content_descriptors?.ids ?? [];
  if (descriptors.some((id) => ADULT_DESCRIPTORS.includes(id)))
    return { category: 'adult', reason: `контент 18+ (descriptors ${descriptors.join(',')})` };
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

/// Anti-tamper currently on the game per PCGamingWiki (Steam's drm_notice is
/// often missing — Hogwarts Legacy has it, plenty of Denuvo games don't).
/// Lines saying the DRM was removed are skipped: RE4 dropped Denuvo in 2026.
/// [] when the game has no wiki page or the wiki is unreachable.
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
    const wikitext = (await resp.json())?.parse?.wikitext?.['*'] ?? '';
    const lines = wikitext
      .split('\n')
      .filter((l) => /\{\{DRM\||Availability\/row/i.test(l) && !/removed/i.test(l));
    return EXCLUSIVE_PROTECTION.filter((p) => lines.some((l) => l.toLowerCase().includes(p.toLowerCase())));
  } catch {
    return [];
  }
}

/// Steam appdetails + PCGamingWiki → { name, category, reason }. cc=us so prices are USD.
export async function fetchSteamInfo(appId) {
  const [json, protection] = await Promise.all([
    fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us`).then((r) => r.json()).catch(() => null),
    fetchProtection(appId),
  ]);
  const data = json?.[appId]?.success ? json[appId].data : null;
  return { name: data?.name ?? null, ...classifyGame(data, protection) };
}

/// Fresh read of games.js every time — a batch run adding several games in
/// one sitting needs each check to see the ones added earlier in the same
/// batch, not a stale snapshot from process start.
export function loadGamesData() {
  delete require.cache[require.resolve(GAMES_PATH)];
  return require(GAMES_PATH);
}

/// { dupeGame } if appId is already listed anywhere; { collisions: [...] }
/// for any depot id already owned by a different game (shared depots are
/// real — e.g. GTA V/RDR2 — so this is a warning the caller can override,
/// not an automatic reject).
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

/// Surgical insert: one compact-JSON line into the right array in games.js,
/// matching the file's existing hand-written format so the diff stays
/// minimal (not a full reformat of all ~170 other entries).
export function insertGameEntry(category, entry) {
  const varName = CATEGORY_ARRAY[category];
  if (!varName) throw new Error(`unknown category: ${category}`);
  const entryLine = '  ' + JSON.stringify(entry);

  const text = readFileSync(GAMES_PATH, 'utf8');
  const lines = text.split('\n');
  const startIdx = lines.findIndex((l) => l.trim() === `const ${varName} = [`);
  if (startIdx === -1) throw new Error(`couldn't find "const ${varName} = [" in games.js`);
  let endIdx = startIdx + 1;
  while (lines[endIdx].trim() !== '];') endIdx++;

  if (endIdx > startIdx + 1) {
    const lastEntryIdx = endIdx - 1;
    if (!lines[lastEntryIdx].trimEnd().endsWith(',')) lines[lastEntryIdx] = lines[lastEntryIdx].replace(/\s*$/, ',');
  }
  lines.splice(endIdx, 0, entryLine);
  writeFileSync(GAMES_PATH, lines.join('\n'));
}

/// Rewrites one games.js entry (one JSON object per line, see insertGameEntry).
/// `fn` gets a copy and returns the new entry, or null to remove the game.
/// Same category keeps the line in place; a new category moves it to the end
/// of that array. Returns the previous entry.
export function editGameEntry(id, fn) {
  const lines = readFileSync(GAMES_PATH, 'utf8').split('\n');
  // Anchored on the line start: a depot id inside another entry can equal this appid.
  const idx = lines.findIndex((l) => l.startsWith(`  {"id":${JSON.stringify(String(id))},`));
  if (idx === -1) throw new Error(`appid ${id} not in games.js`);
  const old = JSON.parse(lines[idx].trim().replace(/,$/, ''));
  const next = fn({ ...old });
  if (next && next.category === old.category) {
    lines[idx] = '  ' + JSON.stringify(next) + (lines[idx].trimEnd().endsWith(',') ? ',' : '');
    writeFileSync(GAMES_PATH, lines.join('\n'));
    return old;
  }
  lines.splice(idx, 1); // a now-trailing comma before "];" is valid JS
  writeFileSync(GAMES_PATH, lines.join('\n'));
  if (next) insertGameEntry(next.category, next);
  return old;
}

/// Games removed from the catalog on the VPS (Discord admin panel), so Game
/// Adder's deploy merge doesn't resurrect them from a stale local games.js.
export const REMOVED_GAMES_PATH = join(import.meta.dirname, '..', '..', 'games-removed.json');

/// Copies the parsed archive's .lua/.manifest files into the local
/// storage/ staging mirror (gitignored — real game content, not repo
/// material) — same layout the VPS's STORAGE_DIR expects.
export function stageFiles(extractDir, luaFile, manifestFiles) {
  mkdirSync(STORAGE_LUA_DIR, { recursive: true });
  mkdirSync(STORAGE_MANIFEST_DIR, { recursive: true });
  copyFileSync(join(extractDir, luaFile), join(STORAGE_LUA_DIR, luaFile));
  for (const f of manifestFiles) copyFileSync(join(extractDir, f), join(STORAGE_MANIFEST_DIR, f));
}

export function cleanupExtractDir(extractDir) {
  rmSync(extractDir, { recursive: true, force: true });
}

/// Extracts a .zip or .rar of online/addon content straight into
/// storage/Online/<appId>/ (or storage/exclusive/<appId>/ for an exclusive-
/// category game — see server.js's rewriteOnlineUrlForExclusive for why
/// that split exists). Whatever structure the archive contains lands
/// exactly as-is under <appId>/ — no flattening/guessing about a wrapper
/// folder, since there's no fixed convention for these like there is for
/// the bot's lua/manifest zips.
///
/// .zip via PowerShell's Expand-Archive (same as everywhere else in this
/// codebase, no dependency). .rar via WinRAR's bundled UnRAR.exe — real
/// unrar support needs an external tool either way (Node/PowerShell have
/// none built in); this is the one already installed on this machine.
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
    // x = extract with full paths, -o+ = overwrite without prompting,
    // -y = assume yes to any other prompt (never wait on stdin).
    execFileSync(unrar, ['x', '-o+', '-y', archivePath, destDir + '\\']);
  } else {
    throw new Error(`unsupported archive type (need .zip or .rar): ${archivePath}`);
  }
  return destDir;
}
