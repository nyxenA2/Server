'use strict';
// Signs per-user Lua configs for NovaLauncher (verified by secure_config.rs) and watermarks every copy
// so a leaked .lua can be traced to the account/session it was issued to. node:crypto only.
const crypto = require('node:crypto');

// Must match DOMAIN / signing_message in NovaLauncher/src-tauri/src/secure_config.rs.
const DOMAIN = Buffer.from('NovaLauncher/SecureConfig/v2\0', 'latin1');
const MARKER_RE = /^-- \[NovaSec:WM:([\w-]+\.[\w-]+)\]$/m;
const ZW = ['​', '‌', '‍']; // base-3 digits, 6 per byte (3^6 >= 256)
const ZW_RE = /[​‌‍]/g;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const u64 = (n) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`u64 expected, got ${n}`);
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

/** Byte-exact twin of SignedConfigEnvelope::signing_message in Rust. Every string/payload is u64-BE length-prefixed. */
function signingMessage({ targetId, version, userId, sessionId, deviceHwid, nonce, issuedAt, expiresAt, payload }) {
  const lp = (v) => {
    const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
    return Buffer.concat([u64(b.length), b]);
  };
  return Buffer.concat([
    DOMAIN, lp(targetId), u64(version), lp(userId), lp(sessionId), lp(deviceHwid), lp(nonce),
    u64(issuedAt), u64(expiresAt), lp(payload),
  ]);
}

/** privateKey: PEM string, KeyObject, 32-byte raw seed or PKCS8 DER Buffer. */
function toPrivateKey(k) {
  if (k && k.type === 'private') return k;
  if (Buffer.isBuffer(k)) {
    return k.length === 32
      ? crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, k]), format: 'der', type: 'pkcs8' })
      : crypto.createPrivateKey({ key: k, format: 'der', type: 'pkcs8' });
  }
  return crypto.createPrivateKey(k);
}

/** @returns {{privateKey: string, publicKey: Buffer, publicKeyHex: string, publicKeyBase64: string}} publicKey is the raw 32 bytes the launcher embeds. */
function generateEd25519KeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    privateKey: String(privateKey.export({ format: 'pem', type: 'pkcs8' })),
    publicKey: raw,
    publicKeyHex: raw.toString('hex'),
    publicKeyBase64: raw.toString('base64'),
  };
}

// ---- watermark ----

const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(s).digest();

function makeToken({ userId, sessionId, issuedAt, targetId }, secret) {
  const p = Buffer.from(JSON.stringify({ u: userId, s: sessionId, i: issuedAt, t: targetId })).toString('base64url');
  return `${p}.${hmac(secret, p).toString('base64url')}`;
}

function toZeroWidth(text) {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    let v = byte;
    let digits = '';
    for (let i = 0; i < 6; i++, v = Math.floor(v / 3)) digits = ZW[v % 3] + digits;
    out += digits;
  }
  return out;
}

function fromZeroWidth(s) {
  const chars = s.match(ZW_RE);
  if (!chars || chars.length % 6) return null;
  const bytes = [];
  for (let i = 0; i < chars.length; i += 6) {
    let v = 0;
    for (let j = 0; j < 6; j++) v = v * 3 + ZW.indexOf(chars[i + j]);
    if (v > 255) return null;
    bytes.push(v);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Header comment (visible) + trailing comment (zero-width only, both inside Lua comments so the script still parses). */
function embedWatermark(lua, claims, secret) {
  const token = makeToken(claims, secret);
  const marker = `-- [NovaSec:WM:${token}]`;
  const body = lua.replace(ZW_RE, '').replace(/\r?\n$/, '');
  return { lua: `${marker}\n${body}\n--${toZeroWidth(token)}\n`, marker };
}

function checkToken(token, secret) {
  const [p, mac] = String(token).split('.');
  if (!p || !mac) return null;
  const want = hmac(secret, p);
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    return { userId: c.u, sessionId: c.s, issuedAt: c.i, targetId: c.t };
  } catch { return null; }
}

/**
 * Leak investigation: recover who a .lua copy was issued to. Reads the visible marker and the zero-width
 * copy; any marker present but unverifiable, or the two disagreeing, counts as tampered.
 * @returns {{valid: boolean, userId: ?string, sessionId: ?string, issuedAt: ?number, targetId: ?string, tampered: boolean}}
 */
function extractAndVerifyWatermark(luaContent, hmacSecret) {
  const text = Buffer.isBuffer(luaContent) ? luaContent.toString('utf8') : String(luaContent);
  const tokens = [text.match(MARKER_RE)?.[1], fromZeroWidth(text)].filter(Boolean);
  const none = { valid: false, userId: null, sessionId: null, issuedAt: null, targetId: null, tampered: false };
  if (!tokens.length) return none;
  const claims = tokens.map((t) => checkToken(t, hmacSecret));
  // A stripped copy leaves one token (valid); an edited/forged one leaves a bad or mismatched token.
  const ok = claims.every(Boolean) && tokens.every((t) => t === tokens[0]);
  return ok ? { valid: true, ...claims[0], tampered: false } : { ...none, tampered: true };
}

// ---- signing ----

/**
 * @param {object} o
 * @param {string} o.targetId @param {number} o.version @param {string|Buffer} o.luaScript
 * @param {string} o.userId @param {string} o.sessionId @param {string} [o.deviceHwid=''] @param {string} [o.nonce] @param {number} [o.ttlSeconds=3600]
 * @param {string|Buffer|crypto.KeyObject} o.privateKey @param {string|Buffer} o.hmacSecret
 */
function signConfig({ targetId, version, luaScript, userId, sessionId, deviceHwid, nonce, ttlSeconds = 3600, privateKey, hmacSecret }) {
  if (typeof targetId !== 'string' || !targetId) throw new TypeError('targetId required');
  if (typeof userId !== 'string' || !userId || typeof sessionId !== 'string' || !sessionId) throw new TypeError('userId/sessionId required');
  if (typeof deviceHwid !== 'string') deviceHwid = '';
  nonce ||= crypto.randomUUID();
  if (!hmacSecret || hmacSecret.length < 16) throw new TypeError('hmacSecret too short');
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) throw new TypeError('ttlSeconds must be a positive integer');
  const lua = Buffer.isBuffer(luaScript) ? luaScript.toString('utf8') : luaScript;
  if (typeof lua !== 'string') throw new TypeError('luaScript must be string or Buffer');
  // Steam configs are strictly addappid/setManifestid/addtoken lines; the check is keyed on the numeric appid.
  if (/^\d+$/.test(targetId) && !require('./mhImport').isSafeLua(lua, targetId)) throw new Error('luaScript failed isSafeLua');

  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + ttlSeconds;
  const wm = embedWatermark(lua, { userId, sessionId, issuedAt, targetId }, hmacSecret);
  const payload = Buffer.from(wm.lua, 'utf8');
  const signature = crypto.sign(null, signingMessage({ targetId, version, userId, sessionId, deviceHwid, nonce, issuedAt, expiresAt, payload }), toPrivateKey(privateKey));
  return {
    target_id: targetId, version, user_id: userId, session_id: sessionId, device_hwid: deviceHwid, nonce,
    issued_at: issuedAt, expires_at: expiresAt,
    payload: payload.toString('base64'), signature: signature.toString('base64'),
    watermark: { userId, marker: wm.marker },
  };
}

/** Same checks as the launcher minus replay/expiry: signature over the exact envelope fields. publicKey: raw 32 bytes. */
function verifyEnvelopeSignature(env, publicKey) {
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey]), format: 'der', type: 'spki' });
  const msg = signingMessage({
    targetId: env.target_id, version: env.version, userId: env.user_id, sessionId: env.session_id,
    deviceHwid: env.device_hwid, nonce: env.nonce, issuedAt: env.issued_at, expiresAt: env.expires_at,
    payload: Buffer.from(env.payload, 'base64'),
  });
  return crypto.verify(null, msg, key, Buffer.from(env.signature, 'base64'));
}

module.exports = { embedWatermark, signConfig, extractAndVerifyWatermark, generateEd25519KeyPair, signingMessage, verifyEnvelopeSignature };
