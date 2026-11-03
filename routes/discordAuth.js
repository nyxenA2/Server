'use strict';
// "Sign in with Discord" (OAuth2 code flow). Website: the callback redirects to the site with a one-time ticket, which the site swaps
// for a web-scope token. Launcher: it opens /start?l=<its random id> in the browser and polls /poll with that id until the callback has filled it.
const express = require('express');
const crypto = require('crypto');
const https = require('https');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { JWT_SECRET, PUBLIC_API } = require('../lib/config');
const { tooLong } = require('../lib/util');
const { requireAuth } = require('../lib/auth');
const { maskEmail } = require('../lib/util');
const { authLimiter, discordPollLimiter } = require('../lib/limiters');
const { launcherSession } = require('./auth');

const router = express.Router();

const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const RELAY_URL = process.env.DISCORD_RELAY_URL;
const RELAY_KEY = process.env.DISCORD_RELAY_KEY ?? '';
const SITE_URL = process.env.WEBSITE_URL || 'https://grimunlocked.cc';
// Account gate: the Discord account must be at least this old and a member of our server (the relay asks Discord with guilds.members.read).
const GUILD_ID = process.env.DISCORD_GUILD_ID;
const MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// Synthetic internal key for accounts born from Discord: the `email` column stays the primary key everywhere, nobody is ever mailed there.
const discordKey = (id) => `${id}@discord.nova`;
const REDIRECT_URI = `${PUBLIC_API}/api/auth/discord/callback`;
const COOKIE = 'nova_oauth';
const TICKET_MS = 60 * 1000;

// shortcut: tickets live in process memory, lost on restart (user just clicks again); move to the db if the server ever runs in several processes.
const tickets = new Map();
// Launcher logins by the launcher's own id: { email } once Discord confirmed, { error } if it failed.
const launcherLogins = new Map();
const LAUNCHER_MS = 10 * 60 * 1000;
// Discord done, waiting for the user to confirm the launcher code: confirm id -> { l, email, exp }.
// Without this step a /start?l=<attacker's id> link clicked by a victim handed the attacker's launcher the victim's session.
const launcherConfirms = new Map();
setInterval(() => {
  for (const m of [tickets, launcherLogins, launcherConfirms]) for (const [k, v] of m) if (v.exp < Date.now()) m.delete(k);
}, 60 * 1000).unref();
const LOGIN_ID_RE = /^[a-f0-9]{32}$/;

const WEB_HWID = 'unbound:web:';
const toSite = (res, params) => res.redirect(`${SITE_URL}/auth/discord?${new URLSearchParams(params)}`);
const cookieNonce = (req) => /(?:^|;\s*)nova_oauth=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];

router.get('/api/auth/discord/start', authLimiter, (req, res) => {
  if (!CLIENT_ID || !RELAY_URL || !RELAY_KEY || !GUILD_ID) return toSite(res, { error: 'Discord login is off' });
  const nonce = crypto.randomBytes(16).toString('hex');
  const l = LOGIN_ID_RE.test(String(req.query.l)) ? String(req.query.l) : undefined;
  // `k`: an existing e-mail account being linked (token from /api/auth/discord/link-token).
  let k;
  if (req.query.link) {
    try {
      const t = /** @type {any} */ (jwt.verify(String(req.query.link), JWT_SECRET, { algorithms: ['HS256'] }));
      if (t.p !== 'discord-link' || !db.getUserByEmail(t.email)) throw new Error('link');
      k = t.email;
    } catch { return toSite(res, { error: 'Link expired' }); }
  }
  const state = jwt.sign({ nonce, p: 'discord-oauth', l, k }, JWT_SECRET, { expiresIn: '10m', algorithm: 'HS256' });
  // The cookie ties the callback to this browser (login CSRF): Lax is sent on the top-level redirect back from Discord.
  res.setHeader('Set-Cookie', `${COOKIE}=${nonce}; Max-Age=600; Path=/api/auth/discord; HttpOnly; Secure; SameSite=Lax`);
  res.redirect('https://discord.com/oauth2/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: 'identify guilds.members.read', state, prompt: 'none',
  }));
});

// The VPS can't reach discord.com: deploy/discord-relay (Cloudflare Worker) holds the client secret and swaps the code for the profile.
// ecdhCurve without the default post-quantum hybrid: its big ClientHello is dropped on the way from RU (plain fetch() times out).
function discordProfile(code) {
  const body = JSON.stringify({ code, redirect_uri: REDIRECT_URI, guild_id: GUILD_ID });
  return new Promise((resolve, reject) => {
    const req = https.request(RELAY_URL, {
      method: 'POST', family: 4, timeout: 15000, ecdhCurve: 'X25519:prime256v1',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-relay-key': RELAY_KEY },
    }, (r) => {
      let data = '';
      r.on('data', (c) => { data += c; });
      r.on('end', () => {
        if (r.statusCode !== 200) return reject(new Error(`relay ${r.statusCode}`));
        try { resolve(/** @type {{ id: string, username: string, in_guild: boolean }} */ (JSON.parse(data))); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('relay timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// Discord ids are snowflakes: the creation time is in the high bits.
const createdAtOf = (id) => Number((BigInt(id) >> 22n) + 1420070400000n);

// The gate for every Discord sign-in and link: a real id, an account at least MIN_AGE_MS old, a member of our server.
function vetProfile(me, now = Date.now()) {
  if (!/^\d{15,25}$/.test(String(me?.id))) throw new Error('Discord login failed');
  if (now - createdAtOf(me.id) < MIN_AGE_MS) throw new Error('Discord account too new');
  if (me.in_guild !== true) throw new Error('Join the server first');
}

// Linked Discord id → that account; an unknown id makes a fresh one (the gate above is its whole sign-up).
async function accountFor(me) {
  vetProfile(me);
  const linked = db.getEmailByDiscordId(me.id);
  if (linked) return db.getUserByEmail(linked) ?? null;
  const email = discordKey(me.id);
  // Random, and not a bcrypt hash on purpose: password login can never match it.
  const user = db.createUser({ email, password: crypto.randomBytes(32).toString('hex'), hwid: `${WEB_HWID}${email}` });
  db.saveUser({ ...user, email_verified: 1 });
  db.upsertDiscordLink(me.id, email);
  return db.getUserByEmail(email);
}

router.get('/api/auth/discord/callback', authLimiter, async (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; Path=/api/auth/discord; HttpOnly; Secure; SameSite=Lax`);
  const { code, state } = req.query;
  if (typeof code !== 'string' || typeof state !== 'string') return toSite(res, { error: 'Cancelled' });
  /** @type {{ p?: string, nonce?: string, l?: string, k?: string }} */
  let s;
  try {
    s = /** @type {any} */ (jwt.verify(state, JWT_SECRET, { algorithms: ['HS256'] }));
    if (s.p !== 'discord-oauth' || s.nonce !== cookieNonce(req)) throw new Error('state');
  } catch {
    return toSite(res, { error: 'Invalid state' });
  }
  const launcherId = s.l;
  try {
    if (s.k) { // linking an existing e-mail account: the Discord owner confirms on a server page first, never silently
      const me = await discordProfile(code);
      vetProfile(me);
      const holder = db.getEmailByDiscordId(me.id);
      if (holder && holder !== s.k) throw new Error('Discord already linked');
      const c = crypto.randomBytes(24).toString('hex');
      launcherConfirms.set(c, { link: true, discordId: me.id, name: me.username, email: s.k, exp: Date.now() + LAUNCHER_MS });
      return res.redirect(`/api/auth/discord/confirm?c=${c}`);
    }
    const user = await accountFor(await discordProfile(code));
    if (!user) throw new Error('Account not found');
    if (launcherId) {
      const c = crypto.randomBytes(24).toString('hex');
      launcherConfirms.set(c, { l: launcherId, email: user.email, exp: Date.now() + LAUNCHER_MS });
      return res.redirect(`/api/auth/discord/confirm?c=${c}`);
    }
    db.noteAccountIp(user.email, req.ip);
    const token = jwt.sign({ email: user.email, scope: 'web', tv: user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d', algorithm: 'HS256' });
    const ticket = crypto.randomBytes(24).toString('hex');
    tickets.set(ticket, { token, exp: Date.now() + TICKET_MS });
    toSite(res, { ticket });
  } catch (e) {
    console.error('[DISCORD AUTH]', e.message);
    const SAFE = ['Discord account too new', 'Join the server first', 'Discord already linked', 'Account not found'];
    const error = SAFE.includes(e.message) ? e.message : 'Discord login failed';
    if (launcherId) {
      launcherLogins.set(launcherId, { error, exp: Date.now() + LAUNCHER_MS });
      return toSite(res, { launcher: '1', error });
    }
    toSite(res, { error });
  }
});

// Plain server page (helmet CSP: no scripts needed). The code is the start of the launcher's id, shown in the launcher too.
const confirmPage = (body) => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nova — вход в лаунчер</title></head>
<body style="font:16px system-ui,sans-serif;background:#0b0f1a;color:#e6e9f2;display:flex;justify-content:center;padding:48px 16px"><main style="max-width:420px">${body}</main></body></html>`;
const CONFIRM_RE = /^[a-f0-9]{48}$/;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

router.get('/api/auth/discord/confirm', authLimiter, (req, res) => {
  const c = String(req.query.c ?? '');
  const entry = CONFIRM_RE.test(c) && launcherConfirms.get(c);
  if (!entry || entry.exp < Date.now()) return res.status(400).type('html').send(confirmPage('<p>Ссылка устарела. Начни заново.</p>'));
  if (entry.link) return res.type('html').send(confirmPage(`<h2>Привязать Discord</h2>
<p>Discord-аккаунт <b>${esc(entry.name)}</b> станет входом в аккаунт <b>${esc(maskEmail(entry.email))}</b>.</p>
<p style="color:#f59e0b">Подтверждай, только если <b>ты сам</b> нажал «Привязать Discord» в своём лаунчере или на сайте. Если ссылку прислал другой человек — закрой страницу.</p>
<form method="post" action="/api/auth/discord/confirm"><input type="hidden" name="c" value="${c}">
<button style="padding:10px 24px;border:0;border-radius:999px;background:#1e5fd9;color:#fff;font-weight:600;cursor:pointer">Привязать</button></form>`));
  res.type('html').send(confirmPage(`<h2>Вход в Nova Launcher</h2>
<p>Код этого входа:</p><p style="font:600 32px monospace;letter-spacing:4px">${entry.l.slice(0, 6).toUpperCase()}</p>
<p>Подтверждай, только если <b>ты сам</b> нажал «Войти через Discord» в лаунчере и там показан этот же код.</p>
<p style="color:#f59e0b">Если ссылку тебе кто-то прислал — закрой страницу: подтверждение отдаст ему твой аккаунт.</p>
<form method="post" action="/api/auth/discord/confirm"><input type="hidden" name="c" value="${c}">
<button style="padding:10px 24px;border:0;border-radius:999px;background:#1e5fd9;color:#fff;font-weight:600;cursor:pointer">Это я, войти</button></form>`));
});

router.post('/api/auth/discord/confirm', authLimiter, express.urlencoded({ extended: false, limit: '1kb' }), (req, res) => {
  const c = String(req.body?.c ?? '');
  const entry = CONFIRM_RE.test(c) && launcherConfirms.get(c);
  launcherConfirms.delete(c);
  if (!entry || entry.exp < Date.now()) return res.status(400).type('html').send(confirmPage('<p>Ссылка устарела. Начни вход в лаунчере заново.</p>'));
  if (entry.link) {
    const holder = db.getEmailByDiscordId(entry.discordId);
    if (holder && holder !== entry.email) return res.status(400).type('html').send(confirmPage('<p>Этот Discord уже привязан к другому аккаунту.</p>'));
    db.upsertDiscordLink(entry.discordId, entry.email);
    // The age + server gate vouched for this person: Discord replaces the e-mail check that opened the activation, rental and relay features.
    const u = db.getUserByEmail(entry.email);
    if (u && u.email_verified !== 1) db.saveUser({ ...u, email_verified: 1 });
    return res.type('html').send(confirmPage('<h2>Готово</h2><p>Discord привязан. Теперь входи через него. Вкладку можно закрыть.</p>'));
  }
  launcherLogins.set(entry.l, { email: entry.email, exp: Date.now() + LAUNCHER_MS });
  // A page, not a redirect to the site: Chrome applies helmet's form-action 'self' to redirects after a form post.
  res.type('html').send(confirmPage('<h2>Готово</h2><p>Вернись в лаунчер — вход завершится сам. Эту вкладку можно закрыть.</p>'));
});

// Launcher polls with its id and the usual login fields (hwid, device_*): 202 until Discord confirmed, then the same checks as /api/login.
// The entry stays until a login succeeds, so a "Device limit" answer can be retried with replace_device.
router.post('/api/auth/discord/poll', discordPollLimiter, (req, res) => {
  const { l, hwid } = req.body;
  if (!LOGIN_ID_RE.test(String(l)) || tooLong(hwid, 256)) return res.status(400).json({ error: 'Invalid request' });
  const entry = launcherLogins.get(l);
  if (!entry || entry.exp < Date.now()) return res.status(202).json({ pending: true });
  if (entry.error) { launcherLogins.delete(l); return res.status(400).json({ error: entry.error }); }
  const user = db.getUserByEmail(entry.email);
  if (!user) { launcherLogins.delete(l); return res.status(400).json({ error: 'Account not found' }); }
  const token = launcherSession(req, res, user, hwid);
  if (!token) return;
  launcherLogins.delete(l);
  res.json({ token, email: user.email });
});

// Signed-in e-mail account → a 10-minute token that /start turns into a "link this Discord" run. Web and launcher tokens alike.
router.post('/api/auth/discord/link-token', authLimiter, (req, res) => {
  const user = requireAuth(req, res, { allowWeb: true });
  if (!user) return;
  const token = jwt.sign({ p: 'discord-link', email: user.email }, JWT_SECRET, { expiresIn: '10m', algorithm: 'HS256' });
  res.json({ url: `${PUBLIC_API}/api/auth/discord/start?link=${encodeURIComponent(token)}` });
});

router.post('/api/auth/discord/exchange', authLimiter, (req, res) => {
  const t = tickets.get(String(req.body.ticket ?? ''));
  tickets.delete(String(req.body.ticket ?? ''));
  if (!t || t.exp < Date.now()) return res.status(400).json({ error: 'Invalid ticket' });
  res.json({ token: t.token });
});

module.exports = Object.assign(router, { vetProfile, createdAtOf, accountFor });
