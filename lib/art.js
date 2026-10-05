'use strict';
// Game cover art, served from our own server instead of Steam's CDN.
//
// The launcher and the site used to load every card straight from Steam
// (akamai / cloudflare): ~1.7 s per image from RU, sometimes blocked, and ~13%
// of the catalog has none of the guessable file names — those walked a chain of
// 6 failing URLs, then asked Steam's rate-limited appdetails API and often
// ended up empty. Here each game's art is found ONCE (same chain + appdetails),
// shrunk to WebP and kept on disk; clients get one small request to us that
// the WebView caches for a month.
//
//   poster: 300x450 (launcher cards). A game without tall art gets its wide
//           art centred on a blurred, darkened copy of itself.
//   header: 460x215 (website showcase).
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { storagePath } = require('./config');

const ART_DIR = path.join(storagePath, 'art');
const KINDS = { poster: { w: 300, h: 450 }, header: { w: 460, h: 215 } };
const MISS_RETRY_MS = 24 * 60 * 60 * 1000; // a game with no art is retried daily
const STORE = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps';
const LEGACY = 'https://cdn.cloudflare.steamstatic.com/steam/apps';
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

const fileOf = (kind, id) => path.join(ART_DIR, kind, `${id}.webp`);
const missOf = (kind, id) => path.join(ART_DIR, kind, `${id}.none`);

async function fetchImage(url) {
  try {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10000) });
    if (!r.ok || !(r.headers.get('content-type') || '').startsWith('image/')) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch {
    return null;
  }
}

async function firstImage(urls) {
  for (const u of urls) {
    const buf = await fetchImage(u);
    if (buf) return buf;
  }
  return null;
}

// Newer games keep their art under a per-upload hash: only appdetails knows it.
async function appdetailsImage(id) {
  try {
    const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${id}&filters=basic`, {
      headers: UA,
      signal: AbortSignal.timeout(10000),
    });
    const url = (await r.json())?.[id]?.data?.header_image;
    return typeof url === 'string' && /^https:\/\/[a-z0-9.-]+\.steamstatic\.com\//.test(url) ? fetchImage(url) : null;
  } catch {
    return null;
  }
}

async function wideArt(id) {
  return (await firstImage([
    `${STORE}/${id}/header.jpg`,
    `${LEGACY}/${id}/header.jpg`,
    `${STORE}/${id}/capsule_616x353.jpg`,
    `${LEGACY}/${id}/capsule_616x353.jpg`,
  ])) ?? appdetailsImage(id);
}

async function build(kind, id) {
  const { w, h } = KINDS[kind];
  if (kind === 'poster') {
    const tall = await firstImage([`${STORE}/${id}/library_600x900_2x.jpg`, `${STORE}/${id}/library_600x900.jpg`]);
    if (tall) return sharp(tall).resize(w, h, { fit: 'cover' }).webp({ quality: 80 }).toBuffer();
    const wide = await wideArt(id);
    if (!wide) return null;
    const bg = await sharp(wide).resize(w, h, { fit: 'cover' }).blur(18).modulate({ brightness: 0.55 }).toBuffer();
    const fg = await sharp(wide).resize(w).toBuffer();
    return sharp(bg).composite([{ input: fg, gravity: 'centre' }]).webp({ quality: 80 }).toBuffer();
  }
  const wide = await wideArt(id);
  return wide ? sharp(wide).resize(w, h, { fit: 'cover' }).webp({ quality: 80 }).toBuffer() : null;
}

const inflight = new Map(); // `${kind}:${id}` -> Promise<string|null>

/** Path of the cached art, building it first if needed; null when Steam has none. */
function artFile(kind, id) {
  if (!KINDS[kind] || !/^\d+$/.test(String(id))) return Promise.resolve(null);
  const file = fileOf(kind, id);
  if (fs.existsSync(file)) return Promise.resolve(file);
  try {
    if (Date.now() - fs.statSync(missOf(kind, id)).mtimeMs < MISS_RETRY_MS) return Promise.resolve(null);
  } catch { /* no miss marker */ }
  const key = `${kind}:${id}`;
  if (!inflight.has(key)) {
    inflight.set(key, (async () => {
      try {
        const buf = await build(kind, id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!buf) {
          fs.writeFileSync(missOf(kind, id), '');
          return null;
        }
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
        fs.rmSync(missOf(kind, id), { force: true });
        return file;
      } catch (e) {
        console.error(`[ART] ${key}:`, e.message);
        return null;
      } finally {
        inflight.delete(key);
      }
    })());
  }
  return inflight.get(key);
}

/** Warms the cache for the catalog, one game at a time (startup, catalog reload). */
async function prefetchArt(ids) {
  let built = 0;
  for (const id of ids) {
    for (const kind of Object.keys(KINDS)) {
      if (fs.existsSync(fileOf(kind, id))) continue;
      if (await artFile(kind, id)) built++;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (built) console.log(`[ART] cached ${built} new images`);
}

module.exports = { artFile, prefetchArt, KINDS };
