'use strict';
// Events for the Discord personal cabinets. The VPS can't reach Discord, so the
// bot polls GET /api/discord/events and posts them into the account's cabinet
// thread. Only accounts linked to a Discord user who opened a cabinet queue
// anything; everyone else is skipped here.
const db = require('../db');
const { maskEmail } = require('./util');

function hasCabinet(email) {
  const link = db.getDiscordLinkByEmail(email);
  return !!(link && db.getCabinet(link.discord_id));
}

// kind: 'status' (refresh the card only), 'referral_verified',
// 'referral_purchase', 'payout_sent', 'tier_expiring'. `ref` makes an event
// fire once (a key code, a payout id, an expiry date).
function notify(email, kind, ref, payload = null) {
  if (!email || !hasCabinet(email)) return;
  db.enqueueDiscordEvent(email, kind, ref, payload, kind === 'status');
}

const notifyStatus = (email) => notify(email, 'status', 'status');
const notifyReferralVerified = (referrerEmail, friendEmail, bonus) =>
  notify(referrerEmail, 'referral_verified', friendEmail, { friend: maskEmail(friendEmail), bonus });
const notifyReferralPurchase = (payout) =>
  notify(payout.referrer_email, 'referral_purchase', payout.key_code, {
    friend: maskEmail(payout.referred_email), item: payout.item, commission: payout.commission,
  });
const notifyPayoutSent = (email, id, amount) => notify(email, 'payout_sent', id, { amount });

// Hourly: warn 3 days before a paid tier runs out (once per expiry date).
const WARN_MS = 3 * 24 * 60 * 60 * 1000;
function scanExpiringTiers() {
  const now = Date.now();
  for (const u of db.getAllUsers()) {
    if (u.exp_date && u.exp_date > now && u.exp_date - now <= WARN_MS && u.tier !== 'STAFF') {
      notify(u.email, 'tier_expiring', u.exp_date, { tier: String(u.tier).toUpperCase(), exp: new Date(u.exp_date).toISOString() });
    }
  }
  db.pruneDiscordEvents();
}

function startDiscordEvents() {
  scanExpiringTiers();
  setInterval(scanExpiringTiers, 60 * 60 * 1000).unref();
}

module.exports = { notifyStatus, notifyReferralVerified, notifyReferralPurchase, notifyPayoutSent, startDiscordEvents };
