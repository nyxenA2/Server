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

// Throwaway inboxes: an account (and its referral sapphires) costs nothing
// with them. ponytail: a fixed list of the big public services — it can't be
// complete; move to a maintained list if farming moves to small domains.
const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'yopmail.com', 'yopmail.net', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com',
  'grr.la', '10minutemail.com', '10minutemail.net', 'temp-mail.org', 'tempmail.com', 'tempmail.net', 'tempmail.plus',
  'temp-mail.io', 'tempmailo.com', 'trashmail.com', 'trashmail.de', 'getnada.com', 'nada.email', 'dispostable.com',
  'maildrop.cc', 'throwawaymail.com', 'mohmal.com', 'emailondeck.com', 'fakeinbox.com', 'moakt.com', '1secmail.com',
  '1secmail.net', 'mail.tm', 'mail.gw', 'tmpmail.org', 'tmpmail.net', 'burnermail.io', 'mintemail.com', 'spamgourmet.com',
  'mytemp.email', 'tempr.email', 'discard.email', 'emltmp.com', 'dropmail.me', 'minuteinbox.com', 'inboxkitten.com',
]);
const isDisposableEmail = (email) => DISPOSABLE_DOMAINS.has(String(email).split('@').pop().toLowerCase());

module.exports = { tooLong, EMAIL_RE, maskEmail, isDisposableEmail };
