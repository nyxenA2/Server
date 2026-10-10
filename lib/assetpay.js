'use strict';
// AssetPay merchant API (CS2 skin deposits). Docs: https://assetpay.gg/docs
// .env: ASSETPAY_API_KEY, ASSETPAY_API_SECRET, ASSETPAY_STAGING=1 (staging host), ASSETPAY_INSTANT=1 (instant credit).
const crypto = require('crypto');

const env = (k) => process.env[k] || '';
const base = () => (env('ASSETPAY_STAGING') === '1' ? 'https://api-staging.assetpay.gg' : 'https://api.assetpay.gg');
const enabled = () => !!(env('ASSETPAY_API_KEY') && env('ASSETPAY_API_SECRET'));
const instantOn = () => env('ASSETPAY_INSTANT') === '1';

const TRADE_URL = /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=(\d{1,10})&token=([A-Za-z0-9_-]{8})$/;
const STEAM_ID_BASE = 76561197960265728n;
const steamIdOf = (tradeUrl) => {
  const m = TRADE_URL.exec(tradeUrl);
  return m ? String(STEAM_ID_BASE + BigInt(m[1])) : null;
};

async function call(method, path, { headers = {}, body } = {}) {
  const r = await fetch(base() + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) {
    const e = new Error(`AssetPay ${path}: ${j.error?.key || j.error?.message || r.status}`);
    e.code = j.error?.key || null;
    throw e;
  }
  return j.data;
}

async function clientToken(email, tradeUrl) {
  const d = await call('POST', '/auth/authenticate-client', {
    headers: { 'api-key': env('ASSETPAY_API_KEY') },
    body: { clientSteamId: steamIdOf(tradeUrl), clientTradeUrl: tradeUrl, clientId: crypto.createHash('sha256').update(email).digest('hex').slice(0, 32) },
  });
  return d.token;
}

// Tradable CS2 items AssetPay will take, with the USD offer price.
async function inventory(email, tradeUrl, refresh = false) {
  const token = await clientToken(email, tradeUrl);
  const d = await call('GET', `/client/inventory?game=730&acceptedOnly=true&limit=-1&sort=priceDesc${refresh ? '&refresh=true' : ''}`, { headers: { Authorization: token } });
  const items = (d.inventory || [])
    .filter((i) => i.tradable !== false && i.offer?.accepted !== false && i.offer?.price > 0)
    .map((i) => ({ id: String(i.id), name: i.name, icon: i.iconUrl || null, wear: i.exterior || null, price: Number(i.offer.price) }));
  return { items, collateral: Number(d.collateral) || 0 };
}

// Prices come from AssetPay's own inventory, never from the launcher.
async function deposit(email, tradeUrl, itemIds, externalId) {
  const token = await clientToken(email, tradeUrl);
  const d = await call('GET', '/client/inventory?game=730&acceptedOnly=true&limit=-1', { headers: { Authorization: token } });
  const byId = new Map((d.inventory || []).map((i) => [String(i.id), i]));
  const items = [];
  for (const id of itemIds) {
    const it = byId.get(String(id));
    if (!it || it.tradable === false || !(it.offer?.price > 0)) throw Object.assign(new Error('Item unavailable'), { code: 'ITEM_UNAVAILABLE' });
    items.push({ itemId: String(it.id), price: Number(it.offer.price) });
  }
  const trade = await call('POST', '/client/trading/deposit', {
    headers: { Authorization: token },
    body: { items, game: '730', externalId, ...(instantOn() ? { isInstant: true } : {}) },
  });
  return trade;
}

// Header: t=<ts>,id=<delivery id>,s=<hex>[,s1=<hex, previous secret>]. Signed "<id>.<ts>.<raw body>", HMAC-SHA256.
function verify(header, raw) {
  const p = Object.fromEntries(String(header || '').split(',').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
  if (!p.t || !p.id || !p.s || !enabled()) return false;
  const ts = Number(p.t) > 1e12 ? Number(p.t) : Number(p.t) * 1000; // seconds or ms: the docs don't say
  if (!(Math.abs(Date.now() - ts) <= 5 * 60 * 1000)) return false;
  const want = crypto.createHmac('sha256', env('ASSETPAY_API_SECRET')).update(`${p.id}.${p.t}.`).update(raw || '').digest('hex');
  const eq = (a) => typeof a === 'string' && a.length === want.length && crypto.timingSafeEqual(Buffer.from(a.toLowerCase()), Buffer.from(want));
  return eq(p.s) || eq(p.s1);
}

module.exports = { enabled, instantOn, steamIdOf, inventory, deposit, verify, TRADE_URL };
