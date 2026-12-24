// An Anthropic API key entered on the Test tab, kept in a file only its owner can read. A key in the environment wins.
// API keys only: a Claude subscription's token is never taken or stored here (https://code.claude.com/docs/en/legal-and-compliance).
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const keyFile = () => join(process.env.REHEARSAL_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'rehearsal'), 'anthropic-api-key');

export function savedKey() {
  try { return readFileSync(keyFile(), 'utf8').trim() || null; } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}
export function saveKey(key) {
  const file = keyFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  chmodSync(file, 0o600); // the mode above only counts for a new file
}
export const forgetKey = () => rmSync(keyFile(), { force: true });
