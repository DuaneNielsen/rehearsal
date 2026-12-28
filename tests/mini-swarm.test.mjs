// examples/mini-swarm: a board of cards, one holder each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIM = join(ROOT, 'examples/mini-swarm/mini-swarm.sim.js');
const { S, def } = loadSim(SIM);
// Calls from the start of the two-card world, with no script: what each agent was answered, and the state after.
function play(calls) {
  const root = S.nodes(def).find((n) => n.world === 'Two cards are open' && !n.pathKey.includes(' > '));
  const steps = [S.steps.start('t', { agent: 'a' }), ...calls.map(([tool, args, agent]) => S.steps.meanwhile('call', (w) => w.call(tool, args || {}, agent || 'a')))];
  return JSON.parse(JSON.stringify(S.run(def, root.id, 0, steps).state));
}

test('every scene passes and nothing is left out', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'check', SIM], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /## Gaps \(0\)/);
});

test('two agents never get the same card, and only the holder can change it', () => {
  const s = play([['take', {}, 'a'], ['take', {}, 'b'], ['take', {}, 'c']]);
  assert.deepEqual(s.cards.map((c) => c.holder), ['a', 'b']);
  const after = play([['take', {}, 'a'], ['finish', { id: 'c1', result: 'x' }, 'b'], ['release', { id: 'c1', why: 'x' }, 'b'], ['finish', { id: 'c1', result: ' ' }, 'a']]);
  assert.deepEqual([after.cards[0].status, after.cards[0].holder], ['taken', 'a']);
});

test('a released card is not handed out again, and a follow-up is', () => {
  const s = play([['take'], ['release', { id: 'c1', why: 'no access' }], ['take'], ['finish', { id: 'c2', result: 'done', follow_ups: ['Next', ' '] }], ['take']]);
  assert.deepEqual(s.cards.map((c) => c.status), ['blocked', 'done', 'taken']);
  assert.equal(s.cards[2].goal, 'Next');
});
