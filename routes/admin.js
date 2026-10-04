'use strict';
// Admin routes (x-admin-secret).
const express = require('express');
const db = require('../db');
const { normEmail, isAdmin } = require('../lib/auth');
const { adminLimiter } = require('../lib/limiters');
const { reloadGamesNow } = require('../lib/catalog');

const router = express.Router();

router.post('/api/admin/add-key', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { code, type, reward_type, tier, cycles, source } = req.body;
  if (!code || !type)
    return res.status(400).json({ error: 'Missing code or type' });
  const validTypes = ['tier_upgrade', 'plus_one', 'reset_cooldown', 'multi_use', 'sapphires', 'discount'];
  if (!validTypes.includes(type))
    return res.status(400).json({ error: `Invalid type. Valid: ${validTypes.join(', ')}` });
  if (type === 'tier_upgrade' && !tier)
    return res.status(400).json({ error: 'tier required for tier_upgrade' });
  if (type === 'multi_use' && !reward_type)
    return res.status(400).json({ error: 'reward_type required for multi_use' });
  // "cycles" doubles as a plain number here — sapphire amount granted for
  // type 'sapphires', flat sapphire discount for type 'discount'. Reuses the
  // existing column instead of a schema change for either one-off type.
  if (type === 'sapphires' && !cycles)
    return res.status(400).json({ error: 'cycles (sapphire amount) required for sapphires' });
  if (type === 'discount' && !cycles)
    return res.status(400).json({ error: 'cycles (sapphire discount amount) required for discount' });
  // 'funpay' (default) = an actual paid sapphire pack — the only source that
  // pays a referral commission on redemption. Pass source: 'admin' for a
  // comp/goodwill sapphire key so it doesn't look like a real purchase in
  // someone's referral ledger and doesn't pay out real money for nothing.
  const validSources = ['funpay', 'admin'];
  if (source !== undefined && !validSources.includes(source))
    return res.status(400).json({ error: `Invalid source. Valid: ${validSources.join(', ')}` });
  const keyObj = {
    code:        String(code).trim().toUpperCase(),
    type, reward_type: reward_type ?? null,
    tier:        tier ? String(tier).toUpperCase() : null,
    cycles:      cycles ?? 1,
    used:        false, used_by: [],
    source:      source ?? 'funpay',
  };
  db.saveKey(keyObj);
  console.log(`[ADMIN] Ключ создан:`, keyObj);
  res.json({ success: true, key: keyObj });
});

router.get('/api/admin/keys', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ keys: db.getAllKeys() });
});

router.post('/api/admin/revoke-user', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByEmail(String(email).trim());
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.saveUser({ ...user, token_version: (user.token_version ?? 0) + 1 });
  console.log(`[ADMIN] Токены отозваны для ${user.email} (tv → ${(user.token_version ?? 0) + 1})`);
  res.json({ success: true });
});

// Flips an account between a regular referrer (flat 100-sapphire signup
// bonus, no purchase commission) and a promoter (55% ruble purchase commission,
// paid out manually — no auto sapphires). Manual-only by design: promoters
// are hand-picked affiliates, not something a user opts into themselves.
// Instant reset of every user's activation quota for the current 3-day
// cycle — the same thing that happens per-user automatically once their
// CYCLE_TIME elapses, just triggered for everyone right now instead of
// waiting on each user's own clock.
router.post('/api/admin/reset-activations', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const count = db.resetAllActivationCycles();
  console.log(`[ADMIN] activation cycles reset for ${count} users`);
  res.json({ success: true, count });
});

router.post('/api/admin/set-promoter', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { email, is_promoter } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });
  const user = db.getUserByEmail(normEmail(email));
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.saveUser({ ...user, is_promoter: is_promoter ? 1 : 0 });
  console.log(`[ADMIN] ${user.email} is_promoter → ${!!is_promoter}`);
  res.json({ success: true, email: user.email, is_promoter: !!is_promoter });
});

// Re-reads games.js (and rebuilds catalog.DEPOT_OWNER/KNOWN_APP_IDS/etc from it) into
// the running process without a pm2 restart — scripts/add-game.mjs edits
// games.js locally, this is the other half: scp it up, hit this, done. The
// actual game files (storage/lua, storage/manifests) still need scp'ing
// separately — this only reloads the metadata that points at them.
router.post('/api/admin/reload-games', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    res.json({ success: true, counts: reloadGamesNow() });
  } catch (e) {
    res.status(500).json({ error: `Failed to reload the catalog: ${e.message}` });
  }
});

module.exports = router;
