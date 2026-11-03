'use strict';
// Gated downloads from storage/ (login, tier, device checks; nginx streams).
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');
const fs = require('fs');
const { embedWatermark } = require('../lib/configSigner');
const { DOWNLOAD_TOKEN_KEY, WATERMARK_SECRET, staticOptions, storagePath, CYCLE_TIME, TIER_LIMITS } = require('../lib/config');
const { normEmail, requireAuth, requireDevice, refreshUserStatus } = require('../lib/auth');
const { catalog, userCanDownloadApp, hasRental } = require('../lib/catalog');

const router = express.Router();


// Only files served without a session: core tooling pulled before login (steam_engine.rs). Lowercase.
const PUBLIC_STORAGE_PREFIXES = [
  '/steamtools.zip',
];
// Signed-in (any tier) downloads of launcher tooling: emulator and EOS layer zips, Steam core. Anything else under storage/ is refused.
const AUTH_STORAGE_PREFIXES = ['/novaemu/', '/novaeos/', '/steam.zip'];
// Large data lives outside the repo: set STORAGE_DIR.

// depotId -> Set<appId>: a token for one game can't pull another's depot. Set, since depots are shared across games.

/**
 * Normalizes the request path the same way express.static/send will before it
 * decides whether the path is gated. Returns null for anything malformed.
 *
 * The old version tested the RAW req.path, so `/storage/./lua/730.lua`,
 * `/storage/x/../lua/730.lua`, `/storage/%2e/lua/730.lua` and
 * `/storage/%2f/lua/730.lua` all failed the `startsWith('/lua/')` test, fell
 * through the gate untouched, and were then served by express.static, which
 * DOES normalize them back to /lua/730.lua. Complete auth bypass on every
 * gated file.
 */
function normalizedPath(req) {
  let decoded;
  try { decoded = decodeURIComponent(req.path); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const posix = decoded.replace(/\\/g, '/');
  const normalized = path.posix.normalize(posix.startsWith('/') ? posix : '/' + posix);
  if (normalized.includes('..')) return null;
  return normalized.toLowerCase();
}

/**
 * Which game a gated file belongs to, or null if it can't be attributed to
 * one (unknown depot, malformed name) — an unattributable file is refused
 * rather than served, so a new naming scheme fails closed.
 *   /lua/<appId>.lua
 *   /manifests/<depotId>_<manifest>.manifest   (depot -> app via catalog.DEPOT_OWNER)
 *   /online/<appId>/...
 */
function appIdForFile(p, { isLua, isManifest, isOnline }) {
  if (isLua) {
    const name = path.posix.basename(p).replace(/\.lua$/i, '');
    return /^\d+$/.test(name) ? name : null;
  }
  if (isOnline) {
    const seg = p.split('/')[2] || '';
    return /^\d+$/.test(seg) ? seg : null;
  }
  if (isManifest) {
    const depotId = (path.posix.basename(p).split('_')[0] || '');
    return catalog.DEPOT_OWNER.get(depotId) ?? null;
  }
  return null;
}

function fileBelongsToApp(p, appId, kinds) {
  const owner = appIdForFile(p, kinds);
  if (owner === null) return false;
  if (owner instanceof Set) return owner.has(String(appId));
  return String(owner) === String(appId);
}

// MAX-only addon files live in storage/exclusive/<appId>/; the client still requests /storage/Online/<appId>/, rewritten after fileGate.
function rewriteOnlineUrlForExclusive(req, isOnline, appId) {
  if (isOnline && catalog.EXCLUSIVE_IDS.has(String(appId))) {
    req.url = req.url.replace(/^\/online\//i, '/exclusive/');
  }
}

// Quota is spent on the first .lua download (client calls are advisory). Re-downloads and rentals are free.
// Returns null to proceed, else the 403 body.
function chargeActivation(user, appId, permanent = false) {
  const id = String(appId);
  if (hasRental(user, id) || db.hasUserActivation(user.email, id)) return null;
  // Unverified accounts are free to make in bulk; each would otherwise get its own quota.
  if (user.email_verified !== 1) return { error: 'Email not verified' };
  const u = refreshUserStatus({ ...db.getUserByEmail(user.email) ?? user });
  const tier = String(u.tier).toUpperCase();
  const ultra = tier === 'ULTRA' || tier === 'MAX';
  const resetIn = CYCLE_TIME - (Date.now() - u.last_cycle_start);
  if (permanent) {
    if (!ultra || db.countPermanentActivations(u.email, u.last_cycle_start) >= 1) {
      db.saveUser(u);
      return { error: 'Limit reached', reset_in: resetIn };
    }
  } else {
    const limit = (ultra ? 4 : (TIER_LIMITS[tier] ?? 1)) + (u.extra_activations || 0);
    if (u.activations_this_cycle >= limit) {
      db.saveUser(u);
      return { error: 'Limit reached', reset_in: resetIn };
    }
    db.saveUser({ ...u, activations_this_cycle: u.activations_this_cycle + 1 });
  }
  const name = catalog.GAME_NAMES.get(id) ?? id;
  try { db.recordGameActivation(id, name); } catch (e) { console.error('[FILES] top-games counter:', e.message); }
  db.recordUserActivation(user.email, id, name, permanent ? 1 : 0);
  return null;
}

const wantsPermanent = (req) => req.query.permanent === '1' || req.headers['x-permanent'] === '1';

// Online addons spend no slot of their own: only for a game this account activated or rents, else one MAX plan mirrors them all.
const ownsApp = (user, appId) => hasRental(user, String(appId)) || db.hasUserActivation(user.email, String(appId));

// A JWT plus device secret lifted from one PC works from any PC: cap the networks (IPv4 /24, IPv6 /48) one account downloads gated files from per day.
// shortcut: in memory, a restart forgets the day; fine for a sharing brake, move to the db if it ever needs to be exact.
const NET_LIMIT = 4;
const NET_WINDOW_MS = 24 * 60 * 60 * 1000;
const netsByEmail = new Map(); // email -> Map<net, last seen>
function netOf(ip) {
  const v4 = String(ip).replace(/^::ffff:/i, '');
  return v4.includes(':') ? v4.split(':').slice(0, 3).join(':') : v4.split('.').slice(0, 3).join('.');
}
function tooManyNetworks(email, ip) {
  const now = Date.now();
  const net = netOf(ip);
  const nets = netsByEmail.get(email) ?? new Map();
  for (const [k, t] of nets) if (now - t > NET_WINDOW_MS) nets.delete(k);
  if (!nets.has(net) && nets.size >= NET_LIMIT) return true;
  nets.set(net, now);
  netsByEmail.set(email, nets);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [email, nets] of netsByEmail) {
    for (const [k, t] of nets) if (now - t > NET_WINDOW_MS) nets.delete(k);
    if (!nets.size) netsByEmail.delete(email);
  }
}, 60 * 60 * 1000).unref();
const NETS_ERROR = { error: 'Account used from too many networks today' };

function fileGate(req, res, next) {
  const p = normalizedPath(req);
  if (p === null) return res.status(400).json({ error: 'Malformed path' });

  const isLua      = p.startsWith('/lua/');
  const isManifest = p.startsWith('/manifests/');
  const isOnline   = p.startsWith('/online/');
  // exclusive/ is reachable only via the rewritten /Online/<appId>/; never served as-is.
  if (p === '/exclusive' || p.startsWith('/exclusive/')) return res.status(403).json({ error: 'Forbidden' });
  // Default-deny: only explicitly public files skip auth.
  if (!isLua && !isManifest && !isOnline) {
    if (PUBLIC_STORAGE_PREFIXES.some(prefix => p.startsWith(prefix))) return next();
    // Default-deny: a stray dump or script under storage/ must not reach every free account.
    if (!AUTH_STORAGE_PREFIXES.some(prefix => p.startsWith(prefix))) return res.status(403).json({ error: 'Forbidden' });
    const user = requireAuth(req, res);
    if (!user) return;
    return requireDevice(req, res, user, false) ? next() : undefined;
  }

  const dtRaw = req.query.dt;
  if (dtRaw) {
    let parsed;
    try { parsed = JSON.parse(Buffer.from(dtRaw, 'base64url').toString()); }
    catch { return res.status(401).json({ error: 'Invalid download token' }); }

    const { appId, exp, nonce, email, sig } = parsed;
    if (!appId || !exp || !nonce || !email || !sig)
      return res.status(401).json({ error: 'Malformed download token' });

    const payload  = `${appId}:${exp}:${nonce}:${email}`;
    const expected = crypto.createHmac('sha256', DOWNLOAD_TOKEN_KEY).update(payload).digest('hex');
    const sigBuf   = Buffer.from(sig,      'hex');
    const expBuf   = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf))
      return res.status(401).json({ error: 'Invalid download token signature' });

    if (Math.floor(Date.now() / 1000) > exp)
      return res.status(401).json({ error: 'Download token expired' });

    if (db.isDownloadTokenUsed(nonce))
      return res.status(401).json({ error: 'Download token already used' });

    if (!fileBelongsToApp(p, appId, { isLua, isManifest, isOnline }))
      return res.status(403).json({ error: 'Token appId mismatch' });

    const user = db.getUserByEmail(normEmail(email));
    if (!user || !userCanDownloadApp(user, appId))
      return res.status(403).json({ error: 'Insufficient tier for this game' });
    if (tooManyNetworks(user.email, req.ip)) return res.status(429).json(NETS_ERROR);
    if (isOnline && !ownsApp(user, appId))
      return res.status(403).json({ error: 'Activate the game first' });
    const over = isLua && chargeActivation(user, appId, wantsPermanent(req));
    if (over) return res.status(403).json(over);

    // Burn the nonce only when the request will be served.
    db.markDownloadTokenUsed(nonce, Date.now() + 10 * 60 * 1000);

    req._fileUser = user;
    rewriteOnlineUrlForExclusive(req, isOnline, appId);
    return next();
  }

  const user = requireAuth(req, res);
  if (!user) return;
  if (!requireDevice(req, res, user)) return;

  const appId = appIdForFile(p, { isLua, isManifest, isOnline });
  if (appId === null)
    return res.status(403).json({ error: 'Unknown file' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier for this game' });
  if (tooManyNetworks(user.email, req.ip)) return res.status(429).json(NETS_ERROR);
  if (isOnline && !ownsApp(user, appId))
    return res.status(403).json({ error: 'Activate the game first' });
  const over = isLua && chargeActivation(user, appId, wantsPermanent(req));
  if (over) return res.status(403).json(over);
  req._fileUser = user;
  rewriteOnlineUrlForExclusive(req, isOnline, appId);
  return next();
}

// Every lua copy carries the account/session it was issued to (leak tracing), so it is never streamed straight from disk.
function serveLua(req, res, next) {
  const p = normalizedPath(req);
  const appId = p && p.startsWith('/lua/') ? appIdForFile(p, { isLua: true, isManifest: false, isOnline: false }) : null;
  if (appId === null || !req._fileUser) return next();
  let raw;
  try { raw = fs.readFileSync(path.join(storagePath, 'lua', `${appId}.lua`), 'utf8'); }
  catch { return res.status(404).json({ error: 'Not found' }); }
  const sessionId = String(req._jwt?.did || req._jwt?.hwid || req.get('x-hwid') || 'download-token');
  const { lua } = embedWatermark(raw, { userId: req._fileUser.email, sessionId, issuedAt: Math.floor(Date.now() / 1000), targetId: appId }, WATERMARK_SECRET);
  res.set('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send(lua);
}

// nginx streams via X-Accel-Redirect to STORAGE_ACCEL_PREFIX; unset (local dev) uses express.static.
const STORAGE_ACCEL_PREFIX = process.env.STORAGE_ACCEL_PREFIX || '';
const storageStatic = express.static(storagePath, staticOptions);
function serveStorage(req, res, next) {
  if (!STORAGE_ACCEL_PREFIX) return storageStatic(req, res, next);
  // req.path is percent-encoded; fileGate rejected '..'.
  res.set('X-Accel-Redirect', STORAGE_ACCEL_PREFIX.replace(/\/$/, '') + req.path);
  res.end();
}
router.use('/storage',  fileGate, serveLua, serveStorage);
router.use('/files',    fileGate, serveLua, serveStorage);
router.use('/download', fileGate, serveLua, serveStorage);

module.exports = router;
module.exports.ownsApp = ownsApp;
module.exports.netOf = netOf;
