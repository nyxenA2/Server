'use strict';
// Short-lived "I am a beta tester" tickets. The launcher's updater check cannot
// carry the account token (it never leaves the Rust side), so the launcher asks
// /api/beta/ticket for one of these and sends it as X-Beta-Ticket to /updater.
const crypto = require('crypto');

const TTL_MS = 10 * 60 * 1000;
const tickets = new Map(); // ticket -> expiry

function issueTicket() {
  const now = Date.now();
  for (const [t, exp] of tickets) if (exp < now) tickets.delete(t);
  const ticket = crypto.randomBytes(24).toString('hex');
  tickets.set(ticket, now + TTL_MS);
  return ticket;
}

function ticketValid(ticket) {
  const exp = typeof ticket === 'string' ? tickets.get(ticket) : null;
  return !!exp && exp > Date.now();
}

module.exports = { issueTicket, ticketValid };
