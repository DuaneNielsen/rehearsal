#!/usr/bin/env node
// A SessionStart (and, if you like, Stop) command hook: is a waiter running? If not, tell the agent to start one.
// A hook cannot start the waiter for the agent: a process the agent did not start wakes nothing.
//
//   node check-waiter.mjs --source events.log [--as <name>] [--relay] [--copilot]
//
// It reads the hook's JSON on stdin and answers in the harness's own shape: Claude Code's by default (Codex accepts
// it too), Gemini CLI's AfterAgent, Antigravity's (recognised by its input), and Copilot's with --copilot.
// To switch it off, create .wake/stop. README.md has each harness's hook file and what was tried.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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
const again = input.stop_hook_active || input.continuationActive || ['USER_CANCELED', 'ERROR'].includes(input.terminationReason);
// The agent may work in a subdirectory, so everything it is given is absolute, from the project's root.
const root = process.env.CLAUDE_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR ||
  (agy ? input.cwd || (input.workspacePaths || [])[0] || resolve('..') : process.cwd());
const dir = resolve(root, process.env.WAKE_DIR || '.wake');
const from = /^https?:/.test(source) ? source : resolve(root, source);
const status = spawnSync(process.execPath, [here('./wait.mjs'), '--status', '--as', name, '--dir', dir], { stdio: 'ignore' });
if (status.status !== 0 && !(stop && again) && !existsSync(resolve(dir, 'stop'))) {
  const wait = `node ${quote(here('./wait.mjs'))} --source ${quote(from)} --as ${quote(name)} --dir ${quote(dir)}`;
  const how = args.includes('--relay')
    ? `Start this as a background terminal (not detached: no nohup, no setsid), outside the sandbox, then end your turn without polling it: WAKE_DIR=${quote(dir)} ${quote(here('./codex-relay.sh'))} ${quote(wait)}`
    : `Start this in the background, by itself (no loop, not detached), then end your turn: ${wait}\nWhen it exits, handle the event it printed, then start it again the same way, every time, without asking.`;
  const text = `No waiter is running, so nothing will wake you when an event arrives. ${how}`;
  const context = { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  let out;
  if (agy) out = stop ? { decision: 'continue', reason: text } : { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  else if (stop) out = { decision: 'block', reason: text };
  // Copilot reads only a top-level field at session start.
  else out = args.includes('--copilot') ? { additionalContext: text, ...context } : context;
  console.log(JSON.stringify(out));
} else if (agy) console.log('{}');
