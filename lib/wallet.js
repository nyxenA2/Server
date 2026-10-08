'use strict';
// Crypto to the owner's own wallets. ton/usdt_ton: fresh v4R2 subwallet per order (walletId = 698983191 + index); server holds only the public key,
// scripts/ton-wallet.mjs sweeps (index 0 = gas wallet). usdt_trc20: sweeping per order costs more than a plan, so the owner's TRON addresses rotate weekly and orders are told apart by unique amount.
// .env: TON_PUBLIC_KEY (64 hex), TRON_ADDRESSES (T...,T...), TONCENTER_API_KEY and TRONGRID_API_KEY (optional).
const { WalletContractV4 } = require('@ton/ton');

const env = (k) => process.env[k] || '';
const SUBWALLET_BASE = 698983191; // v4 default walletId for workchain 0
const USDT_TON_MASTER = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
const USDT_TRC20 = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const WEEK = 7 * 24 * 60 * 60 * 1000;

const NETWORKS = {
  ton: { asset: 'TON', decimals: 9 },
  usdt_ton: { asset: 'USDT', decimals: 6 },
  usdt_trc20: { asset: 'USDT', decimals: 6 },
};

function networks() {
  const ton = /^[0-9a-f]{64}$/i.test(env('TON_PUBLIC_KEY'));
  return { ton, usdt_ton: ton, usdt_trc20: tronAddresses().length > 0 };
}

const tronAddresses = () => env('TRON_ADDRESSES').split(',').map((s) => s.trim()).filter((s) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s));
const tronAddressNow = (now = Date.now()) => {
  const list = tronAddresses();
  return list[Math.floor(now / WEEK) % list.length];
};

function tonAddress(index) {
  const w = WalletContractV4.create({
    workchain: 0,
    publicKey: Buffer.from(env('TON_PUBLIC_KEY'), 'hex'),
    walletId: SUBWALLET_BASE + index,
  });
  // Non-bounceable: wallet may be undeployed.
  return w.address.toString({ bounceable: false });
}

// RUB price of 1 TON / 1 USDT (CoinGecko, 5 min cache).
let rateCache = null;
async function rates() {
  if (rateCache && Date.now() - rateCache.at < 5 * 60 * 1000) return rateCache.r;
  const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network,tether&vs_currencies=rub', {
    signal: AbortSignal.timeout(10000),
  });
  const j = await res.json();
  const r = { ton: Number(j['the-open-network']?.rub), usdt: Number(j.tether?.rub) };
  if (!(r.ton > 0 && r.usdt > 0)) throw new Error('rates unavailable');
  rateCache = { at: Date.now(), r };
  return r;
}

// Amount in smallest units (string); `taken` keeps TRON amounts unique.
async function quote(network, rub, taken = new Set()) {
  const r = await rates();
  if (network === 'ton') {
    // Rounded up to 0.001 TON.
    return String(Math.ceil((rub / r.ton) * 1000) * 1e6);
  }
  const cents = Math.ceil((rub / r.usdt) * 100); // 0.01 USDT
  if (network === 'usdt_ton') return String(cents * 10000);
  // TRC20: +0.0001..0.0099 so each pending order has its own amount.
  for (let i = 0; i < 200; i++) {
    const tail = 1 + Math.floor(Math.random() * 99);
    const units = String(cents * 10000 + tail * 100);
    if (!taken.has(units)) return units;
  }
  throw new Error('no free amount');
}

const fmt = (units, decimals) => {
  const s = String(units).padStart(decimals + 1, '0');
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, '');
};

function deeplink(network, address, units) {
  if (network === 'ton') return `ton://transfer/${address}?amount=${units}`;
  if (network === 'usdt_ton') return `ton://transfer/${address}?jetton=${USDT_TON_MASTER}&amount=${units}`;
  // No TRC20 link standard: QR is the bare address.
  return address;
}

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}
const tcHeaders = () => (env('TONCENTER_API_KEY') ? { 'X-API-Key': env('TONCENTER_API_KEY') } : {});

// Smallest units received on a per-order TON address.
async function tonReceived(network, address) {
  if (network === 'ton') {
    const j = await getJson(`https://toncenter.com/api/v2/getAddressBalance?address=${address}`, tcHeaders());
    return BigInt(j.result || 0);
  }
  const j = await getJson(
    `https://toncenter.com/api/v3/jetton/wallets?owner_address=${address}&jetton_address=${USDT_TON_MASTER}&limit=1`,
    tcHeaders()
  );
  return BigInt(j.jetton_wallets?.[0]?.balance || 0);
}

// Confirmed incoming USDT to a TRON address since `since` (ms).
async function tronIncoming(address, since) {
  const headers = env('TRONGRID_API_KEY') ? { 'TRON-PRO-API-KEY': env('TRONGRID_API_KEY') } : {};
  const j = await getJson(
    `https://api.trongrid.io/v1/accounts/${address}/transactions/trc20?only_to=true&only_confirmed=true&limit=200&contract_address=${USDT_TRC20}&min_timestamp=${since}`,
    headers
  );
  return (j.data || [])
    .filter((t) => t.to === address && t.token_info?.address === USDT_TRC20)
    .map((t) => ({ txid: t.transaction_id, value: String(t.value), at: t.block_timestamp }));
}

module.exports = { NETWORKS, networks, tronAddressNow, tonAddress, quote, fmt, deeplink, tonReceived, tronIncoming, rates, USDT_TON_MASTER, SUBWALLET_BASE };
