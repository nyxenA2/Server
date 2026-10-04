// One-command deploy to the VPS. The VPS is the source of truth for the
// catalog: games.js is edited there by Game Adder / the bot's /add, so it is
// always pulled first and never uploaded. Everything else listed in CODE is
// packed into one tarball, unpacked into a staging dir on the VPS, syntax-
// checked there, and only then copied over the live files (each replaced file
// keeps a .bak-<ts>; the newest 3 per file are kept), then pm2 restarts.
//   node scripts/deploy.mjs                  server only
//   node scripts/deploy.mjs --bot            server + Discord bot
//   node scripts/deploy.mjs --site           server + website (next build + upload)
//   node scripts/deploy.mjs --no-server ...  skip the server (e.g. --no-server --site)
//   node scripts/deploy.mjs --dry ...        build the tarballs, print the remote script, touch nothing
// Uses the DPAPI-saved SSH passphrase (game-adder/lib/vpsSecret.mjs) to make a
// temporary unencrypted key copy, deleted at the end. Every ssh/scp costs a
// full handshake (~2-5 s), so the whole deploy is 3 connections at most.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPassphrase } from './game-adder/lib/vpsSecret.mjs';

const HOST = 'root@<VPS_IP>';
const SERVER_DIR = '/root/nova-server';
const BOT_DIR = '/root/nova-discord-bot';
const SITE_DIR = '/var/www/grimunlocked.cc';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOT_ROOT = path.join(ROOT, '..', 'DiscordBot');
const SITE_ROOT = path.join(ROOT, '..', 'NovaWebsite');
const CODE = ['server.js', 'db.js', 'friends.js', 'rooms.js', 'package.json', 'package-lock.json', 'scripts/ggsel-lib.js', 'scripts/ggsel-lots.js'];
const BOT_CODE = ['index.js', 'deploy-commands.js', 'package.json', 'package-lock.json', 'knowledge.md', 'commands', 'lib'];

const args = new Set(process.argv.slice(2));
const doServer = !args.has('--no-server');
const doBot = args.has('--bot');
const doSite = args.has('--site');
const dry = args.has('--dry');

const ts = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
const tag = `nova-deploy-${ts}`;
const remoteTmp = `/tmp/${tag}`;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-deploy-'));
const key = path.join(tmp, 'k');
const sshOpts = ['-i', key, '-o', 'BatchMode=yes'];
const ssh = (cmd) => execFileSync('ssh', [...sshOpts, HOST, cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const scp = (args) => execFileSync('scp', ['-q', ...sshOpts, ...args], { stdio: 'inherit' });
// tar to stdout with cwd set, so neither GNU tar (reads "C:" as a remote
// host) nor Windows' bsdtar ever sees an absolute Windows path.
const pack = (cwd, files, name) => {
  const out = path.join(tmp, `${tag}-${name}.tgz`);
  writeFileSync(out, execFileSync('tar', ['-cz', ...files], { cwd, maxBuffer: 1 << 30 }));
  return out;
};

try {
  if (!dry) {
    copyFileSync(path.join(os.homedir(), '.ssh', 'id_ed25519'), key);
    execFileSync('ssh-keygen', ['-p', '-P', loadPassphrase(), '-N', '', '-f', key], { stdio: 'ignore' });
  }
  const uploads = [];
  const steps = ['set -e', `mkdir -p ${remoteTmp} && mv /tmp/${tag}-*.tgz ${remoteTmp}/ && cd ${remoteTmp}`];

  if (doServer) {
    // 1. Catalog: VPS wins.
    if (!dry) {
      scp([`${HOST}:${SERVER_DIR}/games.js`, path.join(ROOT, 'games.js')]);
      const dirty = execFileSync('git', ['-C', ROOT, 'status', '--porcelain', 'games.js'], { encoding: 'utf8' }).trim();
      console.log(dirty ? 'games.js pulled from the VPS (changed — commit it)' : 'games.js already matches the VPS');
    }

    // 2. Server code: stage, check, swap, restart.
    uploads.push(pack(ROOT, CODE, 'server'));
    const js = CODE.filter((f) => f.endsWith('.js'));
    steps.push(
      `mkdir server && tar xzf ${tag}-server.tgz -C server --no-same-owner`,
      `(cd server && for f in ${js.join(' ')}; do node --check "$f"; done)`,
      `cmp -s server/package-lock.json ${SERVER_DIR}/package-lock.json && lock=same || lock=changed`,
      `(cd ${SERVER_DIR} && for f in ${CODE.join(' ')}; do if [ -f "$f" ]; then cp "$f" "$f.bak-${ts}"; fi; done)`,
      `cp -r server/. ${SERVER_DIR}/`,
      `if [ $lock = changed ]; then (cd ${SERVER_DIR} && npm ci --omit=dev 2>&1 | tail -2); fi`,
      'pm2 restart grim-server --update-env > /dev/null && echo "server restarted"',
      // Newest 3 backups per file (games.js too: Game Adder makes them).
      `(cd ${SERVER_DIR} && for f in ${CODE.join(' ')} games.js; do ls -1t "$f".bak-* 2>/dev/null | tail -n +4 | xargs -r rm -f; done)`,
    );
  }

  // 3. Bot.
  if (doBot) {
    uploads.push(pack(BOT_ROOT, BOT_CODE, 'bot'));
    steps.push(
      `(cd ${BOT_DIR} && tar czf .bak-${ts}.tgz ${BOT_CODE.join(' ')} && ls -1t .bak-*.tgz | tail -n +4 | xargs -r rm -f)`,
      `tar xzf ${tag}-bot.tgz -C ${BOT_DIR} --no-same-owner`,
      `(cd ${BOT_DIR} && npm ci --omit=dev 2>&1 | tail -1) && pm2 restart grim-bot > /dev/null && echo "bot restarted"`,
    );
  }

  // 4. Website: static export, swapped in with --delete so stale hashed
  // chunks from older builds don't pile up.
  if (doSite) {
    rmSync(path.join(SITE_ROOT, 'out'), { recursive: true, force: true });
    execFileSync('npm', ['run', 'build'], { cwd: SITE_ROOT, stdio: 'inherit', shell: true });
    uploads.push(pack(path.join(SITE_ROOT, 'out'), ['.'], 'site'));
    steps.push(
      `mkdir site && tar xzf ${tag}-site.tgz -C site --no-same-owner && chmod -R a+rX site`,
      `rsync -a --delete site/ ${SITE_DIR}/ && echo "site updated"`,
    );
  }

  if (!uploads.length) throw new Error('nothing to deploy');
  if (doServer) {
    steps.push(
      'sleep 4', // let pm2 boot it
      'pm2 logs grim-server --lines 6 --nostream --no-color | tail -6',
      'curl -s -o /dev/null -w "health %{http_code}\\n" http://127.0.0.1:4000/api/mods',
    );
  }
  steps.push(`cd / && rm -rf ${remoteTmp}`);

  if (dry) {
    for (const f of uploads) {
      const files = execFileSync('tar', ['-tzf', path.basename(f)], { cwd: tmp, encoding: 'utf8' }).trim().split('\n');
      console.log(`${path.basename(f)}: ${files.length} entries (${files.slice(0, 6).join(', ')}${files.length > 6 ? ', …' : ''})`);
    }
    console.log(steps.join('\n'));
  } else {
    scp([...uploads, `${HOST}:/tmp/`]);
    try {
      console.log(ssh(steps.join('\n')));
    } catch (e) {
      console.log(e.stdout ?? '');
      throw e;
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
