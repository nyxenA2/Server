// End-to-end HTTP API check on a throwaway DB (never grim.db): node scripts/api-selftest.mjs
// Spawns server.js with test secrets; emailed codes are read from DEBUG_CODES log lines.
// Friends and rooms have their own selftests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Test DB imports the same catalog (migrations.js).
const exclusiveGames = createRequire(import.meta.url)('../lib/gamesStore.js').readLegacy(SERVER_DIR).filter((g) => g.category === 'exclusive');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-api-selftest-'));
const STORAGE = path.join(tmp, 'storage');
const PORT = 3993, B = `http://127.0.0.1:${PORT}`;
const SECRETS = { ALLOW_PASSWORD_SIGNUP: '1',  ADMIN_SECRET: 'selftest-admin-secret', DISCORD_BOT_SECRET: 'selftest-discord-secret', BOT_ADMIN_SECRET: 'selftest-bot-admin-secret-0123456789abcdef', ENOT_SHOP_ID: 'selftest-shop', ENOT_SECRET: 'selftest-enot', ENOT_SECRET2: 'selftest-enot-2' };
const ADMIN = { 'x-admin-secret': SECRETS.ADMIN_SECRET };
const DISCORD = { 'x-discord-bot-secret': SECRETS.DISCORD_BOT_SECRET };
const BOT = { 'x-bot-admin-secret': SECRETS.BOT_ADMIN_SECRET, 'x-bot-admin-actor': 'selftest' };

// Restore what the server writes next to itself.
const MANIFEST = path.join(SERVER_DIR, 'update-manifest.json');
const manifestBefore = fs.existsSync(MANIFEST) ? fs.readFileSync(MANIFEST) : null;

const srv = spawn(process.execPath, ['server.js'], {
  cwd: SERVER_DIR,
  env: {
    ...process.env, ...SECRETS, PORT, HOST: '127.0.0.1', GRIM_DB_PATH: path.join(tmp, 'test.db'), STORAGE_DIR: STORAGE,
    STORAGE_ACCEL_PREFIX: '', RELAY_PORT: '0', DEBUG_CODES: '1', ADMIN_IPS: '',
    SMTP_USER: '', SMTP_PASS: '', SMTP_HOST: '',
  },
});
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One proxy hop: distinct X-Forwarded-For per section gives its own rate-limit bucket.
let clientIp = '10.0.0.1', ipCounter = 1;
async function call(method, p, { token, body, headers, raw } = {}) {
  const r = await fetch(B + p, {
    method,
    headers: { 'x-forwarded-for': clientIp, ...(raw ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
async function codeFrom(re) {
  for (let i = 0; i < 40; i++) {
    const m = [...log.matchAll(re)].pop();
    if (m) return m;
    await sleep(100);
  }
  throw new Error(`no ${re} in the server log`);
}
let n = 0;
const ok = (name) => { n++; console.log(`  ok  ${name}`); };
const section = (name) => { clientIp = `10.0.0.${++ipCounter}`; console.log(`\n${name}`); };

const cleanup = async () => {
  // Wait for the server to exit before deleting the SQLite folder.
  const exited = new Promise((r) => srv.once('exit', r));
  srv.kill();
  await Promise.race([exited, sleep(5000)]);
  if (manifestBefore) fs.writeFileSync(MANIFEST, manifestBefore); else fs.rmSync(MANIFEST, { force: true });
  const backups = path.join(SERVER_DIR, 'backups');
  if (fs.existsSync(backups)) for (const f of fs.readdirSync(backups)) if (f.startsWith('deleted-user-apitest-')) fs.rmSync(path.join(backups, f));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
};

try {
  for (let i = 0; i < 60 && !log.includes('Сервер запущен'); i++) await sleep(100);
  assert.ok(log.includes('Сервер запущен'), 'server did not start:\n' + log);

  // ───────────────────────────────────────────────────────────────── accounts
  section('accounts');
  const reg = (email, password = 'pass12345', hwid, extra = {}) => call('POST', '/api/register', { body: { email, password, hwid, ...extra } });
  assert.equal((await reg('bad/x', undefined, 'h0')).status, 400); ok('bad e-mail rejected');
  assert.equal((await reg('apitest-s@selftest.local', 'short', 'h0')).status, 400); ok('short password rejected');
  assert.equal((await reg('apitest-s@selftest.local', 'pass12345', undefined)).status, 400); ok('missing hwid rejected');
  let A = (await reg('apitest-a@selftest.local', 'pass12345', 'hw-a')).body.token;
  assert.ok(A); ok('register A');
  assert.equal((await reg('apitest-a@selftest.local', 'pass12345', 'hw-a2')).status, 400); ok('duplicate e-mail rejected');
  assert.equal((await call('POST', '/api/login', { body: { email: 'apitest-a@selftest.local', password: 'wrong-password', hwid: 'hw-a' } })).status, 400); ok('wrong password rejected');
  assert.ok((await call('POST', '/api/login', { body: { email: 'APITEST-A@selftest.local', password: 'pass12345', hwid: 'hw-a' } })).body.token); ok('login (e-mail is case-insensitive)');
  {
    const W = (await call('POST', '/api/web-login', { body: { email: 'apitest-a@selftest.local', password: 'pass12345' } })).body.token;
    assert.ok(W); ok('web login');
    // The website may look at friends, rooms and the 18+ list, but not act.
    const fr = await call('GET', '/api/friends', { token: W });
    assert.equal(fr.status, 200); assert.equal(fr.body.coop, null); ok('web token reads friends, no co-op');
    const rm = await call('GET', '/api/rooms', { token: W });
    assert.equal(rm.status, 200); assert.ok(Array.isArray(rm.body.rooms)); ok('web token reads rooms');
    assert.equal((await call('GET', '/api/adult-games', { token: W })).status, 200); ok('web token reads the 18+ list');
    assert.equal((await call('POST', '/api/rooms', { token: W, body: {} })).status, 403); ok('web token cannot create a room');
    assert.equal((await call('POST', '/api/friends/request', { token: W, body: { nickname: 'x' } })).status, 403); ok('web token cannot send friend requests');
  }
  {
    const from = (ip) => ({ headers: { 'x-forwarded-for': ip }, body: { email: 'apitest-a@selftest.local', password: 'wrong-password' } });
    for (let i = 0; i < 8; i++) await call('POST', '/api/web-login', from('203.0.113.9'));
    assert.equal((await call('POST', '/api/web-login', from('203.0.113.9'))).status, 429);
    assert.ok((await call('POST', '/api/web-login', { headers: { 'x-forwarded-for': '203.0.113.10' }, body: { email: 'apitest-a@selftest.local', password: 'pass12345' } })).body.token);
    ok('8 wrong passwords lock that IP only, the owner still logs in');
  }
  assert.equal((await call('GET', '/api/user-status')).status, 401); ok('status needs a token');
  let st = (await call('GET', '/api/user-status', { token: A })).body;
  assert.equal(st.tier, 'FREE'); assert.equal(st.email_verified, false); ok('fresh account is FREE, unverified');
  assert.equal(st.base_limit, 1); ok('status carries the tier quota');
  const shop = (await call('GET', '/api/shop')).body;
  assert.equal(shop.prices.tiers.MAX[30], 449); assert.deepEqual(shop.prices.sapphire_packs, [100, 250, 500]);
  assert.equal(shop.prices.limits.MAX, 5); assert.equal(shop.prices.referral_rate, 0.55); ok('the shop serves prices, packs, quotas and the referral rate');
  assert.equal((await call('POST', '/api/login', { raw: '{bad' })).status, 400); ok('malformed JSON is a 400');

  section('e-mail verification and referrals');
  assert.equal((await call('POST', '/api/create-referral', { token: A, body: { code: 'apitest' } })).status, 403); ok('referral code needs a verified e-mail');
  assert.equal((await call('POST', '/api/send-verify-email', { token: A })).body.success, true);
  const vcode = (await codeFrom(/\[VERIFY CODE\] apitest-a@selftest\.local → (\d{6})/g))[1];
  assert.equal((await call('POST', '/api/verify-email', { token: A, body: { code: '000000' } })).status, 400); ok('wrong verification code');
  assert.equal((await call('POST', '/api/verify-email', { token: A, body: { code: vcode } })).body.success, true); ok('verify A');
  assert.equal((await call('POST', '/api/create-referral', { token: A, body: { code: 'ab' } })).status, 400); ok('referral code too short');
  assert.equal((await call('POST', '/api/create-referral', { token: A, body: { code: 'apitest' } })).body.code, 'APITEST'); ok('create referral code');
  assert.equal((await reg('apitest-b@selftest.local', 'pass12345', 'hw-b', { referral_code: 'NOPE' })).status, 400); ok('unknown referral code rejected');
  const Bt = (await reg('apitest-b@selftest.local', 'pass12345', 'hw-b', { referral_code: 'apitest' })).body.token;
  assert.ok(Bt); ok('register B with A\'s code');
  await call('POST', '/api/send-verify-email', { token: Bt });
  await call('POST', '/api/verify-email', { token: Bt, body: { code: (await codeFrom(/\[VERIFY CODE\] apitest-b@selftest\.local → (\d{6})/g))[1] } });
  assert.equal((await call('GET', '/api/user-status', { token: A })).body.sapphires, 0); ok('a bare e-mail verification pays the referrer nothing');
  assert.equal((await call('GET', '/api/user-status', { token: Bt })).body.sapphires, 25); ok('new account got 25 sapphires');
  const hist = (await call('GET', '/api/referral-history', { token: A })).body.items;
  assert.equal(hist.length, 1); assert.ok(hist[0].verified); ok('referral history');

  section('website sign-up');
  {
    const wreg = (email, extra = {}) => call('POST', '/api/web-register', { body: { email, password: 'pass12345', ...extra } });
    assert.equal((await reg('apitest-x@selftest.local', 'pass12345', 'unbound:web:apitest-x@selftest.local')).status, 400); ok('launcher sign-up cannot claim the website placeholder');
    assert.equal((await wreg('apitest-w@selftest.local', { referral_code: 'NOPE' })).status, 400); ok('website sign-up checks the referral code');
    const C = (await wreg('apitest-w@selftest.local', { referral_code: 'apitest' })).body.token;
    assert.ok(C); ok('website sign-up returns a web token');
    assert.equal((await wreg('apitest-w@selftest.local')).status, 400); ok('website sign-up rejects a taken e-mail');
    assert.equal((await call('POST', '/api/rooms', { token: C, body: {} })).status, 403); ok('website account token is still web-scoped');
    assert.equal((await call('POST', '/api/send-verify-email', { token: C, body: { new_email: 'apitest-evil@selftest.local' } })).status, 403); ok('web token cannot change the contact e-mail');
    await call('POST', '/api/send-verify-email', { token: C });
    const code = (await codeFrom(/\[VERIFY CODE\] apitest-w@selftest\.local → (\d{6})/g))[1];
    assert.equal((await call('POST', '/api/verify-email', { token: C, body: { code } })).body.success, true); ok('web token verifies its own e-mail');
    assert.equal((await call('GET', '/api/user-status', { token: C })).body.sapphires, 0); ok('referral welcome bonus waits for a PC');
    assert.notEqual((await call('POST', '/api/activate-key', { token: C, body: { key_code: 'NOPE-NOPE' } })).status, 403); ok('web token can redeem a code');
    const login = (email, hwid) => call('POST', '/api/login', { body: { email, password: 'pass12345', hwid } });
    const L = (await login('apitest-w@selftest.local', 'hw-w')).body.token;
    assert.ok(L); ok('first launcher login binds the PC');
    assert.equal((await call('GET', '/api/user-status', { token: L })).body.sapphires, 25); ok('welcome bonus paid on the first launcher login');
    await login('apitest-w@selftest.local', 'hw-w');
    assert.equal((await call('GET', '/api/user-status', { token: L })).body.sapphires, 25); ok('bonus paid once');
    const P = (await wreg('apitest-p@selftest.local', { referral_code: 'apitest' })).body.token;
    const ipP = { 'x-forwarded-for': '10.9.9.9' };
    await call('POST', '/api/send-verify-email', { token: P, headers: ipP });
    await call('POST', '/api/verify-email', { token: P, headers: ipP, body: { code: (await codeFrom(/\[VERIFY CODE\] apitest-p@selftest\.local → (\d{6})/g))[1] } });
    const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', '/api/login', { headers: { 'x-forwarded-for': `10.9.1.${i}` }, body: { email: 'apitest-p@selftest.local', password: 'pass12345', hwid: 'hw-p' } })));
    const PL = burst.find((r) => r.body.token).body.token;
    assert.equal((await call('GET', '/api/user-status', { token: PL })).body.sapphires, 25); ok('parallel first logins pay the welcome bonus once');
    const D = (await wreg('apitest-v@selftest.local')).body.token;
    await call('POST', '/api/send-verify-email', { token: D });
    await call('POST', '/api/verify-email', { token: D, body: { code: (await codeFrom(/\[VERIFY CODE\] apitest-v@selftest\.local → (\d{6})/g))[1] } });
    assert.equal((await login('apitest-v@selftest.local', 'hw-w')).status, 403); ok('a second website account cannot bind an owned PC');
  }
  assert.equal((await call('POST', '/api/login', { body: { email: 'apitest-a@selftest.local', password: 'pass12345', hwid: 'someone-else' } })).status, 403); ok('verified account is bound to its hardware');
  assert.equal((await reg('apitest-x@selftest.local', 'pass12345', 'hw-a')).status, 400); ok('a verified account keeps its hardware (an unverified one would not)');

  section('password reset');
  assert.equal((await call('POST', '/api/forgot-password', { body: { email: 'nobody@selftest.local' } })).body.success, true); ok('unknown e-mail answers the same');
  await call('POST', '/api/forgot-password', { body: { email: 'apitest-b@selftest.local' } });
  const rcode = (await codeFrom(/\[RESET CODE\] apitest-b@selftest\.local .*→ (\d{6})/g))[1];
  assert.equal((await call('POST', '/api/reset-password', { body: { email: 'apitest-b@selftest.local', code: '111111', new_password: 'newpass12345' } })).status, 400); ok('wrong reset code');
  assert.equal((await call('POST', '/api/reset-password', { body: { email: 'apitest-b@selftest.local', code: rcode, new_password: 'newpass12345' } })).body.success, true); ok('reset password');
  assert.equal((await call('GET', '/api/user-status', { token: Bt })).status, 401); ok('reset revokes old tokens');
  const B2 = (await call('POST', '/api/login', { body: { email: 'apitest-b@selftest.local', password: 'newpass12345', hwid: 'hw-b' } })).body.token;
  assert.ok(B2); ok('login with the new password');

  // ───────────────────────────────────────────────────────────────── keys and plans
  section('keys');
  assert.equal((await call('POST', '/api/admin/add-key', { body: { code: 'K1', type: 'plus_one' } })).status, 403); ok('admin routes need the secret');
  assert.equal((await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'K1' } })).status, 400); ok('key without a type rejected');
  assert.equal((await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'VIPKEY', type: 'tier_upgrade', tier: 'VIP', cycles: 10, source: 'admin' } })).body.success, true); ok('add tier key');
  assert.equal((await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'SAP500', type: 'sapphires', cycles: 500, source: 'admin' } })).body.success, true);
  assert.equal((await call('POST', '/api/activate-key', { token: A, body: { key_code: 'nope' } })).status, 400); ok('unknown key');
  const act = await call('POST', '/api/activate-key', { token: A, body: { key_code: 'vipkey' } });
  assert.equal(act.body.tier, 'VIP'); ok('activate tier key (case-insensitive)');
  assert.equal((await call('POST', '/api/activate-key', { token: A, body: { key_code: 'VIPKEY' } })).status, 400); ok('key is single-use');
  assert.equal((await call('POST', '/api/activate-key', { token: A, body: { key_code: 'SAP500' } })).body.sapphires, 500); ok('sapphire key adds sapphires');
  assert.ok((await call('GET', '/api/admin/keys', { headers: ADMIN })).body.keys.some((k) => k.code === 'VIPKEY' && k.used)); ok('key list shows it used');

  section('catalog and rentals');
  const games = (await call('GET', '/api/games')).body;
  assert.ok(Array.isArray(games) && games.length > 10 && games[0].id && games[0].depots); ok('/api/games');
  assert.ok((await call('GET', '/api/games-showcase')).body.every((g) => /^category,id,lobby,name,(network,)?online$/.test(Object.keys(g).sort().join()))); ok('showcase has no depots, says which games are online');
  assert.ok(Array.isArray((await call('GET', '/api/mods')).body.mods)); ok('/api/mods');
  const slim = (await call('GET', '/api/games?slim=1')).body;
  assert.equal(slim.length, games.length); assert.ok(slim.every((g) => !('depots' in g))); ok('/api/games?slim=1 leaves depots out');
  const withDepots = games.find((g) => g.depots?.length);
  assert.deepEqual((await call('GET', `/api/game-depots/${withDepots.id}`)).body.depots, withDepots.depots); ok('game-depots returns the manifests of a standard game');
  assert.equal((await call('GET', '/api/game-depots/abc')).status, 400); assert.equal((await call('GET', '/api/game-depots/1')).status, 404); ok('game-depots: bad and unknown appId');
  assert.equal((await call('GET', `/api/game-depots/${exclusiveGames[0].id}`)).status, 401); ok('game-depots: gated sections need a login');
  const free = (await reg('apitest-c@selftest.local', 'pass12345', 'hw-c')).body.token;
  await call('POST', '/api/send-verify-email', { token: free, headers: { 'x-forwarded-for': '10.6.0.1' } });
  await call('POST', '/api/verify-email', { token: free, headers: { 'x-forwarded-for': '10.6.0.1' }, body: { code: (await codeFrom(/\[VERIFY CODE\] apitest-c@selftest\.local → (\d{6})/g))[1] } });
  const unique = (await call('GET', '/api/unique-games', { token: free })).body;
  assert.equal(unique.canDownload, false); assert.equal(unique.userTier, 'FREE'); ok('FREE cannot download unique games');
  assert.ok((await call('GET', '/api/unique-games?slim=1', { token: free })).body.games.every((g) => !('depots' in g))); ok('gated lists honour slim');
  assert.equal((await call('GET', `/api/game-depots/${exclusiveGames[0].id}`, { token: free })).status, 200); ok('game-depots: a logged-in account gets them');
  const adult = (await call('GET', '/api/adult-games', { token: A })).body;
  assert.equal(adult.canDownload, true); ok('VIP can download adult games');
  const adultId = adult.games[0].id;
  assert.equal((await call('POST', '/api/rent-game', { token: A, body: { section: 'nope', days: 14, game_id: adultId } })).status, 400); ok('rent: bad section');
  assert.equal((await call('POST', '/api/rent-game', { token: A, body: { section: 'adult', days: 14, game_id: 'does-not-exist' } })).status, 400); ok('rent: game must be in the section');
  const rent = await call('POST', '/api/rent-game', { token: A, body: { section: 'adult', days: 14, game_id: adultId } });
  assert.equal(rent.body.sapphires, 421); ok('rent a game for 79 sapphires');
  assert.ok((await call('GET', '/api/rentals', { token: A })).body.rentals.some((r) => r.game_id === adultId)); ok('rental is listed');
  const unv = (await reg('apitest-r@selftest.local', 'pass12345', 'hw-r')).body.token;
  assert.equal((await call('POST', '/api/rent-game', { token: unv, body: { section: 'adult', days: 14, game_id: adultId } })).status, 403); ok('rent needs a verified e-mail');

  section('activation quota');
  // Slot is spent by the first .lua download (files.js).
  const gid = games[0].id;
  const luaOf = (id) => `/storage/lua/${id}.lua`;
  fs.mkdirSync(path.join(STORAGE, 'lua'), { recursive: true });
  for (const id of [games[0].id, games[1].id, games[2].id, adultId]) fs.writeFileSync(path.join(STORAGE, 'lua', `${id}.lua`), 'addappid(1)');
  const devA = { 'x-hwid': 'hw-a' };
  assert.equal((await call('POST', '/api/check-limit', { token: A })).body.remaining, 2); ok('VIP has 2 activations');
  assert.equal((await call('GET', luaOf(games[0].id), { token: A, headers: devA })).status, 200);
  assert.equal((await call('GET', luaOf(games[0].id), { token: A, headers: devA })).status, 200); ok('re-download of an activated game is free');
  assert.equal((await call('POST', '/api/check-limit', { token: A })).body.remaining, 1); ok('first download spent one slot');
  assert.equal((await call('POST', '/api/confirm-activation', { token: A, body: { game_id: games[1].id, game_name: 'spoofed' } })).body.success, true);
  assert.equal((await call('POST', '/api/check-limit', { token: A })).body.remaining, 1); ok('confirm-activation no longer counts');
  assert.equal((await call('GET', luaOf(games[1].id), { token: A, headers: devA })).status, 200);
  const third = await call('GET', luaOf(games[2].id), { token: A, headers: devA });
  assert.equal(third.status, 403); assert.equal(third.body.error, 'Limit reached'); ok('third activation is refused at the download');
  assert.equal((await call('POST', '/api/check-limit', { token: A })).status, 403);
  assert.equal((await call('POST', '/api/check-limit', { token: A, body: { game_id: gid } })).body.allowed, true); ok('check-limit lets an activated game through');
  assert.equal((await call('GET', luaOf(adultId), { token: A, headers: devA })).status, 200); ok('a rented game costs no slot');
  assert.ok((await call('GET', '/api/my-activations', { token: A })).body.items.some((i) => i.game_id === gid)); ok('activation history');
  assert.ok((await call('GET', '/api/top-games')).body.every((g) => g.game_name !== 'spoofed')); ok('top games take names from the catalog');
  await call('POST', '/api/admin/reset-activations', { headers: ADMIN });
  assert.equal((await call('POST', '/api/check-limit', { token: A })).body.allowed, true); ok('admin reset gives the quota back');
  await call('POST', '/api/bot-admin/user/tier', { headers: BOT, body: { email: 'apitest-a@selftest.local', tier: 'FREE' } });
  assert.equal((await call('GET', luaOf(adultId), { token: A, headers: devA })).status, 200); ok('a rental opens the game without the tier');
  await call('POST', '/api/bot-admin/user/tier', { headers: BOT, body: { email: 'apitest-a@selftest.local', tier: 'VIP', days: 30 } });

  // ───────────────────────────────────────────────────────────────── profile
  section('profile');
  assert.equal((await call('POST', '/api/profile', { token: A, body: { nickname: 'Tester A', accent: '#112233', banner: 'gradient:1' } })).body.nickname, 'Tester A'); ok('set nickname/accent/banner');
  assert.equal((await call('POST', '/api/profile', { token: B2, body: { nickname: 'tester a' } })).status, 409); ok('nickname is unique, case-insensitively');
  assert.equal((await call('POST', '/api/profile', { token: B2, body: { nickname: 'x' } })).status, 400); ok('bad nickname');
  assert.equal((await call('POST', '/api/profile', { token: B2, body: { accent: 'red' } })).status, 400); ok('bad accent');
  assert.equal((await call('POST', '/api/profile', { token: B2, body: { avatar: 'data:image/png;base64,AAAA' } })).status, 400); ok('avatar must really be an image');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal((await call('POST', '/api/profile', { token: B2, body: { nickname: 'Tester B', avatar: png } })).body.avatar, png); ok('valid avatar accepted');
  assert.equal((await call('GET', '/api/profile', { token: A })).body.accent, '#112233'); ok('read profile back');
  const d1 = (await call('POST', '/api/claim-daily', { token: A })).body;
  assert.ok(d1.awarded > 0 && !d1.alreadyClaimed); assert.equal((await call('POST', '/api/claim-daily', { token: A })).body.alreadyClaimed, true); ok('daily claim is once a day');
  assert.equal((await call('POST', '/api/sync-library', { token: A, body: { game_ids: [gid, '999999999'] } })).body.synced, 1); ok('library sync drops unknown ids');

  section('referral payouts');
  assert.equal((await call('GET', '/api/payout-settings', { token: A })).body.settings, null); ok('no settings yet');
  assert.equal((await call('POST', '/api/payout-settings', { token: A, body: { bank: 'tinkoff', account: '123', payout_day: 5 } })).status, 400); ok('bad account number');
  const ps = await call('POST', '/api/payout-settings', { token: A, body: { bank: 'tinkoff', account: '+79991234567', payout_day: 5 } });
  assert.equal(ps.body.settings.account_masked, '•••• 4567'); ok('settings saved, account masked');
  assert.equal((await call('POST', '/api/payout-settings', { token: A, body: { bank: 'tinkoff', payout_day: 6 } })).status, 409); ok('payout day is locked for 90 days');
  await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'PAID250', type: 'sapphires', cycles: 250, source: 'funpay' } });
  assert.equal((await call('POST', '/api/activate-key', { token: B2, body: { key_code: 'PAID250' } })).status, 200);
  const led = (await call('GET', '/api/referral-ledger', { token: A })).body;
  assert.equal(led.items.length, 1); assert.equal(led.total_earned, 137); assert.match(led.items[0].email_masked, /\*\*\*/); ok('55% commission on a paid pack, e-mail masked');
  assert.equal(led.items[0].item, 'sapphires:250'); ok('ledger says what was bought');
  const sapA = (await call('GET', '/api/user-status', { token: A })).body.sapphires;
  assert.ok((await call('GET', '/api/referral-history', { token: A })).body.items[0].bought); ok('history marks the friend as a buyer');
  await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'COMP100', type: 'sapphires', cycles: 100, source: 'admin' } });
  await call('POST', '/api/activate-key', { token: B2, body: { key_code: 'COMP100' } });
  assert.equal((await call('GET', '/api/referral-ledger', { token: A })).body.total_earned, 137); ok('comp keys pay no commission');
  await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'PAID100', type: 'sapphires', cycles: 100, source: 'funpay' } });
  await call('POST', '/api/activate-key', { token: B2, body: { key_code: 'PAID100' } });
  assert.equal((await call('GET', '/api/user-status', { token: A })).body.sapphires, sapA); ok('the 65-sapphire bonus came with the first purchase only');

  // ───────────────────────────────────────────────────────────────── Discord bot
  section('discord bot');
  assert.equal((await call('GET', '/api/discord/lookup?email=apitest-a@selftest.local')).status, 403); ok('bot routes need the secret');
  const look = (await call('GET', '/api/discord/lookup?email=apitest-a@selftest.local', { headers: DISCORD })).body;
  assert.equal(look.tier, 'VIP'); ok('lookup');
  assert.equal((await call('POST', '/api/discord/link-request', { headers: DISCORD, body: { discord_id: '123456', email: 'apitest-a@selftest.local' } })).body.success, true);
  const lcode = (await codeFrom(/\[DISCORD LINK CODE\] 123456 -> apitest-a@selftest\.local -> (\d{6})/g))[1];
  assert.equal((await call('POST', '/api/discord/link-confirm', { headers: DISCORD, body: { discord_id: '123456', code: '000000' } })).status, 400); ok('wrong link code');
  assert.equal((await call('POST', '/api/discord/link-confirm', { headers: DISCORD, body: { discord_id: '123456', code: lcode } })).body.tier, 'VIP'); ok('link confirmed');
  assert.equal((await call('GET', '/api/discord/whoami?discord_id=123456', { headers: DISCORD })).body.login_email, 'apitest-a@selftest.local'); ok('whoami');
  assert.equal((await call('GET', '/api/user-status', { token: A })).body.discord.id, '123456'); ok('status shows the link');
  assert.equal((await call('GET', '/api/discord/referrals?discord_id=123456', { headers: DISCORD })).body.total_earned, 192); ok('referrals view');

  await call('POST', '/api/discord/unlink', { headers: DISCORD, body: { discord_id: '123456' } });
  assert.equal((await call('GET', '/api/discord/whoami?discord_id=123456', { headers: DISCORD })).status, 404); ok('unlink');

  section('bot admin panel');
  assert.equal((await call('GET', '/api/bot-admin/user?email=apitest-a@selftest.local')).status, 403); ok('panel needs its own secret');
  assert.equal((await call('GET', '/api/bot-admin/user?email=apitest-a@selftest.local', { headers: DISCORD })).status, 403); ok('the bot read-only secret is not enough');
  const card = (await call('GET', '/api/bot-admin/user?email=apitest-a@selftest.local', { headers: BOT })).body;
  assert.equal(card.rentals, 1); assert.equal(card.referral_earned, 192); assert.equal(card.referral_balance, 192); ok('user card');
  assert.equal((await call('POST', '/api/bot-admin/user/sapphires', { headers: BOT, body: { email: 'apitest-a@selftest.local', delta: 10 } })).body.sapphires, 496 + 0 + d1.awarded); ok('grant sapphires');
  assert.equal((await call('POST', '/api/bot-admin/user/sapphires', { headers: BOT, body: { email: 'apitest-a@selftest.local', delta: 0 } })).status, 400);
  assert.equal((await call('POST', '/api/bot-admin/user/tier', { headers: BOT, body: { email: 'apitest-b@selftest.local', tier: 'PRO', days: 30 } })).body.tier, 'PRO'); ok('set tier');
  assert.equal((await call('POST', '/api/bot-admin/user/tier', { headers: BOT, body: { email: 'apitest-b@selftest.local', tier: 'GOLD', days: 30 } })).status, 400);
  assert.equal((await call('POST', '/api/bot-admin/user/reset-limits', { headers: BOT, body: { email: 'apitest-b@selftest.local' } })).status, 200);
  section('Enot payments');
  {
    const sql = new (createRequire(import.meta.url)('better-sqlite3'))(path.join(tmp, 'test.db'));
    const exp = () => sql.prepare('SELECT exp_date FROM users WHERE email = ?').get('apitest-b@selftest.local').exp_date;
    const order = (id, rub) => sql.prepare("INSERT INTO orders (id, email, item, method, rub, status, provider_ref, created_at) VALUES (?, 'apitest-b@selftest.local', 'tier:PRO:7', 'enot', ?, 'pending', ?, ?)").run(id, rub, 'inv-' + id, Date.now());
    const sign = (o) => crypto.createHmac('sha256', SECRETS.ENOT_SECRET2).update(JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))))).digest('hex');
    const hook = (o, sig = sign(o)) => call('POST', '/api/pay/enot/hook', { body: o, headers: { 'x-api-sha256-signature': sig } });
    const hookBody = (id, amount) => ({ amount, credited: amount, invoice_id: 'inv-' + id, order_id: id, pay_service: 'card', status: 'success', type: 1 });
    order('o1', 109); order('o2', 109);
    const before = exp();
    assert.equal((await hook(hookBody('o1', '109.00'), 'bad')).status, 401); assert.equal(exp(), before); ok('bad signature grants nothing');
    assert.equal((await hook(hookBody('o1', '50.00'))).text, 'OK'); assert.equal(exp(), before);
    assert.equal(sql.prepare("SELECT status FROM orders WHERE id = 'o1'").get().status, 'failed'); ok('underpaid order grants nothing');
    assert.equal((await hook(hookBody('o2', '109.00'))).text, 'OK');
    assert.equal(exp(), before + 7 * 24 * 60 * 60 * 1000); ok('paid order extends the running tier');
    await hook(hookBody('o2', '109.00')); assert.equal(exp(), before + 7 * 24 * 60 * 60 * 1000); ok('repeated webhook does not extend twice');
    assert.equal((await hook(hookBody('nope', '109.00'))).status, 404); ok('unknown order');
    assert.equal((await call('POST', '/api/pay/create', { body: { tier: 'VIP', days: 30 } })).status, 401); ok('create needs a login');
    sql.close();
  }

  const promo = (await call('POST', '/api/bot-admin/promo', { headers: BOT, body: { reward: 'sapphires', amount: 50 } })).body.key;
  assert.match(promo.code, /^NOVA-[0-9A-F]{12}$/); assert.equal(promo.source, 'admin'); ok('promo code');
  assert.equal((await call('POST', '/api/bot-admin/promo', { headers: BOT, body: { reward: 'sapphires', amount: 0 } })).status, 400);
  assert.deepEqual((await call('GET', '/api/bot-admin/earners', { headers: BOT })).body.earners.map((p) => [p.email, p.balance]), [['apitest-a@selftest.local', 192 + 59]]); ok('earners list (incl. the Enot order commission)');
  assert.equal((await call('POST', '/api/bot-admin/payouts/mark', { headers: BOT, body: { email: 'apitest-a@selftest.local', amount: 252 } })).status, 400); ok('cannot pay more than the balance');
  const paid = (await call('POST', '/api/bot-admin/payouts/mark', { headers: BOT, body: { email: 'apitest-a@selftest.local', amount: 100 } })).body;
  assert.equal(paid.balance, 151); assert.equal(paid.paid, 100); ok('payout marked, balance drops');
  const led2 = (await call('GET', '/api/referral-ledger', { token: A })).body;
  assert.equal(led2.balance, 151); assert.equal(led2.paid[0].amount, 100); ok('ledger shows the balance and payouts');
  assert.equal((await call('GET', '/api/bot-admin/earners', { headers: BOT })).body.earners[0].balance, 151); ok('earners show what is left');

  section('self-service hardware reset');
  assert.equal((await call('POST', '/api/unbind-hwid', { token: A })).body.success, true); ok('unbind');
  assert.equal((await call('GET', '/api/user-status', { token: A })).status, 401); ok('old token dies with the binding');
  A = (await call('POST', '/api/login', { body: { email: 'apitest-a@selftest.local', password: 'pass12345', hwid: 'hw-a' } })).body.token;
  assert.ok(A); ok('next login binds the machine again');
  assert.equal((await call('POST', '/api/unbind-hwid', { token: A })).status, 429); ok('once per 30 days');
  assert.equal((await call('GET', '/api/bot-admin/payouts?email=apitest-a@selftest.local', { headers: BOT })).body.payout_settings.account, '+79991234567'); ok('admin sees the full payout account');
  assert.ok((await call('POST', '/api/bot-admin/games/reload', { headers: BOT })).body.counts.standard > 10); ok('reload games');
  assert.equal((await call('POST', '/api/bot-admin/announce', { headers: BOT, body: { title: 'Hello from the selftest', body: 'x' } })).body.kind, 'post'); ok('announce');
  assert.ok((await call('GET', '/api/notifications')).body.some((x) => x.title === 'Hello from the selftest')); ok('notification is listed');
  const del = await call('POST', '/api/bot-admin/user/delete', { headers: BOT, body: { email: 'apitest-b@selftest.local' } });
  assert.equal(del.body.success, true); assert.match(del.body.backup, /^deleted-user-apitest-b@selftest\.local-\d+\.json$/); ok('delete user writes a backup');
  assert.equal((await call('GET', '/api/user-status', { token: B2 })).status, 401); ok('deleted user is out');

  // ───────────────────────────────────────────────────────────────── admin, updater, licence
  section('admin, updater, licence');
  section('devices');
  const secret = (c) => c.repeat(64);
  const login = (s, extra = {}) => call('POST', '/api/login', { body: { email: 'apitest-c@selftest.local', password: 'pass12345', hwid: 'whatever', device_secret: s, device_name: 'PC ' + s[0], ...extra } });
  const T1 = (await login(secret('1'))).body.token;
  assert.ok(T1); ok('a device login needs no matching MachineGuid');
  const T2 = (await login(secret('2'))).body.token;
  const devs = (await call('GET', '/api/devices', { token: T2 })).body;
  assert.equal(devs.devices.length, 2); assert.ok(devs.devices.find((d) => d.name === 'PC 2').current); ok('device list, current marked');
  const full = await login(secret('3'));
  assert.equal(full.status, 409); assert.equal(full.body.devices.length, 2); ok('third device hits the limit');
  const id1 = devs.devices.find((d) => d.name === 'PC 1').id;
  const T3 = (await login(secret('3'), { replace_device: id1 })).body.token;
  assert.ok(T3); assert.equal((await call('GET', '/api/user-status', { token: T1 })).status, 401); ok('replacing a device signs it out');
  assert.equal((await login(secret('4'), { replace_device: devs.devices.find((d) => d.name === 'PC 2').id })).status, 429); ok('one swap per week');
  assert.equal((await call('POST', '/api/devices/remove', { token: T3, body: { id: devs.devices.find((d) => d.name === 'PC 2').id } })).status, 429); ok('removing counts as the swap');
  assert.equal((await call('POST', '/api/register', { body: { email: 'farm@yopmail.com', password: 'pass12345', hwid: 'hw-farm' } })).body.error, 'Disposable email'); ok('throwaway inboxes refused');
  const regFrom = (ip, email, hwid) => call('POST', '/api/register', { headers: { 'x-forwarded-for': ip }, body: { email, password: 'pass12345', hwid } });
  assert.equal((await regFrom('10.7.0.1', 'apitest-c+1@selftest.local', 'hw-c1')).body.error, 'User exists'); ok('a +tag alias of a taken mailbox is refused');
  await regFrom('10.7.0.2', 'dotted.name@gmail.com', 'hw-g1');
  assert.equal((await regFrom('10.7.0.3', 'dottedname+x@gmail.com', 'hw-g2')).body.error, 'User exists'); ok('gmail dots and +tags count as one mailbox');
  await regFrom('10.7.0.4', 'apitest-l@selftest.local', 'hw-l');
  for (let i = 0; i < 40; i++) await call('POST', '/api/login', { headers: { 'x-forwarded-for': `10.8.${i}.1` }, body: { email: 'apitest-l@selftest.local', password: 'wrong-password', hwid: 'hw-l' } });
  assert.equal((await call('POST', '/api/login', { headers: { 'x-forwarded-for': '10.8.99.1' }, body: { email: 'apitest-l@selftest.local', password: 'pass12345', hwid: 'hw-l' } })).status, 429); ok('guessing one account from many IPs locks it');
  // One active launcher: a second device's event stream takes over.
  const sse = async (token) => {
    const ctl = new AbortController();
    const r = await fetch(B + '/api/events', { headers: { authorization: 'Bearer ' + token, 'x-forwarded-for': clientIp }, signal: ctl.signal });
    const reader = r.body.getReader();
    let text = '';
    const read = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); } } catch { /* aborted */ } })();
    return { ctl, read, text: () => text };
  };
  const s2 = await sse(T2);
  await sleep(200);
  const s3 = await sse(T3);
  await s2.read;
  assert.match(s2.text(), /session_replaced/); ok('the older device is told it was replaced');
  const lua0 = `/storage/lua/${games[0].id}.lua`;
  assert.equal((await call('GET', lua0, { token: T2 })).status, 409); ok('and gets no downloads while the other plays');
  assert.equal((await call('GET', lua0, { token: T3 })).status, 200); ok('the active device does');
  assert.equal((await call('GET', '/api/events?passive=1', { token: T2 })).status, 409); ok("the old PC's network helper can't take the account back");
  s3.ctl.abort();

  section('abuse guards');
  await call('POST', '/api/discord/link-request', { headers: DISCORD, body: { discord_id: '777', email: 'apitest-a@selftest.local' } });
  for (let i = 0; i < 5; i++) await call('POST', '/api/discord/link-confirm', { headers: DISCORD, body: { discord_id: '777', code: '000000' } });
  assert.equal((await call('POST', '/api/discord/link-confirm', { headers: DISCORD, body: { discord_id: '777', code: '000000' } })).body.error, 'No link requested'); ok('5 wrong link codes burn the code');
  // Upgrade VIP -> MAX: the VIP days left convert at the 30-day price ratio, not 1:1.
  const before = Date.parse((await call('GET', '/api/user-status', { token: A })).body.tier_expiry);
  await call('POST', '/api/admin/add-key', { headers: ADMIN, body: { code: 'MAXUP', type: 'tier_upgrade', tier: 'MAX', cycles: 10 } });
  await call('POST', '/api/activate-key', { token: A, body: { key_code: 'MAXUP' } });
  const upg = (await call('GET', '/api/user-status', { token: A })).body;
  const want = Date.now() + 30 * 864e5 + (before - Date.now()) * 159 / 449;
  assert.equal(upg.tier, 'MAX'); assert.ok(Math.abs(Date.parse(upg.tier_expiry) - want) < 60e3, 'upgrade kept lower-tier days 1:1'); ok('upgrade converts the remaining days');

  assert.equal((await call('POST', '/api/admin/revoke-user', { headers: ADMIN, body: { email: 'apitest-a@selftest.local' } })).body.success, true);
  assert.equal((await call('GET', '/api/user-status', { token: A })).body.error, 'Token revoked'); ok('revoke-user kills old tokens');
  assert.equal((await call('POST', '/license/validate', { body: { token: free } })).body.tier, 'free'); ok('licence validate');
  assert.equal((await call('POST', '/license/validate', { body: { token: A } })).status, 400); ok('licence validate refuses a revoked token');
  assert.equal((await call('GET', '/api/latest-version')).status, manifestBefore ? 200 : 404);
  assert.equal((await call('POST', '/api/admin/update-manifest', { headers: ADMIN, body: { version: '9.0.0', url: 'http://x/y.exe' } })).status, 400); ok('update url must be https');
  assert.equal((await call('POST', '/api/admin/update-manifest', { headers: ADMIN, body: { version: '9.0.0', url: 'https://x/y.exe', signature: 'sig', notes: 'n' } })).body.success, true);
  assert.equal((await call('GET', '/api/latest-version')).body.version, '9.0.0'); ok('latest-version follows the manifest');
  assert.equal((await call('GET', '/updater/windows-x86_64/x86_64/0.1.0')).body.version, '9.0.0');
  assert.equal((await call('GET', '/updater/windows-x86_64/x86_64/9.0.0')).status, 204); ok('updater: newer offered, same is 204');
  assert.ok((await call('GET', '/api/notifications')).body.some((x) => x.kind === 'update' && x.title === 'Nova Launcher v9.0.0')); ok('an update posts a notification');
  assert.equal((await call('GET', '/api/steam-desc/999')).body.description, null); ok('steam-desc: unknown id, no network');
  assert.equal((await call('GET', '/api/art/999/poster')).status, 404); assert.equal((await call('GET', `/api/art/${games[0].id}/banner`)).status, 404); ok('art: catalog ids and known kinds only');
  assert.equal((await call('GET', '/plugins/list')).status, 404); ok('plugin routes are gone');
  const health = (await call('GET', '/api/health')).body;
  assert.equal(health.ok, true); assert.equal(typeof health.online, 'number'); assert.equal(health.rooms, undefined); assert.equal(health.commit, undefined); ok('health: public reply is ok + online only');

  // ───────────────────────────────────────────────────────────────── gated files
  section('gated files');
  const appId = String(games[0].id);
  fs.mkdirSync(path.join(STORAGE, 'lua'), { recursive: true });
  fs.writeFileSync(path.join(STORAGE, 'lua', `${appId}.lua`), 'addappid(1)');
  fs.writeFileSync(path.join(STORAGE, 'secret.txt'), 'x');
  assert.equal((await call('GET', `/storage/lua/${appId}.lua`)).status, 401); ok('no token, no file');
  assert.equal((await call('GET', `/storage/lua/${appId}.lua`, { token: free, headers: { 'x-hwid': 'hw-c' } })).text.split('\n')[1], 'addappid(1)'); ok('bearer + device serves the watermarked file');
  assert.equal((await call('GET', `/storage/lua/${appId}.lua`, { token: free, headers: { 'x-hwid': 'other' } })).status, 403); ok('wrong device refused');
  const un = (await reg('apitest-u@selftest.local', 'pass12345', 'hw-u')).body.token;
  assert.equal((await call('GET', `/storage/lua/${appId}.lua`, { token: un, headers: { 'x-hwid': 'hw-u' } })).status, 403); ok('an unverified account gets no activation');
  assert.equal((await call('GET', `/storage/secret.txt`)).status, 403); ok('an unlisted storage path is refused to anonymous callers');
  assert.equal((await call('GET', `/storage/secret.txt`, { token: free, headers: { 'x-hwid': 'hw-c' } })).status, 403); ok('and to a signed-in account too (default-deny)');
  assert.equal((await call('GET', `/storage/novaemu/x.zip`)).status, 401); ok('launcher tooling folders still need a login');
  const dev = { 'x-hwid': 'hw-c' };
  const escaped = await call('GET', `/storage/..%2f..%2fserver.js`, { token: free, headers: dev });
  assert.ok(!escaped.text.includes('require('), 'a path left the storage root'); ok('traversal cannot leave the storage root');

  // MAX-only addon files: only via /storage/Online/<id>/… after the tier check.
  const exclusiveId = String(exclusiveGames[0].id);
  fs.mkdirSync(path.join(STORAGE, 'exclusive', exclusiveId), { recursive: true });
  fs.writeFileSync(path.join(STORAGE, 'exclusive', exclusiveId, 'x.bin'), 'EXCL');
  const viaOnline = `/storage/Online/${exclusiveId}/x.bin`, direct = `/storage/exclusive/${exclusiveId}/x.bin`;
  const dotted = `/storage/lua/%2e%2e%2fexclusive%2f${exclusiveId}%2fx.bin`;
  assert.equal((await call('GET', viaOnline, { token: free, headers: dev })).status, 403); ok('FREE cannot fetch exclusive files through /Online/');
  assert.equal((await call('GET', direct, { token: free, headers: dev })).status, 403); ok('FREE cannot fetch exclusive/ directly');
  assert.equal((await call('GET', dotted, { token: free, headers: dev })).status, 403); ok('nor through a ..-path into exclusive/');
  await call('POST', '/api/bot-admin/user/tier', { headers: BOT, body: { email: 'apitest-c@selftest.local', tier: 'MAX', days: 30 } });
  assert.equal((await call('GET', viaOnline, { token: free, headers: dev })).body.error, 'Activate the game first'); ok('MAX gets no addon files before activating the game');
  fs.mkdirSync(path.join(STORAGE, 'lua'), { recursive: true });
  fs.writeFileSync(path.join(STORAGE, 'lua', `${exclusiveId}.lua`), `addappid(${exclusiveId})`);
  assert.equal((await call('GET', `/storage/lua/${exclusiveId}.lua`, { token: free, headers: dev })).status, 200);
  assert.equal((await call('GET', viaOnline, { token: free, headers: dev })).text, 'EXCL'); ok('MAX gets them through /Online/ once activated');
  assert.equal((await call('GET', direct, { token: free, headers: dev })).status, 403); ok('exclusive/ stays closed even for MAX (only /Online/ maps to it)');
  const dt = (await call('POST', '/api/download-token', { token: free, body: { appId }, headers: { 'x-hwid': 'hw-c' } })).body.dt;
  assert.ok(dt); ok('download token');
  assert.equal((await call('GET', `/storage/lua/${appId}.lua?dt=${dt}`)).text.split('\n')[1], 'addappid(1)'); ok('token serves the file once');
  assert.equal((await call('GET', `/storage/lua/${appId}.lua?dt=${dt}`)).status, 401); ok('token is single-use');
  assert.equal((await call('POST', '/api/download-token', { token: free, body: { appId: 'abc' }, headers: { 'x-hwid': 'hw-c' } })).status, 400); ok('bad appId');
  fs.mkdirSync(path.join(STORAGE, 'Online', appId, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(STORAGE, 'Online', appId, 'a.dll'), 'a'); fs.writeFileSync(path.join(STORAGE, 'Online', appId, 'sub', 'b.dll'), 'b');
  assert.deepEqual((await call('GET', `/api/online-files/${appId}`, { token: free, headers: { 'x-hwid': 'hw-c' } })).body.files.sort(), ['a.dll', path.join('sub', 'b.dll')].sort()); ok('online file listing');

  section('security fixes 2026-11-02');
  // Each call its own address: codeLimiter (8 per 15 min per IP) must not mask the per-account budgets.
  let ipN = 0;
  const fresh = () => ({ 'x-forwarded-for': `10.77.${++ipN}.1` });
  await new Promise((resolve) => {
    const s = net.connect(PORT, '127.0.0.1', () => s.end('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    s.on('close', resolve); s.on('error', resolve);
  });
  await sleep(300);
  assert.equal((await call('GET', '/api/health')).body?.ok, true); ok('a bad WebSocket request-target does not crash the server');

  const M = (await call('POST', '/api/register', { headers: fresh(), body: { email: 'apitest-m@selftest.local', password: 'pass12345', hwid: 'hw-m' } })).body.token;
  assert.equal((await call('POST', '/api/send-verify-email', { token: M, headers: fresh(), body: { new_email: 'apitest-a@selftest.local' } })).status, 409); ok('a mailbox verified on another account is refused');
  assert.equal((await call('POST', '/api/send-verify-email', { token: M, headers: fresh(), body: { new_email: 'apitest-a+x@selftest.local' } })).status, 409); ok('nor through a +tag alias');

  const R = 'apitest-r@selftest.local';
  await call('POST', '/api/register', { headers: fresh(), body: { email: R, password: 'pass12345', hwid: 'hw-r' } });
  for (let round = 0; round < 2; round++) {
    await call('POST', '/api/forgot-password', { headers: fresh(), body: { email: R } });
    for (let i = 0; i < 5; i++) await call('POST', '/api/reset-password', { headers: fresh(), body: { email: R, code: '000000', new_password: 'newpass123' } });
  }
  await call('POST', '/api/forgot-password', { headers: fresh(), body: { email: R } });
  const rLockCode = (await codeFrom(/\[RESET CODE\] apitest-r@selftest\.local \(→ [^)]+\) → (\d{6})/g))[1];
  assert.equal((await call('POST', '/api/reset-password', { headers: fresh(), body: { email: R, code: rLockCode, new_password: 'newpass123' } })).status, 429); ok('a fresh code does not refill the hourly guess budget');
  for (let i = 0; i < 5; i++) await call('POST', '/api/forgot-password', { headers: fresh(), body: { email: R } });
  const mailed = [...log.matchAll(/\[RESET CODE\] apitest-r@selftest\.local/g)].length;
  assert.ok(mailed <= 6, `mailed ${mailed} codes`); ok('at most 6 codes mailed to one account per hour');

  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await call('GET', `/storage/lua/${appId}.lua`, { token: free, headers: { ...dev, ...fresh() } })).status);
  assert.ok(statuses.includes(429) && statuses[0] === 200, statuses.join()); ok('gated files from too many networks per day are refused');

  assert.equal((await call('GET', '/api/auth/discord/confirm?c=' + 'a'.repeat(48))).status, 400); ok('Discord launcher confirm needs a live id');
  assert.equal((await call('POST', '/api/auth/discord/poll', { body: { l: 'b'.repeat(32), hwid: 'hw-x' } })).status, 202); ok('poll stays pending without a confirmed login');

  console.log(`\napi selftest: OK (${n} checks)`);
} catch (e) {
  console.error('\nFAILED:', e.message ?? e);
  console.error('--- server log tail ---\n' + log.split('\n').slice(-25).join('\n'));
  process.exitCode = 1;
} finally {
  await cleanup();
}
