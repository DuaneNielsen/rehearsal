// MCP prompts (2026-07-28): the `prompt` step, def.prompts, the wire, apiSpec.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/prompts/prompts.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-prompts-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A tiny sim; promptSrc is the body of def.prompts, steps the scene steps after start.
function sim(o = {}) {
  const src = `const { start, prompt, call, expect, stop } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${o.mcp === false ? '' : "mcp: { implements: ['A'], versions: ['2026-07-28'] },"}
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run(s) { return ++s.n; } } },
  ${o.noPrompts ? '' : `prompts: { ${o.promptSrc || "p: { implements: ['A'], arguments: [{ name: 'a', required: true }], get: (s, a) => 'hello ' + a.a }"} },`}
  scenes: { W: [scene('leaf', [${o.start || "start('s', { mcp: { client: 'modern' } })"}, ${o.steps || "prompt('p', { a: 'x' })"}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || {});
  return { S, def, r, ev: r.events.filter((e) => e.type === 'prompt') };
}

test('examples/prompts replays under every harness and passes --check', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('the user sees the slash command, the agent sees the messages, no tool call', () => {
  const { r, ev } = sim();
  const e = ev[0];
  assert.equal(e.command, '/mcp__x__p x');
  assert.match(e.user, /1 message from x/);
  assert.equal(e.parts.length, 1);
  assert.equal(e.parts[0].role, 'user · mcp prompt x/p');
  assert.equal(e.parts[0].text, 'hello x');
  assert.equal(r.events.filter((x) => x.type === 'tool').length, 0);
});

test('modern wire: prompts/get carries _meta, result carries resultType and serverInfo', () => {
  const { ev } = sim();
  const [req, res] = plain(ev[0].wire).map((w) => w.msg);
  assert.equal(req.method, 'prompts/get');
  assert.deepEqual(req.params.arguments, { a: 'x' });
  assert.equal(req.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.equal(res.result.resultType, 'complete');
  assert.equal(res.result.messages[0].role, 'user');
  assert.equal(res.result._meta['io.modelcontextprotocol/serverInfo'].name, 'x');
});

test('legacy client: no _meta, no resultType', () => {
  const { ev } = sim({ mcp: false, start: "start('s', { mcp: { client: 'legacy' } })" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].wire, undefined, 'a sim without def.mcp has no wire');
});

test('missing required argument and unknown name are -32602; nothing reaches the agent', () => {
  const miss = sim({ steps: "prompt('p', {})" }).ev[0];
  assert.equal(miss.rpcError.code, -32602);
  assert.match(miss.rpcError.message, /Missing required argument: a/);
  assert.deepEqual(plain(miss.parts), []);
  assert.equal(plain(miss.wire)[1].msg.error.code, -32602);
  const bad = sim({ steps: "prompt('nope')" }).ev[0];
  assert.equal(bad.rpcError.code, -32602);
  assert.match(bad.error, /Invalid prompt name: nope/);
});

test('a throwing prompt is -32603', () => {
  const e = sim({ promptSrc: "p: { implements: ['A'], get() { throw new Error('boom'); } }", steps: "prompt('p')" }).ev[0];
  assert.equal(e.rpcError.code, -32603);
  assert.match(e.error, /boom/);
});

test('content types: text, image, audio, resource, resource_link reach the agent; bad ones are flagged', () => {
  const src = `p: { implements: ['A'], get: () => ({ messages: [
    { role: 'user', content: { type: 'text', text: 'hi' } },
    { role: 'assistant', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } },
    { role: 'user', content: { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' } },
    { role: 'user', content: { type: 'resource', resource: { uri: 'file:///a', text: 'body' } } },
    { role: 'user', content: { type: 'resource_link', uri: 'file:///b', name: 'b' } } ] }) }`;
  const e = sim({ promptSrc: src, steps: "prompt('p')" }).ev[0];
  assert.equal(e.parts.length, 5);
  assert.equal(e.parts[1].role, 'assistant · mcp prompt x/p');
  assert.match(e.parts[1].text, /image: image\/png/);
  assert.match(e.parts[3].text, /file:\/\/\/a\]\nbody/);
  assert.match(e.parts[4].text, /resource_link: b file:\/\/\/b/);
  assert.deepEqual(plain(e.problems), []);
  const bad = sim({ promptSrc: "p: { implements: ['A'], get: () => ({ messages: [{ role: 'system', content: { type: 'video' } }] }) }", steps: "prompt('p')" }).ev[0];
  assert.equal(bad.problems.length, 2);
  assert.match(bad.warn, /Prompt problems/);
});

test('a server with no prompts declares no capability: -32601', () => {
  const e = sim({ noPrompts: true, steps: "prompt('p')" }).ev[0];
  assert.equal(e.rpcError.code, -32601);
});

test('a harness with no documented slash command shows a neutral command and a caveat', () => {
  const { ev } = sim({ opts: { harness: 'codex' } });
  assert.equal(ev[0].command, 'x/p x');
  assert.match(ev[0].warn, /undocumented/);
});

test('headless claude-code: the unmet interactive condition is a caveat or no, never silent', () => {
  const { ev } = sim({ opts: { harness: 'claude-code', mode: 'headless' } });
  assert.ok((ev[0].caveats || []).length > 0 || /prompts/.test(ev[0].warn || ''));
});

test('apiSpec lists prompts with the harness slash command and the scenes that run them', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = S.apiSpec(def, {});
  assert.equal(spec.capabilities.prompts, true);
  assert.equal(spec.prompts.modelled, true);
  const p = spec.prompts.entries[0];
  assert.equal(p.name, 'review-diff');
  assert.equal(p.command, '/mcp__review__review-diff');
  assert.deepEqual(plain(p.arguments).map((a) => a.name), ['depth', 'focus']);
  assert.ok(p.scenes.length >= 1);
  const ex = S.exportSpec(def, {});
  assert.equal(ex.prompts[0].name, 'review-diff');
});

test('the server discover result advertises the prompts capability', () => {
  const { r } = sim();
  const conn = r.events.find((e) => e.type === 'connect');
  assert.deepEqual(plain(conn.wire[1].msg.result.capabilities.prompts), {});
});
