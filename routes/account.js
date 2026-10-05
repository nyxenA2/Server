'use strict';
// The signed-in account: status, profile, daily claim, activation quota, library.
const express = require('express');
const db = require('../db');
const { CYCLE_TIME, TIER_LIMITS } = require('../lib/config');
const { requireAuth, freshUser, refreshUserStatus, MAX_DEVICES, devicesView, deviceSwapAvailableAt } = require('../lib/auth');
const { profileLimiter } = require('../lib/limiters');
const { catalog, hasRental } = require('../lib/catalog');

const router = express.Router();

router.get('/api/user-status', (req, res) => {
  let user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  user = freshUser(user);
  // The caller's own Discord link, if /link + /verify-link ever completed.
  // Lookup by Discord id stays bot-only; this direction is the account
  // asking about itself, which is what the web profile page shows.
  const discordLink = db.getDiscordLinkByEmail(user.email);
  res.json({
    tier:             user.tier,
    activations:      user.activations_this_cycle,
    extra:            user.extra_activations,

    unlimited:        false,
    limit_reset_at:   new Date(user.last_cycle_start + CYCLE_TIME).toISOString(),
    tier_expiry:      user.exp_date ? new Date(user.exp_date).toISOString() : null,
    referral_code:    user.referral_code ?? null,
    referral_used_by: db.countReferralUsers(user.referral_code),
    is_promoter:      true, // launchers <= 0.1.41 show the payout ledger only when this is set
    email_verified:   user.email_verified === 1,
    contact_email:    user.contact_email ?? null,
    login_email:      user.email,
    sapphires:        user.sapphires ?? 0,
    login_streak:     user.login_streak ?? 0,
    discord:          discordLink
      ? { id: discordLink.discord_id, linked_at: new Date(discordLink.linked_at).toISOString() }
      : null,
  });
});

// ── Profile customization ────────────────────────────────────────────────────
// Every field is optional and independently nullable (null = back to default).
// Avatars are uploaded as small data URLs (the launcher downsizes to 256px
// before sending); the magic-byte check makes sure the bytes are really the
// image type the prefix claims, since other clients render them.
const AVATAR_MAX_CHARS = 200_000;
const BANNER_GRADIENTS = 8;
const IMAGE_MAGIC = {
  png: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  jpeg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};

function validateProfileField(field, value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field}: invalid value`);
  switch (field) {
    case 'nickname': {
      const v = value.trim().replace(/\s+/g, ' ');
      if (!/^[\p{L}\p{N}_ .-]{3,20}$/u.test(v)) {
        throw new Error('Ник: 3–20 символов, буквы, цифры, пробел, _ . -');
      }
      return v;
    }
    case 'avatar': {
      if (value.length > AVATAR_MAX_CHARS) throw new Error('Аватар слишком большой');
      const m = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
      if (!m || !IMAGE_MAGIC[m[1]](Buffer.from(m[2], 'base64'))) throw new Error('Аватар: нужен PNG, JPEG или WebP');
      return value;
    }
    case 'banner': {
      const g = value.match(/^gradient:(\d{1,2})$/);
      if (g && Number(g[1]) < BANNER_GRADIENTS) return value;
      if (/^game:\d{1,12}$/.test(value)) return value;
      throw new Error('banner: invalid value');
    }
    case 'accent':
      if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase();
      throw new Error('accent: invalid value');
  }
}

router.get('/api/profile', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json(db.getProfile(user.email));
});

// Avatar bytes by content hash (friend lists link here). The 128-bit hash
// is only handed out to friends; the bytes never change for a given hash.
router.get('/api/avatar/:hash', (req, res) => {
  if (!/^[0-9a-f]{32}$/.test(req.params.hash)) return res.status(404).end();
  const m = db.getAvatarByHash(req.params.hash)?.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.send(Buffer.from(m[2], 'base64'));
});

// Cosmetic only (nickname/avatar/banner/accent), so the website may edit it
// too — same validation and rate limit as the launcher.
router.post('/api/profile', profileLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const next = { ...db.getProfile(user.email) };
  try {
    for (const field of ['nickname', 'avatar', 'banner', 'accent']) {
      if (req.body && field in req.body) next[field] = validateProfileField(field, req.body[field]);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (next.nickname && db.isNicknameTaken(next.nickname, user.email)) {
    return res.status(409).json({ error: 'Этот ник уже занят' });
  }
  res.json(db.saveProfile(user.email, next));
});

// Daily-login sapphire streak: call once per app session/day. Idempotent —
// second call same UTC day just reports { alreadyClaimed: true }, no double award.
router.post('/api/claim-daily', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  res.json(db.claimDailyLogin(user.email));
});

router.post('/api/check-limit', (req, res) => {
  let user = requireAuth(req, res);
  if (!user) return;
  user = refreshUserStatus({ ...user });
  db.saveUser(user);
  // Already activated (or rented) games re-download for free — see
  // chargeActivation in routes/files.js, which is what actually spends a slot.
  const gameId = req.body?.game_id != null ? String(req.body.game_id) : null;
  if (gameId && (db.hasUserActivation(user.email, gameId) || hasRental(user, gameId)))
    return res.json({ allowed: true, remaining: null });

  const baseLimit  = TIER_LIMITS[user.tier] ?? 1;
  const totalLimit = baseLimit + (user.extra_activations || 0);
  if (user.activations_this_cycle < totalLimit) {
    return res.json({ allowed: true, remaining: totalLimit - user.activations_this_cycle });
  }
  const timeLeft = CYCLE_TIME - (Date.now() - user.last_cycle_start);
  res.status(403).json({ allowed: false, error: 'Limit reached', reset_in: timeLeft });
});

// Launchers call this after an install. The slot is now spent (and the game
// recorded under its catalog name) by the .lua download itself —
// chargeActivation in routes/files.js — so this only answers success. It used
// to count here too, trusting a client that could simply not call it, and
// stored whatever game_name the client sent into the public top-games list.
router.post('/api/confirm-activation', (req, res) => {
  if (!requireAuth(req, res)) return;
  res.json({ success: true });
});

// Launcher → server mirror of the local library (nova_installed_games): games
// the launcher no longer has drop off the account's history (a reinstall then
// spends a slot again). It can't add games — a history row means "activated,
// re-download free". Launcher token only; unknown ids drop.
router.post('/api/sync-library', profileLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const ids = req.body?.game_ids;
  if (!Array.isArray(ids) || ids.length > 1000) return res.status(400).json({ error: 'game_ids must be an array (max 1000)' });
  const seen = new Set();
  const games = [];
  for (const raw of ids) {
    const id = String(raw);
    if (seen.has(id) || !catalog.GAME_NAMES.has(id)) continue;
    seen.add(id);
    games.push({ id, name: catalog.GAME_NAMES.get(id) });
  }
  db.syncUserLibrary(user.email, games);
  res.json({ synced: games.length });
});

// The caller's own activation history, newest first — read-only, so the web
// profile may use it.
router.get('/api/my-activations', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  res.json({
    items: db.getUserActivations(user.email).map((r) => ({
      game_id: r.game_id,
      game_name: r.game_name,
      activated_at: new Date(r.activated_at).toISOString(),
    })),
  });
});

router.get('/api/top-games', (req, res) => {
  try {
    const top = db.getTopGames(10);
    res.json(top);
  } catch {
    res.json([]);
  }
});

// Launcher devices of this account (lib/auth.js "Launcher devices"). The
// website shows them with a "remove" button; removing signs that PC out and
// frees its slot, and counts as the device swap (once per DEVICE_SWAP_MS).
router.get('/api/devices', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const at = deviceSwapAvailableAt(user.email);
  res.json({
    max: MAX_DEVICES,
    devices: devicesView(user.email, req._jwt.did),
    swap_available_at: at > Date.now() ? new Date(at).toISOString() : null,
  });
});

router.post('/api/devices/remove', profileLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const id = String(req.body?.id ?? '');
  if (!db.listDevices(user.email).some((d) => d.id === id)) return res.status(404).json({ error: 'Device not found' });
  const at = deviceSwapAvailableAt(user.email);
  if (at > Date.now()) return res.status(429).json({ error: 'Too soon', next_at: new Date(at).toISOString() });
  db.removeDevice(user.email, id);
  db.setHwidResetAt(user.email);
  console.log(`[ACCOUNT] ${user.email} removed device ${id.slice(0, 8)}`);
  res.json({ success: true });
});

// "Сменил ПК" on the website profile (pre-device launchers): frees the hardware binding, once per 30
// days; the next launcher login (password) binds the new machine. Admins can
// always do it from the Discord panel.
const HWID_SELF_RESET_MS = 30 * 24 * 60 * 60 * 1000;
router.post('/api/unbind-hwid', profileLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  if (String(user.hwid).startsWith('unbound:')) return res.json({ success: true, already: true });
  const last = db.getHwidResetAt(user.email);
  if (last && Date.now() - last < HWID_SELF_RESET_MS)
    return res.status(429).json({ error: 'Too soon', next_at: new Date(last + HWID_SELF_RESET_MS).toISOString() });
  db.rebindHwid(user.email, `unbound:${user.email}`);
  db.setHwidResetAt(user.email);
  console.log(`[ACCOUNT] ${user.email} unbound its hardware`);
  res.json({ success: true });
});

module.exports = router;
