'use strict';
// Catalog lists, mods, download tokens and the online-files listing.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DOWNLOAD_TOKEN_KEY, storagePath } = require('../lib/config');
const { requireAuth, deviceMatches, freshUser } = require('../lib/auth');
const { inUseElsewhere } = require('../lib/sessions');
const { downloadTokenLimiter, gameLookupLimiter, gameRequestLimiter } = require('../lib/limiters');
const { lookup, addGame } = require('../lib/mhImport');
const { catalog, userCanDownloadApp, withDescs } = require('../lib/catalog');

const router = express.Router();

// `?slim=1` leaves the depot lists out (about 70% of the bytes): the launcher
// asks for a game's depots when it installs it, GET /api/game-depots/:appId.
// Without it the answer is exactly what older launchers expect.
const listOf = (req, games) => {
  const list = withDescs(games);
  return req.query.slim === '1' ? list.map(({ depots: _depots, ...g }) => g) : list;
};

router.get('/api/games', (req, res) => {
  res.json(listOf(req, catalog.standardGames));
});

// The manifests of one game, for installing it. Same exposure as the lists
// (standard: public; the gated sections: any logged-in account); the files
// themselves stay behind the tier check of the download token.
router.get('/api/game-depots/:appId', (req, res) => {
  const { appId } = req.params;
  if (!/^\d+$/.test(appId)) return res.status(400).json({ error: 'Invalid appId' });
  const game = [...catalog.standardGames, ...catalog.uniqueGames, ...catalog.adultGames, ...catalog.exclusiveGames]
    .find((g) => g.id === appId);
  if (!game) return res.status(404).json({ error: 'Unknown game' });
  if (game.category !== 'standard' && !requireAuth(req, res)) return;
  res.json({ depots: game.depots ?? [] });
});

// Public showcase for the marketing site — id/name/category only, no
// depots/manifests (those stay server-side). Deliberately excludes
// catalog.adultGames: everything else needs no login to browse on the launcher
// either, adult content does.
// Launcher "Моды" page: one card per modded game, details under "Подробнее".
router.get('/api/mods', (_req, res) => {
  res.json({ mods: catalog.mods ?? [] });
});

router.get('/api/games-showcase', (_req, res) => {
  const games = [...catalog.standardGames, ...catalog.uniqueGames, ...catalog.exclusiveGames]
    .map(g => ({ id: g.id, name: g.name, category: g.category, online: !!g.online, lobby: !!(g.lobby || g.online), ...(g.network && { network: g.network }) }));
  res.json(games);
});

router.get('/api/unique-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({
    games:       listOf(req, catalog.uniqueGames),
    canDownload: ['PRO', 'MAX', 'STAFF'].includes(user.tier),
    userTier:    user.tier,
  });
});

router.get('/api/adult-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({ games: listOf(req, catalog.adultGames), canDownload: ['VIP', 'PRO', 'MAX', 'STAFF'].includes(user.tier), userTier: user.tier });
});

router.get('/api/exclusive-games', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = freshUser(user);
  res.json({ games: listOf(req, catalog.exclusiveGames), canDownload: ['MAX'].includes(user.tier), userTier: user.tier });
});


// Games ManifestHub has but our catalog doesn't: search by title/appid, add one on request.
router.get('/api/games/lookup', gameLookupLimiter, async (req, res) => {
  if (!requireAuth(req, res)) return;
  try {
    res.json({ games: await lookup(req.query.q ?? '') });
  } catch (e) {
    res.status(502).json({ error: 'Search is unavailable, try later' });
  }
});

router.post('/api/games/request', gameRequestLimiter, async (req, res) => {
  if (!requireAuth(req, res)) return;
  const appId = String(req.body?.appId ?? '');
  if (!/^\d{1,10}$/.test(appId)) return res.status(400).json({ error: 'Invalid appId' });
  try {
    res.json(await addGame(appId));
  } catch (e) {
    if (!e.status) console.error('[GAME-REQUEST]', appId, e);
    res.status(e.status ?? 502).json({ error: e.status ? e.message : 'Could not add the game, try later' });
  }
});

router.post('/api/download-token', downloadTokenLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });
  if (inUseElsewhere(req, user.email))
    return res.status(409).json({ error: 'Account in use on another device' });

  const { appId } = req.body;
  if (!appId || !/^\d+$/.test(String(appId)))
    return res.status(400).json({ error: 'Invalid appId' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier' });

  const nonce   = crypto.randomBytes(16).toString('hex');
  const exp     = Math.floor(Date.now() / 1000) + 300; 
  const payload = `${appId}:${exp}:${nonce}:${user.email}`;
  const sig     = crypto.createHmac('sha256', DOWNLOAD_TOKEN_KEY).update(payload).digest('hex');
  const dt      = Buffer.from(JSON.stringify({ appId: String(appId), exp, nonce, email: user.email, sig }))
                        .toString('base64url');

  res.json({ dt, expires_in: 300 });
});

router.get('/api/online-files/:appId', async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  if (!deviceMatches(req))
    return res.status(403).json({ error: 'Device mismatch' });
  const { appId } = req.params;
  if (!/^\d+$/.test(appId))
    return res.status(400).json({ error: 'Invalid appId' });
  if (!userCanDownloadApp(user, appId))
    return res.status(403).json({ error: 'Insufficient tier for this game' });
  // Same root the static handler serves from (STORAGE_DIR), not a hardcoded
  // ./storage — in prod those are different directories, so this used to
  // report "no online files" for every game. Exclusive-tier addon files
  // live under storage/exclusive/, not storage/Online/ — see
  // rewriteOnlineUrlForExclusive's comment for why the split exists.
  const onlineDir = catalog.EXCLUSIVE_IDS.has(String(appId))
    ? path.join(storagePath, 'exclusive', appId)
    : path.join(storagePath, 'Online', appId);
  let entries;
  try {
    entries = await fs.promises.readdir(onlineDir, { recursive: true, withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return res.status(404).json({ error: 'No online files for this game' });
    return res.status(500).json({ error: 'Failed to read online files' });
  }
  const files = entries.filter((e) => !e.isDirectory()).map((e) => path.relative(onlineDir, path.join(e.parentPath, e.name)));
  res.json({ files });
});

module.exports = router;
