// MCP 2026-07-28 multi round-trip requests on prompts/get: a prompt's get() answers
// ctx.inputRequired and the prompt step completes it through the one mrtrLoop.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/prompts/prompts.sim.js');
const PV = 'io.modelcontextprotocol/protocolVersion';
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-prompts-mrtr-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-prompt sim. o.get is the body of p.get(s, a, ctx); o.steps the scene steps.
function sim(o) {
  const src = `const { start, prompt, mrtr, expect, stop } = AgentSim.steps;
const scene = AgentSim.scene;
const FORM = { method: 'elicitation/create', params: { message: 'Name?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } };
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${o.noMcp ? '' : `mcp: { implements: ['A'], versions: ${o.versions || "['2026-07-28']"} },`}
  worlds: { W: () => ({ runs: 0, got: [] }) },
  tools: { t: { implements: ['A'], doc: 'd', run(s, a, ctx) { ${o.run || 'return 1;'} } } },
  prompts: { p: { implements: ['A'], get(s, a, ctx) { s.runs++; ${o.get} } } },
  scenes: { W: [scene('leaf', [${o.steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || {});
  return { S, def, r, ev: r.events.find((e) => e.type === 'prompt'), mr: r.events.find((e) => e.type === 'mrtr') };
}
const MODERN = "start('s', { mcp: { client: 'modern', capabilities: { elicitation: {} } } })";
const ASK_NAME = `
  if (ctx.inputResponses && ctx.inputResponses.who) { s.got.push(ctx.inputResponses.who.content.name); return 'hello ' + ctx.inputResponses.who.content.name + ' ' + ctx.requestState; }
  return ctx.inputRequired({ inputRequests: { who: FORM }, requestState: 'rs-' + ctx.round });`;
const NAME = "{ who: { action: 'accept', content: { name: 'ada' } } }";

test('an input_required prompts/get completes on a retry: new id, same keys, requestState echoed, _meta on both', () => {
  const { ev, r } = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p', {}, [${NAME}])` });
  assert.equal(ev.completed, true);
  assert.equal(ev.stopped, false);
  assert.equal(ev.error, null);
  assert.deepEqual(plain(ev.problems), []);
  const reqs = ev.wire.filter((w) => w.dir === 'client → server').map((w) => w.msg);
  const ress = ev.wire.filter((w) => w.dir === 'server → client').map((w) => w.msg);
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((q) => q.method === 'prompts/get'));
  assert.notEqual(reqs[0].id, reqs[1].id, 'the retry is a new JSON-RPC request');
  assert.equal(reqs[0].params.inputResponses, undefined);
  assert.equal(reqs[0].params.requestState, undefined);
  assert.deepEqual(Object.keys(reqs[1].params.inputResponses), ['who']);
  assert.equal(reqs[1].params.requestState, 'rs-1', 'requestState echoed unchanged');
  assert.ok(reqs.every((q) => q.params._meta[PV] === '2026-07-28'));
  assert.equal(ress[0].result.resultType, 'input_required');
  assert.deepEqual(Object.keys(ress[0].result.inputRequests), ['who']);
  assert.equal(ress[0].result.ttlMs, undefined, 'an input_required result carries no cache hints');
  assert.equal(ress[1].result.resultType, 'complete');
  assert.equal(ress[1].result.messages[0].content.text, 'hello ada rs-1');
  assert.deepEqual(plain(ev.rounds).map((rd) => rd.resultType), ['input_required', 'complete']);
  assert.equal(r.events.filter((e) => e.type === 'tool' || e.type === 'mrtr').length, 0, 'no tool call is involved');
});

test('the user sees the rounds; the agent sees only the final messages', () => {
  const { ev } = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p', {}, [${NAME}])` });
  assert.match(ev.user, /1 message from x after 2 rounds/);
  assert.equal(ev.parts.length, 1);
  assert.equal(ev.parts[0].role, 'user · mcp prompt x/p');
  assert.equal(ev.parts[0].text, 'hello ada rs-1');
  assert.ok(!JSON.stringify(plain(ev.parts)).includes('input_required'));
});

test('a prompt that completes at once keeps its one-round shape: no rounds, no MRTR caveat', () => {
  const { ev } = sim({ get: "return 'plain';", steps: `${MODERN}, prompt('p')` });
  assert.equal(ev.rounds, undefined);
  assert.equal(ev.completed, undefined);
  assert.equal(ev.wire.length, 2);
  const plainRun = sim({ get: "return 'plain';", steps: `${MODERN}, prompt('p')`, opts: { harness: 'codex' } }).ev;
  assert.ok((plainRun.caveats || []).length > 0, 'codex has caveats to compare against');
  assert.ok(!plain(plainRun.caveats).some((c) => /Multi round-trip|input_required/i.test(c)));
});

test('the one loop: prompts/get and tools/call record rounds the same way', () => {
  const run = ASK_NAME.replace("return 'hello ' + ctx.inputResponses.who.content.name + ' ' + ctx.requestState;", "return { hi: ctx.inputResponses.who.content.name };");
  const p = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p', {}, [${NAME}])` }).ev;
  const t = sim({ get: "return 'x';", run, steps: `${MODERN}, mrtr('t', {}, [${NAME}])` }).mr;
  const shape = (rounds) => plain(rounds).map(({ id, ...rd }) => rd);
  assert.deepEqual(shape(p.rounds), shape(t.rounds));
});

test('many rounds via an answers function; ctx.round counts them', () => {
  const get = `
    if (ctx.round < 3) return ctx.inputRequired({ inputRequests: { ['q' + ctx.round]: FORM }, requestState: 'st' + ctx.round });
    return 'done after ' + ctx.round + ' with ' + ctx.requestState;`;
  const { ev } = sim({ get, steps: `${MODERN}, prompt('p', {}, (reqs) => Object.fromEntries(Object.keys(reqs).map((k) => [k, { action: 'accept', content: { name: k } }])))` });
  assert.equal(ev.completed, true);
  assert.equal(ev.rounds.length, 3);
  assert.equal(ev.parts[0].text, 'done after 3 with st2');
  assert.match(ev.user, /after 3 rounds/);
});

test('a requestState-only answer is retried at once with no inputResponses', () => {
  const get = "if (!ctx.requestState) return ctx.inputRequired({ requestState: 'warm' }); return 'state ' + ctx.requestState + ' ' + (ctx.inputResponses === null);";
  const { ev } = sim({ get, steps: `${MODERN}, prompt('p')` });
  assert.equal(ev.completed, true);
  assert.equal(ev.parts[0].text, 'state warm true');
  const retry = ev.wire[2].msg;
  assert.equal(retry.params.requestState, 'warm');
  assert.equal(retry.params.inputResponses, undefined);
});

test('a client that stops retrying: an error, nothing reaches the agent, a caveat', () => {
  const { ev, r } = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p')` });
  assert.equal(ev.stopped, true);
  assert.equal(ev.completed, false);
  assert.match(ev.error, /needs input the client did not provide \(input_required in round 1\); the client stopped retrying/);
  assert.equal(ev.rpcError, undefined, 'stopping is the client\'s choice, not a JSON-RPC error');
  assert.deepEqual(plain(ev.parts), []);
  assert.match(ev.warn, /abandons an input_required prompts\/get is undocumented/);
  assert.equal(ev.wire.length, 2, 'one request, no retry');
  assert.deepEqual(plain(r.state.got), []);
});

test('the capability rule: asking a client that declared no elicitation is flagged', () => {
  const { ev } = sim({ get: ASK_NAME, steps: `start('s', { mcp: { client: 'modern' } }), prompt('p', {}, [${NAME}])` });
  assert.ok(ev.problems.some((p) => /round 1: inputRequests "who": the client did not declare the elicitation capability/.test(p)), ev.problems.join('\n'));
  assert.match(ev.warn, /Prompt problems/);
});

test('without a connection, opts.capabilities stands in; without either the rule is noted as unchecked', () => {
  const none = sim({ noMcp: true, get: ASK_NAME, steps: `start('s'), prompt('p', {}, [${NAME}])` }).ev;
  assert.equal(none.completed, true);
  assert.equal(none.wire, undefined);
  assert.ok(none.notes.some((n) => /capability rule is not checked/.test(n)));
  const declared = sim({ noMcp: true, get: ASK_NAME, steps: `start('s'), prompt('p', {}, [${NAME}], { capabilities: {} })` }).ev;
  assert.ok(declared.problems.some((p) => /did not declare the elicitation capability/.test(p)));
});

test('malformed input_required and bad answers are flagged with the MRTR wording', () => {
  const bad = sim({ get: "if (ctx.round === 1) return ctx.inputRequired({ inputRequests: { x: { method: 'tools/call', params: {} } } }); return 'ok';", steps: `${MODERN}, prompt('p', {}, [{ x: {} }])` }).ev;
  assert.ok(bad.problems.some((p) => /round 1: inputRequests "x": method "tools\/call" is not one of/.test(p)), bad.problems.join('\n'));
  const empty = sim({ get: 'return ctx.inputRequired({});', steps: `${MODERN}, prompt('p')` }).ev;
  assert.ok(empty.problems.some((p) => /neither inputRequests nor requestState/.test(p)));
  const loop = sim({ get: "return ctx.inputRequired({ requestState: 'again' });", steps: `${MODERN}, prompt('p')` }).ev;
  assert.equal(loop.stopped, true);
  assert.ok(loop.problems.some((p) => /still asked for input after 10 rounds/.test(p)));
});

test('a legacy connection warns that input_required does not exist there', () => {
  const { ev } = sim({ versions: "['2026-07-28', '2024-11-05']", get: ASK_NAME, steps: `start('s', { mcp: { client: 'legacy', capabilities: { elicitation: {} } } }), prompt('p', {}, [${NAME}])` });
  assert.match(ev.warn, /The connection is legacy \(2024-11-05\): input_required does not exist before 2026-07-28/);
});

test('harness gating: the MRTR and elicitation rows join the prompt\'s caveats, resolved against the selection', () => {
  const { ev } = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p', {}, [${NAME}])`, opts: { harness: 'codex' } });
  const cav = plain(ev.caveats || []);
  assert.ok(cav.some((c) => /Multi round-trip requests \(input_required\) is conditional: needs protocol 2026-07-28/.test(c)), JSON.stringify(cav));
  assert.ok(!cav.some((c) => /elicitation/.test(c)), JSON.stringify(cav)); // interactive codex has it
  const head = sim({ get: ASK_NAME, steps: `${MODERN}, prompt('p', {}, [${NAME}])`, opts: { harness: 'claude-code', mode: 'headless' } }).ev;
  const hc = plain(head.caveats || []);
  assert.ok(hc.some((c) => /form-mode elicitation is only partly supported.*interactive mode only \(selected: headless\)/.test(c)), JSON.stringify(hc));
  assert.ok(hc.some((c) => /Multi round-trip requests \(input_required\)/.test(c)), JSON.stringify(hc));
});

test('apiSpec lists the input a prompt asked for, and the server as input_required-capable', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = S.apiSpec(def, {});
  const byName = Object.fromEntries(spec.prompts.entries.map((p) => [p.name, p]));
  assert.deepEqual(plain(byName['release-notes'].inputRequired), ['elicitation/create']);
  assert.equal(byName['release-notes'].requestState, true);
  assert.deepEqual(plain(byName['review-diff'].inputRequired), []);
  assert.equal(byName['review-diff'].requestState, false);
  assert.equal(spec.capabilities.inputRequired, true);
});

test('examples/prompts: the input_required scene completes through two prompts/get rounds', () => {
  const { S, def } = loadSim(EXAMPLE);
  const n = S.nodes(def).find((x) => x.title === 'Prompt asks the user for input first');
  const r = S.run(def, n.id);
  const ev = r.events.find((e) => e.type === 'prompt');
  assert.equal(ev.completed, true);
  assert.deepEqual(plain(ev.rounds).map((rd) => rd.resultType), ['input_required', 'complete']);
  assert.match(ev.parts[0].text, /Draft release notes for customers/);
  assert.equal(ev.wire[2].msg.params.requestState, 'notes-1');
});
