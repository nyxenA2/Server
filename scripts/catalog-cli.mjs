// Reads and writes the game catalog (SQLite, see lib/gamesStore.js) of the
// machine it runs on. Game Adder and deploy.mjs run it on the VPS over ssh.
//   node scripts/catalog-cli.mjs export          catalog.snapshot.json text on stdout
//   node scripts/catalog-cli.mjs add < games.json  appends the games (JSON array) whose
//                                                 appid is not in the catalog yet; prints {"added":[ids]}
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { insertGameEntry, listGames } from './lib/gameZip.mjs';

const { snapshotText } = createRequire(import.meta.url)('../lib/gamesStore.js');
const cmd = process.argv[2];

if (cmd === 'export') {
  process.stdout.write(snapshotText(listGames()));
} else if (cmd === 'add') {
  const have = new Set(listGames().map((g) => g.id));
  const added = [];
  for (const g of JSON.parse(readFileSync(0, 'utf8'))) {
    if (have.has(g.id)) continue;
    insertGameEntry(g.category, g);
    added.push(g.id);
  }
  console.log(JSON.stringify({ added }));
} else {
  console.error('usage: node scripts/catalog-cli.mjs export | add < games.json');
  process.exitCode = 1;
}
