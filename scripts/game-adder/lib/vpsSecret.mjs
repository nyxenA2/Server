// Deliberately isolated from everything under Server/ (games.js, db.js,
// server.js, .env) — this file lives under the user's own profile, outside
// the repo entirely, and never gets scp'd anywhere (only server.js/db.js/
// games.js ever go to the VPS). If Server/ leaks — the local checkout, a
// backup, or the deployed copy on the VPS itself — this secret isn't in it.
//
// On top of that, the stored value is DPAPI-encrypted, current-user-scoped
// — the same technique src-tauri/src/dpapi.rs already uses for the session
// token. The raw file alone, copied off this machine or read by a different
// Windows account on it, doesn't decrypt; only this Windows login can.
//
// This exists because the user explicitly asked to persist the VPS SSH
// passphrase here ("я осознаю риски") — isolating the blast radius from
// "server code" is the actual ask, not refusing to store it at all.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SECRET_DIR = join(process.env.APPDATA || process.env.HOME, 'NovaGameAdder');
const SECRET_FILE = join(SECRET_DIR, 'vps.dat');

const DPAPI_PRELUDE = `Add-Type -AssemblyName System.Security;`;

export function hasSavedPassphrase() {
  return existsSync(SECRET_FILE);
}

export function clearSavedPassphrase() {
  if (existsSync(SECRET_FILE)) writeFileSync(SECRET_FILE, '');
}

export function savePassphrase(value) {
  mkdirSync(SECRET_DIR, { recursive: true });
  // Passphrase goes in over stdin, not as a -Command argument — keeps it
  // out of the process list (ps/Task Manager show command-line args).
  const b64 = execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `${DPAPI_PRELUDE} ` +
    `$bytes = [System.Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd().TrimEnd("\`r","\`n")); ` +
    `$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[Convert]::ToBase64String($enc)`,
  ], { input: value, encoding: 'utf8' }).trim();
  writeFileSync(SECRET_FILE, b64, 'utf8');
}

export function loadPassphrase() {
  if (!existsSync(SECRET_FILE)) return null;
  const b64 = readFileSync(SECRET_FILE, 'utf8').trim();
  if (!b64) return null;
  // The blob is ciphertext, safe to pass as a plain argument (not stdin) —
  // nothing readable in a process listing either way.
  return execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `${DPAPI_PRELUDE} ` +
    `$enc = [Convert]::FromBase64String('${b64}'); ` +
    `$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[System.Text.Encoding]::UTF8.GetString($dec)`,
  ], { encoding: 'utf8' }).trim();
}
