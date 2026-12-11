// MCP argument completion (2026-07-28): the `complete` step, def.completions, the wire, apiSpec.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/completion/completion.sim.js');

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-completion-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A tiny sim; o.completions is the body of def.completions, o.steps the steps after start.
function sim(o = {}) {
  const src = `const { start, complete, expect, stop } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${o.mcp === false ? '' : `mcp: { implements: ['A'], versions: ${o.versions || "['2026-07-28']"} },`}
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  prompts: { p: { implements: ['A'], arguments: [{ name: 'a' }, { name: 'b' }], get: () => 'hi' } },
  resourceTemplates: { f: { uriTemplate: 'x:///{path}', read: () => 'c' } },
  ${o.completions === null ? '' : `completions: { ${o.completions || "c: { implements: ['A'], ref: { type: 'ref/prompt', name: 'p' }, argument: 'a', complete: (s, v) => ['alpha', 'alps', 'beta'].filter((x) => x.startsWith(v)) }"} },`}
  scenes: { W: [scene('leaf', [${o.start || "start('s', { mcp: { client: 'modern' } })"}, ${o.steps || "complete('p', 'a', 'al')"}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || {});
  return { S, def, r, ev: r.events.filter((e) => e.type === 'completion') };
}

test('examples/completion replays under every harness and passes --check', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('the user sees suggestions, the agent sees nothing', () => {
  const { r, ev } = sim();
  assert.deepEqual(plain(ev[0].values), ['alpha', 'alps']);
  assert.match(ev[0].user, /suggestions: alpha, alps/);
  assert.equal(ev[0].parts.length, 0);
  assert.equal(r.events.filter((e) => e.type === 'tool' || e.type === 'prompt').length, 0);
});

test('modern wire: request carries _meta, result carries resultType and completion', () => {
  const { ev } = sim({ steps: "complete('p', 'a', 'al', { context: { arguments: { b: 'q' } } })" });
  const [req, res] = ev[0].wire;
  assert.equal(req.msg.method, 'completion/complete');
  assert.deepEqual(plain(req.msg.params.ref), { type: 'ref/prompt', name: 'p' });
  assert.deepEqual(plain(req.msg.params.argument), { name: 'a', value: 'al' });
  assert.deepEqual(plain(req.msg.params.context), { arguments: { b: 'q' } });
  assert.ok(req.msg.params._meta['io.modelcontextprotocol/protocolVersion']);
  assert.equal(res.msg.result.resultType, 'complete');
  assert.deepEqual(plain(res.msg.result.completion.values), ['alpha', 'alps']);
});

test('legacy connection: no resultType and no _meta', () => {
  const { ev } = sim({ versions: "['2024-11-05']", start: "start('s', { mcp: { client: 'legacy' } })" });
  const e = ev[0];
  assert.equal(e.error, null);
  assert.deepEqual(plain(e.values), ['alpha', 'alps']);
  assert.equal(e.wire[1].msg.result.resultType, undefined);
  assert.equal(e.wire[0].msg.params._meta, undefined);
});

test('capability: completions:{} is declared exactly when def.completions is', () => {
  const { S, def } = sim();
  assert.equal(S.apiSpec(def).completions.modelled, true);
  assert.deepEqual(plain(S.apiSpec(def).completions.capability), {});
  const none = sim({ completions: null });
  assert.equal(none.S.apiSpec(none.def).completions.modelled, false);
  assert.equal(none.S.apiSpec(none.def).completions.capability, null);
});

test('no completions capability: -32601', () => {
  const { ev } = sim({ completions: null });
  assert.equal(ev[0].rpcError.code, -32601);
});

test('unknown prompt and unknown argument are -32602', () => {
  assert.equal(sim({ steps: "complete('nope', 'a', '')" }).ev[0].rpcError.code, -32602);
  assert.equal(sim({ steps: "complete('p', 'zzz', '')" }).ev[0].rpcError.code, -32602);
  assert.equal(sim({ steps: "complete({ type: 'ref/resource', uri: 'x:///nope/{q}' }, 'q', '')" }).ev[0].rpcError.code, -32602);
});

test('a valid argument with no completer returns no values, not an error', () => {
  const { ev } = sim({ steps: "complete('p', 'b', 'z')" });
  assert.equal(ev[0].error, null);
  assert.deepEqual(plain(ev[0].values), []);
  assert.match(ev[0].user, /no suggestions/);
});

test('ref/resource completes a template variable; context reaches the completer', () => {
  const { ev } = sim({
    completions: "c: { ref: { type: 'ref/resource', uri: 'x:///{path}' }, argument: 'path', complete: (s, v, { context }) => [v + ':' + JSON.stringify(context.arguments || {})] }",
    steps: "complete({ type: 'ref/resource', uri: 'x:///{path}' }, 'path', 'a', { context: { arguments: { k: 'v' } } })",
  });
  assert.deepEqual(plain(ev[0].values), ['a:{"k":"v"}']);
});

test('more than 100 values are truncated with total and hasMore', () => {
  const { ev } = sim({
    completions: "c: { ref: { type: 'ref/prompt', name: 'p' }, argument: 'a', complete: () => Array.from({ length: 130 }, (_, i) => 'v' + i) }",
  });
  assert.equal(ev[0].values.length, 100);
  assert.equal(ev[0].total, 130);
  assert.equal(ev[0].hasMore, true);
  assert.match(ev[0].user, /100 of 130/);
});

test('{ values, total, hasMore } is passed through', () => {
  const { ev } = sim({
    completions: "c: { ref: { type: 'ref/prompt', name: 'p' }, argument: 'a', complete: () => ({ values: ['x'], total: 10, hasMore: true }) }",
  });
  assert.equal(ev[0].total, 10);
  assert.equal(ev[0].hasMore, true);
});

test('analyze flags a completion that names a prompt, argument or template the sim lacks', () => {
  for (const [c, re] of [
    ["c: { ref: { type: 'ref/prompt', name: 'ghost' }, argument: 'a', complete: () => [] }", /prompt "ghost"/],
    ["c: { ref: { type: 'ref/prompt', name: 'p' }, argument: 'zzz', complete: () => [] }", /no argument "zzz"/],
    ["c: { ref: { type: 'ref/resource', uri: 'y:///{q}' }, argument: 'q', complete: () => [] }", /not a declared resource template/],
    ["c: { ref: { type: 'ref/prompt', name: 'p' }, complete: () => [] }", /names no argument/],
  ]) {
    const { S, def } = sim({ completions: c });
    assert.ok([...S.analyze(def, {}).problems].some((p) => re.test(p)), c);
  }
});

test('apiSpec lists completions with their scenes', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = S.apiSpec(def);
  assert.equal(spec.completions.modelled, true);
  assert.deepEqual(plain(spec.completions.capability), {});
  assert.equal(spec.completions.entries.length, 3);
  for (const e of spec.completions.entries) assert.ok(e.scenes.length > 0, e.name);
});

test('support flag stays honest: undocumented harnesses report unknown, not yes', () => {
  const { S, def } = loadSim(EXAMPLE);
  const rows = S.apiSpec(def, { harness: 'claude-code' }).support.filter((x) => x.feature === 'COMPLETION');
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].status, 'yes');
});
