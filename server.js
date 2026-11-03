'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const path = require('path');
const express = require('express');
const helmet = require('helmet').default; // .default: same function, and what its CJS types export
const cors = require('cors');
const db = require('./db');
db.init();
const { PORT, HOST, PUBLIC_API } = require('./lib/config');
const { isDiscordBot, requireAuth } = require('./lib/auth');
const { globalLimiter } = require('./lib/limiters');
const { catalog, startSteamPrefetch } = require('./lib/catalog');

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.disable('x-powered-by');

const CORS_ALLOWLIST = (process.env.CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
// Server-hosted pages (e.g. /api/auth/discord/confirm) POST back to the API from its own origin.
CORS_ALLOWLIST.push(new URL(PUBLIC_API).origin);
const CORS_PATTERNS = [
  /^tauri:\/\//,
  /^https?:\/\/tauri\.localhost(?::\d+)?$/,
  /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/,
];
function corsOrigin(origin, cb) {
  // Chromium/Edge send "Origin: null" on form posts under Referrer-Policy: no-referrer.
  if (!origin || origin === 'null' || origin === 'undefined' || CORS_ALLOWLIST.includes(origin) || CORS_PATTERNS.some((re) => re.test(origin))) return cb(null, true);
  return cb(new Error('Not allowed by CORS'));
}
// The confirm page is a server-hosted HTML form POST, not cross-origin AJAX.
app.use((req, res, next) => {
  if (req.path.startsWith('/api/auth/discord/confirm')) return next();
  cors({ origin: corsOrigin })(req, res, next);
});
// Blocked origins get a clean 403, not Express's bare 500.
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') return res.status(403).json({ error: 'Forbidden' });
  next(err);
});
app.use(express.json({ limit: '1mb' }));
// Express 5 leaves req.body undefined; handlers expect {}.
app.use((req, _res, next) => { req.body ??= {}; next(); });

// Cover art is cached by browsers and capped by nginx (per_ip_art): a catalog page alone would spend the 1000/15 min budget.
app.use((req, res, next) => (req.path.startsWith('/api/art/') ? next() : globalLimiter(req, res, next)));

// Housekeeping: spent download tokens and expired login lockouts.
setInterval(() => { db.pruneExpiredDownloadTokens(); db.pruneLoginFails(); }, 5 * 60 * 1000).unref();

app.use(require('./routes/auth'));
app.use(require('./routes/discordAuth'));
app.use(require('./routes/referrals'));
app.use(require('./routes/shop'));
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

// Friends, presence, SSE, co-op, UDP relay.
const friends = require('./friends')(app, { db, requireAuth });
// Account-chip changes push to the launcher.
db.setOnStatusChange((email) => friends.send(email, { type: 'status' }));
db.setOnNotification(() => friends.sendAll({ type: 'notification' }));
// P2P rooms, signaling, TURN credentials.
const rooms = require('./rooms')(app, {
  requireAuth, isDiscordBot, db, friends,
  gameName: (id) => catalog.GAME_NAMES.get(String(id)),
  // 'addon' games: no lobbies.
  isOnlineGame: (id) => catalog.LOBBY_IDS.has(String(id)) && catalog.GAME_NETWORK.get(String(id))?.network !== 'addon',
  gameNetwork: (id) => catalog.GAME_NETWORK.get(String(id)) ?? null,
});

// Health: db, build version, open lobbies.
let deployInfo = {};
try { deployInfo = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'deploy-version.json'), 'utf8')); } catch { /* not deployed by deploy.mjs */ }
app.get('/api/health', (req, res) => {
  try {
    db.ping();
    // nginx always sets X-Real-IP; only a direct loopback call (deploy.mjs, pm2) gets build and lobby details.
    const local = !req.headers['x-real-ip'] && !req.headers['x-forwarded-for'];
    res.json(local
      ? { ok: true, ...deployInfo, rooms: rooms.count(), roomsPersist: true, online: friends.onlineCount() }
      : { ok: true, online: friends.onlineCount() });
  } catch (e) {
    console.error('[HEALTH]', e.message);
    res.status(503).json({ ok: false });
  }
});

// Catch-all: never leak stacks or paths.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Client errors keep 4xx; message stays generic.
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[ERROR]', err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
});

// Undefined state after uncaught error: log, exit, supervisor restarts (pm2/systemd/nssm).
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => console.error('[ERROR] Unhandled:', err));

// pm2 restart sends SIGINT: exit through process.exit so the lobby snapshot is written.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
process.on('exit', () => {
  try { rooms.saveRooms(); } catch (e) { console.error('[ROOMS] snapshot failed:', e.message); }
});

const server = app.listen(PORT, HOST, () => {
  console.log(`[GRIM] Сервер запущен на ${HOST}:${PORT} | Пользователей: ${db.getAllUsers().length}`);
});
// Lobby relay WebSocket (rooms.js).
rooms.attachRelay(server);
