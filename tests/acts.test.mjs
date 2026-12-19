// act(title, scenes) groups a world's root scenes under a heading. The world stays the setting (the
// starting state); an act only groups, and several acts can share one world.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin/rehearsal.mjs');

let dir;
let p;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'rehearsal-acts-'));
  p = join(dir, 'acts.sim.js');
  writeFileSync(p, `const { start, say, stop } = AgentSim.steps;
const { scene, act } = AgentSim;
const s = (t, kids) => scene(t, [start('a'), say('hi'), stop()], kids || []);
AgentSim.define({ name: 'x', server: 'x', requirements: {}, worlds: { Night: () => ({}), Empty: () => ({}) },
  scenes: {
    Night: [...act('Worker', [s('lands', [scene('retries', [say('again'), stop()])]), s('reports')]), ...act('Ops', [s('watches')]), s('loose')],
    Empty: [act('Worker', [s('joins')])],
  } });`, 'utf8');
});
after(() => { rmSync(dir, { recursive: true, force: true }); });

test('every node carries its root scene\'s act; a scene outside an act has none', () => {
  const { S, def } = loadSim(p);
  const by = Object.fromEntries(S.nodes(def).map((n) => [n.title, n]));
  assert.equal(by.lands.act, 'Worker');
  assert.equal(by.retries.act, 'Worker');
  assert.equal(by.watches.act, 'Ops');
  assert.equal(by.loose.act, null);
  assert.equal(by.joins.act, 'Worker');
  assert.equal(by.joins.world, 'Empty');
  assert.equal(by.lands.world, 'Night');
});

test('rehearsal check heads the tree with the act and its world in brackets, or the world alone', () => {
  const r = spawnSync(process.execPath, [BIN, 'check', p], { encoding: 'utf8' });
  const tree = r.stdout.split('## Traceability')[0];
  const heads = tree.split('\n').filter((l) => l && !l.startsWith(' ') && !l.startsWith('#'));
  assert.deepEqual(heads, ['Worker (Night)', 'Ops (Night)', 'Night', 'Worker (Empty)']);
});
