#!/usr/bin/env node
// The waiter: block until the next event, print it, exit. An agent runs it in the background; the harness wakes the
// idle agent when it exits (README.md says which harnesses do). Copy this file and change the source to suit.
//
//   node wait.mjs --source events.log                        one event per line, appended by anything
//   node wait.mjs --source http://localhost:8080/api/v1/events
//                                                             GET ?after=<cursor>&waiter=<name> answers
//                                                             { events: [], nextCursor }. Each poll is also the
//                                                             heartbeat: a server that stops hearing from a waiter
//                                                             knows nothing will wake that agent, and can tell the user
//   node wait.mjs --status                                    is a waiter running? exit 0 yes, 1 no
//   --as <name>   who is waiting (default "default"): one waiter and one cursor per name
//   --dir <path>  where they are kept (default $WAKE_DIR, else .wake under the current directory)
//   --all         the first wait also reports what is in the source already (else only what comes from then on)
//   --batch       report every event there is, and those of the next few seconds, not one at a time: fewer wake-ups
//   --quiet <s>   after this many seconds without an event, say so and exit: whoever should have written one may be gone
//   --while '<command>'   but keep quiet about it when this command exits 1: nobody is expected to write one now
//
// A running waiter touches its pid file every second, so "running" holds even where process ids cannot be checked (a
// sandbox with its own process namespace).
//
// Exit: 0 an event was printed, 3 a waiter with this name is already running (do not start another), 2 bad usage.
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const name = opt('--as', 'default');
const dir = opt('--dir', process.env.WAKE_DIR || '.wake');
const source = opt('--source');
const every = Number(process.env.WAKE_POLL_MS || (/^https?:/.test(source || '') ? 2000 : 500));
const all = args.includes('--all');
const batch = args.includes('--batch');
const quiet = Number(opt('--quiet', 0)) * 1000;
const pidFile = join(dir, `${name}.pid`);
const cursorFile = join(dir, `${name}.cursor`);

const read = (path) => { try { return readFileSync(path, 'utf8').trim(); } catch { return null; } };
const BEAT_MS = 1000;
const STALE_MS = 5000;
const beating = () => { try { return Date.now() - statSync(pidFile).mtimeMs < STALE_MS; } catch { return false; } };
const running = () => (beating() ? Number(read(pidFile)) || null : null);

if (args.includes('--status')) {
  const pid = running();
  console.log(pid ? `A waiter "${name}" is running (pid ${pid}).` : `No waiter "${name}" is running.`);
  process.exit(pid ? 0 : 1);
}
if (!source || !/^[\w.-]+$/.test(name)) {
  console.error('usage: node wait.mjs --source <file|url> [--as <name>] | --status [--as <name>]');
  process.exit(2);
}

mkdirSync(dir, { recursive: true });
for (;;) {
  try { writeFileSync(pidFile, String(process.pid), { flag: 'wx' }); break; } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = running();
    if (pid) { console.log(`A waiter "${name}" is already running (pid ${pid}). Do not start another.`); process.exit(3); }
    try { unlinkSync(pidFile); } catch { /* another process removed it first */ }
  }
}
const release = () => { if (Number(read(pidFile)) === process.pid) unlinkSync(pidFile); };
process.on('exit', release);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(128));
// Its relay, or the Codex it is for, has gone since: nobody would hear this one.
const gone = (pid) => { try { process.kill(Number(pid), 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
const orphaned = () => [process.env.WAKE_PARENT, process.env.WAKE_OWNER].some((pid) => pid && gone(pid));
setInterval(() => { if (orphaned()) process.exit(1); try { utimesSync(pidFile, new Date(), new Date()); } catch { /* removed: nothing to keep fresh */ } }, BEAT_MS).unref();

// Each source answers with the events after the cursor and the cursor that follows them, or null when there is none.
function fromFile(path) {
  const size = () => { try { return statSync(path).size; } catch { return 0; } };
  return async (cursor) => {
    if (cursor === null && !all) return { events: [], cursor: String(size()) }; // first run: only what comes from now on
    let at = Number(cursor || 0);
    const end = size();
    if (end < at) at = 0; // the file was truncated or replaced
    if (end === at) return { events: [], cursor: String(at) };
    const buf = Buffer.alloc(end - at);
    const fd = openSync(path, 'r');
    try { readSync(fd, buf, 0, buf.length, at); } finally { closeSync(fd); }
    const newline = batch ? buf.lastIndexOf(10) : buf.indexOf(10);
    if (newline < 0) return { events: [], cursor: String(at) }; // a line still being written
    const lines = buf.subarray(0, newline).toString('utf8').split('\n').filter((line) => line.trim());
    return { events: lines, cursor: String(at + newline + 1) };
  };
}

function fromUrl(url) {
  return async (cursor) => {
    const u = new URL(url);
    u.searchParams.set('waiter', name);
    if (cursor !== null) u.searchParams.set('after', cursor);
    const res = await fetch(u, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`${res.status} from ${u}`);
    const body = await res.json();
    const events = cursor === null && !all ? [] : (body.events || []).map((e) => JSON.stringify(e));
    return { events, cursor: body.nextCursor === undefined ? cursor : String(body.nextCursor) };
  };
}

const next = /^https?:/.test(source) ? fromUrl(source) : fromFile(source);
let cursor = read(cursorFile);
let lastError = null;
let began = Date.now();
const expected = () => !opt('--while') || spawnSync(opt('--while'), { shell: true, stdio: 'ignore', timeout: 10000 }).status !== 1;
for (;;) {
  let got = null;
  // A server that is down is not an event: stay quiet and try again.
  // The agent reads this output, so each problem is said once, not on every try.
  try { got = await next(cursor); lastError = null; } catch (e) {
    if (e.message !== lastError) console.error(`waiter: ${e.message} (still trying)`);
    lastError = e.message;
  }
  if (batch && got && got.events.length) {
    await new Promise((done) => setTimeout(done, Number(process.env.WAKE_SETTLE_MS || 5000)));
    try { const more = await next(got.cursor); got = { events: [...got.events, ...more.events], cursor: more.cursor }; } catch { /* the next run reports them */ }
  }
  if (!(got && got.events.length) && quiet && Date.now() - began >= quiet) {
    began = Date.now();
    if (expected()) got = { events: [`Nothing has happened for ${Math.round(quiet / 60000) || '< 1'} min. Check whether everyone is still at work.`], cursor: got ? got.cursor : cursor };
  }
  if (got && got.events.length) {
    const out = got.events.join('\n');
    appendFileSync(join(dir, `${name}.events`), `${out}\n`);
    process.stdout.write(`${out}\n`);
    if (got.cursor !== null) writeFileSync(cursorFile, got.cursor); // saved after printing: a killed waiter repeats an event, never drops one
    console.error('(waiter done: to keep waiting, start this same command again)');
    break;
  }
  if (got && got.cursor !== null && got.cursor !== cursor) { cursor = got.cursor; writeFileSync(cursorFile, cursor); }
  await new Promise((done) => setTimeout(done, every));
}
