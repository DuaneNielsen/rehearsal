// MCP 2026-07-28 deprecated and removed features: roots, sampling, logging, removed requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/deprecated/deprecated.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-dep-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-tool sim: o.run is the tool body, o.steps the scene steps (after start), o.mcp the def.mcp text.
function sim(o) {
  const src = `const { start, user, logCall, removed, mrtr, stop, expect } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: ${o.mcp || "{ implements: ['A'], versions: ['2026-07-28'] }"},
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A'], ${o.logs === false ? '' : 'logs: true,'} doc: 'd', run(s, a, ctx) { ${o.run || "ctx.log('info', 'hi', 'lg'); return 1;"} } } },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { mcp: ${o.client || "{ client: 'modern' }"} }), user('go'), ${o.steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { S, def, r, ev: r.events.filter((e) => e.type === 'tool' || e.type === 'removed' || e.type === 'mrtr').pop(), a: S.analyze(def) };
}
const msgs = (ev) => ev.wire.filter((w) => w.msg.method === 'notifications/message').map((w) => w.msg.params);

test('examples/deprecated replays: every scene passes under every harness, no gaps', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def).filter((x) => x.leaf)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('logging: no logLevel in _meta means no notifications/message at all', () => {
  const { ev } = sim({ steps: 'logCall("t", {})' });
  assert.equal(msgs(ev).length, 0);
  assert.equal(ev.logging.mode, 'none');
  assert.equal(ev.logging.dropped, 1);
  assert.match(ev.warn, /MUST NOT send notifications\/message/);
  assert.equal(ev.wire[0].msg.params._meta['io.modelcontextprotocol/logLevel'], undefined);
});

test('logging: the per-request level filters, lines precede the response, the agent sees only the result', () => {
  const run = "ctx.log('debug', 'd'); ctx.log('warning', 'w', 'lg'); ctx.log('emergency', { x: 1 }); return 7;";
  const { ev } = sim({ run, steps: 'logCall("t", {}, { logLevel: "warning" })' });
  assert.deepEqual(plain(msgs(ev)), [{ level: 'warning', logger: 'lg', data: 'w' }, { level: 'emergency', data: { x: 1 } }]);
  assert.equal(ev.wire[0].msg.params._meta['io.modelcontextprotocol/logLevel'], 'warning');
  const kinds = ev.wire.map((w) => w.msg.method || (w.msg.result ? 'response' : '?'));
  assert.deepEqual(plain(kinds), ['tools/call', 'notifications/message', 'notifications/message', 'response']);
  assert.equal(ev.parts.length, 2);
  assert.ok(ev.parts.every((p) => !/emergency/.test(p.text)));
  assert.deepEqual(plain(ev.deprecations.map((f) => [f.method, f.level])), [['notifications/message', 'warning']]);
});

test('logging: an unknown level is -32602 and the tool does not run', () => {
  const { ev } = sim({ run: "globalThis.__ran = true; return 1;", steps: 'logCall("t", {}, { logLevel: "loud" })' });
  assert.equal(ev.rpcError.code, -32602);
  assert.equal(msgs(ev).length, 0);
});

test('logging: a server that logs without declaring the capability is a problem', () => {
  const { ev } = sim({ logs: false, steps: 'logCall("t", {}, { logLevel: "debug" })' });
  assert.ok(ev.problems.some((p) => /without declaring the logging capability/.test(p)));
  const ok = sim({ logs: false, mcp: "{ implements: ['A'], versions: ['2026-07-28'], logging: true }", steps: 'logCall("t", {}, { logLevel: "debug" })' });
  assert.deepEqual(plain(ok.ev.problems), []);
});

test('logging/setLevel: -32601 and a flagged error on modern, works as a warning on legacy', () => {
  const m = sim({ steps: 'logCall("t", {}, { setLevel: "debug", expectRejected: true })' });
  assert.equal(m.ev.logging.setLevelRejected, true);
  assert.equal(m.ev.wire[1].msg.error.code, -32601);
  assert.equal(msgs(m.ev).length, 0);
  assert.deepEqual(plain(m.ev.deprecations.map((f) => `${f.method}:${f.level}`)), ['notifications/message:warning', 'logging/setLevel:error']);
  const l = sim({ mcp: "{ implements: ['A'], versions: ['2026-07-28', '2025-11-25'] }", client: "{ client: 'legacy' }", steps: 'logCall("t", {}, { setLevel: "info" })' });
  assert.equal(l.ev.logging.mode, 'setLevel');
  assert.equal(msgs(l.ev).length, 1);
  assert.deepEqual(plain(l.ev.deprecations.map((f) => `${f.method}:${f.level}`)), ['notifications/message:warning', 'logging/setLevel:warning']);
});

test('removed requests: modern rejects ping and ignores the roots notification, legacy serves them', () => {
  const ping = sim({ steps: 'removed("ping", { expectRejected: true })' });
  assert.equal(ping.ev.outcome, 'rejected');
  assert.equal(ping.ev.rpcError.code, -32601);
  assert.deepEqual(plain(ping.ev.parts), []);
  const note = sim({ steps: 'removed("notifications/roots/list_changed", { expectRejected: true })' });
  assert.equal(note.ev.outcome, 'ignored');
  assert.ok(!note.ev.wire.some((w) => w.dir === 'server → client'));
  const init = sim({ steps: 'removed("initialize", { expectRejected: true })' });
  assert.equal(init.ev.rpcError.code, -32022);
  const legacy = sim({ mcp: "{ implements: ['A'], versions: ['2026-07-28', '2025-11-25'] }", client: "{ client: 'legacy' }", steps: 'removed("ping")' });
  assert.equal(legacy.ev.outcome, 'served');
  assert.equal(legacy.ev.deprecations[0].level, 'warning');
  assert.equal(legacy.ev.deprecations[0].legacyOnly, true);
});

test('a requirement relying on a removed request is an error unless it expects the rejection', () => {
  const bad = sim({ steps: 'removed("ping", { implements: ["A"] })' });
  assert.ok(bad.a.problems.some((p) => /requirement A depends on ping .*removed in 2026-07-28/.test(p)), bad.a.problems.join('\n'));
  assert.deepEqual(plain(bad.a.deprecations.map((d) => [d.req, d.method, d.level])), [['A', 'ping', 'error']]);
  const shown = sim({ steps: 'removed("ping", { implements: ["A"], expectRejected: true })' });
  assert.deepEqual([...shown.a.problems], []);
  assert.equal(shown.a.deprecations[0].level, 'error');
  const legacy = sim({ mcp: "{ implements: ['A'], versions: ['2026-07-28', '2025-11-25'] }", client: "{ client: 'legacy' }", steps: 'removed("ping", { implements: ["A"] })' });
  assert.deepEqual([...legacy.a.problems], []);
  assert.equal(legacy.a.deprecations[0].level, 'warning');
});

test('an unknown method is not accepted by the removed step', () => {
  const { ev } = sim({ steps: 'removed("tools/list")' });
  assert.ok(ev.problems.some((p) => /not one of the requests removed/.test(p)));
  assert.deepEqual(plain(ev.deprecations), []);
});

test('mrtr: roots and sampling are warnings, includeContext joins them, and requirements pick them up', () => {
  const run = "const r = ctx.inputResponses; if (!r) return ctx.inputRequired({ inputRequests: { w: { method: 'roots/list' }, m: { method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'x' } }], maxTokens: 5, includeContext: 'allServers' } } } }); return 1;";
  const answers = "[{ w: { roots: [{ uri: 'file:///a' }] }, m: { role: 'assistant', content: { type: 'text', text: 't' }, model: 'm' } }]";
  const { ev, a } = sim({ run, client: "{ client: 'modern', capabilities: { roots: {}, sampling: { context: {} } } }", steps: `mrtr('t', {}, ${answers})` });
  assert.equal(ev.completed, true);
  assert.deepEqual(plain(ev.deprecations.map((f) => `${f.method}:${f.level}`)), ['roots/list:warning', 'sampling/createMessage:warning', 'sampling.includeContext:warning']);
  assert.match(ev.warn, /roots\/list \(roots\) is deprecated since 2026-07-28/);
  assert.deepEqual(plain(a.deprecations.map((d) => d.method)), ['roots/list', 'sampling/createMessage', 'sampling.includeContext']);
  assert.deepEqual([...a.problems], []);
});

test('an elicitation alone carries no deprecation flag', () => {
  const run = "const r = ctx.inputResponses; if (!r) return ctx.inputRequired({ inputRequests: { f: { method: 'elicitation/create', params: { message: 'n?', requestedSchema: { type: 'object', properties: { n: { type: 'string' } } } } } } }); return 1;";
  const { ev } = sim({ run, client: "{ client: 'modern', capabilities: { elicitation: { form: {} } } }", steps: "mrtr('t', {}, [{ f: { action: 'accept', content: { n: 'x' } } }])" });
  assert.equal(ev.deprecations, undefined);
});

test('apiSpec lists the deprecated and removed features the scenes use, with scenes; the export carries analysis', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = S.apiSpec(def);
  assert.equal(spec.deprecated.logging, true);
  assert.equal(spec.capabilities.tools, true);
  const by = Object.fromEntries(spec.deprecated.used.map((u) => [u.method, u]));
  assert.equal(by['roots/list'].level, 'warning');
  assert.equal(by['logging/setLevel'].status, 'removed');
  assert.equal(by.ping.status, 'removed');
  assert.ok(by['notifications/message'].scenes.length >= 2);
  const sp = S.exportSpec(def);
  assert.ok(sp.analysis.deprecations.some((d) => d.req === 'DEP-SETLEVEL' && d.level === 'error'));
  assert.equal(sp.mcp.capabilities.logging !== undefined, true);
});

test('an existing mrtr example now shows roots in the deprecated list', () => {
  const { r } = sim({ steps: 'logCall("t", {}, { logLevel: "info" })' });
  assert.ok(r.events.some((e) => e.deprecations));
  const plainSim = loadSim(join(ROOT, 'examples/mrtr/mrtr.sim.js'));
  const spec = plainSim.S.apiSpec(plainSim.def);
  assert.ok(spec.deprecated.used.some((u) => u.method === 'roots/list'));
});

// A resource that asks (readResource ask) raises the same flags as the mrtr step for roots and sampling.
function readAsk(ask, answer) {
  const src = `const { start, readResource, stop, expect } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, mcp: { versions: ['2026-07-28'] },
  worlds: { W: () => ({}) },
  resources: { r: { implements: ['A'], uri: 'x://r', name: 'r', text: 'body', ask: ${ask} } },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { mcp: { client: 'modern', capabilities: { elicitation: {}, roots: {}, sampling: {} } } }), readResource('x://r', { answer: ${answer} }), expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { ev: r.events.find((e) => e.type === 'resource'), a: S.analyze(def) };
}

test('readResource ask: a roots/list ask raises the deprecation flag, as mrtr does', () => {
  const { ev, a } = readAsk("{ method: 'roots/list' }", "{ action: 'accept', roots: [{ uri: 'file:///w' }] }");
  assert.equal(ev.wire[1].msg.result.inputRequests.ask.method, 'roots/list');
  assert.deepEqual(plain(ev.deprecations).map((f) => [f.method, f.status, f.level]), [['roots/list', 'deprecated', 'warning']]);
  assert.match(ev.warn, /roots\/list \(roots\) is deprecated/);
  assert.ok(a.deprecations.some((d) => d.method === 'roots/list'));
});

test('readResource ask: sampling and includeContext are flagged; plain elicitation is not', () => {
  const s = readAsk("{ method: 'sampling/createMessage', params: { messages: [], maxTokens: 5, includeContext: 'thisServer' } }", "{ action: 'accept' }");
  assert.deepEqual(plain(s.ev.deprecations).map((f) => f.method), ['sampling/createMessage', 'sampling.includeContext']);
  const e = readAsk("{ message: 'Env?', requestedSchema: { type: 'object', properties: {} } }", "{ action: 'accept', content: {} }");
  assert.equal(e.ev.deprecations, undefined);
  assert.ok(!e.ev.warn);
});
