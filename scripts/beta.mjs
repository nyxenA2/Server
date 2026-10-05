// Beta testers and player error reports, from the console (needs ADMIN_SECRET in Server/.env):
//   node scripts/beta.mjs list                  beta testers
//   node scripts/beta.mjs add <nickname>        give the beta channel
//   node scripts/beta.mjs remove <nickname>
//   node scripts/beta.mjs reports [limit]       latest error reports
//   node scripts/beta.mjs report <id>           one report in full (diagnostics + logs)
//   node scripts/beta.mjs delete-report <id>
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.NOVA_API || 'https://api.grimunlocked.cc';
const dir = path.dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(readFileSync(path.join(dir, '..', '.env'), 'utf8').split(/\r?\n/)
  .filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
if (!env.ADMIN_SECRET) throw new Error('ADMIN_SECRET missing in Server/.env');

async function api(method, p, body) {
  const r = await fetch(API + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${p}: HTTP ${r.status} ${json.error ?? ''}`);
  return json;
}

const [cmd, arg] = process.argv.slice(2);
const when = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
switch (cmd) {
  case 'list':
    for (const t of await api('GET', '/api/admin/beta')) console.log(`${t.nickname ?? '(no nickname)'}\t${t.email}\t${when(t.added_at)}`);
    break;
  case 'add':
  case 'remove': {
    if (!arg) throw new Error(`usage: beta.mjs ${cmd} <nickname>`);
    const r = await api('POST', '/api/admin/beta', { nickname: arg, enabled: cmd === 'add' });
    console.log(`${r.email}: beta=${r.beta}`);
    break;
  }
  case 'reports':
    for (const r of await api('GET', `/api/admin/reports?limit=${arg ?? 20}`)) {
      console.log(`#${r.id}\t${when(r.created_at)}\t${r.channel}\tv${r.version ?? '?'}\t${r.nickname ?? r.email}\t${(r.note ?? '').slice(0, 80)}`);
    }
    break;
  case 'report': {
    if (!arg) throw new Error('usage: beta.mjs report <id>');
    const r = await api('GET', `/api/admin/reports/${arg}`);
    const diag = JSON.parse(r.payload.diagnostics ?? 'null');
    console.log(`#${r.id} ${when(r.created_at)} ${r.channel} v${r.version} ${r.nickname ?? r.email}\n\nNOTE: ${r.note ?? '-'}\n`);
    console.log('--- diagnostics ---');
    console.log(JSON.stringify({ ...diag, netLog: undefined }, null, 2));
    console.log('--- net.log (tail) ---\n' + (diag?.netLog ?? '-'));
    console.log('--- launcher log ---\n' + (r.payload.clientLog || '-'));
    break;
  }
  case 'delete-report':
    console.log(await api('DELETE', `/api/admin/reports/${arg}`));
    break;
  default:
    console.log('usage: beta.mjs list | add <nick> | remove <nick> | reports [n] | report <id> | delete-report <id>');
}
