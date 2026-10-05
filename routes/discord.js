'use strict';
// Discord support bot: lookup and account linking (x-discord-bot-secret).
const express = require('express');
const db = require('../db');
const { DEBUG_CODES } = require('../lib/config');
const { maskEmail } = require('../lib/util');
const { safeEqual, normEmail, isDiscordBot, discordAccountPayload } = require('../lib/auth');
const { sendMail, generate6 } = require('../lib/mail');
const { discordBotLimiter } = require('../lib/limiters');

const router = express.Router();

// Read-only account lookup for the Discord support bot's /lookup command.
router.get('/api/discord/lookup', discordBotLimiter, (req, res) => {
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
router.post('/api/discord/link-request', discordBotLimiter, async (req, res) => {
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

router.post('/api/discord/link-confirm', discordBotLimiter, (req, res) => {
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

router.get('/api/discord/whoami', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.query.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  const email = db.getEmailByDiscordId(discordId);
  if (!email) return res.status(404).json({ error: 'Not linked' });
  const user = db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not found' });
  res.json(discordAccountPayload(user));
});

// User panel "Рефералы": the linked account's invites and payout ledger —
// same data as /api/referral-history and /api/referral-ledger in the
// launcher, keyed by the linked Discord id.
router.get('/api/discord/referrals', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const email = db.getEmailByDiscordId(String(req.query.discord_id || ''));
  const user = email && db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not linked' });
  res.json({
    referral_code: user.referral_code ?? null,
    referred: db.getReferredUsers(user.referral_code).map((u) => ({
      email_masked: maskEmail(u.email),
      verified: u.email_verified,
    })),
    total_earned: db.getReferralEarnings(user.email),
    total_paid: db.getReferralPaid(user.email),
    payouts: db.getReferralPayouts(user.email, 25).map((r) => ({
      email_masked: maskEmail(r.referred_email),
      sapphires: r.sapphires,
      item: r.item ?? `sapphires:${r.sapphires}`,
      commission: r.commission,
      created_at: new Date(r.created_at).toISOString(),
    })),
  });
});

// ─── Personal cabinets (DiscordBot/lib/cabinet.js) ──────────────────────────
// Where a Discord user's cabinet thread and its pinned card live. Kept per
// Discord user, so it survives an unlink + relink to another account.
router.get('/api/discord/cabinet', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const cab = db.getCabinet(String(req.query.discord_id || ''));
  if (!cab) return res.status(404).json({ error: 'No cabinet' });
  res.json(cab);
});

router.post('/api/discord/cabinet', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  const threadId = String(req.body?.thread_id || '');
  if (!/^\d{5,25}$/.test(discordId) || !/^\d{5,25}$/.test(threadId))
    return res.status(400).json({ error: 'Bad ids' });
  const msgId = req.body?.card_message_id ? String(req.body.card_message_id) : null;
  if (msgId && !/^\d{5,25}$/.test(msgId)) return res.status(400).json({ error: 'Bad ids' });
  db.setCabinet(discordId, threadId, msgId);
  res.json({ success: true });
});

// The bot's poll: pending cabinet events with where to post them; it acks
// what it handled.
router.get('/api/discord/events', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ events: db.getPendingDiscordEvents(50) });
});

router.post('/api/discord/events/ack', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Number.isInteger).slice(0, 200) : [];
  db.ackDiscordEvents(ids);
  res.json({ success: true });
});

// "Сменил ПК" in the cabinet: the linked account frees its hardware binding
// itself, once per 30 days (the Discord link was confirmed by an e-mailed
// code, and logging in on the new machine still needs the password).
const HWID_SELF_RESET_MS = 30 * 24 * 60 * 60 * 1000;
router.post('/api/discord/unbind-hwid', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const email = db.getEmailByDiscordId(String(req.body?.discord_id || ''));
  const user = email && db.getUserByAnyEmail(email);
  if (!user) return res.status(404).json({ error: 'Not linked' });
  if (String(user.hwid).startsWith('unbound:')) return res.json({ success: true, already: true });
  const last = db.getHwidResetAt(user.email);
  if (last && Date.now() - last < HWID_SELF_RESET_MS)
    return res.status(429).json({ error: 'Too soon', next_at: new Date(last + HWID_SELF_RESET_MS).toISOString() });
  db.rebindHwid(user.email, `unbound:${user.email}`);
  db.setHwidResetAt(user.email);
  console.log(`[DISCORD] ${user.email} unbound its hardware (discord:${req.body.discord_id})`);
  res.json({ success: true });
});

router.post('/api/discord/unlink', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  db.deleteDiscordLink(discordId);
  res.json({ success: true });
});

module.exports = router;
