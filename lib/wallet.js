'use strict';
// Crypto straight to the owner's own wallets, no processor in between.
//
//   ton, usdt_ton — a fresh address per order: wallet v4R2 subwallet
//                   (walletId = 698983191 + index) of the owner's key. The
//                   server only has the PUBLIC key; scripts/ton-wallet.mjs
//                   sweeps paid subwallets with the seed on the owner's PC.
//                   Index 0 is the plain v4 wallet (gas for those sweeps).
//   usdt_trc20    — a fresh address per order would cost 3-7 $ of TRX to
//                   sweep, more than a cheap plan. Instead the owner lists a
//                   few of their own TRON addresses; one is used per week, and
//                   an order is recognised by its unique amount (cents + tail).
//
// .env:
//   TON_PUBLIC_KEY=      64 hex chars, printed by `node scripts/ton-wallet.mjs pubkey`
//   TRON_ADDRESSES=      T...,T...,T...  (rotated weekly, oldest first)
//   TONCENTER_API_KEY=   optional, lifts toncenter's 1 req/s limit
//   TRONGRID_API_KEY=    optional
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
  // Non-bounceable: the right form for a wallet that isn't deployed yet.
  return w.address.toString({ bounceable: false });
}

// RUB price of 1 TON / 1 USDT from CoinGecko, cached 5 minutes.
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

// Amount to ask for, in the asset's smallest units (BigInt-safe string).
// `taken` = amounts already awaited on the same TRON address, kept unique.
async function quote(network, rub, taken = new Set()) {
  const r = await rates();
  if (network === 'ton') {
    // Rounded up to 0.001 TON.
    return String(Math.ceil((rub / r.ton) * 1000) * 1e6);
  }
  const cents = Math.ceil((rub / r.usdt) * 100); // 0.01 USDT
  if (network === 'usdt_ton') return String(cents * 10000);
  // TRC20: + 0.0001..0.0099 so each pending order on the address has its own amount.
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
  // No TRC20 payment-link standard wallets agree on: the QR is the bare address.
  return address;
}

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}
const tcHeaders = () => (env('TONCENTER_API_KEY') ? { 'X-API-Key': env('TONCENTER_API_KEY') } : {});

// Smallest units received so far on a per-order TON address.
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

// Confirmed incoming USDT transfers to a TRON address since `since` (ms).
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
