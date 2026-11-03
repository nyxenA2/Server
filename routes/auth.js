'use strict';
// Sign-up, login, password reset and e-mail verification.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { loginLocked, noteLoginFail, clearLoginFail, noteCodeFail, clearCodeFail } = db;
const { JWT_SECRET, DEBUG_CODES } = require('../lib/config');
const { tooLong, EMAIL_RE, isDisposableEmail, canonEmail } = require('../lib/util');
const {
  safeEqual, normEmail, requireAuth, freeHwidForClaim, codeLocked, noteCodeGuessFail, mailBudget,
  MAX_DEVICES, DEVICE_SECRET_RE, deviceIdOf, deviceName, devicesView, deviceSwapAvailableAt,
} = require('../lib/auth');
const { sendMail, generate6 } = require('../lib/mail');
const { authLimiter, codeLimiter } = require('../lib/limiters');

const router = express.Router();

// Password accounts are being retired for Discord sign-in (routes/discordAuth.js). Sign-up is closed unless ALLOW_PASSWORD_SIGNUP=1 (self-tests);
// the old password routes work until LEGACY_AUTH_UNTIL (ISO date, unset = no deadline yet) so e-mail users can link their Discord.
const legacyUntil = Date.parse(process.env.LEGACY_AUTH_UNTIL || '') || Infinity;
const noSignup = (_req, res, next) => (process.env.ALLOW_PASSWORD_SIGNUP === '1' ? next() : res.status(410).json({ error: 'Регистрация только через Discord' }));
const legacyOnly = (_req, res, next) => (Date.now() < legacyUntil ? next() : res.status(410).json({ error: 'Вход по паролю отключён: используй Discord' }));
const discordOnlyMail = (email) => String(email).toLowerCase().endsWith('@discord.nova');

// Device claims for launchers sending `device_secret` ({} for older ones), or answers the request itself and returns null.
// A new device past the limit must name `replace_device`, once per DEVICE_SWAP_MS.
function deviceClaims(req, res, email) {
  const secret = req.body.device_secret;
  if (secret === undefined) return {};
  if (!DEVICE_SECRET_RE.test(String(secret))) { res.status(400).json({ error: 'Invalid device' }); return null; }
  const did = deviceIdOf(secret);
  const name = deviceName(req.body.device_name);
  if (db.hasDevice(email, did)) { db.touchDevice(email, did, name); return { did }; }
  const devices = db.listDevices(email);
  if (devices.length >= MAX_DEVICES) {
    const swapAt = deviceSwapAvailableAt(email);
    const replace = String(req.body.replace_device ?? '');
    if (!devices.some((d) => d.id === replace)) {
      res.status(409).json({
        error: 'Device limit', max: MAX_DEVICES, devices: devicesView(email),
        swap_available_at: new Date(Math.max(swapAt, Date.now())).toISOString(),
      });
      return null;
    }
    if (swapAt > Date.now()) {
      res.status(429).json({ error: 'Device swap too soon', next_at: new Date(swapAt).toISOString() });
      return null;
    }
    db.removeDevice(email, replace);
    db.setHwidResetAt(email);
  }
  db.addDevice(email, did, name);
  return { did };
}

// One mailbox verifies one account: else a single inbox mints any number of verified accounts, each with its own quota.
// A verified account's mailbox is its contact e-mail, else its login. shortcut: linear scan like signupFields, add a Map past ~100k accounts.
function mailboxTaken(mailbox, exceptEmail) {
  const canon = canonEmail(mailbox);
  return db.getAllUsers().some((u) => u.email !== exceptEmail && u.email_verified === 1 && canonEmail(u.contact_email || u.email) === canon);
}

const canonTaken = (email) => { const c = canonEmail(email); return db.getAllUsers().some((u) => canonEmail(u.email) === c); };

// Accounts made on the website hold this placeholder until the first launcher login binds a PC (see /api/login).
// Clients can't send it: /api/register rejects any 'unbound:' hwid.
const WEB_HWID = 'unbound:web:';
const webOnly = (user) => String(user.hwid).startsWith(WEB_HWID);

// Shared checks for /api/register and /api/web-register; answers the request itself and returns null on a bad field.
function signupFields(req, res, hwid) {
  const { password, referral_code } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !password || !hwid) { res.status(400).json({ error: 'Missing fields' }); return null; }
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256) || tooLong(referral_code, 64)) { res.status(400).json({ error: 'Field too long' }); return null; }
  if (!EMAIL_RE.test(email)) { res.status(400).json({ error: 'Invalid email address' }); return null; }
  if (isDisposableEmail(email)) { res.status(400).json({ error: 'Disposable email' }); return null; }
  if (typeof password !== 'string' || password.length < 8) { res.status(400).json({ error: 'Password too short (min 8)' }); return null; }
  // shortcut: linear scan of the user cache per sign-up, fine below ~100k accounts; add a canonical-email Map after that.
  const canon = canonEmail(email);
  if (db.getUserByEmail(email) || db.getAllUsers().some((u) => canonEmail(u.email) === canon)) { res.status(400).json({ error: 'User exists' }); return null; }
  let referral = null;
  if (referral_code?.trim()) {
    referral = referral_code.trim().toUpperCase();
    if (!db.getUserByReferralCode(referral)) { res.status(400).json({ error: 'Invalid referral code' }); return null; }
  }
  return { email, password, referral };
}

router.post('/api/register', noSignup, authLimiter, async (req, res) => {
  const { hwid } = req.body;
  if (hwid && String(hwid).startsWith('unbound:'))
    return res.status(400).json({ error: 'Invalid hardware id' });
  const f = signupFields(req, res, hwid);
  if (!f) return;
  const { email, password, referral: resolvedReferral } = f;
  const hashedPassword = await bcrypt.hash(password, 10);
  // Re-check after await: a parallel sign-up with a gmail alias or this hwid may have won meanwhile.
  if (canonTaken(email)) return res.status(400).json({ error: 'User exists' });
  if (!freeHwidForClaim(hwid, email))
    return res.status(400).json({ error: 'Hardware already registered' });
  try {
    db.createUser({ email, password: hashedPassword, hwid, referred_by: resolvedReferral });
    db.noteAccountIp(email, req.ip);
  } catch (e) {
    if (e.message === 'EMAIL_EXISTS') return res.status(400).json({ error: 'User exists' });
    if (e.message === 'HWID_EXISTS')  return res.status(400).json({ error: 'Hardware already registered' });
    throw e;
  }
  // New account has no devices; fails only on a bad secret.
  const dev = deviceClaims(req, res, email);
  if (!dev) return;
  // Referral sapphires: friend's 25 on email verify, referrer's bonus on first purchase.
  const token = jwt.sign({ email, ...(dev.did ? { did: dev.did } : { hwid }), tv: 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

// Website sign-up: no PC yet, web-scope token. The PC is bound on the first launcher login, where the
// one-account-per-PC check (freeHwidForClaim) applies as for any unbound account.
router.post('/api/web-register', noSignup, authLimiter, async (req, res) => {
  const email = normEmail(req.body.email);
  const f = signupFields(req, res, email && `${WEB_HWID}${email}`);
  if (!f) return;
  const hashedPassword = await bcrypt.hash(f.password, 10);
  if (canonTaken(f.email)) return res.status(400).json({ error: 'User exists' });
  try {
    db.createUser({ email: f.email, password: hashedPassword, hwid: `${WEB_HWID}${f.email}`, referred_by: f.referral });
    db.noteAccountIp(f.email, req.ip);
  } catch (e) {
    if (e.message === 'EMAIL_EXISTS' || e.message === 'HWID_EXISTS') return res.status(400).json({ error: 'User exists' });
    throw e;
  }
  const token = jwt.sign({ email: f.email, scope: 'web', tv: 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

const DUMMY_HASH = bcrypt.hashSync('nova-timing-pad', 10);

// Shared password auth for /api/login and /api/web-login: lockout, bcrypt, login_fails per email+IP.
async function authenticateByEmail(email, password, ip) {
  const failKey = `${email}|${ip}`;
  // Second counter per e-mail across all IPs: rotating addresses (IPv6) must not give unlimited guesses at one account.
  const anyKey = `${email}|*`;
  if (email && (loginLocked(failKey) || loginLocked(anyKey))) return { error: 'locked' };
  const user = db.getUserByEmail(email);
  // Unknown e-mail still pays for one bcrypt compare: no timing oracle for which addresses exist.
  const hash = user ? user.password : DUMMY_HASH;
  if (!(await bcrypt.compare(String(password ?? ''), hash)) || !user) {
    if (email) { noteLoginFail(failKey); noteLoginFail(anyKey, 40); }
    return { error: 'invalid' };
  }
  clearLoginFail(failKey);
  clearLoginFail(anyKey);
  return { user };
}

// Rest of a launcher login once the account is proven (password or Discord): device claims, PC binding, token.
// Answers the request itself and returns null when refused.
function launcherSession(req, res, user, hwid) {
  const dev = deviceClaims(req, res, user.email);
  if (!dev) return null;
  // The pre-device login (hwid only) would skip the device limit and the one-active-PC rule: once an account has devices, it must use one.
  if (!dev.did && db.listDevices(user.email).length) {
    res.status(403).json({ error: 'Device required' }); return null;
  }
  // Judged from the live user, after the last await: parallel logins all hold the same stale copy from before bcrypt, and only the first may pay.
  const firstPcLogin = webOnly(db.getUserByEmail(user.email));
  if (!dev.did && user.hwid !== hwid) {
    // Unverified or admin-unbound hardware: follow the user.
    const unbound = user.email_verified !== 1 || String(user.hwid).startsWith('unbound:');
    const canRebind = unbound && hwid && !String(hwid).startsWith('unbound:')
      && freeHwidForClaim(hwid, user.email);
    // Right password: not a failed login.
    if (!canRebind) { res.status(403).json({ error: 'Hardware mismatch' }); return null; }
    db.rebindHwid(user.email, hwid);
  }
  // First launcher login of a website account: mark it as having a PC (device logins keep the old hwid)
  // and pay the referral welcome bonus /api/verify-email held back.
  if (firstPcLogin) {
    if (webOnly(db.getUserByEmail(user.email))) db.rebindHwid(user.email, `unbound:${user.email}`);
    const u = db.getUserByEmail(user.email);
    if (u.email_verified === 1 && u.referred_by) db.addSapphires(u.email, 25);
  }
  db.noteAccountIp(user.email, req.ip);
  return jwt.sign({ email: user.email, ...(dev.did ? { did: dev.did } : { hwid }), tv: user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
}

router.post('/api/login', legacyOnly, authLimiter, async (req, res) => {
  const { password, hwid } = req.body;
  const email = normEmail(req.body.email);
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256))
    return res.status(400).json({ error: 'Field too long' });
  const auth = await authenticateByEmail(email, password, req.ip);
  if (auth.error === 'locked') return res.status(429).json({ error: 'Too many failed attempts, try later' });
  if (auth.error === 'invalid') return res.status(400).json({ error: 'Wrong data' });
  const token = launcherSession(req, res, auth.user, hwid);
  if (token) res.json({ token });
});

// Web login, no hwid; token scope 'web' is rejected by requireAuth() except on the status route.
router.post('/api/web-login', legacyOnly, authLimiter, async (req, res) => {
  const { password } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !password) return res.status(400).json({ error: 'Missing fields' });
  if (tooLong(email, 254) || tooLong(password, 200))
    return res.status(400).json({ error: 'Field too long' });
  const auth = await authenticateByEmail(email, password, req.ip);
  if (auth.error === 'locked') return res.status(429).json({ error: 'Too many failed attempts, try later' });
  if (auth.error === 'invalid') return res.status(400).json({ error: 'Wrong data' });
  const token = jwt.sign({ email, scope: 'web', tv: auth.user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
  res.json({ token });
});

router.post('/api/forgot-password', legacyOnly, codeLimiter, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByAnyEmail(email);

  // Same answer either way: the budget must not reveal which e-mails exist.
  if (user && !discordOnlyMail(user.email) && mailBudget(user.email)) {
    const targetEmail = user.contact_email || user.email;
    const code = generate6();
    const exp  = Date.now() + 15 * 60 * 1000;
    db.saveUser({ ...user, reset_code: code, reset_code_exp: exp });
    // Fresh code, fresh 5 tries for it; the hourly account budget (noteCodeGuessFail) is not refilled.
    clearCodeFail(`reset:${user.email}`);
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

router.post('/api/reset-password', legacyOnly, codeLimiter, async (req, res) => {
  const { code, new_password } = req.body;
  const email = normEmail(req.body.email);
  if (!email || !code || !new_password)
    return res.status(400).json({ error: 'Missing fields' });
  if (new_password.length < 8)
    return res.status(400).json({ error: 'Password too short (min 8)' });
  if (tooLong(new_password, 200))
    return res.status(400).json({ error: 'Field too long' });
  // Same lookup as /api/forgot-password (contact email).
  const user = db.getUserByAnyEmail(email);
  if (!user || !user.reset_code)
    return res.status(400).json({ error: 'Reset code not requested' });
  if (codeLocked(user.email)) return res.status(429).json({ error: 'Too many attempts, try later' });
  if (Date.now() > user.reset_code_exp)
    return res.status(400).json({ error: 'Code expired' });
  if (!safeEqual(user.reset_code, String(code).trim())) {
    noteCodeGuessFail(user.email);
    if (noteCodeFail(`reset:${user.email}`) >= 5)
      db.saveUser({ ...user, reset_code: null, reset_code_exp: null });
    return res.status(400).json({ error: 'Invalid code' });
  }
  clearCodeFail(`reset:${user.email}`);
  const hashed = await bcrypt.hash(new_password, 10);
  // Re-read: saveUser writes the whole user, a stale copy would roll back changes.
  const fresh = db.getUserByEmail(user.email) ?? user;
  // token_version + 1 revokes old tokens; device list emptied.
  db.saveUser({ ...fresh, password: hashed, reset_code: null, reset_code_exp: null, token_version: (fresh.token_version ?? 0) + 1 });
  db.clearDevices(fresh.email);
  res.json({ success: true });
});

router.post('/api/send-verify-email', legacyOnly, codeLimiter, async (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const { new_email } = req.body;
  // Changing the contact email from a web token would let a leaked token take over password resets.
  if (new_email && req._jwt.scope === 'web') return res.status(403).json({ error: 'Web session cannot perform this action' });

  const targetEmail = new_email ? String(new_email).trim().toLowerCase() : (user.contact_email || user.email);
  if (tooLong(targetEmail, 254) || !EMAIL_RE.test(targetEmail))
    return res.status(400).json({ error: 'Invalid email address' });
  if (new_email && isDisposableEmail(targetEmail))
    return res.status(400).json({ error: 'Disposable email' });
  if (user.email_verified === 1 && !new_email)
    return res.status(400).json({ error: 'Email already verified' });
  if (mailboxTaken(targetEmail, user.email))
    return res.status(409).json({ error: 'Email already used by another account' });
  if (!mailBudget(user.email)) return res.status(429).json({ error: 'Too many codes, try later' });
  const code = generate6();
  const exp  = Date.now() + 15 * 60 * 1000;
  db.saveUser({ ...user, verify_code: code, verify_code_exp: exp, pending_email: new_email ? targetEmail : user.pending_email });
  clearCodeFail(`verify:${user.email}`);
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

router.post('/api/verify-email', legacyOnly, codeLimiter, async (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing code' });
  if (!user.verify_code)
    return res.status(400).json({ error: 'Verification code not requested' });
  if (codeLocked(user.email)) return res.status(429).json({ error: 'Too many attempts, try later' });
  if (Date.now() > user.verify_code_exp)
    return res.status(400).json({ error: 'Code expired' });
  if (!safeEqual(user.verify_code, String(code).trim())) {
    noteCodeGuessFail(user.email);
    if (noteCodeFail(`verify:${user.email}`) >= 5)
      db.saveUser({ ...user, verify_code: null, verify_code_exp: null });
    return res.status(400).json({ error: 'Invalid code' });
  }
  clearCodeFail(`verify:${user.email}`);
  // Re-checked here: another account may have verified the same mailbox since the code was sent.
  if (mailboxTaken(user.pending_email || user.contact_email || user.email, user.email))
    return res.status(409).json({ error: 'Email already used by another account' });

  const wasFirstVerification = user.email_verified !== 1;
  const updates = { email_verified: 1, verify_code: null, verify_code_exp: null };
  if (user.pending_email) { updates.contact_email = user.pending_email; updates.pending_email = null; }
  db.saveUser({ ...user, ...updates });

  // Welcome bonus 25 sapphires on email verify; referrer waits for first purchase.
  // Website accounts get it on their first launcher login instead, so signups without a PC can't farm it.
  if (wasFirstVerification && user.referred_by && !webOnly(user)) db.addSapphires(user.email, 25);

  res.json({ success: true, contact_email: updates.contact_email || user.contact_email || null });
});

module.exports = Object.assign(router, { launcherSession });
