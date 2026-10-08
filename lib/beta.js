'use strict';
// Short-lived beta tickets: launcher sends X-Beta-Ticket to /updater (its updater lacks the account token).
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
