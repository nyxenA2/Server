'use strict';
// Signed-in account: status, profile, daily claim, quota, library.
const express = require('express');
const db = require('../db');
const { CYCLE_TIME, TIER_LIMITS } = require('../lib/config');
const { requireAuth, freshUser, refreshUserStatus, MAX_DEVICES, devicesView, deviceSwapAvailableAt } = require('../lib/auth');
const { profileLimiter } = require('../lib/limiters');
const { catalog, hasRental } = require('../lib/catalog');

const router = express.Router();

const isUltra = (u) => u.tier === 'ULTRA' || u.tier === 'MAX';
// FREE keeps no history past one cycle.
const pruneFree = (u) => { if (u.tier === 'FREE') db.pruneExpiredFreeActivations(u.email, Date.now() - CYCLE_TIME); };

router.get('/api/user-status', (req, res) => {
  let user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  user = freshUser(user);
  pruneFree(user);
  // Caller's own Discord link (shown on the web profile).
  const discordLink = db.getDiscordLinkByEmail(user.email);
  /** @type {import('../contract/api.js').AccountStatus} */
  const status = {
    tier:             user.tier,
    activations:      user.activations_this_cycle,
    extra:            user.extra_activations,
    base_limit:       isUltra(user) ? 4 : (TIER_LIMITS[user.tier] ?? 1),
    permanent_limit:  isUltra(user) ? 1 : 0,
    permanent_activations: isUltra(user) ? db.countPermanentActivations(user.email, user.last_cycle_start) : 0,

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
  };
  res.json(status);
});

// ── Profile customization ────────────────────────────────────────────────────
// Fields optional, null = default. Avatars are small data URLs; magic bytes must match the claimed type.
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

// Avatar bytes by content hash; immutable per hash.
router.get('/api/avatar/:hash', (req, res) => {
  if (!/^[0-9a-f]{32}$/.test(req.params.hash)) return res.status(404).end();
  const m = db.getAvatarByHash(req.params.hash)?.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!m) return res.status(404).end();
  res.set({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.send(Buffer.from(m[2], 'base64'));
});

// Cosmetic only, so the website may edit too (same validation and limit).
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

// Daily streak, idempotent: repeat same UTC day returns { alreadyClaimed: true }.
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
  pruneFree(user);
  // Activated or rented games re-download free (chargeActivation in files.js).
  const gameId = req.body?.game_id != null ? String(req.body.game_id) : null;
  if (gameId && (db.hasUserActivation(user.email, gameId) || hasRental(user, gameId)))
    return res.json({ allowed: true, remaining: null });

  if (req.body?.permanent) {
    const used = isUltra(user) ? db.countPermanentActivations(user.email, user.last_cycle_start) : 1;
    if (!isUltra(user) || used >= 1) return res.status(403).json({ allowed: false, error: 'Limit reached', reset_in: CYCLE_TIME - (Date.now() - user.last_cycle_start) });
    return res.json({ allowed: true, remaining: 1 - used, permanent: true });
  }
  const baseLimit  = isUltra(user) ? 4 : (TIER_LIMITS[user.tier] ?? 1);
  const totalLimit = baseLimit + (user.extra_activations || 0);
  if (user.activations_this_cycle < totalLimit) {
    return res.json({ allowed: true, remaining: totalLimit - user.activations_this_cycle });
  }
  const timeLeft = CYCLE_TIME - (Date.now() - user.last_cycle_start);
  res.status(403).json({ allowed: false, error: 'Limit reached', reset_in: timeLeft });
});

// Slot is spent by the .lua download itself (chargeActivation); this only answers success.
router.post('/api/confirm-activation', (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const appId = req.body?.game_id ?? req.body?.app_id;
  if (req.body?.permanent && isUltra(user) && appId != null && db.hasUserActivation(user.email, appId)
    && db.countPermanentActivations(user.email, user.last_cycle_start) < 1) {
    const id = String(appId);
    db.recordUserActivation(user.email, id, catalog.GAME_NAMES.get(id) ?? id, 1);
  }
  res.json({ success: true });
});

// Mirror of the local library: drops missing games (reinstall spends a slot), never adds. Launcher token only.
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

// Own activation history, newest first (read-only).
router.get('/api/my-activations', (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  pruneFree(user);
  res.json({
    items: db.getUserActivations(user.email).map((r) => ({
      game_id: r.game_id,
      game_name: r.game_name,
      activated_at: new Date(r.activated_at).toISOString(),
      is_permanent: !!r.is_permanent,
      expires_at: r.is_permanent ? null : new Date(r.activated_at + CYCLE_TIME).toISOString(),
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

// Launcher devices; removing signs that PC out and counts as the swap (DEVICE_SWAP_MS).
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

// "Changed PC": frees the hardware binding, once per 30 days; next login binds the new machine.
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
