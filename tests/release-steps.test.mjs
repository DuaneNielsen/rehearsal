// examples/release-steps: a fixed procedure handed out one step at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIM = join(ROOT, 'examples/release-steps/release-steps.sim.js');
const { S, def } = loadSim(SIM);
const FRESH = 'Version 5.0 is live, a feature and a fix are waiting';
const root = (world) => S.nodes(def).find((n) => n.world === world && n.pathKey.split(' > ').length === 1);
// Calls from the start of a world, with no script: what each one answered, and the state after them.
function play(calls, world = FRESH) {
  const r = S.run(def, root(world).id, 0, [S.steps.start('t', { agent: 'dev' }), ...calls.map(([tool, args]) => S.steps.call(tool, args))]);
  return JSON.parse(JSON.stringify({ said: r.events.filter((e) => e.type === 'tool').map((e) => (e.error ? { error: e.error } : e.result)), state: r.state }));
}
const NAMED = [['start_release'], ['next_step', { answers: { kind: 'minor' } }]];
const BUILT = [...NAMED, ['next_step', { answers: { notes: '- New.' } }], ['build_release', { version: '5.1' }], ['next_step']];

test('every scene passes and nothing is left out', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'check', SIM], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /## Gaps \(0\)/);
});

test('the version follows from the kind when it is left out, and a bad answer leaves the release where it is', () => {
  assert.equal(play(NAMED).state.release.version, '5.1');
  assert.equal(play([['start_release'], ['next_step', { answers: { kind: 'major' } }]]).state.release.version, '6.0');
  for (const [answers, why] of [[{ kind: 'huge' }, /minor or major/], [{ kind: 'minor', version: 'five' }, /two numbers/], [{ kind: 'minor', version: '5.0' }, /already published/], [{ name: 'x' }, /no answer called name/]]) {
    const { said, state } = play([['start_release'], ['next_step', { answers }]]);
    assert.match(said[1].not_yet, why);
    assert.equal(said[1].step, '1 of 5: Name the release');
    assert.equal(state.release.at, 0);
  }
});

test('next_step with no answers says where the release is, as often as it is asked', () => {
  const { said } = play([['start_release'], ['next_step'], ['next_step'], ['start_release']]);
  assert.deepEqual(said[1], said[0]);
  assert.deepEqual(said[2], said[0]);
  assert.match(said[3].note, /already open/);
  assert.equal(said[3].step, said[0].step);
});

test('nothing gets out of order: not without a release, not early, not another version', () => {
  assert.match(play([['next_step']]).said[0].error, /Call start_release/);
  assert.match(play([['publish_release', { version: '5.1' }]]).said[0].error, /none is open/);
  assert.match(play([...NAMED, ['build_release', { version: '5.1' }]]).said[2].error, /belongs to step 3 .* is at step 2 /);
  assert.match(play([...BUILT, ['publish_release', { version: '5.1' }]]).said[5].error, /belongs to step 5 .* is at step 4 /);
  const wrong = play([...BUILT, ['next_step', { answers: { decision: 'publish' } }], ['publish_release', { version: '5.2' }], ['next_step']]);
  assert.match(wrong.said[6].error, /the open release is 5.1, not 5.2/);
  assert.equal(wrong.said[7].not_yet, '5.1 is not published');
  assert.equal(wrong.state.live, '5.0');
});

test('a finished release makes room for the next one, which counts on from it', () => {
  const { said, state } = play([...BUILT, ['next_step', { answers: { decision: 'publish' } }], ['publish_release', { version: '5.1' }], ['next_step'], ['start_release']]);
  assert.deepEqual(said[7], { release: '5.1', step: 'finished', result: '5.1 is live.' });
  assert.equal(said[8].answers.version.suggested, '5.2');
  assert.equal(state.live, '5.1');
});
