'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const express    = require('express');
const rateLimit  = require('express-rate-limit');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');
const crypto     = require('crypto');
const helmet     = require('helmet');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const nacl       = require('tweetnacl');
const db = require('./db');
// Populated by reloadGameData() below (called once at startup, and again by
// /api/admin/reload-games) — `let`, not `const`, specifically so a game
// added via scripts/add-game.mjs shows up without a full pm2 restart.
let standardGames, uniqueGames, adultGames, exclusiveGames;

const PORT       = process.env.PORT || 3000;

const HOST       = process.env.HOST || '127.0.0.1';
const JWT_SECRET = process.env.JWT_SECRET;
const CYCLE_TIME = 3 * 24 * 60 * 60 * 1000;

if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET не задан в .env');
  process.exit(1);
}

// Download-token HMAC key, derived from JWT_SECRET with a fixed domain-separation
// string rather than reusing JWT_SECRET directly — keeps the JWT signing surface
// and the download-token signing surface cryptographically independent without
// needing a second secret in .env.
const DOWNLOAD_TOKEN_KEY = crypto.createHash('sha256').update(`${JWT_SECRET}:download-token`).digest();

// NovaLauncher plugin signing (gameengine / grimzapret
// manifests). Public half must match PUBLIC_KEY_B64 in
// NovaLauncher/src-tauri/src/plugins/trust.rs — regenerate both together.
const signingSecretKey = process.env.SIGNING_SECRET_KEY
  ? Uint8Array.from(Buffer.from(process.env.SIGNING_SECRET_KEY, 'base64'))
  : null;
const signingPublicKey = process.env.SIGNING_PUBLIC_KEY
  ? Uint8Array.from(Buffer.from(process.env.SIGNING_PUBLIC_KEY, 'base64'))
  : null;

/** Must match canonical() in NovaLauncher/src-tauri/src/plugins/trust.rs exactly. */
function canonicalManifest(m) {
  return [m.id, m.name, m.version, m.entry, m.requiredTier, (m.permissions || []).join(','), m.contentHash].join('|');
}
function signManifest(canonical) {
  if (!signingSecretKey) throw new Error('SIGNING_SECRET_KEY not set');
  const sig = nacl.sign.detached(Buffer.from(canonical, 'utf8'), signingSecretKey);
  return Buffer.from(sig).toString('base64');
}

db.init(path.join(__dirname, 'users.json'));

const mailer = nodemailer.createTransport({
  host:   process.env.SMTP_HOST,
  port:   Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
});

function generate6() {

  return String(crypto.randomInt(100000, 1000000));
}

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

// Reset/verify codes must never hit stdout unless this is set on purpose —
// unlike NODE_ENV, nothing in .env sets this by accident, so it can't leak
// account-takeover codes to a log aggregator by default in every environment.
const DEBUG_CODES = process.env.DEBUG_CODES === '1';

async function sendMail(to, subject, text) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    if (DEBUG_CODES) {
      console.log(`[MAIL] SMTP не настроен. Письмо НЕ отправлено.\nTO: ${to}\nSUBJECT: ${subject}\nBODY:\n${text}`);
    } else {
      console.warn(`[MAIL] SMTP не настроен — письмо к ${to} не отправлено`);
    }
    return;
  }
  await mailer.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to, subject, text,
  });
}

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.disable('x-powered-by');

const CORS_ALLOWLIST = (process.env.CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
function corsOrigin(origin, cb) {

  if (!origin) return cb(null, true);
  if (CORS_ALLOWLIST.includes(origin)) return cb(null, true);
  if (/^tauri:\/\//.test(origin)) return cb(null, true);
  if (/^https?:\/\/tauri\.localhost(?::\d+)?$/.test(origin)) return cb(null, true);
  if (/^http:\/\/localhost(?::\d+)?$/.test(origin)) return cb(null, true);
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin)) return cb(null, true);
  return cb(new Error('Not allowed by CORS'));
}
app.use(cors({ origin: corsOrigin }));
// cors() rejects a disallowed Origin by calling next(err) — with no handler
// for that, Express's default handler turned every off-allowlist request
// into a bare 500 instead of a clean, expected 403.
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') return res.status(403).json({ error: 'Forbidden' });
  next(err);
});
app.use(express.json({ limit: '1mb' }));

const globalLimiter = rateLimit({ windowMs: 15*60*1000, max: 1000, message: { error: 'Too many requests' } });
const authLimiter   = rateLimit({ windowMs: 10*60*1000, max: 20,   message: { error: 'Too many login attempts' } });

const codeLimiter   = rateLimit({ windowMs: 15*60*1000, max: 8,    message: { error: 'Too many attempts, try later' } });

const adminLimiter  = rateLimit({ windowMs: 15*60*1000, max: 60,   message: { error: 'Too many admin requests' } });
app.use(globalLimiter);

// Activation quota per 3-day cycle (CYCLE_TIME). STAFF is an internal/admin
// tier, not one of the four public plans, kept generous on purpose.
const TIER_LIMITS = { FREE: 1, VIP: 2, PRO: 3, MAX: 5, STAFF: 999 };
const TIER_RANK   = { FREE: 0, VIP: 1, PRO: 2, MAX: 3, STAFF: 99 };

const idsOf = (arr) => new Set((arr || []).map(g => String(g.id)));
let UNIQUE_IDS, ADULT_IDS, EXCLUSIVE_IDS;

function minRankForApp(appId) {
  const id = String(appId);
  if (EXCLUSIVE_IDS.has(id)) return TIER_RANK.MAX;
  if (UNIQUE_IDS.has(id))    return TIER_RANK.PRO;
  if (ADULT_IDS.has(id))     return TIER_RANK.VIP;
  return TIER_RANK.FREE;
}
function userCanDownloadApp(user, appId) {
  const tier = String(user.tier).toUpperCase();

  if (tier === 'STAFF') return !EXCLUSIVE_IDS.has(String(appId));
  const userRank = TIER_RANK[tier] ?? 0;
  return userRank >= minRankForApp(appId);
}

const tooLong = (v, n) => typeof v === 'string' && v.length > n;

const loginLocked    = db.loginLocked;
const noteLoginFail   = db.noteLoginFail;
const clearLoginFail  = db.clearLoginFail;

const noteCodeFail  = db.noteCodeFail;
const clearCodeFail = db.clearCodeFail;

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
  if (decoded.hwid && user.hwid && decoded.hwid !== user.hwid) return false;
  return true;
}

// `allowWeb: true` opts a route into accepting a website login token
// (scope:'web', no hwid claim — see /api/web-login). Every other route stays
// closed to it by default, so a web token leaking out of localStorage can
// only read /api/user-status, not spend sapphires or activate keys.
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

// Half-masks the local part of an email for display in another user's
// referral ledger — enough to recognize an account you referred yourself,
// not enough to read someone else's address off your screen.
function maskEmail(email) {
  const at = String(email).indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const visible = Math.max(1, Math.ceil(local.length / 2));
  return local.slice(0, visible) + '*'.repeat(Math.max(3, local.length - visible)) + domain;
}

function deviceMatches(req) {
  const d = req._jwt;
  if (!d || !d.hwid) return true; 
  const provided = req.get('x-hwid') || req.body?.hwid || req.query?.hwid || '';
  return String(provided) === String(d.hwid);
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

app.post('/api/register', authLimiter, async (req, res) => {
  const { password, hwid, referral_code } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !password || !hwid)
    return res.status(400).json({ error: 'Missing fields' });
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256) || tooLong(referral_code, 64))
    return res.status(400).json({ error: 'Field too long' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password too short (min 8)' });
  if (db.getUserByEmail(email))
    return res.status(400).json({ error: 'User exists' });
  if (db.getEmailByHwid(hwid))
    return res.status(400).json({ error: 'Hardware already registered' });
  let resolvedReferral = null;
  if (referral_code?.trim()) {
    const code = referral_code.trim().toUpperCase();
    if (!db.getUserByReferralCode(code))
      return res.status(400).json({ error: 'Invalid referral code' });
    resolvedReferral = code;
  }
  const hashedPassword = await bcrypt.hash(password, 10);
  try {
    db.createUser({ email, password: hashedPassword, hwid, referred_by: resolvedReferral });
  } catch (e) {
    if (e.message === 'EMAIL_EXISTS') return res.status(400).json({ error: 'User exists' });
    if (e.message === 'HWID_EXISTS')  return res.status(400).json({ error: 'Hardware already registered' });
    throw e;
  }
  // Referral sapphires are awarded on email verification (/api/verify-email),
  // not here — awarding at registration meant an HWID-spoofed throwaway
  // account (MachineGuid is a plain, admin-writable registry value) earned
  // its referrer 25 sapphires for free, no working email required.
  const token = jwt.sign({ email, hwid, tv: 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

// Shared password-auth core for /api/login and /api/web-login: lockout check,
// user lookup, bcrypt compare, and login_fails bookkeeping. `email &&` guards
// stay even though web-login always passes a truthy email (checked by its own
// caller) — /api/login doesn't require one up front, so this has to tolerate
// an empty email without touching the login_fails table for it.
async function authenticateByEmail(email, password) {
  if (email && loginLocked(email)) return { error: 'locked' };
  const user = db.getUserByEmail(email);
  if (!user || !(await bcrypt.compare(password, user.password))) {
    if (email) noteLoginFail(email);
    return { error: 'invalid' };
  }
  clearLoginFail(email);
  return { user };
}

app.post('/api/login', authLimiter, async (req, res) => {
  const { password, hwid } = req.body;
  const email = normEmail(req.body.email);
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256))
    return res.status(400).json({ error: 'Field too long' });
  const auth = await authenticateByEmail(email, password);
  if (auth.error === 'locked') return res.status(429).json({ error: 'Too many failed attempts, try later' });
  if (auth.error === 'invalid') return res.status(400).json({ error: 'Wrong data' });
  if (auth.user.hwid !== hwid) {
    if (email) noteLoginFail(email);
    return res.status(403).json({ error: 'Hardware mismatch' });
  }
  const token = jwt.sign({ email, hwid, tv: auth.user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

// Website login — no hwid, since a browser can't supply the launcher's
// MachineGuid. Registration stays app-only (hwid check there is what stops
// one-click account farming); this route only ever logs an existing account
// in. The issued token carries scope:'web' so requireAuth() rejects it
// everywhere except the one status-read route the site actually uses.
app.post('/api/web-login', authLimiter, async (req, res) => {
  const { password } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !password) return res.status(400).json({ error: 'Missing fields' });
  if (tooLong(email, 254) || tooLong(password, 200))
    return res.status(400).json({ error: 'Field too long' });
  const auth = await authenticateByEmail(email, password);
  if (auth.error === 'locked') return res.status(429).json({ error: 'Too many failed attempts, try later' });
  if (auth.error === 'invalid') return res.status(400).json({ error: 'Wrong data' });
  const token = jwt.sign({ email, scope: 'web', tv: auth.user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

app.post('/api/forgot-password', codeLimiter, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByAnyEmail(email);

  if (user) {
    const targetEmail = user.contact_email || user.email;
    const code = generate6();
    const exp  = Date.now() + 15 * 60 * 1000; 
    db.saveUser({ ...user, reset_code: code, reset_code_exp: exp });
    try {
      await sendMail(
        targetEmail,
        'GRIM UNLOCKED — Сброс пароля',
        `Ваш код сброса пароля: ${code}\n\nКод действителен 15 минут.\n\nЕсли вы не запрашивали сброс — проигнорируйте это письмо.`
      );
    } catch (e) {
      console.error('[MAIL] forgot-password ошибка отправки:', e.message);
    }
    if (DEBUG_CODES)
      console.log(`[RESET CODE] ${user.email} (→ ${targetEmail}) → ${code}`);
  }
  res.json({ success: true });
});

app.post('/api/reset-password', codeLimiter, async (req, res) => {
  const { code, new_password } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !code || !new_password)
    return res.status(400).json({ error: 'Missing fields' });
  if (new_password.length < 8)
    return res.status(400).json({ error: 'Password too short (min 8)' });
  if (tooLong(new_password, 200))
    return res.status(400).json({ error: 'Field too long' });
  // Same lookup /api/forgot-password used to store the code — looking up by
  // login email only meant an account whose code was sent to its contact
  // email could never complete the reset.
  const user = db.getUserByAnyEmail(email);
  if (!user || !user.reset_code)
    return res.status(400).json({ error: 'Reset code not requested' });
  if (Date.now() > user.reset_code_exp)
    return res.status(400).json({ error: 'Code expired' });
  if (!safeEqual(user.reset_code, String(code).trim())) {
    if (noteCodeFail(user.email) >= 5)
      db.saveUser({ ...user, reset_code: null, reset_code_exp: null });
    return res.status(400).json({ error: 'Invalid code' });
  }
  clearCodeFail(user.email);
  const hashed = await bcrypt.hash(new_password, 10);
  // Re-read after the await: saveUser writes the WHOLE user object, so saving
  // the copy captured ~100ms ago would silently roll back anything that
  // changed meanwhile (a sapphire purchase, a tier activation).
  const fresh = db.getUserByEmail(user.email) ?? user;
  db.saveUser({ ...fresh, password: hashed, reset_code: null, reset_code_exp: null });
  res.json({ success: true });
});

app.post('/api/send-verify-email', codeLimiter, async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { new_email } = req.body;

  const targetEmail = new_email ? String(new_email).trim().toLowerCase() : (user.contact_email || user.email);
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(targetEmail))
    return res.status(400).json({ error: 'Invalid email address' });
  if (user.email_verified === 1 && !new_email)
    return res.status(400).json({ error: 'Email already verified' });
  const code = generate6();
  const exp  = Date.now() + 15 * 60 * 1000;
  db.saveUser({ ...user, verify_code: code, verify_code_exp: exp, pending_email: new_email ? targetEmail : user.pending_email });
  try {
    await sendMail(
      targetEmail,
      'GRIM UNLOCKED — Подтверждение email',
      `Ваш код подтверждения email: ${code}\n\nКод действителен 15 минут.`
    );
  } catch (e) {
    console.error('[MAIL] send-verify-email ошибка:', e.message);

  }
  if (DEBUG_CODES)
    console.log(`[VERIFY CODE] ${targetEmail} → ${code}`);
  res.json({ success: true });
});

app.post('/api/verify-email', codeLimiter, async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing code' });
  if (!user.verify_code)
    return res.status(400).json({ error: 'Verification code not requested' });
  if (Date.now() > user.verify_code_exp)
    return res.status(400).json({ error: 'Code expired' });
  if (!safeEqual(user.verify_code, String(code).trim())) {
    if (noteCodeFail(user.email) >= 5)
      db.saveUser({ ...user, verify_code: null, verify_code_exp: null });
    return res.status(400).json({ error: 'Invalid code' });
  }
  clearCodeFail(user.email);

  const wasFirstVerification = user.email_verified !== 1;
  const updates = { email_verified: 1, verify_code: null, verify_code_exp: null };
  if (user.pending_email) { updates.contact_email = user.pending_email; updates.pending_email = null; }
  db.saveUser({ ...user, ...updates });

  // Referral sapphires require the REFERRED account to verify a real,
  // reachable email — not just register with an HWID (a plain, admin-
  // writable registry value, trivially spoofed to mint unlimited "new
  // machines"). REFERRAL_CAP bounds the payout even if someone automates
  // real inboxes (disposable-mail services etc.) past that friction.
  const REFERRAL_CAP = 50;
  if (wasFirstVerification && user.referred_by) {
    const referrer = db.getUserByReferralCode(user.referred_by);
    // Promoters don't get this flat bonus — they earn a purchase commission
    // instead (activate-key below), tracked in referral_payouts.
    if (referrer && !referrer.is_promoter && db.countReferralUsers(user.referred_by) <= REFERRAL_CAP) {
      db.addSapphires(referrer.email, 25);
    }
    // Welcome bonus for the account that entered the code — the sign-up
    // screen promises 25 sapphires for having a referral code, paid out on
    // the same "verified a real email" gate as the referrer's own cut.
    db.addSapphires(user.email, 25);
  }

  res.json({ success: true, contact_email: updates.contact_email || user.contact_email || null });
});

app.post('/api/create-referral', authLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing fields' });
  const trimmed = String(code).trim().toUpperCase();
  if (trimmed.length < 3 || trimmed.length > 24)
    return res.status(400).json({ error: 'Code must be 3-24 characters' });
  if (!/^[A-Z0-9_\-]+$/.test(trimmed))
    return res.status(400).json({ error: 'Invalid characters in code' });
  if (user.referral_code)
    return res.status(400).json({ error: 'Referral code already set, cannot change' });
  if (db.isReferralCodeTaken(trimmed))
    return res.status(400).json({ error: 'Code already taken' });
  db.saveUser({ ...user, referral_code: trimmed });
  res.json({ code: trimmed });
});

// Payout ledger — promoters only. Every sapphire promo code (100/250/500) a
// referred account redeemed, with the 25% commission this account earned
// from it (paid out manually at month's end — this is just the running
// tally). The referred account's email is half-masked — this is someone
// else's account being surfaced to a third party.
app.get('/api/referral-ledger', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!user.is_promoter) return res.status(403).json({ error: 'Not a promoter account' });
  const items = db.getReferralPayouts(user.email).map((r) => ({
    email_masked: maskEmail(r.referred_email),
    sapphires: r.sapphires,
    commission: r.commission,
    created_at: new Date(r.created_at).toISOString(),
  }));
  res.json({ items, total_earned: db.getReferralEarnings(user.email) });
});

// "История приглашений" — regular (non-promoter) referrers. Who they
// referred and whether that account verified yet (the point their flat
// 25-sapphire bonus paid out) — no money figures, unlike the ledger above.
app.get('/api/referral-history', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const items = db.getReferredUsers(user.referral_code).map((u) => ({
    email_masked: maskEmail(u.email),
    verified: u.email_verified,
  }));
  res.json({ items });
});

app.post('/api/activate-key', authLimiter, async (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const raw = req.body.key_code ?? req.body.key ?? null;
  if (!raw || String(raw).trim() === '') {
    console.log('[KEY] Нет key_code в теле запроса:', req.body);
    return res.status(400).json({ error: 'Missing key_code' });
  }
  const key_code = String(raw).trim().toUpperCase();
  console.log(`[KEY] Активация: "${key_code}" для ${user.email}`);
  const key = db.getKey(key_code);
  if (!key) return res.status(400).json({ error: 'Key not found in database' });
  const alreadyUsedByMe = Array.isArray(key.used_by) && key.used_by.includes(user.email);
  const isValid = key.type === 'multi_use' ? !alreadyUsedByMe : !key.used;
  if (!isValid) return res.status(400).json({ error: 'Key is expired or already used by you' });
  const reward = key.type === 'multi_use' ? key.reward_type : key.type;
  user = { ...user };
  if (reward === 'plus_one') {
    user.extra_activations = (user.extra_activations || 0) + 1;
  } else if (reward === 'tier_upgrade') {
    const newTier     = String(key.tier).toUpperCase();
    const duration    = (key.cycles || 1) * CYCLE_TIME;
    const currentRank = TIER_RANK[user.tier] ?? 0;
    const newRank     = TIER_RANK[newTier]   ?? 0;
    const currentActive = user.exp_date && user.exp_date > Date.now();
    // A lower-rank key while a higher tier is still running would silently
    // downgrade the account — reject instead of wasting/misusing the key.
    if (newRank < currentRank && currentActive)
      return res.status(400).json({ error: `Already on a higher tier (${user.tier}) until it expires` });
    user.exp_date = (newRank >= currentRank && currentActive)
      ? user.exp_date + duration
      : Date.now() + duration;
    user.tier = newTier;
  } else if (reward === 'reset_cooldown') {
    user.last_cycle_start       = Date.now();
    user.activations_this_cycle = 0;
  } else if (reward === 'sapphires') {
    user.sapphires = (user.sapphires || 0) + (key.cycles || 0);
  } else {
    return res.status(400).json({ error: `Unknown reward type: ${reward}` });
  }
  key.used_by = [...(key.used_by ?? []), user.email];
  if (key.type !== 'multi_use') key.used = true;

  // Referral commission: redeeming an actually-paid sapphire promo code (the
  // 100/250/500 packs sold on FunPay — key.source === 'funpay', the default)
  // while `referred_by` is set AND the referrer is a promoter (admin-flagged,
  // see /api/admin/set-promoter) pays the referrer 25% of the sapphire
  // amount, in sapphires (1 sapphire = 1 ruble) — paid out manually at
  // month's end, this just accrues the ledger row. A regular (non-promoter)
  // referrer earns no commission here — they got their flat 25-sapphire cut
  // already, on the referral's email verification. A comp/goodwill sapphire
  // key (source: 'admin') never triggers this either way — no real purchase
  // happened, so there's nothing to pay a cut of. Recorded in
  // referral_payouts so it shows up in that promoter's payout ledger.
  const REFERRAL_COMMISSION_RATE = 0.25;
  let payout = null;
  if (reward === 'sapphires' && key.source === 'funpay' && user.referred_by) {
    const referrer = db.getUserByReferralCode(user.referred_by);
    if (referrer && referrer.is_promoter && referrer.email !== user.email) {
      const commission = Math.floor((key.cycles || 0) * REFERRAL_COMMISSION_RATE);
      if (commission > 0) {
        payout = {
          referrer_email: referrer.email,
          referred_email: user.email,
          sapphires: key.cycles || 0,
          commission,
          key_code: key.code,
        };
      }
    }
  }

  const saved = db.activateKeyTx(user, key, payout);
  console.log(`[KEY] Успешно для ${user.email}, tier=${user.tier}`);
  res.json({ message: 'Activated', tier: saved.tier, sapphires: saved.sapphires });
});

// In-app sapphire -> subscription exchange: flat 30 days regardless of tier.
// Same stacking rule as activate-key's tier_upgrade (extends exp_date if
// already at/above this rank and not expired, else starts fresh from now).
const SAPPHIRE_TIER_COST = { vip: 159, pro: 299, max: 449 };
const SAPPHIRE_TIER_REAL = { vip: 'VIP', pro: 'PRO', max: 'MAX' };
const SAPPHIRE_REDEEM_DAYS = 30 * 24 * 60 * 60 * 1000;
app.post('/api/redeem-sapphires', authLimiter, (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const wanted = String(req.body?.tier || '').toLowerCase();
  const baseCost = SAPPHIRE_TIER_COST[wanted];
  const tier     = SAPPHIRE_TIER_REAL[wanted];
  if (!baseCost)
    return res.status(400).json({ error: `Invalid tier. Valid: ${Object.keys(SAPPHIRE_TIER_COST).join(', ')}` });

  // Optional one-time discount code (type: 'discount', "cycles" reused as
  // the flat sapphire discount amount — same convention as the 'sapphires'
  // key type). Checked and consumed atomically with the purchase itself, so
  // a bad/used code fails the whole request before anything is charged.
  let cost = baseCost;
  let discountKey = null;
  const rawCode = req.body?.discount_code;
  if (rawCode && String(rawCode).trim()) {
    const key = db.getKey(String(rawCode).trim());
    if (!key || key.type !== 'discount' || key.used)
      return res.status(400).json({ error: 'Промокод недействителен или уже использован' });
    discountKey = key;
    cost = Math.max(0, baseCost - (key.cycles || 0));
  }

  if ((user.sapphires || 0) < cost)
    return res.status(400).json({ error: 'Not enough sapphires' });

  user = { ...user };
  user.sapphires -= cost;
  const currentRank = TIER_RANK[user.tier] ?? 0;
  const newRank     = TIER_RANK[tier]      ?? 0;
  user.exp_date = (newRank >= currentRank && user.exp_date && user.exp_date > Date.now())
    ? user.exp_date + SAPPHIRE_REDEEM_DAYS
    : Date.now() + SAPPHIRE_REDEEM_DAYS;
  user.tier = tier;

  let saved;
  if (discountKey) {
    discountKey.used    = true;
    discountKey.used_by = [...(discountKey.used_by || []), user.email];
    saved = db.activateKeyTx(user, discountKey); // atomic user+key save, same helper activate-key uses
  } else {
    saved = db.saveUser(user);
  }

  console.log(`[SAPPHIRES] ${saved.email} обменял ${cost} сапфиров на ${tier}${discountKey ? ` (промо ${discountKey.code})` : ''}`);
  res.json({
    tier:         saved.tier,
    sapphires:    saved.sapphires,
    tier_expiry:  saved.exp_date ? new Date(saved.exp_date).toISOString() : null,
    cost,
  });
});

// Sapphire-paid temporary access to a gated section, independent of tier and
// activation quota (games:install skips confirm-activation for these — see
// NovaLauncher's ipc_guard.rs "games:rent"). Prices mirror the section's
// entry tier: adult (VIP+) cheapest, exclusive (MAX+) priciest.
const RENTAL_PRICES = {
  adult:     { 14: 79,  30: 110 },
  unique:    { 14: 169, 30: 250 },
  exclusive: { 14: 209, 30: 320 },
};
let RENTAL_GAMES;
const RENTAL_MS = 24 * 60 * 60 * 1000;

app.post('/api/rent-game', authLimiter, (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });

  const section = String(req.body?.section || '').toLowerCase();
  const days = Number(req.body?.days);
  const gameId = String(req.body?.game_id || '');
  const priceTable = RENTAL_PRICES[section];
  if (!priceTable || !priceTable[days])
    return res.status(400).json({ error: 'Invalid section/days' });
  // Name and section come from the real catalog, never the client, so a
  // spoofed section can't rent an exclusive game at the 18+ price.
  const game = RENTAL_GAMES[section].find(g => g.id === gameId);
  if (!game) return res.status(400).json({ error: 'Game not found in section' });

  const cost = priceTable[days];
  if ((user.sapphires || 0) < cost)
    return res.status(400).json({ error: 'Not enough sapphires' });

  const existing = db.getRental(user.email, gameId);
  const now = Date.now();
  const base = existing && existing.expires_at > now ? existing.expires_at : now;
  const expiresAt = base + days * RENTAL_MS;

  user = { ...user, sapphires: user.sapphires - cost };
  const saved = db.rentGameTx(user, gameId, game.name, section, expiresAt);

  console.log(`[RENT] ${saved.email} арендовал ${game.name} (${section}, ${days}д) за ${cost} сапфиров`);
  res.json({ sapphires: saved.sapphires, expires_at: expiresAt, game_id: gameId });
});

app.get('/api/rentals', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json({ rentals: db.getActiveRentals(user.email) });
});

app.get('/api/user-status', (req, res) => {
  let user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  user = refreshUserStatus({ ...user });
  user.tier = user.tier.toUpperCase();
  db.saveUser(user);
  // The caller's own Discord link, if /link + /verify-link ever completed.
  // Lookup by Discord id stays bot-only; this direction is the account
  // asking about itself, which is what the web profile page shows.
  const discordLink = db.getDiscordLinkByEmail(user.email);
  res.json({
    tier:             user.tier,
    activations:      user.activations_this_cycle,
    extra:            user.extra_activations,

    unlimited:        false,
    limit_reset_at:   new Date(user.last_cycle_start + CYCLE_TIME).toISOString(),
    tier_expiry:      user.exp_date ? new Date(user.exp_date).toISOString() : null,
    referral_code:    user.referral_code ?? null,
    referral_used_by: db.countReferralUsers(user.referral_code),
    is_promoter:      !!user.is_promoter,
    email_verified:   user.email_verified === 1,
    contact_email:    user.contact_email ?? null,
    login_email:      user.email,
    sapphires:        user.sapphires ?? 0,
    login_streak:     user.login_streak ?? 0,
    discord:          discordLink
      ? { id: discordLink.discord_id, linked_at: new Date(discordLink.linked_at).toISOString() }
      : null,
  });
});

// Daily-login sapphire streak: call once per app session/day. Idempotent —
// second call same UTC day just reports { alreadyClaimed: true }, no double award.
app.post('/api/claim-daily', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(db.claimDailyLogin(user.email));
});

app.post('/api/check-limit', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });
  db.saveUser(user);

  const baseLimit  = TIER_LIMITS[user.tier] ?? 1;
  const totalLimit = baseLimit + (user.extra_activations || 0);
  if (user.activations_this_cycle < totalLimit) {
    return res.json({ allowed: true, remaining: totalLimit - user.activations_this_cycle });
  }
  const timeLeft = CYCLE_TIME - (Date.now() - user.last_cycle_start);
  res.status(403).json({ allowed: false, error: 'Limit reached', reset_in: timeLeft });
});

app.post('/api/confirm-activation', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });

  const baseLimit  = TIER_LIMITS[user.tier] ?? 1;
  const totalLimit = baseLimit + (user.extra_activations || 0);
  if (user.activations_this_cycle >= totalLimit) {
    db.saveUser(user);
    const timeLeft = CYCLE_TIME - (Date.now() - user.last_cycle_start);
    return res.status(403).json({ error: 'Limit reached', reset_in: timeLeft });
  }
  user.activations_this_cycle += 1;
  db.saveUser(user);
  const { game_id, game_name } = req.body;
  if (game_id && game_name) {
    try { db.recordGameActivation(game_id, game_name); } catch {}
  }
  res.json({ success: true });
});

app.get('/api/top-games', (req, res) => {
  try {
    const top = db.getTopGames(10);
    res.json(top);
  } catch {
    res.json([]);
  }
});

app.post('/api/admin/add-key', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { code, type, reward_type, tier, cycles, source } = req.body;
  if (!code || !type)
    return res.status(400).json({ error: 'Missing code or type' });
  const validTypes = ['tier_upgrade', 'plus_one', 'reset_cooldown', 'multi_use', 'sapphires', 'discount'];
  if (!validTypes.includes(type))
    return res.status(400).json({ error: `Invalid type. Valid: ${validTypes.join(', ')}` });
  if (type === 'tier_upgrade' && !tier)
    return res.status(400).json({ error: 'tier required for tier_upgrade' });
  if (type === 'multi_use' && !reward_type)
    return res.status(400).json({ error: 'reward_type required for multi_use' });
  // "cycles" doubles as a plain number here — sapphire amount granted for
  // type 'sapphires', flat sapphire discount for type 'discount'. Reuses the
  // existing column instead of a schema change for either one-off type.
  if (type === 'sapphires' && !cycles)
    return res.status(400).json({ error: 'cycles (sapphire amount) required for sapphires' });
  if (type === 'discount' && !cycles)
    return res.status(400).json({ error: 'cycles (sapphire discount amount) required for discount' });
  // 'funpay' (default) = an actual paid sapphire pack — the only source that
  // pays a referral commission on redemption. Pass source: 'admin' for a
  // comp/goodwill sapphire key so it doesn't look like a real purchase in
  // someone's referral ledger and doesn't pay out real money for nothing.
  const validSources = ['funpay', 'admin'];
  if (source !== undefined && !validSources.includes(source))
    return res.status(400).json({ error: `Invalid source. Valid: ${validSources.join(', ')}` });
  const keyObj = {
    code:        String(code).trim().toUpperCase(),
    type, reward_type: reward_type ?? null,
    tier:        tier ? String(tier).toUpperCase() : null,
    cycles:      cycles ?? 1,
    used:        false, used_by: [],
    source:      source ?? 'funpay',
  };
  db.saveKey(keyObj);
  console.log(`[ADMIN] Ключ создан:`, keyObj);
  res.json({ success: true, key: keyObj });
});

app.get('/api/admin/keys', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ keys: db.getAllKeys() });
});

app.post('/api/admin/revoke-user', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByEmail(String(email).trim());
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.saveUser({ ...user, token_version: (user.token_version ?? 0) + 1 });
  console.log(`[ADMIN] Токены отозваны для ${user.email} (tv → ${(user.token_version ?? 0) + 1})`);
  res.json({ success: true });
});

// Flips an account between a regular referrer (flat 25-sapphire signup
// bonus, no purchase commission) and a promoter (25% purchase commission,
// paid out manually — no auto sapphires). Manual-only by design: promoters
// are hand-picked affiliates, not something a user opts into themselves.
// Instant reset of every user's activation quota for the current 3-day
// cycle — the same thing that happens per-user automatically once their
// CYCLE_TIME elapses, just triggered for everyone right now instead of
// waiting on each user's own clock.
app.post('/api/admin/reset-activations', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const count = db.resetAllActivationCycles();
  console.log(`[ADMIN] activation cycles reset for ${count} users`);
  res.json({ success: true, count });
});

app.post('/api/admin/set-promoter', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { email, is_promoter } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByEmail(normEmail(email));
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.saveUser({ ...user, is_promoter: is_promoter ? 1 : 0 });
  console.log(`[ADMIN] ${user.email} is_promoter → ${!!is_promoter}`);
  res.json({ success: true, email: user.email, is_promoter: !!is_promoter });
});

// Re-reads games.js (and rebuilds DEPOT_OWNER/KNOWN_APP_IDS/etc from it) into
// the running process without a pm2 restart — scripts/add-game.mjs edits
// games.js locally, this is the other half: scp it up, hit this, done. The
// actual game files (storage/lua, storage/manifests) still need scp'ing
// separately — this only reloads the metadata that points at them.
app.post('/api/admin/reload-games', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    reloadGameData();
  } catch (e) {
    return res.status(500).json({ error: `Failed to reload games.js: ${e.message}` });
  }
  const counts = {
    standard: standardGames.length,
    unique: uniqueGames.length,
    adult: adultGames.length,
    exclusive: exclusiveGames.length,
  };
  console.log(`[ADMIN] games.js reloaded —`, counts);
  // Fire-and-forget: fetchSteamDescsBatch only ran once, for the catalog
  // that existed at boot — a game added via Game Adder/add-game.mjs has no
  // cached description and would show "недоступно" until the next full
  // restart otherwise. Already-cached ids are skipped inside the batch
  // fetch itself (steamDescCache[id] !== undefined), so this is cheap.
  fetchSteamDescsBatch([...standardGames, ...uniqueGames, ...adultGames, ...exclusiveGames].map((g) => g.id))
    .catch((e) => console.error('[STEAM] post-reload prefetch failed:', e.message));
  res.json({ success: true, counts });
});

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
    is_promoter:      !!user.is_promoter,
    login_streak:     user.login_streak ?? 0,
  };
}

// Read-only account lookup for the Discord support bot's /lookup command.
app.get('/api/discord/lookup', adminLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const email = normEmail(req.query.email);
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const found = db.getUserByAnyEmail(email);
  if (!found) return res.status(404).json({ error: 'Not found' });
  res.json(discordAccountPayload(found));
});

// Discord account linking: /link <email> -> emails a 6-digit code (15 min)
// to the account's own address -> /verify-link <code> confirms it. Two
// steps so the bot can never link an account it doesn't control the inbox
// for, same trust model as password reset.
const DISCORD_LINK_CODE_MS = 15 * 60 * 1000;
app.post('/api/discord/link-request', adminLimiter, async (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  const email = normEmail(req.body?.email);
  if (!discordId || !email) return res.status(400).json({ error: 'Missing fields' });
  const user = db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not found' });
  const code = generate6();
  db.upsertLinkCode(discordId, user.email, code, Date.now() + DISCORD_LINK_CODE_MS);
  const targetEmail = user.contact_email || user.email;
  try {
    await sendMail(
      targetEmail,
      'GRIM UNLOCKED — Привязка Discord',
      `Код привязки Discord-аккаунта: ${code}\n\nКод действителен 15 минут.\n\nЕсли это были не вы — проигнорируйте это письмо.`
    );
  } catch (e) {
    console.error('[MAIL] discord link-request ошибка отправки:', e.message);
  }
  if (DEBUG_CODES) console.log(`[DISCORD LINK CODE] ${discordId} -> ${user.email} -> ${code}`);
  res.json({ success: true });
});

app.post('/api/discord/link-confirm', adminLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  const code = String(req.body?.code || '');
  if (!discordId || !code) return res.status(400).json({ error: 'Missing fields' });
  const pending = db.getLinkCode(discordId);
  if (!pending) return res.status(400).json({ error: 'No link requested' });
  if (Date.now() > pending.expires_at) return res.status(400).json({ error: 'Code expired' });
  if (!safeEqual(pending.code, code)) return res.status(400).json({ error: 'Invalid code' });
  db.deleteLinkCode(discordId);
  db.upsertDiscordLink(discordId, pending.email);
  const user = db.getUserByAnyEmail(pending.email);
  if (!user) return res.status(404).json({ error: 'Not found' });
  res.json(discordAccountPayload(user));
});

app.get('/api/discord/whoami', adminLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.query.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  const email = db.getEmailByDiscordId(discordId);
  if (!email) return res.status(404).json({ error: 'Not linked' });
  const user = db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not found' });
  res.json(discordAccountPayload(user));
});

app.post('/api/discord/unlink', adminLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  db.deleteDiscordLink(discordId);
  res.json({ success: true });
});

// Загружаем уже известные описания из SQLite сразу при старте — без этого
// steamDescCache был бы пустым после каждого деплоя/перезапуска, и все игры
// показывали бы "NO DESCRIPTION AVAILABLE" до тех пор, пока не закончится
// последовательный прогрев fetchSteamDescsBatch (350мс на игру, может занимать
// много минут на большом каталоге).
const steamDescCache = db.getAllSteamDescs();

async function fetchSteamDescsBatch(appIds) {
  const delay = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < appIds.length; i++) {
    const id = appIds[i];
    if (steamDescCache[id] !== undefined) continue;
    try {
      const url = 'https://store.steampowered.com/api/appdetails?appids=' + id + '&cc=us&l=russian';
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(6000),
      });
      const json = await r.json();
      const entry = json[String(id)] || json[id] || {};
      steamDescCache[id] = (entry.data && entry.data.short_description) ? entry.data.short_description : null;
    } catch (e) {
      steamDescCache[id] = null;
    }
    // Пишем сразу в SQLite, чтобы при следующем перезапуске уже скачанные
    // описания подхватились моментально, а не ждали повторного прогрева.
    if (steamDescCache[id]) {
      try { db.saveSteamDesc(id, steamDescCache[id]); } catch (e) {}
    }
    if (i < appIds.length - 1) await delay(350);
  }
}

setTimeout(async () => {
  try {

    const all = [
      ...uniqueGames,
      ...adultGames,
      ...exclusiveGames,
      ...standardGames,
    ];
    const ids = all.map(x => x.id);
    console.log('[STEAM] Загружаем описания для ' + ids.length + ' игр...');
    await fetchSteamDescsBatch(ids);
    const loaded = Object.values(steamDescCache).filter(Boolean).length;
    console.log('[STEAM] Готово: ' + loaded + '/' + ids.length);
  } catch(e) { console.error('[STEAM] Ошибка prefetch:', e.message); }
}, 1000);

app.get('/api/games', (_req, res) => {
  const games = standardGames.map(g => ({
    ...g,
    description: g.description || steamDescCache[g.id] || null,
  }));
  res.json(games);
});

// Public showcase for the marketing site — id/name/category only, no
// depots/manifests (those stay server-side). Deliberately excludes
// adultGames: everything else needs no login to browse on the launcher
// either, adult content does.
app.get('/api/games-showcase', (_req, res) => {
  const games = [...standardGames, ...uniqueGames, ...exclusiveGames]
    .map(g => ({ id: g.id, name: g.name, category: g.category }));
  res.json(games);
});

app.get('/api/unique-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });
  user.tier = user.tier.toUpperCase();
  db.saveUser(user);
  res.json({
    games:       uniqueGames.map(function(g) { return Object.assign({}, g, { description: g.description || steamDescCache[g.id] || null }); }),
    canDownload: ['PRO', 'MAX', 'STAFF'].includes(user.tier),
    userTier:    user.tier,
  });
});

app.get('/api/adult-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });
  user.tier = user.tier.toUpperCase();
  db.saveUser(user);
  res.json({ games: adultGames.map(function(g) { return Object.assign({}, g, { description: g.description || steamDescCache[g.id] || null }); }), canDownload: ['VIP', 'PRO', 'MAX', 'STAFF'].includes(user.tier), userTier: user.tier });
});

app.get('/api/exclusive-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });
  user.tier = user.tier.toUpperCase();
  db.saveUser(user);
  res.json({ games: exclusiveGames.map(function(g) { return Object.assign({}, g, { description: g.description || steamDescCache[g.id] || null }); }), canDownload: ['MAX'].includes(user.tier), userTier: user.tier });
});

setInterval(() => db.pruneExpiredDownloadTokens(), 5 * 60 * 1000);

const downloadTokenLimiter = rateLimit({ windowMs: 60*1000, max: 30, message: { error: 'Too many token requests' } });

app.post('/api/download-token', downloadTokenLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });

  const { appId } = req.body;
  if (!appId || !/^\d+$/.test(String(appId)))
    return res.status(400).json({ error: 'Invalid appId' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier' });

  const nonce   = crypto.randomBytes(16).toString('hex');
  const exp     = Math.floor(Date.now() / 1000) + 300; 
  const payload = `${appId}:${exp}:${nonce}:${user.email}`;
  const sig     = crypto.createHmac('sha256', DOWNLOAD_TOKEN_KEY).update(payload).digest('hex');
  const dt      = Buffer.from(JSON.stringify({ appId: String(appId), exp, nonce, email: user.email, sig }))
                        .toString('base64url');

  res.json({ dt, expires_in: 300 });
});

app.get('/api/online-files/:appId', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });
  const { appId } = req.params;
  if (!/^\d+$/.test(appId))
    return res.status(400).json({ error: 'Invalid appId' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier for this game' });
  // Same root the static handler serves from (STORAGE_DIR), not a hardcoded
  // ./storage — in prod those are different directories, so this used to
  // report "no online files" for every game. Exclusive-tier addon files
  // live under storage/exclusive/, not storage/Online/ — see
  // rewriteOnlineUrlForExclusive's comment for why the split exists.
  const onlineDir = EXCLUSIVE_IDS.has(String(appId))
    ? path.join(storagePath, 'exclusive', appId)
    : path.join(storagePath, 'Online', appId);
  if (!fs.existsSync(onlineDir))
    return res.status(404).json({ error: 'No online files for this game' });
  function collectFiles(dir, baseDir) {
    let files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files = files.concat(collectFiles(full, baseDir));
      else files.push(path.relative(baseDir, full));
    }
    return files;
  }
  try {
    res.json({ files: collectFiles(onlineDir, onlineDir) });
  } catch {
    res.status(500).json({ error: 'Failed to read online files' });
  }
});

const staticOptions = { dotfiles: 'deny', index: false, redirect: false };

// The only files under STORAGE_DIR served without a session: the core tooling
// the launcher pulls BEFORE anyone is logged in (steam_engine.rs
// install_steam_tools). Everything else under storage/ is gated by fileGate's
// default-deny branch. Lowercase — normalizedPath() lowercases before matching.
const PUBLIC_STORAGE_PREFIXES = [
  '/steamtools.zip',
  '/grimzapret.zip',
];
// GrimZapret.zip/lua/manifests/Online/ are ~3GB — kept out of the repo.
// Point STORAGE_DIR at wherever that data actually lives (see Server/.env).
const storagePath   = process.env.STORAGE_DIR || path.join(__dirname, 'storage');

// depotId -> Set<appId>, so a download token issued for one game can't be used
// to pull another game's depot manifests (the manifests/ branch below used to
// check nothing at all, since the filename carries a depot id, not an app id).
// A Set, not a single appId: some depots (e.g. shared Rockstar depots) are
// legitimately reused across multiple games' listings — a plain last-write-wins
// map would silently deny access to whichever game got overwritten.
let DEPOT_OWNER;

/**
 * Normalizes the request path the same way express.static/send will before it
 * decides whether the path is gated. Returns null for anything malformed.
 *
 * The old version tested the RAW req.path, so `/storage/./lua/730.lua`,
 * `/storage/x/../lua/730.lua`, `/storage/%2e/lua/730.lua` and
 * `/storage/%2f/lua/730.lua` all failed the `startsWith('/lua/')` test, fell
 * through the gate untouched, and were then served by express.static, which
 * DOES normalize them back to /lua/730.lua. Complete auth bypass on every
 * gated file.
 */
function normalizedPath(req) {
  let decoded;
  try { decoded = decodeURIComponent(req.path); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const posix = decoded.replace(/\\/g, '/');
  const normalized = path.posix.normalize(posix.startsWith('/') ? posix : '/' + posix);
  if (normalized.includes('..')) return null;
  return normalized.toLowerCase();
}

/**
 * Which game a gated file belongs to, or null if it can't be attributed to
 * one (unknown depot, malformed name) — an unattributable file is refused
 * rather than served, so a new naming scheme fails closed.
 *   /lua/<appId>.lua
 *   /manifests/<depotId>_<manifest>.manifest   (depot -> app via DEPOT_OWNER)
 *   /online/<appId>/...
 */
function appIdForFile(p, { isLua, isManifest, isOnline }) {
  if (isLua) {
    const name = path.posix.basename(p).replace(/\.lua$/i, '');
    return /^\d+$/.test(name) ? name : null;
  }
  if (isOnline) {
    const seg = p.split('/')[2] || '';
    return /^\d+$/.test(seg) ? seg : null;
  }
  if (isManifest) {
    const depotId = (path.posix.basename(p).split('_')[0] || '');
    return DEPOT_OWNER.get(depotId) ?? null;
  }
  return null;
}

function fileBelongsToApp(p, appId, kinds) {
  const owner = appIdForFile(p, kinds);
  if (owner === null) return false;
  if (owner instanceof Set) return owner.has(String(appId));
  return String(owner) === String(appId);
}

// Exclusive-tier "Дополнение" addon files live in storage/exclusive/<appId>/
// now, not storage/Online/<appId>/ (moved so MAX-only addon content isn't
// mixed in with the regular online-fix files other tiers get) — the client
// still requests /storage/Online/<appId>/... unchanged (steam_engine.rs's
// install_online_files hardcodes that URL), so this rewrites the path
// express.static resolves against, after fileGate has already authorized
// the request. Only touches exclusive appIds; everything else keeps
// serving from Online/ exactly as before.
function rewriteOnlineUrlForExclusive(req, isOnline, appId) {
  if (isOnline && EXCLUSIVE_IDS.has(String(appId))) {
    req.url = req.url.replace(/^\/online\//i, '/exclusive/');
  }
}

function fileGate(req, res, next) {
  const p = normalizedPath(req);
  if (p === null) return res.status(400).json({ error: 'Malformed path' });

  const isLua      = p.startsWith('/lua/');
  const isManifest = p.startsWith('/manifests/');
  const isOnline   = p.startsWith('/online/');
  // Default-deny: anything that isn't an explicitly public file needs auth.
  // The old default was `next()` (open), so every new directory added under
  // STORAGE_DIR silently became world-readable.
  if (!isLua && !isManifest && !isOnline) {
    if (PUBLIC_STORAGE_PREFIXES.some(prefix => p.startsWith(prefix))) return next();
    const user = requireAuth(req, res);
    if (!user) return;
    if (!deviceMatches(req)) return res.status(403).json({ error: 'Device mismatch' });
    return next();
  }

  const dtRaw = req.query.dt;
  if (dtRaw) {
    let parsed;
    try { parsed = JSON.parse(Buffer.from(dtRaw, 'base64url').toString()); }
    catch { return res.status(401).json({ error: 'Invalid download token' }); }

    const { appId, exp, nonce, email, sig } = parsed;
    if (!appId || !exp || !nonce || !email || !sig)
      return res.status(401).json({ error: 'Malformed download token' });

    const payload  = `${appId}:${exp}:${nonce}:${email}`;
    const expected = crypto.createHmac('sha256', DOWNLOAD_TOKEN_KEY).update(payload).digest('hex');
    const sigBuf   = Buffer.from(sig,      'hex');
    const expBuf   = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf))
      return res.status(401).json({ error: 'Invalid download token signature' });

    if (Math.floor(Date.now() / 1000) > exp)
      return res.status(401).json({ error: 'Download token expired' });

    if (db.isDownloadTokenUsed(nonce))
      return res.status(401).json({ error: 'Download token already used' });

    if (!fileBelongsToApp(p, appId, { isLua, isManifest, isOnline }))
      return res.status(403).json({ error: 'Token appId mismatch' });

    const user = db.getUserByEmail(normEmail(email));
    if (!user || !userCanDownloadApp(user, appId))
      return res.status(403).json({ error: 'Insufficient tier for this game' });

    // Burn the nonce only once the request is actually going to be served —
    // marking it earlier meant a mismatched/forbidden request consumed the
    // user's single-use token and forced them to re-request one.
    db.markDownloadTokenUsed(nonce, Date.now() + 10 * 60 * 1000);

    rewriteOnlineUrlForExclusive(req, isOnline, appId);
    return next();
  }

  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });

  const appId = appIdForFile(p, { isLua, isManifest, isOnline });
  if (appId === null)
    return res.status(403).json({ error: 'Unknown file' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier for this game' });
  rewriteOnlineUrlForExclusive(req, isOnline, appId);
  return next();
}

app.use('/storage',  fileGate, express.static(storagePath, staticOptions));
app.use('/files',    fileGate, express.static(storagePath, staticOptions));
app.use('/download', fileGate, express.static(storagePath, staticOptions));

app.get('/api/latest-version', (_req, res) => {
  const manifestPath = path.join(__dirname, 'update-manifest.json');
  if (!fs.existsSync(manifestPath))
    return res.status(404).json({ error: 'No update manifest' });
  try {
    res.json(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  } catch {
    res.status(500).json({ error: 'Failed to read manifest' });
  }
});

app.post('/api/admin/update-manifest', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { version, notes, url, mandatory, pub_date, signature } = req.body;
  if (!version || !url)
    return res.status(400).json({ error: 'version and url required' });
  if (!/^https:\/\//i.test(url))
    return res.status(400).json({ error: 'update url must be https' });
  const manifest = {
    version,
    notes: notes || '',
    url,
    mandatory: !!mandatory,
    // pub_date/signature are needed by /updater (the launcher's in-app
    // updater — see tauri-plugin-updater), not by /api/latest-version (the
    // website's download page) — kept optional here so posting a manifest
    // without them still updates the website's "latest version" fine.
    pub_date: pub_date || new Date().toISOString(),
    signature: signature || '',
  };
  const manifestPath = path.join(__dirname, 'update-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`[UPDATE] Манифест обновлён до v${version}`);
  res.json({ success: true, manifest });
});

// Where the actual signed installer built by `tauri build` (with
// TAURI_SIGNING_PRIVATE_KEY set — createUpdaterArtifacts: true in
// tauri.conf.json produces it alongside a .sig) gets uploaded for
// /updater below to point `url` at. Public/ungated like plugin-downloads —
// the installer itself carries the update's actual auth via its signature.
const releasesDir = path.join(__dirname, 'releases');
app.use('/releases', express.static(releasesDir, staticOptions));

// Numeric dotted-version compare (1.2.10 > 1.2.9) — good enough for our own
// self-issued versions, no need for a full semver dependency here.
function isNewerVersion(latest, current) {
  const a = String(latest).split('.').map(Number);
  const b = String(current).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// tauri-plugin-updater's "dynamic update server" contract (see
// NovaLauncher/src-tauri/tauri.conf.json plugins.updater.endpoints):
// 204 when there's nothing newer than :currentVersion, otherwise the flat
// {version, notes, pub_date, url, signature} JSON it expects. :target/:arch
// are unused for now — only a single Windows x86_64 build is published.
app.get('/updater/:target/:arch/:currentVersion', (req, res) => {
  const manifestPath = path.join(__dirname, 'update-manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return res.status(204).send();
  }
  if (!manifest.url || !manifest.signature) return res.status(204).send();
  if (!isNewerVersion(manifest.version, req.params.currentVersion)) return res.status(204).send();
  res.json({
    version: manifest.version,
    notes: manifest.notes || '',
    pub_date: manifest.pub_date || new Date().toISOString(),
    url: manifest.url,
    signature: manifest.signature,
  });
});

// Public endpoint, so the cache it fills must be bounded: without this an
// attacker could walk millions of appIds and grow steamDescCache (and the
// steam_desc_cache table) without limit.
const STEAM_DESC_CACHE_MAX = 20000;
let KNOWN_APP_IDS;

// Recomputes every derived structure above from games.js — called once at
// startup and again by /api/admin/reload-games, so scripts/add-game.mjs's
// edits show up without a pm2 restart (games.js is otherwise require()'d
// once and cached like any other module).
function reloadGameData() {
  delete require.cache[require.resolve('./games')];
  ({ standardGames, uniqueGames, adultGames, exclusiveGames } = require('./games'));
  UNIQUE_IDS = idsOf(uniqueGames);
  ADULT_IDS = idsOf(adultGames);
  EXCLUSIVE_IDS = idsOf(exclusiveGames);
  RENTAL_GAMES = { adult: adultGames, unique: uniqueGames, exclusive: exclusiveGames };
  const depotOwner = new Map();
  for (const g of [...standardGames, ...uniqueGames, ...adultGames, ...exclusiveGames]) {
    for (const d of g.depots || []) {
      const id = String(d.id);
      if (!depotOwner.has(id)) depotOwner.set(id, new Set());
      depotOwner.get(id).add(String(g.id));
    }
  }
  DEPOT_OWNER = depotOwner;
  KNOWN_APP_IDS = new Set([...standardGames, ...uniqueGames, ...adultGames, ...exclusiveGames].map(g => String(g.id)));
}
reloadGameData();

app.get('/api/steam-desc/:appId', async (req, res) => {

  res.set('Cross-Origin-Resource-Policy', 'cross-origin');

  const appId = parseInt(req.params.appId, 10);
  if (!appId || isNaN(appId)) return res.status(400).json({ error: 'invalid appId' });
  // Only games this server actually lists get a live Steam lookup; anything
  // else is answered from cache or with null, never fetched or stored.
  if (!KNOWN_APP_IDS.has(String(appId)) && steamDescCache[appId] === undefined)
    return res.json({ description: null });
  if (Object.keys(steamDescCache).length >= STEAM_DESC_CACHE_MAX && steamDescCache[appId] === undefined)
    return res.json({ description: null });

  if (steamDescCache[appId] !== undefined) {
    return res.json({ description: steamDescCache[appId] });
  }

  try {
    const url = `https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us&l=russian`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(8000),
    });
    const json = await response.json();
    const appData = json[String(appId)] ?? json[appId];
    const desc = (appData?.success && appData.data?.short_description)
      ? appData.data.short_description
      : null;
    steamDescCache[appId] = desc; 
    return res.json({ description: desc });
  } catch {
    steamDescCache[appId] = null;
    return res.json({ description: null });
  }
});

app.get('/plugins/public-key', (_req, res) => {
  if (!signingPublicKey) return res.status(500).json({ error: 'signing key not configured' });
  res.json({ publicKey: Buffer.from(signingPublicKey).toString('base64') });
});

// Public listing for the marketing site (NovaWebsite) and the actual
// installable .zip for its "Скачать" button. Both come from
// Server/plugin-downloads/, written by `npm run package:plugins` in
// NovaLauncher (index.json + <id>.zip per plugin, manifest.json/signature
// already baked in) — prod only ever gets Server + plugin-downloads/
// deployed, never a sibling NovaLauncher checkout, so this must NOT depend
// on scanning a ../NovaLauncher/plugins dir on disk (that's dev-machine-only).
const pluginDownloadsDir = path.join(__dirname, 'plugin-downloads');
app.get('/plugins/list', (_req, res) => {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(pluginDownloadsDir, 'index.json'), 'utf8'));
    res.json(index);
  } catch {
    res.json([]);
  }
});

// Public and ungated, same as /plugins/list — the tier check happens client-side
// in activate_plugin once the plugin is imported and opened in the launcher.
app.use('/plugins/download', express.static(pluginDownloadsDir, staticOptions));

app.post('/plugins/sign', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const m = req.body || {};
  if (!m.id || !m.name || !m.version || !m.entry || !m.requiredTier || !m.contentHash)
    return res.status(400).json({ error: 'incomplete manifest' });
  const manifest = {
    id: m.id, name: m.name, version: m.version, entry: m.entry,
    requiredTier: m.requiredTier, permissions: m.permissions ?? [], contentHash: m.contentHash,
  };
  try {
    const signature = signManifest(canonicalManifest(manifest));
    res.json({ ...manifest, signature });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Bridge for NovaLauncher's own subscription UI: it deals in a lowercase
// license tier via an opaque "license token", while this server's real
// accounts use email+password+hwid (JWT). Accepts the SAME JWT `/api/login`
// issues as the "token" and lowercases the account's tier; STAFF (internal,
// not a public plan) maps to the top public tier instead of its own name.
function mapAccountTierToLicenseTier(tier) {
  if (tier === 'STAFF') return 'max';
  return tier.toLowerCase();
}
app.post('/license/validate', authLimiter, (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.json({ tier: 'free' });
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(400).json({ error: 'invalid or expired token' });
  }
  const user = db.getUserByEmail(decoded.email);
  if (!user) return res.status(400).json({ error: 'unknown account' });
  if (!tokenStillValid(decoded, user)) return res.status(400).json({ error: 'token revoked' });
  res.json({ tier: mapAccountTierToLicenseTier(refreshUserStatus({ ...user }).tier.toUpperCase()) });
});

// Catch-all: any route that throws/rejects without handling it itself lands
// here instead of Express's default handler, which leaks a stack trace +
// file paths to the client whenever NODE_ENV isn't 'production'.
app.use((err, req, res, next) => {
  console.error('[ERROR]', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

// An uncaught exception leaves the process in an undefined state (half-written
// state, locks held, listeners detached) — logging and carrying on can serve
// wrong data or corrupt the DB. Log, then let the process manager restart us.
// NOTE: run this under a supervisor (pm2 / systemd / nssm), otherwise a crash
// stops the service instead of restarting it.
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => console.error('[ERROR] Unhandled:', err));

app.listen(PORT, HOST, () => {
  console.log(`[GRIM] Сервер запущен на ${HOST}:${PORT} | Пользователей: ${db.getAllUsers().length}`);
});
