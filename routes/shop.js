'use strict';
// GGsel shop, key activation, sapphire rentals.
const express = require('express');
const crypto = require('crypto');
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

// ── GGsel (seller.ggsel.com, Digiseller-style API) ───────────────────────────
// GGsel unique code -> reward via GGSEL_GOODS in .env, e.g. {"103260470":{"type":"sapphires","cycles":100}};
// tier cycles are 3-day CYCLE_TIMEs; N units multiply cycles.
const GGSEL_API = 'https://seller.ggsel.com/api_sellers/api';
const GGSEL_CODE_RE = /^[A-Za-z0-9]{8,32}$/;
let ggselToken = null; // { token, exp }

// Every GGsel call here only reads (login, price list, order lookup), so one retry after a timeout or 5xx is safe.
async function ggselFetch(pathAndQuery, init = {}, attempt = 0) {
  const where = pathAndQuery.split('?')[0];
  let r;
  try {
    r = await fetch(`${GGSEL_API}${pathAndQuery}`, {
      ...init,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', locale: 'ru', ...init.headers },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    if (attempt) throw e;
    return ggselFetch(pathAndQuery, init, 1);
  }
  if (r.status === 404) return null;
  if (r.status >= 500 && !attempt) return ggselFetch(pathAndQuery, init, 1);
  if (!r.ok) throw new Error(`GGsel ${where} HTTP ${r.status}`);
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

// GGsel code to synthetic key, or null if not a listed paid purchase.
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
  // Refunded orders (invoice_state 5) keep their code.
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

// Everything the launcher shows as a price or quota; it keeps no copy of these.
const PRICES = {
  tiers: TIER_PRICES,
  sapphire_packs: SAPPHIRE_PACKS,
  limits: { FREE: TIER_LIMITS.FREE, VIP: TIER_LIMITS.VIP, PRO: TIER_LIMITS.PRO, MAX: TIER_LIMITS.MAX },
  referral_rate: REFERRAL_COMMISSION_RATE,
};

// Public price list for the Plans page: GGSEL_GOODS lots with GGsel's RUB/USD prices.
const SHOP_TTL = 60 * 60 * 1000;
const SHOP_RETRY = 2 * 60 * 1000; // after a failed refresh, serve the stale list this long before asking GGsel again
let shopCache = null; // { at, lots }
let shopRefresh = null; // one GGsel request at a time, however many visitors arrive

async function loadShopLots() {
  const goods = JSON.parse(process.env.GGSEL_GOODS || '{}');
  const token = await ggselAuth();
  const r = await ggselFetch(`/seller-goods?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    body: JSON.stringify({ id_seller: Number(process.env.GGSEL_SELLER_ID), rows: 100, page: 1, currency: 'RUB', lang: 'ru-RU', show_hidden: 0 }),
  });
  return ((r && r.rows) || [])
    .filter(row => goods[String(row.id_goods)])
    .map(row => ({
      id: row.id_goods,
      url: `https://ggsel.net/catalog/product/${row.id_goods}`,
      price_rub: Number(row.price_rur),
      price_usd: Number(row.price_usd),
      ...goods[String(row.id_goods)],
    }));
}

// Lot links go through /api/go/:id so the GGsel product ids are not listed in the public JSON.
router.get('/api/go/:id', async (req, res) => {
  try {
    if (!shopCache) {
      shopRefresh ??= loadShopLots().finally(() => { shopRefresh = null; });
      shopCache = { at: Date.now(), lots: await shopRefresh };
    }
  } catch { /* fall through to 404 */ }
  const lot = shopCache?.lots.find(l => String(l.id) === req.params.id);
  if (!lot) return res.status(404).json({ error: 'Not found' });
  res.redirect(302, lot.url);
});

router.get('/api/shop', async (req, res) => {
  const base = `${req.protocol}://${req.get('host')}`;
  const reply = (lots) => res.json({
    lots: lots.map(l => ({ ...l, url: `${base}/api/go/${l.id}` })),
    rentals: RENTAL_PRICES,
    prices: PRICES,
  });
  if (shopCache && Date.now() - shopCache.at < SHOP_TTL) return reply(shopCache.lots);
  try {
    shopRefresh ??= loadShopLots().finally(() => { shopRefresh = null; });
    shopCache = { at: Date.now(), lots: await shopRefresh };
    reply(shopCache.lots);
  } catch (e) {
    console.error('[SHOP]', e.message);
    if (shopCache) {
      shopCache.at = Date.now() - SHOP_TTL + SHOP_RETRY;
      return reply(shopCache.lots);
    }
    res.status(502).json({ error: 'Shop unavailable', rentals: RENTAL_PRICES, prices: PRICES });
  }
});

router.post('/api/activate-key', authLimiter, async (req, res) => {
  let user = requireAuth(req, res, { allowWeb: true });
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
    // Maybe a GGsel code: synthetic single-use key named after the order blocks a second redeem.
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

// Sources with real payment; keys carry price in `rub`.
const PAID_SOURCES = new Set(['ggsel', 'stars', 'crypto', 'skins', 'wallet']);

// Apply a key's reward and referral payout in one transaction (activate-key and pay.js webhooks).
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
    const newTier     = String(key.tier).toUpperCase();
    const duration    = (key.cycles || 1) * CYCLE_TIME;
    const currentRank = TIER_RANK[user.tier] ?? 0;
    const newRank     = TIER_RANK[newTier]   ?? 0;
    // STAFF has no exp_date.
    if (user.tier === 'STAFF')
      return { error: 'STAFF account: tier keys do not apply' };
    const now = Date.now();
    const currentActive = user.exp_date && user.exp_date > now;
    // Lower rank while higher tier runs would downgrade: reject.
    if (newRank < currentRank && currentActive)
      return { error: `Already on a higher tier (${user.tier}) until it expires` };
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
  res.status(410).json({ error: 'Тарифы теперь покупаются за рубли на GGsel — обнови лаунчер' });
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
