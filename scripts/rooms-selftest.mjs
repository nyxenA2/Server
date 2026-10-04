// Self-check for rooms.js (rooms, signaling relay, ICE creds) against a
// throwaway DB in the OS temp dir. Never touches grim.db.
//   node scripts/rooms-selftest.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DBP = path.join(os.tmpdir(), `nova-rooms-selftest-${process.pid}.db`);
const PORT = 3998, B = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server.js'], {
  cwd: SERVER_DIR,
  env: { ...process.env, PORT, HOST: '127.0.0.1', GRIM_DB_PATH: DBP, RELAY_PORT: 0, TURN_SECRET: 'testsecret', DISCORD_BOT_SECRET: 'botsecret' },
});
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  evA.close(); evB.close();
  console.log('rooms selftest ok');
} catch (e) {
  console.error(e, '\n--- server log ---\n' + log.slice(-1500));
  process.exitCode = 1;
} finally {
  srv.kill();
}
