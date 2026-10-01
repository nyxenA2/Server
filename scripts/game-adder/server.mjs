// "Game Adder" — the desktop tool for adding a batch of games from bot
// .zips without touching the command line. `node scripts/game-adder/server.mjs`
// starts a tiny Express server on 127.0.0.1 only (never exposed to the
// network — this handles the VPS SSH passphrase) and opens it as a
// borderless Edge "app" window, so it looks and feels like a native app
// with zero build step (no Electron/Tauri).
//
// Flow: drop N .zip files in the browser → /api/parse extracts+validates
// each (reusing scripts/lib/gameZip.mjs, same as the CLI) and holds the
// extracted files server-side keyed by a token → the human edits
// name/category/online per game in a table → /api/commit writes them all
// into games.js + stages the files → /api/deploy (optional, needs the VPS
// key's passphrase — typed once and optionally remembered, see
// lib/vpsSecret.mjs for where/how) scp's everything up and hits
// /api/admin/reload-games — no pm2 restart.

import express from 'express';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  extractAndParseZip, fetchSteamInfo, loadGamesData, checkConflicts,
  insertGameEntry, stageFiles, cleanupExtractDir, extractOnlineContent, CATEGORY_ARRAY,
  STORAGE_LUA_DIR, STORAGE_MANIFEST_DIR, STORAGE_ONLINE_DIR, STORAGE_EXCLUSIVE_DIR, GAMES_PATH,
} from '../lib/gameZip.mjs';
import { hasSavedPassphrase, savePassphrase, loadPassphrase } from './lib/vpsSecret.mjs';

const PORT = 5757;
const VPS_HOST = 'root@<VPS_IP>';
const VPS_DIR = '/root/nova-server';
const ENV_PATH = join(import.meta.dirname, '..', '..', '.env');

function readEnv() {
  const env = {};
  if (!existsSync(ENV_PATH)) return env;
  for (const line of readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}

const app = express();
app.use(express.json({ limit: '2gb' })); // zips travel as base64 in JSON (+33% over raw) — see rationale below
app.use(express.static(join(import.meta.dirname, 'public')));

/// token -> { extractDir, appId, luaFile, manifestFiles, depots }, filled by
/// /api/parse and consumed by /api/commit. In-memory only, by design — this
/// process is a single short-lived local session, nothing here needs to
/// survive a restart.
const pending = new Map();

app.post('/api/parse', async (req, res) => {
  const { files } = req.body || {};
  if (!Array.isArray(files) || files.length === 0) return res.status(400).json({ error: 'No files given' });

  const results = [];
  for (const f of files) {
    const tmpZip = join(tmpdir(), `nova-game-adder-upload-${randomUUID()}.zip`);
    try {
      writeFileSync(tmpZip, Buffer.from(f.base64, 'base64'));
      const parsed = extractAndParseZip(tmpZip);
      const token = randomUUID();
      pending.set(token, parsed);

      const info = await fetchSteamInfo(parsed.appId).catch(() => ({ name: null, category: null, reason: 'Steam недоступен' }));
      const { dupeGame, collisions } = checkConflicts(parsed.appId, parsed.depots, loadGamesData());

      results.push({
        token,
        filename: f.filename,
        appId: parsed.appId,
        suggestedName: info.name,
        suggestedCategory: info.category,
        categoryReason: info.reason,
        depotCount: parsed.depots.length,
        warnings: parsed.warnings,
        dupe: dupeGame ? { name: dupeGame.name, category: dupeGame.category } : null,
        collisions,
      });
    } catch (e) {
      results.push({ filename: f.filename, error: e.message });
    } finally {
      rmSync(tmpZip, { force: true });
    }
  }
  res.json({ results });
});

app.post('/api/commit', (req, res) => {
  const { games } = req.body || {};
  if (!Array.isArray(games)) return res.status(400).json({ error: 'No games given' });

  const results = [];
  for (const g of games) {
    const parsed = pending.get(g.token);
    if (!parsed) {
      results.push({ token: g.token, success: false, error: 'Unknown or already-committed token (re-parse the file)' });
      continue;
    }
    try {
      if (!CATEGORY_ARRAY[g.category]) throw new Error(`invalid category: ${g.category}`);
      if (!g.name || !g.name.trim()) throw new Error('name required');

      const { dupeGame, collisions } = checkConflicts(parsed.appId, parsed.depots, loadGamesData());
      if (dupeGame) throw new Error(`appid ${parsed.appId} already in games.js as "${dupeGame.name}"`);
      if (collisions.length && !g.force) {
        throw new Error(`depot collision with "${collisions[0].ownerName}" — resend with force to add anyway`);
      }

      // Extract the archive (if any) before writing the games.js entry —
      // "online" must reflect whether addon content actually landed, not
      // just the checkbox (the dropzone shows for exclusive games even with
      // Online unchecked, so the checkbox alone isn't the source of truth;
      // the Дополнение button on the client only renders when online=true).
      let archiveError = null;
      let contentExtracted = false;
      if (g.onlineArchive?.base64) {
        const ext = g.onlineArchive.filename?.toLowerCase().endsWith('.rar') ? '.rar' : '.zip';
        const tmpArchive = join(tmpdir(), `nova-game-adder-online-${randomUUID()}${ext}`);
        try {
          writeFileSync(tmpArchive, Buffer.from(g.onlineArchive.base64, 'base64'));
          extractOnlineContent(tmpArchive, parsed.appId, g.category);
          contentExtracted = true;
        } catch (e) {
          archiveError = e.message;
        } finally {
          rmSync(tmpArchive, { force: true });
        }
      }

      const entry = { id: parsed.appId, name: g.name.trim(), category: g.category, online: !!g.online || contentExtracted };
      if (parsed.depots.length > 0) entry.depots = parsed.depots;
      insertGameEntry(g.category, entry);
      stageFiles(parsed.extractDir, parsed.luaFile, parsed.manifestFiles);

      results.push({ token: g.token, success: true, entry, archiveError });
    } catch (e) {
      results.push({ token: g.token, success: false, error: e.message });
    } finally {
      cleanupExtractDir(parsed.extractDir);
      pending.delete(g.token);
    }
  }
  res.json({ results });
});

/// Also lets a game get dropped before committing — discards its staged
/// extraction without writing anything.
app.post('/api/discard', (req, res) => {
  const { token } = req.body || {};
  const parsed = pending.get(token);
  if (parsed) {
    cleanupExtractDir(parsed.extractDir);
    pending.delete(token);
  }
  res.json({ success: true });
});

/// Whether a passphrase is already remembered — never the value itself.
app.get('/api/deploy-config', (_req, res) => {
  res.json({ passphraseSaved: hasSavedPassphrase() });
});

app.post('/api/deploy', async (req, res) => {
  const { remember } = req.body || {};
  const passphrase = req.body?.passphrase || loadPassphrase();
  if (!passphrase) return res.status(400).json({ error: 'SSH passphrase required (none typed and none saved)' });
  if (req.body?.passphrase && remember) savePassphrase(req.body.passphrase);

  const log = [];
  const scratch = mkdtempSync(join(tmpdir(), 'nova-game-adder-deploy-'));
  const tmpKey = join(scratch, 'tmp_key');
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const realKey = join(home, '.ssh', 'id_ed25519');
    if (!existsSync(realKey)) throw new Error(`SSH key not found: ${realKey}`);
    writeFileSync(tmpKey, readFileSync(realKey));

    log.push('Decrypting a temporary copy of the SSH key...');
    execFileSync('ssh-keygen', ['-p', '-P', passphrase, '-N', '', '-f', tmpKey]);

    const sshOpts = ['-i', tmpKey, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];

    const luaFiles = existsSync(STORAGE_LUA_DIR) ? readdirSync(STORAGE_LUA_DIR) : [];
    const manifestFiles = existsSync(STORAGE_MANIFEST_DIR) ? readdirSync(STORAGE_MANIFEST_DIR) : [];
    if (luaFiles.length > 0) {
      log.push(`Uploading ${luaFiles.length} .lua file(s)...`);
      execFileSync('scp', [...sshOpts, ...luaFiles.map((f) => join(STORAGE_LUA_DIR, f)), `${VPS_HOST}:${VPS_DIR}/storage/lua/`]);
    }
    if (manifestFiles.length > 0) {
      log.push(`Uploading ${manifestFiles.length} .manifest file(s)...`);
      execFileSync('scp', [...sshOpts, ...manifestFiles.map((f) => join(STORAGE_MANIFEST_DIR, f)), `${VPS_HOST}:${VPS_DIR}/storage/manifests/`]);
    }

    // Content dirs can be hundreds of MB — a `.deployed` marker (written
    // right after a successful scp) skips re-uploading the same appid on
    // every future deploy. Delete the marker to force a re-upload.
    for (const [localDir, remoteSub] of [[STORAGE_ONLINE_DIR, 'Online'], [STORAGE_EXCLUSIVE_DIR, 'exclusive']]) {
      const appDirs = existsSync(localDir) ? readdirSync(localDir) : [];
      for (const appId of appDirs) {
        const marker = join(localDir, appId, '.deployed');
        if (existsSync(marker)) continue;
        log.push(`Uploading ${remoteSub}/${appId}/...`);
        execFileSync('scp', [...sshOpts, '-r', join(localDir, appId), `${VPS_HOST}:${VPS_DIR}/storage/${remoteSub}/`]);
        writeFileSync(marker, new Date().toISOString());
      }
    }

    // The VPS games.js is the source of truth: the Discord admin panel adds,
    // edits (category, online) and removes games there directly. Start from
    // it and add only the games this copy has that it lacks — minus ones
    // removed via Discord (games-removed.json), which would otherwise come back.
    // ponytail: a game deleted only locally stays on the VPS — remove it from the Discord panel.
    const remoteGames = join(scratch, 'games.js');
    const removedPath = join(scratch, 'games-removed.json');
    execFileSync('scp', [...sshOpts, `${VPS_HOST}:${VPS_DIR}/games.js`, remoteGames]);
    try { execFileSync('scp', [...sshOpts, `${VPS_HOST}:${VPS_DIR}/games-removed.json`, removedPath]); } catch { /* none removed yet */ }
    const removed = new Set(existsSync(removedPath) ? JSON.parse(readFileSync(removedPath, 'utf8')) : []);
    const local = loadGamesData();
    const remote = createRequire(import.meta.url)(remoteGames);
    const remoteIds = new Set(Object.values(CATEGORY_ARRAY).flatMap((v) => remote[v].map((g) => g.id)));
    writeFileSync(GAMES_PATH, readFileSync(remoteGames));
    for (const [category, varName] of Object.entries(CATEGORY_ARRAY)) {
      for (const g of local[varName]) {
        if (remoteIds.has(g.id) || removed.has(g.id)) continue;
        insertGameEntry(category, g);
        log.push(`New: ${g.name} (${g.id})`);
      }
    }

    log.push('Uploading games.js...');
    execFileSync('scp', [...sshOpts, GAMES_PATH, `${VPS_HOST}:${VPS_DIR}/games.js`]);

    log.push('Reloading games.js on the server (no restart)...');
    const env = {};
    for (const line of readFileSync(join(import.meta.dirname, '..', '..', '.env'), 'utf8').split('\n')) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
    const reloadResp = await fetch('https://api.grimunlocked.cc/api/admin/reload-games', {
      method: 'POST',
      headers: { 'x-admin-secret': env.ADMIN_SECRET },
    });
    const reloadJson = await reloadResp.json();
    if (!reloadResp.ok) throw new Error(`reload-games failed: ${JSON.stringify(reloadJson)}`);
    log.push(`Live: ${JSON.stringify(reloadJson.counts)}`);

    res.json({ success: true, log });
  } catch (e) {
    log.push(`FAILED: ${e.message}`);
    res.status(500).json({ success: false, log, error: e.message });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Game Adder running on http://127.0.0.1:${PORT}`);
  const url = `http://127.0.0.1:${PORT}`;
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  const edge = edgePaths.find(existsSync);
  if (edge) {
    // Detached + unref'd: spawnSync would block this server from handling
    // any request until the Edge window closes.
    spawn(edge, [`--app=${url}`, '--window-size=1200,860'], { stdio: 'ignore', detached: true }).unref();
  } else {
    console.log(`Edge not found at the usual path — open ${url} manually.`);
  }
});
