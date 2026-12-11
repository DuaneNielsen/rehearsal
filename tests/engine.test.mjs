import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-eng-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// Tiny sim builder. Every part can be overridden; the defaults are a clean sim.
function simSource(o = {}) {
  const reqs = o.reqs || "{ A: 'a' }";
  const tools = o.tools || "{ t: { implements: ['A'], doc: 'd', run() { return 1; } } }";
  const scenes = o.scenes || "[scene('leaf', [start('s'), call('t'), expect('A', 'ok', () => true), stop()])]";
  return `const { start, user, call, say, stop, meanwhile, expect, note, goto } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: ${reqs},
  worlds: { W: () => ({ n: 0 }) }, tools: ${tools}, ${o.extra || ''}
  scenes: { W: ${scenes} } });`;
}
function load(src) {
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  return loadSim(p);
}
const problemsOf = (o) => { const { S, def } = load(simSource(o)); return S.analyze(def).problems; };

test('check: a clean sim has no problems', () => {
  const { S, def } = load(simSource());
  const a = S.analyze(def);
  assert.deepEqual([...a.problems], []);
  assert.equal(a.rows[0].state, 'holds');
});

const REFUSALS = [
  ['requirement nothing implements', { reqs: "{ A: 'a', B: 'b' }" }, /requirement B: no tool, hook, skill or event implements it/],
  ['requirement no scene tests', { reqs: "{ A: 'a', B: 'b' }", tools: "{ t: { implements: ['A', 'B'], doc: 'd', run() {} } }" }, /requirement B: no scenario tests it/],
  ['tool citing no id', { tools: "{ t: { implements: ['A'], doc: 'd', run() {} }, u: { doc: 'd', run() {} } }" }, /tool u cites no requirement/],
  ['hook citing unknown id', { extra: "hooks: { Stop: { implements: ['NOPE'], run() {} } }," }, /hook Stop cites unknown requirement NOPE/],
  ['check citing unknown id', { scenes: "[scene('leaf', [start('s'), expect('NOPE', 'x', () => true), stop()])]" }, /a check in "leaf" cites unknown requirement NOPE/],
  ['leaf checking nothing', { scenes: "[scene('leaf', [start('s'), call('t'), stop()])]" }, /leaf "leaf" checks no requirement/],
  ['leaf not ending idle', { scenes: "[scene('leaf', [start('s'), call('t'), expect('A', 'ok', () => true)])]" }, /leaf "leaf" does not end with the agent idle/],
  ['branch repeating its sibling', { scenes: "[scene('p', [start('s')], [scene('c1', [call('t'), expect('A', 'ok', () => true), stop()]), scene('c2', [call('t'), expect('A', 'ok', () => true), stop()])])]" }, /"c2" repeats the steps of its sibling "c1"/],
];
for (const [name, o, re] of REFUSALS) {
  test(`check refuses: ${name}`, () => {
    const problems = problemsOf(o);
    assert.ok(problems.some((p) => re.test(p)), `no problem matching ${re} in ${JSON.stringify(problems)}`);
  });
}

test('engine: a failing invariant is reported on the event that broke it', () => {
  const { S, def } = load(simSource({ extra: "invariants: [{ tests: 'A', label: 'never calls', check: (ev) => (ev.type === 'tool' ? false : undefined) }]," }));
  const r = S.run(def, S.nodes(def)[0].id);
  assert.ok(r.checks.some((c) => c.kind === 'invariant' && !c.pass && c.label === 'never calls'));
  assert.ok(r.events.some((e) => e.type === 'expect' && !e.pass && /Invariant broken: never calls/.test(e.label)));
  assert.equal(S.analyze(def).rows[0].state, 'broken');
});

test('engine: goto, meanwhile, note and expect steps', () => {
  const scenes = `[scene('a', [start('s'), note('hello note'),
      meanwhile('other agent bumps', (w) => { w.state.n += 5; w.call('t', {}, 'ops'); }),
      expect('A', 'world changed', (s) => s.n === 5),
      expect('A', 'throwing check fails', () => { throw new Error('boom'); }),
      stop()]),
    scene('b', [goto('a', 'back to a')]), scene('c', [goto('nowhere')])]`;
  const { S, def } = load(simSource({ scenes }));
  const [a, b, c] = S.nodes(def);
  const ra = S.run(def, a.id);
  assert.ok(ra.events.some((e) => e.type === 'note' && e.text === 'hello note'));
  const w = ra.events.find((e) => e.type === 'world');
  assert.equal(w.log[0].tool, 't');
  assert.equal(w.error, null);
  const ex = ra.events.filter((e) => e.type === 'expect');
  assert.deepEqual([...ex.map((e) => e.pass)], [true, false]);
  assert.equal(ex[1].error, 'boom');
  const gb = S.run(def, b.id).events.find((e) => e.type === 'goto');
  assert.equal(gb.target, a.id);
  assert.equal(gb.missing, false);
  const gc = S.run(def, c.id).events.find((e) => e.type === 'goto');
  assert.equal(gc.missing, true);
  assert.ok(S.analyze(def).problems.some((p) => /unknown target "nowhere"/.test(p)));
});

test('--text prints the transcript with checks, notes and world changes', () => {
  const scenes = "[scene('only', [start('s'), note('a note'), meanwhile('bump', (w) => w.call('t', {}, 'ops')), call('t'), expect('A', 'ok', () => true), stop()])]";
  const { path } = load(simSource({ scenes }));
  const r = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), path, '--text'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const re of [/=== only ===/, /# a note/, /~ bump/, /PASS A: ok/, /## Scenario tree/, /## Gaps \(0\)/]) assert.match(r.stdout, re);
});

test('examples/mini-mail/mini-mail.sim.js replays: every scene passes and no gaps', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'));
  const a = S.analyze(def);
  assert.deepEqual([...a.problems], []);
  const ns = S.nodes(def);
  assert.ok(ns.length >= 5);
  for (const n of ns) assert.equal(a.status[n.id], 'pass', n.title);
  for (const n of ns.filter((x) => x.leaf)) {
    const r = S.run(def, n.id);
    assert.ok(r.checks.every((c) => c.pass), n.title);
  }
});

// One row per adapter in AgentSim.harnesses. Adding an adapter fails the coverage test until it has a row.
const ADAPTERS = {
  'claude-code': { wakes: true, stopBlock: /Stop hook feedback:\nB!/ },
  codex: { wakes: false, stopBlock: /^B!$/ },
  'gemini-cli': { wakes: false, stopBlock: /AfterAgent hook feedback:\nB!/ },
  // Antigravity: Stop returns only decision + reason, so `show` reaches nobody (stopShowUser false).
  antigravity: { wakes: false, stopBlock: /Stop hook, decision "continue"\]\nB!/, stopShowUser: false },
  copilot: { wakes: false, stopBlock: /agentStop hook \(decision: block\):\nB!/ },
};
test('every harness adapter is in the table', () => {
  const { S } = load(simSource());
  assert.deepEqual(Object.keys(S.harnesses).sort(), Object.keys(ADAPTERS).sort());
});
for (const [id, want] of Object.entries(ADAPTERS)) {
  test(`adapter ${id}: hook outputs and push`, () => {
    const { S } = load(simSource());
    const h = S.harnesses[id];
    const ctx = h.hook('SessionStart', { context: 'C!', show: 'S!' });
    assert.match(ctx.agent, /C!/);
    assert.equal(ctx.user, 'S!');
    assert.equal(ctx.continues, false);
    const blk = h.hook('Stop', { block: 'B!' });
    assert.match(blk.agent, want.stopBlock);
    assert.equal(blk.continues, true);
    const show = h.hook('Stop', { show: 'S!' });
    assert.equal(show.user, want.stopShowUser === false ? null : 'S!');
    assert.equal(show.agent, null);
    assert.equal(show.continues, false);
    const p = h.push('x', 'ev', 'hi');
    assert.equal(p.wakes, want.wakes);
    assert.equal(Boolean(p.agent), want.wakes);
    assert.equal(Boolean(p.warn), !want.wakes);
  });
}

test('examples/elicitation replays: form, decline and URL scenes pass', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/elicitation/elicitation.sim.js'));
  const a = S.analyze(def);
  for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', n.title);
  const ev = (title) => {
    const n = S.nodes(def).find((x) => x.title === title);
    return S.run(def, n.id).events.find((e) => e.type === 'elicit');
  };
  const form = ev('User answers the form');
  assert.equal(form.action, 'accept');
  assert.equal(form.wire.inputRequired.resultType, 'input_required');
  assert.equal(form.wire.inputRequired.inputRequests.ask.method, 'elicitation/create');
  assert.equal(form.wire.retry.requestState, form.wire.inputRequired.requestState);
  assert.equal(form.problems.length, 0);
  // the agent sees the tool call and result, not the form
  assert.equal(form.parts.map((p) => p.role).join('|'), 'assistant · tool_use|user · tool_result');
  const url = ev('Sign-in goes through a URL');
  assert.equal(url.host, 'idp.example.com');
  assert.equal(url.wire.inputRequired.inputRequests.ask.params.mode, 'url');
});

test('elicitation validation: secrets in form mode, nested schema, bad answers, undeclared mode', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/elicitation/elicitation.sim.js'));
  const n = S.nodes(def).find((x) => x.title === 'User declines');
  const run = (request, answer) => S.run(def, n.id, undefined, [S.steps.elicit('deploy', {}, request, answer)]).events.filter((e) => e.type === 'elicit').pop();
  const form = (properties, extra) => ({ message: 'm', requestedSchema: { type: 'object', properties, ...extra } });
  assert.match(run(form({ password: { type: 'string' } }), { action: 'cancel' }).problems.join(), /secret/);
  assert.match(run(form({ o: { type: 'object' } }), { action: 'cancel' }).problems.join(), /flat primitive/);
  assert.match(run(form({ e: { type: 'string', format: 'phone' } }), { action: 'cancel' }).problems.join(), /format/);
  assert.match(run(form({ env: { type: 'string', enum: ['a'] } }, { required: ['env'] }), { action: 'accept', content: { env: 'b' } }).problems.join(), /does not fit/);
  assert.match(run({ mode: 'url', url: 'nope', message: 'm' }, { action: 'accept' }).problems.join(), /valid http/);
  assert.match(run(form({ env: { type: 'string' } }), { action: 'decline', content: { env: 'x' } }).problems.join(), /no content/);
  assert.match(run(form({ env: { type: 'string' } }), { action: 'maybe' }).problems.join(), /action must be/);
  const cc = S.harnesses['claude-code'];
  const saved = cc.support.mcp.ELICITATION;
  cc.support.mcp.ELICITATION = { parts: { form: { status: 'yes', source: null }, url: { status: 'no', source: null } } };
  try {
    assert.match(run({ mode: 'url', url: 'https://a.example/x', message: 'm' }, { action: 'accept' }).warn, /does not declare url-mode/);
  } finally {
    cc.support.mcp.ELICITATION = saved;
  }
});
