'use strict';
// Catalog edits for the Discord bot, which runs on another host and cannot touch storage/ itself.
// Mounted inside botAdmin.js, after its x-bot-admin-secret check.
const express = require('express');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const path = require('path');
const { execFile } = require('child_process');
const { Transform } = require('stream');
const { promisify } = require('util');
const { ROOT } = require('../lib/config');
const { reloadGamesNow } = require('../lib/catalog');
const { isSafeLua } = require('../lib/mhImport');

const run = promisify(execFile);
const router = express.Router();
const STORAGE = path.join(ROOT, 'storage');
const LUA_DIR = path.join(STORAGE, 'lua');
const MANIFEST_DIR = path.join(STORAGE, 'manifests');
const BACKUP_DIR = path.join(ROOT, 'backups', 'games');
const REMOVED_PATH = path.join(ROOT, 'games-removed.json');
const CATEGORIES = ['standard', 'unique', 'adult', 'exclusive'];

const gz = () => import('../scripts/lib/gameZip.mjs');
const fail = (status, message) => Object.assign(new Error(message), { status });
// Errors go out as { error }: the bot shows that text to the admin.
const h = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
};

// Hard caps: nginx lets 4 GB through, the app must not trust that alone.
const MAX_BODY = 4 * 1024 ** 3;
const MAX_UNPACKED = (Number(process.env.BOT_MAX_UNPACKED_GB) || 30) * 1024 ** 3;
const MAX_ENTRIES = 200_000;
const capBytes = (max) => {
  let n = 0;
  return new Transform({ transform(chunk, _enc, cb) { n += chunk.length; cb(n > max ? fail(413, 'Файл больше лимита') : null, chunk); } });
};

// Request body straight to disk (archives are far bigger than the RAM); a half-written or empty file is removed.
async function saveBody(req, file) {
  const tmp = `${file}.${process.pid}.${Date.now()}.part`; // unique: two parallel PUTs of one name must not mix
  try {
    await pipeline(req, capBytes(MAX_BODY), fs.createWriteStream(tmp));
    if (!fs.statSync(tmp).size) throw fail(400, 'Пустой файл');
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

const appIdOf = (v) => {
  const s = String(v ?? '');
  if (!/^\d{1,10}$/.test(s)) throw fail(400, 'Плохой appid');
  return s;
};
const contentDir = (g) => path.join(STORAGE, g.category === 'exclusive' ? 'exclusive' : 'Online', g.id);

// Async: an unpacked game can hold thousands of files, a sync walk would stall every other request.
async function countFiles(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((e) => !e.isDirectory() && e.name !== '.deployed').length;
}

// What is actually on disk for this entry.
async function filesOf(g) {
  const depots = g.depots || [];
  return {
    lua: fs.existsSync(path.join(LUA_DIR, `${g.id}.lua`)),
    manifestsMissing: depots.filter((d) => !fs.existsSync(path.join(MANIFEST_DIR, `${d.id}_${d.manifest}.manifest`))).length,
    depots: depots.length,
    contentFiles: await countFiles(contentDir(g)),
  };
}

const readRemoved = () => { try { return JSON.parse(fs.readFileSync(REMOVED_PATH, 'utf8')); } catch { return []; } };
function setRemoved(id, removed) {
  const list = readRemoved();
  if (list.includes(id) === removed) return;
  fs.writeFileSync(REMOVED_PATH, JSON.stringify(removed ? [...list, id] : list.filter((x) => x !== id)));
}

// Pre-edit copy of the whole catalog, one game per line.
async function backupCatalog() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, `catalog.${Date.now()}.json`), (await gz()).catalogSnapshot());
}

async function editGame(id, fn) {
  const z = await gz();
  await backupCatalog();
  const old = z.editGameEntry(id, fn);
  reloadGamesNow();
  return old;
}

router.get('/api/bot-admin/games/catalog', h(async (_req, res) => {
  const games = await Promise.all((await gz()).listGames().map(async (g) => ({ ...g, files: await filesOf(g) })));
  res.json({ games, removed: readRemoved() });
}));

// { dupeGame, collisions } for a game about to be added.
router.post('/api/bot-admin/games/check', h(async (req, res) => {
  const z = await gz();
  const depots = Array.isArray(req.body?.depots) ? req.body.depots : [];
  res.json(z.checkConflicts(appIdOf(req.body?.appId), depots, z.loadGamesData()));
}));

router.get('/api/bot-admin/games/steam-info', h(async (req, res) => {
  res.json(await (await gz()).fetchSteamInfo(appIdOf(req.query.appId)));
}));

// Manifests arrive first (raw bodies), then /games/add writes the .lua and the entry.
router.put('/api/bot-admin/games/manifest/:file', h(async (req, res) => {
  if (!/^\d+_\d+\.manifest$/.test(req.params.file)) throw fail(400, 'Плохой манифест');
  fs.mkdirSync(MANIFEST_DIR, { recursive: true });
  await saveBody(req, path.join(MANIFEST_DIR, req.params.file));
  res.json({ success: true });
}));

// Files first, entry last: a failure leaves no entry pointing at missing files.
router.post('/api/bot-admin/games/add', h(async (req, res) => {
  const { name, category, lobby, depots, lua } = req.body || {};
  const id = appIdOf(req.body?.appId);
  if (!CATEGORIES.includes(category) || typeof name !== 'string' || !isSafeLua(lua, id))
    throw fail(400, 'Плохие данные игры');
  /** @type {{ id: string, name: string, category: string, online: boolean, lobby?: boolean, depots?: unknown[] }} */
  const entry = { id, name, category, online: false, ...(lobby && { lobby: true }) };
  if (Array.isArray(depots) && depots.length) entry.depots = depots;
  fs.mkdirSync(LUA_DIR, { recursive: true });
  fs.writeFileSync(path.join(LUA_DIR, `${id}.lua`), lua);
  (await gz()).insertGameEntry(category, entry);
  setRemoved(id, false);
  res.json({ success: true, counts: reloadGamesNow() });
}));

// Existing game gets a new .lua; the old one goes to backups/games/.
router.post('/api/bot-admin/games/lua', h(async (req, res) => {
  const id = appIdOf(req.body?.appId);
  if (!isSafeLua(req.body?.lua, id)) throw fail(400, 'Файл не от этой игры или содержит не только addappid/setManifestid/addtoken');
  const file = path.join(LUA_DIR, `${id}.lua`);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, path.join(BACKUP_DIR, `${id}.${Date.now()}.lua`));
  fs.mkdirSync(LUA_DIR, { recursive: true });
  fs.writeFileSync(file, req.body.lua);
  res.json({ success: true });
}));

// op: category | online | lobby | network | remove. Answers with the entry as it was.
router.post('/api/bot-admin/games/edit', h(async (req, res) => {
  const { op, category, online, lobby, network, joinArgs } = req.body || {};
  const id = appIdOf(req.body?.id);
  const edits = {
    category: (g) => {
      if (!CATEGORIES.includes(category)) throw fail(400, 'Плохой раздел');
      return { ...g, category };
    },
    online: (g) => ({ ...g, online: !!online }),
    lobby: ({ lobby: _l, ...g }) => (lobby ? { ...g, lobby: true } : g),
    network: ({ network: _n, joinArgs: _a, ...g }) => (network ? { ...g, network, ...(joinArgs && { joinArgs }) } : g),
    remove: () => null,
  };
  if (!edits[op]) throw fail(400, 'Плохая операция');
  const old = await editGame(id, edits[op]);
  let moved = false;
  if (op === 'category') { // online-fix and exclusive content live in different dirs
    const from = contentDir(old);
    const to = contentDir({ ...old, category });
    if (from !== to && fs.existsSync(from) && !fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      moved = true;
    }
  }
  if (op === 'remove') setRemoved(id, true); // files stay, so re-adding is instant
  res.json({ old, moved });
}));

// One-time catch-up: lobbies on for these games.
router.post('/api/bot-admin/games/lobby-many', h(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(appIdOf) : [];
  if (ids.length) {
    const z = await gz();
    await backupCatalog();
    for (const id of ids) z.editGameEntry(id, (g) => ({ ...g, lobby: true }));
    reloadGamesNow();
  }
  res.json({ success: true, count: ids.length });
}));

// Online-fix (storage/Online/<id>/) or exclusive content (storage/exclusive/<id>/): files arrive one by one, then /commit unpacks.
const stagingOf = (id) => path.join(ROOT, 'tmp', `content-${id}`);

router.put('/api/bot-admin/games/content/:id/file', h(async (req, res) => {
  const dir = stagingOf(appIdOf(req.params.id));
  const name = path.basename(String(req.query.name || ''));
  if (!name || name.startsWith('.') || name === 'out') throw fail(400, `Плохое имя файла: ${req.query.name}`);
  if (req.query.first === '1') fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await saveBody(req, path.join(dir, name));
  res.json({ success: true });
}));

// Any symlink, or a file with other hard links, anywhere under dir.
function hasLinks(dir) {
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const st = fs.lstatSync(path.join(e.parentPath, e.name));
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) return true;
  }
  return false;
}

// One archive is unpacked as-is (Game Adder rule), else the files are saved flat. Replaces old content (backups/content/), sets online.
router.post('/api/bot-admin/games/content/:id/commit', h(async (req, res) => {
  const id = appIdOf(req.params.id);
  const z = await gz();
  const g = z.listGames().find((x) => x.id === id);
  if (!g) throw fail(404, `\`${id}\` нет в каталоге.`);
  const staging = stagingOf(id);
  if (!fs.existsSync(staging)) throw fail(400, 'Нет файлов.');
  const out = path.join(staging, 'out');
  try {
    fs.mkdirSync(out);
    const names = fs.readdirSync(staging).filter((n) => n !== 'out');
    const archive = names.length === 1 && /\.(zip|rar|7z)$/i.test(names[0]);
    // Dummy -p: an encrypted archive fails instead of waiting on a password prompt.
    // Links refused before unpacking too: p7zip writes `lnk/x` through a `lnk` symlink from the same archive.
    if (archive) {
      const { stdout } = await run('7z', ['l', '-slt', '-pnova-no-password', path.join(staging, names[0])], { maxBuffer: 64 * 1024 * 1024 });
      if (/^Attributes = .*\bl[rwx-]{9}/m.test(stdout) || /^(?:Symbolic|Hard) ?Link = \S/im.test(stdout))
        throw fail(400, 'В архиве есть ссылки (symlink/hardlink) — такое не принимаем.');
      // Zip bomb: declared sizes and entry count come from the same listing, checked before anything is written.
      const sizes = [...stdout.matchAll(/^Size = (\d+)$/gm)].map((m) => Number(m[1]));
      if (sizes.length > MAX_ENTRIES || sizes.reduce((a, b) => a + b, 0) > MAX_UNPACKED)
        throw fail(400, `Архив распаковывается больше чем в ${Math.round(MAX_UNPACKED / 1024 ** 3)} ГБ или содержит слишком много файлов.`);
    }
    if (archive) await run('7z', ['x', '-y', '-bd', '-pnova-no-password', `-o${out}`, path.join(staging, names[0])], { maxBuffer: 64 * 1024 * 1024 });
    else for (const n of names) fs.renameSync(path.join(staging, n), path.join(out, n));
    // Third-party archives, server runs as root: a symlink would write outside storage/ or serve host files via X-Accel.
    if (hasLinks(out)) throw fail(400, 'В архиве есть ссылки (symlink/hardlink) — такое не принимаем.');
    const files = await countFiles(out);
    if (!files) throw fail(400, 'Пусто — ни одного файла.');

    const dest = contentDir(g);
    if (fs.existsSync(dest)) {
      const bak = path.join(ROOT, 'backups', 'content', `${path.basename(path.dirname(dest))}-${id}-${Date.now()}`);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.renameSync(dest, bak);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(out, dest); // same filesystem as storage/: no EXDEV
    if (!g.online) await editGame(id, (x) => ({ ...x, online: true }));
    res.json({ game: g, files, unpacked: archive, dest: path.relative(ROOT, dest) });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}));

module.exports = router;
