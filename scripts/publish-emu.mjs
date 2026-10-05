// Builds the emulator zips the launcher downloads on first use and uploads them
// to the VPS (storage/novaemu/, served through fileGate: login + device check).
//   node scripts/publish-emu.mjs [--dry]                       upstream release (below)
//   node scripts/publish-emu.mjs --local <dir> --tag <tag> [--dry]
//     Nova's own build: <dir> holds x64/steam_api64.dll and x86/steam_api.dll
//     (gbe_fork/build/win/vs2026/release/experimental after build_nova.bat);
//     uploaded as <stem>-<tag>.zip — the tag must equal EMU_TAG in emu.rs, and a
//     new build needs a new tag so launchers already out keep their own file.
//
// The upstream DLLs come from the pinned gbe_fork release below (archive hash
// checked); either way their hashes must equal the EMU_SHA256 table in emu.rs:
// that table is what the launcher enforces before putting a DLL into a game
// folder, so a mismatch here aborts instead of publishing something the
// launcher would reject. Windows only (uses System32\tar.exe for 7z and zip).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openVps } from './lib/vps.mjs';

const GBE_URL = 'https://github.com/Detanup01/gbe_fork/releases/download/release-2026_09_27/emu-win-release-vs22.7z';
const GBE_SHA256 = '300186c34f49a9ea75b33ce2af299267cc1dad0225cf45e81a229578d4e11c85';
// [folder in the archive, file name]
const FILES = [['x64', 'steam_api64.dll'], ['x86', 'steam_api.dll']];
const REMOTE_DIR = '/root/nova-server/storage/novaemu';

const here = path.dirname(fileURLToPath(import.meta.url));
const EMU_RS = path.join(here, '..', '..', 'NovaLauncher', 'src-tauri', 'src', 'emu.rs');
const dry = process.argv.includes('--dry');
const argOf = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const local = argOf('--local');
const tag = argOf('--tag');
if (local && !/^[a-z0-9]+$/.test(tag ?? '')) throw new Error('--local needs --tag <letters/digits>, the EMU_TAG of emu.rs');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const tar = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe');

// Pinned hashes from emu.rs: ("steam_api64.dll", "<64 hex>")
const pinned = Object.fromEntries(
  [...readFileSync(EMU_RS, 'utf8').matchAll(/\("(steam_api(?:64)?\.dll)",\s*"([0-9a-f]{64})"\)/g)].map((m) => [m[1], m[2]]),
);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-emu-'));
let vps;
try {
  if (local) {
    const emuTag = readFileSync(EMU_RS, 'utf8').match(/const EMU_TAG: &str = "([a-z0-9]+)";/)?.[1];
    if (emuTag !== tag) throw new Error(`--tag ${tag} but emu.rs EMU_TAG is ${emuTag}`);
  } else {
    const archive = Buffer.from(await (await fetch(GBE_URL)).arrayBuffer());
    if (sha256(archive) !== GBE_SHA256) throw new Error(`gbe_fork archive hash mismatch: ${sha256(archive)}`);
    writeFileSync(path.join(tmp, 'gbe.7z'), archive);
    execFileSync(tar, ['-xf', 'gbe.7z'], { cwd: tmp });
  }

  const zips = [];
  for (const [arch, file] of FILES) {
    const dll = local ? path.join(local, arch, file) : path.join(tmp, 'release', 'experimental', arch, file);
    const hash = sha256(readFileSync(dll));
    if (hash !== pinned[file]) throw new Error(`${file}: build has ${hash}, emu.rs pins ${pinned[file]}`);
    const zip = file.replace(/\.dll$/, local ? `-${tag}.zip` : '.zip');
    // One entry named like the DLL (the launcher reads it by name).
    execFileSync(tar, ['-a', '-c', '-f', path.join(tmp, zip), '-C', path.dirname(dll), file]);
    zips.push(zip);
    console.log(`${file}  ${hash}  ->  ${zip} (${(readFileSync(path.join(tmp, zip)).length / 1048576).toFixed(1)} MB)`);
  }
  if (dry) process.exit(0);

  vps = openVps();
  // nginx (www-data) serves these through X-Accel: the files must be world-readable.
  vps.ssh(`mkdir -p ${REMOTE_DIR} && chmod 755 ${REMOTE_DIR}`);
  vps.scp([...zips.map((z) => path.join(tmp, z)), `root@<VPS_IP>:${REMOTE_DIR}/`]);
  const sums = vps.ssh(`chmod 644 ${REMOTE_DIR}/*.zip && cd ${REMOTE_DIR} && sha256sum ${zips.join(' ')}`);
  for (const z of zips) {
    const want = sha256(readFileSync(path.join(tmp, z)));
    if (!sums.includes(`${want}  ${z}`)) throw new Error(`${z}: remote hash differs after upload`);
  }
  console.log('published:\n' + sums.trim());
} finally {
  vps?.close();
  rmSync(tmp, { recursive: true, force: true });
}
