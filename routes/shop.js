'use strict';
// GGsel shop, key activation, sapphire rentals.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { CYCLE_TIME, TIER_RANK, TIER_PRICE_30D } = require('../lib/config');
const { requireAuth } = require('../lib/auth');
const { authLimiter } = require('../lib/limiters');
const { catalog } = require('../lib/catalog');

const router = express.Router();

// Referral commission: any paid purchase (a GGsel lot or a legacy FunPay
// sapphire pack) by an account with `referred_by` set pays its referrer 55%
// of the price in RUBLES, paid out by hand on the referrer's payout day
// (/api/payout-settings); this only adds the ledger row. GGsel keys carry
// their lot price (`rub`, from GGSEL_GOODS); a FunPay sapphire pack costs
// 1 ruble per sapphire. Comp keys (source 'admin') never pay: no real
// purchase happened.
const REFERRAL_COMMISSION_RATE = 0.55;
// Flat sapphire bonus for the referrer on the referred account's FIRST paid
// purchase (no cap): a verified throwaway inbox costs nothing, a purchase
// does. Mirrors the launcher's ReferralBonusModal.
const REFERRAL_BONUS = 65;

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
    rub: (reward.rub || 0) * qty, // lot price from GGSEL_GOODS, the base of the referral commission
    used: false, used_by: [],
    source: 'ggsel',
  };
}

// Public price list for the launcher's Plans page: every GGSEL_GOODS lot with
// its reward and GGsel's own RUB/USD prices (the USD one is what GGsel really
// charges, so the launcher never does its own currency conversion).
const SHOP_TTL = 60 * 60 * 1000;
let shopCache = null; // { at, lots }
router.get('/api/shop', async (_req, res) => {
  if (shopCache && Date.now() - shopCache.at < SHOP_TTL) return res.json({ lots: shopCache.lots, rentals: RENTAL_PRICES });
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
    res.json({ lots, rentals: RENTAL_PRICES });
  } catch (e) {
    console.error('[SHOP]', e.message);
    if (shopCache) return res.json({ lots: shopCache.lots, rentals: RENTAL_PRICES });
    res.status(502).json({ error: 'Shop unavailable', rentals: RENTAL_PRICES });
  }
});

router.post('/api/activate-key', authLimiter, async (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1)
    return res.status(403).json({ error: 'Email not verified' });
  const raw = req.body.key_code ?? req.body.key ?? null;
  if (!raw || String(raw).trim() === '') {
    return res.status(400).json({ error: 'Missing key_code' });
  }
  const key_code = String(raw).trim().toUpperCase();
  console.log(`[KEY] Активация: "${key_code.slice(0, 4)}…" для ${user.email}`);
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
  const r = redeemKey(user.email, key);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ message: 'Activated', tier: r.saved.tier, sapphires: r.saved.sapphires });
});

// Sources where a real payment happened; their keys carry its price in `rub`.
const PAID_SOURCES = new Set(['ggsel', 'stars', 'crypto', 'skins', 'wallet']);

// Applies a key's reward to the account (and the referral payout) in one
// transaction. Shared by /api/activate-key and the payment webhooks (pay.js),
// which redeem a synthetic single-use key named after their order.
// Returns { saved } or { error }.
function redeemKey(email, key) {
  // Re-read: a GGsel lookup or a webhook can come seconds after the caller
  // read the user, and saving an older copy would roll back what changed meanwhile.
  const user = { ...db.getUserByEmail(email) };
  const alreadyUsedByMe = Array.isArray(key.used_by) && key.used_by.includes(user.email);
  const isValid = key.type === 'multi_use' ? !alreadyUsedByMe : !key.used;
  if (!isValid) return { error: 'Key is expired or already used by you' };
  const reward = key.type === 'multi_use' ? key.reward_type : key.type;
  if (reward === 'plus_one') {
    user.extra_activations = (user.extra_activations || 0) + 1;
  } else if (reward === 'tier_upgrade') {
    const newTier     = String(key.tier).toUpperCase();
    const duration    = (key.cycles || 1) * CYCLE_TIME;
    const currentRank = TIER_RANK[user.tier] ?? 0;
    const newRank     = TIER_RANK[newTier]   ?? 0;
    // STAFF has no exp_date: a key would turn it into an expiring public plan.
    if (user.tier === 'STAFF')
      return { error: 'STAFF account: tier keys do not apply' };
    const now = Date.now();
    const currentActive = user.exp_date && user.exp_date > now;
    // A lower-rank key while a higher tier is still running would silently
    // downgrade the account — reject instead of wasting/misusing the key.
    if (newRank < currentRank && currentActive)
      return { error: `Already on a higher tier (${user.tier}) until it expires` };
    if (!currentActive) {
      user.exp_date = now + duration;
    } else if (newRank === currentRank) {
      user.exp_date += duration;
    } else {
      // Upgrade: the days left on the cheaper tier are converted at the price
      // ratio — extending them 1:1 sold e.g. a year of VIP as a year of MAX.
      const left = user.exp_date - now;
      const rate = (TIER_PRICE_30D[user.tier] ?? 0) / (TIER_PRICE_30D[newTier] ?? Infinity);
      user.exp_date = now + duration + Math.floor(left * rate);
    }
    user.tier = newTier;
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
        // What was bought, formatted by the launcher: 'sapphires:<n>' or 'tier:<TIER>:<days>'.
        item: reward === 'sapphires' ? `sapphires:${key.cycles || 0}` : `tier:${key.tier}:${(key.cycles || 0) * 3}`,
        bonus: db.hasReferralPayoutFor(user.email) ? 0 : REFERRAL_BONUS,
      };
    }
  }

  const saved = db.activateKeyTx(user, key, payout);
  console.log(`[KEY] Успешно для ${user.email}, tier=${user.tier}`);
  return { saved };
}

// Plans are sold only for real money now (GGsel lots, redeemed through
// /api/activate-key). Kept as a route so older launchers get a readable error.
router.post('/api/redeem-sapphires', (_req, res) => {
  res.status(410).json({ error: 'Тарифы теперь покупаются за рубли на GGsel — обнови лаунчер' });
});

// Sapphire-paid temporary access to a gated section, independent of tier and
// activation quota (games:install skips confirm-activation for these — see
// NovaLauncher's engine.rs "games:rent"). Prices mirror the section's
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
  // Name and section come from the real catalog, never the client, so a
  // spoofed section can't rent an exclusive game at the 18+ price.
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
