// P2P lobby rooms + WebRTC signaling + TURN credentials.
// Rides friends.js SSE; clients answer via POST. Rooms in memory, snapshotted across restarts (see the end). Identity outward: nickname.
const crypto    = require('crypto');
const rateLimit = require('express-rate-limit').default; // .default: same function, and what its CJS types export
const { WebSocketServer } = require('ws');
const { userFromBearer } = require('./lib/auth');
const { inUseElsewhere } = require('./lib/sessions');
const { PUBLIC_HOST } = require('./lib/config');

const MAX_ROOMS        = 500;
const MAX_ROOM_PLAYERS = 16;
const MAX_SIGNAL_BYTES = 8 * 1024;
const KINDS            = new Set(['offer', 'answer', 'ice', 'hello']); // hello: "my answer side is up, (re)send your offer"
const MODES            = new Set(['off', 'net', 'game']);
// Member-reported lobby network state.
const NET_STATES       = new Set(['off', 'starting', 'ready', 'adapter', 'error']);
const CODE_RE          = /^[A-Za-z0-9_-]{1,32}$/; // a Photon room code shared in a lobby
const TURN_TTL_S       = 3600;

module.exports = function mountRooms(app, { requireAuth, isDiscordBot, db, friends, gameName, isOnlineGame, gameNetwork = /** @type {(id: string) => { network?: 'photon_cloud' | 'addon', joinArgs?: string | null } | null} */ ((_id) => null) }) {
  const { send, statusOf, avatarUrl, friendByHandle } = friends;
  const rooms = new Map(); // id -> { id, appId, name, host, max, members:Set<email>, slots:Map<email,1..16>, mode: 'off'|'net'|'game', createdAt }
  const roomOf = new Map(); // email -> roomId
  const offlineSince = new Map(); // email -> first time seen without presence (see the sweep below)

  const nickOf = (email) => db.getNickname(email);
  /** @returns {import('./contract/api.js').RoomView} */
  const view = (r) => {
    const nicks = [...r.members].map((m) => [m, nickOf(m)]); // one lookup per member
    const net = gameNetwork(r.appId);
    return {
      id: r.id, appId: r.appId, game: gameName(r.appId), name: r.name,
      host: nicks.find(([m]) => m === r.host)?.[1] ?? nickOf(r.host), players: r.members.size, max: r.max,
      members: nicks.map(([, n]) => n),
      // Per-member slot: last octet of 10.77.0.<slot>.
      slots: Object.fromEntries(nicks.map(([m, n]) => [n, r.slots.get(m)])),
      avatars: Object.fromEntries(nicks.map(([m, n]) => [n, avatarUrl(m)])),
      // Host-set: 'off' | 'net' | 'game'; members follow.
      mode: r.mode,
      // Photon: shared in-game room code ('' = none) and catalog launch args ({code}).
      network: net?.network ?? null,
      joinArgs: net?.joinArgs ?? null,
      code: r.code,
      // Member network state (NET_STATES); missing = older launcher.
      net: Object.fromEntries(nicks.filter(([m]) => r.net.has(m)).map(([m, n]) => [n, r.net.get(m)])),
    };
  };
  const freeSlot = (r) => { const used = new Set(r.slots.values()); let n = 1; while (used.has(n)) n++; return n; };
  const broadcast = (r, event, except) => { for (const m of r.members) if (m !== except) send(m, event); };

  // Host leaving closes the room: only the host steers it.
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
    const user = requireAuth(req, res, { allowWeb: true });
    if (!user) return;
    const appId = req.query.appId ? String(req.query.appId) : null;
    // The website only looks: no in-game room codes or slots for web tokens.
    const web = req._jwt.scope === 'web';
    const out = (r) => (web ? { ...view(r), code: '', slots: {}, net: {} } : view(r));
    res.json({ rooms: [...rooms.values()].filter((r) => !appId || r.appId === appId).map(out) });
  });

  // Caller's own room, or null.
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
    // Lobby needs a game with online mode.
    if (!isOnlineGame(appId)) {
      return res.status(400).json({ error: gameNetwork(appId)?.network === 'addon'
        ? 'Эта игра играется по сети через «Дополнение» на её странице, лобби не нужно'
        : 'В этой игре нет сетевой игры' });
    }
    if (!nickOf(user.email)) return res.status(400).json({ error: 'Сначала задай ник в профиле' });
    if (rooms.size >= MAX_ROOMS) return res.status(503).json({ error: 'Слишком много комнат' });
    // Markdown/mention characters dropped: the name is posted in the bot's Discord room feed (masked phishing links).
    const clean = typeof req.body?.name === 'string' ? req.body.name.replace(/[\p{Cc}[\]()*_~`|>#@\\<:]/gu, '').trim().slice(0, 40) : '';
    const name = clean || `${nickOf(user.email)}`;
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
    const room = view(r);
    broadcast(r, { type: 'room', room, joined: nickOf(user.email) }, user.email);
    res.json({ room });
  });

  // Invite a friend: `room_invite` event; join is the normal /join (404/409 if gone).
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

  // Host sets the network mode for the room.
  app.post('/api/rooms/mode', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (r.host !== user.email) return res.status(403).json({ error: 'Режим сети включает только хост' });
    if (!MODES.has(req.body?.mode)) return res.status(400).json({ error: 'mode: off | net | game' });
    r.mode = req.body.mode;
    const room = view(r);
    broadcast(r, { type: 'room', room }, user.email);
    res.json({ room });
  });

  // Member reports its network state.
  app.post('/api/rooms/net', signalLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (!NET_STATES.has(req.body?.state)) return res.status(400).json({ error: 'state: off | starting | ready | adapter | error' });
    const changed = r.net.get(user.email) !== req.body.state;
    r.net.set(user.email, req.body.state);
    const room = view(r);
    if (changed) broadcast(r, { type: 'room', room }, user.email);
    res.json({ room });
  });

  // Member shares the Photon room code ('' clears).
  app.post('/api/rooms/code', roomLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    if (gameNetwork(r.appId)?.network !== 'photon_cloud') return res.status(400).json({ error: 'Этой игре код комнаты не нужен' });
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (code && !CODE_RE.test(code)) return res.status(400).json({ error: 'Код: латиница, цифры, - и _, до 32 символов' });
    r.code = code;
    const room = view(r);
    broadcast(r, { type: 'room', room }, user.email);
    res.json({ room });
  });

  // Host starts the game for everyone.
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

  // SDP/ICE relay between room members only.
  app.post('/api/rooms/signal', signalLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const r = rooms.get(roomOf.get(user.email));
    if (!r) return res.status(409).json({ error: 'Ты не в комнате' });
    const { to, kind, data } = req.body ?? {};
    if (!KINDS.has(kind) || typeof to !== 'string') return res.status(400).json({ error: 'kind: offer | answer | ice | hello, to: ник' });
    if (JSON.stringify(data ?? null).length > MAX_SIGNAL_BYTES) return res.status(413).json({ error: 'Слишком большой сигнал' });
    let target = null; // lookups only until the addressee is found (one per ICE candidate otherwise adds up)
    for (const m of r.members) if (m !== user.email && nickOf(m) === to) { target = m; break; }
    if (!target) return res.status(404).json({ error: 'Игрока нет в комнате' });
    send(target, { type: 'signal', roomId: r.id, from: nickOf(user.email), kind, data });
    res.json({ success: true });
  });

  // Ephemeral coturn credentials; empty until TURN_SECRET is set.
  app.get('/api/rooms/ice', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const host = process.env.TURN_HOST || PUBLIC_HOST;
    /** @type {{ urls: string | string[], username?: string, credential?: string }[]} */
    const iceServers = [{ urls: `stun:${host}:3478` }];
    const secret = process.env.TURN_SECRET;
    // Relay creds only for a verified account inside a lobby: otherwise any cheap account gets a UDP relay to anywhere.
    if (secret && user.email_verified === 1 && roomOf.has(user.email)) {
      const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_S}:${crypto.createHash('sha256').update(user.email).digest('hex').slice(0, 16)}`;
      const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
      iceServers.push({ urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`], username, credential });
    }
    res.json({ ttl: TURN_TTL_S, iceServers });
  });

  // Polled by the Discord bot (VPS can't reach Discord).
  app.get('/api/discord/rooms', (req, res) => {
    if (!isDiscordBot(req)) return res.status(403).json({ error: 'forbidden' });
    res.json({ rooms: [...rooms.values()].map(view) });
  });

  // Drop vanished members after a grace period: flaky links must not close the host's room. A live relay socket counts as alive.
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
  // Last-resort LAN relay on 443 when WebRTC and TURN fail. Frame: 1 byte slot + IPv4 packet;
  // client sets destination slot, server swaps in the sender's. Empty payload = keepalive. Members of one lobby, rate/size-limited.
  const RELAY_MAX_PKT = 1500;
  const RELAY_MAX_PPS = 2000; // per connection; a game at 128 tick to 6 players is ~800
  /** @type {Map<string, import('ws').WebSocket>} */
  const relays = new Map(); // email -> ws
  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_PKT + 1, perMessageDeflate: false });
  function closeRelay(email) {
    const ws = relays.get(email);
    if (!ws) return;
    relays.delete(email);
    ws.close(1000, 'left the lobby');
  }
  /** @param {import('http').Server} server */
  function attachRelay(server) {
    server.on('upgrade', (req, socket, head) => {
      // Pre-auth: a reset socket or a bad request-target (`GET //`) must not reach uncaughtException (process.exit).
      socket.on('error', () => {});
      let url;
      try { url = new URL(req.url ?? '', 'http://local'); } catch { return socket.destroy(); }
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
          if (!isBinary || !Buffer.isBuffer(data) || data.length < 1 || data.length > RELAY_MAX_PKT + 1) return;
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

  // ── Restarts keep lobbies: snapshot on exit (server.js) and every 30 s, restored on start ──
  // Members come back within ROOM_GRACE_MS (launchers reconnect and re-post presence) or the sweep above drops them.
  const SNAPSHOT_KEY = 'rooms';
  const SNAPSHOT_MAX_AGE_MS = 10 * 60 * 1000; // down longer than this: the players are gone, start empty
  function saveRooms() {
    const list = [...rooms.values()].map((r) => ({ ...r, members: [...r.members], slots: [...r.slots], net: [...r.net] }));
    db.setState(SNAPSHOT_KEY, JSON.stringify({ at: Date.now(), rooms: list }));
  }
  try {
    const snap = JSON.parse(db.getState(SNAPSHOT_KEY) ?? 'null');
    if (snap && Date.now() - snap.at <= SNAPSHOT_MAX_AGE_MS) {
      for (const s of snap.rooms) {
        const r = { ...s, members: new Set(s.members), slots: new Map(s.slots), net: new Map(s.net) };
        rooms.set(r.id, r);
        for (const m of r.members) roomOf.set(m, r.id);
      }
      if (rooms.size) console.log(`[ROOMS] restored ${rooms.size} lobbies`);
    }
  } catch (e) {
    console.error('[ROOMS] snapshot ignored:', e.message);
  }
  setInterval(saveRooms, Number(process.env.ROOMS_SNAPSHOT_MS) || 30 * 1000).unref(); // env: selftest

  return { count: () => rooms.size, saveRooms, attachRelay };
};
