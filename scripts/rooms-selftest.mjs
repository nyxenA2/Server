// Self-check for rooms.js (rooms, signaling relay, ICE creds) against a
// throwaway DB in the OS temp dir. Never touches grim.db.
//   node scripts/rooms-selftest.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DBP = path.join(os.tmpdir(), `nova-rooms-selftest-${process.pid}.db`);
const PORT = 3998, B = `http://127.0.0.1:${PORT}`;
fs.mkdirSync(os.tmpdir() + '/nova-manifest-' + process.pid, { recursive: true });
let log = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Same DB and env on every start: the restart check at the end needs a second server on it.
function start() {
  const p = spawn(process.execPath, ['server.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, ALLOW_PASSWORD_SIGNUP: '1', PORT, HOST: '127.0.0.1', GRIM_DB_PATH: DBP, MANIFEST_DIR: os.tmpdir() + '/nova-manifest-' + process.pid, ADMIN_SECRET: 'adminsecret', ADMIN_IPS: '', RELAY_PORT: 0, TURN_SECRET: 'testsecret', DISCORD_BOT_SECRET: 'botsecret', DEBUG_CODES: '1', ROOMS_SNAPSHOT_MS: '200' },
  });
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  return p;
}
let srv = start();

async function call(method, p, token, body, headers = {}) {
  const r = await fetch(B + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}
async function user(n) {
  const r = await call('POST', '/api/register', null, { email: `${n}@selftest.local`, password: 'pass12345', hwid: 'selftest-' + n });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The relay is for verified mailboxes only.
  await call('POST', '/api/send-verify-email', r.body.token);
  let code;
  for (let i = 0; i < 40 && !code; i++) { code = [...log.matchAll(new RegExp('\\[VERIFY CODE\\] ' + n + '@selftest\\.local → (\\d{6})', 'g'))].pop()?.[1]; if (!code) await sleep(100); }
  assert.equal((await call('POST', '/api/verify-email', r.body.token, { code })).status, 200);
  assert.equal((await call('POST', '/api/profile', r.body.token, { nickname: 'Nick' + n })).status, 200);
  await call('POST', '/api/presence', r.body.token, { state: 'online' });
  return r.body.token;
}
function events(token) {
  const got = [];
  const req = http.get(B + '/api/events', { headers: { authorization: 'Bearer ' + token } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => { for (const l of c.split('\n')) if (l.startsWith('data: ')) got.push(JSON.parse(l.slice(6))); });
  });
  req.on('error', () => {});
  return { got, close: () => req.destroy() };
}

try {
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await sleep(200);
  await sleep(300);
  const [a, b, c] = [await user('a'), await user('b'), await user('c')];
  const evA = events(a), evB = events(b);
  await sleep(200);

  assert.equal((await call('POST', '/api/rooms', a, { appId: '999999999' })).status, 400); // not in catalog
  const offline = (await call('GET', '/api/games-showcase', a)).body.find((g) => !g.online);
  assert.equal((await call('POST', '/api/rooms', a, { appId: offline.id })).status, 400); // no online mode
  const created = await call('POST', '/api/rooms', a, { appId: '105600', name: 'test', max: 2 });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.room.id;
  assert.equal((await call('GET', '/api/rooms/me', a)).body.room.id, id);
  assert.equal((await call('GET', '/api/rooms/me', c)).body.room, null);
  assert.equal(created.body.room.host, 'Nicka');
  assert.deepEqual(created.body.room.slots, { Nicka: 1 });
  assert.equal((await call('GET', '/api/rooms?appId=105600', b)).body.rooms.length, 1);
  assert.equal((await call('GET', '/api/rooms?appId=1', b)).body.rooms.length, 0);

  assert.equal((await call('POST', `/api/rooms/${id}/join`, b)).body.room.players, 2);
  assert.equal((await call('POST', `/api/rooms/${id}/join`, c)).status, 409); // full (max 2)
  await sleep(200);
  assert.ok(evA.got.some((e) => e.type === 'room' && e.joined === 'Nickb'));

  // signaling: only inside the room, only known kinds
  assert.equal((await call('POST', '/api/rooms/signal', a, { to: 'Nickb', kind: 'offer', data: { sdp: 'x' } })).status, 200);
  await sleep(200);
  assert.deepEqual(evB.got.find((e) => e.type === 'signal'), { type: 'signal', roomId: id, from: 'Nicka', kind: 'offer', data: { sdp: 'x' } });
  assert.equal((await call('POST', '/api/rooms/signal', a, { to: 'Nickc', kind: 'offer', data: {} })).status, 404);
  assert.equal((await call('POST', '/api/rooms/signal', a, { to: 'Nickb', kind: 'evil', data: {} })).status, 400);
  assert.equal((await call('POST', '/api/rooms/signal', c, { to: 'Nicka', kind: 'ice', data: {} })).status, 409); // c not in a room
  assert.equal((await call('POST', '/api/rooms/signal', a, { to: 'Nickb', kind: 'ice', data: 'x'.repeat(9000) })).status, 413);

  // host-only game network mode, pushed to members; avatars map present
  assert.equal((await call('POST', '/api/rooms/mode', b, { mode: 'game' })).status, 403);
  assert.equal((await call('POST', '/api/rooms/mode', a, { mode: 'yes' })).status, 400);
  const m = await call('POST', '/api/rooms/mode', a, { mode: 'game' });
  assert.equal(m.body.room.mode, 'game');
  assert.ok('Nicka' in m.body.room.avatars);
  await sleep(200);
  assert.equal(evB.got.filter((e) => e.type === 'room').at(-1).room.mode, 'game');

  // each member reports its own network state; the others see it in the room view
  assert.equal((await call('POST', '/api/rooms/net', b, { state: 'broken' })).status, 400);
  assert.equal((await call('POST', '/api/rooms/net', c, { state: 'ready' })).status, 409); // c not in a room
  assert.equal((await call('POST', '/api/rooms/net', b, { state: 'adapter' })).body.room.net.Nickb, 'adapter');
  await sleep(200);
  assert.equal(evA.got.filter((e) => e.type === 'room').at(-1).room.net.Nickb, 'adapter');

  // host-only "start the game for everyone", pushed to members
  assert.equal((await call('POST', '/api/rooms/launch', b)).status, 403);
  assert.equal((await call('POST', '/api/rooms/launch', c)).status, 409);
  assert.equal((await call('POST', '/api/rooms/launch', a)).status, 200);
  await sleep(200);
  assert.ok(evB.got.some((e) => e.type === 'room_launch' && e.roomId === id));
  assert.ok(!evA.got.some((e) => e.type === 'room_launch'));

  // room codes are only for Photon games (the selftest game is not one)
  assert.equal((await call('POST', '/api/rooms/code', a, { code: 'ABC123' })).status, 400);
  assert.equal(m.body.room.code, '');
  assert.equal(m.body.room.network, null);

  // ICE creds + bot feed
  const ice = (await call('GET', '/api/rooms/ice', a)).body;
  assert.equal(ice.iceServers.length, 2);
  assert.ok(ice.iceServers[1].credential);
  assert.equal((await call('GET', '/api/discord/rooms')).status, 403);
  assert.equal((await call('GET', '/api/discord/rooms', null, null, { 'x-discord-bot-secret': 'botsecret' })).body.rooms.length, 1);

  // host leaves -> room closed, guest told; presence carries the game label
  await call('POST', '/api/rooms/leave', a);
  await sleep(200);
  assert.ok(evB.got.some((e) => e.type === 'room_closed' && e.roomId === id));
  assert.equal((await call('GET', '/api/rooms', b)).body.rooms.length, 0);
  await call('POST', '/api/presence', a, { state: 'in-game', game: 'Terraria' });
  assert.equal((await call('GET', '/api/friends', a)).body.me.status, 'in-game');

  // invite a friend from the friends list: friends only, online only, event with room + game
  const room2 = (await call('POST', '/api/rooms', a, { appId: '105600', max: 4 })).body.room;
  assert.equal((await call('POST', '/api/rooms/invite', a, { nickname: 'Nickb' })).status, 404); // not friends yet
  assert.equal((await call('POST', '/api/friends/request', a, { nickname: 'Nickb' })).status, 200);
  assert.equal((await call('POST', '/api/friends/respond', b, { nickname: 'Nicka', accept: true })).status, 200);
  assert.equal((await call('POST', '/api/rooms/invite', a, { nickname: 'Nickc' })).status, 404); // c is no friend
  assert.equal((await call('POST', '/api/rooms/invite', c, { nickname: 'Nicka' })).status, 409); // c is in no room
  assert.equal((await call('POST', '/api/rooms/invite', a, { nickname: 'Nickb' })).status, 200);
  await sleep(200);
  const inv = evB.got.filter((e) => e.type === 'room_invite').at(-1);
  assert.equal(inv.roomId, room2.id);
  assert.equal(inv.from, 'Nicka');
  assert.ok(inv.game);
  assert.equal((await call('POST', `/api/rooms/${inv.roomId}/join`, b)).body.room.players, 2);
  assert.equal((await call('POST', '/api/rooms/invite', a, { nickname: 'Nickb' })).status, 409); // already inside

  // packet relay over WebSocket: members of one lobby only, frames addressed by slot
  const { default: WebSocket } = await import('ws');
  const relayUrl = (room) => `ws://127.0.0.1:${PORT}/api/rooms/relay?room=${room}`;
  const open = (token, room) => new Promise((resolve) => {
    const ws = new WebSocket(relayUrl(room), { headers: token ? { authorization: 'Bearer ' + token } : {} });
    ws.once('open', () => resolve(ws));
    ws.once('error', () => resolve(null));
    ws.once('unexpected-response', () => resolve(null));
  });
  assert.equal(await open(c, room2.id), null); // not a member
  assert.equal(await open(null, room2.id), null); // no token
  const [wa, wb] = [await open(a, room2.id), await open(b, room2.id)];
  assert.ok(wa && wb);
  const slots = (await call('GET', '/api/rooms/me', a)).body.room.slots;
  const got = new Promise((resolve) => wb.once('message', (d) => resolve(Buffer.from(d))));
  wa.send(Buffer.from([slots.Nickb, 0x45, 1, 2, 3]));
  const frame = await got;
  assert.equal(frame[0], slots.Nicka); // the server stamps the sender's slot
  assert.deepEqual([...frame.subarray(1)], [0x45, 1, 2, 3]);
  const closed = new Promise((resolve) => wb.once('close', resolve));
  await call('POST', '/api/rooms/leave', b);
  await closed; // leaving the lobby ends the relay
  wa.close();

  // error reports: any account sends, only the admin reads
  const rep = await call('POST', '/api/reports', b, { note: 'не запускается', version: '0.1.42', clientLog: 'boom', diagnostics: { net: 'ok' } });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal((await call('POST', '/api/reports', null, { note: 'x' })).status, 401);
  assert.equal((await call('GET', '/api/admin/reports')).status, 403);
  const adm = { 'x-admin-secret': 'adminsecret' };
  const list = (await call('GET', '/api/admin/reports', null, null, adm)).body;
  assert.equal(list[0].id, rep.body.id);
  assert.equal(list[0].nickname, 'Nickb');
  assert.equal(list[0].channel, 'stable');
  const full = (await call('GET', `/api/admin/reports/${rep.body.id}`, null, null, adm)).body;
  assert.equal(JSON.parse(full.payload.diagnostics).net, 'ok');

  // beta channel: only testers (via ticket) see the beta build; promote gives it to everyone
  const upd = (v, headers = {}) => fetch(`${B}/updater/windows-x86_64/x86_64/${v}`, { headers });
  const manifest = (version, channel) => ({ version, url: 'https://example.com/x.exe', signature: 'sig', notes: 'n', channel });
  assert.equal((await call('POST', '/api/admin/update-manifest', null, manifest('0.2.0'), adm)).status, 200);
  assert.equal((await call('POST', '/api/admin/update-manifest', null, manifest('0.3.0', 'beta'), adm)).status, 200);
  assert.equal((await call('GET', '/api/beta/ticket', b)).body.ticket, null); // not a tester yet
  assert.equal((await call('POST', '/api/admin/beta', null, { nickname: 'Nickb' }, adm)).body.beta, true);
  const ticket = (await call('GET', '/api/beta/ticket', b)).body.ticket;
  assert.ok(ticket);
  assert.equal((await (await upd('0.1.0')).json()).version, '0.2.0'); // everyone else: stable
  assert.equal((await (await upd('0.1.0', { 'x-beta-ticket': 'forged' })).json()).version, '0.2.0');
  assert.equal((await (await upd('0.1.0', { 'x-beta-ticket': ticket })).json()).version, '0.3.0');
  assert.equal((await upd('0.3.0', { 'x-beta-ticket': ticket })).status, 204);
  assert.equal((await upd('0.2.0')).status, 204);
  assert.equal((await call('POST', '/api/admin/update-manifest/promote', null, {}, adm)).status, 200);
  assert.equal((await (await upd('0.2.0')).json()).version, '0.3.0');
  assert.equal((await call('POST', '/api/admin/beta', null, { nickname: 'Nickb', enabled: false }, adm)).body.beta, false);

  evA.close(); evB.close();

  // A restart keeps open lobbies (kv snapshot; a hard kill here, so the periodic one).
  const before = (await call('GET', '/api/rooms/me', a)).body.room;
  assert.ok(before);
  await sleep(600);
  const exited = new Promise((r) => srv.once('exit', r));
  srv.kill();
  await exited;
  log = '';
  srv = start();
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await sleep(200);
  assert.ok(log.includes('[ROOMS] restored'), 'no restore line');
  const after = (await call('GET', '/api/rooms/me', a)).body.room;
  assert.deepEqual(after, before);

  console.log('rooms selftest ok');
} catch (e) {
  console.error(e, '\n--- server log ---\n' + log.slice(-1500));
  process.exitCode = 1;
} finally {
  srv.kill();
}
