'use strict';
// Referral codes/history, payout ledger and payout settings.
const express = require('express');
const db = require('../db');
const { maskEmail } = require('../lib/util');
const { requireAuth } = require('../lib/auth');
const { authLimiter, profileLimiter } = require('../lib/limiters');

const router = express.Router();

router.post('/api/create-referral', authLimiter, (req, res) => {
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

// Payout ledger: purchases by referred accounts with the 55% commission (paid manually). Referred email half-masked.
router.get('/api/referral-ledger', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const items = db.getReferralPayouts(user.email).map((r) => ({
    email_masked: maskEmail(r.referred_email),
    sapphires: r.sapphires,
    item: r.item ?? `sapphires:${r.sapphires}`, // rows before 2026-10-05 were sapphire packs only
    commission: r.commission,
    created_at: new Date(r.created_at).toISOString(),
  }));
  const total_earned = db.getReferralEarnings(user.email);
  const total_paid = db.getReferralPaid(user.email);
  const paid = db.getReferralPaidList(user.email, 50).map((p) => ({ amount: p.amount, created_at: new Date(p.created_at).toISOString() }));
  res.json({ items, paid, total_earned, total_paid, balance: total_earned - total_paid });
});

// Invite history: verified email and first purchase.
router.get('/api/referral-history', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const items = db.getReferredUsers(user.referral_code).map((u) => ({
    email_masked: maskEmail(u.email),
    verified: u.email_verified,
    // Referrer's bonus is paid on the first purchase.
    bought: db.hasReferralPayoutFor(u.email),
  }));
  res.json({ items });
});

// Payout details: bank, phone or card, payout day (change once per 90 days). Number returned masked; full only to admin bot.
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
// 'card' (16-19 digits, checksum) | 'phone' (10-15 digits) | null.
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

// Readable from the website; changing is launcher-only (money).
router.get('/api/payout-settings', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json({ settings: payoutSettingsView(db.getPayoutSettings(user.email)) });
});

// body: { bank, account?, payout_day }; omitted account keeps the saved one.
router.post('/api/payout-settings', profileLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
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

module.exports = router;
