// Re-runs the auto-category rules (lib/gameZip.mjs classifyGame) over every
// game already in games.js. LOCAL only — deploying stays a separate step.
//
//   node scripts/reclassify-games.mjs          dry run: prints moves, writes reclassify-plan.json
//   node scripts/reclassify-games.mjs --apply  rewrites games.js from reclassify-plan.json
//
// Games Steam can't classify (category null) keep their current section.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchSteamInfo, loadGamesData, CATEGORY_ARRAY, GAMES_PATH } from './lib/gameZip.mjs';

const PLAN_PATH = join(import.meta.dirname, 'reclassify-plan.json');
// Steam appdetails allows ~200 requests / 5 min per IP.
const DELAY_MS = 1600;

function allGames(data) {
  return Object.values(CATEGORY_ARRAY).flatMap((arr) => data[arr]);
}

async function dryRun() {
  const games = allGames(loadGamesData());
  const plan = [];
  for (const [i, g] of games.entries()) {
    const info = await fetchSteamInfo(g.id).catch((e) => ({ category: null, reason: `ошибка: ${e.message}` }));
    const to = info.category ?? g.category;
    plan.push({ id: g.id, name: g.name, from: g.category, to, reason: info.reason });
    const mark = to !== g.category ? `MOVE ${g.category} -> ${to}` : 'same';
    console.log(`[${i + 1}/${games.length}] ${g.name} (${g.id}): ${mark} | ${info.reason}`);
    await new Promise((r) => setTimeout(r, DELAY_MS));
  }
  writeFileSync(PLAN_PATH, JSON.stringify(plan, null, 2));
  const moves = plan.filter((p) => p.from !== p.to);
  console.log(`\n${moves.length} move(s) of ${plan.length}:`);
  for (const m of moves) console.log(`  ${m.name} (${m.id}): ${m.from} -> ${m.to} | ${m.reason}`);
  console.log(`\nPlan saved to ${PLAN_PATH}. Review, then run with --apply.`);
}

function apply() {
  const plan = new Map(JSON.parse(readFileSync(PLAN_PATH, 'utf8')).map((p) => [p.id, p.to]));
  const buckets = Object.fromEntries(Object.keys(CATEGORY_ARRAY).map((c) => [c, []]));
  for (const g of allGames(loadGamesData())) {
    const category = plan.get(g.id) ?? g.category;
    buckets[category].push({ ...g, category });
  }
  const sections = Object.entries(CATEGORY_ARRAY).map(
    ([cat, arr]) => `const ${arr} = [\n${buckets[cat].map((g) => '  ' + JSON.stringify(g)).join(',\n')}\n];`
  );
  writeFileSync(
    GAMES_PATH,
    `'use strict';\n\n${sections.join('\n\n')}\n\nmodule.exports = { ${Object.values(CATEGORY_ARRAY).join(', ')} };\n`
  );
  console.log('games.js rewritten:', Object.fromEntries(Object.entries(buckets).map(([c, b]) => [c, b.length])));
}

if (process.argv.includes('--apply')) apply();
else await dryRun();
