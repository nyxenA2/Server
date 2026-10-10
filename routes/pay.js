'use strict';
// Direct payments: stars (Telegram), crypto (@CryptoBot), skins (AssetPay, lib/assetpay.js), wallet (lib/wallet.js).
// A paid webhook redeems the synthetic key PAY:<order id> via shop.js redeemKey.
// .env keys: TELEGRAM_BOT_TOKEN, RUB_PER_STAR, STARS_MARKUP, CRYPTO_PAY_TOKEN,
// CRYPTO_PAY_TESTNET, ASSETPAY_API_KEY, ASSETPAY_API_SECRET, ASSETPAY_STAGING, ASSETPAY_INSTANT, PUBLIC_API_URL.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { TIER_RANK, TIER_PRICES, SAPPHIRE_PACKS, PUBLIC_API } = require('../lib/config');
const { requireAuth, isAdmin, safeEqual } = require('../lib/auth');
const wallet = require('../lib/wallet');
const assetpay = require('../lib/assetpay');
const { authLimiter } = require('../lib/limiters');
const { redeemKey } = require('./shop');

const router = express.Router();
const env = (k) => process.env[k] || '';
const RUB_PER_STAR = () => Number(env('RUB_PER_STAR')) || 1.66;
const STARS_MARKUP = () => Number(env('STARS_MARKUP')) || 1.2;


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
    skins: assetpay.enabled(),
    wallet: wallet.networks(),
  };
}
const methodOn = (method, network) => (method === 'wallet' ? !!methods().wallet[network] : methods()[method] === true);

// Quote lock; later payments still count until WALLET_WATCH_MS.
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

// Underpaid becomes sapphires (1 per ruble), overpaid adds extra sapphires.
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
  // Money is in but redeem failed: keep 'failed' for manual support.
  stmt.finish.run({
    id: order.id, status: errors.length ? 'failed' : 'paid', paid_rub: paidRub,
    error: errors.join('; ') || null, paid_at: Date.now(),
  });
  console.log(`[PAY] ${order.id} ${order.method} ${order.item} ${paidRub}₽ → ${errors.length ? 'FAILED: ' + errors.join('; ') : 'ok'}`);
}

// ── providers ────────────────────────────────────────────────────────────────
async function post(url, headers, body) {
  // One retry on a failed connection only (TypeError: the request never went out); a timeout or HTTP error may have been processed.
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      return await r.json();
    } catch (e) {
      if (attempt || e.name === 'TimeoutError' || !(e instanceof TypeError)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
}
const postJson = (url, body, headers = {}) => post(url, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(body));

async function telegram(method, body) {
  // TELEGRAM_API_BASE: the Cloudflare relay's /tg for hosts where api.telegram.org is blocked.
  const base = (env('TELEGRAM_API_BASE') || 'https://api.telegram.org').replace(/\/$/, '');
  const j = await postJson(`${base}/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`, body);
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}
// Derived from the bot token: no extra .env value.
const telegramSecret = () => crypto.createHash('sha256').update('tg-webhook:' + env('TELEGRAM_BOT_TOKEN')).digest('hex');

async function cryptoPay(method, body) {
  const host = env('CRYPTO_PAY_TESTNET') === '1' ? 'testnet-pay.crypt.bot' : 'pay.crypt.bot';
  const j = await postJson(`https://${host}/api/${method}`, body, { 'Crypto-Pay-API-Token': env('CRYPTO_PAY_TOKEN') });
  if (!j.ok) throw new Error(`Crypto Pay ${method}: ${j.error?.name || JSON.stringify(j.error)}`);
  return j.result;
}

// ── routes ───────────────────────────────────────────────────────────────────
router.get('/api/pay/methods', (_req, res) => {
  res.json({ methods: methods(), rub_per_star: RUB_PER_STAR(), stars_markup: STARS_MARKUP() });
});

router.post('/api/pay/create', authLimiter, async (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  if (user.email_verified !== 1) return res.status(403).json({ error: 'Email not verified' });
  const { item: itemId, method } = req.body;
  const item = itemOf(itemId);
  if (!item) return res.status(400).json({ error: 'Unknown item' });
  const { network } = req.body;
  if (!methodOn(method, network)) return res.status(400).json({ error: 'Payment method unavailable' });
  // Same rule as redeemKey, checked before charging.
  if (item.reward.type === 'tier_upgrade') {
    if (user.tier === 'STAFF') return res.status(400).json({ error: 'STAFF account: tier keys do not apply' });
    const active = user.exp_date && user.exp_date > Date.now();
    if (active && (TIER_RANK[item.reward.tier] ?? 0) < (TIER_RANK[user.tier] ?? 0))
      return res.status(400).json({ error: `Already on a higher tier (${user.tier}) until it expires` });
  }

  const { trade_url: tradeUrl, item_ids: itemIds } = req.body;
  if (method === 'skins' && (!assetpay.TRADE_URL.test(String(tradeUrl)) || !Array.isArray(itemIds) || !itemIds.length || itemIds.length > 100 || itemIds.some((i) => typeof i !== 'string')))
    return res.status(400).json({ error: 'Trade URL and items are required' });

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
      const trade = await assetpay.deposit(user.email, tradeUrl, itemIds, order.id);
      stmt.setRef.run(String(trade.id), order.id);
      const { usdt } = await wallet.rates();
      return res.json({ order_id: order.id, skins: { total_usd: trade.totalPrice, total_rub: Math.floor(trade.totalPrice * usdt), instant: !!trade.isInstant, pre_usd: trade.preCredit ?? null } });
    }
    res.json({ order_id: order.id, url });
  } catch (e) {
    console.error('[PAY] create', method, e.message);
    stmt.finish.run({ id: order.id, status: 'failed', paid_rub: null, error: e.message, paid_at: null });
    if (method === 'skins' && ['ITEM_UNAVAILABLE', 'EXTERNAL_ID_EXISTS', 'TOO_MANY_ACTIVE_TRADES', 'RATE_LIMITED', 'INSTANT_DEPOSITS_DISABLED'].includes(e.code))
      return res.status(e.code === 'ITEM_UNAVAILABLE' ? 400 : 429).json({ error: e.code });
    res.status(502).json({ error: 'Payment provider unavailable, try again later' });
  }
});

// TON: subwallet per order. TRC20: shared address, unique amount.
async function createWalletOrder(res, order, network) {
  const perOrder = network !== 'usdt_trc20';
  try {
    let address = perOrder ? null : wallet.tronAddressNow();
    // 7x watch window: stale orders must not share an amount.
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

// TON paid at 99% of amount; TRC20 matched by exact amount, txid once.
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

// For scripts/ton-wallet.mjs sweep.
router.get('/api/admin/wallet-index', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ last_index: stmt.lastIndex.get().n });
});

// Launcher and website poll this.
router.post('/api/pay/order', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const o = stmt.get.get(String(req.body.id || ''));
  if (!o || o.email !== user.email) return res.status(404).json({ error: 'Order not found' });
  res.json({ status: o.status, item: o.item, paid_rub: o.paid_rub });
});

// Pre-checkout confirm, then redeem.
router.post('/api/pay/telegram/webhook', async (req, res) => {
  if (!env('TELEGRAM_BOT_TOKEN') || !safeEqual(req.get('x-telegram-bot-api-secret-token'), telegramSecret())) return res.status(403).end();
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
        stmt.setRef.run(p.telegram_payment_charge_id, o.id);
        fulfil(o, p.total_amount >= starsFor(o.rub) ? o.rub : 0);
      }
    }
  } catch (e) {
    console.error('[PAY] telegram', e.message);
  }
});

// HMAC-SHA256 of raw body keyed by SHA256(token).
router.post('/api/pay/crypto/webhook', (req, res) => {
  const key = crypto.createHash('sha256').update(env('CRYPTO_PAY_TOKEN')).digest();
  const want = crypto.createHmac('sha256', key).update(req.rawBody || '').digest('hex');
  if (!env('CRYPTO_PAY_TOKEN') || !safeEqual(String(req.get('crypto-pay-api-signature')).toLowerCase(), want)) return res.status(403).end();
  const inv = req.body.payload;
  if (req.body.update_type === 'invoice_paid' && inv?.status === 'paid') {
    const o = stmt.get.get(String(inv.payload || ''));
    if (o && o.method === 'crypto' && o.provider_ref === String(inv.invoice_id)) fulfil(o, o.rub);
  }
  res.json({ ok: true });
});

// Tradable CS2 items with AssetPay's offer prices, shown in RUB.
router.post('/api/pay/skins/inventory', authLimiter, async (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  if (!assetpay.enabled()) return res.status(400).json({ error: 'Payment method unavailable' });
  const tradeUrl = String(req.body.trade_url || '');
  if (!assetpay.TRADE_URL.test(tradeUrl)) return res.status(400).json({ error: 'Bad trade URL' });
  try {
    const [inv, { usdt }] = await Promise.all([assetpay.inventory(user.email, tradeUrl, req.body.refresh === true), wallet.rates()]);
    res.json({
      rate: usdt, instant_usd: inv.collateral,
      items: inv.items.map((i) => ({ ...i, rub: Math.floor(i.price * usdt) })),
    });
  } catch (e) {
    console.error('[PAY] skins inventory', e.message);
    res.status(502).json({ error: 'Payment provider unavailable, try again later' });
  }
});

// Signed callbacks: credit on 'completed' (7-day CS2 hold), or preCredit on 'hold' when instant credit is on.
router.post('/api/pay/skins/webhook', async (req, res) => {
  if (!assetpay.verify(req.get('x-assetpay-signature'), req.rawBody)) return res.status(401).end();
  const t = req.body?.trade;
  if (!t || t.type !== 'deposit') return res.json({ ok: true });
  const o = stmt.get.get(String(t.externalId || '')) || (t.id ? sql.prepare("SELECT * FROM orders WHERE method = 'skins' AND provider_ref = ?").get(String(t.id)) : null);
  if (!o || o.method !== 'skins') {
    console.error('[PAY] skins callback for unknown order', t.id, t.externalId, t.status);
    return res.json({ ok: true });
  }
  try {
    const { usdt } = await wallet.rates();
    if (t.status === 'hold' && t.isInstant && t.preCredit > 0) {
      fulfil(o, t.preCredit * usdt);
    } else if (t.status === 'completed') {
      if (o.status === 'pending') fulfil(o, t.totalPrice * usdt);
      else if (o.status === 'paid' && t.pendingCredit > 0) {
        const extra = Math.floor(t.pendingCredit * usdt);
        const code = `PAY:${o.id}:POST`;
        if (extra > 0 && !db.getKey(code)) redeemKey(o.email, { code, reward_type: null, used: false, used_by: [], source: 'skins', type: 'sapphires', cycles: extra, rub: extra, tier: null });
      }
    } else if (['failed', 'canceled', 'declined'].includes(t.status)) {
      stmt.finish.run({ id: o.id, status: 'failed', paid_rub: null, error: `assetpay: ${t.status}`, paid_at: null });
    } else if (t.status === 'reverted') {
      console.error(`[PAY] REVERTED skins order ${o.id} (${o.email}, ${o.status}): take the reward back by hand`);
      sql.prepare("UPDATE orders SET error = ? WHERE id = ?").run(`assetpay: reverted by ${t.revertedBy || '?'}`, o.id);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('[PAY] skins callback', e.message);
    res.status(500).end(); // AssetPay retries for ~14 h
  }
});

function startPayments() {
  const n = wallet.networks();
  if (n.ton || n.usdt_trc20) setInterval(watchWallets, 20 * 1000);
  registerTelegramWebhook();
}

function registerTelegramWebhook() {
  if (!env('TELEGRAM_BOT_TOKEN')) return;
  telegram('setWebhook', {
    url: `${PUBLIC_API}/api/pay/telegram/webhook`,
    secret_token: telegramSecret(),
    allowed_updates: ['message', 'pre_checkout_query'],
  })
    .then(() => console.log('[PAY] Telegram webhook set'))
    .catch((e) => console.error('[PAY] Telegram webhook:', e.message));
}

module.exports = router;
module.exports.startPayments = startPayments;
module.exports._test = { itemOf, starsFor, watchWallets };
