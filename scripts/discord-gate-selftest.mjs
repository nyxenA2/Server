// Discord-only sign-in gate on a throwaway DB: node scripts/discord-gate-selftest.mjs
// Checks the age + server-membership rule and that an unknown Discord id becomes a ready, password-less account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-discord-gate-'));
Object.assign(process.env, { GRIM_DB_PATH: path.join(tmp, 't.db'), JWT_SECRET: 'selftest-jwt-secret-0123456789abcdef', DISCORD_GUILD_ID: '1' });
const require = createRequire(import.meta.url);
const db = require('../db');
db.init();
const { vetProfile, createdAtOf, accountFor } = require('../routes/discordAuth');
const bcrypt = require('bcryptjs');

// Snowflake for a given creation time: (ms - Discord epoch) << 22.
const snowflake = (ms) => String((BigInt(ms) - 1420070400000n) << 22n);
const DAY = 24 * 60 * 60 * 1000;
const old = snowflake(Date.now() - 60 * DAY), young = snowflake(Date.now() - 5 * DAY);

assert.ok(Math.abs(createdAtOf(old) - (Date.now() - 60 * DAY)) < 1000, 'snowflake decodes to its creation time');
assert.throws(() => vetProfile({ id: young, in_guild: true }), /too new/);
assert.throws(() => vetProfile({ id: old, in_guild: false }), /Join the server/);
assert.throws(() => vetProfile({ id: 'abc', in_guild: true }), /failed/);
assert.throws(() => vetProfile({ id: old }), /Join the server/);
vetProfile({ id: old, in_guild: true });

const a = await accountFor({ id: old, username: 'tester', in_guild: true });
assert.equal(a.email, `${old}@discord.nova`);
assert.equal(a.email_verified, 1);
assert.equal(db.getEmailByDiscordId(old), a.email);
assert.equal((await accountFor({ id: old, in_guild: true })).email, a.email, 'second sign-in finds the same account');
assert.equal(await bcrypt.compare('anything', a.password), false, 'no password can ever match');
await assert.rejects(() => accountFor({ id: young, in_guild: true }), /too new/);
assert.equal(db.getAllUsers().length, 1, 'a refused sign-in creates nothing');


// The bot's handles: e-mail, Discord id and <@mention> reach the same account; a Discord-born one is flagged by its key.
const { userByHandle, isDiscordKey, legacyAuthOpen } = require('../lib/auth');
assert.equal(userByHandle(old)?.email, a.email);
assert.equal(userByHandle(`<@${old}>`)?.email, a.email);
assert.equal(userByHandle(`<@!${old}>`)?.email, a.email);
assert.equal(userByHandle(a.email)?.email, a.email);
assert.equal(userByHandle('999999999999999999'), null);
assert.equal(userByHandle(''), null);
assert.ok(isDiscordKey(a.email) && !isDiscordKey('x@gmail.com'));
assert.equal(legacyAuthOpen(), true, 'no LEGACY_AUTH_UNTIL = no deadline yet');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* sqlite still holds the file on Windows */ }
console.log('discord-gate selftest: OK');
process.exit(0);
