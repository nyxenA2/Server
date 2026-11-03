'use strict';
// Price list, key activation, sapphire rentals. Plans are sold by hand through a Discord ticket.
const express = require('express');
const db = require('../db');
const { CYCLE_TIME, TIER_RANK, TIER_LIMITS, TIER_PRICES, TIER_PRICE_30D, SAPPHIRE_PACKS } = require('../lib/config');
const { requireAuth } = require('../lib/auth');
const { authLimiter } = require('../lib/limiters');
const { catalog } = require('../lib/catalog');

const router = express.Router();

// Referral commission: paid purchases by a referred account pay the referrer 55% of price in rubles (payout by hand, this adds the ledger row).
// FunPay packs cost 1 ruble per sapphire; comp keys (source 'admin') never pay.
const REFERRAL_COMMISSION_RATE = 0.55;
// Referrer's flat sapphire bonus on the referred account's first paid purchase.
const REFERRAL_BONUS = 65;

// Everything the launcher shows as a price or quota; it keeps no copy of these.
const PRICES = {
  tiers: TIER_PRICES,
  sapphire_packs: SAPPHIRE_PACKS,
  limits: { FREE: TIER_LIMITS.FREE, VIP: TIER_LIMITS.VIP, PRO: TIER_LIMITS.PRO, MAX: TIER_LIMITS.MAX },
  referral_rate: REFERRAL_COMMISSION_RATE,
};

// Public price list for the Plans and Subscription pages. Buying goes through a Discord ticket (see DiscordBot), so there are no lots.
router.get('/api/shop', (_req, res) => {
  res.json({ rentals: RENTAL_PRICES, prices: PRICES });
});

router.post('/api/activate-key', authLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const raw = req.body.key_code ?? req.body.key ?? null;
  if (!raw || String(raw).trim() === '') {
    return res.status(400).json({ error: 'Missing key_code' });
  }
  const key_code = String(raw).trim().toUpperCase();
  console.log(`[KEY] Активация: "${key_code.slice(0, 4)}…" для ${user.email}`);
  const key = db.getKey(key_code);
  if (!key) return res.status(400).json({ error: 'Key not found in database' });
  const r = redeemKey(user.email, key);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ message: 'Activated', tier: r.saved.tier, sapphires: r.saved.sapphires });
});

// Key sources that carry a real price in `rub` (earn referral commission). Empty until the new payment flow lands.
const PAID_SOURCES = new Set();

// Adds `duration` ms of `newTier` to the user copy (key activation and paid orders). Returns an error string or null.
function applyTier(user, newTier, duration) {
  const currentRank = TIER_RANK[user.tier] ?? 0;
  const newRank     = TIER_RANK[newTier]   ?? 0;
  // STAFF has no exp_date.
  if (user.tier === 'STAFF') return 'STAFF account: tier keys do not apply';
  const now = Date.now();
  const currentActive = user.exp_date && user.exp_date > now;
  // Lower rank while higher tier runs would downgrade: reject.
  if (newRank < currentRank && currentActive)
    return `Already on a higher tier (${user.tier}) until it expires`;
  if (!currentActive) {
    user.exp_date = now + duration;
  } else if (newRank === currentRank) {
    user.exp_date += duration;
  } else {
    // Upgrade converts remaining days at the price ratio.
    const left = user.exp_date - now;
    const rate = (TIER_PRICE_30D[user.tier] ?? 0) / (TIER_PRICE_30D[newTier] ?? Infinity);
    user.exp_date = now + duration + Math.floor(left * rate);
  }
  user.tier = newTier;
  return null;
}

// Apply a key's reward and referral payout in one transaction (activate-key).
// Returns { saved } or { error }.
function redeemKey(email, key) {
  // Re-read: saving an older copy would roll back changes.
  const user = { ...db.getUserByEmail(email) };
  const alreadyUsedByMe = Array.isArray(key.used_by) && key.used_by.includes(user.email);
  const isValid = key.type === 'multi_use' ? !alreadyUsedByMe : !key.used;
  if (!isValid) return { error: 'Key is expired or already used by you' };
  const reward = key.type === 'multi_use' ? key.reward_type : key.type;
  if (reward === 'plus_one') {
    user.extra_activations = (user.extra_activations || 0) + 1;
  } else if (reward === 'tier_upgrade') {
    const error = applyTier(user, String(key.tier).toUpperCase(), (key.cycles || 1) * CYCLE_TIME);
    if (error) return { error };
  } else if (reward === 'reset_cooldown') {
    user.last_cycle_start       = Date.now();
    user.activations_this_cycle = 0;
  } else if (reward === 'sapphires') {
    user.sapphires = (user.sapphires || 0) + (key.cycles || 0);
  } else {
    return { error: `Unknown reward type: ${reward}` };
  }
  key.used_by = [...(key.used_by ?? []), user.email];
  if (key.type !== 'multi_use') key.used = true;

  const paidRub = PAID_SOURCES.has(key.source) ? (key.rub || 0)
    : key.source === 'funpay' && reward === 'sapphires' ? (key.cycles || 0) : 0;
  let payout = null;
  if (paidRub > 0 && user.referred_by) {
    const referrer = db.getUserByReferralCode(user.referred_by);
    const commission = Math.floor(paidRub * REFERRAL_COMMISSION_RATE);
    if (referrer && referrer.email !== user.email && commission > 0) {
      payout = {
        referrer_email: referrer.email,
        referred_email: user.email,
        sapphires: reward === 'sapphires' ? (key.cycles || 0) : 0,
        commission,
        key_code: key.code,
        // 'sapphires:<n>' or 'tier:<TIER>:<days>'.
        item: reward === 'sapphires' ? `sapphires:${key.cycles || 0}` : `tier:${key.tier}:${(key.cycles || 0) * 3}`,
        bonus: db.hasReferralPayoutFor(user.email) ? 0 : REFERRAL_BONUS,
      };
    }
  }

  const saved = db.activateKeyTx(user, key, payout);
  console.log(`[KEY] Успешно для ${user.email}, tier=${user.tier}`);
  return { saved };
}

// Plans sell for real money only; kept for a readable error on old launchers.
router.post('/api/redeem-sapphires', (_req, res) => {
  res.status(410).json({ error: 'Тарифы покупаются через тикет на Discord-сервере — обнови лаунчер' });
});

// Sapphire-paid temporary access, independent of tier/quota (games:install skips confirm-activation).
// Prices follow the section's entry tier. days: 0 = forever (never-expiring rental).
const FOREVER_DAYS = 0;
const FOREVER_AT = 253402300799000; // 9999-12-31
const RENTAL_PRICES = {
  adult:     { 14: 79,  30: 110, [FOREVER_DAYS]: 220 },
  unique:    { 14: 169, 30: 250, [FOREVER_DAYS]: 549 },
  exclusive: { 14: 209, 30: 320, [FOREVER_DAYS]: 999 },
};
const RENTAL_MS = 24 * 60 * 60 * 1000;

router.post('/api/rent-game', authLimiter, (req, res) => {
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
  // Name and section come from the catalog, not the client.
  const game = catalog.RENTAL_GAMES[section].find(g => g.id === gameId);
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

router.get('/api/rentals', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json({ rentals: db.getActiveRentals(user.email) });
});

module.exports = router;
module.exports.redeemKey = redeemKey;
module.exports.applyTier = applyTier;
module.exports.REFERRAL_COMMISSION_RATE = REFERRAL_COMMISSION_RATE;
module.exports.REFERRAL_BONUS = REFERRAL_BONUS;
