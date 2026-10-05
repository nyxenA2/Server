'use strict';
// Launcher releases: update manifest, /updater endpoint, release notes, static /releases.
const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { staticOptions, ROOT } = require('../lib/config');
const { isAdmin } = require('../lib/auth');
const { adminLimiter } = require('../lib/limiters');
const { ticketValid } = require('../lib/beta');

const router = express.Router();

// Read once at boot; /api/admin/update-manifest is the only writer and
// refreshes this copy too, so the launcher's update checks never touch disk.
const manifestDir = process.env.MANIFEST_DIR || ROOT; // overridable for the self-tests
const manifestPath = path.join(manifestDir, 'update-manifest.json');
const betaManifestPath = path.join(manifestDir, 'update-manifest.beta.json');
let updateManifest = null;
// The build beta testers get before everyone else (see lib/beta.js). It never
// reaches /api/latest-version or the notifications until it is promoted.
let betaManifest = null;
try { updateManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch {}
try { betaManifest = JSON.parse(fs.readFileSync(betaManifestPath, 'utf8')); } catch {}

router.get('/api/latest-version', (_req, res) => {
  if (!updateManifest) return res.status(404).json({ error: 'No update manifest' });
  res.json(updateManifest);
});

function buildManifest(b) {
  const { version, notes, url, mandatory, pub_date, signature } = b;
  if (!version || !url) return { error: 'version and url required' };
  if (!/^https:\/\//i.test(url)) return { error: 'update url must be https' };
  return {
    manifest: {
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
    },
  };
}

function publishStable(manifest) {
  const prevVersion = updateManifest?.version ?? null;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  updateManifest = manifest;
  console.log(`[UPDATE] Манифест обновлён до v${manifest.version}`);
  // Re-posting the same version (e.g. to fix the signature) must not re-announce it.
  if (prevVersion !== manifest.version) {
    db.addNotification('update', `Nova Launcher v${manifest.version}`, manifest.notes);
  }
}

// `channel: 'beta'` stores the build for beta testers only; everything else is
// the public (stable) release, as before.
router.post('/api/admin/update-manifest', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { manifest, error } = buildManifest(req.body);
  if (error) return res.status(400).json({ error });
  if (req.body.channel === 'beta') {
    fs.writeFileSync(betaManifestPath, JSON.stringify(manifest, null, 2));
    betaManifest = manifest;
    console.log(`[UPDATE] Beta-манифест: v${manifest.version}`);
    return res.json({ success: true, channel: 'beta', manifest });
  }
  publishStable(manifest);
  res.json({ success: true, manifest });
});

// "This beta is stable": everyone gets it.
router.post('/api/admin/update-manifest/promote', adminLimiter, (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  if (!betaManifest) return res.status(404).json({ error: 'No beta build to promote' });
  if (updateManifest && !isNewerVersion(betaManifest.version, updateManifest.version) && betaManifest.version !== updateManifest.version) {
    return res.status(409).json({ error: `Beta v${betaManifest.version} is older than stable v${updateManifest.version}` });
  }
  publishStable(betaManifest);
  res.json({ success: true, manifest: updateManifest });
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
  // A valid beta ticket also sees the beta build, when it is newer than stable.
  const beta = betaManifest && ticketValid(req.get('x-beta-ticket')) ? betaManifest : null;
  const manifest = beta && (!updateManifest || isNewerVersion(beta.version, updateManifest.version)) ? beta : updateManifest;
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
