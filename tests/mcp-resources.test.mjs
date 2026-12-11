// MCP resources (2026-07-28): the engine's resource steps, def.resources / def.resourceTemplates,
// the apiSpec resources section, and mcp.mjs's own resources answers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';
import { createHandler } from '../mcp.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/resources/resources.sim.js');
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-res-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A tiny sim with resources; body is spliced into AgentSim.define, steps is the scene body.
function sim({ body = '', steps, opts = {}, mcp = "mcp: { versions: ['2026-07-28'], implements: ['A'] }," } = {}) {
  const src = `const { start, stop, expect, connect, listResources, readResource, watchResources, resourceNotify } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, ${mcp}
  worlds: { W: () => ({ v: 'one' }) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  ${body}
  scenes: { W: [AgentSim.scene('leaf', [${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, opts);
  return { S, def, r, ev: (type) => r.events.filter((e) => e.type === type), a: S.analyze(def, opts) };
}

test('examples/resources replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

const R1 = "resources: { a: { uri: 'x://a', name: 'A', text: (s) => s.v, mimeType: 'text/plain', implements: ['A'] }, b: { uri: 'x://b', name: 'B', text: 'bb' }, c: { uri: 'x://c', name: 'C', text: 'cc', annotations: { audience: ['assistant'] } } },";

test('list: follows the cursor across pages, carries ttlMs/cacheScope, hides assistant-only from the picker, adds nothing to context', () => {
  const { ev } = sim({
    body: `${R1} resourcesConfig: { pageSize: 2, ttlMs: 60000, cacheScope: 'private' },`,
    steps: "start('s', { mcp: { client: 'modern' } }), listResources()",
  });
  const l = ev('resources-list')[0];
  assert.equal(l.pages, 2);
  assert.equal(l.entries.length, 3);
  assert.deepEqual(plain(l.shown), ['x://a', 'x://b']);
  assert.equal(l.parts.length, 0);
  assert.deepEqual(plain(l.cache), { ttlMs: 60000, cacheScope: 'private' });
  assert.equal(l.wire[1].msg.result.nextCursor, 'cur-2');
  assert.equal(l.wire[2].msg.params.cursor, 'cur-2');
  assert.equal(l.wire[0].msg.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.equal(l.wire[1].msg.result.resultType, 'complete');
});

test('read by the user attaches user context; by the agent it is a tool result; text reflects the state', () => {
  const { ev } = sim({ body: R1, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://a', { by: 'user' }), readResource('x://b', { by: 'agent' })" });
  const [u, ag] = ev('resource');
  assert.equal(u.ok, true);
  assert.equal(u.parts[0].role, 'user · attached resource x://a');
  assert.equal(u.resultText, 'one');
  assert.equal(u.wire[1].msg.result.contents[0].mimeType, 'text/plain');
  assert.deepEqual(plain(ag.parts.map((p) => p.role)), ['assistant · resources/read', 'user · tool_result']);
  assert.equal(ag.wire[1].msg.result.ttlMs, 0);
});

test('missing resource: -32602 on a modern connection, -32002 on a legacy one, never empty contents', () => {
  const modern = sim({ body: R1, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://zzz', { by: 'agent' })" });
  const m = modern.ev('resource')[0];
  assert.equal(m.ok, false);
  assert.equal(m.rpcError.code, -32602);
  assert.equal(m.wire[1].msg.result, undefined);
  const legacy = sim({
    body: R1, mcp: "mcp: { versions: ['2025-11-25'], implements: ['A'] },",
    steps: "start('s', { mcp: { client: 'legacy' } }), readResource('x://zzz', { by: 'agent' })",
  });
  const l = legacy.ev('resource')[0];
  assert.equal(l.rpcError.code, -32002);
  assert.equal(l.wire[1].msg.result, undefined);
  assert.equal('resultType' in l.wire[0].msg.params, false);
});

test('templates: RFC 6570 {var} and {+var} match; a null read is not found', () => {
  const body = `resourceTemplates: { f: { uriTemplate: 'x://files/{dir}/{name}', name: 'F', implements: ['A'], read: (s, v) => v.name === 'gone' ? null : v.dir + '|' + v.name },
    g: { uriTemplate: 'x://tree/{+path}', name: 'G', read: (s, v) => v.path } },`;
  const { ev } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } }), listResources({ templates: true }), readResource('x://files/a/b', {}), readResource('x://tree/p/q/r', {}), readResource('x://files/a/gone', {}), readResource('x://files/onlyone', {})" });
  const l = ev('resources-list')[0];
  assert.equal(l.entries.length, 2);
  assert.equal(l.wire[1].msg.result.resourceTemplates[0].uriTemplate, 'x://files/{dir}/{name}');
  const [a, b, gone, nomatch] = ev('resource');
  assert.equal(a.resultText, 'a|b');
  assert.equal(b.resultText, 'p/q/r');
  assert.equal(gone.rpcError.code, -32602);
  assert.equal(nomatch.rpcError.code, -32602);
});

test('audience annotations: a user pick of an assistant-only resource, and an agent read of a user-only one, are flagged', () => {
  const body = "resources: { a: { uri: 'x://a', text: 'a', annotations: { audience: ['assistant'] } }, u: { uri: 'x://u', text: 'u', annotations: { audience: ['user'] } } },";
  const { ev } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://a', { by: 'user' }), readResource('x://u', { by: 'agent' }), readResource('x://u', { by: 'user' })" });
  const [a, u, ok] = ev('resource');
  assert.equal(a.problems.length, 1);
  assert.match(a.warn, /assistant only/);
  assert.equal(u.problems.length, 1);
  assert.equal(ok.problems.length, 0);
});

test('a read can return input_required; the retry carries inputResponses and requestState; a decline ends it', () => {
  const ask = "{ message: 'Which?', requestedSchema: { type: 'object', properties: { e: { type: 'string' } } } }";
  const body = `resources: { r: { uri: 'x://r', text: 'secret runbook', ask: ${ask} } },`;
  const { ev } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://r', { answer: { action: 'accept', content: { e: 'prod' } } }), readResource('x://r', { answer: { action: 'decline' } })" });
  const [done, declined] = ev('resource');
  assert.equal(done.wire.length, 4);
  assert.equal(done.wire[1].msg.result.resultType, 'input_required');
  assert.equal(done.wire[1].msg.result.inputRequests.ask.method, 'elicitation/create');
  assert.deepEqual(plain(done.wire[2].msg.params.inputResponses.ask), { action: 'accept', content: { e: 'prod' } });
  assert.equal(done.wire[2].msg.params.requestState, done.wire[1].msg.result.requestState);
  assert.equal(done.ok, true);
  assert.equal(declined.ok, false);
  assert.equal(declined.declined, true);
  assert.ok(!declined.resultText.includes('secret runbook'));
});

test('notifications: dropped without a listen stream, delivered once watched, capability gates both', () => {
  const body = `${R1} resourcesConfig: { subscribe: true },`;
  const { ev } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } }), resourceNotify('updated', 'x://a'), watchResources({ uris: ['x://a'] }), resourceNotify('updated', 'x://a'), resourceNotify('updated', 'x://b'), resourceNotify('list_changed')" });
  const n = ev('resource-notify');
  assert.deepEqual(plain(n.map((x) => x.delivered)), [false, true, false, false]);
  assert.match(n[0].why, /no subscriptions\/listen stream/);
  assert.match(n[3].why, /no resources.listChanged/);
  assert.equal(n[1].wire[0].msg.method, 'notifications/resources/updated');
  const w = ev('resource-watch')[0];
  assert.deepEqual(plain(w.wire[0].msg.params.notifications), { resourceSubscriptions: ['x://a'] });
  assert.equal(w.wire[1].msg.method, 'notifications/subscriptions/acknowledged');
  const nosub = sim({ body: R1, steps: "start('s', { mcp: { client: 'modern' } }), watchResources({ uris: ['x://a'], list: true })" }).ev('resource-watch')[0];
  assert.equal(nosub.problems.length, 2);
});

test('server/discover advertises the resources capability from def.resources and resourcesConfig', () => {
  const { ev } = sim({ body: `${R1} resourcesConfig: { listChanged: true, subscribe: true },`, steps: "start('s', { mcp: { client: 'modern' } })" });
  const c = ev('connect')[0];
  assert.deepEqual(plain(c.wire[1].msg.result.capabilities.resources), { listChanged: true, subscribe: true });
  const none = sim({ steps: "start('s', { mcp: { client: 'modern' } })" }).ev('connect')[0];
  assert.equal(none.wire[1].msg.result.capabilities.resources, undefined);
});

test('a server with explicit capabilities and no resources answers -32601 to resources/list', () => {
  const { ev } = sim({ body: R1, mcp: "mcp: { versions: ['2026-07-28'], implements: ['A'], capabilities: { tools: {} } },", steps: "start('s', { mcp: { client: 'modern' } }), listResources()" });
  assert.equal(ev('resources-list')[0].rpcError.code, -32601);
});

test('harness support: claude-code headless carries the partial-resources caveat; an unsupported harness warns', () => {
  const s = sim({ body: R1, opts: { harness: 'claude-code', mode: 'headless' }, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://a', {})" });
  const e = s.ev('resource')[0];
  assert.ok(e.caveats.some((c) => /resource mention stays plain text/.test(c)), JSON.stringify(e.caveats));
  const { S } = s;
  const no = Object.keys(S.harnesses).filter((h) => S.supportMatrix(h, {}).find((x) => x.feature === 'RESOURCES').status === 'no');
  for (const h of no) {
    const w = sim({ body: R1, opts: { harness: h }, steps: "start('s', { mcp: { client: 'modern' } }), readResource('x://a', {})" }).ev('resource')[0];
    assert.match(w.warn, /does not offer MCP resources/, h);
  }
});

test('declaration problems: bad uri, duplicate uri, bad annotations, bad template, no body', () => {
  const body = `resources: {
      a: { uri: 'not a uri', text: 'a' }, b: { uri: 'x://d', text: 'b' }, c: { uri: 'x://d', text: 'c', annotations: { audience: ['robot'], priority: 2, lastModified: 'yesterday' } }, d: { uri: 'x://e' } },
    resourceTemplates: { t: { uriTemplate: 'x://{oops', read() { return ''; } } },`;
  const { a } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } })" });
  const text = a.problems.join('\n');
  for (const re of [/not an absolute RFC 3986 URI/, /also declared by b/, /audience must be a list/, /priority must be/, /ISO 8601/, /neither text nor blob/, /not a valid RFC 6570/]) assert.match(text, re);
});

test('apiSpec lists resources and templates with the scenes that read them; sims without resources stay unmodelled', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = S.apiSpec(def, {});
  assert.equal(spec.capabilities.resources, true);
  assert.equal(spec.resources.modelled, true);
  assert.deepEqual(plain(spec.resources.capability), { listChanged: true, subscribe: true });
  const readme = spec.resources.entries.find((r) => r.uri === 'docs://readme');
  assert.equal(readme.annotations.priority, 0.9);
  assert.ok(readme.scenes.length >= 1);
  const tpl = spec.resources.templates[0];
  assert.equal(tpl.uriTemplate, 'docs://pages/{slug}');
  assert.ok(tpl.scenes.length >= 1);
  const mail = loadSim(MAIL_SIM);
  assert.equal(mail.S.apiSpec(mail.def, {}).resources.modelled, false);
  // The JSON export carries the read events.
  const ex = S.exportSpec(def, {});
  const evs = ex.scenes ? ex.scenes.flatMap((x) => x.events) : ex.leaves.flatMap((x) => x.events);
  assert.ok(evs.some((e) => e.type === 'resource' && e.uri === 'docs://readme' && e.ok));
});

test('mcp.mjs: resources/templates/list answers, unknown uri is -32602 modern and -32002 legacy', async () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const h = createHandler({ simPath: MAIL_SIM });
  const t = await h({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list', params: { _meta: meta } });
  assert.deepEqual(plain(t.result.resourceTemplates), []);
  assert.equal(t.result.resultType, 'complete');
  assert.equal(t.result.cacheScope, 'public');
  const m = await h({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'rehearsal://nope', _meta: meta } });
  assert.equal(m.error.code, -32602);
  const hl = createHandler({ simPath: MAIL_SIM });
  await hl({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  const l = await hl({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'rehearsal://nope' } });
  assert.equal(l.error.code, -32002);
});

test('resource notifications share the one subscriptions/listen registry with listen/resourceUpdated', () => {
  const body = `${R1} resourcesConfig: { subscribe: true, listChanged: true },`;
  const steps = "start('s', { mcp: { client: 'modern' } }), watchResources({ uris: ['x://a'], name: 'watch' }), AgentSim.steps.listen({ resourcesListChanged: true }), AgentSim.steps.resourceUpdated('x://a'), resourceNotify('list_changed'), AgentSim.steps.endListen('watch', 'cancel'), resourceNotify('updated', 'x://a')";
  const { ev } = sim({ body, steps });
  const w = ev('resource-watch')[0];
  const l = ev('listen')[0];
  assert.equal(w.ok, true);
  assert.deepEqual(plain(w.ack), { resourceSubscriptions: ['x://a'] });
  // resourceUpdated reaches the stream watchResources opened, tagged with its subscriptionId.
  const upd = ev('list-changed').find((e) => e.what === 'resource');
  assert.deepEqual(plain(upd.delivered), [w.id]);
  assert.equal(upd.wire[0].msg.params._meta['io.modelcontextprotocol/subscriptionId'], w.id);
  // resourceNotify('list_changed') reaches the stream listen() opened.
  const n = ev('resource-notify');
  assert.deepEqual(plain(n[0].to), [l.id]);
  assert.equal(n[0].wire[0].msg.params._meta['io.modelcontextprotocol/subscriptionId'], l.id);
  // Ending the watch stream through endListen stops resourceNotify delivering to it.
  assert.equal(ev('listen-end')[0].id, w.id);
  assert.equal(n[1].delivered, false);
});

test('server/discover merges tools listChanged, resources and prompts into one capabilities object', () => {
  const body = `${R1} resourcesConfig: { subscribe: true }, prompts: { p: { implements: ['A'], get: () => 'hi' } },`;
  const mcp = "mcp: { versions: ['2026-07-28'], implements: ['A'], listChanged: true },";
  const c = sim({ body, mcp, steps: "start('s', { mcp: { client: 'modern' } })" }).ev('connect')[0];
  assert.deepEqual(plain(c.wire[1].msg.result.capabilities), { tools: { listChanged: true }, resources: { subscribe: true }, prompts: {} });
});

test('the expect callback gets one 7th argument naming the last event of each MCP step family', () => {
  const body = `${R1} resourcesConfig: { subscribe: true },`;
  const steps = "start('s', { mcp: { client: 'modern' } }), watchResources({ uris: ['x://a'] }), readResource('x://a'), expect('A', 'last', (s, r, t, h, p, c, last) => last.subscription.type === 'resource-watch' && last.resource.type === 'resource' && last.listTools === null && last.prompt === null && last.transport === null)";
  const { r } = sim({ body, steps });
  const checks = r.checks.filter((c) => c.label === 'last');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].pass, true);
});
