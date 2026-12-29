#!/usr/bin/env node
// A SessionStart (and, if you like, Stop) command hook: is a waiter running? If not, tell the agent to start one.
// A hook cannot start the waiter for the agent, because a process the agent did not start wakes nothing. Codex is the
// exception: there a queued message wakes the session, whoever sends it. So with --relay the hook starts the relay itself,
// and asks the agent only if that fails.
//
//   node check-waiter.mjs --source events.log [--as <name>] [--relay] [--copilot]
//   --while '<command>'   ask for a waiter only while this command says one is needed: exit 1 means it is not, and
//                         anything else, a crash too, means it is
//   --tries <n>           how often in a row a Stop hook sends the agent back (default 5). Then the turn may end, and the
//                         user is told that nothing will wake the agent
//   --all --batch --quiet <seconds>   passed on to wait.mjs
//
// On Stop this is what makes the loop certain: the turn does not end until a waiter runs, whatever the agent thinks.
//
// It reads the hook's JSON on stdin and answers in the harness's own shape: Claude Code's by default (Codex accepts
// it too), Gemini CLI's AfterAgent, Antigravity's (recognised by its input), and Copilot's with --copilot.
// To switch it off, create .wake/stop. README.md has each harness's hook file and what was tried.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const source = opt('--source');
const name = opt('--as', 'default');
if (!source) { console.error('usage: node check-waiter.mjs --source <file|url> [--as <name>] [--relay] [--copilot]'); process.exit(2); }

let input = {};
if (!process.stdin.isTTY) {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try { input = JSON.parse(raw); } catch { input = {}; }
}

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const quote = (s) => (/^[\w./:-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
// Antigravity names its fields in camelCase and runs the hook in the directory of hooks.json.
const agy = typeof input.hookEventName === 'string';
const event = input.hook_event_name || input.hookEventName || 'SessionStart';
const stop = event === 'Stop' || event === 'AfterAgent';
const again = !!(input.stop_hook_active || input.continuationActive);
const cancelled = ['USER_CANCELED', 'ERROR'].includes(input.terminationReason);
// A subagent's own turn: it is the coordinator that has to be woken.
if (input.agent_id) { if (agy) console.log('{}'); process.exit(0); }
// The agent may work in a subdirectory, so everything it is given is absolute, from the project's root.
const root = process.env.CLAUDE_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR ||
  (agy ? input.cwd || (input.workspacePaths || [])[0] || resolve('..') : process.cwd());
const dir = resolve(root, process.env.WAKE_DIR || '.wake');
const from = /^https?:/.test(source) ? source : resolve(root, source);
const running = () => spawnSync(process.execPath, [here('./wait.mjs'), '--status', '--as', name, '--dir', dir], { stdio: 'ignore' }).status === 0;
// One that was just started, or a relay between two waits, needs a moment.
const waits = (most = stop ? Number(process.env.WAKE_GRACE_TRIES || 6) : 0) => {
  for (let i = 0; ; i += 1) {
    if (running()) return true;
    if (i >= most) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
};
const needed = () => {
  if (cancelled || existsSync(resolve(dir, 'stop'))) return false;
  const only = opt('--while');
  return !only || spawnSync(only, { shell: true, cwd: root, stdio: 'ignore', timeout: 10000 }).status !== 1;
};
// How often this turn has been sent back already. Only a run of stops counts, so a new turn starts at none.
const askedFile = resolve(dir, `${name}.asked`);
const asked = () => { try { return again ? Number(readFileSync(askedFile, 'utf8')) || 0 : 0; } catch { return 0; } };
const tries = Number(opt('--tries', 5));
const wait = ['node', here('./wait.mjs'), '--source', from, '--as', name, '--dir', dir,
  ...['--all', '--batch'].filter((flag) => args.includes(flag)),
  ...(opt('--quiet') ? ['--quiet', opt('--quiet'), ...(opt('--while') ? ['--while', `cd ${quote(root)} && ${opt('--while')}`] : [])] : [])];
const relay = [here('./codex-relay.sh'), ...wait];
const line = (words) => words.map(quote).join(' ');
// Codex: outside the sandbox, as a trusted hook is, with the session's id. It ends when this Codex does.
function startRelay() {
  if (!args.includes('--relay') || !input.session_id) return false;
  let codex = '';
  for (let pid = process.ppid; pid > 1 && !codex;) {
    const [parent, command] = (spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').trim().split(/\s+(.*)/);
    if (/codex/.test(command || '')) codex = String(pid);
    pid = Number(parent) || 0;
  }
  mkdirSync(dir, { recursive: true });
  const log = openSync(resolve(dir, `${name}.log`), 'a');
  const env = { ...process.env, CODEX_THREAD_ID: input.session_id, WAKE_OWNER: process.env.WAKE_OWNER || codex };
  spawn(relay[0], relay.slice(1), { cwd: root, env, detached: true, stdio: ['ignore', log, log] }).on('error', () => {}).unref();
  return waits(6);
}
const ask = needed() && !waits() && !startRelay();
if (!ask) try { unlinkSync(askedFile); } catch { /* nobody was asked */ }
if (ask && stop && asked() >= tries) {
  const text = `The agent ended its turn ${tries} times without starting its waiter, so nothing will wake it. Ask it to start one.`;
  console.log(JSON.stringify(agy ? {} : { systemMessage: text }));
  console.error(text);
} else if (ask) {
  if (stop) { mkdirSync(dir, { recursive: true }); writeFileSync(askedFile, String(asked() + 1)); }
  const how = args.includes('--relay')
    ? `Start this as a background terminal (not detached: no nohup, no setsid), outside the sandbox (sandbox_permissions "require_escalated"), then end your turn without polling it: ${line(relay)}`
    : `Start this in the background, by itself (no loop, not detached), then end your turn: ${line(wait)}\nWhen it exits, handle the event it printed, then start it again the same way, every time, without asking.`;
  const text = `No waiter is running, so nothing will wake you when an event arrives. ${how}`;
  const context = { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  let out;
  if (agy) out = stop ? { decision: 'continue', reason: text } : { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  else if (stop) out = { decision: 'block', reason: text };
  // Copilot reads only a top-level field at session start.
  else out = args.includes('--copilot') ? { additionalContext: text, ...context } : context;
  console.log(JSON.stringify(out));
} else if (agy) console.log('{}');
