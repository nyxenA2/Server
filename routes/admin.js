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
  const validTypes = ['tier_upgrade', 'plus_one', 'reset_cooldown', 'multi_use', 'sapphires'];
  if (!validTypes.includes(type))
    return res.status(400).json({ error: `Invalid type. Valid: ${validTypes.join(', ')}` });
  // STAFF never expires: a key must not be able to hand it out.
  if (type === 'tier_upgrade' && !['VIP', 'PRO', 'MAX'].includes(String(tier).toUpperCase()))
    return res.status(400).json({ error: 'tier must be VIP, PRO or MAX for tier_upgrade' });
  if (type === 'multi_use' && !reward_type)
    return res.status(400).json({ error: 'reward_type required for multi_use' });
  // "cycles" is the amount for type 'sapphires'.
  if (type === 'sapphires' && !cycles)
    return res.status(400).json({ error: 'cycles (sapphire amount) required for sapphires' });
  if (cycles !== undefined && (!Number.isInteger(cycles) || cycles < 1))
    return res.status(400).json({ error: 'cycles must be a positive integer' });
  // Default source 'admin' = comp key, no commission; 'funpay' only for real paid packs.
  const validSources = ['funpay', 'admin'];
  if (source !== undefined && !validSources.includes(source))
    return res.status(400).json({ error: `Invalid source. Valid: ${validSources.join(', ')}` });
  const keyObj = {
    code:        String(code).trim().toUpperCase(),
    type, reward_type: reward_type ?? null,
    tier:        tier ? String(tier).toUpperCase() : null,
    cycles:      cycles ?? 1,
    used:        false, used_by: [],
    source:      source ?? 'admin',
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
  const user = db.getUserByEmail(normEmail(email));
  if (!user) return res.status(404).json({ error: 'User not found' });
  db.saveUser({ ...user, token_version: (user.token_version ?? 0) + 1 });
  console.log(`[ADMIN] Токены отозваны для ${user.email} (tv → ${(user.token_version ?? 0) + 1})`);
  res.json({ success: true });
});

// Reset everyone's activation quota now.
router.post('/api/admin/reset-activations', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const count = db.resetAllActivationCycles();
  console.log(`[ADMIN] activation cycles reset for ${count} users`);
  res.json({ success: true, count });
});

// Reload games.js into the running process (no pm2 restart). Game files still need scp.
router.post('/api/admin/reload-games', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    res.json({ success: true, counts: reloadGamesNow() });
  } catch (e) {
    res.status(500).json({ error: `Failed to reload the catalog: ${e.message}` });
  }
});

module.exports = router;
