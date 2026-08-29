// Turns the .zip the Telegram bot (/app <name-or-appid>) hands out into a
// games.js entry, without hand-typing depot ids or manifest hashes — those
// are already in the archive's filenames (and cross-checked against the
// .lua's own addappid()/setManifestid() calls), the game's name comes from
// Steam's public appdetails API by default. Only "category" is truly a
// human call (which tier gates it); "online" defaults false since most
// don't need the online-fix addon.
//
// This script only touches the LOCAL repo (games.js + a local storage/
// staging mirror) — it never touches the VPS. Deploying (scp the two new
// files + games.js, then a pm2 restart so the new games.js loads — it's
// require()'d once at startup, not read per-request) stays a separate,
// explicit step. See PROJECT_MAP.md.
//
// Usage:
//   node scripts/add-game.mjs "How to Fish-4001890(tg@steam_tools).zip" --category=standard
//   node scripts/add-game.mjs game.zip --category=exclusive --online=true --name="Custom Name"
//   ... --force   (proceed even if a depot id collides with another game)

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const CATEGORY_ARRAY = {
  standard: 'standardGames',
  unique: 'uniqueGames',
  adult: 'adultGames',
  exclusive: 'exclusiveGames',
};

function parseArgs(argv) {
  const args = { _: [] };
  for (const a of argv) {
    const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
    if (m) args[m[1]] = m[2] ?? true;
    else args._.push(a);
  }
  return args;
}

function fail(msg) {
  console.error(`[add-game] ${msg}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const zipPath = args._[0];
if (!zipPath || !existsSync(zipPath)) fail(`zip file not found: ${zipPath ?? '(none given)'}`);

const category = args.category;
if (!CATEGORY_ARRAY[category]) fail(`--category required, one of: ${Object.keys(CATEGORY_ARRAY).join(', ')}`);
const online = args.online === true || args.online === 'true';
const force = !!args.force;

// ---- extract ----
const extractDir = mkdtempSync(join(tmpdir(), 'nova-add-game-'));
try {
  execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir}' -Force`,
  ], { stdio: 'inherit' });

  const files = readdirSync(extractDir);
  const luaFiles = files.filter((f) => f.toLowerCase().endsWith('.lua'));
  const manifestFiles = files.filter((f) => f.toLowerCase().endsWith('.manifest'));
  if (luaFiles.length !== 1) fail(`expected exactly one .lua file in the archive, found ${luaFiles.length}`);

  const luaFile = luaFiles[0];
  const appId = basename(luaFile, '.lua');
  if (!/^\d+$/.test(appId)) fail(`.lua filename isn't a plain numeric appid: ${luaFile}`);

  const depots = [];
  for (const f of manifestFiles) {
    const m = f.match(/^(\d+)_(\d+)\.manifest$/i);
    if (!m) fail(`manifest filename doesn't match "<depotId>_<manifestId>.manifest": ${f}`);
    depots.push({ id: m[1], manifest: m[2] });
  }

  // Cross-check against the .lua's own addappid()/setManifestid() calls —
  // catches a mis-packaged archive (wrong file dropped in) before it ever
  // reaches games.js.
  const luaText = readFileSync(join(extractDir, luaFile), 'utf8');
  const luaDepotIds = [...luaText.matchAll(/addappid\((\d+)\s*,\s*0\s*,/g)].map((m) => m[1]);
  const missingFromLua = depots.filter((d) => !luaDepotIds.includes(d.id)).map((d) => d.id);
  const missingFromFiles = luaDepotIds.filter((id) => !depots.some((d) => d.id === id));
  if (missingFromLua.length || missingFromFiles.length) {
    console.warn(
      `[add-game] WARNING: .lua depot keys and .manifest filenames disagree — ` +
      `only in filenames: [${missingFromLua.join(',')}], only in .lua: [${missingFromFiles.join(',')}]`
    );
  }

  // ---- name ----
  let name = typeof args.name === 'string' ? args.name : null;
  if (!name) {
    console.log(`[add-game] fetching name for appid ${appId} from Steam...`);
    const resp = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}`);
    const json = await resp.json().catch(() => null);
    name = json?.[appId]?.data?.name ?? null;
    if (!name) fail(`couldn't fetch a name from Steam for appid ${appId} — pass --name="..." explicitly`);
  }

  // ---- validate against existing games.js ----
  const gamesPath = join(import.meta.dirname, '..', 'games.js');
  delete require.cache[require.resolve(gamesPath)];
  const { standardGames, uniqueGames, adultGames, exclusiveGames } = require(gamesPath);
  const all = { standardGames, uniqueGames, adultGames, exclusiveGames };
  const everyGame = [...standardGames, ...uniqueGames, ...adultGames, ...exclusiveGames];

  const dupe = everyGame.find((g) => g.id === appId);
  if (dupe) fail(`appid ${appId} is already in games.js as "${dupe.name}" (category: ${dupe.category})`);

  for (const d of depots) {
    const owner = everyGame.find((g) => (g.depots || []).some((gd) => gd.id === d.id));
    if (owner) {
      const msg = `depot ${d.id} is already used by "${owner.name}" (${owner.category}) — shared depots are real ` +
        `(e.g. GTA V/RDR2) but double-check this isn't a mistake`;
      if (!force) fail(`${msg}. Pass --force to add anyway.`);
      console.warn(`[add-game] WARNING: ${msg} — proceeding (--force)`);
    }
  }

  // ---- build + insert the entry ----
  const entry = { id: appId, name, category, online };
  if (depots.length > 0) entry.depots = depots;
  const entryLine = '  ' + JSON.stringify(entry);

  const varName = CATEGORY_ARRAY[category];
  const text = readFileSync(gamesPath, 'utf8');
  const lines = text.split('\n');
  const startIdx = lines.findIndex((l) => l.trim() === `const ${varName} = [`);
  if (startIdx === -1) fail(`couldn't find "const ${varName} = [" in games.js — has the file format changed?`);
  let endIdx = startIdx + 1;
  while (lines[endIdx].trim() !== '];') endIdx++;

  if (endIdx > startIdx + 1) {
    const lastEntryIdx = endIdx - 1;
    if (!lines[lastEntryIdx].trimEnd().endsWith(',')) lines[lastEntryIdx] = lines[lastEntryIdx].replace(/\s*$/, ',');
  }
  lines.splice(endIdx, 0, entryLine);
  writeFileSync(gamesPath, lines.join('\n'));

  // ---- stage the actual files for deploy ----
  const luaDir = join(import.meta.dirname, '..', 'storage', 'lua');
  const manifestDir = join(import.meta.dirname, '..', 'storage', 'manifests');
  mkdirSync(luaDir, { recursive: true });
  mkdirSync(manifestDir, { recursive: true });
  copyFileSync(join(extractDir, luaFile), join(luaDir, luaFile));
  for (const f of manifestFiles) copyFileSync(join(extractDir, f), join(manifestDir, f));

  console.log(`\n[add-game] Added to games.js (${varName}): ${JSON.stringify(entry)}`);
  console.log(`[add-game] Staged locally: storage/lua/${luaFile}, storage/manifests/${manifestFiles.join(', ')}`);
  console.log(`[add-game] Not deployed yet — still needs: scp the staged files + games.js to the VPS, then pm2 restart grim-server.`);
} finally {
  rmSync(extractDir, { recursive: true, force: true });
}
