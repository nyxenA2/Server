// Turn a Telegram-bot .zip into a games.js entry (see lib/gameZip.mjs). LOCAL only (games.js + storage/ staging); deploy is separate (or use scripts/game-adder/).
// Usage:
//   node scripts/add-game.mjs "Game-4001890(tg@steam_tools).zip"   (category auto-picked)
//   node scripts/add-game.mjs game.zip --category=exclusive --online=true --name="Custom Name"
//   ... --force   (ignore depot id collision)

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

// Throw, don't process.exit: abrupt exit crashes with UV_HANDLE_CLOSING on some Node versions.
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
