// Turns the .zip the Telegram bot (/app <name-or-appid>) hands out into a
// games.js entry, without hand-typing depot ids or manifest hashes — see
// scripts/lib/gameZip.mjs for how. Only touches the LOCAL repo (games.js +
// a local storage/ staging mirror) — never the VPS. Deploying (scp the
// staged files + games.js, then POST /api/admin/reload-games — no pm2
// restart needed anymore) stays a separate, explicit step. See
// PROJECT_MAP.md, or just use the game-adder desktop tool for the whole
// pipeline including deploy: scripts/game-adder/.
//
// Usage:
//   node scripts/add-game.mjs "How to Fish-4001890(tg@steam_tools).zip"   (category auto-picked from Steam)
//   node scripts/add-game.mjs game.zip --category=standard
//   node scripts/add-game.mjs game.zip --category=exclusive --online=true --name="Custom Name"
//   ... --force   (proceed even if a depot id collides with another game)

import {
  extractAndParseZip, fetchSteamInfo, loadGamesData, checkConflicts,
  insertGameEntry, stageFiles, cleanupExtractDir, CATEGORY_ARRAY,
} from './lib/gameZip.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (const a of argv) {
    const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
    if (m) args[m[1]] = m[2] ?? true;
    else args._.push(a);
  }
  return args;
}

// Throws instead of process.exit()-ing directly — an abrupt exit while a
// fetch()/child-process handle is still settling crashes with a native
// "UV_HANDLE_CLOSING" assertion on some Node versions. Letting the error
// propagate to the top-level catch (which just sets exitCode) exits clean.
function fail(msg) {
  throw new Error(msg);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const zipPath = args._[0];
  if (!zipPath) fail('usage: node scripts/add-game.mjs <zip> [--category=<standard|unique|adult|exclusive>] [--online=true] [--name="..."] [--force]');

  if (args.category !== undefined && !CATEGORY_ARRAY[args.category])
    fail(`--category must be one of: ${Object.keys(CATEGORY_ARRAY).join(', ')} (or omit it to auto-pick from Steam)`);
  const online = args.online === true || args.online === 'true';
  const force = !!args.force;

  const parsed = extractAndParseZip(zipPath);
  const { extractDir, appId, luaFile, manifestFiles, depots, warnings } = parsed;
  for (const w of warnings) console.warn(`[add-game] WARNING: ${w}`);

  try {
    let name = typeof args.name === 'string' ? args.name : null;
    let category = args.category;
    if (!name || !category) {
      console.log(`[add-game] fetching appid ${appId} from Steam...`);
      const info = await fetchSteamInfo(appId);
      if (!name) name = info.name;
      if (!name) fail(`couldn't fetch a name from Steam for appid ${appId} — pass --name="..." explicitly`);
      if (!category) {
        if (!info.category) fail(`couldn't auto-pick a category (${info.reason}) — pass --category=... explicitly`);
        category = info.category;
        console.log(`[add-game] auto category: ${category} (${info.reason})`);
      }
    }

    const { dupeGame, collisions } = checkConflicts(appId, depots, loadGamesData());
    if (dupeGame) fail(`appid ${appId} is already in the catalog as "${dupeGame.name}" (category: ${dupeGame.category})`);
    for (const c of collisions) {
      const msg = `depot ${c.depotId} is already used by "${c.ownerName}" (${c.ownerCategory})`;
      if (!force) fail(`${msg}. Pass --force to add anyway.`);
      console.warn(`[add-game] WARNING: ${msg} — proceeding (--force)`);
    }

    const entry = { id: appId, name, category, online };
    if (depots.length > 0) entry.depots = depots;
    insertGameEntry(category, entry);
    stageFiles(extractDir, luaFile, manifestFiles);

    console.log(`\n[add-game] Added to the local catalog (${category}): ${JSON.stringify(entry)}`);
    console.log(`[add-game] Staged locally: storage/lua/${luaFile}, storage/manifests/${manifestFiles.join(', ')}`);
    console.log(`[add-game] Not deployed yet — use Game Adder's deploy (or scp the staged files, then "node scripts/catalog-cli.mjs add" on the VPS and POST /api/admin/reload-games).`);
  } finally {
    cleanupExtractDir(extractDir);
  }
}

main().catch((e) => {
  console.error(`[add-game] ${e.message}`);
  process.exitCode = 1;
});
