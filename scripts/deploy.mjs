// One-command deploy to the VPS. The VPS owns the catalog (never uploaded); its state is written to catalog.snapshot.json after a server deploy.
//   node scripts/deploy.mjs [--bot] [--site] [--no-server] [--dry] [--skip-tests] [--dirty] [--yes]
import { execFile, execFileSync, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { HOST, openVps } from './lib/vps.mjs';

const SERVER_DIR = '/root/nova-server';
const BOT_DIR = '/root/nova-discord-bot';
const SITE_DIR = '/var/www/grimunlocked.cc';
const HEALTH = 'http://127.0.0.1:4000/api/health';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOT_ROOT = path.join(ROOT, '..', 'DiscordBot');
const SITE_ROOT = path.join(ROOT, '..', 'NovaWebsite');
const VERSION_FILE = 'deploy-version.json'; // gitignored, written per deploy
const CODE = ['server.js', 'db.js', 'schema.js', 'migrations.js', 'friends.js', 'rooms.js', 'lib', 'routes', 'store', 'package.json', 'package-lock.json', 'mods.js', 'scripts/catalog-cli.mjs', 'scripts/lib/gameZip.mjs', VERSION_FILE];
const BOT_CODE = ['index.js', 'deploy-commands.js', 'package.json', 'package-lock.json', 'knowledge.md', 'commands', 'lib'];
// Repo-owned folders: files missing from the new tarball are deleted.
const SERVER_OWNED = ['lib', 'routes', 'store'];
const BOT_OWNED = ['commands', 'lib'];

const args = new Set(process.argv.slice(2));
const doServer = !args.has('--no-server');
const doBot = args.has('--bot');
const doSite = args.has('--site');
const dry = args.has('--dry');

const execFileP = promisify(execFile);
const ts = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
const tag = `nova-deploy-${ts}`;
const remoteTmp = `/tmp/${tag}`;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-deploy-'));
let vps = null; // not opened for --dry: no key, no connection
const ssh = (cmd) => vps.ssh(cmd);
const scp = (a) => vps.scp(a);
// tar to stdout with cwd set: no absolute Windows path reaches tar.
const pack = (cwd, files, name) => {
  const out = path.join(tmp, `${tag}-${name}.tgz`);
  writeFileSync(out, execFileSync('tar', ['-cz', ...files], { cwd, maxBuffer: 1 << 30 }));
  return out;
};

/** { commit, dirty } of a repo — uncommitted or untracked files among the
 * deployed `paths` count — and refuses to go on unless --dirty. */
function gitState(dir, name, paths) {
  const commit = execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--', ...paths], { encoding: 'utf8' }).trim() !== '';
  if (dirty && !args.has('--dirty')) {
    throw new Error(`${name}: uncommitted changes — commit them, or pass --dirty to deploy the working tree as is`);
  }
  return { commit, dirty };
}

async function confirm(question) {
  if (args.has('--yes') || !process.stdin.isTTY) return args.has('--yes');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y/i.test(a.trim());
}

// Remote shell: restores the .bak of a part and restarts it.
const restoreServer = `(cd ${SERVER_DIR} && tar xzf .bak-${ts}.tgz && { cmp -s package-lock.json ${remoteTmp}/server/package-lock.json || npm ci --omit=dev 2>&1 | tail -2; } ; pm2 restart grim-server --update-env > /dev/null)`;
const restoreBot = `(cd ${BOT_DIR} && tar xzf .bak-${ts}.tgz && { cmp -s package-lock.json ${remoteTmp}/bot/package-lock.json || npm ci --omit=dev 2>&1 | tail -1; } ; pm2 restart grim-bot > /dev/null)`;
// Removes files under the owned folders that the staged copy doesn't have.
const pruneStale = (live, staged, dirs) =>
  `(cd ${live} && for f in $(find ${dirs.join(' ')} -type f 2>/dev/null); do [ -e "${staged}/$f" ] || { rm -f "$f"; echo "removed stale $f"; }; done)`;

try {
  // ── 1. Local checks ────────────────────────────────────────────────────────
  const version = { at: new Date().toISOString() };
  if (doServer) Object.assign(version, gitState(ROOT, 'Server', CODE.filter((f) => f !== VERSION_FILE)));
  if (doBot) version.bot = gitState(BOT_ROOT, 'DiscordBot', BOT_CODE);
  if (doSite) version.site = gitState(SITE_ROOT, 'NovaWebsite', ['app', 'components', 'lib', 'public', 'package.json', 'package-lock.json', 'next.config.ts']);

  if (!args.has('--skip-tests')) {
    if (doServer) {
      // In parallel: each test has its own port and throwaway DB. Throwaway secrets, so a machine without Server/.env can run them.
      const secret = () => randomBytes(32).toString('hex');
      const env = { ...process.env, JWT_SECRET: secret(), ADMIN_SECRET: secret(), DISCORD_BOT_SECRET: secret(), BOT_ADMIN_SECRET: secret(), TURN_SECRET: secret() };
      // name -> node arguments; the typecheck and the contract-copies check need no secrets but get them too.
      const tests = {
        'api-selftest.mjs': [path.join('scripts', 'api-selftest.mjs')],
        'friends-selftest.mjs': [path.join('scripts', 'friends-selftest.mjs')],
        'rooms-selftest.mjs': [path.join('scripts', 'rooms-selftest.mjs')],
        'schema-selftest.mjs': [path.join('scripts', 'schema-selftest.mjs')],
        'mirror-check.mjs': [path.join('scripts', 'mirror-check.mjs')],
        'typecheck': [path.join('node_modules', 'typescript', 'bin', 'tsc'), '-p', '.'],
        'contract copies': [path.join('scripts', 'sync-contract.mjs'), '--check'],
      };
      console.log(`· tests (parallel): ${Object.keys(tests).join(', ')}`);
      const results = await Promise.allSettled(Object.values(tests).map((args) =>
        execFileP(process.execPath, args, { cwd: ROOT, env, timeout: 180_000, maxBuffer: 16 << 20 })));
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') return;
        console.log(String(r.reason.stdout ?? '').split('\n').slice(-15).join('\n'));
        console.error(String(r.reason.stderr ?? '').split('\n').slice(-10).join('\n'));
        throw new Error(`${Object.keys(tests)[i]} failed — nothing was deployed (--skip-tests to override)`);
      });
    }
    if (doBot) {
      console.log('· bot: node --check');
      const files = execFileSync('git', ['-C', BOT_ROOT, 'ls-files', '*.js'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
      for (const f of files) execFileSync('node', ['--check', path.join(BOT_ROOT, f)], { stdio: 'inherit' });
      console.log('· bot: typecheck');
      execFileSync(process.execPath, [path.join('node_modules', 'typescript', 'bin', 'tsc'), '-p', '.'], { cwd: BOT_ROOT, stdio: 'inherit' });
    }
  }

  const uploads = [];
  if (doServer) {
    writeFileSync(path.join(ROOT, VERSION_FILE), JSON.stringify(version));
    try {
      uploads.push(pack(ROOT, CODE, 'server'));
    } finally {
      rmSync(path.join(ROOT, VERSION_FILE), { force: true });
    }
  }
  if (doBot) uploads.push(pack(BOT_ROOT, BOT_CODE, 'bot'));
  // The site is built from the live API (next build), so with the server it waits until the new server is up (phase 2 below).
  const buildSite = () => {
    rmSync(path.join(SITE_ROOT, 'out'), { recursive: true, force: true });
    execSync('npm run build', { cwd: SITE_ROOT, stdio: 'inherit' });
    return pack(path.join(SITE_ROOT, 'out'), ['.'], 'site');
  };
  const siteAfterServer = doSite && doServer;
  if (doSite && !siteAfterServer) uploads.push(buildSite());
  if (!uploads.length) throw new Error('nothing to deploy');

  // ── 2. VPS pre-check ───────────────────────────────────────────────────────
  if (!dry) vps = openVps();
  if (doServer && !dry) {
    let live = null;
    try { live = JSON.parse(ssh(`curl -s -m 5 ${HEALTH}`)); } catch { /* old build without /api/health, or it is down */ }
    if (live) {
      console.log(`live: commit ${live.commit ?? '?'}${live.dirty ? ' (dirty)' : ''}, ${live.online ?? '?'} online, ${live.rooms ?? '?'} lobbies open`);
      // roomsPersist: the live build snapshots lobbies on exit, so the restart keeps them.
      if (live.rooms > 0 && !live.roomsPersist && !(await confirm(`${live.rooms} lobbies are open — the restart closes them. Deploy now?`))) {
        throw new Error('cancelled: lobbies open (wait, or pass --yes)');
      }
    }
  }

  // ── 3. Remote script ───────────────────────────────────────────────────────
  const steps = ['set -e', `mkdir -p ${remoteTmp} && mv /tmp/${tag}-*.tgz ${remoteTmp}/ && cd ${remoteTmp}`, 'failed=""'];

  if (doServer) {
    steps.push(
      `mkdir server && tar xzf ${tag}-server.tgz -C server --no-same-owner`,
      `(cd server && for f in $(find . -name '*.js' -not -path './node_modules/*'); do node --check "$f"; done)`,
      `cmp -s server/package-lock.json ${SERVER_DIR}/package-lock.json && lock=same || lock=changed`,
      // One archive of what is about to be replaced.
      `(cd ${SERVER_DIR} && tar czf .bak-${ts}.tgz $(for f in ${CODE.join(' ')}; do [ -e "$f" ] && echo "$f"; done) && ls -1t .bak-*.tgz | tail -n +4 | xargs -r rm -f)`,
      // Database snapshot before the new code (and its migrations) starts.
      `(cd ${SERVER_DIR} && mkdir -p backups && node -e "require('dotenv').config(); const D=require('better-sqlite3'); new D(process.env.GRIM_DB_PATH||'grim.db',{readonly:true}).backup('backups/pre-deploy-${ts}.db').then(()=>console.log('db snapshot backups/pre-deploy-${ts}.db'))" && ls -1t backups/pre-deploy-*.db | tail -n +6 | xargs -r rm -f)`,
      `cp -r server/. ${SERVER_DIR}/`,
      pruneStale(SERVER_DIR, `${remoteTmp}/server`, SERVER_OWNED),
      `if [ $lock = changed ]; then (cd ${SERVER_DIR} && npm ci --omit=dev 2>&1 | tail -2); fi`,
      'pm2 restart grim-server --update-env > /dev/null && echo "server restarted"',
    );
  }

  if (doBot) {
    steps.push(
      `mkdir bot && tar xzf ${tag}-bot.tgz -C bot --no-same-owner`,
      `(cd bot && for f in $(find . -name '*.js' -not -path './node_modules/*'); do node --check "$f"; done)`,
      `cmp -s bot/package-lock.json ${BOT_DIR}/package-lock.json && botlock=same || botlock=changed`,
      `(cd ${BOT_DIR} && tar czf .bak-${ts}.tgz ${BOT_CODE.join(' ')} && ls -1t .bak-*.tgz | tail -n +4 | xargs -r rm -f)`,
      `cp -r bot/. ${BOT_DIR}/`,
      pruneStale(BOT_DIR, `${remoteTmp}/bot`, BOT_OWNED),
      `if [ $botlock = changed ]; then (cd ${BOT_DIR} && npm ci --omit=dev 2>&1 | tail -1); fi`,
      'pm2 restart grim-bot > /dev/null && echo "bot restarted"',
    );
  }

  // Static export, swapped in with --delete for pages. _next/static is kept: browsers holding a cached page of the
  // previous build still load its hashed CSS/JS (deleting them left the site unstyled after the 2026-10-10 deploy).
  // Chunks older than 14 days are dropped.
  const siteSteps = [
    `mkdir site && tar xzf ${tag}-site.tgz -C site --no-same-owner && chmod -R a+rX site`,
    `rsync -a --delete --exclude /_next/static/ site/ ${SITE_DIR}/ && rsync -a site/_next/static/ ${SITE_DIR}/_next/static/ && echo "site updated"`,
    `find ${SITE_DIR}/_next/static -type f -mtime +14 -delete`,
  ];
  if (doSite && !siteAfterServer) steps.push(...siteSteps);

  // ── 4. Health, rollback ────────────────────────────────────────────────────
  if (doServer) {
    steps.push(
      'ok=""',
      `for i in $(seq 1 20); do sleep 1; h=$(curl -s -m 3 ${HEALTH} || true); case "$h" in *'"ok":true'*'"at":"${version.at}"'*) ok=1; break;; esac; done`,
      `if [ -n "$ok" ]; then echo "server health ok: $h"; else echo "SERVER UNHEALTHY — rolling back"; pm2 logs grim-server --lines 15 --nostream --no-color | tail -15; ${restoreServer}; failed="$failed server"; fi`,
    );
  }
  if (doBot) {
    steps.push(
      'sleep 5',
      `if pm2 jlist | node -e "const l=JSON.parse(require('fs').readFileSync(0,'utf8')).find(p=>p.name==='grim-bot'); process.exit(l&&l.pm2_env.status==='online'&&Date.now()-l.pm2_env.pm_uptime>=4000?0:1)"; then echo "bot online"; else echo "BOT NOT ONLINE — rolling back"; pm2 logs grim-bot --lines 15 --nostream --no-color | tail -15; ${restoreBot}; failed="$failed bot"; fi`,
    );
  }
  steps.push(`cd / && rm -rf ${remoteTmp}`, 'if [ -n "$failed" ]; then echo "ROLLED BACK:$failed"; exit 3; fi');

  if (dry) {
    for (const f of uploads) {
      const files = execFileSync('tar', ['-tzf', path.basename(f)], { cwd: tmp, encoding: 'utf8' }).trim().split('\n');
      console.log(`${path.basename(f)}: ${files.length} entries (${files.slice(0, 6).join(', ')}${files.length > 6 ? ', …' : ''})`);
    }
    console.log(`version: ${JSON.stringify(version)}`);
    console.log(steps.join('\n'));
    if (siteAfterServer) console.log('\n# phase 2, after the server is healthy: build the site, then\n' + siteSteps.join('\n'));
  } else {
    scp([...uploads, `${HOST}:/tmp/`]);
    try {
      console.log(ssh(steps.join('\n')));
    } catch (e) {
      console.log(e.stdout ?? '');
      throw new Error(String(e.stdout ?? '').includes('ROLLED BACK') ? 'deploy failed health checks and was rolled back (see above)' : e.message);
    }
    if (siteAfterServer) {
      // Phase 2: the server above is healthy (else we threw), so the build reads the new API.
      scp([buildSite(), `${HOST}:/tmp/`]);
      console.log(ssh(['set -e', `mkdir -p ${remoteTmp} && mv /tmp/${tag}-site.tgz ${remoteTmp}/ && cd ${remoteTmp}`, ...siteSteps, `cd / && rm -rf ${remoteTmp}`].join('\n')));
    }
    if (doServer) {
      // The VPS catalog, as one game per line, next to the code.
      writeFileSync(path.join(ROOT, 'catalog.snapshot.json'), ssh(`cd ${SERVER_DIR} && node scripts/catalog-cli.mjs export`));
      const changed = execFileSync('git', ['-C', ROOT, 'status', '--porcelain', 'catalog.snapshot.json'], { encoding: 'utf8' }).trim();
      console.log(changed ? 'catalog.snapshot.json updated from the VPS (changed — commit it)' : 'catalog.snapshot.json matches the VPS');
    }
  }
} catch (e) {
  console.error(`\ndeploy: ${e.message}`);
  process.exitCode = 1;
} finally {
  vps?.close();
  rmSync(tmp, { recursive: true, force: true });
}
