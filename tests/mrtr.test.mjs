// MCP 2026-07-28 multi round-trip requests: the mrtr step, ctx.inputRequired and its rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MRTR_SIM = join(ROOT, 'examples/mrtr/mrtr.sim.js');
const PV = 'io.modelcontextprotocol/protocolVersion';
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-mrtr-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-tool sim. o.run is the tool body (s, a, ctx); o.steps the scene steps.
function sim(o) {
  const src = `const { start, user, call, mrtr, stop, expect } = AgentSim.steps;
const scene = AgentSim.scene;
const FORM = { method: 'elicitation/create', params: { message: 'Name?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } };
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${o.noMcp ? '' : `mcp: { versions: ${o.versions || "['2026-07-28']"} },`}
  worlds: { W: () => ({ n: 0, done: [] }) },
  tools: { t: { implements: ['A'], doc: 'd', run(s, a, ctx) { ${o.run} } } },
  scenes: { W: [scene('leaf', [${o.steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || {});
  return { S, def, r, ev: r.events.find((e) => e.type === 'mrtr' || e.type === 'tool') };
}
const MODERN = "start('s', { mcp: { client: 'modern', capabilities: { elicitation: {} } } })";
const ASK_NAME = `
  if (ctx.inputResponses && ctx.inputResponses.who) { s.done.push(ctx.inputResponses.who.content.name); return { hi: ctx.inputResponses.who.content.name, state: ctx.requestState }; }
  return ctx.inputRequired({ inputRequests: { who: FORM }, requestState: 'rs-' + ctx.round });`;
const NAME = "{ who: { action: 'accept', content: { name: 'ada' } } }";

test('examples/mrtr replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(MRTR_SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), MRTR_SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('retry is a new tools/call: new id, inputResponses under the same keys, requestState echoed, _meta on both', () => {
  const { ev, r } = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, [${NAME}])` });
  assert.equal(ev.type, 'mrtr');
  assert.equal(ev.completed, true);
  assert.deepEqual(plain(ev.problems), []);
  const reqs = ev.wire.filter((w) => w.dir === 'client → server').map((w) => w.msg);
  const ress = ev.wire.filter((w) => w.dir === 'server → client').map((w) => w.msg);
  assert.equal(reqs.length, 2);
  assert.notEqual(reqs[0].id, reqs[1].id);
  assert.ok(reqs.every((q) => q.method === 'tools/call' && q.params._meta[PV] === '2026-07-28'));
  assert.equal(reqs[0].params.inputResponses, undefined);
  assert.equal(reqs[0].params.requestState, undefined);
  assert.deepEqual(plain(reqs[1].params.inputResponses), { who: { action: 'accept', content: { name: 'ada' } } });
  assert.equal(reqs[1].params.requestState, 'rs-1');
  assert.equal(ress[0].result.resultType, 'input_required');
  assert.equal(ress[0].result.inputRequests.who.method, 'elicitation/create');
  assert.equal(ress[1].result.resultType, 'complete');
  assert.deepEqual(plain(r.state.done), ['ada']);
  // The tool saw the echoed state on the retry.
  assert.equal(plain(ev.result).state, 'rs-1');
});

test('the agent sees one tool_use and the final result; no round detail reaches it', () => {
  const { ev } = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, [${NAME}])` });
  assert.deepEqual(plain(ev.parts.map((p) => p.role)), ['assistant · tool_use', 'user · tool_result']);
  assert.ok(ev.parts.every((p) => !/inputRe|requestState|elicitation/.test(p.text)));
});

test('a missing answer is re-asked; an error instead is flagged as a SHOULD problem', () => {
  const reask = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, [{}, ${NAME}])` });
  assert.equal(reask.ev.rounds.length, 3);
  assert.deepEqual(plain(reask.ev.rounds[0].missing), ['who']);
  assert.deepEqual(plain(reask.ev.problems), []);
  const err = sim({
    run: `if (ctx.round > 1) throw new Error('no name'); return ctx.inputRequired({ inputRequests: { who: FORM } });`,
    steps: `${MODERN}, mrtr('t', {}, [{}])`,
  });
  assert.equal(err.ev.completed, false);
  assert.ok(err.ev.problems.some((p) => /SHOULD send input_required again/.test(p)), err.ev.problems.join('\n'));
});

test('a client that stops retrying gives the agent an error and leaves the state alone', () => {
  const { ev, r } = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, [null])` });
  assert.equal(ev.stopped, true);
  assert.equal(ev.completed, false);
  assert.match(ev.resultText, /^Error: x needs input the client did not provide/);
  assert.match(ev.warn, /undocumented/);
  assert.deepEqual(plain(r.state.done), []);
});

test('server-side rules: neither field, unknown method, undeclared capability, bad requestState', () => {
  const none = sim({ run: 'return ctx.round > 1 ? 1 : ctx.inputRequired({});', steps: `${MODERN}, mrtr('t', {}, [])` });
  assert.ok(none.ev.problems.some((p) => /neither inputRequests nor requestState/.test(p)));
  const bad = sim({
    run: `return ctx.round > 1 ? 1 : ctx.inputRequired({ inputRequests: { a: { method: 'tools/list', params: {} }, b: { method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'q' } }], maxTokens: 5 } } }, requestState: 7 });`,
    steps: `${MODERN}, mrtr('t', {}, [{}])`,
  });
  const ps = bad.ev.problems.join('\n');
  assert.match(ps, /method "tools\/list" is not one of/);
  assert.match(ps, /did not declare the sampling capability/);
  assert.match(ps, /requestState must be an opaque string/);
  assert.match(bad.ev.warn, /MRTR problems/);
});

test('answers are checked against their requests (elicitation, sampling, roots)', () => {
  const run = `if (ctx.round > 1) return 1; return ctx.inputRequired({ inputRequests: { who: FORM,
    s: { method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'q' } }], maxTokens: 5 } },
    r: { method: 'roots/list', params: {} } } });`;
  const caps = "start('s', { mcp: { client: 'modern', capabilities: { elicitation: {}, sampling: {}, roots: {} } } })";
  const ok = sim({ run, steps: `${caps}, mrtr('t', {}, [{ who: { action: 'decline' }, s: { role: 'assistant', content: { type: 'text', text: 'a' }, model: 'm' }, r: { roots: [{ uri: 'file:///w' }] } }])` });
  assert.deepEqual(plain(ok.ev.problems), []);
  const bad = sim({ run, steps: `${caps}, mrtr('t', {}, [{ who: { action: 'accept', content: {} }, s: { text: 'a' }, r: { roots: [{ uri: 'http://w' }] }, extra: 1 }])` });
  const ps = bad.ev.problems.join('\n');
  assert.match(ps, /"who": accepted content is missing required "name"/);
  assert.match(ps, /"s": a sampling result needs/);
  assert.match(ps, /"r": a roots result needs/);
  assert.ok(bad.ev.notes.some((n) => /extra was not asked for/.test(n)));
});

test('requestState-only input_required retries at once without consuming an answer', () => {
  const { ev } = sim({
    run: `if (ctx.round === 1) return ctx.inputRequired({ requestState: 'step2' });
      if (ctx.round === 2) return ctx.inputRequired({ inputRequests: { who: FORM }, requestState: ctx.requestState + '+3' });
      return ctx.inputResponses.who.content.name + ':' + ctx.requestState;`,
    steps: `${MODERN}, mrtr('t', {}, [${NAME}])`,
  });
  assert.equal(ev.completed, true);
  assert.equal(ev.rounds.length, 3);
  const second = ev.wire.filter((w) => w.dir === 'client → server')[1].msg.params;
  assert.equal(second.requestState, 'step2');
  assert.equal(second.inputResponses, undefined);
  assert.equal(plain(ev.result), 'ada:step2+3');
});

test('answers as a function get the requests, the round and the state; the round cap stops a loop', () => {
  const fn = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, (reqs, round, state, rs) => (reqs.who && round === 1 && rs === 'rs-1' ? ${NAME} : null))` });
  assert.equal(fn.ev.completed, true);
  const loop = sim({ run: 'return ctx.inputRequired({ requestState: String(ctx.round) });', steps: `${MODERN}, mrtr('t', {}, [])` });
  assert.equal(loop.ev.stopped, true);
  assert.ok(loop.ev.problems.some((p) => /still asked for input after 10 rounds/.test(p)));
});

test('without a modelled connection: opts.capabilities stands in, the wire has no _meta, a note says so otherwise', () => {
  const withCaps = sim({ noMcp: true, run: ASK_NAME, steps: `start('s'), mrtr('t', {}, [${NAME}], { capabilities: { elicitation: {} } })` });
  assert.deepEqual(plain(withCaps.ev.problems), []);
  assert.equal(withCaps.ev.wire[0].msg.params._meta, undefined);
  const bare = sim({ noMcp: true, run: ASK_NAME, steps: `start('s'), mrtr('t', {}, [${NAME}])` });
  assert.ok(bare.ev.notes.some((n) => /capability rule is not checked/.test(n)));
});

test('a legacy connection warns that input_required does not exist there; a modern-only server is unreachable', () => {
  const dual = sim({ versions: "['2026-07-28', '2025-11-25']", run: ASK_NAME, steps: `start('s', { mcp: { client: 'legacy' } }), mrtr('t', {}, [${NAME}])` });
  assert.match(dual.ev.warn, /input_required does not exist before 2026-07-28/);
  assert.equal(dual.ev.wire[0].msg.params._meta, undefined);
  // A modern-only server refuses a legacy client, so the tool is not reachable at all.
  const modernOnly = sim({ run: ASK_NAME, steps: `start('s', { mcp: { client: 'legacy' } }), mrtr('t', {}, [${NAME}])` });
  assert.match(modernOnly.ev.resultText, /No such tool available/);
});

test('a call step that meets input_required is an error pointing at mrtr', () => {
  const { ev } = sim({ run: ASK_NAME, steps: `${MODERN}, call('t')` });
  assert.equal(ev.type, 'tool');
  assert.match(ev.error, /input_required, which a call step cannot answer/);
});

test('caveats: MRTR support and the per-method support rows are attached under each harness', () => {
  const { ev } = sim({ run: ASK_NAME, steps: `${MODERN}, mrtr('t', {}, [${NAME}])`, opts: { harness: 'claude-code' } });
  // Claude Code documents input_required only for tasks: MRTR is unknown, so it is a caveat.
  assert.ok((ev.caveats || []).some((c) => /MRTR|round-trip|input_required/i.test(c)), JSON.stringify(ev.caveats));
});

test('apiSpec and exportSpec carry the input a tool asks for and every round', () => {
  const { S, def } = loadSim(MRTR_SIM);
  const spec = plain(S.apiSpec(def));
  const publish = spec.tools.find((t) => t.name === 'publish');
  assert.deepEqual(publish.inputRequired, ['elicitation/create', 'roots/list', 'sampling/createMessage']);
  assert.equal(publish.requestState, true);
  assert.equal(spec.capabilities.inputRequired, true);
  assert.ok(publish.scenes.length >= 4);
  const ex = plain(S.exportSpec(def));
  const ev = ex.scenes.flatMap((s) => s.events).find((e) => e.type === 'mrtr');
  assert.ok(ev.rounds.length >= 2 && typeof ev.completed === 'boolean' && Array.isArray(ev.problems));
});

// Wave 2b: mrtr runs on the same preflight and error policy as call, and resources/read rounds
// run on the same MRTR loop (so its capability rule applies to a resource that asks).
test('mrtr shares call\'s preflight: an unknown tool is -32602, an rpcFail is a JSON-RPC error', () => {
  const unknown = sim({ run: 'return 1;', steps: `${MODERN}, mrtr('nope', {}, [])` });
  assert.equal(unknown.ev.rpcError.code, -32602);
  assert.equal(unknown.ev.errorKind, 'protocol');
  assert.deepEqual(plain(unknown.ev.rounds), []);
  const failed = sim({ run: "throw AgentSim.rpcFail(-32602, 'bad arg');", steps: `${MODERN}, mrtr('t', {}, [])` });
  assert.equal(failed.ev.rpcError.code, -32602);
  assert.equal(failed.ev.wire[1].msg.error.code, -32602);
  assert.equal(failed.ev.rounds[0].resultType, 'error');
});

test('resources/read input_required runs on the MRTR loop: retry carries inputResponses, capability rule applies', () => {
  const src = (caps) => `const { start, readResource, stop, expect } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, mcp: { versions: ['2026-07-28'] },
  worlds: { W: () => ({}) },
  resources: { r: { implements: ['A'], uri: 'x://r', name: 'r', text: 'body', ask: { message: 'Env?', requestedSchema: { type: 'object', properties: { env: { type: 'string' } } } } } },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { mcp: { client: 'modern'${caps} } }), readResource('x://r', { answer: { action: 'accept', content: { env: 'a' } } }), expect('A', 'ok', () => true), stop()])] } });`;
  const read = (caps) => {
    const p = join(dir, `s${seq++}.sim.js`);
    writeFileSync(p, src(caps), 'utf8');
    const { S, def } = loadSim(p);
    return S.run(def, S.nodes(def)[0].id).events.find((e) => e.type === 'resource');
  };
  const ok = read(', capabilities: { elicitation: {} }');
  assert.equal(ok.ok, true);
  const retry = ok.wire[2].msg;
  assert.notEqual(retry.id, ok.wire[0].msg.id);
  assert.deepEqual(plain(retry.params.inputResponses), { ask: { action: 'accept', content: { env: 'a' } } });
  assert.equal(retry.params.requestState, ok.wire[1].msg.result.requestState);
  assert.deepEqual(plain(ok.problems), []);
  const noCap = read('');
  assert.ok(noCap.problems.some((x) => /did not declare the elicitation capability/.test(x)), noCap.problems.join('; '));
});
