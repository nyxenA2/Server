// Self-check for GGsel unique-code redemption: node scripts/test-ggsel.js (from Server/)
// Runs the real server.js against a temp DB with GGsel's API mocked via fetch.
const assert = require('assert');
const path = require('path');
const dir = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'ggsel-'));
Object.assign(process.env, {
  GRIM_DB_PATH: path.join(dir, 't.db'), JWT_SECRET: 'x'.repeat(40), PORT: '3999', HOST: '127.0.0.1',
  GGSEL_API_KEY: 'k', GGSEL_SELLER_ID: '1',
  GGSEL_GOODS: JSON.stringify({ 111: { type: 'sapphires', cycles: 100 }, 222: { type: 'tier_upgrade', tier: 'VIP', cycles: 10 } }),
});
const orders = { CODEAAAA1111: { inv: 9001, id_goods: 111, cnt_goods: '2', st: 3 },
                 CODEBBBB2222: { inv: 9002, id_goods: 222, st: 4 },
                 CODEREFUND01: { inv: 9003, id_goods: 111, st: 5 },
                 CODEUNKNOWN1: { inv: 9004, id_goods: 333, st: 3 } };
const realFetch = fetch;
global.fetch = async (url, init) => {
  const u = String(url);
  if (!u.startsWith('https://seller.ggsel.com')) return realFetch(url, init);
  const j = (o) => new Response(JSON.stringify(o), { status: 200 });
  if (u.includes('/apilogin')) return j({ retval: 0, token: 'T', valid_thru: new Date(Date.now() + 864e5).toISOString() });
  let m = u.match(/unique-code\/(\w+)/);
  if (m) { const o = orders[m[1]]; return o ? j({ retval: 0, inv: o.inv, id_goods: o.id_goods, cnt_goods: o.cnt_goods }) : j({ retval: 1 }); }
  if (u.includes('/seller-goods')) return j({ retval: 0, rows: [{ id_goods: 111, price_rur: 100, price_usd: 1.18 }, { id_goods: 999, price_rur: 5, price_usd: 0.06 }] });
  m = u.match(/purchase\/info\/(\d+)/);
  const o = Object.values(orders).find(x => String(x.inv) === m[1]);
  return j({ retval: 0, content: { invoice_state: o.st } });
};
require(path.resolve('server.js'));
const db = require(path.resolve('db.js'));
const jwt = require(path.resolve('node_modules/jsonwebtoken'));
setTimeout(async () => {
  const email = 'a@b.c';
  db.createUser ? null : null;
  db.saveUser({ email, password: 'x', hwid: 'h1', tier: 'FREE', last_cycle_start: 0, activations_this_cycle: 0, extra_activations: 0, exp_date: null, referral_code: null, referred_by: null, email_verified: 1, sapphires: 0, token_version: 0 });
  const u = db.getUserByEmail(email);
  const token = jwt.sign({ email, tv: u.token_version ?? 0 }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  const act = (k) => realFetch('http://127.0.0.1:3999/api/activate-key', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ key_code: k }) }).then(async r => [r.status, await r.json()]);
  let r = await act('CODEAAAA1111'); console.log(r); assert.equal(r[0], 200); assert.equal(r[1].sapphires, 200);
  r = await act('CODEAAAA1111'); console.log(r); assert.equal(r[0], 400);
  r = await act('CODEBBBB2222'); console.log(r); assert.equal(r[1].tier, 'VIP');
  r = await act('CODEREFUND01'); console.log(r); assert.equal(r[0], 400);
  r = await act('CODEUNKNOWN1'); console.log(r); assert.equal(r[0], 400);
  r = await act('NOPE'); console.log(r); assert.equal(r[0], 400);
  const [a, b] = await Promise.all([act('CODEAAAA1111'), act('CODEAAAA1111')]); assert.equal(a[0], 400);

  const post = (p, body) => realFetch(`http://127.0.0.1:3999${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then(async r => [r.status, await r.json()]);
  r = await post('/api/redeem-sapphires', { tier: 'vip' }); assert.equal(r[0], 410);

  // Forever purchase: 220 of the 200 sapphires above isn't enough, top up first.
  const adultId = String(require(path.resolve('games.js')).adultGames[0].id);
  r = await post('/api/rent-game', { game_id: adultId, section: 'adult', days: 0 }); assert.equal(r[0], 400);
  db.saveUser({ ...db.getUserByEmail(email), sapphires: 500 });
  r = await post('/api/rent-game', { game_id: adultId, section: 'adult', days: 0 }); console.log(r);
  assert.equal(r[0], 200); assert.equal(r[1].sapphires, 280); assert.equal(new Date(r[1].expires_at).getUTCFullYear(), 9999);
  r = await post('/api/rent-game', { game_id: adultId, section: 'adult', days: 0 }); assert.equal(r[0], 400);
  r = await post('/api/rent-game', { game_id: adultId, section: 'adult', days: 14 }); assert.equal(r[0], 400);

  r = await realFetch('http://127.0.0.1:3999/api/shop').then(x => x.json()); console.log(r);
  assert.deepEqual(r.lots, [{ id: 111, url: 'https://ggsel.net/catalog/product/111', price_rub: 100, price_usd: 1.18, type: 'sapphires', cycles: 100 }]);
  console.log('ALL OK');
  process.exit(0);
}, 500);
