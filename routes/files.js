'use strict';
// Gated downloads from storage/ (login, tier and device checks; nginx streams the bytes).
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');
const { DOWNLOAD_TOKEN_KEY, staticOptions, storagePath, CYCLE_TIME, TIER_LIMITS } = require('../lib/config');
const { normEmail, requireAuth, deviceMatches, refreshUserStatus } = require('../lib/auth');
const { inUseElsewhere } = require('../lib/sessions');
const { catalog, userCanDownloadApp, hasRental } = require('../lib/catalog');

const router = express.Router();


// The only files under STORAGE_DIR served without a session: the core tooling
// the launcher pulls BEFORE anyone is logged in (steam_engine.rs
// install_steam_tools). Everything else under storage/ is gated by fileGate's
// default-deny branch. Lowercase — normalizedPath() lowercases before matching.
const PUBLIC_STORAGE_PREFIXES = [
  '/steamtools.zip',
];
// GrimZapret.zip/lua/manifests/Online/ are ~3GB — kept out of the repo.
// Point STORAGE_DIR at wherever that data actually lives (see Server/.env).

// depotId -> Set<appId>, so a download token issued for one game can't be used
// to pull another game's depot manifests (the manifests/ branch below used to
// check nothing at all, since the filename carries a depot id, not an app id).
// A Set, not a single appId: some depots (e.g. shared Rockstar depots) are
// legitimately reused across multiple games' listings — a plain last-write-wins
// map would silently deny access to whichever game got overwritten.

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

// Exclusive-tier "Дополнение" addon files live in storage/exclusive/<appId>/
// now, not storage/Online/<appId>/ (moved so MAX-only addon content isn't
// mixed in with the regular online-fix files other tiers get) — the client
// still requests /storage/Online/<appId>/... unchanged (steam_engine.rs's
// install_online_files hardcodes that URL), so this rewrites the path
// express.static resolves against, after fileGate has already authorized
// the request. Only touches exclusive appIds; everything else keeps
// serving from Online/ exactly as before.
function rewriteOnlineUrlForExclusive(req, isOnline, appId) {
  if (isOnline && catalog.EXCLUSIVE_IDS.has(String(appId))) {
    req.url = req.url.replace(/^\/online\//i, '/exclusive/');
  }
}

// The activation quota is spent here, on the first download of a game's .lua —
// the one file every activation has to fetch. The launcher's own
// check-limit / confirm-activation calls are advisory: the client decided
// whether to send them, so a patched client used to skip the quota entirely.
// Re-downloads of an already activated game and rented games are free.
// Returns null when the download may go ahead, else the 403 body.
function chargeActivation(user, appId) {
  const id = String(appId);
  if (hasRental(user, id) || db.hasUserActivation(user.email, id)) return null;
  const u = refreshUserStatus({ ...db.getUserByEmail(user.email) ?? user });
  const limit = (TIER_LIMITS[String(u.tier).toUpperCase()] ?? 1) + (u.extra_activations || 0);
  if (u.activations_this_cycle >= limit) {
    db.saveUser(u);
    return { error: 'Limit reached', reset_in: CYCLE_TIME - (Date.now() - u.last_cycle_start) };
  }
  db.saveUser({ ...u, activations_this_cycle: u.activations_this_cycle + 1 });
  const name = catalog.GAME_NAMES.get(id) ?? id;
  try { db.recordGameActivation(id, name); } catch (e) { console.error('[FILES] top-games counter:', e.message); }
  db.recordUserActivation(user.email, id, name);
  return null;
}

function fileGate(req, res, next) {
  const p = normalizedPath(req);
  if (p === null) return res.status(400).json({ error: 'Malformed path' });

  const isLua      = p.startsWith('/lua/');
  const isManifest = p.startsWith('/manifests/');
  const isOnline   = p.startsWith('/online/');
  // exclusive/ holds the MAX-only addon files. The only way to them is
  // /Online/<appId>/… (rewritten below once the tier check has passed); naming
  // the folder directly used to fall into the "any logged-in user" branch
  // underneath, so a FREE account could download them. Never served as-is.
  if (p === '/exclusive' || p.startsWith('/exclusive/')) return res.status(403).json({ error: 'Forbidden' });
  // Default-deny: anything that isn't an explicitly public file needs auth.
  // The old default was `next()` (open), so every new directory added under
  // STORAGE_DIR silently became world-readable.
  if (!isLua && !isManifest && !isOnline) {
    if (PUBLIC_STORAGE_PREFIXES.some(prefix => p.startsWith(prefix))) return next();
    const user = requireAuth(req, res);
    if (!user) return;
    if (!deviceMatches(req)) return res.status(403).json({ error: 'Device mismatch' });
    return next();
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
    const over = isLua && chargeActivation(user, appId);
    if (over) return res.status(403).json(over);

    // Burn the nonce only once the request is actually going to be served —
    // marking it earlier meant a mismatched/forbidden request consumed the
    // user's single-use token and forced them to re-request one.
    db.markDownloadTokenUsed(nonce, Date.now() + 10 * 60 * 1000);

    rewriteOnlineUrlForExclusive(req, isOnline, appId);
    return next();
  }

  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });
  if (inUseElsewhere(req, user.email))
    return res.status(409).json({ error: 'Account in use on another device' });

  const appId = appIdForFile(p, { isLua, isManifest, isOnline });
  if (appId === null)
    return res.status(403).json({ error: 'Unknown file' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier for this game' });
  const over = isLua && chargeActivation(user, appId);
  if (over) return res.status(403).json(over);
  rewriteOnlineUrlForExclusive(req, isOnline, appId);
  return next();
}

// Once fileGate authorized the request, nginx streams the file: X-Accel-Redirect
// to an internal location aliased to STORAGE_DIR (sendfile, Range, no Node
// in the data path). STORAGE_ACCEL_PREFIX names that location, e.g.
// /_nova_storage/; unset (local dev, no nginx) falls back to express.static.
const STORAGE_ACCEL_PREFIX = process.env.STORAGE_ACCEL_PREFIX || '';
const storageStatic = express.static(storagePath, staticOptions);
function serveStorage(req, res, next) {
  if (!STORAGE_ACCEL_PREFIX) return storageStatic(req, res, next);
  // req.path is still percent-encoded and fileGate already rejected '..';
  // rewriteOnlineUrlForExclusive may have changed req.url, which req.path follows.
  res.set('X-Accel-Redirect', STORAGE_ACCEL_PREFIX.replace(/\/$/, '') + req.path);
  res.end();
}
router.use('/storage',  fileGate, serveStorage);
router.use('/files',    fileGate, serveStorage);
router.use('/download', fileGate, serveStorage);

module.exports = router;
