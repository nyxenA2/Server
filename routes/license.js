'use strict';
// License bridge for the launcher.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET } = require('../lib/config');
const { tokenStillValid, refreshUserStatus } = require('../lib/auth');
const { authLimiter } = require('../lib/limiters');

const router = express.Router();

// Bridge for the launcher's subscription UI: accepts the /api/login JWT, lowercases tier; STAFF maps to the top public tier.
function mapAccountTierToLicenseTier(tier) {
  if (tier === 'STAFF') return 'max';
  return tier.toLowerCase();
}
router.post('/license/validate', authLimiter, (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.json({ tier: 'free' });
  let decoded;
  try {
    decoded = /** @type {NovaJwt} */ (jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }));
  } catch {
    return res.status(400).json({ error: 'invalid or expired token' });
  }
  const user = db.getUserByEmail(decoded.email);
  if (!user) return res.status(400).json({ error: 'unknown account' });
  if (!tokenStillValid(decoded, user)) return res.status(400).json({ error: 'token revoked' });
  res.json({ tier: mapAccountTierToLicenseTier(refreshUserStatus({ ...user }).tier.toUpperCase()) });
});

module.exports = router;
