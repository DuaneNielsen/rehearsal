// Does the account still work? An API key is looked up for free. A subscription token has no free check ("claude auth
// status" says yes to any text), so the Claude Code on this machine sends one very short message with it.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIMIT = 60_000;

function ask(token) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-check-'));
  // An empty configuration of its own: with the user's, their own login could answer for a bad token.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE)/.test(k)));
  Object.assign(env, { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: dir });
  return new Promise((done, fail) => {
    const child = spawn(process.env.REHEARSAL_CLAUDE || 'claude', ['-p', '--model', 'haiku', '--output-format', 'json', '--system-prompt', 'Reply with OK.', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', 'OK?'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: LIMIT });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.on('error', fail);
    child.on('close', () => done(out));
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// { state: 'ok' | 'refused' | 'unknown', why }. unknown: it could not be told, which says nothing against the account.
export async function checkAccount({ kind, value }) {
  const refused = (status) => status === 401 || status === 403;
  if (kind === 'key') {
    try {
      const res = await fetch(`${process.env.REHEARSAL_API || 'https://api.anthropic.com'}/v1/models?limit=1`, { headers: { 'x-api-key': value, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(LIMIT) });
      if (res.ok) return { state: 'ok', why: null };
      return refused(res.status) ? { state: 'refused', why: `Anthropic refused the key (${res.status})` } : { state: 'unknown', why: `Anthropic answered ${res.status}` };
    } catch { return { state: 'unknown', why: 'could not reach api.anthropic.com' }; }
  }
  let r;
  try { r = JSON.parse(await ask(value)); } catch (err) {
    return { state: 'unknown', why: err.code === 'ENOENT' ? 'claude is not installed on this machine, so the token cannot be tried here' : 'Claude Code gave no answer' };
  }
  if (!r.is_error) return { state: 'ok', why: null };
  return { state: refused(r.api_error_status) ? 'refused' : 'unknown', why: String(r.result || 'Claude Code reported an error').slice(0, 300) };
}
