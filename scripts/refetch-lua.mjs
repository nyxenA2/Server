// Re-download missing storage/lua/<appId>.lua for every catalog game from ManifestHub. Run on the VPS from /root/nova-server.
// Usage: node scripts/refetch-lua.mjs [--dry]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const db = require('../db');
const { storagePath } = require('../lib/config');

const RAW = 'https://raw.githubusercontent.com/steamtools-games/ManifestHub3';
const dir = path.join(storagePath, 'lua');
fs.mkdirSync(dir, { recursive: true });
const dry = process.argv.includes('--dry');

const ids = db.getGameCatalog().map((g) => String(g.id)).filter((id) => !fs.existsSync(path.join(dir, `${id}.lua`)));
console.log(`missing: ${ids.length}`);
let ok = 0; const bad = [];
async function one(id) {
  try {
    const r = await fetch(`${RAW}/${id}/${id}.lua`, { headers: { 'User-Agent': 'NovaServer/1.0' }, signal: AbortSignal.timeout(20000) });
    const lua = r.status === 200 ? await r.text() : null;
    if (!lua || !lua.includes(`addappid(${id})`)) return bad.push(id);
    if (!dry) fs.writeFileSync(path.join(dir, `${id}.lua`), lua, { mode: 0o644 });
    ok++;
  } catch { bad.push(id); }
}
const queue = [...ids];
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await one(queue.pop()); }));
console.log(`ok: ${ok}, not found/failed: ${bad.length}`, bad.length ? bad.join(',') : '');
process.exit(0);
