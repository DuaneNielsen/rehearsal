// Claude Code push over a remote HTTP MCP server (#11262). Channels (notifications/claude/channel) are for local
// stdio servers started with --channels. A push() on an HTTP-only sim is dropped with a recorded warning (MCP
// events, a public beta that can reach HTTP servers, are not modelled), and the other wake paths on HTTP servers
// (a Monitor on the SSE feed, an asyncRewake command hook) are modelled by backgroundWatch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-cc-http-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const plain = (x) => JSON.parse(JSON.stringify(x));
const CC = { harness: 'claude-code', optIns: ['--channels'], auth: 'claude.ai', mode: 'interactive' };
function sim(steps, { transports = '', run = CC, requirements = "{ A: 'a' }", extra = '', evImpl = "['A']", checkReq = '' } = {}) {
  const src = `const { start, call, stop, push, say, user, subscribe, backgroundWatch, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: ${requirements},
  mcp: { implements: ['A'], versions: ['2026-07-28', '2025-11-25']${transports ? ', transports: ' + transports : ''} },
  events: { e: { implements: ${evImpl}, doc: 'an event' } },
  rest: { 'GET /api/v1/events': { implements: ['A'], doc: 'SSE' } },
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },${extra}
  scenes: { W: [scene('leaf', [start('s'), ${steps}, expect('A', 'ok', () => true)${checkReq ? ", expect('" + checkReq + "', 'client wakes', () => true)" : ''}])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, run);
  const of = (t) => r.events.filter((e) => e.type === t);
  return { S, def, r, watches: of('watch'), pushes: of('push'), subs: of('event-sub') };
}

test('stdio-only server: the channel push wakes the idle session as before', () => {
  const { pushes, r } = sim("stop(), push('e', 'one')", { transports: '{ http: false }' });
  assert.equal(pushes[0].wakes, true);
  assert.equal(pushes[0].parts.length, 1);
  assert.equal(pushes[0].warn, null);
  assert.equal(r.idle, false);
});

test('HTTP-only server: the push is dropped, nothing wakes, and the warning says why', () => {
  const { pushes, r } = sim("stop(), push('e', 'one')", { transports: '{ stdio: false }' });
  assert.equal(pushes[0].wakes, false);
  assert.equal(pushes[0].parts.length, 0);
  assert.equal(pushes[0].user, null);
  assert.match(pushes[0].warn, /channels are for local stdio servers/);
  assert.match(pushes[0].warn, /MCP events .*does not model them/);
  assert.match(pushes[0].warn, /backgroundWatch/);
  assert.equal(r.idle, true, 'the session stays asleep');
});

test('a server offering both transports (the default): delivered only as a stdio channel, and the warning says so', () => {
  const { pushes } = sim("stop(), push('e', 'one')");
  assert.equal(pushes[0].wakes, true);
  assert.match(pushes[0].warn, /local stdio subprocess/);
  assert.match(pushes[0].warn, /stdio: false/);
});

test('the event log still records a dropped push (the server emitted it)', () => {
  const { r } = sim("stop(), push('e', 'one')", { transports: '{ stdio: false }' });
  const p = r.events.find((e) => e.type === 'push');
  assert.equal(p.event, 'e');
  assert.equal(p.payload, 'one');
});

test('other harnesses are not affected by the transport rule', () => {
  const { pushes } = sim("stop(), push('e', 'one')", { transports: '{ stdio: false }', run: { harness: 'antigravity' } });
  assert.match(pushes[0].warn, /Antigravity documents no inbound MCP events/);
});

test('a subscription line is not shown to the agent when the harness would drop the event', () => {
  const http = sim("subscribe('e')", { transports: '{ stdio: false }' });
  assert.equal(http.subs[0].parts.length, 0);
  assert.match(http.subs[0].warn, /would not deliver x:e/);
  const stdio = sim("subscribe('e')", { transports: '{ http: false }' });
  assert.equal(stdio.subs[0].parts.length, 1);
  const noChannels = sim("subscribe('e')", { transports: '{ http: false }', run: { harness: 'claude-code' } });
  assert.equal(noChannels.subs[0].parts.length, 0, 'without --channels no channel is registered');
});

test('claude-code watcher is sourced and valid, and the waiter is its default', () => {
  const { S } = sim('stop()');
  const w = S.harnesses['claude-code'].watcher;
  assert.deepEqual(plain(w.via), ['command', 'monitor', 'hook']);
  for (const s of w.sources) assert.match(s, /^https:\/\/code\.claude\.com\/docs\/en\//);
  assert.equal(JSON.stringify(S.validateAdapter('claude-code', S.harnesses['claude-code'])), '[]');
  for (const other of ['codex', 'gemini-cli', 'copilot']) assert.deepEqual(plain(S.harnesses[other].watcher.via), ['command'], other);
});

test('a Monitor watcher on the SSE feed starts, and its line wakes the idle session', () => {
  const { watches, pushes, r } = sim(`backgroundWatch('e', { via: 'monitor', command: 'curl -N http://localhost/api/v1/events', endpoint: 'GET /api/v1/events' }), stop(), push('e', 'one')`, { transports: '{ stdio: false }' });
  const w = watches[0];
  assert.equal(w.via, 'monitor');
  assert.equal(w.call.tool, 'Monitor');
  assert.equal(w.call.args.command, 'curl -N http://localhost/api/v1/events');
  assert.deepEqual(plain(w.problems), []);
  assert.equal(w.warn, undefined);
  const p = pushes[0];
  assert.equal(p.wakes, true);
  assert.match(p.warn, /a real Monitor watch stays armed/);
  assert.doesNotMatch(p.warn, /unverified|unknown/i);
  assert.deepEqual(plain(p.watcher), { id: 'w1', via: 'monitor' });
  assert.equal(p.parts.length, 1, 'the line reaches the agent');
  assert.equal(r.idle, false);
});

test('a Monitor line that arrives mid-turn is delivered without a wake claim', () => {
  const { pushes } = sim("backgroundWatch('e', { via: 'monitor', command: 'c' }), push('e', 'one')", { transports: '{ stdio: false }' });
  assert.equal(pushes[0].wakes, false);
  assert.equal(pushes[0].parts.length, 1);
});

test('an asyncRewake command hook watcher wakes the idle session', () => {
  const { watches, pushes, r } = sim("backgroundWatch('e', { via: 'hook', command: 'curl -N http://localhost/api/v1/events | head -n 1; exit 2' }), stop(), push('e', 'one')", { transports: '{ stdio: false }' });
  const w = watches[0];
  assert.equal(w.via, 'hook');
  assert.equal(w.config.hooks.SessionStart[0].hooks[0].asyncRewake, true);
  assert.equal(w.config.hooks.SessionStart[0].hooks[0].command, 'curl -N http://localhost/api/v1/events | head -n 1; exit 2');
  assert.equal(pushes[0].wakes, true);
  assert.match(pushes[0].warn, /exits with code 2/);
  assert.equal(r.idle, false);
  assert.equal(pushes[0].caveats, undefined);
});

test('watchers need a command; unknown via is rejected', () => {
  const { watches } = sim("backgroundWatch('e', { via: 'monitor' }), backgroundWatch('e', { via: 'tool', tool: 't' }), stop()");
  assert.match(watches[0].problems[0], /needs a command/);
  assert.match(watches[1].problems[0], /unknown via "tool" \(command or monitor or hook\)/);
});

test('without a watcher the unwatched HTTP push is dropped even when the channel opt-in is on', () => {
  const { pushes } = sim("stop(), push('e', 'one')", { transports: '{ stdio: false }' });
  assert.equal(pushes[0].parts.length, 0);
});

test('a requirement can say which side owns the behaviour; a server element cannot implement a client-owned one', () => {
  const reqs = "{ A: 'server emits typed events with replay', W: { text: 'an idle analyst session is woken', owner: 'client' } }";
  const ok = sim('stop()', { requirements: reqs });
  const rows = ok.S.analyze(ok.def).rows;
  assert.equal(rows.find((r) => r.id === 'W').owner, 'client');
  assert.equal(rows.find((r) => r.id === 'W').text, 'an idle analyst session is woken');
  assert.equal(rows.find((r) => r.id === 'A').owner, undefined);
  assert.deepEqual(plain(ok.S.analyze(ok.def).problems.filter((p) => /client-owned/.test(p))), []);
  const bad = sim('stop()', { requirements: reqs, evImpl: "['A', 'W']" });
  assert.ok(bad.S.analyze(bad.def).problems.some((p) => /event e implements W, which the client owns/.test(p)));
  // a client-owned requirement needs no server element: a passing expect makes it hold, and it is not a gap
  const wRow = rows.find((r) => r.id === 'W');
  assert.equal(wRow.state, 'untested');
  assert.ok(ok.S.analyze(ok.def).problems.some((p) => /requirement W: no scenario tests it/.test(p)));
  assert.ok(!ok.S.analyze(ok.def).problems.some((p) => /requirement W: no tool, hook/.test(p)));
  const held = sim("stop()", { requirements: reqs, checkReq: 'W' });
  const hRow = held.S.analyze(held.def).rows.find((r) => r.id === 'W');
  assert.equal(hRow.state, 'holds');
  assert.deepEqual(plain(held.S.analyze(held.def).problems.filter((p) => /requirement W/.test(p))), []);
  const exp = ok.S.exportSpec(ok.def, CC);
  assert.equal(exp.requirements.find((r) => r.id === 'W').owner, 'client');
});
