// P2P lobby rooms + WebRTC signaling (SDP/ICE relay) + TURN credentials.
// Mounted from server.js next to friends.js and reuses its SSE stream
// (/api/events): room changes and signaling arrive as events, the client
// answers with plain POSTs. Rooms live in process memory only — a restart
// empties them and clients simply re-create (same trade-off as presence).
//
// Identity outward is the nickname only; emails never leave the server.
const crypto    = require('crypto');
const rateLimit = require('express-rate-limit');
const { WebSocketServer } = require('ws');
const { userFromBearer } = require('./lib/auth');
const { inUseElsewhere } = require('./lib/sessions');

const MAX_ROOMS        = 500;
const MAX_ROOM_PLAYERS = 16;
const MAX_SIGNAL_BYTES = 8 * 1024;
const KINDS            = new Set(['offer', 'answer', 'ice', 'hello']); // hello: "my answer side is up, (re)send your offer"
const MODES            = new Set(['off', 'net', 'game']);
// What a member's own launcher reports about its lobby network, so the others can say why there is no link.
const NET_STATES       = new Set(['off', 'starting', 'ready', 'adapter', 'error']);
const CODE_RE          = /^[A-Za-z0-9_-]{1,32}$/; // a Photon room code shared in a lobby
const TURN_TTL_S       = 3600;

module.exports = function mountRooms(app, { requireAuth, isDiscordBot, db, friends, gameName, isOnlineGame, gameNetwork = () => null }) {
  const { send, statusOf, avatarUrl, friendByHandle } = friends;
  const rooms = new Map(); // id -> { id, appId, name, host, max, members:Set<email>, slots:Map<email,1..16>, mode: 'off'|'net'|'game', createdAt }
  const roomOf = new Map(); // email -> roomId
  const offlineSince = new Map(); // email -> first time seen without presence (see the sweep below)

  const nickOf = (email) => db.getProfile(email).nickname;
  const view = (r) => ({
    id: r.id, appId: r.appId, game: gameName(r.appId), name: r.name,
    host: nickOf(r.host), players: r.members.size, max: r.max,
    members: [...r.members].map(nickOf),
    // Stable per-member slot = last octet of the virtual LAN address (10.77.0.<slot>).
    slots: Object.fromEntries([...r.members].map((m) => [nickOf(m), r.slots.get(m)])),
    avatars: Object.fromEntries([...r.members].map((m) => [nickOf(m), avatarUrl(m)])),
    // Host-controlled: 'off' | 'net' (virtual LAN only) | 'game' (LAN + game patch). Every member's launcher follows it.
    mode: r.mode,
    // Photon games: the in-game room code a member shared ('' = none yet), and
    // the catalog's launch options that open the game into it ({code}), if any.
    network: gameNetwork(r.appId)?.network ?? null,
    joinArgs: gameNetwork(r.appId)?.joinArgs ?? null,
    code: r.code,
    // Each member's own network state (NET_STATES); a member missing here hasn't reported (older launcher).
    net: Object.fromEntries([...r.members].filter((m) => r.net.has(m)).map((m) => [nickOf(m), r.net.get(m)])),
  });
  const freeSlot = (r) => { const used = new Set(r.slots.values()); let n = 1; while (used.has(n)) n++; return n; };
  const broadcast = (r, event, except) => { for (const m of r.members) if (m !== except) send(m, event); };

  // Host leaving closes the room: only the host sets the network mode and
  // starts the game for everyone, and a lobby nobody can steer is no use.
  function leave(email) {
    const r = rooms.get(roomOf.get(email));
    roomOf.delete(email);
    offlineSince.delete(email);
    closeRelay(email);
    if (!r) return;
    r.members.delete(email);
    r.slots.delete(email);
    r.net.delete(email);
    if (r.host === email) {
      for (const m of r.members) { roomOf.delete(m); closeRelay(m); }
      for (const m of [...r.members, email]) send(m, { type: 'room_closed', roomId: r.id }); // incl. the host's own helper
      rooms.delete(r.id);
      return;
    }
    if (!r.members.size) { rooms.delete(r.id); return; }
    broadcast(r, { type: 'room', room: view(r), left: nickOf(email) });
  }

  const roomLimiter   = rateLimit({ windowMs: 10 * 60 * 1000, max: 60,  message: { error: 'Слишком много действий, попробуй позже' } });
  const signalLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 1200, message: { error: 'Слишком много сигналов, попробуй позже' } });

  app.get('/api/rooms', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const appId = req.query.appId ? String(req.query.appId) : null;
    res.json({ rooms: [...rooms.values()].filter((r) => !appId || r.appId === appId).map(view) });
  });

  // The caller's own room (launcher restart / second device), or null.
  app.get('/api/rooms/me', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    res.json({ room: r ? view(r) : null });
  });

  app.post('/api/rooms', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const appId = String(req.body?.appId ?? '');
    if (!gameName(appId)) return res.status(400).json({ error: 'Неизвестная игра' });
    // A lobby only makes sense for a game with an online mode.
    if (!isOnlineGame(appId)) {
      return res.status(400).json({ error: gameNetwork(appId)?.network === 'addon'
        ? 'Эта игра играется по сети через «Дополнение» на её странице, лобби не нужно'
        : 'В этой игре нет сетевой игры' });
    }
    if (!nickOf(user.email)) return res.status(400).json({ error: 'Сначала задай ник в профиле' });
    if (rooms.size >= MAX_ROOMS) return res.status(503).json({ error: 'Слишком много комнат' });
    const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 40) : `${nickOf(user.email)}`;
    const max = Math.min(Math.max(Number(req.body?.max) || 4, 2), MAX_ROOM_PLAYERS);
    leave(user.email); // one room per account
    const r = { id: crypto.randomBytes(4).toString('hex'), appId, name, host: user.email, max, members: new Set([user.email]), slots: new Map([[user.email, 1]]), mode: 'off', code: '', net: new Map(), createdAt: Date.now() };
    rooms.set(r.id, r);
    roomOf.set(user.email, r.id);
    res.json({ room: view(r) });
  });

  app.post('/api/rooms/:id/join', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(req.params.id);
    if (!r) return res.status(404).json({ error: 'Комната не найдена' });
    if (!nickOf(user.email)) return res.status(400).json({ error: 'Сначала задай ник в профиле' });
    if (r.members.has(user.email)) return res.json({ room: view(r) });
    if (r.members.size >= r.max) return res.status(409).json({ error: 'Комната заполнена' });
    leave(user.email);
    r.slots.set(user.email, freeSlot(r));
    r.members.add(user.email);
    roomOf.set(user.email, r.id);
    broadcast(r, { type: 'room', room: view(r), joined: nickOf(user.email) }, user.email);
    res.json({ room: view(r) });
  });

  // A member asks a friend into the room from the launcher's friends list. The
  // friend gets a `room_invite` event (a toast with a Join button); joining is the
  // normal /join, so a room that has closed or filled up since just answers 404/409.
  app.post('/api/rooms/invite', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в лобби' });
    const guest = friendByHandle(req.body?.nickname, user.email);
    if (!guest) return res.status(404).json({ error: 'Друг не найден' });
    if (r.members.has(guest)) return res.status(409).json({ error: 'Уже в лобби' });
    if (r.members.size >= r.max) return res.status(409).json({ error: 'Лобби заполнено' });
    const st = statusOf(guest);
    if (st === 'offline') return res.status(409).json({ error: 'Друг не в сети' });
    if (st === 'dnd') return res.status(409).json({ error: 'Друг не принимает приглашения' });
    send(guest, { type: 'room_invite', from: nickOf(user.email), roomId: r.id, game: gameName(r.appId), code: r.code || null });
    res.json({ success: true });
  });

  // Host switches the game network mode for the whole room; members get the new room view.
  app.post('/api/rooms/mode', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (r.host !== user.email) return res.status(403).json({ error: 'Режим сети включает только хост' });
    if (!MODES.has(req.body?.mode)) return res.status(400).json({ error: 'mode: off | net | game' });
    r.mode = req.body.mode;
    broadcast(r, { type: 'room', room: view(r) }, user.email);
    res.json({ room: view(r) });
  });

  // A member's launcher reports its own lobby network state; the others get the new room view.
  app.post('/api/rooms/net', signalLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (!NET_STATES.has(req.body?.state)) return res.status(400).json({ error: 'state: off | starting | ready | adapter | error' });
    if (r.net.get(user.email) !== req.body.state) {
      r.net.set(user.email, req.body.state);
      broadcast(r, { type: 'room', room: view(r) }, user.email);
    }
    res.json({ room: view(r) });
  });

  // Any member shares the in-game room code of a Photon game ('' clears it);
  // everyone else gets the new room view.
  app.post('/api/rooms/code', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (gameNetwork(r.appId)?.network !== 'photon_cloud') return res.status(400).json({ error: 'Этой игре код комнаты не нужен' });
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (code && !CODE_RE.test(code)) return res.status(400).json({ error: 'Код: латиница, цифры, - и _, до 32 символов' });
    r.code = code;
    broadcast(r, { type: 'room', room: view(r) }, user.email);
    res.json({ room: view(r) });
  });

  // Host: "start the game" for everyone — each member's launcher launches it
  // (when its own network and game patch are ready, else it says so).
  app.post('/api/rooms/launch', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (r.host !== user.email) return res.status(403).json({ error: 'Запускает игру у всех только хост' });
    broadcast(r, { type: 'room_launch', roomId: r.id }, user.email);
    res.json({ success: true });
  });

  app.post('/api/rooms/leave', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    leave(user.email);
    res.json({ success: true });
  });

  // SDP / ICE relay. Only between members of the sender's own room.
  app.post('/api/rooms/signal', signalLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    const { to, kind, data } = req.body ?? {};
    if (!KINDS.has(kind) || typeof to !== 'string') return res.status(400).json({ error: 'kind: offer | answer | ice | hello, to: ник' });
    if (JSON.stringify(data ?? null).length > MAX_SIGNAL_BYTES) return res.status(413).json({ error: 'Слишком большой сигнал' });
    const target = [...r.members].find((m) => m !== user.email && nickOf(m) === to);
    if (!target) return res.status(404).json({ error: 'Игрока нет в комнате' });
    send(target, { type: 'signal', roomId: r.id, from: nickOf(user.email), kind, data });
    res.json({ success: true });
  });

  // Ephemeral coturn credentials (use-auth-secret). Empty list of TURN
  // servers until TURN_SECRET is configured — clients then rely on STUN and
  // the UDP relay from friends.js.
  app.get('/api/rooms/ice', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const host = process.env.TURN_HOST || 'api.grimunlocked.cc';
    const iceServers = [{ urls: `stun:${host}:3478` }];
    const secret = process.env.TURN_SECRET;
    if (secret) {
      const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_S}:${crypto.createHash('sha256').update(user.email).digest('hex').slice(0, 16)}`;
      const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
      iceServers.push({ urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`], username, credential });
    }
    res.json({ ttl: TURN_TTL_S, iceServers });
  });

  // Polled by the Discord bot (the VPS can't reach Discord, so the bot pulls).
  app.get('/api/discord/rooms', (req, res) => {
    if (!isDiscordBot(req)) return res.status(403).json({ error: 'forbidden' });
    res.json({ rooms: [...rooms.values()].map(view) });
  });

  // Members whose launcher vanished drop out of their room — after a grace
  // period. A flaky connection loses presence for a minute or two; dropping
  // right away closed the host's room for everyone mid-game, and the only way
  // back was relaunching the game. A member whose network helper still holds
  // its relay socket is plainly alive.
  const ROOM_GRACE_MS = 3 * 60 * 1000;
  setInterval(() => {
    const now = Date.now();
    for (const email of [...roomOf.keys()]) {
      if (statusOf(email) !== 'offline' || relays.has(email)) { offlineSince.delete(email); continue; }
      if (!offlineSince.has(email)) offlineSince.set(email, now);
      else if (now - offlineSince.get(email) > ROOM_GRACE_MS) leave(email);
    }
  }, 15 * 1000).unref();

  // ── Packet relay over WebSocket (wss://…/api/rooms/relay?room=<id>) ──────────
  // The last resort of the virtual LAN, on the port nothing blocks (443): when
  // two members have no WebRTC channel (direct and TURN both failed — some ISPs
  // and antiviruses drop the TURN port 3478), their helpers send the raw packets
  // here. Frame: 1 byte slot + IPv4 packet; the client puts the destination
  // slot there, the server swaps in the sender's slot (the receiver checks the
  // packet's source IP against it). An empty payload is a keepalive "I'm here".
  // Only between members of one lobby, rate- and size-limited.
  const RELAY_MAX_PKT = 1500;
  const RELAY_MAX_PPS = 2000; // per connection; a game at 128 tick to 6 players is ~800
  const relays = new Map(); // email -> ws
  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_PKT + 1, perMessageDeflate: false });
  function closeRelay(email) {
    const ws = relays.get(email);
    if (!ws) return;
    relays.delete(email);
    ws.close(1000, 'left the lobby');
  }
  function attachRelay(server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://local');
      if (url.pathname !== '/api/rooms/relay') return socket.destroy();
      const auth = userFromBearer(req.headers.authorization);
      const r = auth && rooms.get(url.searchParams.get('room') || '');
      if (!auth || !r || !r.members.has(auth.user.email) || inUseElsewhere({ _jwt: auth.decoded }, auth.user.email)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const email = auth.user.email;
        relays.get(email)?.close(1000, 'replaced');
        relays.set(email, ws);
        let windowStart = 0, count = 0;
        ws.on('message', (data, isBinary) => {
          if (!isBinary || data.length < 1 || data.length > RELAY_MAX_PKT + 1) return;
          const now = Date.now();
          if (now - windowStart >= 1000) { windowStart = now; count = 0; }
          if (++count > RELAY_MAX_PPS) return;
          const room = rooms.get(roomOf.get(email));
          if (!room) return ws.close(1000, 'no lobby');
          const target = [...room.slots].find(([m, s]) => s === data[0] && m !== email)?.[0];
          const tws = target && relays.get(target);
          if (!tws || tws.readyState !== 1 || tws.bufferedAmount > 1 << 20) return;
          const out = Buffer.from(data);
          out[0] = room.slots.get(email);
          tws.send(out, { binary: true });
        });
        ws.on('close', () => { if (relays.get(email) === ws) relays.delete(email); });
        ws.on('error', () => {});
      });
    });
  }

  // Rooms live in memory only: a restart closes them (deploy.mjs warns first).
  return { count: () => rooms.size, attachRelay };
};
