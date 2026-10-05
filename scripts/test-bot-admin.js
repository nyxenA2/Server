'use strict';
// Self-check for the Discord admin panel routes (/api/bot-admin/*) on a
// throwaway DB: `node scripts/test-bot-admin.js`. Spawns its own server.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botadmin-'));
const env = {
  ...process.env,
  GRIM_DB_PATH: path.join(dir, 'test.db'),
  PORT: '4917', HOST: '127.0.0.1',
  JWT_SECRET: 'x'.repeat(40),
  BOT_ADMIN_SECRET: 's'.repeat(40),
  DISCORD_BOT_SECRET: 'd'.repeat(40),
};
const BASE = `http://127.0.0.1:${env.PORT}/api/bot-admin`;

// Seed a user before the server loads its cache.
process.env.GRIM_DB_PATH = env.GRIM_DB_PATH;
const db = require('../db');
db.createUser({ email: 'victim@test.io', password: 'x', hwid: 'hw-1' });
db.saveUser({ ...db.getUserByEmail('victim@test.io'), activations_this_cycle: 3, sapphires: 10, referral_code: 'VICTIM' });
db.createUser({ email: 'friend@test.io', password: 'x', hwid: 'hw-2', referred_by: 'VICTIM' });
db.upsertDiscordLink('111', 'victim@test.io');
db.createUser({ email: 'moved@test.io', password: require('bcryptjs').hashSync('pw', 4), hwid: 'hw-old' });
db.saveUser({ ...db.getUserByEmail('moved@test.io'), email_verified: 1 });

const call = (p, body, secret = env.BOT_ADMIN_SECRET) => fetch(BASE + p, {
  method: body ? 'POST' : 'GET',
  headers: { 'x-bot-admin-secret': secret, 'x-bot-admin-actor': 'test', 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, data: await r.json() }));

(async () => {
  const server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) {
      try { await fetch(BASE + '/earners'); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    const email = 'victim@test.io';

    assert.equal((await call('/earners', null, 'wrong')).status, 403, 'wrong secret must be rejected');

    let r = await call(`/user?email=${email}`);
    assert.equal(r.data.activations, 3);

    r = await call('/user/reset-limits', { email });
    assert.equal(r.data.activations, 0);

    r = await call('/user/sapphires', { email, delta: -25 });
    assert.equal(r.data.sapphires, 0, 'sapphires never go negative');

    r = await call('/user/tier', { email, tier: 'max', days: 30 });
    assert.equal(r.data.tier, 'MAX');
    assert(new Date(r.data.tier_expiry) > Date.now() + 29 * 864e5);

    assert.equal((await call('/user/tier', { email, tier: 'GOD', days: 1 })).status, 400);

    assert.equal((await call(`/user?email=${email}`)).data.beta, false);
    assert.equal((await call('/user/beta', { email })).data.beta, true, 'no flag = toggle on');
    assert.equal((await call('/user/beta', { email })).data.beta, false, 'and off again');
    assert.equal((await call('/user/beta', { email, enabled: true })).data.beta, true);

    const refs = (discordId) => fetch(`http://127.0.0.1:${env.PORT}/api/discord/referrals?discord_id=${discordId}`, {
      headers: { 'x-discord-bot-secret': env.DISCORD_BOT_SECRET },
    }).then(async (x) => ({ status: x.status, data: await x.json() }));
    r = await refs('111');
    assert.deepEqual(r.data.referred.map((u) => u.email_masked), ['fri***@test.io'], 'referrer sees masked invitees');
    assert.deepEqual(r.data.payouts, [], 'and the payout ledger, for everyone');
    assert.equal((await refs('999')).status, 404, 'unlinked discord id');
    assert.deepEqual((await call('/earners')).data.earners, [], 'nobody has commission yet');

    r = await call('/promo', { reward: 'sapphires', amount: 100 });
    assert.match(r.data.key.code, /^NOVA-[0-9A-F]{12}$/);
    assert.equal(r.data.key.source, 'admin');
    r = await call('/promo', { reward: 'tier_upgrade', tier: 'PRO', amount: 10, multi: true });
    assert.equal(r.data.key.type, 'multi_use');
    assert.equal(r.data.key.reward_type, 'tier_upgrade');

    // Windows reinstall: a verified account is stuck until an admin unbinds it.
    const login = (hwid) => fetch(`http://127.0.0.1:${env.PORT}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'moved@test.io', password: 'pw', hwid }),
    }).then((x) => x.status);
    assert.equal(await login('hw-new'), 403, 'verified account is bound to its hardware');
    r = await call('/user/unbind-hwid', { email: 'moved@test.io' });
    assert.equal(r.data.hwid_bound, false);
    assert.equal(await login('hw-new'), 200, 'unbound account binds the new machine');
    assert.equal((await call('/user?email=moved@test.io')).data.hwid_bound, true);
    assert.equal(await login('hw-old'), 403, 'and the old machine is locked out again');

    r = await call('/user/delete', { email });
    assert.equal(r.status, 200);
    assert(fs.existsSync(path.join(__dirname, '..', 'backups', r.data.backup)), 'backup file written');
    fs.unlinkSync(path.join(__dirname, '..', 'backups', r.data.backup));
    assert.equal((await call(`/user?email=${email}`)).status, 404, 'deleted user is gone from the cache too');

    console.log('bot-admin routes ok');
  } finally {
    server.kill();
    db.db?.close?.();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
