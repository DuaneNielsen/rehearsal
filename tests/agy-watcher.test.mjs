// Antigravity reactive background watcher: the backgroundWatch step. agy has no MCP event channel, so an outside
// event stream (GET /api/v1/events SSE) reaches an idle session through a background task whose completion wakes it
// (docs: hooks, mcp, changelog, schedule pages). Everything the docs do not state stays unknown.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-agy-watch-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// The sim runs in a vm sandbox, so its arrays and objects are from another realm; compare plain JSON copies.
const plain = (x) => JSON.parse(JSON.stringify(x));
const SSE = "'GET /api/v1/events'";
function sim(steps, run = { harness: 'antigravity' }, { rest = "{ 'GET /api/v1/events': { implements: ['A'], doc: 'SSE' } }" } = {}) {
  const src = `const { start, call, stop, push, say, user, backgroundWatch, eventsStream, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28', '2025-11-25'] },
  events: { e: { implements: ['A'], doc: 'an event' }, f: { implements: ['A'], doc: 'other' } },
  rest: ${rest},
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('leaf', [start('s'), ${steps}, expect('A', 'ok', () => true)])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, run);
  const of = (t) => r.events.filter((e) => e.type === t);
  return { S, def, r, watches: of('watch'), pushes: of('push'), says: of('say') };
}

test('antigravity watcher is sourced: only documented argument names, all sources are the vendor\'s', () => {
  const { S } = sim('stop()');
  const w = S.harnesses.antigravity.watcher;
  assert.deepEqual(plain(w.via), ['command', 'run_command', 'tool']);
  for (const s of w.sources) assert.match(s, /^https:\/\/(antigravity\.google\/docs\/|raw\.githubusercontent\.com\/google-antigravity\/)/);
  assert.deepEqual(plain(w.runCommand('curl -N x')), { tool: 'run_command', args: { CommandLine: 'curl -N x' } });
  assert.deepEqual(plain(w.runCommand('c', { waitMs: 500 }).args), { CommandLine: 'c', WaitMsBeforeAsync: 500 });
  assert.deepEqual(plain(w.toolConfig('t')), { tools: { t: { background: 'always' } } });
  assert.equal(JSON.stringify(S.validateAdapter('antigravity', S.harnesses.antigravity)), '[]');
  for (const other of ['codex', 'gemini-cli', 'copilot']) assert.deepEqual(plain(S.harnesses[other].watcher.via), ['command'], other);
});

test('a run_command watcher starts, and its event completing wakes the idle session', () => {
  const { watches, pushes, r } = sim(`backgroundWatch('e', { via: 'run_command', command: "curl -N http://localhost/api/v1/events | head -n 1", endpoint: ${SSE} }), stop(), push('e', 'one'), say('woke')`);
  assert.equal(watches.length, 1);
  const w = watches[0];
  assert.equal(w.via, 'run_command');
  assert.equal(w.id, 'w1');
  assert.deepEqual(plain(w.problems), []);
  assert.equal(w.warn, undefined);
  assert.equal(w.call.tool, 'run_command');
  assert.equal(w.call.args.CommandLine, 'curl -N http://localhost/api/v1/events | head -n 1');
  assert.equal(w.endpoint, 'GET /api/v1/events');
  assert.deepEqual(plain(w.reqs), ['A']);
  const p = pushes[0];
  assert.equal(p.wakes, true);
  assert.deepEqual(plain(p.watcher), { id: 'w1', via: 'run_command' });
  assert.equal(p.user, 'Background task w1 finished');
  assert.equal(p.parts.length, 1);
  assert.equal(p.parts[0].role, 'user · background task (w1)');
  assert.equal(r.idle, false, 'the session is awake after the wake');
  assert.equal(p.caveats, undefined, 'the channels caveat for SUBSCRIPTIONS.listen does not apply to a watcher wake');
});

test('what antigravity does not document stays unknown: the notice carries no event payload claim', () => {
  const { pushes } = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', { n: 1 })");
  assert.match(pushes[0].warn, /documents no payload for the completion notice/);
  assert.match(pushes[0].warn, /x:e event itself reaches the agent is unknown/);
  assert.equal(pushes[0].parts[0].text, 'Background task w1 finished', 'the payload is not injected');
  assert.deepEqual(plain(pushes[0].payload), { n: 1 }, 'the sim\'s own event record still has it');
});

test('a tools.<name>.background watcher names the setting and the agy tool name', () => {
  const { watches, pushes } = sim("backgroundWatch('e', { via: 'tool', tool: 't', args: { a: 1 } }), stop(), push('e', 'one')");
  const w = watches[0];
  assert.equal(w.via, 'tool');
  assert.equal(w.tool, 't');
  assert.deepEqual(plain(w.config), { tools: { t: { background: 'always' } } });
  assert.equal(w.parts[0].role, 'assistant · mcp_x_t (background)');
  assert.deepEqual(plain(JSON.parse(w.parts[0].text)), { name: 'mcp_x_t', input: { a: 1 }, settings: { tools: { t: { background: 'always' } } } });
  assert.equal(pushes[0].wakes, true);
  assert.deepEqual(plain(pushes[0].watcher), { id: 'w1', via: 'tool' });
});

test('a watcher is one-shot: the second event with no watcher left is dropped and wakes nothing', () => {
  const { pushes } = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'one'), stop(), push('e', 'two')");
  assert.equal(pushes[0].wakes, true);
  assert.match(pushes[0].warn, /start another backgroundWatch/);
  assert.equal(pushes[1].wakes, false);
  assert.equal(pushes[1].parts.length, 0);
  assert.equal('watcher' in pushes[1], false);
  assert.match(pushes[1].warn, /documents no inbound MCP events/);
  assert.match(pushes[1].warn, /backgroundWatch/);
});

test('a watcher re-armed with a second backgroundWatch hears the next event', () => {
  const { watches, pushes } = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'one'), backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'two')");
  assert.deepEqual(plain(watches.map((w) => w.id)), ['w1', 'w2']);
  assert.deepEqual(plain(pushes.map((p) => p.wakes)), [true, true]);
  assert.deepEqual(plain(pushes.map((p) => p.watcher.id)), ['w1', 'w2']);
});

test('a watcher on another event is not completed by this one', () => {
  const { pushes } = sim("backgroundWatch('f', { via: 'run_command', command: 'c' }), stop(), push('e', 'one'), push('f', 'two')");
  assert.equal(pushes[0].wakes, false);
  assert.equal('watcher' in pushes[0], false);
  assert.equal(pushes[1].wakes, true);
});

test('a completion that arrives mid-turn does not wake; it is queued', () => {
  const { pushes } = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), push('e', 'one')");
  assert.equal(pushes[0].wakes, false);
  assert.equal(pushes[0].parts.length, 1, 'the notice is still queued for the agent');
  assert.match(pushes[0].warn, /mid-turn, so nothing wakes/);
  assert.match(pushes[0].warn, /unknown/);
});

test('the event log and an open events/stream still see the push a watcher completed', () => {
  const { pushes } = sim("eventsStream('e'), backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'one')", { harness: 'antigravity', mode: 'interactive' });
  assert.equal(pushes[0].wakes, true);
  assert.equal(pushes[0].wire[0].msg.method, 'notifications/events/event');
});

test('a bad watcher does not start: unknown via, missing command, unknown tool, duplicate name', () => {
  const { watches, pushes } = sim(`backgroundWatch('e', { via: 'cron' }), backgroundWatch('e', {}), backgroundWatch('e', { via: 'tool', tool: 'nope' }), backgroundWatch('e', { via: 'run_command', command: 'c', name: 'a' }), backgroundWatch('e', { via: 'run_command', command: 'c', name: 'a' }), stop(), push('e', 'one')`);
  assert.match(watches[0].problems[0], /unknown via "cron"/);
  assert.match(watches[1].problems[0], /needs a command/);
  assert.match(watches[2].problems[0], /unknown tool "nope"/);
  assert.deepEqual(plain(watches[3].problems), []);
  assert.match(watches[4].problems[0], /already exists/);
  assert.match(watches[4].warn, /did not start/);
  assert.equal(pushes[0].watcher.id, 'a', 'only the valid watcher is armed');
});

test('an endpoint the sim does not declare is just a label, with no requirement chips', () => {
  const { watches } = sim("backgroundWatch('e', { via: 'run_command', command: 'c', endpoint: 'GET /nope' }), stop()");
  assert.equal(watches[0].endpoint, 'GET /nope');
  assert.deepEqual(plain(watches[0].reqs), ['A'], 'the event still carries its requirement');
});

for (const harness of ['codex', 'gemini-cli', 'copilot']) {
  test(`${harness}: it has only the waiter, so another watcher does not start and the push behaves as before`, () => {
    const withW = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'one')", { harness });
    const without = sim("stop(), push('e', 'one')", { harness });
    assert.match(withW.watches[0].warn, /unknown via "run_command" \(command\)/);
    assert.equal('watcher' in withW.pushes[0], false);
    assert.equal(withW.pushes[0].wakes, without.pushes[0].wakes);
    assert.equal(withW.pushes[0].warn, without.pushes[0].warn);
    assert.deepEqual(plain(withW.pushes[0].parts), plain(without.pushes[0].parts));
  });
}

test('without a watcher an antigravity push is unchanged from before the step existed', () => {
  const { pushes } = sim("stop(), push('e', 'one')");
  assert.equal(pushes[0].wakes, false);
  assert.equal(pushes[0].parts.length, 0);
  assert.equal('watcher' in pushes[0], false);
  assert.match(pushes[0].warn, /Antigravity/);
});

test('watch steps show up in the exported results and the coverage of events', () => {
  const { S, def } = sim("backgroundWatch('e', { via: 'run_command', command: 'c' }), stop(), push('e', 'one')");
  const exp = S.exportSpec(def, { harness: 'antigravity' });
  const ev = exp.scenes ? JSON.stringify(exp.scenes) : JSON.stringify(exp);
  assert.match(ev, /"type":"watch"/);
});
