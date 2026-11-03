// Self-check for friends.js (friends, presence, SSE, co-op invites, UDP relay)
// against a throwaway DB in the OS temp dir. Never touches grim.db.
//   node scripts/friends-selftest.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DBP = path.join(os.tmpdir(), `nova-friends-selftest-${process.pid}.db`);
const PORT = 3999, RELAY = 27999, B = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server.js'], {
  cwd: SERVER_DIR,
  env: { ...process.env, ALLOW_PASSWORD_SIGNUP: '1', PORT, HOST: '127.0.0.1', GRIM_DB_PATH: DBP, RELAY_PORT: RELAY, RELAY_BIND: '127.0.0.1', RELAY_PUBLIC_HOST: '127.0.0.1' },
});
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, p, token, body) {
  const r = await fetch(B + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}
async function user(n) {
  const r = await call('POST', '/api/register', null, { email: `${n}@selftest.local`, password: 'pass12345', hwid: 'selftest-' + n });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('POST', '/api/profile', r.body.token, { nickname: 'Nick' + n })).status, 200);
  return r.body.token;
}
function events(token) {
  const got = [];
  const req = http.get(B + '/api/events', { headers: { authorization: 'Bearer ' + token } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => {
      for (const l of c.split('\n')) if (l.startsWith('data: ')) got.push(JSON.parse(l.slice(6)));
    });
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

  // request + accept (nickname lookup is case-insensitive, exact)
  assert.equal((await call('POST', '/api/friends/request', a, { nickname: 'nickb' })).body.status, 'pending');
  assert.deepEqual((await call('GET', '/api/friends', b)).body.incoming.map((x) => x.nickname), ['Nicka']);
  assert.equal((await call('POST', '/api/friends/request', a, { nickname: 'Nick' })).status, 404);
  assert.equal((await call('POST', '/api/friends/request', a, { nickname: 'Nicka' })).status, 400);
  assert.equal((await call('POST', '/api/friends/respond', b, { nickname: 'Nicka', accept: true })).status, 200);
  assert.equal((await call('GET', '/api/friends', a)).body.friends[0].status, 'offline');
  await sleep(100);
  assert.ok(evB.got.some((e) => e.type === 'friend_request' && e.from === 'Nicka'), JSON.stringify(evB.got));

  // presence
  assert.equal((await call('POST', '/api/presence', b, { state: 'bogus' })).status, 400);
  await call('POST', '/api/presence', b, { state: 'online' });
  assert.equal((await call('GET', '/api/friends', a)).body.friends[0].status, 'online');

  // silent block: c blocks a; a's request looks fine but never arrives
  await call('POST', '/api/friends/block', c, { nickname: 'Nicka' });
  assert.equal((await call('POST', '/api/friends/request', a, { nickname: 'Nickc' })).body.status, 'pending');
  assert.equal((await call('GET', '/api/friends', c)).body.incoming.length, 0);
  assert.deepEqual((await call('GET', '/api/friends', c)).body.blocked.map((x) => x.nickname), ['Nicka']);

  // invite rules: friends only, not dnd, remoteplay only
  assert.equal((await call('POST', '/api/coop/invite', a, { nickname: 'Nickc' })).status, 403);
  await call('POST', '/api/presence', b, { state: 'dnd' });
  assert.equal((await call('POST', '/api/coop/invite', a, { nickname: 'Nickb' })).status, 409);
  await call('POST', '/api/presence', b, { state: 'online' });
  assert.equal((await call('POST', '/api/coop/invite', a, { nickname: 'Nickb', videoMode: 'stream' })).status, 400);

  const inv = (await call('POST', '/api/coop/invite', a, { nickname: 'Nickb' })).body;
  assert.equal(inv.state, 'invited');
  assert.equal(inv.connection, null);
  assert.equal(inv.role, 'host');
  await sleep(100);
  assert.ok(evB.got.some((e) => e.type === 'coop_invite' && e.session.partner === 'Nicka'));
  assert.equal((await call('POST', '/api/coop/respond', c, { sessionId: inv.sessionId, accept: true })).status, 404);
  const acc = (await call('POST', '/api/coop/respond', b, { sessionId: inv.sessionId, accept: true })).body;
  assert.equal(acc.state, 'active');
  assert.equal(acc.role, 'guest');
  assert.equal(acc.connection.relayPort, RELAY);
  await sleep(100);
  const hostEv = evA.got.find((e) => e.type === 'coop' && e.session.state === 'active');
  assert.ok(hostEv, JSON.stringify(evA.got));
  assert.equal(hostEv.session.connection.token, acc.connection.token);
  assert.equal((await call('GET', '/api/friends', a)).body.coop.state, 'active');

  // relay: host keepalive registers it, guest packet reaches host, a stranger reusing the id is dropped
  const hdr = (role) => Buffer.concat([Buffer.from('NVR1'), Buffer.from(acc.sessionId, 'hex'), Buffer.from([role])]);
  const host = dgram.createSocket('udp4'), guest = dgram.createSocket('udp4'), evil = dgram.createSocket('udp4');
  const recv = [];
  host.on('message', (m) => recv.push(m));
  await new Promise((r) => host.bind(0, '127.0.0.1', r));
  host.send(hdr(0), RELAY, '127.0.0.1');
  await sleep(100);
  const payload = Buffer.alloc(52, 7);
  payload.write('R2C1');
  guest.send(Buffer.concat([hdr(1), payload]), RELAY, '127.0.0.1');
  await sleep(100);
  evil.send(Buffer.concat([hdr(1), Buffer.alloc(52, 9)]), RELAY, '127.0.0.1');
  await sleep(150);
  assert.equal(recv.length, 1, 'only the pinned guest is forwarded');
  assert.equal(recv[0].length, 21 + 52);
  assert.equal(recv[0].toString('ascii', 21, 25), 'R2C1');

  // Optional: the real mod client in relay mode (RE2COOP_CLIENT=path\to\re2coop_client.exe)
  if (process.env.RE2COOP_CLIENT) {
    const before = recv.length;
    // the client becomes the guest: the old guest socket goes quiet so the 5 s pin expires
    await sleep(5200);
    const cl = spawn(process.env.RE2COOP_CLIENT, ['relay', `127.0.0.1:${RELAY}`, acc.sessionId, String(acc.connection.token)]);
    await sleep(800);
    cl.kill();
    const got = recv.slice(before);
    assert.ok(got.length > 10, `client packets relayed: ${got.length}`);
    assert.equal(got[0].toString('ascii', 21, 25), 'R2C1');
    assert.equal(got[0].readUInt32LE(25), acc.connection.token);
    console.log(`real client: ${got.length} packets relayed`);
  }

  // close: relay stops, the other side is told
  await call('POST', '/api/coop/close', b, { sessionId: acc.sessionId });
  await sleep(100);
  const relayed = recv.length;
  guest.send(Buffer.concat([hdr(1), payload]), RELAY, '127.0.0.1');
  await sleep(150);
  assert.equal(recv.length, relayed, 'closed session is not relayed');
  assert.ok(evA.got.some((e) => e.type === 'coop' && e.session.state === 'closed'));
  assert.equal((await call('GET', '/api/friends', a)).body.coop, null);

  // unfriend
  await call('DELETE', '/api/friends/Nickb', a);
  assert.equal((await call('GET', '/api/friends', b)).body.friends.length, 0);

  for (const s of [host, guest, evil]) s.close();
  evA.close();
  evB.close();
  console.log('friends selftest: OK');
} catch (e) {
  console.error(log);
  throw e;
} finally {
  srv.kill();
  await sleep(300);
  for (const f of [DBP, DBP + '-wal', DBP + '-shm']) fs.rmSync(f, { force: true });
}
