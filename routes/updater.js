'use strict';
// Launcher releases: update manifest, /updater endpoint, release notes, static /releases.
const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { staticOptions, ROOT } = require('../lib/config');
const { isAdmin } = require('../lib/auth');
const { adminLimiter } = require('../lib/limiters');

const router = express.Router();

// Read once at boot; /api/admin/update-manifest is the only writer and
// refreshes this copy too, so the launcher's update checks never touch disk.
const manifestPath = path.join(ROOT, 'update-manifest.json');
let updateManifest = null;
try { updateManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch {}

router.get('/api/latest-version', (_req, res) => {
  if (!updateManifest) return res.status(404).json({ error: 'No update manifest' });
  res.json(updateManifest);
});

router.post('/api/admin/update-manifest', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { version, notes, url, mandatory, pub_date, signature } = req.body;
  if (!version || !url)
    return res.status(400).json({ error: 'version and url required' });
  if (!/^https:\/\//i.test(url))
    return res.status(400).json({ error: 'update url must be https' });
  const manifest = {
    version,
    notes: notes || '',
    url,
    mandatory: !!mandatory,
    // pub_date/signature are needed by /updater (the launcher's in-app
    // updater — see tauri-plugin-updater), not by /api/latest-version (the
    // website's download page) — kept optional here so posting a manifest
    // without them still updates the website's "latest version" fine.
    pub_date: pub_date || new Date().toISOString(),
    signature: signature || '',
  };
  const prevVersion = updateManifest?.version ?? null;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  updateManifest = manifest;
  console.log(`[UPDATE] Манифест обновлён до v${version}`);
  // Re-posting the same version (e.g. to fix the signature) must not re-announce it.
  if (prevVersion !== version) {
    db.addNotification('update', `Nova Launcher v${version}`, manifest.notes);
  }
  res.json({ success: true, manifest });
});

router.get('/api/notifications', (_req, res) => {
  res.json(db.listNotifications());
});

router.post('/api/admin/notifications', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { title, body } = req.body || {};
  if (typeof title !== 'string' || !title.trim() || title.length > 200)
    return res.status(400).json({ error: 'title required (≤200 chars)' });
  if (body != null && (typeof body !== 'string' || body.length > 4000))
    return res.status(400).json({ error: 'body must be a string ≤4000 chars' });
  res.json(db.addNotification('post', title.trim(), (body || '').trim()));
});

// Where the actual signed installer built by `tauri build` (with
// TAURI_SIGNING_PRIVATE_KEY set — createUpdaterArtifacts: true in
// tauri.conf.json produces it alongside a .sig) gets uploaded for
// /updater below to point `url` at. Public/ungated (nginx serves /releases/
// directly) — the installer itself carries the update's actual auth via its signature.
const releasesDir = path.join(ROOT, 'releases');
router.use('/releases', express.static(releasesDir, staticOptions));

// Numeric dotted-version compare (1.2.10 > 1.2.9) — good enough for our own
// self-issued versions, no need for a full semver dependency here.
function isNewerVersion(latest, current) {
  const a = String(latest).split('.').map(Number);
  const b = String(current).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// tauri-plugin-updater's "dynamic update server" contract (see
// NovaLauncher/src-tauri/tauri.conf.json plugins.updater.endpoints):
// 204 when there's nothing newer than :currentVersion, otherwise the flat
// {version, notes, pub_date, url, signature} JSON it expects. :target/:arch
// are unused for now — only a single Windows x86_64 build is published.
router.get('/updater/:target/:arch/:currentVersion', (req, res) => {
  const manifest = updateManifest;
  if (!manifest?.url || !manifest.signature) return res.status(204).send();
  if (!isNewerVersion(manifest.version, req.params.currentVersion)) return res.status(204).send();
  res.json({
    version: manifest.version,
    notes: manifest.notes || '',
    pub_date: manifest.pub_date || new Date().toISOString(),
    url: manifest.url,
    signature: manifest.signature,
  });
});

module.exports = router;
