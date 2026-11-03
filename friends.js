// Friends, presence, SSE events, co-op invites + UDP relay.
// Outward identity: nickname or #id, never email. Presence/SSE in memory; the rest in SQLite.
const crypto    = require('crypto');
const dgram     = require('dgram');
const rateLimit = require('express-rate-limit').default; // .default: same function, and what its CJS types export
const sessions  = require('./lib/sessions');
const { PUBLIC_API, PUBLIC_HOST } = require('./lib/config');

const MAX_FRIENDS        = 100;
const MAX_INCOMING       = 20;
const PRESENCE_TTL_MS    = 90 * 1000;
const INVITE_TTL_MS      = 2 * 60 * 1000;
const SESSION_TTL_MS     = 6 * 60 * 60 * 1000;
const PRESENCE_STATES    = new Set(['online', 'in-game', 'dnd']);
const COOP_GAMES         = new Set(['re2r']);
const VIDEO_MODES        = new Set(['remoteplay']); // 'stream' needs P2P (concept §6), not built yet

const RELAY_PORT         = Number(process.env.RELAY_PORT ?? 27961);
const RELAY_BIND         = process.env.RELAY_BIND || '0.0.0.0';
const RELAY_PUBLIC_HOST  = process.env.RELAY_PUBLIC_HOST || PUBLIC_HOST;
const RELAY_MAGIC        = 0x4e565231; // 'NVR1'
const RELAY_HEADER       = 21;         // magic(4) + session id(16) + role(1)
const RELAY_MAX_PKT      = 256;
const RELAY_MAX_PPS      = 600;        // per session; the mod sends ~120/s

module.exports = function mountFriends(app, { db, requireAuth }) {
  const requestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: { error: 'Слишком много запросов в друзья, попробуй позже' } });
  const inviteLimiter  = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, message: { error: 'Слишком много приглашений, попробуй позже' } });
  const actionLimiter  = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, message: { error: 'Слишком много действий, попробуй позже' } });

  const nickOf = (email) => db.getNickname(email);
  const idOf = (email) => db.getUserMeta(email).public_id;
  // What other people see as this account's name.
  const nameOf = (email) => nickOf(email) ?? `#${idOf(email)}`;
  const other = (f, email) => (f.a === email ? f.b : f.a);
  const friendsOf = (email) => db.listFriendships(email).filter((f) => f.status === 'accepted').map((f) => other(f, email));

  // ── live events (SSE) ──────────────────────────────────────────────────────
  const streams = new Map(); // email -> Set<res>
  function send(email, event) {
    const set = streams.get(email);
    if (!set) return;
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of set) res.write(line);
  }
  function sendAll(event) {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const set of streams.values()) for (const res of set) res.write(line);
  }
  const refreshFriendsOf = (email) => { for (const f of friendsOf(email)) send(f, { type: 'friends' }); };

  app.get('/api/events', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    // ?passive=1 (nova-net helper): never takes the account over, refused while another PC holds it.
    const passive = req.query.passive === '1';
    if (passive && sessions.inUseElsewhere(req, user.email))
      return res.status(409).json({ error: 'Account in use on another device' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write(': connected\n\n');
    let set = streams.get(user.email);
    if (!set) streams.set(user.email, (set = new Set()));
    // One active launcher per account: a new device takes over, the old one is told.
    const did = req._jwt?.did ?? null;
    res._did = did;
    if (did && !passive) {
      db.touchDevice(user.email, did);
      if (sessions.active.get(user.email) !== did) {
        for (const old of [...set]) {
          if (!old._did || old._did === did) continue;
          old.write(`data: ${JSON.stringify({ type: 'session_replaced' })}\n\n`);
          old.end();
          set.delete(old);
        }
      }
      sessions.active.set(user.email, did);
    }
    // Keep the newest few sockets per reconnect loop.
    if (set.size >= 3) { const oldest = set.values().next().value; set.delete(oldest); oldest.end(); }
    set.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25 * 1000);
    req.on('close', () => {
      clearInterval(ping);
      set.delete(res);
      if (did && sessions.active.get(user.email) === did && ![...set].some((r) => r._did === did)) sessions.active.delete(user.email);
      if (set.size === 0 && streams.get(user.email) === set) streams.delete(user.email);
    });
  });

  // ── presence ───────────────────────────────────────────────────────────────
  const presence = new Map(); // email -> { state, game, lastSeen }
  const statusOf = (email) => presence.get(email)?.state ?? 'offline';
  const gameOf = (email) => presence.get(email)?.game ?? null;

  app.post('/api/presence', (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const state = req.body?.state;
    if (!PRESENCE_STATES.has(state)) return res.status(400).json({ error: 'state: online | in-game | dnd' });
    // Optional "playing" label.
    const g = req.body?.game;
    const game = typeof g === 'string' && g.trim() ? g.trim().slice(0, 64) : null;
    const prev = statusOf(user.email), prevGame = gameOf(user.email);
    presence.set(user.email, { state, game, lastSeen: Date.now() });
    if (prev !== state || prevGame !== game) refreshFriendsOf(user.email);
    res.json({ ok: true });
  });

  // ── friends ────────────────────────────────────────────────────────────────
  // Content-addressed avatar URL, cached by the client.
  const urlOfHash = (h) => (h ? `${PUBLIC_API}/api/avatar/${h}` : null);
  const avatarUrl = (email) => urlOfHash(db.getAvatarHash(email));
  /** @returns {import('./contract/api.js').FriendCard} */
  function card(email, withStatus) {
    const c = db.getCard(email); // one query instead of profile + meta + avatar hash
    const base = { id: c.public_id, nickname: c.nickname, avatar: urlOfHash(c.avatar_hash) };
    return withStatus ? { ...base, status: statusOf(email), game: gameOf(email) } : base;
  }

  app.get('/api/friends', (req, res) => {
    const user = requireAuth(req, res, { allowWeb: true });
    if (!user) return;
    const me = user.email;
    const friends = [], incoming = [], outgoing = [];
    for (const f of db.listFriendships(me)) {
      const o = other(f, me);
      if (f.status === 'accepted') friends.push(card(o, true));
      else if (f.requested_by === me) outgoing.push(card(o, false));
      else incoming.push(card(o, false));
    }
    const coop = db.openCoopSessionsFor(me)[0];
    res.json({
      me: { id: idOf(me), nickname: nickOf(me), status: statusOf(me) },
      friends,
      incoming,
      outgoing,
      blocked: db.listBlocked(me).map((e) => card(e, false)),
      // Co-op carries relay credentials: not for website tokens.
      coop: coop && req._jwt.scope !== 'web' ? coopView(coop, me) : null,
    });
  });

  // Nickname or "#id" to email, or null.
  function resolveHandle(handle) {
    const h = handle.trim();
    const id = h.match(/^#?(\d{1,10})$/)?.[1];
    return (!h.startsWith('#') && db.getEmailByNickname(h)?.email) || (id && db.getEmailByPublicId(id)) || null;
  }

  // Resolve nickname or "#id" to an account, or reply with an error and return null.
  function target(req, res, me) {
    const handle = req.params.nickname ?? req.body?.nickname;
    if (typeof handle !== 'string' || !handle.trim() || handle.length > 40) { res.status(400).json({ error: 'Укажи ник или ID' }); return null; }
    const email = resolveHandle(handle);
    if (!email) { res.status(404).json({ error: 'Пользователь не найден' }); return null; }
    if (email === me) { res.status(400).json({ error: 'Это ты' }); return null; }
    return email;
  }

  app.post('/api/friends/request', requestLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const me = user.email;
    const to = target(req, res, me);
    if (!to) return;
    if (db.isBlocked(me, to)) return res.status(400).json({ error: 'Ты заблокировал этого пользователя' });
    // Silent block: sender sees success.
    if (db.isBlocked(to, me)) return res.json({ success: true, status: 'pending' });

    const existing = db.getFriendship(me, to);
    if (existing?.status === 'accepted') return res.status(409).json({ error: 'Уже в друзьях' });
    if (existing && existing.requested_by === me) return res.json({ success: true, status: 'pending' });
    if (existing) { // they already asked us: asking back is accepting
      if (friendsOf(me).length >= MAX_FRIENDS || friendsOf(to).length >= MAX_FRIENDS) return res.status(400).json({ error: `Максимум ${MAX_FRIENDS} друзей` });
      db.acceptFriendship(me, to);
      send(to, { type: 'friends' });
      return res.json({ success: true, status: 'accepted' });
    }
    if (friendsOf(me).length >= MAX_FRIENDS) return res.status(400).json({ error: `Максимум ${MAX_FRIENDS} друзей` });
    const incoming = db.listFriendships(to).filter((f) => f.status === 'pending' && f.requested_by !== to).length;
    if (incoming >= MAX_INCOMING) return res.status(429).json({ error: 'У пользователя слишком много входящих запросов' });

    db.addFriendRequest(me, to);
    send(to, { type: 'friends' });
    send(to, { type: 'friend_request', from: nameOf(me) });
    res.json({ success: true, status: 'pending' });
  });

  app.post('/api/friends/respond', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const me = user.email;
    const from = target(req, res, me);
    if (!from) return;
    const f = db.getFriendship(me, from);
    if (!f || f.status !== 'pending' || f.requested_by !== from) return res.status(404).json({ error: 'Запрос не найден' });
    if (req.body?.accept) {
      if (friendsOf(me).length >= MAX_FRIENDS || friendsOf(from).length >= MAX_FRIENDS) return res.status(400).json({ error: `Максимум ${MAX_FRIENDS} друзей` });
      db.acceptFriendship(me, from);
    } else {
      db.deleteFriendship(me, from);
    }
    send(from, { type: 'friends' });
    res.json({ success: true });
  });

  // Unfriend, cancel outgoing, or drop incoming.
  app.delete('/api/friends/:nickname', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const o = target(req, res, user.email);
    if (!o) return;
    db.deleteFriendship(user.email, o);
    send(o, { type: 'friends' });
    res.json({ success: true });
  });

  app.post('/api/friends/block', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const o = target(req, res, user.email);
    if (!o) return;
    db.blockUser(user.email, o);
    for (const s of db.openCoopSessionsFor(user.email)) if (s.host === o || s.guest === o) closeSession(s, 'closed');
    send(o, { type: 'friends' });
    res.json({ success: true });
  });

  app.post('/api/friends/unblock', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const o = target(req, res, user.email);
    if (!o) return;
    db.unblockUser(user.email, o);
    res.json({ success: true });
  });

  // Friend's profile card; strangers get 404.
  app.get('/api/friends/profile/:nickname', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const o = target(req, res, user.email);
    if (!o) return;
    if (db.getFriendship(user.email, o)?.status !== 'accepted') return res.status(404).json({ error: 'Пользователь не найден' });
    const u = db.getUserByEmail(o);
    const p = db.getProfile(o);
    const meta = db.getUserMeta(o);
    const tierActive = u && (u.tier === 'STAFF' || !u.exp_date || u.exp_date > Date.now());
    res.json({
      id: meta.public_id,
      nickname: p.nickname,
      avatar: avatarUrl(o),
      banner: p.banner,
      accent: p.accent,
      tier: tierActive ? u.tier : 'FREE',
      created_at: meta.created_at,
      status: statusOf(o),
      game: gameOf(o),
      games: db.getUserActivations(o).map((g) => ({ id: g.game_id, name: g.game_name })),
    });
  });

  // ── co-op sessions ─────────────────────────────────────────────────────────
  function coopView(s, viewer) {
    const isHost = s.host === viewer;
    return {
      sessionId: s.id,
      game: s.game,
      videoMode: s.video_mode,
      state: s.state,
      role: isHost ? 'host' : 'guest',
      partner: nameOf(isHost ? s.guest : s.host),
      expiresAt: s.expires_at,
      // Relay address and packet token, only once both agreed.
      connection: s.state === 'active'
        ? { relayHost: RELAY_PUBLIC_HOST, relayPort: RELAY_PORT, sessionId: s.id, token: s.token }
        : null,
    };
  }

  function closeSession(s, reason) {
    db.setCoopState(s.id, 'closed', Date.now());
    relays.delete(s.id);
    const closed = { ...s, state: 'closed' };
    for (const e of [s.host, s.guest]) send(e, { type: 'coop', session: { ...coopView(closed, e), reason } });
  }

  app.post('/api/coop/invite', inviteLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const me = user.email;
    const game = req.body?.game ?? 're2r';
    const videoMode = req.body?.videoMode ?? 'remoteplay';
    if (!COOP_GAMES.has(game)) return res.status(400).json({ error: 'Неизвестный мод' });
    if (!VIDEO_MODES.has(videoMode)) return res.status(400).json({ error: 'Этот режим видео пока недоступен' });
    const guest = target(req, res, me);
    if (!guest) return;
    if (db.getFriendship(me, guest)?.status !== 'accepted') return res.status(403).json({ error: 'Приглашать можно только друзей' });
    const st = statusOf(guest);
    if (st === 'offline') return res.status(409).json({ error: 'Друг не в сети' });
    if (st === 'dnd') return res.status(409).json({ error: 'Друг не принимает приглашения' });

    // One session per host: new invite replaces the old.
    for (const s of db.openCoopSessionsFor(me)) closeSession(s, 'replaced');
    const now = Date.now();
    const s = db.createCoopSession({
      id: crypto.randomBytes(16).toString('hex'),
      token: crypto.randomInt(1, 0x7fffffff), // the mod reads it with GetPrivateProfileInt (signed)
      game, host: me, guest, state: 'invited', video_mode: videoMode,
      created_at: now, expires_at: now + INVITE_TTL_MS,
    });
    send(guest, { type: 'coop_invite', session: coopView(s, guest) });
    res.json(coopView(s, me));
  });

  app.post('/api/coop/respond', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const s = db.getCoopSession(req.body?.sessionId);
    if (!s || s.guest !== user.email || s.state !== 'invited') return res.status(404).json({ error: 'Приглашение не найдено' });
    if (s.expires_at < Date.now()) { closeSession(s, 'expired'); return res.status(410).json({ error: 'Приглашение истекло' }); }
    if (!req.body?.accept) { closeSession(s, 'declined'); return res.json({ success: true }); }

    // Accepting ends the guest's other sessions.
    for (const o of db.openCoopSessionsFor(user.email)) if (o.id !== s.id) closeSession(o, 'replaced');
    const active = { ...s, state: 'active', expires_at: Date.now() + SESSION_TTL_MS };
    db.setCoopState(s.id, 'active', active.expires_at);
    openRelay(active);
    send(s.host, { type: 'coop', session: coopView(active, s.host) });
    res.json(coopView(active, user.email));
  });

  app.post('/api/coop/close', actionLimiter, (req, res) => {
    const user = requireAuth(req, res);
    if (!user) return;
    const s = db.getCoopSession(req.body?.sessionId);
    if (!s || (s.host !== user.email && s.guest !== user.email)) return res.status(404).json({ error: 'Сессия не найдена' });
    if (s.state !== 'closed') closeSession(s, 'closed');
    res.json({ success: true });
  });

  // ── UDP relay ──────────────────────────────────────────────────────────────
  // Datagram: 'NVR1' | session id (16) | role (0 host, 1 guest) | payload.
  // Header-only = keepalive. Role address pinned by first packet; replaced after 5 s silence. Payload never logged.
  const relays = new Map(); // id -> { expires, peers: [peer|null, peer|null], windowStart, count }
  function openRelay(s) { relays.set(s.id, { expires: s.expires_at, peers: [null, null], windowStart: 0, count: 0 }); }

  if (RELAY_PORT > 0) {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (msg, rinfo) => {
      if (msg.length < RELAY_HEADER || msg.length > RELAY_MAX_PKT || msg.readUInt32BE(0) !== RELAY_MAGIC) return;
      const id = msg.toString('hex', 4, 20);
      const r = relays.get(id);
      const role = msg[20];
      if (!r || role > 1) return;
      const now = Date.now();
      if (now > r.expires) { relays.delete(id); return; }
      if (now - r.windowStart >= 1000) { r.windowStart = now; r.count = 0; }
      if (++r.count > RELAY_MAX_PPS) return;

      const peer = r.peers[role];
      const same = peer && peer.address === rinfo.address && peer.port === rinfo.port;
      if (same) peer.last = now;
      else if (!peer || now - peer.last > 5000) r.peers[role] = { address: rinfo.address, port: rinfo.port, last: now };
      else return;

      if (msg.length === RELAY_HEADER) return;
      const to = r.peers[role ^ 1];
      if (to) sock.send(msg, to.port, to.address);
    });
    sock.on('error', (e) => console.error('[RELAY]', e.message));
    sock.bind(RELAY_PORT, RELAY_BIND, () => console.log(`[RELAY] UDP ${RELAY_BIND}:${RELAY_PORT}`));
  }

  db.pruneCoopSessions();
  for (const s of db.activeCoopSessions()) openRelay(s);

  // Expire presence, invites, and sessions of vanished players.
  setInterval(() => {
    const now = Date.now();
    for (const [email, p] of presence) {
      if (now - p.lastSeen <= PRESENCE_TTL_MS) continue;
      presence.delete(email);
      refreshFriendsOf(email);
      for (const s of db.openCoopSessionsFor(email)) closeSession(s, 'partner_offline');
    }
    for (const [id, r] of relays) if (now > r.expires) relays.delete(id);
  }, 15 * 1000).unref();
  setInterval(() => db.pruneCoopSessions(), 60 * 60 * 1000).unref();

  // Invites 2 min, sessions 6 h.
  setInterval(() => {
    for (const s of db.expiredOpenCoopSessions()) closeSession(s, 'expired');
  }, 5 * 1000).unref();

  // For rooms.js: nickname or "#id" to account, friends only.
  const friendByHandle = (handle, me) => {
    const email = typeof handle === 'string' && handle.length <= 40 ? resolveHandle(handle) : null;
    return email && email !== me && db.getFriendship(me, email)?.status === 'accepted' ? email : null;
  };

  // Accounts with a live stream (deploy pre-check).
  const onlineCount = () => streams.size;

  return { send, sendAll, statusOf, gameOf, avatarUrl, friendByHandle, onlineCount }; // reused by rooms.js and server.js
};
