// Server/contract/* is the one source of the API response types and the legal text; the clients get copies.
//   node scripts/sync-contract.mjs          write the copies
//   node scripts/sync-contract.mjs --check  exit 1 when a copy differs (deploy.mjs runs this)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = path.join(SERVER, '..');
const COPIES = [
  ['api.d.ts', 'NovaLauncher/src/contract/api.d.ts'],
  ['api.d.ts', 'NovaWebsite/lib/contract/api.d.ts'],
  ['api.d.ts', 'DiscordBot/contract/api.d.ts'],
  ['legalContent.ts', 'NovaLauncher/src/content/legalContent.ts'],
  ['legalContent.ts', 'NovaWebsite/lib/legalContent.ts'],
];

const check = process.argv.includes('--check');
const stale = [];
for (const [src, dest] of COPIES) {
  const body = `// GENERATED from Server/contract/${src} by Server/scripts/sync-contract.mjs: edit it there.\n`
    + readFileSync(path.join(SERVER, 'contract', src), 'utf8');
  const file = path.join(PROJECT, dest);
  const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (current === body) continue;
  if (check) { stale.push(dest); continue; }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  console.log('wrote', dest);
}
if (stale.length) {
  console.error(`contract copies out of date: ${stale.join(', ')}\nrun: node scripts/sync-contract.mjs`);
  process.exit(1);
}
if (check) console.log('contract copies: up to date');
