// Kept outside Server/ and the repo, never scp'd: a Server/ leak doesn't expose it.
// Value is DPAPI-encrypted for the current Windows user (like dpapi.rs); the raw file alone doesn't decrypt.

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
  // Passphrase via stdin: keeps it out of the process list.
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
  // Blob is ciphertext: safe as an argument.
  return execFileSync('powershell.exe', [
    '-NoProfile', '-Command',
    `${DPAPI_PRELUDE} ` +
    `$enc = [Convert]::FromBase64String('${b64}'); ` +
    `$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[System.Text.Encoding]::UTF8.GetString($dec)`,
  ], { encoding: 'utf8' }).trim();
}
