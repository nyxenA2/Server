// Shared SSH/SCP plumbing for the scripts that talk to the VPS (deploy.mjs,
// publish-emu.mjs). The SSH key is passphrase-protected; the passphrase comes
// from the DPAPI-saved secret (game-adder/lib/vpsSecret.mjs) and is used only
// to make a temporary unencrypted copy of the key, deleted by close().
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPassphrase } from '../game-adder/lib/vpsSecret.mjs';

export const HOST = 'root@<VPS_IP>';

export function openVps() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nova-vps-'));
  try {
    const key = path.join(tmp, 'k');
    copyFileSync(path.join(os.homedir(), '.ssh', 'id_ed25519'), key);
    execFileSync('ssh-keygen', ['-p', '-P', loadPassphrase(), '-N', '', '-f', key], { stdio: 'ignore' });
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
