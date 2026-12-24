// The account Claude Code runs on. What is set in the page's Configure Claude box wins, then the environment, then an API
// key saved from that box earlier. The key is kept in a file only its owner can read. A Claude subscription token is never
// written down: it is held in memory for this process, given to Claude Code, and gone when the server stops.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const ENV = { token: 'CLAUDE_CODE_OAUTH_TOKEN', key: 'ANTHROPIC_API_KEY' };
let chosen = null; // { kind, value } set in the box since this process started

export const keyFile = () => join(process.env.REHEARSAL_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'rehearsal'), 'anthropic-api-key');

function savedKey() {
  try { return readFileSync(keyFile(), 'utf8').trim() || null; } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

// { kind: 'token' | 'key', env, from: 'page' | 'environment', value? }, or null. No value when it is in the environment.
export function account() {
  if (chosen) return { ...chosen, env: ENV[chosen.kind], from: 'page' };
  for (const kind of ['token', 'key']) if (process.env[ENV[kind]]) return { kind, env: ENV[kind], from: 'environment' };
  const value = savedKey();
  return value ? { kind: 'key', env: ENV.key, from: 'page', value } : null;
}

// The value to keep, or an error saying what is wrong with the text.
export function readAccount(kind, text) {
  const value = String(text).replace(/\s+/g, ''); // a terminal breaks a long token over lines
  const token = /^sk-ant-oat/.test(value);
  if (kind === 'token' && !token) throw new Error(/^sk-ant-/.test(value) ? 'that is an API key, not a subscription token: choose API key above' : 'that is not a token from "claude setup-token": they start with sk-ant-oat');
  if (kind === 'key' && token) throw new Error('that is a subscription token, not an API key: choose Claude subscription above');
  if (!/^sk-ant-[\w-]{20,300}$/.test(value)) throw new Error(kind === 'key' ? 'that does not look like an Anthropic API key: they start with sk-ant-' : 'that token looks cut off: copy all of it');
  return value;
}
export function setAccount(kind, value) {
  if (kind === 'key') {
    const file = keyFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${value}\n`, { mode: 0o600 });
    chmodSync(file, 0o600); // the mode above only counts for a new file
  }
  chosen = { kind, value };
}
export function clearAccount() {
  chosen = null;
  rmSync(keyFile(), { force: true });
}
