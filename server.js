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
let standardGames, uniqueGames, adultGames, exclusiveGames, mods;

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
// Express 5 leaves req.body undefined when no parser ran (no JSON body);
// the handlers destructure it, so keep Express 4's empty-object default.
app.use((req, _res, next) => { req.body ??= {}; next(); });

const globalLimiter = rateLimit({ windowMs: 15*60*1000, max: 1000, message: { error: 'Too many requests' } });
const authLimiter   = rateLimit({ windowMs: 10*60*1000, max: 20,   message: { error: 'Too many login attempts' } });

const codeLimiter   = rateLimit({ windowMs: 15*60*1000, max: 8,    message: { error: 'Too many attempts, try later' } });

const profileLimiter = rateLimit({ windowMs: 10*60*1000, max: 30,  message: { error: 'Слишком много изменений профиля, попробуй позже' } });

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
  // Depot manifests map to a Set of owning games (shared depots): allowed if
  // any owner is. String(Set) used to read as an unknown FREE app.
  if (appId instanceof Set) return [...appId].some((id) => userCanDownloadApp(user, id));
  // Effective tier: an expired plan counts as FREE even before something
  // calls refreshUserStatus and saves the downgrade.
  const tier = String(refreshUserStatus({ ...user }).tier).toUpperCase();

  if (tier === 'STAFF') return !EXCLUSIVE_IDS.has(String(appId));
  const userRank = TIER_RANK[tier] ?? 0;
  return userRank >= minRankForApp(appId);
}

const tooLong = (v, n) => typeof v === 'string' && v.length > n;
const EMAIL_RE = /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/;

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
// only read the account (status, profile, history, referrals) and edit its
// cosmetic profile, not spend sapphires or activate keys.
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

app.post('/api/register', authLimiter, async (req, res) => {
  const { password, hwid, referral_code } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !password || !hwid)
    return res.status(400).json({ error: 'Missing fields' });
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256) || tooLong(referral_code, 64))
    return res.status(400).json({ error: 'Field too long' });
  if (!EMAIL_RE.test(email))
    return res.status(400).json({ error: 'Invalid email address' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password too short (min 8)' });
  if (db.getUserByEmail(email))
    return res.status(400).json({ error: 'User exists' });
  if (String(hwid).startsWith('unbound:'))
    return res.status(400).json({ error: 'Invalid hardware id' });
  let resolvedReferral = null;
  if (referral_code?.trim()) {
    const code = referral_code.trim().toUpperCase();
    if (!db.getUserByReferralCode(code))
      return res.status(400).json({ error: 'Invalid referral code' });
    resolvedReferral = code;
  }
  const hashedPassword = await bcrypt.hash(password, 10);
  // After the await: another request may have claimed this hwid meanwhile.
  if (!freeHwidForClaim(hwid, email))
    return res.status(400).json({ error: 'Hardware already registered' });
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
    // Unverified accounts aren't bound yet: follow the user to this machine.
    const canRebind = auth.user.email_verified !== 1 && hwid && !String(hwid).startsWith('unbound:')
      && freeHwidForClaim(hwid, auth.user.email);
    if (!canRebind) {
      if (email) noteLoginFail(email);
      return res.status(403).json({ error: 'Hardware mismatch' });
    }
    db.rebindHwid(auth.user.email, hwid);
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
  // token_version + 1 revokes every token issued before the reset (launcher
  // and web) — the point of resetting a password on a compromised account.
  db.saveUser({ ...fresh, password: hashed, reset_code: null, reset_code_exp: null, token_version: (fresh.token_version ?? 0) + 1 });
  res.json({ success: true });
});

app.post('/api/send-verify-email', codeLimiter, async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { new_email } = req.body;

  const targetEmail = new_email ? String(new_email).trim().toLowerCase() : (user.contact_email || user.email);
  if (tooLong(targetEmail, 254) || !EMAIL_RE.test(targetEmail))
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
  const REFERRAL_BONUS = 100; // mirrors ReferralBonusModal in the launcher's ProfilePage.tsx
  if (wasFirstVerification && user.referred_by) {
    const referrer = db.getUserByReferralCode(user.referred_by);
    // Promoters don't get this flat bonus — they earn a purchase commission
    // instead (activate-key below), tracked in referral_payouts.
    if (referrer && !referrer.is_promoter && db.countReferralUsers(user.referred_by) <= REFERRAL_CAP) {
      db.addSapphires(referrer.email, REFERRAL_BONUS);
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
// referred account redeemed, with the 55% ruble commission this account earned
// from it (paid out manually at month's end — this is just the running
// tally). The referred account's email is half-masked — this is someone
// else's account being surfaced to a third party.
app.get('/api/referral-ledger', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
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
// 100-sapphire bonus paid out) — no money figures, unlike the ledger above.
app.get('/api/referral-history', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const items = db.getReferredUsers(user.referral_code).map((u) => ({
    email_masked: maskEmail(u.email),
    verified: u.email_verified,
  }));
  res.json({ items });
});

// Promoter payout details: bank, phone or card, and the day of the month the
// ruble commission is paid. The day may change once per 90 days (the first
// pick is free). The account number goes back masked; only the admin bot
// (/api/bot-admin/payouts) sees it in full, to actually send the money.
const PAYOUT_BANKS = new Set(['tinkoff', 'sber', 'international', 'mobile']);
const PAYOUT_DAY_LOCK_MS = 90 * 24 * 60 * 60 * 1000;

function luhnOk(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
// 'card' | 'phone' | null. Cards are 16-19 digits with a valid checksum,
// phones are 10-15 digits (an optional leading +).
function payoutAccountKind(raw) {
  const v = String(raw ?? '').replace(/[\s\-()]/g, '');
  if (/^\d{16,19}$/.test(v) && luhnOk(v)) return { kind: 'card', value: v };
  if (/^\+?\d{10,15}$/.test(v)) return { kind: 'phone', value: v };
  return null;
}
function payoutSettingsView(s) {
  if (!s) return null;
  return {
    bank: s.bank,
    account_masked: '•••• ' + s.account.slice(-4),
    account_kind: payoutAccountKind(s.account)?.kind ?? null,
    payout_day: s.payout_day,
    day_change_available_at: new Date(s.day_changed_at + PAYOUT_DAY_LOCK_MS).toISOString(),
  };
}

app.get('/api/payout-settings', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!user.is_promoter) return res.status(403).json({ error: 'Not a promoter account' });
  res.json({ settings: payoutSettingsView(db.getPayoutSettings(user.email)) });
});

// body: { bank, account?, payout_day }. account may be left out to keep the
// saved one (the launcher only has it masked).
app.post('/api/payout-settings', profileLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!user.is_promoter) return res.status(403).json({ error: 'Not a promoter account' });
  const prev = db.getPayoutSettings(user.email);
  const bank = String(req.body?.bank ?? '');
  if (!PAYOUT_BANKS.has(bank)) return res.status(400).json({ error: 'Выбери банк' });
  const day = Number(req.body?.payout_day);
  if (!Number.isInteger(day) || day < 1 || day > 28) return res.status(400).json({ error: 'День выплаты: от 1 до 28' });

  let account = prev?.account ?? null;
  if (req.body?.account != null && String(req.body.account).trim() !== '') {
    const acc = payoutAccountKind(req.body.account);
    if (!acc) return res.status(400).json({ error: 'Укажи номер телефона или карты' });
    account = acc.value;
  }
  if (!account) return res.status(400).json({ error: 'Укажи номер телефона или карты' });
  if (bank === 'mobile' && payoutAccountKind(account)?.kind !== 'phone')
    return res.status(400).json({ error: 'Для пополнения мобильного нужен номер телефона' });

  const now = Date.now();
  let dayChangedAt = prev?.day_changed_at ?? now;
  if (prev && prev.payout_day !== day) {
    if (now - prev.day_changed_at < PAYOUT_DAY_LOCK_MS) {
      const until = new Date(prev.day_changed_at + PAYOUT_DAY_LOCK_MS).toLocaleDateString('ru-RU');
      return res.status(409).json({ error: `День выплаты можно менять раз в 3 месяца — следующий раз с ${until}` });
    }
    dayChangedAt = now;
  }
  const saved = db.savePayoutSettings(user.email, { bank, account, payout_day: day, day_changed_at: dayChangedAt });
  res.json({ settings: payoutSettingsView(saved) });
});

// ── GGsel (seller.ggsel.com, Digiseller-style API) ───────────────────────────
// A buyer gets a unique code after paying; /api/activate-key accepts it and
// maps the purchased product to a reward via GGSEL_GOODS in .env, e.g.
//   GGSEL_GOODS={"103260470":{"type":"sapphires","cycles":100},
//                "123":{"type":"tier_upgrade","tier":"VIP","cycles":10}}
// (same fields as /api/admin/add-key; tier cycles are 3-day CYCLE_TIMEs,
// 10 = 30 days). Buying N units multiplies cycles by N.
const GGSEL_API = 'https://seller.ggsel.com/api_sellers/api';
const GGSEL_CODE_RE = /^[A-Za-z0-9]{8,32}$/;
let ggselToken = null; // { token, exp }

async function ggselFetch(pathAndQuery, init = {}) {
  const r = await fetch(`${GGSEL_API}${pathAndQuery}`, {
    ...init,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', locale: 'ru', ...init.headers },
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GGsel ${pathAndQuery.split('?')[0]} HTTP ${r.status}`);
  return r.json();
}

async function ggselAuth() {
  if (ggselToken && ggselToken.exp - Date.now() > 60 * 60 * 1000) return ggselToken.token;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = crypto.createHash('sha256').update(process.env.GGSEL_API_KEY + timestamp).digest('hex');
  const r = await ggselFetch('/apilogin', {
    method: 'POST',
    body: JSON.stringify({ seller_id: Number(process.env.GGSEL_SELLER_ID), timestamp, sign }),
  });
  if (!r || r.retval !== 0 || !r.token) throw new Error(`GGsel login failed: ${r && (r.desc || r.retval)}`);
  ggselToken = { token: r.token, exp: Date.parse(r.valid_thru) || Date.now() + 2 * 60 * 60 * 1000 };
  return ggselToken.token;
}

// Resolves a GGsel unique code to a synthetic key object, or null when the
// code isn't a paid purchase of a product listed in GGSEL_GOODS.
async function ggselKeyFromUniqueCode(code) {
  if (!process.env.GGSEL_API_KEY || !process.env.GGSEL_SELLER_ID) return null;
  let goods;
  try { goods = JSON.parse(process.env.GGSEL_GOODS || '{}'); } catch { throw new Error('GGSEL_GOODS is not valid JSON'); }
  const token = await ggselAuth();
  const q = `?token=${encodeURIComponent(token)}`;
  const uc = await ggselFetch(`/purchases/unique-code/${encodeURIComponent(code)}${q}`);
  if (!uc || uc.retval !== 0 || !uc.inv) return null;
  const reward = goods[String(uc.id_goods)];
  if (!reward) {
    console.warn(`[GGSEL] Товар ${uc.id_goods} (заказ ${uc.inv}) не описан в GGSEL_GOODS`);
    return null;
  }
  // The unique code alone doesn't prove the order is still paid — a refunded
  // order (invoice_state 5) keeps its code.
  const info = await ggselFetch(`/purchase/info/${uc.inv}${q}`);
  const state = info && info.content && info.content.invoice_state;
  if (state !== 3 && state !== 4) {
    console.warn(`[GGSEL] Заказ ${uc.inv} не оплачен (invoice_state=${state})`);
    return null;
  }
  const qty = Math.max(1, parseInt(uc.cnt_goods, 10) || 1);
  return {
    code: `GGSEL:${uc.inv}`,
    type: reward.type,
    reward_type: null,
    tier: reward.tier ? String(reward.tier).toUpperCase() : null,
    cycles: (reward.cycles || 1) * qty,
    used: false, used_by: [],
    source: 'ggsel',
  };
}

// Public price list for the launcher's Plans page: every GGSEL_GOODS lot with
// its reward and GGsel's own RUB/USD prices (the USD one is what GGsel really
// charges, so the launcher never does its own currency conversion).
const SHOP_TTL = 60 * 60 * 1000;
let shopCache = null; // { at, lots }
app.get('/api/shop', async (_req, res) => {
  if (shopCache && Date.now() - shopCache.at < SHOP_TTL) return res.json({ lots: shopCache.lots });
  try {
    const goods = JSON.parse(process.env.GGSEL_GOODS || '{}');
    const token = await ggselAuth();
    const r = await ggselFetch(`/seller-goods?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      body: JSON.stringify({ id_seller: Number(process.env.GGSEL_SELLER_ID), rows: 100, page: 1, currency: 'RUB', lang: 'ru-RU', show_hidden: 0 }),
    });
    const lots = ((r && r.rows) || [])
      .filter(row => goods[String(row.id_goods)])
      .map(row => ({
        id: row.id_goods,
        url: `https://ggsel.net/catalog/product/${row.id_goods}`,
        price_rub: Number(row.price_rur),
        price_usd: Number(row.price_usd),
        ...goods[String(row.id_goods)],
      }));
    shopCache = { at: Date.now(), lots };
    res.json({ lots });
  } catch (e) {
    console.error('[SHOP]', e.message);
    if (shopCache) return res.json({ lots: shopCache.lots });
    res.status(502).json({ error: 'Shop unavailable' });
  }
});

app.post('/api/activate-key', authLimiter, async (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const raw = req.body.key_code ?? req.body.key ?? null;
  if (!raw || String(raw).trim() === '') {
    return res.status(400).json({ error: 'Missing key_code' });
  }
  const key_code = String(raw).trim().toUpperCase();
  console.log(`[KEY] Активация: "${key_code}" для ${user.email}`);
  let key = db.getKey(key_code);
  if (!key && GGSEL_CODE_RE.test(String(raw).trim())) {
    // Not one of our keys — maybe a GGsel purchase's unique code, entered in
    // the same launcher field. Turned into a synthetic single-use key named
    // after the GGsel order, so the keys table itself blocks a second redeem.
    try {
      key = await ggselKeyFromUniqueCode(String(raw).trim());
    } catch (e) {
      console.error('[GGSEL]', e.message);
      return res.status(502).json({ error: 'GGsel check failed, try again later' });
    }
    if (key && db.getKey(key.code)) return res.status(400).json({ error: 'Key is expired or already used by you' });
  }
  if (!key) return res.status(400).json({ error: 'Key not found in database' });
  const alreadyUsedByMe = Array.isArray(key.used_by) && key.used_by.includes(user.email);
  const isValid = key.type === 'multi_use' ? !alreadyUsedByMe : !key.used;
  if (!isValid) return res.status(400).json({ error: 'Key is expired or already used by you' });
  const reward = key.type === 'multi_use' ? key.reward_type : key.type;
  // Re-read: the GGsel lookup above can take seconds, and saving the copy
  // captured before it would roll back anything that changed meanwhile.
  user = { ...(db.getUserByEmail(user.email) ?? user) };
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
  // see /api/admin/set-promoter) pays the referrer 55% of the code's price
  // in RUBLES (a sapphire pack costs 1 ruble per sapphire, so price = amount)
  // — paid out manually on the promoter's chosen payout day
  // (/api/payout-settings), this just accrues the ledger row. A regular (non-promoter)
  // referrer earns no commission here — they got their flat 100-sapphire cut
  // already, on the referral's email verification. A comp/goodwill sapphire
  // key (source: 'admin') never triggers this either way — no real purchase
  // happened, so there's nothing to pay a cut of. Recorded in
  // referral_payouts so it shows up in that promoter's payout ledger.
  const REFERRAL_COMMISSION_RATE = 0.55;
  let payout = null;
  if (reward === 'sapphires' && (key.source === 'funpay' || key.source === 'ggsel') && user.referred_by) {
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

// Plans are sold only for real money now (GGsel lots, redeemed through
// /api/activate-key). Kept as a route so older launchers get a readable error.
app.post('/api/redeem-sapphires', (_req, res) => {
  res.status(410).json({ error: 'Тарифы теперь покупаются за рубли на GGsel — обнови лаунчер' });
});

// Sapphire-paid temporary access to a gated section, independent of tier and
// activation quota (games:install skips confirm-activation for these — see
// NovaLauncher's ipc_guard.rs "games:rent"). Prices mirror the section's
// entry tier: adult (VIP+) cheapest, exclusive (MAX+) priciest.
// days: 0 = bought forever — stored as a rental that never expires, so every
// existing "expires_at > now" access check covers it with no schema change.
const FOREVER_DAYS = 0;
const FOREVER_AT = 253402300799000; // 9999-12-31
const RENTAL_PRICES = {
  adult:     { 14: 79,  30: 110, [FOREVER_DAYS]: 220 },
  unique:    { 14: 169, 30: 250, [FOREVER_DAYS]: 549 },
  exclusive: { 14: 209, 30: 320, [FOREVER_DAYS]: 999 },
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
  if (existing && existing.expires_at >= FOREVER_AT)
    return res.status(400).json({ error: 'Game already owned forever' });
  const now = Date.now();
  const base = existing && existing.expires_at > now ? existing.expires_at : now;
  const expiresAt = days === FOREVER_DAYS ? FOREVER_AT : base + days * RENTAL_MS;

  user = { ...user, sapphires: user.sapphires - cost };
  const saved = db.rentGameTx(user, gameId, game.name, section, expiresAt);

  console.log(`[RENT] ${saved.email} арендовал ${game.name} (${section}, ${days}д) за ${cost} сапфиров`);
  res.json({ sapphires: saved.sapphires, expires_at: expiresAt, game_id: gameId });
});

app.get('/api/rentals', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json({ rentals: db.getActiveRentals(user.email) });
});

app.get('/api/user-status', (req, res) => {
  let user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  user = freshUser(user);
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

// ── Profile customization ────────────────────────────────────────────────────
// Every field is optional and independently nullable (null = back to default).
// Avatars are uploaded as small data URLs (the launcher downsizes to 256px
// before sending); the magic-byte check makes sure the bytes are really the
// image type the prefix claims, since other clients render them.
const AVATAR_MAX_CHARS = 200_000;
const BANNER_GRADIENTS = 8;
const IMAGE_MAGIC = {
  png: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  jpeg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};

function validateProfileField(field, value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field}: invalid value`);
  switch (field) {
    case 'nickname': {
      const v = value.trim().replace(/\s+/g, ' ');
      if (!/^[\p{L}\p{N}_ .-]{3,20}$/u.test(v)) {
        throw new Error('Ник: 3–20 символов, буквы, цифры, пробел, _ . -');
      }
      return v;
    }
    case 'avatar': {
      if (value.length > AVATAR_MAX_CHARS) throw new Error('Аватар слишком большой');
      const m = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
      if (!m || !IMAGE_MAGIC[m[1]](Buffer.from(m[2], 'base64'))) throw new Error('Аватар: нужен PNG, JPEG или WebP');
      return value;
    }
    case 'banner': {
      const g = value.match(/^gradient:(\d{1,2})$/);
      if (g && Number(g[1]) < BANNER_GRADIENTS) return value;
      if (/^game:\d{1,12}$/.test(value)) return value;
      throw new Error('banner: invalid value');
    }
    case 'accent':
      if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase();
      throw new Error('accent: invalid value');
  }
}

app.get('/api/profile', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json(db.getProfile(user.email));
});

// Avatar bytes by content hash (friend lists link here). The 128-bit hash
// is only handed out to friends; the bytes never change for a given hash.
app.get('/api/avatar/:hash', (req, res) => {
  if (!/^[0-9a-f]{32}$/.test(req.params.hash)) return res.status(404).end();
  const m = db.getAvatarByHash(req.params.hash)?.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.send(Buffer.from(m[2], 'base64'));
});

// Cosmetic only (nickname/avatar/banner/accent), so the website may edit it
// too — same validation and rate limit as the launcher.
app.post('/api/profile', profileLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const next = { ...db.getProfile(user.email) };
  try {
    for (const field of ['nickname', 'avatar', 'banner', 'accent']) {
      if (req.body && field in req.body) next[field] = validateProfileField(field, req.body[field]);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (next.nickname && db.isNicknameTaken(next.nickname, user.email)) {
    return res.status(409).json({ error: 'Этот ник уже занят' });
  }
  res.json(db.saveProfile(user.email, next));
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
    try { db.recordUserActivation(user.email, game_id, game_name); } catch {}
  }
  res.json({ success: true });
});

// Launcher → server mirror of the local library (nova_installed_games), so
// the website profile shows the same games the launcher does — including
// ones activated before per-account history existed. Launcher token only;
// names come from the catalog, never from the client, and unknown ids drop.
app.post('/api/sync-library', profileLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const ids = req.body?.game_ids;
  if (!Array.isArray(ids) || ids.length > 1000) return res.status(400).json({ error: 'game_ids must be an array (max 1000)' });
  const seen = new Set();
  const games = [];
  for (const raw of ids) {
    const id = String(raw);
    if (seen.has(id) || !GAME_NAMES.has(id)) continue;
    seen.add(id);
    games.push({ id, name: GAME_NAMES.get(id) });
  }
  db.syncUserLibrary(user.email, games);
  res.json({ synced: games.length });
});

// The caller's own activation history, newest first — read-only, so the web
// profile may use it.
app.get('/api/my-activations', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json({
    items: db.getUserActivations(user.email).map((r) => ({
      game_id: r.game_id,
      game_name: r.game_name,
      activated_at: new Date(r.activated_at).toISOString(),
    })),
  });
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

// Flips an account between a regular referrer (flat 100-sapphire signup
// bonus, no purchase commission) and a promoter (55% ruble purchase commission,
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
    res.json({ success: true, counts: reloadGamesNow() });
  } catch (e) {
    res.status(500).json({ error: `Failed to reload games.js: ${e.message}` });
  }
});

function reloadGamesNow() {
  reloadGameData();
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
  return counts;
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
    is_promoter:      !!user.is_promoter,
    login_streak:     user.login_streak ?? 0,
  };
}

// All Discord-bot traffic (AI tickets, user panel, /lookup) comes from one IP,
// so it can't share adminLimiter's 60/15min. Still secret-guarded per route.
const discordBotLimiter = rateLimit({ windowMs: 15*60*1000, max: 1500, message: { error: 'Too many bot requests' } });

// Read-only account lookup for the Discord support bot's /lookup command.
app.get('/api/discord/lookup', discordBotLimiter, (req, res) => {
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
app.post('/api/discord/link-request', discordBotLimiter, async (req, res) => {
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

app.post('/api/discord/link-confirm', discordBotLimiter, (req, res) => {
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

app.get('/api/discord/whoami', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.query.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  const email = db.getEmailByDiscordId(discordId);
  if (!email) return res.status(404).json({ error: 'Not linked' });
  const user = db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not found' });
  res.json(discordAccountPayload(user));
});

// User panel "Рефералы": the linked account's own referral history, or its
// payout ledger for a promoter — same data as /api/referral-history and
// /api/referral-ledger in the launcher, keyed by the linked Discord id.
app.get('/api/discord/referrals', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const email = db.getEmailByDiscordId(String(req.query.discord_id || ''));
  const user = email && db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not linked' });
  const base = { is_promoter: !!user.is_promoter, referral_code: user.referral_code ?? null };
  if (user.is_promoter) {
    return res.json({
      ...base,
      total_earned: db.getReferralEarnings(user.email),
      payouts: db.getReferralPayouts(user.email, 25).map((r) => ({
        email_masked: maskEmail(r.referred_email),
        sapphires: r.sapphires,
        commission: r.commission,
        created_at: new Date(r.created_at).toISOString(),
      })),
    });
  }
  res.json({
    ...base,
    referred: db.getReferredUsers(user.referral_code).map((u) => ({
      email_masked: maskEmail(u.email),
      verified: u.email_verified,
    })),
  });
});

app.post('/api/discord/unlink', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  db.deleteDiscordLink(discordId);
  res.json({ success: true });
});

// ─── Discord admin panel (DiscordBot/lib/adminPanel.js) ─────────────────────
// Its own credential, BOT_ADMIN_SECRET — neither ADMIN_SECRET nor the
// read-only DISCORD_BOT_SECRET. It unlocks only the account/promo/games
// actions below: never /plugins/sign or the updater manifest, so a leaked bot
// token can't ship code to launchers. The bot restricts the panel to an
// allowlist of Discord ids and passes the acting admin in x-bot-admin-actor.
function isBotAdmin(req) {
  const expected = process.env.BOT_ADMIN_SECRET;
  if (!expected || expected.length < 32) return false;
  return safeEqual(req.get('x-bot-admin-secret'), expected);
}
const botAdminLimiter = rateLimit({ windowMs: 15*60*1000, max: 300, message: { error: 'Too many admin requests' } });
app.use('/api/bot-admin', botAdminLimiter, (req, res, next) => {
  if (!isBotAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  if (req.method !== 'GET') {
    console.log(`[BOT-ADMIN] ${req.path} by discord:${req.get('x-bot-admin-actor') || '?'}`, JSON.stringify(req.body));
  }
  next();
});

function botAdminUser(req, res) {
  const email = normEmail(req.body?.email ?? req.query.email);
  if (!email) { res.status(400).json({ error: 'Missing email' }); return null; }
  const user = db.getUserByAnyEmail(email);
  if (!user) { res.status(404).json({ error: 'Пользователь не найден' }); return null; }
  return user;
}

function botAdminCard(user) {
  return {
    ...discordAccountPayload(user),
    referred_by:     user.referred_by ?? null,
    discord_id:      db.getDiscordLinkByEmail(user.email)?.discord_id ?? null,
    rentals:         db.getActiveRentals(user.email).length,
    promoter_earned: user.is_promoter ? db.getReferralEarnings(user.email) : null,
  };
}

app.get('/api/bot-admin/user', (req, res) => {
  const user = botAdminUser(req, res);
  if (user) res.json(botAdminCard(user));
});

app.post('/api/bot-admin/user/reset-limits', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json(botAdminCard(db.saveUser({ ...user, activations_this_cycle: 0, last_cycle_start: Date.now() })));
});

app.post('/api/bot-admin/user/revoke', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json(botAdminCard(db.saveUser({ ...user, token_version: (user.token_version ?? 0) + 1 })));
});

app.post('/api/bot-admin/user/sapphires', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const delta = Number(req.body.delta);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100000)
    return res.status(400).json({ error: 'Количество — целое число, не 0' });
  const sapphires = Math.max(0, (user.sapphires || 0) + delta);
  res.json(botAdminCard(db.saveUser({ ...user, sapphires })));
});

app.post('/api/bot-admin/user/tier', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const tier = String(req.body.tier || '').toUpperCase();
  const days = Number(req.body.days);
  if (!['FREE', 'VIP', 'PRO', 'MAX'].includes(tier))
    return res.status(400).json({ error: 'Тариф: FREE, VIP, PRO или MAX' });
  if (tier !== 'FREE' && (!Number.isInteger(days) || days < 1 || days > 3650))
    return res.status(400).json({ error: 'Дней: от 1 до 3650' });
  const exp_date = tier === 'FREE' ? null : Date.now() + days * 24 * 60 * 60 * 1000;
  res.json(botAdminCard(db.saveUser({ ...user, tier, exp_date })));
});

app.post('/api/bot-admin/user/promoter', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json(botAdminCard(db.saveUser({ ...user, is_promoter: req.body.value ? 1 : 0 })));
});

app.post('/api/bot-admin/user/delete', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const backup = db.deleteUser(user.email);
  if (!backup) return res.status(404).json({ error: 'Пользователь не найден' });
  const dir = path.join(__dirname, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `deleted-user-${user.email.replace(/[^\w@.+-]/g, '_')}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, null, 2));
  res.json({ success: true, email: user.email, backup: path.basename(file) });
});

// Promo code with a random, unguessable code. Sapphire keys made here are
// source 'admin' (comp), so they never pay a promoter commission.
app.post('/api/bot-admin/promo', (req, res) => {
  const { reward, tier, amount, multi } = req.body || {};
  const n = Number(amount);
  let keyFields;
  if (reward === 'tier_upgrade') {
    const t = String(tier || '').toUpperCase();
    if (!['VIP', 'PRO', 'MAX'].includes(t)) return res.status(400).json({ error: 'Тариф: VIP, PRO или MAX' });
    if (!Number.isInteger(n) || n < 1 || n > 1000) return res.status(400).json({ error: 'Циклов (по 3 дня): от 1 до 1000' });
    keyFields = { tier: t, cycles: n };
  } else if (reward === 'sapphires') {
    if (!Number.isInteger(n) || n < 1 || n > 100000) return res.status(400).json({ error: 'Сапфиров: от 1 до 100000' });
    keyFields = { tier: null, cycles: n };
  } else if (reward === 'plus_one' || reward === 'reset_cooldown') {
    keyFields = { tier: null, cycles: 1 };
  } else {
    return res.status(400).json({ error: 'Неизвестный тип награды' });
  }
  const keyObj = {
    code: `NOVA-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    type: multi ? 'multi_use' : reward,
    reward_type: multi ? reward : null,
    ...keyFields,
    used: false, used_by: [],
    source: 'admin',
  };
  db.saveKey(keyObj);
  res.json({ success: true, key: keyObj });
});

app.get('/api/bot-admin/promoters', (_req, res) => {
  const promoters = db.getAllUsers().filter((u) => u.is_promoter).map((u) => ({
    email: u.email,
    referral_code: u.referral_code ?? null,
    referred: db.countReferralUsers(u.referral_code),
    earned: db.getReferralEarnings(u.email),
  }));
  res.json({ promoters });
});

app.get('/api/bot-admin/payouts', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json({
    email: user.email,
    total: db.getReferralEarnings(user.email),
    payouts: db.getReferralPayouts(user.email, 25),
    payout_settings: db.getPayoutSettings(user.email), // full account, admin only
  });
});

app.post('/api/bot-admin/games/reload', (_req, res) => {
  try {
    res.json({ success: true, counts: reloadGamesNow() });
  } catch (e) {
    res.status(500).json({ error: `games.js не перечитался: ${e.message}` });
  }
});

app.post('/api/bot-admin/announce', (req, res) => {
  const { title, body } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || title.length > 200)
    return res.status(400).json({ error: 'Заголовок обязателен (до 200 символов)' });
  if (body != null && (typeof body !== 'string' || body.length > 4000))
    return res.status(400).json({ error: 'Текст до 4000 символов' });
  res.json(db.addNotification('post', title.trim(), (body || '').trim()));
});

// Загружаем уже известные описания из SQLite сразу при старте — без этого
// steamDescCache был бы пустым после каждого деплоя/перезапуска, и все игры
// показывали бы "NO DESCRIPTION AVAILABLE" до тех пор, пока не закончится
// последовательный прогрев fetchSteamDescsBatch (350мс на игру, может занимать
// много минут на большом каталоге).
const steamDescCache = db.getAllSteamDescs();
let steamDescCount = Object.keys(steamDescCache).length;
function cacheSteamDesc(id, desc) {
  if (steamDescCache[id] === undefined) steamDescCount++;
  steamDescCache[id] = desc;
}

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
      cacheSteamDesc(id, (entry.data && entry.data.short_description) ? entry.data.short_description : null);
    } catch (e) {
      cacheSteamDesc(id, null);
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

const withDescs = (games) => games.map((g) => ({ ...g, description: g.description || steamDescCache[g.id] || null }));

app.get('/api/games', (_req, res) => {
  res.json(withDescs(standardGames));
});

// Public showcase for the marketing site — id/name/category only, no
// depots/manifests (those stay server-side). Deliberately excludes
// adultGames: everything else needs no login to browse on the launcher
// either, adult content does.
// Launcher "Моды" page: one card per modded game, details under "Подробнее".
app.get('/api/mods', (_req, res) => {
  res.json({ mods: mods ?? [] });
});

app.get('/api/games-showcase', (_req, res) => {
  const games = [...standardGames, ...uniqueGames, ...exclusiveGames]
    .map(g => ({ id: g.id, name: g.name, category: g.category }));
  res.json(games);
});

app.get('/api/unique-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({
    games:       withDescs(uniqueGames),
    canDownload: ['PRO', 'MAX', 'STAFF'].includes(user.tier),
    userTier:    user.tier,
  });
});

app.get('/api/adult-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({ games: withDescs(adultGames), canDownload: ['VIP', 'PRO', 'MAX', 'STAFF'].includes(user.tier), userTier: user.tier });
});

app.get('/api/exclusive-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({ games: withDescs(exclusiveGames), canDownload: ['MAX'].includes(user.tier), userTier: user.tier });
});

setInterval(() => { db.pruneExpiredDownloadTokens(); db.pruneLoginFails(); }, 5 * 60 * 1000);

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

app.get('/api/online-files/:appId', async (req, res) => {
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
  let entries;
  try {
    entries = await fs.promises.readdir(onlineDir, { recursive: true, withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return res.status(404).json({ error: 'No online files for this game' });
    return res.status(500).json({ error: 'Failed to read online files' });
  }
  const files = entries.filter((e) => !e.isDirectory()).map((e) => path.relative(onlineDir, path.join(e.parentPath, e.name)));
  res.json({ files });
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

// Once fileGate authorized the request, nginx streams the file: X-Accel-Redirect
// to an internal location aliased to STORAGE_DIR (sendfile, Range, no Node
// in the data path). STORAGE_ACCEL_PREFIX names that location, e.g.
// /_nova_storage/; unset (local dev, no nginx) falls back to express.static.
const STORAGE_ACCEL_PREFIX = process.env.STORAGE_ACCEL_PREFIX || '';
const storageStatic = express.static(storagePath, staticOptions);
function serveStorage(req, res, next) {
  if (!STORAGE_ACCEL_PREFIX) return storageStatic(req, res, next);
  // req.path is still percent-encoded and fileGate already rejected '..';
  // rewriteOnlineUrlForExclusive may have changed req.url, which req.path follows.
  res.set('X-Accel-Redirect', STORAGE_ACCEL_PREFIX.replace(/\/$/, '') + req.path);
  res.end();
}
app.use('/storage',  fileGate, serveStorage);
app.use('/files',    fileGate, serveStorage);
app.use('/download', fileGate, serveStorage);

// Read once at boot; /api/admin/update-manifest is the only writer and
// refreshes this copy too, so the launcher's update checks never touch disk.
const manifestPath = path.join(__dirname, 'update-manifest.json');
let updateManifest = null;
try { updateManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch {}

app.get('/api/latest-version', (_req, res) => {
  if (!updateManifest) return res.status(404).json({ error: 'No update manifest' });
  res.json(updateManifest);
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
  const prevVersion = updateManifest?.version ?? null;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  updateManifest = manifest;
  console.log(`[UPDATE] Манифест обновлён до v${version}`);
  // Re-posting the same version (e.g. to fix the signature) must not re-announce it.
  if (prevVersion !== version) {
    db.addNotification('update', `Nova Launcher v${version}`, manifest.notes);
  }
  res.json({ success: true, manifest });
});

app.get('/api/notifications', (_req, res) => {
  res.json(db.listNotifications());
});

app.post('/api/admin/notifications', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { title, body } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || title.length > 200)
    return res.status(400).json({ error: 'title required (≤200 chars)' });
  if (body != null && (typeof body !== 'string' || body.length > 4000))
    return res.status(400).json({ error: 'body must be a string ≤4000 chars' });
  res.json(db.addNotification('post', title.trim(), (body || '').trim()));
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
  const manifest = updateManifest;
  if (!manifest?.url || !manifest.signature) return res.status(204).send();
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
let GAME_NAMES = new Map();

// Recomputes every derived structure above from games.js — called once at
// startup and again by /api/admin/reload-games, so scripts/add-game.mjs's
// edits show up without a pm2 restart (games.js is otherwise require()'d
// once and cached like any other module).
function reloadGameData() {
  delete require.cache[require.resolve('./games')];
  ({ standardGames, uniqueGames, adultGames, exclusiveGames, mods } = require('./games'));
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
  GAME_NAMES = new Map([...standardGames, ...uniqueGames, ...adultGames, ...exclusiveGames].map(g => [String(g.id), g.name]));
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
  if (steamDescCount >= STEAM_DESC_CACHE_MAX && steamDescCache[appId] === undefined)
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
    cacheSteamDesc(appId, desc);
    return res.json({ description: desc });
  } catch {
    cacheSteamDesc(appId, null);
    return res.json({ description: null });
  }
});

// Last step of the website's cover fallback chain. Newer games keep their
// header art under a per-upload hash that can't be guessed from the app id,
// so ask Steam once and redirect the <img> there. Known catalog ids only, so
// this can't be used as an open Steam proxy; in-memory cache is bounded by
// the catalog size.
const steamArtCache = new Map(); // appId -> url | null
app.get('/api/steam-art/:appId', async (req, res) => {
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  const appId = String(parseInt(req.params.appId, 10));
  if (!KNOWN_APP_IDS.has(appId)) return res.status(404).end();
  if (!steamArtCache.has(appId)) {
    let url = null;
    try {
      const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&filters=basic`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(8000),
      });
      const img = (await r.json())?.[appId]?.data?.header_image;
      if (typeof img === 'string' && /^https:\/\/[a-z0-9.-]+\.steamstatic\.com\//.test(img)) url = img;
    } catch {
      return res.status(502).end(); // transient — don't cache
    }
    steamArtCache.set(appId, url);
  }
  const url = steamArtCache.get(appId);
  if (!url) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400');
  res.redirect(302, url);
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
let pluginIndex = { mtimeMs: -1, data: [] };
app.get('/plugins/list', async (_req, res) => {
  const file = path.join(pluginDownloadsDir, 'index.json');
  try {
    const { mtimeMs } = await fs.promises.stat(file);
    if (mtimeMs !== pluginIndex.mtimeMs) {
      pluginIndex = { mtimeMs, data: JSON.parse(await fs.promises.readFile(file, 'utf8')) };
    }
    res.json(pluginIndex.data);
  } catch {
    res.json([]);
  }
});

// Public and ungated, same as /plugins/list — the tier check happens client-side
// in activate_plugin once the plugin is imported and opened in the launcher.
app.use('/plugins/download', express.static(pluginDownloadsDir, staticOptions));

// Loopback only: signing happens against a local `node server.js`
// (sign-plugins.mjs). On the public server a leaked ADMIN_SECRET would
// otherwise mint "trusted" plugins that launchers run elevated.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
app.post('/plugins/sign', adminLimiter, (req, res) => {
  if (!LOOPBACK.has(req.ip) || !isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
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

// Friends, presence, SSE events, co-op invites + UDP relay.
const friends = require('./friends')(app, { db, requireAuth });
// Plan/sapphire/quota changes reach the launcher's account chip as a push.
db.setOnStatusChange((email) => friends.send(email, { type: 'status' }));
db.setOnNotification(() => friends.sendAll({ type: 'notification' }));
// P2P rooms + WebRTC signaling + TURN credentials (rides friends' SSE stream).
require('./rooms')(app, { requireAuth, isDiscordBot, db, friends, gameName: (id) => GAME_NAMES.get(String(id)) });

// Catch-all: any route that throws/rejects without handling it itself lands
// here instead of Express's default handler, which leaks a stack trace +
// file paths to the client whenever NODE_ENV isn't 'production'.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Client mistakes (malformed JSON, body too large) keep their 4xx; the
  // message stays generic either way, never the stack or a path.
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[ERROR]', err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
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
