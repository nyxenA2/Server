'use strict';
// Discord admin panel (x-bot-admin-secret): accounts, promo codes, games, announcements.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const { ROOT } = require('../lib/config');
const { normEmail, isBotAdmin, discordAccountPayload } = require('../lib/auth');
const { botAdminLimiter } = require('../lib/limiters');
const { reloadGamesNow } = require('../lib/catalog');

const router = express.Router();

router.use('/api/bot-admin', botAdminLimiter, (req, res, next) => {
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
    hwid_bound:      !String(user.hwid).startsWith('unbound:'),
    devices:         db.listDevices(user.email).map((d) => d.name || d.id.slice(0, 8)),
    discord_id:      db.getDiscordLinkByEmail(user.email)?.discord_id ?? null,
    rentals:         db.getActiveRentals(user.email).length,
    beta:            db.isBetaTester(user.email),
    referral_earned: db.getReferralEarnings(user.email),
    referral_balance: db.getReferralEarnings(user.email) - db.getReferralPaid(user.email),
  };
}

router.get('/api/bot-admin/user', (req, res) => {
  const user = botAdminUser(req, res);
  if (user) res.json(botAdminCard(user));
});

router.post('/api/bot-admin/user/reset-limits', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json(botAdminCard(db.saveUser({ ...user, activations_this_cycle: 0, last_cycle_start: Date.now() })));
});

router.post('/api/bot-admin/user/revoke', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  res.json(botAdminCard(db.saveUser({ ...user, token_version: (user.token_version ?? 0) + 1 })));
});

// Frees every hardware binding (new PC, Windows reinstall): the old
// MachineGuid one and all launcher devices; the next login adds the PC it
// runs on. Tokens of the removed devices die in tokenStillValid.
router.post('/api/bot-admin/user/unbind-hwid', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  db.clearDevices(user.email);
  res.json(botAdminCard(db.rebindHwid(user.email, `unbound:${user.email}`)));
});

// Beta channel (launcher updates before everyone else). No `enabled` = toggle.
router.post('/api/bot-admin/user/beta', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const on = typeof req.body.enabled === 'boolean' ? req.body.enabled : !db.isBetaTester(user.email);
  db.setBetaTester(user.email, on);
  res.json(botAdminCard(user));
});

router.post('/api/bot-admin/user/sapphires', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const delta = Number(req.body.delta);
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100000)
    return res.status(400).json({ error: 'Количество — целое число, не 0' });
  const sapphires = Math.max(0, (user.sapphires || 0) + delta);
  res.json(botAdminCard(db.saveUser({ ...user, sapphires })));
});

router.post('/api/bot-admin/user/tier', (req, res) => {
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

router.post('/api/bot-admin/user/delete', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const backup = db.deleteUser(user.email);
  if (!backup) return res.status(404).json({ error: 'Пользователь не найден' });
  const dir = path.join(ROOT, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `deleted-user-${user.email.replace(/[^\w@.+-]/g, '_')}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, null, 2));
  res.json({ success: true, email: user.email, backup: path.basename(file) });
});

// Promo code with a random, unguessable code. Sapphire keys made here are
// source 'admin' (comp), so they never pay a referral commission.
router.post('/api/bot-admin/promo', (req, res) => {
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

// Everyone with unpaid referral commission, biggest balance first.
router.get('/api/bot-admin/earners', (_req, res) => {
  const earners = db.getAllUsers().filter((u) => u.referral_code).map((u) => ({
    email: u.email,
    referral_code: u.referral_code,
    referred: db.countReferralUsers(u.referral_code),
    earned: db.getReferralEarnings(u.email),
    balance: db.getReferralEarnings(u.email) - db.getReferralPaid(u.email),
    shared_ip_buyers: new Set(db.getReferralPayouts(u.email).map((r) => r.referred_email).filter((e) => db.sharedIps(u.email, e).length)).size,
  })).filter((u) => u.balance > 0).sort((a, b) => b.balance - a.balance);
  res.json({ earners });
});

function payoutsView(user) {
  const total = db.getReferralEarnings(user.email);
  const paid = db.getReferralPaid(user.email);
  return {
    email: user.email,
    total,
    paid,
    balance: total - paid,
    // shared_ip: the buyer has logged in from an IP this referrer also used —
    // likely the referrer's own second account (55% cashback on itself).
    payouts: db.getReferralPayouts(user.email, 25).map((r) => ({ ...r, shared_ip: db.sharedIps(user.email, r.referred_email).length > 0 })),
    paid_list: db.getReferralPaidList(user.email, 10),
    payout_settings: db.getPayoutSettings(user.email), // full account, admin only
  };
}

router.get('/api/bot-admin/payouts', (req, res) => {
  const user = botAdminUser(req, res);
  if (user) res.json(payoutsView(user));
});

// The admin sent `amount` rubles: logged and taken off the balance (the
// user sees it in the website/launcher payout ledger).
router.post('/api/bot-admin/payouts/mark', (req, res) => {
  const user = botAdminUser(req, res);
  if (!user) return;
  const amount = Number(req.body.amount);
  const balance = db.getReferralEarnings(user.email) - db.getReferralPaid(user.email);
  if (!Number.isInteger(amount) || amount < 1 || amount > balance)
    return res.status(400).json({ error: `Сумма — целое число от 1 до ${balance}` });
  db.addReferralPaid(user.email, amount, req.get('x-bot-admin-actor') || null);
  res.json(payoutsView(user));
});

router.post('/api/bot-admin/games/reload', (_req, res) => {
  try {
    res.json({ success: true, counts: reloadGamesNow() });
  } catch (e) {
    res.status(500).json({ error: `каталог не перечитался: ${e.message}` });
  }
});

router.post('/api/bot-admin/announce', (req, res) => {
  const { title, body } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || title.length > 200)
    return res.status(400).json({ error: 'Заголовок обязателен (до 200 символов)' });
  if (body != null && (typeof body !== 'string' || body.length > 4000))
    return res.status(400).json({ error: 'Текст до 4000 символов' });
  res.json(db.addNotification('post', title.trim(), (body || '').trim()));
});

module.exports = router;
