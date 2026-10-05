'use strict';
// Sign-up, login, password reset and e-mail verification.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { loginLocked, noteLoginFail, clearLoginFail, noteCodeFail, clearCodeFail } = db;
const { JWT_SECRET, DEBUG_CODES } = require('../lib/config');
const { tooLong, EMAIL_RE } = require('../lib/util');
const { safeEqual, normEmail, requireAuth, freeHwidForClaim } = require('../lib/auth');
const { sendMail, generate6 } = require('../lib/mail');
const { authLimiter, codeLimiter } = require('../lib/limiters');

const router = express.Router();

router.post('/api/register', authLimiter, async (req, res) => {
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

router.post('/api/login', authLimiter, async (req, res) => {
  const { password, hwid } = req.body;
  const email = normEmail(req.body.email);
  if (tooLong(email, 254) || tooLong(password, 200) || tooLong(hwid, 256))
    return res.status(400).json({ error: 'Field too long' });
  const auth = await authenticateByEmail(email, password);
  if (auth.error === 'locked') return res.status(429).json({ error: 'Too many failed attempts, try later' });
  if (auth.error === 'invalid') return res.status(400).json({ error: 'Wrong data' });
  if (auth.user.hwid !== hwid) {
    // Unverified accounts aren't bound yet, and an admin may have unbound the
    // hardware (Windows reinstall changes MachineGuid): follow the user here.
    const unbound = auth.user.email_verified !== 1 || String(auth.user.hwid).startsWith('unbound:');
    const canRebind = unbound && hwid && !String(hwid).startsWith('unbound:')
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
router.post('/api/web-login', authLimiter, async (req, res) => {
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

router.post('/api/forgot-password', codeLimiter, async (req, res) => {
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

router.post('/api/reset-password', codeLimiter, async (req, res) => {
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

router.post('/api/send-verify-email', codeLimiter, async (req, res) => {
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

router.post('/api/verify-email', codeLimiter, async (req, res) => {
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

module.exports = router;
