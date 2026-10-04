// The launcher mirrors a few server constants (UI hints; the server enforces).
// Fails if they drift. Needs the NovaLauncher checkout next to Server/.
//   node scripts/mirror-check.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.JWT_SECRET ||= 'mirror-check';
const { TIER_LIMITS, TIER_RANK } = require('../lib/config.js');
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const model = read('../../NovaLauncher/src/pages/games/model.ts');
const shop = read('../routes/shop.js');
const catalog = read('../lib/catalog.js');

// `const NAME ... = { A: 1, B: 2 };` -> {A:1,B:2}; keys may be quoted or [EXPR]
function obj(src, name) {
  const m = src.match(new RegExp(String.raw`${name}[^=]*=\s*\{([\s\S]*?)\n\};`));
  assert.ok(m, `${name} not found`);
  return Object.fromEntries([...m[1].matchAll(/(\w+|\[\w+\]):\s*(\d+)/g)].map((x) => [x[1], Number(x[2])]));
}
const rentals = (src) => {
  const m = src.match(/RENTAL_PRICES[^=]*=\s*\{([\s\S]*?)\n\};/);
  assert.ok(m, 'RENTAL_PRICES not found');
  return Object.fromEntries([...m[1].matchAll(/(\w+):\s*\{([^}]*)\}/g)].map((x) => [x[1],
    [...x[2].matchAll(/(\d+|\[\w+\]):\s*(\d+)/g)].map((p) => `${p[1] === '[FOREVER_DAYS]' ? 0 : p[1]}=${p[2]}`).join(',')]));
};

assert.deepEqual(obj(model, 'TIER_ACTIVATION_LIMIT'), TIER_LIMITS, 'TIER_LIMITS drift');
assert.deepEqual(obj(model, 'TIER_RANK'), TIER_RANK, 'TIER_RANK drift');
assert.deepEqual(rentals(model), rentals(shop), 'RENTAL_PRICES drift');
assert.equal(model.match(/FOREVER_AT = (\d+)/)[1], shop.match(/FOREVER_AT = (\d+)/)[1], 'FOREVER_AT drift');

// section -> min tier: server minRankForApp order exclusive=MAX unique=PRO adult=VIP
const minTier = { exclusive: 'MAX', unique: 'PRO', adult: 'VIP', standard: 'FREE' };
for (const [section, tier] of Object.entries(minTier)) {
  assert.ok(new RegExp(String.raw`${section}:\s*'${tier}'`).test(model), `SECTION_MIN_TIER ${section}`);
}
for (const [ids, tier] of [['EXCLUSIVE_IDS', 'MAX'], ['UNIQUE_IDS', 'PRO'], ['ADULT_IDS', 'VIP']]) {
  assert.ok(new RegExp(String.raw`${ids}\.has\(id\)\)\s*return TIER_RANK\.${tier}`).test(catalog), `catalog ${ids}`);
}
console.log('mirror check: OK');
