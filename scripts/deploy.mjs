// One-command deploy to the VPS. The VPS is the source of truth for the
// catalog: games.js is edited there by Game Adder / the bot's /add, so it is
// always pulled first and never uploaded. Everything else listed in CODE is
// backed up on the VPS (.bak-<ts>) and replaced, then pm2 restarts.
//   node scripts/deploy.mjs          server only
//   node scripts/deploy.mjs --bot    server + Discord bot
// Uses the DPAPI-saved SSH passphrase (game-adder/lib/vpsSecret.mjs) to make a
// temporary unencrypted key copy, deleted at the end.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPassphrase } from './game-adder/lib/vpsSecret.mjs';

const HOST = 'root@<VPS_IP>';
const SERVER_DIR = '/root/nova-server';
const BOT_DIR = '/root/nova-discord-bot';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOT_ROOT = path.join(ROOT, '..', 'DiscordBot');
const CODE = ['server.js', 'db.js', 'friends.js', 'rooms.js', 'package.json', 'package-lock.json', 'scripts/ggsel-lib.js', 'scripts/ggsel-lots.js'];
const BOT_CODE = ['index.js', 'deploy-commands.js', 'package.json', 'package-lock.json', 'knowledge.md', 'commands', 'lib'];

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-deploy-'));
const key = path.join(tmp, 'k');
copyFileSync(path.join(os.homedir(), '.ssh', 'id_ed25519'), key);
execFileSync('ssh-keygen', ['-p', '-P', loadPassphrase(), '-N', '', '-f', key], { stdio: 'ignore' });
const sshOpts = ['-i', key, '-o', 'BatchMode=yes'];
const ssh = (cmd) => execFileSync('ssh', [...sshOpts, HOST, cmd], { encoding: 'utf8' });
const scp = (args) => execFileSync('scp', ['-q', '-r', ...sshOpts, ...args], { stdio: 'inherit' });
const ts = new Date().toISOString().replace(/\D/g, '').slice(0, 12);

try {
  // 1. Catalog: VPS wins.
  scp([`${HOST}:${SERVER_DIR}/games.js`, path.join(ROOT, 'games.js')]);
  const dirty = execFileSync('git', ['-C', ROOT, 'status', '--porcelain', 'games.js'], { encoding: 'utf8' }).trim();
  console.log(dirty ? 'games.js pulled from the VPS (changed — commit it)' : 'games.js already matches the VPS');

  // 2. Server code.
  const lockBefore = ssh(`sha1sum ${SERVER_DIR}/package-lock.json | cut -c1-40`).trim();
  ssh(`cd ${SERVER_DIR} && for f in ${CODE.join(' ')}; do [ -f $f ] && cp $f $f.bak-${ts}; done`);
  for (const f of CODE) scp([path.join(ROOT, f), `${HOST}:${SERVER_DIR}/${f}`]);
  const lockAfter = ssh(`sha1sum ${SERVER_DIR}/package-lock.json | cut -c1-40`).trim();
  if (lockBefore !== lockAfter) console.log(ssh(`cd ${SERVER_DIR} && npm ci --omit=dev 2>&1 | tail -2`));
  ssh(`cd ${SERVER_DIR} && node --check server.js && node --check db.js && node --check friends.js && node --check rooms.js`);
  ssh('pm2 restart grim-server --update-env > /dev/null');

  // 3. Bot.
  if (process.argv.includes('--bot')) {
    ssh(`cd ${BOT_DIR} && tar czf .bak-${ts}.tgz ${BOT_CODE.join(' ')}`);
    for (const f of BOT_CODE) scp([path.join(BOT_ROOT, f), `${HOST}:${BOT_DIR}/`]);
    console.log(ssh(`cd ${BOT_DIR} && npm ci --omit=dev 2>&1 | tail -1 && pm2 restart grim-bot > /dev/null && echo bot restarted`));
  }

  execFileSync('node', ['-e', 'setTimeout(()=>{},4000)']); // let pm2 boot it
  console.log(ssh('pm2 logs grim-server --lines 6 --nostream --no-color | tail -6'));
  console.log(ssh(`curl -s -o /dev/null -w "health %{http_code}\\n" http://127.0.0.1:4000/api/mods`));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
