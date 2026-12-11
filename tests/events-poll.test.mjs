// MCP Events extension poll mode: the eventsList and eventsPoll steps over the one event log
// that push() feeds. Cursor-based, independent of harness delivery.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-evpoll-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim(steps, { events = "{ e: { implements: ['A'], doc: 'an event' }, f: { implements: ['A'], doc: 'other' } }", opts } = {}) {
  const src = `const { start, call, stop, connect, subscribe, push, eventsList, eventsPoll, expect } = AgentSim.steps;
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
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, opts || {});
  const of = (t) => r.events.filter((e) => e.type === t);
  return { S, def, r, lists: of('events-list'), polls: of('events-poll'), pushes: of('push') };
}

test('events/list names every declared event and its delivery modes', () => {
  const { lists } = sim('eventsList()');
  assert.equal(lists.length, 1);
  assert.deepEqual([...lists[0].events.map((e) => e.name)], ['e', 'f']);
  assert.ok(lists[0].events.every((e) => e.delivery.includes('poll') && e.delivery.includes('push')));
  assert.equal(lists[0].wire[0].msg.method, 'events/list');
});

test('events/list on a server with no events answers method not found', () => {
  const { lists } = sim('eventsList()', { events: '{}' });
  assert.match(lists[0].error, /method not found/);
});

test('events/poll returns pushed events by cursor and advances nextCursor', () => {
  const { polls } = sim("push('e', 'one'), push('e', 'two'), eventsPoll('e'), push('e', 'three'), eventsPoll('e', { cursor: 'c2' }), eventsPoll('e', { cursor: 'c3' })");
  assert.deepEqual([...polls[0].events.map((e) => e.payload)], ['one', 'two']);
  assert.deepEqual([...polls[0].events.map((e) => e.cursor)], ['c1', 'c2']);
  assert.equal(polls[0].nextCursor, 'c2');
  assert.equal(polls[0].hasMore, false);
  assert.deepEqual([...polls[1].events.map((e) => e.payload)], ['three']);
  assert.equal(polls[1].nextCursor, 'c3');
  assert.equal(polls[2].events.length, 0);
  assert.equal(polls[2].nextCursor, 'c3');
});

test('events/poll limit pages the log and reports hasMore', () => {
  const { polls } = sim("push('e', 1), push('e', 2), push('e', 3), eventsPoll('e', { limit: 2 }), eventsPoll('e', { cursor: 'c2', limit: 2 })");
  assert.equal(polls[0].events.length, 2);
  assert.equal(polls[0].hasMore, true);
  assert.equal(polls[0].nextCursor, 'c2');
  assert.deepEqual([...polls[1].events.map((e) => e.payload)], [3]);
  assert.equal(polls[1].hasMore, false);
});

test('events/poll filters by event name but the cursor is over the one log', () => {
  const { polls } = sim("push('e', 'a'), push('f', 'b'), push('e', 'c'), eventsPoll('f'), eventsPoll('e', { cursor: 'c1' })");
  assert.deepEqual([...polls[0].events.map((e) => e.payload)], ['b']);
  assert.deepEqual([...polls[1].events.map((e) => e.payload)], ['c']);
});

test('events/poll with a bad cursor or unknown event is invalid params', () => {
  const { polls } = sim("push('e', 'a'), eventsPoll('e', { cursor: 'junk' }), eventsPoll('e', { cursor: 'c99' }), eventsPoll('nope')");
  assert.equal(polls.length, 3);
  for (const p of polls) {
    assert.ok(p.error, JSON.stringify(p));
    assert.equal(p.wire[1].msg.error.code, -32602);
  }
});

test('poll works whatever the harness does with the push (push still feeds the log)', () => {
  const probe = sim("push('e', 'x'), eventsPoll('e')");
  for (const harness of Object.keys(probe.S.harnesses)) {
    const { polls } = sim("push('e', 'x'), eventsPoll('e')", { opts: { harness } });
    assert.equal(polls[0].events.length, 1, harness);
  }
});
