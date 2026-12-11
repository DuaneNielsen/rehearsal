// `rehearsal check` times each scene's replay and notes the slow ones, without failing (#11051).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let dir;
let sim;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'rehearsal-slow-'));
  sim = join(dir, 'slow.sim.js');
  // The Slow world's factory busy-waits 80 ms every time a scene replays in it.
  writeFileSync(sim, `const { start, say, stop, expect } = AgentSim.steps;
const spin = (ms) => { const t = Date.now(); while (Date.now() - t < ms) {} };
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  worlds: { Slow: () => { spin(80); return {}; }, Fast: () => ({}) },
  scenes: {
    Slow: [AgentSim.scene('sluggish', [start('s'), say('hi'), expect('A', 'holds', () => true), stop()])],
    Fast: [AgentSim.scene('quick', [start('s'), say('hi'), expect('A', 'holds', () => true), stop()])],
  } });`, 'utf8');
});
after(() => { rmSync(dir, { recursive: true, force: true }); });

const check = (...flags) => spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'check', sim, ...flags], { encoding: 'utf8' });

test('a scene over the --slow-ms budget is noted, not failed, and the total is printed', () => {
  const r = check('--slow-ms', '40');
  assert.equal(r.status, check('--slow-ms', '100000').status, 'slow notes must not change the exit code');
  assert.match(r.stdout, /## Slow scenes \(1\)/);
  assert.match(r.stdout, /note: "sluggish" replayed in \d+ ms \(budget 40 ms\)/);
  assert.doesNotMatch(r.stdout, /quick" replayed/);
  assert.match(r.stdout, /Replayed 2 scenes in \d+ ms total\./);
});

test('under the default 2000 ms budget nothing is noted, but the total still prints', () => {
  const r = check();
  assert.equal(r.status, check('--slow-ms', '100000').status, 'slow notes must not change the exit code');
  assert.doesNotMatch(r.stdout, /Slow scenes/);
  assert.match(r.stdout, /Replayed 2 scenes in \d+ ms total\./);
});
