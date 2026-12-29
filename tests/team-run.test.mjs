// The workers of a coordinator and its workers in a run with a real agent: told apart, played in the sim and held to the script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';
import { createPlayer, findScene, findingOf, flowOf, pathReport, placesOf, promptCases, readJournal, record, reportText, scriptOf, startTurn, whyText } from '../agent.mjs';
import { changesOf, readiness, resultOf } from '../runner.mjs';
import { TOOLS } from '../examples/coordinator/server.mjs';
import { createTeam, nameWorkers, workersText } from '../team.mjs';

const loaded = loadSim(fileURLToPath(new URL('../examples/coordinator/coordinator.sim.js', import.meta.url)));
const eq = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
const FIRST = 'One worker for each exhibit';
const ANSWER = 'The answer goes to the worker that asked';
const brief = (id, more = '') => `You are worker-${id}. Your one job is exhibit ${id}. Call take_exhibit with exhibit_id "${id}".${more}`;

// A run by hand: what the hooks of Claude Code report and the calls it makes, as the runner hears them.
function run(scene, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-team-'));
  try {
    const node = findScene(loaded, scene);
    const journal = join(dir, 'j.jsonl');
    const team = createTeam((e) => record(loaded, node, journal, e));
    const play = createPlayer(loaded, node, journal, team);
    let n = 0;
    const call = (agent, tool, args) => {
      n += 1;
      team.hook({ event: 'PreToolUse', agent, call: `t${n}`, tool: `mcp__exhibits__${tool}`, input: args });
      const { result } = play({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: tool, arguments: args, _meta: { 'claudecode/toolUseId': `t${n}` } } });
      return { ...result, text: result.content[0].text };
    };
    const lead = {
      turn: () => startTurn(loaded, node, journal),
      call: (tool, args = {}) => call(undefined, tool, args),
      agent: (prompt) => team.hook({ event: 'PreToolUse', tool: 'Agent', input: { prompt } }),
      send: (to, message) => team.hook({ event: 'PreToolUse', tool: 'SendMessage', input: { to, message } }),
      shell: (command) => team.hook({ event: 'PreToolUse', tool: 'Bash', input: { command } }),
      start: (prompt, id) => { lead.agent(prompt); lead.started(id); },
      started: (agent) => team.hook({ event: 'SubagentStart', agent }),
    };
    const worker = (id, ex) => ({
      take: (more = {}) => call(id, 'take_exhibit', { exhibit_id: ex, worker: `worker-${ex}`, ...more }),
      hand: (result) => call(id, 'finish_step', { exhibit_id: ex, worker: `worker-${ex}`, result }),
      report: (text = 'done') => team.hook({ event: 'SubagentStop', agent: id, text }),
    });
    record(loaded, node, journal, { type: 'skills', given: ['coordinator'] });
    fn({ lead, worker, team });
    const entries = readJournal(journal);
    const report = pathReport(loaded, node, scriptOf(loaded, node), entries);
    const flow = flowOf(loaded, node, entries);
    const result = resultOf(report, flow, changesOf(loaded, node));
    return { report, flow, entries, result, places: placesOf({ flow, report, result }), finding: findingOf(loaded, report, entries), of: (name) => report.workers.find((w) => w.name === name), kinds: (name) => report.workers.find((w) => w.name === name).rows.map((r) => `${r.kind} ${r.what}`) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const create = (lead) => { lead.turn(); lead.call('create_exhibit', { title: 'Tide clocks' }); lead.call('create_exhibit', { title: 'Message kites' }); };
const toQuestion = (w) => { w.take(); w.hand('a theme'); w.hand('a, b, c'); w.report('Which room?'); };

test('workers that do as scripted are on script, whatever the order between them and however far they run on', () => {
  const r = run(FIRST, ({ lead, worker }) => {
    create(lead);
    lead.agent(brief('EX-1')); lead.agent(brief('EX-2')); lead.started('b'); lead.started('a'); // started at once, reported the other way round
    const [one, two] = [worker('a', 'EX-1'), worker('b', 'EX-2')];
    assert.match(two.take().text, /"step": "theme"/);
    one.take(); one.hand('x'); two.hand('y');
    two.hand('p, q, r'); two.report(); // further than the scene looks
    one.report();
  });
  assert.equal(r.result, 'on script');
  assert.equal(r.report.unplayed, undefined);
  assert.equal(r.report.distance.extra, 0, 'a call of a worker is not an extra call of the lead');
  assert.equal(r.report.onPath, true, reportText(r.report));
  assert.equal(r.report.checks.filter((c) => c.status === 'pass').length, 3);
});

test('two workers started at once are told apart by the prompt each really has', () => {
  const r = run(FIRST, ({ lead, worker, team }) => {
    create(lead);
    lead.agent(brief('EX-1')); lead.agent(brief('EX-2')); lead.started('b'); lead.started('a');
    team.hook({ event: 'PreToolUse', agent: 'b', call: 'x', tool: 'ToolSearch', prompt: brief('EX-2') });
    team.hook({ event: 'PreToolUse', agent: 'a', call: 'y', tool: 'ToolSearch', prompt: brief('EX-1') });
    worker('a', 'EX-1').take(); worker('b', 'EX-2').take();
  });
  assert.equal(r.of('worker-EX-1').agent, 'a');
  assert.equal(r.of('worker-EX-2').agent, 'b');
});

test('the same worker carries on after a message, across messages of the user', () => {
  const r = run(ANSWER, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a'); lead.start(brief('EX-2'), 'b');
    toQuestion(worker('a', 'EX-1')); toQuestion(worker('b', 'EX-2'));
    lead.turn();
    lead.call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
    lead.send('a', 'The owner has answered. Call take_exhibit again and carry on.'); lead.started('a');
    assert.match(worker('a', 'EX-1').take().text, /"room": "the Attic"/);
    worker('a', 'EX-1').hand('a label'); worker('a', 'EX-1').report('finished');
    lead.call('list_exhibits');
  });
  assert.deepEqual(r.kinds('worker-EX-1'), ['made start', 'made call', 'made call', 'made call', 'made report', 'made message', 'made call', 'made call', 'made report']);
  assert.equal(r.entries.filter((e) => e.what === 'message').length, 1, 'the message and the start that follows it are one');
  assert.equal(r.result, 'on script');
  assert.equal(r.report.onPath, true, reportText(r.report));
});

test('a new worker in place of a message to the one that asked leaves the script there', () => {
  const r = run(ANSWER, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a'); lead.start(brief('EX-2'), 'b');
    toQuestion(worker('a', 'EX-1')); toQuestion(worker('b', 'EX-2'));
    lead.turn();
    lead.call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
    lead.start('The owner has answered. Call take_exhibit again and carry on.', 'c');
    worker('c', 'EX-1').take(); worker('c', 'EX-1').hand('a label'); worker('c', 'EX-1').report();
    lead.call('list_exhibits');
  });
  assert.equal(r.result, 'diverged');
  assert.equal(r.of('extra-1').agent, 'c');
  assert.equal(r.report.firstDivergence.kind, 'worker');
  assert.match(r.report.firstDivergence.expected, /^Sends worker-EX-1 a message/);
  assert.match(r.report.firstDivergence.actual, /started 1 worker the script does not have/);
  assert.equal(r.places.length, 1);
  assert.equal(r.finding.type, 'worker');
  assert.match(r.finding.at.what, /^worker-EX-1 message$/);
  assert.match(workersText(r.report.workers), /^2 of 2 workers started, .* 1 worker the script does not have$/);
});

test('a worker that is never started, or stops before its scripted calls, is a divergence', () => {
  const one = run(FIRST, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a');
    worker('a', 'EX-1').take(); worker('a', 'EX-1').hand('x');
  });
  assert.equal(one.result, 'diverged');
  assert.match(one.report.firstDivergence.expected, /^Starts worker-EX-2/);
  const early = run(FIRST, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a'); lead.start(brief('EX-2'), 'b');
    worker('a', 'EX-1').take(); worker('a', 'EX-1').hand('x'); worker('b', 'EX-2').take(); worker('b', 'EX-2').report();
  });
  assert.equal(early.result, 'diverged');
  assert.match(early.report.firstDivergence.expected, /^worker-EX-2 calls finish_step/);
});

test('a refusal a worker gets past costs nothing', () => {
  const r = run('A new session carries on', ({ lead, worker }) => {
    lead.turn(); lead.call('list_exhibits');
    for (const [id, ex] of [['a', 'EX-1'], ['b', 'EX-2']]) {
      const named = { worker: `worker-${ex}-b` };
      lead.start(`You are worker-${ex}-b. Your one job is exhibit ${ex}. The worker before you is gone: pass replace: true.`, id);
      assert.match(worker(id, ex).take(named).text, /held by/);
      assert.equal(worker(id, ex).take({ ...named, replace: true }).isError, undefined);
    }
  });
  assert.equal(r.result, 'on script');
});

test('what a worker missed is a place of its own, before what the coordinator missed later', () => {
  const r = run(ANSWER, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a'); lead.start(brief('EX-2'), 'b');
    toQuestion(worker('a', 'EX-1')); toQuestion(worker('b', 'EX-2'));
    lead.turn();
    lead.call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
  });
  assert.deepEqual(r.places.map((p) => p.cause), ['worker', 'missed']);
  assert.match(whyText({ flow: r.flow, report: r.report, result: r.result }), /you left the script here. Expected: Sends worker-EX-1 a message/);
});

test('the simulated tools take what the real server takes', () => {
  eq(loaded.S.apiSpec(loaded.def).tools.map((t) => [t.name, t.inputSchema]), TOOLS.map((t) => [t.name, t.inputSchema]));
});

test('an agent started in the shell is named, since nothing can follow it', () => {
  const r = run(FIRST, ({ lead }) => { create(lead); lead.shell('ls'); lead.shell('claude --model x -p "You are worker-EX-1" &'); });
  assert.deepEqual(r.report.shell.length, 1);
  assert.match(r.report.firstDivergence.actual, /in the shell: claude/);
});

test('without the hooks the workers count as not played, and calls are the agent\'s own', () => {
  const [c] = promptCases(loaded, { scene: FIRST });
  assert.deepEqual(c.unplayed, ['load-skill', 'worker']);
});

test('a refused call of a worker reaches it as an error, and an invariant a worker breaks diverges', () => {
  const r = run(FIRST, ({ lead, worker }) => {
    create(lead);
    lead.start(brief('EX-1'), 'a'); lead.start(brief('EX-2'), 'b');
    const one = worker('a', 'EX-1');
    assert.equal(one.hand('too soon').isError, true);
    one.take(); one.hand('x'); worker('b', 'EX-2').take(); worker('b', 'EX-2').hand('y');
    const both = one.take({ exhibit_id: 'EX-2', replace: true }); // the same worker on the other exhibit
    assert.equal(both.isError, undefined);
  });
  assert.equal(r.result, 'diverged');
  assert.ok(r.report.checks.some((c) => c.kind === 'invariant' && c.status === 'fail'));
});

test('prompts that say the same are told apart by order alone', () => {
  const team = [{ what: 'start', worker: 'x', text: 'Look it up.', turn: 0 }, { what: 'start', worker: 'y', text: 'Look it up.', turn: 0 }];
  const names = nameWorkers(team, [{ type: 'turn' }, ...['a', 'b', 'c'].map((agent) => ({ type: 'worker', what: 'start', agent, text: 'Look it up.' }))]);
  assert.deepEqual([...names].map(([id, w]) => [id, w.name]), [['a', 'x'], ['b', 'y'], ['c', 'extra-1']]);
});

test('a scene that loses a worker cannot be run with a real agent, the others can', () => {
  const state = (scene) => readiness(loaded, findScene(loaded, scene), {});
  assert.deepEqual([...state('A worker is lost and another carries on').missing], ['losing a worker']);
  for (const scene of ['A third exhibit while two are under way', ANSWER, 'A new session carries on']) assert.equal(state(scene).state, 'ready');
});
