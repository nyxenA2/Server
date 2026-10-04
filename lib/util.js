'use strict';
// Small pure helpers.


const tooLong = (v, n) => typeof v === 'string' && v.length > n;
const EMAIL_RE = /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/;

// Half-masks the local part of an email for display in another user's
// referral ledger — enough to recognize an account you referred yourself,
// not enough to read someone else's address off your screen.
function maskEmail(email) {
  const at = String(email).indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const visible = Math.max(1, Math.ceil(local.length / 2));
  return local.slice(0, visible) + '*'.repeat(Math.max(3, local.length - visible)) + domain;
}

module.exports = { tooLong, EMAIL_RE, maskEmail };
