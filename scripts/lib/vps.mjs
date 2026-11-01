// SSH/SCP plumbing for VPS scripts. A passphrase from the DPAPI secret makes a temporary unencrypted key, deleted by close().
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPassphrase } from '../game-adder/lib/vpsSecret.mjs';

export const HOST = process.env.NOVA_VPS_HOST;
if (!HOST) throw new Error('Set NOVA_VPS_HOST=user@host (the VPS address is intentionally not kept in the repo).');

export function openVps() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-vps-'));
  try {
    const key = path.join(tmp, 'k');
    copyFileSync(path.join(os.homedir(), '.ssh', 'id_ed25519'), key);
    // No saved passphrase = the key has none (a fresh VPS key from CLAUDE.md): use it as is.
    const pass = loadPassphrase();
    if (pass) execFileSync('ssh-keygen', ['-p', '-P', pass, '-N', '', '-f', key], { stdio: 'ignore' });
    const opts = ['-i', key, '-o', 'BatchMode=yes'];
    return {
      /** Runs `cmd` on the VPS; optional `input` is piped to its stdin. Returns stdout. */
      ssh: (cmd, input) =>
        execFileSync('ssh', [...opts, HOST, cmd], {
          encoding: 'utf8',
          input,
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'],
        }),
      scp: (args) => execFileSync('scp', ['-q', ...opts, ...args], { stdio: 'inherit' }),
      close: () => rmSync(tmp, { recursive: true, force: true }),
    };
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** ADMIN_SECRET from the environment, else from the server's .env (no local copy of it is kept). */
export function adminSecret(vps) {
  const s = process.env.ADMIN_SECRET || vps.ssh("grep -m1 '^ADMIN_SECRET=' /root/nova-server/.env | cut -d= -f2-").trim();
  if (!s) throw new Error('ADMIN_SECRET not found (env or /root/nova-server/.env on the VPS)');
  return s;
}
