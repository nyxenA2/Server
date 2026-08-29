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

export async function fetchSteamName(appId) {
  const resp = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}`);
  const json = await resp.json().catch(() => null);
  return json?.[appId]?.data?.name ?? null;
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
