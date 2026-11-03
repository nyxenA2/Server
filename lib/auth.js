'use strict';
// Who is calling: admin/bot secrets, JWT sessions, device binding, plan refresh.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET, CYCLE_TIME } = require('./config');
const { inUseElsewhere } = require('./sessions');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const ADMIN_IPS = (process.env.ADMIN_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
if (!ADMIN_IPS.length) {
  console.warn('[WARN] ADMIN_IPS пуст — админ-роуты защищены ТОЛЬКО ADMIN_SECRET. Задайте список IP в .env.');
}
function adminIpAllowed(req) {
  if (!ADMIN_IPS.length) return true;
  return ADMIN_IPS.includes(req.ip);
}

// Password routes and the e-mail code link of the bot work until LEGACY_AUTH_UNTIL (ISO date; unset = no deadline yet).
const legacyUntil = Date.parse(process.env.LEGACY_AUTH_UNTIL || '') || Infinity;
const legacyAuthOpen = () => Date.now() < legacyUntil;
// Accounts born from a Discord sign-in have the synthetic key <id>@discord.nova instead of a mailbox.
const isDiscordKey = (email) => String(email).toLowerCase().endsWith('@discord.nova');

// Lowercase emails: SQLite TEXT PK is case-sensitive.
function normEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : email;
}

// An account from what the bot passes: e-mail (login or contact), Discord id or a <@id> mention.
function userByHandle(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const id = /^<@!?(\d{15,25})>$/.exec(s)?.[1] ?? (/^\d{15,25}$/.test(s) ? s : null);
  if (id) { const e = db.getEmailByDiscordId(id); return e ? db.getUserByEmail(e) : null; }
  return db.getUserByAnyEmail(s);
}

function isAdmin(req) {
  const expected = process.env.ADMIN_SECRET;
  if (!expected) return false;
  if (!adminIpAllowed(req)) return false;
  return safeEqual(req.get('x-admin-secret'), expected);
}

// Narrower bot credential, not ADMIN_SECRET: a leak grants read-only lookup. No IP allowlist: bot may run elsewhere.
function isDiscordBot(req) {
  const expected = process.env.DISCORD_BOT_SECRET;
  if (!expected) return false;
  return safeEqual(req.get('x-discord-bot-secret'), expected);
}

function extractToken(req) {
  const auth = req.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  // Body only, never req.query: query tokens leak into logs and Referer.
  return req.body?.token || null;
}

// Single check for a decoded JWT (token_version = admin revoke, hwid binding). Every token-trusting route must use it.
function tokenStillValid(decoded, user) {
  if ((decoded.tv ?? 0) !== (user.token_version ?? 0)) return false;
  // Tokens with `did`: ended when the device is removed or replaced.
  if (decoded.did) return db.hasDevice(user.email, decoded.did);
  // Older tokens: bound to MachineGuid.
  if (decoded.hwid && user.hwid && decoded.hwid !== user.hwid) return false;
  return true;
}

// ─── Launcher devices ───────────────────────────────────────────────────────
// Device binding replaces MachineGuid: random DPAPI-sealed secret, account keeps sha256 as id.
// MAX_DEVICES per account; swap once per DEVICE_SWAP_MS.
const MAX_DEVICES = 2;
const DEVICE_SWAP_MS = 7 * 24 * 60 * 60 * 1000;
const DEVICE_SECRET_RE = /^[0-9a-f]{64}$/;
const deviceIdOf = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex');
const deviceName = (v) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\p{Cc}/gu, '').slice(0, 40) : null);
function devicesView(email, currentDid) {
  return db.listDevices(email).map((d) => ({
    id: d.id, name: d.name, current: d.id === currentDid,
    created_at: new Date(d.created_at).toISOString(), last_seen: new Date(d.last_seen).toISOString(),
  }));
}
function deviceSwapAvailableAt(email) {
  const last = db.getHwidResetAt(email);
  return last ? last + DEVICE_SWAP_MS : 0;
}

// `allowWeb: true` accepts website tokens (scope 'web', no hwid): reading, profile edits, paying and redeeming codes.
// Spending sapphires, game activations and device actions stay closed to a leaked web token.
function requireAuth(req, res, { allowWeb = false } = {}) {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: 'No token' }); return null; }
  try {
    const decoded = /** @type {NovaJwt} */ (jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }));
    if (decoded.scope === 'web' && !allowWeb) {
      res.status(403).json({ error: 'Web session cannot perform this action' }); return null;
    }
    const user = db.getUserByEmail(decoded.email);
    if (!user) { res.status(401).json({ error: 'Unauthorized' }); return null; }

    if (!tokenStillValid(decoded, user)) {
      res.status(401).json({ error: 'Token revoked' }); return null;
    }
    req._jwt = decoded;
    return user;
  } catch {
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  }
}

// requireAuth checks for a request without a response (WebSocket upgrade). Returns { user, decoded } or null.
function userFromBearer(header) {
  const m = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!m) return null;
  try {
    const decoded = /** @type {NovaJwt} */ (jwt.verify(m[1].trim(), JWT_SECRET, { algorithms: ['HS256'] }));
    if (decoded.scope === 'web') return null;
    const user = db.getUserByEmail(decoded.email);
    return user && tokenStillValid(decoded, user) ? { user, decoded } : null;
  } catch {
    return null;
  }
}

function deviceMatches(req) {
  const d = req._jwt;
  if (!d || !d.hwid) return true;
  const provided = req.get('x-hwid') || req.body?.hwid || req.query?.hwid || '';
  return String(provided) === String(d.hwid);
}

// Answers 403/409 itself and returns false when the device is wrong or another one is active.
function requireDevice(req, res, user, checkSession = true) {
  if (!deviceMatches(req)) return !res.status(403).json({ error: 'Device mismatch' });
  if (checkSession && inUseElsewhere(req, user.email)) return !res.status(409).json({ error: 'Account in use on another device' });
  return true;
}

// Unverified accounts don't own hardware: unbind so a typo'd signup can't lock the machine.
// Returns false when a verified account owns it.
function freeHwidForClaim(hwid, claimantEmail) {
  const holder = db.getEmailByHwid(hwid);
  if (!holder || holder.email === claimantEmail) return true;
  if (holder.email_verified === 1) return false;
  db.rebindHwid(holder.email, `unbound:${holder.email}`);
  return true;
}

// Budgets per target account, across IPs and code kinds (reset, verify, Discord link): a fresh code must not refill the guesses.
const CODE_WINDOW_MS = 60 * 60 * 1000;
const codeLocked = (email) => db.loginLocked(`code:${email}`);
const noteCodeGuessFail = (email) => db.noteLoginFail(`code:${email}`, 10, CODE_WINDOW_MS);
// False once this account was mailed 6 codes in the hour (mail bombing, code cycling).
function mailBudget(email) {
  if (db.loginLocked(`mail:${email}`)) return false;
  db.noteLoginFail(`mail:${email}`, 6, CODE_WINDOW_MS);
  return true;
}

// Refresh a copy and persist, tier uppercased.
function freshUser(user) {
  const u = refreshUserStatus({ ...user });
  u.tier = String(u.tier).toUpperCase();
  return db.saveUser(u);
}

function refreshUserStatus(user) {
  const now = Date.now();
  // STAFF never expires; public tiers expire on exp_date.
  if (user.tier !== 'STAFF') {
    if (user.exp_date && now > user.exp_date) {
      user.tier     = 'FREE';
      user.exp_date = null;
    }
  }
  if (now - user.last_cycle_start >= CYCLE_TIME) {
    user.last_cycle_start       = now;
    user.activations_this_cycle = 0;
  }
  return user;
}

// Bot-facing account payload, mirrors /api/user-status. Computed on a copy, never saved.
/** @returns {import('../contract/api.js').BotAccount} */
function discordAccountPayload(rawUser) {
  const user = refreshUserStatus({ ...rawUser });
  user.tier = user.tier.toUpperCase();
  return {
    tier:             user.tier,
    activations:      user.activations_this_cycle,
    extra:            user.extra_activations,
    limit_reset_at:   new Date(user.last_cycle_start + CYCLE_TIME).toISOString(),
    tier_expiry:      user.exp_date ? new Date(user.exp_date).toISOString() : null,
    sapphires:        user.sapphires ?? 0,
    email_verified:   user.email_verified === 1,
    contact_email:    user.contact_email ?? null,
    login_email:      user.email,
    referral_code:    user.referral_code ?? null,
    referral_used_by: db.countReferralUsers(user.referral_code),
    login_streak:     user.login_streak ?? 0,
  };
}

// ─── Discord admin panel (DiscordBot/lib/adminPanel.js) ─────────────────────
// BOT_ADMIN_SECRET: account/promo/games actions only, never the updater manifest. Bot passes the acting admin in x-bot-admin-actor.
// BOT_ADMIN_IPS: the bot host's address(es). Empty = secret only (warned at boot): the bot sits on third-party hosting, a leaked secret alone must not be enough.
const BOT_ADMIN_IPS = (process.env.BOT_ADMIN_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
if (!BOT_ADMIN_IPS.length) console.warn('[WARN] BOT_ADMIN_IPS пуст — /api/bot-admin защищён ТОЛЬКО BOT_ADMIN_SECRET. Задайте IP хоста бота в .env.');
function isBotAdmin(req) {
  const expected = process.env.BOT_ADMIN_SECRET;
  if (!expected || expected.length < 32) return false;
  if (BOT_ADMIN_IPS.length && !BOT_ADMIN_IPS.includes(req.ip)) return false;
  return safeEqual(req.get('x-bot-admin-secret'), expected);
}

module.exports = { legacyAuthOpen, isDiscordKey, userByHandle, codeLocked, noteCodeGuessFail, mailBudget, MAX_DEVICES, DEVICE_SWAP_MS, DEVICE_SECRET_RE, deviceIdOf, deviceName, devicesView, deviceSwapAvailableAt, safeEqual, ADMIN_IPS, adminIpAllowed, normEmail, isAdmin, isDiscordBot, extractToken, tokenStillValid, requireAuth, userFromBearer, deviceMatches, requireDevice, freeHwidForClaim, freshUser, refreshUserStatus, discordAccountPayload, isBotAdmin };
