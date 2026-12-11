// MCP Events push delivery: the eventsStream step (events/stream) over the one event log and the
// listen registry, next to eventsList / eventsPoll. Webhook delivery stays out of scope.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-evstream-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim(steps, { events = "{ e: { implements: ['A'], doc: 'an event' }, f: { implements: ['A'], doc: 'other' } }" } = {}) {
  const src = `const { start, call, stop, push, eventsPoll, eventsStream, endListen, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28', '2025-11-25'] },
  events: ${events},
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), ${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  const of = (t) => r.events.filter((e) => e.type === t);
  return { r, streams: of('events-stream'), pushes: of('push'), polls: of('events-poll'), ends: of('listen-end') };
}
const msgs = (ev) => ev.wire.map((w) => w.msg);

test('events/stream opens with the request and notifications/events/active carrying the subscription id', () => {
  const { streams } = sim("eventsStream('e')");
  const m = msgs(streams[0]);
  assert.equal(m[0].method, 'events/stream');
  assert.equal(m[0].params.name, 'e');
  assert.equal(m[1].method, 'notifications/events/active');
  assert.equal(m[1].params.truncated, false);
  assert.equal(m[1].params._meta['io.modelcontextprotocol/subscriptionId'], m[0].id);
  assert.equal(streams[0].ok, true);
});

test('a push while the stream is open is delivered as notifications/events/event, with eventId and cursor', () => {
  const { pushes } = sim("eventsStream('e'), push('e', 'one'), push('f', 'other')");
  const m = msgs(pushes[0]);
  assert.equal(m[0].method, 'notifications/events/event');
  assert.equal(m[0].params.name, 'e');
  assert.equal(m[0].params.data, 'one');
  assert.equal(m[0].params.cursor, 'c1');
  assert.ok(m[0].params.eventId);
  assert.equal('wire' in pushes[1], false, 'a stream on e does not see f');
});

test('a push with no stream open is unchanged: no wire, no streamed field', () => {
  const { pushes } = sim("push('e', 'one')");
  assert.equal('wire' in pushes[0], false);
  assert.equal('streamed' in pushes[0], false);
});

test('a cursor replays the log from that position before live delivery', () => {
  const { streams } = sim("push('e', 'one'), push('e', 'two'), eventsStream('e', { cursor: 'c1' })");
  const delivered = msgs(streams[0]).filter((x) => x.method === 'notifications/events/event');
  assert.deepEqual([...delivered.map((x) => x.params.data)], ['two']);
});

test('no cursor means from now: earlier events are not replayed', () => {
  const { streams } = sim("push('e', 'one'), eventsStream('e')");
  assert.equal(msgs(streams[0]).filter((x) => x.method === 'notifications/events/event').length, 0);
  assert.equal(msgs(streams[0]).find((x) => x.method === 'notifications/events/active').params.cursor, 'c1');
});

test('an unknown event or a malformed cursor answers an error and opens no stream', () => {
  const { streams } = sim("eventsStream('nope'), eventsStream('e', { cursor: 'zz' }), push('e', 'x')");
  assert.equal(streams[0].ok, false);
  assert.equal(msgs(streams[0])[1].error.code, -32602);
  assert.equal(streams[1].ok, false);
});

test('a server that declares no events answers method not found', () => {
  const { streams } = sim("eventsStream('e')", { events: '{}' });
  assert.equal(msgs(streams[0])[1].error.code, -32601);
});

test('heartbeatMs: the grant is authoritative and clamped to the server bounds', () => {
  const { streams } = sim("eventsStream('e', { heartbeatMs: 15000 }), eventsStream('e', { heartbeatMs: 1 }), eventsStream('e')");
  const grant = (s) => msgs(s).find((x) => x.method === 'notifications/events/active').params.heartbeatMs;
  assert.equal(grant(streams[0]), 15000);
  assert.ok(grant(streams[1]) > 1);
  assert.equal(grant(streams[2]), 30000);
});

test('opts.heartbeat adds a heartbeat frame carrying the cursor', () => {
  const { streams } = sim("push('e', 'one'), eventsStream('e', { heartbeat: true })");
  const hb = msgs(streams[0]).find((x) => x.method === 'notifications/events/heartbeat');
  assert.equal(hb.params.cursor, 'c1');
});

test('the stream is a listen: endListen cancels it, and a later push is not delivered', () => {
  const { streams, pushes, ends } = sim("eventsStream('e', { name: 'st' }), endListen('st'), push('e', 'late')");
  assert.equal(ends.length, 1);
  assert.equal('wire' in pushes[0], false);
  assert.ok(streams[0].id);
});

test('poll is unaffected by an open stream', () => {
  const { polls } = sim("eventsStream('e'), push('e', 'one'), eventsPoll('e')");
  assert.deepEqual([...polls[0].events.map((e) => e.payload)], ['one']);
});

test('eventsStream as the first step starts the session without an explicit start()', () => {
  const src = `const { eventsStream, stop } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'] },
  events: { e: { implements: ['A'], doc: 'an event' } },
  worlds: { W: () => ({}) }, tools: {},
  scenes: { W: [scene('leaf', [eventsStream('e'), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  const s = r.events.filter((e) => e.type === 'events-stream');
  assert.equal(s.length, 1);
  assert.equal(s[0].ok, true);
});

test('apiSpec counts a successful events/stream as exercising the event', () => {
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, `const { start, eventsStream, stop } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'] },
  events: { e: { implements: ['A'], doc: 'an event' } },
  worlds: { W: () => ({}) }, tools: {},
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), eventsStream('e'), stop()])] } });`, 'utf8');
  const { S, def } = loadSim(p);
  const spec = S.apiSpec(def);
  const e = spec.events.find((x) => x.name === 'e');
  assert.ok(e, JSON.stringify(Object.keys(spec)));
  assert.ok(e.scenes.length >= 1);
});
