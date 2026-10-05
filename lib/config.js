'use strict';
// Environment, constants and tier tables shared by the whole server.
const path = require('path');
const crypto = require('crypto');

const PORT       = process.env.PORT || 3000;

const HOST       = process.env.HOST || '127.0.0.1';
const JWT_SECRET = process.env.JWT_SECRET;
const CYCLE_TIME = 3 * 24 * 60 * 60 * 1000;

if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET не задан в .env');
  process.exit(1);
}

// Download-token HMAC key, derived from JWT_SECRET with a fixed domain-separation
// string rather than reusing JWT_SECRET directly — keeps the JWT signing surface
// and the download-token signing surface cryptographically independent without
// needing a second secret in .env.
const DOWNLOAD_TOKEN_KEY = crypto.createHash('sha256').update(`${JWT_SECRET}:download-token`).digest();

// Reset/verify codes must never hit stdout unless this is set on purpose —
// unlike NODE_ENV, nothing in .env sets this by accident, so it can't leak
// account-takeover codes to a log aggregator by default in every environment.
const DEBUG_CODES = process.env.DEBUG_CODES === '1';

// Activation quota per 3-day cycle (CYCLE_TIME). STAFF is an internal/admin
// tier, not one of the four public plans, kept generous on purpose.
const TIER_LIMITS = { FREE: 1, VIP: 2, PRO: 3, MAX: 5, STAFF: 999 };
const TIER_RANK   = { FREE: 0, VIP: 1, PRO: 2, MAX: 3, STAFF: 99 };
// Rubles per 30 days (scripts/ggsel-lots.js TIER_LOTS, 30-day lots). Upgrading
// to a higher tier converts the time left on the lower one at this rate.
const TIER_PRICE_30D = { VIP: 159, PRO: 299, MAX: 449 };

// Folder that holds server.js, games.js, releases/ ... (this file lives in lib/).
const ROOT = path.join(__dirname, '..');
// Options for every express.static on a private folder: no dotfiles, no index, no redirects.
const staticOptions = { dotfiles: 'deny', index: false, redirect: false };
// GrimZapret.zip/lua/manifests/Online/ are ~3GB — kept out of the repo.
// Point STORAGE_DIR at wherever that data actually lives (see Server/.env).
const storagePath = process.env.STORAGE_DIR || path.join(ROOT, 'storage');

module.exports = { PORT, HOST, JWT_SECRET, CYCLE_TIME, DOWNLOAD_TOKEN_KEY, DEBUG_CODES, TIER_LIMITS, TIER_RANK, TIER_PRICE_30D, ROOT, staticOptions, storagePath };
