import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

const load = (scenes, sim = '') => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-needs-'));
  try {
    const file = join(dir, 'x.sim.js');
    writeFileSync(file, `const { user, say } = AgentSim.steps;
const { scene, act } = AgentSim;
AgentSim.define({ name: 'x', server: 'x', ${sim} requirements: {}, worlds: { W: () => ({}) }, tools: {}, scenes: { W: ${scenes} } });
`);
    return loadSim(file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const step = "[user('hi'), say('ok')]";
const of = (l) => Object.fromEntries(l.S.nodes(l.def).map((n) => [n.title, l.S.needsOf(l.def, n)]));

test('a child inherits what its parents, its act and the sim need, and says where each comes from', () => {
  const n = of(load(`[...act('Ops', [scene('a', ${step}, [scene('b', ${step}, [], { needs: { log: 'A log.' } })], { needs: { repo: 'A repo.' } })], { needs: { team: 'A team.' } })]`, "needs: { clock: 'A clock.' },"));
  assert.deepEqual(JSON.parse(JSON.stringify(n.b)), { specified: true, list: [
    { name: 'clock', text: 'A clock.', from: null, own: false }, { name: 'team', text: 'A team.', from: 'Ops', own: false },
    { name: 'repo', text: 'A repo.', from: 'a', own: false }, { name: 'log', text: 'A log.', from: 'b', own: true }] });
  assert.deepEqual(Array.from(n.a.list, (x) => x.name), ['clock', 'team', 'repo']);
});

test('nothing said is not the same as none, and none adds nothing to what is inherited', () => {
  const n = of(load(`[scene('unsaid', ${step}), scene('none', ${step}, [scene('under none', ${step})], { needs: 'none' }), scene('p', ${step}, [scene('c', ${step}, [], { needs: 'none' })], { needs: { f: 'F.' } })]`));
  assert.deepEqual([n.unsaid.specified, n.none.specified, n['under none'].specified], [false, true, true]);
  assert.equal(n['under none'].list.length, 0);
  assert.equal(n.c.list.length, 1);
});

test('needs of the wrong shape, or one name for two things, are refused', () => {
  for (const bad of ['[]', '{}', "'nothing'", "{ a: '' }", '{ a: 1 }']) assert.throws(() => load(`[scene('a', ${step}, [], { needs: ${bad} })]`), /scene "a": needs is/);
  assert.throws(() => of(load(`[scene('a', ${step}, [scene('b', ${step}, [], { needs: { f: 'Two.' } })], { needs: { f: 'One.' } })]`)), /"f" means two things/);
});

test('writing down what a scene needs does not touch its approval', () => {
  const hashes = (l) => Object.values(l.S.analyze(l.def).hashes);
  assert.deepEqual(hashes(load(`[scene('a', ${step}, [], { needs: { f: 'F.' } })]`)), hashes(load(`[scene('a', ${step})]`)));
});
