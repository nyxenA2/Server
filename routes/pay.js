'use strict';
// Direct payments from the launcher's Plans page, next to the GGsel lots:
//   stars  — Telegram Stars, an invoice link from our own bot (Bot API, XTR)
//   crypto — Crypto Pay (@CryptoBot): USDT/TON/BTC, invoice priced in RUB
//   skins  — Skinsback: the buyer trades Steam items, we get their RUB value
//
// Flow: POST /api/pay/create makes an `orders` row and returns the provider's
// payment URL; the provider's webhook marks it paid and redeems a synthetic
// single-use key `PAY:<order id>` through shop.js redeemKey, so the reward,
// the tier-upgrade math and the referral commission are exactly the GGsel ones,
// and the keys table blocks a second redeem of the same order.
//
// .env (a method is offered only when its keys are set):
//   TELEGRAM_BOT_TOKEN=          from @BotFather; webhook is registered on start
//   RUB_PER_STAR=1.66            rubles a buyer pays for one Star (100 Stars = $1.99)
//   STARS_MARKUP=1.2             Stars prices are this much above the ruble price
//                                (covers Telegram's cut: a sapphire is 1.2 ₽ there, not 1 ₽)
//   CRYPTO_PAY_TOKEN=            from @CryptoBot → Crypto Pay → Create App;
//                                set its webhook to <PUBLIC_API_URL>/api/pay/crypto/webhook
//   CRYPTO_PAY_TESTNET=0         1 = testnet-pay.crypt.bot
//   SKINSBACK_SHOP_ID=, SKINSBACK_SECRET=   Skinsback project Client ID / Secret
//   PUBLIC_API_URL=https://api.grimunlocked.cc
//   wallet — own wallets, no processor: see lib/wallet.js for its .env keys.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { TIER_RANK } = require('../lib/config');
const { requireAuth, isAdmin } = require('../lib/auth');
const wallet = require('../lib/wallet');
const { authLimiter } = require('../lib/limiters');
const { redeemKey } = require('./shop');

const router = express.Router();
const env = (k) => process.env[k] || '';
const PUBLIC_API_URL = () => env('PUBLIC_API_URL') || 'https://api.grimunlocked.cc';
const RUB_PER_STAR = () => Number(env('RUB_PER_STAR')) || 1.66;
const STARS_MARKUP = () => Number(env('STARS_MARKUP')) || 1.2;

// Rubles. Mirrors TIER_LOTS in scripts/ggsel-lots.js and PLANS in the launcher's
// SubscriptionPage.tsx. A sapphire costs one ruble, like the GGsel packs.
const TIER_PRICES = {
  VIP: { 30: 159, 90: 405, 180: 716, 360: 1240 },
  PRO: { 30: 299, 90: 762, 180: 1346, 360: 2332 },
  MAX: { 30: 449, 90: 1145, 180: 2021, 360: 3502 },
};
const SAPPHIRE_PACKS = [100, 250, 500];

// 'tier:VIP:30' | 'sapphires:250' -> { rub, reward, title } or null.
function itemOf(id) {
  const [kind, a, b] = String(id).split(':');
  if (kind === 'tier' && TIER_PRICES[a]?.[b]) {
    return { rub: TIER_PRICES[a][b], reward: { type: 'tier_upgrade', tier: a, cycles: Number(b) / 3 }, title: `Nova Launcher ${a} — ${b} days` };
  }
  if (kind === 'sapphires' && SAPPHIRE_PACKS.includes(Number(a))) {
    return { rub: Number(a), reward: { type: 'sapphires', cycles: Number(a) }, title: `${a} Sapphires — Nova Launcher` };
  }
  return null;
}

const starsFor = (rub) => Math.ceil((rub * STARS_MARKUP()) / RUB_PER_STAR());

function methods() {
  return {
    stars: !!env('TELEGRAM_BOT_TOKEN'),
    crypto: !!env('CRYPTO_PAY_TOKEN'),
    skins: !!(env('SKINSBACK_SHOP_ID') && env('SKINSBACK_SECRET')),
    wallet: wallet.networks(),
  };
}
const methodOn = (method, network) => (method === 'wallet' ? !!methods().wallet[network] : methods()[method] === true);

// A wallet order's amount is locked for this long; a payment arriving later is
// still credited, at the locked amount, until WALLET_WATCH_MS.
const WALLET_QUOTE_MS = 60 * 60 * 1000;
const WALLET_WATCH_MS = 24 * 60 * 60 * 1000;
const WALLET_POLL_GAP_MS = Number(env('WALLET_POLL_GAP_MS')) || 1100;

// ── orders ───────────────────────────────────────────────────────────────────
const sql = db.raw;
const stmt = {
  insert: sql.prepare(`INSERT INTO orders (id, email, item, method, rub, status, created_at)
                       VALUES (@id, @email, @item, @method, @rub, 'pending', @created_at)`),
  get: sql.prepare('SELECT * FROM orders WHERE id = ?'),
  setRef: sql.prepare('UPDATE orders SET provider_ref = ? WHERE id = ?'),
  finish: sql.prepare(`UPDATE orders SET status = @status, paid_rub = @paid_rub, error = @error, paid_at = @paid_at
                       WHERE id = @id AND status = 'pending'`),
  insertWallet: sql.prepare(`INSERT INTO orders (id, email, item, method, rub, status, created_at, network, pay_address, pay_units, wallet_index)
                             VALUES (@id, @email, @item, 'wallet', @rub, 'pending', @created_at, @network, @pay_address, @pay_units,
                                     CASE WHEN @per_order THEN (SELECT COALESCE(MAX(wallet_index), 0) + 1 FROM orders) END)`),
  setAddress: sql.prepare('UPDATE orders SET pay_address = ? WHERE id = ?'),
  pendingWallet: sql.prepare(`SELECT * FROM orders WHERE method = 'wallet' AND status = 'pending' AND created_at > ? ORDER BY created_at`),
  takenOn: sql.prepare(`SELECT pay_units FROM orders WHERE method = 'wallet' AND status = 'pending' AND pay_address = ? AND created_at > ?`),
  lastIndex: sql.prepare('SELECT COALESCE(MAX(wallet_index), 0) AS n FROM orders'),
  refUsed: sql.prepare('SELECT 1 FROM orders WHERE method = ? AND provider_ref = ?'),
};

// Redeems a paid order once. `paidRub` is what the provider says arrived:
// Skinsback lets the buyer trade more or less than the price, so less than the
// price becomes sapphires (1 per ruble) and anything above it is added on top.
function fulfil(order, paidRub) {
  if (!order || order.status !== 'pending') return;
  const item = itemOf(order.item);
  const keys = [];
  if (paidRub >= order.rub - 1) {
    keys.push({ code: `PAY:${order.id}`, ...item.reward, rub: order.rub });
    const extra = Math.floor(paidRub - order.rub);
    if (extra > 0) keys.push({ code: `PAY:${order.id}:EXTRA`, type: 'sapphires', cycles: extra, rub: extra });
  } else {
    keys.push({ code: `PAY:${order.id}`, type: 'sapphires', cycles: Math.floor(paidRub), rub: Math.floor(paidRub) });
  }
  const errors = [];
  for (const k of keys) {
    if (db.getKey(k.code)) continue;
    const r = redeemKey(order.email, { reward_type: null, used: false, used_by: [], source: order.method, ...k, tier: k.tier ?? null });
    if (r.error) errors.push(r.error);
  }
  // A redeem can only fail when the account changed since the order was made
  // (e.g. a higher tier bought elsewhere meanwhile): the money is in, so the
  // order is kept as 'failed' for support to settle by hand.
  stmt.finish.run({
    id: order.id, status: errors.length ? 'failed' : 'paid', paid_rub: paidRub,
    error: errors.join('; ') || null, paid_at: Date.now(),
  });
  console.log(`[PAY] ${order.id} ${order.method} ${order.item} ${paidRub}₽ → ${errors.length ? 'FAILED: ' + errors.join('; ') : 'ok'}`);
}

// ── providers ────────────────────────────────────────────────────────────────
async function telegram(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}
// The webhook's secret_token header, derived from the bot token so there's no extra .env value.
const telegramSecret = () => crypto.createHash('sha256').update('tg-webhook:' + env('TELEGRAM_BOT_TOKEN')).digest('hex');

async function cryptoPay(method, body) {
  const host = env('CRYPTO_PAY_TESTNET') === '1' ? 'testnet-pay.crypt.bot' : 'pay.crypt.bot';
  const r = await fetch(`https://${host}/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Crypto-Pay-API-Token': env('CRYPTO_PAY_TOKEN') },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Crypto Pay ${method}: ${j.error?.name || JSON.stringify(j.error)}`);
  return j.result;
}

// Skinsback signature: ksort, "key:value;" for every scalar except sign, HMAC-SHA1 with the secret.
function skinsbackSign(params) {
  const s = Object.keys(params)
    .sort()
    .filter((k) => k !== 'sign' && (params[k] === null || typeof params[k] !== 'object'))
    .map((k) => `${k}:${params[k]};`)
    .join('');
  return crypto.createHmac('sha1', env('SKINSBACK_SECRET')).update(s).digest('hex');
}

async function skinsback(params) {
  const body = { ...params, shopid: env('SKINSBACK_SHOP_ID') };
  body.sign = skinsbackSign(body);
  const r = await fetch('https://skinsback.com/api.php', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (j.status !== 'success') throw new Error(`Skinsback: ${j.error_message || j.error_code || 'error'}`);
  return j;
}

// ── routes ───────────────────────────────────────────────────────────────────
router.get('/api/pay/methods', (_req, res) => {
  res.json({ methods: methods(), rub_per_star: RUB_PER_STAR(), stars_markup: STARS_MARKUP() });
});

router.post('/api/pay/create', authLimiter, async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (user.email_verified !== 1) return res.status(403).json({ error: 'Email not verified' });
  const { item: itemId, method } = req.body;
  const item = itemOf(itemId);
  if (!item) return res.status(400).json({ error: 'Unknown item' });
  const { network } = req.body;
  if (!methodOn(method, network)) return res.status(400).json({ error: 'Payment method unavailable' });
  // Same rule redeemKey enforces, checked before taking money for it.
  if (item.reward.type === 'tier_upgrade') {
    if (user.tier === 'STAFF') return res.status(400).json({ error: 'STAFF account: tier keys do not apply' });
    const active = user.exp_date && user.exp_date > Date.now();
    if (active && (TIER_RANK[item.reward.tier] ?? 0) < (TIER_RANK[user.tier] ?? 0))
      return res.status(400).json({ error: `Already on a higher tier (${user.tier}) until it expires` });
  }

  const order = { id: crypto.randomBytes(12).toString('hex'), email: user.email, item: itemId, method, rub: item.rub, created_at: Date.now() };
  if (method === 'wallet') return createWalletOrder(res, order, network);
  stmt.insert.run(order);
  try {
    let url;
    if (method === 'stars') {
      url = await telegram('createInvoiceLink', {
        title: item.title,
        description: `Nova Launcher · ${user.email}`,
        payload: order.id,
        currency: 'XTR',
        prices: [{ label: item.title, amount: starsFor(item.rub) }],
      });
    } else if (method === 'crypto') {
      const inv = await cryptoPay('createInvoice', {
        currency_type: 'fiat',
        fiat: 'RUB',
        amount: String(item.rub),
        accepted_assets: 'USDT,TON,BTC,ETH,LTC,TRX',
        description: item.title,
        payload: order.id,
        expires_in: 3600,
      });
      stmt.setRef.run(String(inv.invoice_id), order.id);
      url = inv.bot_invoice_url;
    } else {
      const r = await skinsback({
        method: 'create',
        order_id: order.id,
        currency: 'rub',
        min_amount: item.rub,
        result_url: `${PUBLIC_API_URL()}/api/pay/skins/webhook`,
      });
      stmt.setRef.run(String(r.transaction_id), order.id);
      url = r.url;
    }
    res.json({ order_id: order.id, url });
  } catch (e) {
    console.error('[PAY] create', method, e.message);
    stmt.finish.run({ id: order.id, status: 'failed', paid_rub: null, error: e.message, paid_at: null });
    res.status(502).json({ error: 'Payment provider unavailable, try again later' });
  }
});

// Own-wallet order: lock an amount, hand out the address. TON gets a fresh
// subwallet per order; TRC20 shares this week's address, told apart by amount.
async function createWalletOrder(res, order, network) {
  const perOrder = network !== 'usdt_trc20';
  try {
    let address = perOrder ? null : wallet.tronAddressNow();
    // A week, not WALLET_WATCH_MS: a stale unpaid order must not lend its amount
    // to a new one, or its late payment would credit the wrong buyer.
    const taken = perOrder ? new Set() : new Set(stmt.takenOn.all(address, Date.now() - 7 * WALLET_WATCH_MS).map((r) => r.pay_units));
    const units = await wallet.quote(network, order.rub, taken);
    stmt.insertWallet.run({ ...order, network, pay_address: address, pay_units: units, per_order: perOrder ? 1 : 0 });
    if (perOrder) {
      address = wallet.tonAddress(stmt.get.get(order.id).wallet_index);
      stmt.setAddress.run(address, order.id);
    }
    const { asset, decimals } = wallet.NETWORKS[network];
    res.json({
      order_id: order.id,
      wallet: {
        network, asset, address,
        amount: wallet.fmt(units, decimals),
        link: wallet.deeplink(network, address, units),
        expires_at: order.created_at + WALLET_QUOTE_MS,
      },
    });
  } catch (e) {
    console.error('[PAY] wallet create', network, e.message);
    res.status(502).json({ error: 'Crypto rates unavailable, try again later' });
  }
}

// Every 20 s: look at pending wallet orders. A per-order TON address is paid
// once its balance reaches the amount (or, after the quote expires, with
// whatever arrived: less than the price becomes sapphires in fulfil). TRC20
// matches confirmed transfers of the exact unique amount; each txid pays once.
let watching = false;
async function watchWallets() {
  if (watching) return;
  watching = true;
  try {
    const now = Date.now();
    const pending = stmt.pendingWallet.all(now - WALLET_WATCH_MS);
    const trc = new Map(); // address -> orders
    for (const o of pending) {
      if (o.network === 'usdt_trc20') {
        if (!trc.has(o.pay_address)) trc.set(o.pay_address, []);
        trc.get(o.pay_address).push(o);
        continue;
      }
      const got = await wallet.tonReceived(o.network, o.pay_address);
      const want = BigInt(o.pay_units);
      const quoteOver = now - o.created_at > WALLET_QUOTE_MS;
      if (got * 100n >= want * 99n || (quoteOver && got > 0n)) {
        fulfil(o, (o.rub * Number(got)) / Number(want));
      }
      await new Promise((r) => setTimeout(r, WALLET_POLL_GAP_MS)); // toncenter: 1 req/s without a key
    }
    for (const [address, orders] of trc) {
      const txs = await wallet.tronIncoming(address, orders[0].created_at);
      for (const o of orders) {
        const tx = txs.find((t) => t.value === o.pay_units && t.at >= o.created_at && !stmt.refUsed.get('wallet', t.txid));
        if (tx) {
          stmt.setRef.run(tx.txid, o.id);
          fulfil(stmt.get.get(o.id), o.rub);
        }
      }
    }
  } catch (e) {
    console.error('[PAY] wallet watch:', e.message);
  } finally {
    watching = false;
  }
}

// Highest TON subwallet index handed out, for scripts/ton-wallet.mjs sweep.
router.get('/api/admin/wallet-index', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ last_index: stmt.lastIndex.get().n });
});

// The launcher polls this while the payment page is open.
router.post('/api/pay/order', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const o = stmt.get.get(String(req.body.id || ''));
  if (!o || o.email !== user.email) return res.status(404).json({ error: 'Order not found' });
  res.json({ status: o.status, item: o.item, paid_rub: o.paid_rub });
});

// Telegram Bot API updates: confirm the pre-checkout, redeem on successful_payment.
router.post('/api/pay/telegram/webhook', async (req, res) => {
  const got = Buffer.from(req.get('x-telegram-bot-api-secret-token') || '');
  const want = Buffer.from(telegramSecret());
  if (!env('TELEGRAM_BOT_TOKEN') || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(403).end();
  res.json({ ok: true }); // ack first: Telegram retries anything slow
  const u = req.body;
  try {
    if (u.pre_checkout_query) {
      const q = u.pre_checkout_query;
      const o = stmt.get.get(q.invoice_payload);
      const ok = !!o && o.status === 'pending' && q.currency === 'XTR' && q.total_amount === starsFor(o.rub);
      await telegram('answerPreCheckoutQuery', ok
        ? { pre_checkout_query_id: q.id, ok: true }
        : { pre_checkout_query_id: q.id, ok: false, error_message: 'Заказ устарел — создай новый в лаунчере.' });
    }
    const p = u.message?.successful_payment;
    if (p && p.currency === 'XTR') {
      const o = stmt.get.get(p.invoice_payload);
      if (o) {
        db.raw.prepare('UPDATE orders SET provider_ref = ? WHERE id = ?').run(p.telegram_payment_charge_id, o.id);
        // Stars arrive in full or not at all: the paid amount is the order's.
        fulfil(o, p.total_amount >= starsFor(o.rub) ? o.rub : 0);
      }
    }
  } catch (e) {
    console.error('[PAY] telegram', e.message);
  }
});

// Crypto Pay: HMAC-SHA256 of the raw body, keyed with SHA256(token).
router.post('/api/pay/crypto/webhook', (req, res) => {
  const sig = Buffer.from(String(req.get('crypto-pay-api-signature') || ''), 'hex');
  const key = crypto.createHash('sha256').update(env('CRYPTO_PAY_TOKEN')).digest();
  const want = crypto.createHmac('sha256', key).update(req.rawBody || '').digest();
  if (!env('CRYPTO_PAY_TOKEN') || sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return res.status(403).end();
  const inv = req.body.payload;
  if (req.body.update_type === 'invoice_paid' && inv?.status === 'paid') {
    const o = stmt.get.get(String(inv.payload || ''));
    // The invoice is priced in RUB, so a paid one is the order's full price.
    if (o && o.method === 'crypto' && o.provider_ref === String(inv.invoice_id)) fulfil(o, o.rub);
  }
  res.json({ ok: true });
});

// Skinsback result URL (form POST). 'in_hold' waits for 'hold_approved'.
router.post('/api/pay/skins/webhook', express.urlencoded({ extended: true }), (req, res) => {
  const b = req.body;
  const sign = Buffer.from(String(b.sign || ''));
  const want = Buffer.from(skinsbackSign(b));
  if (!env('SKINSBACK_SECRET') || sign.length !== want.length || !crypto.timingSafeEqual(sign, want)) return res.status(403).end();
  const o = stmt.get.get(String(b.order_id || ''));
  if (o && o.method === 'skins') {
    if (b.status === 'success' || b.status === 'hold_approved') {
      const rub = Number(b.amount_in_currencies?.rub ?? (String(b.amount_currency).toLowerCase() === 'rub' ? b.amount : NaN));
      if (Number.isFinite(rub) && rub > 0) fulfil(o, rub);
    } else if (b.status === 'fail' || b.status === 'hold_returned') {
      stmt.finish.run({ id: o.id, status: 'failed', paid_rub: null, error: `skinsback: ${b.status} ${b.reason || ''}`.trim(), paid_at: null });
    }
  }
  res.json({ status: 'success' });
});

// Point the bot's webhook at us on start (idempotent on Telegram's side).
function startPayments() {
  const n = wallet.networks();
  if (n.ton || n.usdt_trc20) setInterval(watchWallets, 20 * 1000);
  registerTelegramWebhook();
}

function registerTelegramWebhook() {
  if (!env('TELEGRAM_BOT_TOKEN')) return;
  telegram('setWebhook', {
    url: `${PUBLIC_API_URL()}/api/pay/telegram/webhook`,
    secret_token: telegramSecret(),
    allowed_updates: ['message', 'pre_checkout_query'],
  })
    .then(() => console.log('[PAY] Telegram webhook set'))
    .catch((e) => console.error('[PAY] Telegram webhook:', e.message));
}

module.exports = router;
module.exports.startPayments = startPayments;
module.exports._test = { itemOf, starsFor, skinsbackSign, watchWallets };
