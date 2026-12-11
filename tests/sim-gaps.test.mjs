// Opt-in engine options asked for by a large sim (#11008 Stop additionalContext, #11009
// w.call session). The other two (#11006, #11007) are tested beside tools and skills.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-gaps-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-scene sim; `parts` is source text for extra top-level keys, `steps` the scene steps.
function replay({ parts = '', steps, opts }) {
  const src = `const { start, say, stop, call, meanwhile, expect, listResources, loadSkill } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  worlds: { W: () => ({}) },
  ${parts}
  scenes: { W: [AgentSim.scene('leaf', [${steps}])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, opts);
  const of = (type) => r.events.filter((e) => e.type === type);
  return { S, def, r, events: r.events, of, hook: of('hook')[0], turn: of('turn-end')[0] };
}

const CC = { harness: 'claude-code' };
const STOP = (out) => `hooks: { Stop: { implements: ['A'], run: () => (${out}) } },`;
const STEPS = "start('s'), say('done'), stop()";

// ---- Stop additionalContext (#11008) ---------------------------------------------------------

test('Stop additionalContext reaches the agent as a system reminder, without continuing the turn', () => {
  const { hook, turn } = replay({ parts: STOP("{ additionalContext: 'x' }"), steps: STEPS, opts: CC });
  assert.equal(hook.parts.length, 1);
  assert.equal(hook.parts[0].role, 'system');
  assert.match(hook.parts[0].text, /^<system-reminder>\nStop hook additional context: x\n<\/system-reminder>$/);
  assert.equal(turn.continues, false);
  assert.equal(hook.quiet, false);
  assert.equal(hook.raw, 'x');
});

test('Stop additionalContext is flagged undocumented in a caveat, never as confirmed', () => {
  const { hook } = replay({ parts: STOP("{ additionalContext: 'x' }"), steps: STEPS, opts: CC });
  assert.ok(hook.caveats && hook.caveats.length === 1, 'one caveat');
  assert.match(hook.caveats[0], /Claude Code/);
  assert.match(hook.caveats[0], /does not document|undocumented|not documented/);
});

test('Stop context still warns and reaches nobody under claude-code (unchanged)', () => {
  const { hook } = replay({ parts: STOP("{ context: 'x' }"), steps: STEPS, opts: CC });
  assert.equal(hook.parts.length, 0);
  assert.match(hook.warn, /documents no route for plain Stop-hook output/);
  assert.equal(hook.caveats, undefined);
});

test('Stop additionalContext with a block still continues; the feedback and the reminder both arrive', () => {
  const { hook, turn } = replay({ parts: STOP("{ block: 'again', additionalContext: 'x' }"), steps: STEPS, opts: CC });
  assert.equal(turn.continues, true);
  assert.match(hook.parts.map((p) => p.text).join('\n'), /Stop hook feedback:\nagain/);
  assert.match(hook.parts.map((p) => p.text).join('\n'), /additional context: x/);
});

test('a harness with no Stop additionalContext route says so instead of dropping it silently', () => {
  for (const harness of ['codex', 'antigravity', 'copilot']) {
    const { hook } = replay({ parts: STOP("{ additionalContext: 'x' }"), steps: STEPS, opts: { harness } });
    if (!hook) continue;
    assert.equal(hook.parts.length, 0, harness);
    assert.ok(hook.warn, `${harness} must warn`);
  }
});

// ---- w.call session option (#11009) ----------------------------------------------------------

// The tool records the (session, agent) pair it was called with into the state.
function seenBy(callSrc) {
  const src = `const { start, stop, meanwhile } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  worlds: { W: () => ({ seen: [] }) },
  tools: { who: { implements: ['A'], doc: 'd', example: {}, run: (s, a, ctx) => { s.seen.push([ctx.session, ctx.agent]); return {}; } } },
  scenes: { W: [AgentSim.scene('leaf', [start('s'), meanwhile('worker', (w) => { ${callSrc} }), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { r, world: r.events.find((e) => e.type === 'world') };
}

test('w.call defaults the session to the agent (unchanged)', () => {
  const { r, world } = seenBy("w.call('who', {}, 'worker');");
  assert.deepEqual(plain(r.state.seen), [['worker', 'worker']]);
  assert.equal('session' in world.log[0], false, 'a call without the option logs exactly as before');
});

test("w.call { session } lets a second actor share another actor's session", () => {
  const { r, world } = seenBy("w.call('who', {}, 'worker', { session: 's' }); w.call('who', {}, 'worker');");
  assert.deepEqual(plain(r.state.seen), [['s', 'worker'], ['worker', 'worker']]);
  assert.equal(world.log[0].session, 's');
  assert.equal('session' in world.log[1], false);
});

// ---- empty resources capability (#11014) -----------------------------------------------------

const MCP = "mcp: { versions: ['2026-07-28'], implements: ['A'] },";
const RES_STEPS = "start('s', { mcp: { client: 'modern' } }), listResources()";

test('resourcesConfig: {} with no resources declares the capability and lists nothing (#11014)', () => {
  const { events, of } = replay({ parts: `${MCP} resourcesConfig: {},`, steps: RES_STEPS });
  assert.deepEqual(plain(of('connect')[0].wire[1].msg.result.capabilities.resources), {});
  const l = events.find((e) => e.type === 'resources-list');
  assert.equal(l.rpcError, undefined);
  assert.deepEqual(plain(l.entries), []);
});

test('an explicit resources: {} does the same; a sim declaring neither still answers -32601 (#11014)', () => {
  const e = replay({ parts: `${MCP} resources: {},`, steps: RES_STEPS });
  assert.deepEqual(plain(e.of('connect')[0].wire[1].msg.result.capabilities.resources), {});
  const none = replay({ parts: "mcp: { versions: ['2026-07-28'], implements: ['A'], capabilities: { tools: {} } },", steps: RES_STEPS });
  assert.equal(none.events.find((x) => x.type === 'resources-list').rpcError.code, -32601);
});

// ---- plugin skills print /<name> (#11015) ----------------------------------------------------

const catalog = (skill, harness) => replay({ parts: `skills: { 'ns:x': ${skill} },`, steps: "start('s')", opts: { harness } })
  .events.find((e) => e.type === 'tools').parts.map((p) => p.text).join('\n');

test("a delivery: 'plugin' skill prints /<name> in the catalog, not the server-prefixed name (#11015)", () => {
  const t = catalog("{ implements: ['A'], delivery: 'plugin', summary: 'Drive.', body: 'b' }", 'claude-code');
  assert.match(t, /^\/ns:x — Drive\.$/m);
  assert.doesNotMatch(t, /\/x:ns:x/);
});

test('an MCP skill keeps the /<server>:<name> catalog line (#11015)', () => {
  const t = catalog("{ implements: ['A'], summary: 'Drive.', body: 'b' }", 'claude-code');
  assert.match(t, /^\/x:ns:x — Drive\.$/m);
});

test("a plugin skill's load role is /<name> (#11015)", () => {
  const { events } = replay({ parts: "skills: { 'ns:x': { implements: ['A'], delivery: 'plugin', summary: 's', body: 'b' } },", steps: "start('s'), loadSkill('ns:x')" });
  assert.equal(events.find((e) => e.type === 'skill').parts[0].role, 'system · plugin skill /ns:x');
});

// ---- expect sees a meanwhile w.call reply (#11016) -------------------------------------------

test('the world event logs the reply and expect reads it as last.world (#11016)', () => {
  const { events, r } = replay({
    parts: "tools: { t: { implements: ['A'], doc: 'd', example: {}, run: () => ({ n: 7 }) } },",
    steps: "start('s'), meanwhile('w', (w) => { w.call('t', {}, 'worker'); }), expect('A', 'reply visible', (s, l, t, h, p, c, last) => last.world.log[0].result.n === 7)",
  });
  assert.deepEqual(plain(events.find((e) => e.type === 'world').log[0].result), { n: 7 });
  assert.equal(r.checks.find((c) => c.kind === 'expect').pass, true);
});

// ---- expectViolation (#11017) ----------------------------------------------------------------

const INV = "invariants: [{ tests: 'A', label: 'never bad', check: (ev) => (ev.type === 'tool' ? !(ev.args && ev.args.bad) : undefined) }], tools: { t: { implements: ['A'], doc: 'd', example: {}, run: () => ({}) } },";
function violationSim(args, opt) {
  const src = `const { start, stop, call } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, ${INV}
  worlds: { W: () => ({}) },
  scenes: { W: [AgentSim.scene('leaf', [start('s'), call('t', ${args}), stop()], [], ${opt})] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const a = S.analyze(def);
  return { a, id: S.nodes(def)[0].id };
}

test('expectViolation: a scene that breaks the named invariant passes (#11017)', () => {
  const { a, id } = violationSim('{ bad: true }', "{ expectViolation: 'A' }");
  assert.equal(a.status[id], 'pass');
});

test('expectViolation: the scene fails when the invariant holds (#11017)', () => {
  const { a, id } = violationSim('{}', "{ expectViolation: 'A' }");
  assert.equal(a.status[id], 'fail');
});

test('without expectViolation a broken invariant still fails the scene (#11017)', () => {
  const { a, id } = violationSim('{ bad: true }', '{}');
  assert.equal(a.status[id], 'fail');
});
