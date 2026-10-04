// One-command deploy to the VPS. The VPS is the source of truth for the
// catalog: it lives in the VPS database and is edited there by Game Adder / the
// bot's /add, so it is never uploaded; after a server deploy its current state
// is written to catalog.snapshot.json (commit it: history of catalog changes).
// Everything listed in CODE is packed into one tarball, unpacked into a staging dir on the VPS, syntax-
// checked there, and only then copied over the live files (each replaced file
// goes into .bak-<ts>.tgz; the newest 3 archives are kept), then pm2 restarts.
//   node scripts/deploy.mjs                  server only
//   node scripts/deploy.mjs --bot            server + Discord bot
//   node scripts/deploy.mjs --site           server + website (next build + upload)
//   node scripts/deploy.mjs --no-server ...  skip the server (e.g. --no-server --site)
//   node scripts/deploy.mjs --dry ...        build the tarballs, print the remote script, touch nothing
// SSH access comes from lib/vps.mjs (DPAPI-saved passphrase, temporary key
// copy deleted at the end). Every ssh/scp costs a full handshake (~2-5 s), so
// the whole deploy is 3 connections at most.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, openVps } from './lib/vps.mjs';

const SERVER_DIR = '/root/nova-server';
const BOT_DIR = '/root/nova-discord-bot';
const SITE_DIR = '/var/www/grimunlocked.cc';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOT_ROOT = path.join(ROOT, '..', 'DiscordBot');
const SITE_ROOT = path.join(ROOT, '..', 'NovaWebsite');
const CODE = ['server.js', 'db.js', 'schema.js', 'migrations.js', 'friends.js', 'rooms.js', 'lib', 'routes', 'package.json', 'package-lock.json', 'mods.js', 'scripts/catalog-cli.mjs', 'scripts/lib/gameZip.mjs', 'scripts/ggsel-lib.js', 'scripts/ggsel-lots.js'];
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
let vps = null; // not opened for --dry: no key, no connection
const ssh = (cmd) => vps.ssh(cmd);
const scp = (args) => vps.scp(args);
// tar to stdout with cwd set, so neither GNU tar (reads "C:" as a remote
// host) nor Windows' bsdtar ever sees an absolute Windows path.
const pack = (cwd, files, name) => {
  const out = path.join(tmp, `${tag}-${name}.tgz`);
  writeFileSync(out, execFileSync('tar', ['-cz', ...files], { cwd, maxBuffer: 1 << 30 }));
  return out;
};

try {
  if (!dry) vps = openVps();
  const uploads = [];
  const steps = ['set -e', `mkdir -p ${remoteTmp} && mv /tmp/${tag}-*.tgz ${remoteTmp}/ && cd ${remoteTmp}`];

  if (doServer) {
    uploads.push(pack(ROOT, CODE, 'server'));
    steps.push(
      `mkdir server && tar xzf ${tag}-server.tgz -C server --no-same-owner`,
      `(cd server && for f in $(find . -name '*.js' -not -path './node_modules/*'); do node --check "$f"; done)`,
      `cmp -s server/package-lock.json ${SERVER_DIR}/package-lock.json && lock=same || lock=changed`,
      // One archive of what is about to be replaced.
      `(cd ${SERVER_DIR} && tar czf .bak-${ts}.tgz $(for f in ${CODE.join(' ')}; do [ -e "$f" ] && echo "$f"; done) && ls -1t .bak-*.tgz | tail -n +4 | xargs -r rm -f)`,
      `cp -r server/. ${SERVER_DIR}/`,
      `if [ $lock = changed ]; then (cd ${SERVER_DIR} && npm ci --omit=dev 2>&1 | tail -2); fi`,
      'pm2 restart grim-server --update-env > /dev/null && echo "server restarted"',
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
    if (doServer) {
      // The VPS catalog, as one game per line, next to the code.
      writeFileSync(path.join(ROOT, 'catalog.snapshot.json'), ssh(`cd ${SERVER_DIR} && node scripts/catalog-cli.mjs export`));
      const dirty = execFileSync('git', ['-C', ROOT, 'status', '--porcelain', 'catalog.snapshot.json'], { encoding: 'utf8' }).trim();
      console.log(dirty ? 'catalog.snapshot.json updated from the VPS (changed — commit it)' : 'catalog.snapshot.json matches the VPS');
    }
  }
} finally {
  vps?.close();
  rmSync(tmp, { recursive: true, force: true });
}
