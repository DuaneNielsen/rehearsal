// A coordinator and its workers in the engine (startWorker, workerCall, workerReport, messageWorker, loseWorker) and the example that uses it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadSim } from '../build.mjs';
import { createExhibits, STEPS, TOOLS } from '../examples/coordinator/server.mjs';

const EXAMPLE = new URL('../examples/coordinator/', import.meta.url).pathname;
// Values from a sim belong to another realm, so they are compared as plain copies.
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
const HARNESSES = ['claude-code', 'codex', 'gemini-cli', 'antigravity', 'copilot'];

function sim(steps, harness = 'claude-code') {
  const dir = mkdtempSync(join(tmpdir(), 'team-sim-'));
  try {
    const path = join(dir, 't.sim.js');
    writeFileSync(path, `const { start, user, say, stop, call, startWorker, workerCall, workerReport, messageWorker, loseWorker, expect } = AgentSim.steps;
AgentSim.define({ name: 'T', server: 'srv', harness: '${harness}', requirements: { A: 'a' }, worlds: { W: () => ({ by: [] }) },
  tools: { t: { implements: ['A'], doc: 'd', example: {}, run(s, a, ctx) { if (a.bad) throw new Error('no'); s.by.push([ctx.agent, a.n]); return { n: (a.n || 0) + 1 }; } } },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { agent: 'lead' }), ${steps}])] } });`);
    const { S, def } = loadSim(path);
    const node = S.nodes(def)[0];
    const r = S.run(def, node.id);
    return { S, def, r, hash: S.traceHash(r), workers: r.events.filter((e) => e.type === 'worker') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a worker calls the server as itself and stays out of the context of the coordinator until it reports', () => {
  const { r, workers } = sim("startWorker('w', 'do it'), stop(), workerCall('w', 't', { n: 1 }), workerCall('w', 't', (last) => ({ n: last.n })), workerReport('w', 'done')");
  same(r.state.by, [['w', 1], ['w', 2]]);
  const [started, one, , report] = workers;
  assert.deepEqual(JSON.parse(started.parts[0].text), { name: 'Agent', input: { description: 'w', subagent_type: 'general-purpose', prompt: 'do it' } });
  same([one.parts, one.tokens, one.result, one.reqs], [[], 0, { n: 2 }, ['A']]);
  same([report.wakes, report.parts[0].text], [true, 'done']);
  assert.equal(r.idle, false, 'the report woke the idle coordinator');
});

test('a report while the coordinator is mid-turn wakes nothing', () => {
  assert.equal(sim("startWorker('w', 'p'), workerReport('w', 'done')").workers[1].wakes, false);
});

test('a worker that reported is idle until it gets a message', () => {
  const { r, workers } = sim("startWorker('w', 'p'), workerReport('w', 'a question'), workerCall('w', 't', { n: 1 }), messageWorker('w', 'the answer'), workerCall('w', 't', { n: 2 })");
  assert.match(workers[2].error, /messageWorker comes first/);
  assert.deepEqual(JSON.parse(workers[3].parts[0].text), { name: 'SendMessage', input: { to: 'agent-1', message: 'the answer' } });
  same(r.state.by, [['w', 2]], 'the refused call never reached the server');
});

test('a lost worker does nothing more, and a new session loses every worker', () => {
  const lost = sim("startWorker('w', 'p'), loseWorker('w'), workerCall('w', 't'), messageWorker('w', 'x'), workerReport('w', 'x'), startWorker('w', 'p'), startWorker('w-b', 'p'), workerCall('w-b', 't', { n: 1 })");
  same(lost.workers.map((e) => Boolean(e.error)), [false, false, true, true, true, true, false, false]);
  same(lost.r.state.by, [['w-b', 1]]);
  assert.match(sim("startWorker('w', 'p'), start('s2'), workerCall('w', 't')").workers[1].error, /is gone/);
});

test('mistakes are named: no such worker, started twice, a refused call', () => {
  const { workers } = sim("workerCall('x', 't'), startWorker('w', 'p'), startWorker('w', 'p'), workerCall('w', 't', { bad: true })");
  assert.match(workers[0].error, /no worker x/);
  assert.match(workers[2].error, /started already/);
  assert.equal(workers[3].error, 'no');
});

test('every harness plays the same steps, and says what is not known about it', () => {
  const steps = "startWorker('w', 'p'), stop(), workerReport('w', 'q'), messageWorker('w', 'a'), workerCall('w', 't', { n: 1 })";
  const hashes = new Set();
  for (const harness of HARNESSES) {
    const { r, workers, hash } = sim(steps, harness);
    hashes.add(hash);
    same(r.state.by, [['w', 1]], harness);
    assert.ok(workers.every((e) => !e.error), harness);
    assert.equal(workers[1].wakes || Boolean((workers[1].caveats || []).length), true, `${harness}: a report that does not wake the coordinator says why`);
    for (const e of [workers[0], workers[2]]) assert.ok(e.call || (e.caveats || []).length, `${harness}: ${e.what} names the call or says it is unknown`);
  }
  assert.equal(hashes.size, HARNESSES.length);
});

test('the example replays without gaps under every harness', () => {
  const { S, def } = loadSim(join(EXAMPLE, 'coordinator.sim.js'));
  const a = S.analyze(def);
  same(a.problems, []);
  assert.ok(Object.values(a.rows).every((row) => row.state === 'holds'), JSON.stringify(a.rows.map((x) => [x.id, x.state])));
  for (const harness of HARNESSES) for (const n of S.nodes(def)) assert.ok(S.run(def, n.id, undefined, undefined, { harness }).checks.every((c) => c.pass), `${harness}: ${n.title}`);
});

test('the example answers as the real server does, with the same skill and the same tool texts', () => {
  const { def } = loadSim(join(EXAMPLE, 'coordinator.sim.js'));
  const dir = mkdtempSync(join(tmpdir(), 'team-real-'));
  try {
    const real = createExhibits(join(dir, 'x.jsonl'));
    const state = def.worlds['No exhibits yet']();
    const both = (tool, args = {}) => {
      const run = (fn) => { try { return JSON.parse(JSON.stringify(fn())); } catch (err) { return `refused: ${err.message}`; } };
      const [a, b] = [run(() => real(tool, args)), run(() => def.tools[tool].run(state, args, {}))];
      assert.deepEqual(b, a, `${tool} ${JSON.stringify(args)}`);
      return a;
    };
    const w = { exhibit_id: 'EX-1', worker: 'w' };
    both('create_exhibit', { title: 'Kites' });
    both('create_exhibit', { title: 'kites' });
    both('finish_step', { ...w, result: 'early' });
    both('take_exhibit', w);
    both('take_exhibit', { ...w, worker: 'v' });
    both('answer_question', { exhibit_id: 'EX-1', answer: 'early' });
    both('finish_step', { ...w, result: 'one' });
    both('take_exhibit', { ...w, worker: 'v', replace: true });
    both('finish_step', { ...w, result: 'late' });
    both('finish_step', { ...w, worker: 'v', result: 'two' });
    both('finish_step', { ...w, worker: 'v', result: 'the Attic' });
    both('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
    both('take_exhibit', { ...w, worker: 'v' });
    assert.equal(both('finish_step', { ...w, worker: 'v', result: 'label' }).state, 'finished');
    both('finish_step', { ...w, worker: 'v', result: 'more' });
    both('take_exhibit', { exhibit_id: 'EX-9', worker: 'v' });
    both('list_exhibits');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  same(Object.entries(def.tools).map(([name, t]) => [name, t.doc]), TOOLS.map((t) => [t.name, t.description]));
  assert.equal(STEPS.length, 4);
  const [, head, body] = readFileSync(join(EXAMPLE, 'skills/coordinator/SKILL.md'), 'utf8').split(/^---$/m);
  assert.equal(def.skills.coordinator.body, body.trim());
  assert.ok(head.includes(def.skills.coordinator.summary));
});
