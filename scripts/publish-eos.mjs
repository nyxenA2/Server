// Pack the EOS compatibility layer and upload to the VPS (storage/novaeos/, behind fileGate).
//   node scripts/publish-eos.mjs --dll <EOSSDK-Win64-Shipping.dll> --tag <tag> [--pin] [--dry]
// Tag must equal EOS_TAG and SHA-256 EOS_SHA256 in eos.rs; --pin writes the hash. New build = new tag. Windows only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openVps } from './lib/vps.mjs';

const FILE = 'EOSSDK-Win64-Shipping.dll';
const REMOTE_DIR = '/root/nova-server/storage/novaeos';
const here = path.dirname(fileURLToPath(import.meta.url));
const EOS_RS = path.join(here, '..', '..', 'NovaLauncher', 'src-tauri', 'src', 'eos.rs');
const argOf = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const dry = process.argv.includes('--dry');
const pin = process.argv.includes('--pin');
const dllPath = argOf('--dll');
const tag = argOf('--tag');
if (!dllPath) throw new Error('--dll <path to ' + FILE + '> is required');
if (!/^[a-z0-9]+$/.test(tag ?? '')) throw new Error('--tag <letters/digits> is required, the EOS_TAG of eos.rs');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const tar = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe');

let rs = readFileSync(EOS_RS, 'utf8');
const rsTag = rs.match(/const EOS_TAG: &str = "([a-z0-9]+)";/)?.[1];
if (rsTag !== tag) throw new Error(`--tag ${tag} but eos.rs EOS_TAG is ${rsTag}`);
const pinned = rs.match(/const EOS_SHA256: &str = "([0-9a-f]*)";/)?.[1];
if (pinned === undefined) throw new Error('EOS_SHA256 constant not found in eos.rs');

const bytes = readFileSync(dllPath);
if (bytes.subarray(0, 2).toString('latin1') !== 'MZ') throw new Error(`${dllPath} is not a PE file`);
const hash = sha256(bytes);
if (hash !== pinned) {
  if (!pin) throw new Error(`${FILE}: build has ${hash}, eos.rs pins "${pinned}" (use --pin to update eos.rs)`);
  rs = rs.replace(/const EOS_SHA256: &str = "[0-9a-f]*";/, `const EOS_SHA256: &str = "${hash}";`);
  if (!dry) writeFileSync(EOS_RS, rs);
  console.log(`eos.rs EOS_SHA256 ${dry ? 'would be' : 'is now'} ${hash}`);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-eos-'));
let vps;
try {
  const zip = `${FILE.replace(/\.dll$/, '')}-${tag}.zip`;
  // Entry named like the DLL (launcher reads by name).
  execFileSync(tar, ['-a', '-c', '-f', path.join(tmp, zip), '-C', path.dirname(path.resolve(dllPath)), path.basename(dllPath)]);
  if (path.basename(dllPath) !== FILE) throw new Error(`the DLL file must be named ${FILE}`);
  console.log(`${FILE}  ${hash}  ->  ${zip} (${(readFileSync(path.join(tmp, zip)).length / 1048576).toFixed(2)} MB)`);
  if (dry) process.exit(0);

  vps = openVps();
  // nginx (www-data) needs world-readable files.
  vps.ssh(`mkdir -p ${REMOTE_DIR} && chmod 755 ${REMOTE_DIR}`);
  vps.scp([path.join(tmp, zip), `root@<VPS_IP>:${REMOTE_DIR}/`]);
  const sums = vps.ssh(`chmod 644 ${REMOTE_DIR}/*.zip && cd ${REMOTE_DIR} && sha256sum ${zip}`);
  const want = sha256(readFileSync(path.join(tmp, zip)));
  if (!sums.includes(`${want}  ${zip}`)) throw new Error(`${zip}: remote hash differs after upload`);
  console.log('published:\n' + sums.trim());
} finally {
  vps?.close();
  rmSync(tmp, { recursive: true, force: true });
}
