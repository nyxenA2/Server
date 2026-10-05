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
  db.clearCodeFail(`discord:${discordId}`);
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
  // 5 wrong tries burn the code: without a cap a 6-digit code could be walked
  // within its 15 minutes, linking someone else's account to your Discord.
  if (!safeEqual(pending.code, code)) {
    if (db.noteCodeFail(`discord:${discordId}`) >= 5) db.deleteLinkCode(discordId);
    return res.status(400).json({ error: 'Invalid code' });
  }
  db.clearCodeFail(`discord:${discordId}`);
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
      bought: db.hasReferralPayoutFor(u.email),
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

router.post('/api/discord/unlink', discordBotLimiter, (req, res) => {
  if (!isDiscordBot(req)) return res.status(403).json({ error: 'Forbidden' });
  const discordId = String(req.body?.discord_id || '');
  if (!discordId) return res.status(400).json({ error: 'Missing discord_id' });
  db.deleteDiscordLink(discordId);
  res.json({ success: true });
});

module.exports = router;
