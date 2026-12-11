// #11271: a new session below the root is a scenario inside a scenario. rehearsal check flags a
// non-root scene whose own steps call start(), and any scene with more than one start().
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
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-nested-start-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim(scenes) {
  const src = `const { start, say, stop, call } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) },
  scenes: { W: [${scenes}] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  return p;
}
const analyze = (scenes) => { const { S, def } = loadSim(sim(scenes)); return { S, def, a: S.analyze(def) }; };
const gaps = (a) => a.problems.filter((p) => /start\(\)/.test(p));

test('a clean tree (start only in the root, once) has no start() problem', () => {
  const { a } = analyze("scene('root', [start('ana'), say('hi'), stop()], [scene('child', [say('more'), stop()])])");
  assert.equal(gaps(a).length, 0);
  assert.equal(Object.keys(a.sceneWarnings || {}).length, 0);
});

test('a child scene whose own steps call start() is flagged with its scene path', () => {
  const { a } = analyze("scene('Ana creates', [start('ana'), stop()], [scene('Kim claims', [start('kim'), stop()])])");
  const g = gaps(a);
  assert.equal(g.length, 1);
  assert.match(g[0], /W::Ana creates > Kim claims/);
  assert.match(g[0], /non-root|below the root/);
});

test('a grandchild is flagged too, and only the scene that calls start() is named', () => {
  const { a } = analyze("scene('r', [start('a'), stop()], [scene('c', [say('x'), stop()], [scene('g', [start('b'), stop()])])])");
  const g = gaps(a);
  assert.equal(g.length, 1);
  assert.match(g[0], /r > c > g/);
});

test('a root scene with more than one start() is flagged', () => {
  const { a } = analyze("scene('two', [start('a'), start('b'), stop()])");
  const g = gaps(a);
  assert.equal(g.length, 1);
  assert.match(g[0], /W::two/);
  assert.match(g[0], /2 start\(\)/);
});

test('a child with two start() calls is one problem naming both faults, not two sims of it', () => {
  const { a } = analyze("scene('r', [start('a'), stop()], [scene('c', [start('b'), start('c'), stop()])])");
  assert.equal(gaps(a).length, 2); // below the root; more than one
});

test('the problem is keyed by scene id so the review UI can show it on the scene', () => {
  const { S, def, a } = analyze("scene('r', [start('a'), stop()], [scene('c', [start('b'), stop()])])");
  const c = S.nodes(def).find((n) => n.title === 'c');
  assert.equal(a.sceneWarnings[c.id].length, 1);
  assert.match(a.sceneWarnings[c.id][0], /start\(\)/);
});

test('rehearsal check exits 1 and prints the gap', () => {
  const p = sim("scene('r', [start('a'), stop()], [scene('c', [start('b'), stop()])])");
  const r = spawnSync(process.execPath, [BIN, 'check', p], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /W::r > c/);
});
