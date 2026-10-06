'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const db = require('./db');
db.init();
const { PORT, HOST } = require('./lib/config');
const { isDiscordBot, requireAuth } = require('./lib/auth');
const { globalLimiter } = require('./lib/limiters');
const { catalog, startSteamPrefetch } = require('./lib/catalog');

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.disable('x-powered-by');

const CORS_ALLOWLIST = (process.env.CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
function corsOrigin(origin, cb) {
  if (!origin) return cb(null, true);
  if (CORS_ALLOWLIST.includes(origin)) return cb(null, true);
  if (/^tauri:\/\//.test(origin)) return cb(null, true);
  if (/^https?:\/\/tauri\.localhost(?::\d+)?$/.test(origin)) return cb(null, true);
  if (/^http:\/\/localhost(?::\d+)?$/.test(origin)) return cb(null, true);
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(origin)) return cb(null, true);
  return cb(new Error('Not allowed by CORS'));
}
app.use(cors({ origin: corsOrigin }));
// cors() rejects a disallowed Origin by calling next(err) — with no handler
// for that, Express's default handler turned every off-allowlist request
// into a bare 500 instead of a clean, expected 403.
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') return res.status(403).json({ error: 'Forbidden' });
  next(err);
});
app.use(express.json({
  limit: '1mb',
  // Crypto Pay signs the exact bytes it sent (routes/pay.js).
  verify: (req, _res, buf) => { if (req.url.startsWith('/api/pay/')) req.rawBody = buf; },
}));
// Express 5 leaves req.body undefined when no parser ran (no JSON body);
// the handlers destructure it, so keep Express 4's empty-object default.
app.use((req, _res, next) => { req.body ??= {}; next(); });

app.use(globalLimiter);

// Housekeeping: spent download tokens and expired login lockouts.
setInterval(() => { db.pruneExpiredDownloadTokens(); db.pruneLoginFails(); }, 5 * 60 * 1000);

app.use(require('./routes/auth'));
app.use(require('./routes/referrals'));
app.use(require('./routes/shop'));
app.use(require('./routes/pay'));
app.use(require('./routes/account'));
app.use(require('./routes/admin'));
app.use(require('./routes/discord'));
app.use(require('./routes/botAdmin'));
app.use(require('./routes/games'));
app.use(require('./routes/files'));
app.use(require('./routes/updater'));
app.use(require('./routes/support'));
app.use(require('./routes/steam'));
app.use(require('./routes/license'));
startSteamPrefetch();

// Friends, presence, SSE events, co-op invites + UDP relay.
const friends = require('./friends')(app, { db, requireAuth });
// Plan/sapphire/quota changes reach the launcher's account chip as a push.
db.setOnStatusChange((email) => friends.send(email, { type: 'status' }));
db.setOnNotification(() => friends.sendAll({ type: 'notification' }));
// P2P rooms + WebRTC signaling + TURN credentials (rides friends' SSE stream).
const rooms = require('./rooms')(app, {
  requireAuth, isDiscordBot, db, friends,
  gameName: (id) => catalog.GAME_NAMES.get(String(id)),
  // 'addon' games play online only through their «Дополнение»: no lobbies for them.
  isOnlineGame: (id) => catalog.ONLINE_IDS.has(String(id)) && catalog.GAME_NETWORK.get(String(id))?.network !== 'addon',
  gameNetwork: (id) => catalog.GAME_NETWORK.get(String(id)) ?? null,
});

// Deploy health check (scripts/deploy.mjs): the database answers, which build
// runs (deploy-version.json, written by the deploy), and what a restart would
// cut off — open lobbies live in memory only.
let deployInfo = {};
try { deployInfo = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'deploy-version.json'), 'utf8')); } catch { /* not deployed by deploy.mjs */ }
app.get('/api/health', (_req, res) => {
  try {
    db.ping();
    res.json({ ok: true, ...deployInfo, rooms: rooms.count(), online: friends.onlineCount() });
  } catch (e) {
    console.error('[HEALTH]', e.message);
    res.status(503).json({ ok: false });
  }
});

// Catch-all: any route that throws/rejects without handling it itself lands
// here instead of Express's default handler, which leaks a stack trace +
// file paths to the client whenever NODE_ENV isn't 'production'.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Client mistakes (malformed JSON, body too large) keep their 4xx; the
  // message stays generic either way, never the stack or a path.
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[ERROR]', err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
});

// An uncaught exception leaves the process in an undefined state (half-written
// state, locks held, listeners detached) — logging and carrying on can serve
// wrong data or corrupt the DB. Log, then let the process manager restart us.
// NOTE: run this under a supervisor (pm2 / systemd / nssm), otherwise a crash
// stops the service instead of restarting it.
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => console.error('[ERROR] Unhandled:', err));

const server = app.listen(PORT, HOST, () => {
  console.log(`[GRIM] Сервер запущен на ${HOST}:${PORT} | Пользователей: ${db.getAllUsers().length}`);
  require('./routes/pay').startPayments();
});
// Lobby packet relay (WebSocket upgrades on /api/rooms/relay), see rooms.js.
rooms.attachRelay(server);
