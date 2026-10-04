'use strict';
// Steam description and cover-art helpers for the catalog.
const express = require('express');
const { catalog, cacheSteamDesc, steamDescCache, steamDescCacheFull } = require('../lib/catalog');

const router = express.Router();

router.get('/api/steam-desc/:appId', async (req, res) => {

  res.set('Cross-Origin-Resource-Policy', 'cross-origin');

  const appId = parseInt(req.params.appId, 10);
  if (!appId || isNaN(appId)) return res.status(400).json({ error: 'invalid appId' });
  // Only games this server actually lists get a live Steam lookup; anything
  // else is answered from cache or with null, never fetched or stored.
  if (!catalog.KNOWN_APP_IDS.has(String(appId)) && steamDescCache[appId] === undefined)
    return res.json({ description: null });
  if (steamDescCacheFull() && steamDescCache[appId] === undefined)
    return res.json({ description: null });

  if (steamDescCache[appId] !== undefined) {
    return res.json({ description: steamDescCache[appId] });
  }

  try {
    const url = `https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us&l=russian`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(8000),
    });
    const json = await response.json();
    const appData = json[String(appId)] ?? json[appId];
    const desc = (appData?.success && appData.data?.short_description)
      ? appData.data.short_description
      : null;
    cacheSteamDesc(appId, desc);
    return res.json({ description: desc });
  } catch {
    cacheSteamDesc(appId, null);
    return res.json({ description: null });
  }
});

// Last step of the website's cover fallback chain. Newer games keep their
// header art under a per-upload hash that can't be guessed from the app id,
// so ask Steam once and redirect the <img> there. Known catalog ids only, so
// this can't be used as an open Steam proxy; in-memory cache is bounded by
// the catalog size.
const steamArtCache = new Map(); // appId -> url | null
router.get('/api/steam-art/:appId', async (req, res) => {
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  const appId = String(parseInt(req.params.appId, 10));
  if (!catalog.KNOWN_APP_IDS.has(appId)) return res.status(404).end();
  if (!steamArtCache.has(appId)) {
    let url = null;
    try {
      const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&filters=basic`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(8000),
      });
      const img = (await r.json())?.[appId]?.data?.header_image;
      if (typeof img === 'string' && /^https:\/\/[a-z0-9.-]+\.steamstatic\.com\//.test(img)) url = img;
    } catch {
      return res.status(502).end(); // transient — don't cache
    }
    steamArtCache.set(appId, url);
  }
  const url = steamArtCache.get(appId);
  if (!url) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400');
  res.redirect(302, url);
});

module.exports = router;
