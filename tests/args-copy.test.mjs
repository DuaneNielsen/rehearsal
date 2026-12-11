// #11025: a scene's literal args are copied at the tool boundary, so a tool that mutates an
// argument (pushes onto an array arg, stores it in state) cannot corrupt later replays.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-args-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const PUSH = `tools: { push: { implements: ['A'], run: (s, a) => { (s.kept = s.kept || []).push(a.list); a.list.push('x'); return { n: a.list.length, kept: s.kept.length }; } } },`;

function load(steps, pre = '') {
  const src = `${pre}const { start, say, stop, call, meanwhile } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  worlds: { W: () => ({}) },
  ${PUSH}
  scenes: { W: [AgentSim.scene('leaf', [${steps}])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  return { S, def, id: S.nodes(def)[0].id };
}

const results = (r) => plain(r.events.filter((e) => e.tool === 'push').map((e) => e.result));

test('a tool that pushes onto an array arg sees the original literal on every replay', () => {
  const { S, def, id } = load("start('s'), call('push', { list: ['a'] }), say('done'), stop()");
  const first = results(S.run(def, id));
  const second = results(S.run(def, id));
  assert.deepEqual(first, [{ n: 2, kept: 1 }]);
  assert.deepEqual(second, first, 'second replay sees the original literal');
});

test('one literal object reused by two calls in a scene is copied per call', () => {
  const { S, def, id } = load("start('s'), call('push', LIT), call('push', LIT), say('done'), stop()", 'const LIT = { list: ["a"] };\n');
  assert.deepEqual(results(S.run(def, id)), [{ n: 2, kept: 1 }, { n: 2, kept: 2 }]);
  assert.deepEqual(results(S.run(def, id)), [{ n: 2, kept: 1 }, { n: 2, kept: 2 }]);
});
