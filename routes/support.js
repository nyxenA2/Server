'use strict';
// Error reports from the launcher profile, and the beta-tester list.
//   POST /api/reports               player: send diagnostics to the developers
//   GET  /api/admin/reports[/:id]   admin: read them (x-admin-secret)
//   DELETE /api/admin/reports/:id
//   GET  /api/beta/ticket           player: { beta, ticket } — the ticket proves "beta" to /updater
//   GET/POST /api/admin/beta        admin: list / { nickname|email, enabled }
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { requireAuth, isAdmin, normEmail } = require('../lib/auth');
const { adminLimiter } = require('../lib/limiters');
const beta = require('../lib/beta');

const router = express.Router();

const NOTE_MAX = 1000;
const FIELD_MAX = 60 * 1024;
const REPORT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const reportLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 6, message: { error: 'Слишком много отчётов, попробуй позже' } });
const ticketLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, message: { error: 'Too many requests' } });

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

router.post('/api/reports', reportLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const b = req.body ?? {};
  const payload = JSON.stringify({
    clientLog: text(b.clientLog, FIELD_MAX),
    diagnostics: text(typeof b.diagnostics === 'string' ? b.diagnostics : JSON.stringify(b.diagnostics ?? null), FIELD_MAX),
  });
  const id = db.addReport(user.email, {
    version: text(b.version, 32) || null,
    channel: db.isBetaTester(user.email) ? 'beta' : 'stable',
    note: text(b.note, NOTE_MAX).trim() || null,
    payload,
  });
  res.json({ id });
});

router.get('/api/admin/reports', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.listReports(req.query.limit).map((r) => ({ ...r, nickname: db.getProfile(r.email).nickname })));
});

router.get('/api/admin/reports/:id', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const r = db.getReport(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json({ ...r, nickname: db.getProfile(r.email).nickname, payload: JSON.parse(r.payload) });
});

router.delete('/api/admin/reports/:id', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ success: db.deleteReport(req.params.id) });
});

setInterval(() => db.pruneReports(REPORT_TTL_MS), 6 * 60 * 60 * 1000).unref();

router.get('/api/beta/ticket', ticketLimiter, (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const isBeta = db.isBetaTester(user.email);
  res.json({ beta: isBeta, ticket: isBeta ? beta.issueTicket(user.email) : null });
});

router.get('/api/admin/beta', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  res.json(db.listBetaTesters().map((t) => ({ ...t, nickname: db.getProfile(t.email).nickname })));
});

router.post('/api/admin/beta', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { nickname, email, enabled } = req.body ?? {};
  const target = email ? normEmail(email) : typeof nickname === 'string' ? db.getEmailByNickname(nickname)?.email : null;
  if (!target || !db.getUserByEmail(target)) return res.status(404).json({ error: 'Account not found' });
  db.setBetaTester(target, enabled !== false);
  res.json({ success: true, email: target, beta: db.isBetaTester(target) });
});

module.exports = router;
