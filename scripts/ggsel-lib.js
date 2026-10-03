// Minimal GGsel seller API client for scripts/ggsel-lots.js (run on the VPS, reads its .env).
require('dotenv').config({ path: '/root/nova-server/.env' });
const crypto = require('crypto');
const B = 'https://seller.ggsel.com';
async function token() {
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = crypto.createHash('sha256').update(process.env.GGSEL_API_KEY + ts).digest('hex');
  const r = await (await fetch(B + '/api_sellers/api/apilogin', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ seller_id: Number(process.env.GGSEL_SELLER_ID), timestamp: ts, sign }) })).json();
  return r.token;
}
async function call(method, path, auth, body) {
  const r = await fetch(B + path, { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', locale: 'ru', ...(auth ? { Authorization: auth } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return [r.status, j];
}
module.exports = { token, call };
