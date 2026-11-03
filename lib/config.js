'use strict';
// Environment, constants and tier tables.
const path = require('path');
const crypto = require('crypto');

const PORT       = Number(process.env.PORT) || 3000;

const HOST       = process.env.HOST || '127.0.0.1';
const JWT_SECRET = process.env.JWT_SECRET;
const CYCLE_TIME = 3 * 24 * 60 * 60 * 1000;

if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET не задан в .env');
  process.exit(1);
}

// Download-token key derived from JWT_SECRET, keeping signing surfaces independent.
const DOWNLOAD_TOKEN_KEY = crypto.createHash('sha256').update(`${JWT_SECRET}:download-token`).digest();

// Leak-trace watermark key; set WATERMARK_SECRET to rotate it independently of JWT_SECRET.
const WATERMARK_SECRET = process.env.WATERMARK_SECRET || crypto.createHash('sha256').update(`${JWT_SECRET}:watermark`).digest('hex');

// Codes reach stdout only when set on purpose, never by NODE_ENV.
const DEBUG_CODES = process.env.DEBUG_CODES === '1';

// Quota per 3-day cycle; STAFF is internal and generous.
const TIER_LIMITS = { FREE: 1, VIP: 2, PRO: 3, MAX: 5, ULTRA: 5, STAFF: 999 };
const TIER_RANK   = { FREE: 0, VIP: 1, PRO: 2, MAX: 3, ULTRA: 3, STAFF: 99 };
// Rubles by days (1, 7 and 14 are short trials, priced above the monthly rate per day). Upgrades convert time left at the 30-day rate.
const ULTRA_PRICES = { 1: 79, 7: 199, 14: 279, 30: 499, 90: 1145, 180: 2021, 360: 3502 };
const TIER_PRICES = {
  VIP: { 1: 16, 7: 60, 14: 109, 30: 159, 90: 405, 180: 716, 360: 1240 },
  PRO: { 1: 25, 7: 90, 14: 155, 30: 299, 90: 762, 180: 1346, 360: 2332 },
  ULTRA: ULTRA_PRICES,
  MAX: ULTRA_PRICES,
};
const SAPPHIRE_PACKS = [100, 250, 500]; // one ruble per sapphire
const TIER_PRICE_30D = Object.fromEntries(Object.entries(TIER_PRICES).map(([t, p]) => [t, p[30]]));

// Public address of this server (webhooks, avatar links, relay/TURN host).
const PUBLIC_API = process.env.PUBLIC_API_BASE || process.env.PUBLIC_API_URL || 'https://api.grimunlocked.cc';
const PUBLIC_HOST = new URL(PUBLIC_API).hostname;

// Folder holding server.js, releases/ (this file is in lib/).
const ROOT = path.join(__dirname, '..');
// Private static options: no dotfiles, index, redirects.
const staticOptions = { dotfiles: 'deny', index: false, redirect: false };
// Large data is outside the repo: set STORAGE_DIR.
const storagePath = process.env.STORAGE_DIR || path.join(ROOT, 'storage');

module.exports = { PORT, HOST, JWT_SECRET, CYCLE_TIME, DOWNLOAD_TOKEN_KEY, WATERMARK_SECRET, DEBUG_CODES, TIER_LIMITS, TIER_RANK, TIER_PRICES, TIER_PRICE_30D, SAPPHIRE_PACKS, PUBLIC_API, PUBLIC_HOST, ROOT, staticOptions, storagePath };
