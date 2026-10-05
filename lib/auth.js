'use strict';
// Who is calling: admin / bot secrets, JWT sessions, device binding, plan refresh.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET, CYCLE_TIME } = require('./config');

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

// Emails are the primary key of the users table and SQLite's TEXT PK is
// case-sensitive — without this, "Foo@x.com" and "foo@x.com" register as two
// separate accounts, and lookups that lowercase (getUserByAnyEmail) stop
// agreeing with lookups that don't (getUserByEmail).
function normEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : email;
}

function isAdmin(req) {
  const expected = process.env.ADMIN_SECRET;
  if (!expected) return false;
  if (!adminIpAllowed(req)) return false;
  return safeEqual(req.get('x-admin-secret'), expected);
}

// Separate, narrower credential for the Discord support bot — deliberately
// NOT reusing ADMIN_SECRET/isAdmin, so a leaked bot token only grants
// read-only account lookup, never the mutating /api/admin/* routes. No
// ADMIN_IPS-style allowlist here on purpose: the bot isn't guaranteed to run
// co-located with this server (see DiscordBot/.env.example GRIM_API_BASE).
function isDiscordBot(req) {
  const expected = process.env.DISCORD_BOT_SECRET;
  if (!expected) return false;
  return safeEqual(req.get('x-discord-bot-secret'), expected);
}

function extractToken(req) {
  const auth = req.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  // Body only — never req.query. A token in the query string ends up in access
  // logs, proxy logs and Referer headers, which turns one log leak into
  // account takeover for every request that ever carried it.
  return req.body?.token || null;
}

// Single source of truth for "is this decoded JWT still good for this
// account" — token_version catches admin revoke, hwid catches a token used
// on a device that isn't the one it was issued to. Every route that trusts a
// token's claims (requireAuth, /license/validate) must go through this, or a
// revoke silently stops working on whichever path skips it.
function tokenStillValid(decoded, user) {
  if ((decoded.tv ?? 0) !== (user.token_version ?? 0)) return false;
  // Launcher tokens since the device system carry `did`: removing the device
  // (website, a login that replaced it, a password reset) ends the token.
  if (decoded.did) return db.hasDevice(user.email, decoded.did);
  // Older launcher tokens: bound to the MachineGuid they were issued for.
  if (decoded.hwid && user.hwid && decoded.hwid !== user.hwid) return false;
  return true;
}

// ─── Launcher devices ───────────────────────────────────────────────────────
// Replaces the MachineGuid binding (a registry value anyone can rewrite, and
// it changes on every Windows reinstall). The launcher makes a random secret
// once and keeps it DPAPI-sealed; the account keeps sha256(secret) as the
// device id. MAX_DEVICES per account; swapping one for a new PC is allowed
// once per DEVICE_SWAP_MS, so an account can't be passed around.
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

// `allowWeb: true` opts a route into accepting a website login token
// (scope:'web', no hwid claim — see /api/web-login). Every other route stays
// closed to it by default, so a web token leaking out of localStorage can
// only read the account (status, profile, history, referrals), edit its
// cosmetic profile and free its hardware binding (/api/unbind-hwid, once per
// 30 days) — not spend sapphires or activate keys.
function requireAuth(req, res, { allowWeb = false } = {}) {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: 'No token' }); return null; }
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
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

// For a request with no Express response to answer through (a WebSocket
// upgrade): the account behind a launcher Bearer header, with the same checks
// as requireAuth (signature, revocation, device; website tokens refused).
// Returns { user, decoded } or null.
function userFromBearer(header) {
  const m = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!m) return null;
  try {
    const decoded = jwt.verify(m[1].trim(), JWT_SECRET, { algorithms: ['HS256'] });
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

// Hardware only belongs to an account once its email is verified. An
// unverified account holding `hwid` (typo'd address, mail stuck in spam) is
// unbound so it can't lock the machine out of registering/logging in again;
// its tokens die with it via the hwid claim check in tokenStillValid.
// Returns false when a verified account owns this hardware.
function freeHwidForClaim(hwid, claimantEmail) {
  const holder = db.getEmailByHwid(hwid);
  if (!holder || holder.email === claimantEmail) return true;
  if (holder.email_verified === 1) return false;
  db.rebindHwid(holder.email, `unbound:${holder.email}`);
  return true;
}

// refreshUserStatus on a copy, persisted (saveUser skips the write when
// nothing changed), with the tier uppercased the way every reader expects.
function freshUser(user) {
  const u = refreshUserStatus({ ...user });
  u.tier = String(u.tier).toUpperCase();
  return db.saveUser(u);
}

function refreshUserStatus(user) {
  const now = Date.now();
  // STAFF is the only tier that's meant to never expire (internal accounts,
  // no exp_date at all). MAX used to be exempt here too, which meant any
  // MAX grant — a promo key, a sapphire redeem — silently became permanent
  // regardless of its exp_date; it now expires exactly like VIP/PRO.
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

// Shared shape for every Discord-bot-facing account payload (/lookup,
// /whoami, link-confirm) — mirrors /api/user-status so the bot embed and the
// launcher's own status screen never drift apart. Computed on a copy and
// never saved: none of these routes may mutate accounts (e.g. silently
// resetting an expired tier to FREE just because someone looked it up).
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
// Its own credential, BOT_ADMIN_SECRET — neither ADMIN_SECRET nor the
// read-only DISCORD_BOT_SECRET. It unlocks only the account/promo/games
// actions below: never the updater manifest, so a leaked bot token can't
// ship code to launchers. The bot restricts the panel to an
// allowlist of Discord ids and passes the acting admin in x-bot-admin-actor.
function isBotAdmin(req) {
  const expected = process.env.BOT_ADMIN_SECRET;
  if (!expected || expected.length < 32) return false;
  return safeEqual(req.get('x-bot-admin-secret'), expected);
}

module.exports = { MAX_DEVICES, DEVICE_SWAP_MS, DEVICE_SECRET_RE, deviceIdOf, deviceName, devicesView, deviceSwapAvailableAt, safeEqual, ADMIN_IPS, adminIpAllowed, normEmail, isAdmin, isDiscordBot, extractToken, tokenStillValid, requireAuth, userFromBearer, deviceMatches, freeHwidForClaim, freshUser, refreshUserStatus, discordAccountPayload, isBotAdmin };
