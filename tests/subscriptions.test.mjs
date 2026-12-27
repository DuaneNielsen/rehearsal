// MCP subscriptions/listen (2026-07-28 core): the listen, listChanged, resourceUpdated and
// endListen steps, the ack subset, subscriptionId tagging, and how it differs from Events.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SUB = 'io.modelcontextprotocol/subscriptionId';
const plain = (v) => JSON.parse(JSON.stringify(v));
let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-subs-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim(steps, { offer = "{ toolsListChanged: true, resourcesListChanged: true, resourceSubscriptions: ['r://a'] }", opts = {}, mcp = '' } = {}) {
  const src = `const { start, call, stop, connect, listen, listChanged, resourceUpdated, endListen, subscribe, push, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28', '2025-11-25'], subscriptions: ${offer}${mcp} },
  events: { e: { implements: ['A'], doc: 'd' } },
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), ${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, opts);
  const of = (t) => r.events.filter((e) => e.type === t);
  return { S, def, r, listens: of('listen'), changes: of('list-changed'), ends: of('listen-end'), connects: of('connect') };
}

test('examples/subscriptions replays and passes under every harness', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/subscriptions/subscriptions.sim.js'));
  for (const harness of Object.keys(S.harnesses)) {
    // Codex acts on list_changed only with a feature flag; without it the refresh requirement breaks.
    const a = S.analyze(def, harness === 'codex' ? { harness, optIns: ['--enable mcp_tool_list_changed'] } : { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const plainCodex = S.analyze(def, { harness: 'codex' });
  assert.deepEqual([...plainCodex.rows.filter((r) => r.state === 'broken').map((r) => r.id)], ['REFRESH']);
});

test('listen: the request carries _meta and the filter; the ack is the first message and carries the request id', () => {
  const { listens } = sim("listen({ toolsListChanged: true }, { name: 'n' })");
  const [req, ack] = plain(listens[0].wire).map((w) => w.msg);
  assert.equal(req.method, 'subscriptions/listen');
  assert.deepEqual(req.params.notifications, { toolsListChanged: true });
  assert.equal(req.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.equal(ack.method, 'notifications/subscriptions/acknowledged');
  assert.equal(ack.params._meta[SUB], req.id);
  assert.deepEqual(plain(ack.params.notifications), { toolsListChanged: true });
  assert.equal(listens[0].id, req.id);
  assert.equal(listens[0].user, null, 'neither the user nor the agent sees the stream');
  assert.deepEqual(plain(listens[0].parts), []);
});

test('ack is the subset the server honours; the rest is reported dropped', () => {
  const { listens } = sim("listen({ toolsListChanged: true, promptsListChanged: true, resourceSubscriptions: ['r://a', 'r://z'] })");
  assert.deepEqual(plain(listens[0].ack), { toolsListChanged: true, resourceSubscriptions: ['r://a'] });
  assert.deepEqual([...listens[0].dropped], ['promptsListChanged', 'resourceSubscriptions: r://z']);
  assert.match(listens[0].warn, /did not honour/);
});

test('a server that offers nothing sends an empty ack and says so; false flags are not honoured', () => {
  const { listens } = sim("listen({ toolsListChanged: false })", { offer: '{ toolsListChanged: false }' });
  assert.deepEqual(plain(listens[0].ack), {});
  assert.match(listens[0].warn, /empty/);
});

test('default offer: tools list changes when the server has tools, nothing else', () => {
  const { listens } = sim("listen({ toolsListChanged: true, resourcesListChanged: true })", { offer: 'undefined' });
  assert.deepEqual(plain(listens[0].ack), { toolsListChanged: true });
});

test('listChanged: delivered only where acknowledged, tagged with each subscription id; tools re-list for the agent', () => {
  const { changes, listens } = sim("listen({ toolsListChanged: true }), listen({ toolsListChanged: true }), listen({ resourcesListChanged: true }), listChanged('tools')");
  const c = changes[0];
  assert.deepEqual([...c.delivered], [listens[0].id, listens[1].id]);
  assert.deepEqual(plain(c.wire).map((w) => w.msg.params._meta[SUB]), [listens[0].id, listens[1].id]);
  assert.equal(c.wire[0].msg.method, 'notifications/tools/list_changed');
  assert.equal(c.user, null);
  assert.equal(c.parts.length, 1);
  assert.match(c.parts[0].role, /tool definitions/);
});

test('listChanged: a type nobody asked for is not sent, and the agent learns nothing', () => {
  const { changes } = sim("listen({ resourcesListChanged: true }), listChanged('tools'), listChanged('prompts')");
  for (const c of changes) {
    assert.deepEqual([...c.delivered], []);
    assert.equal(c.wire, undefined);
    assert.deepEqual(plain(c.parts), []);
    assert.match(c.warn, /MUST NOT send/);
  }
});

test('listChanged: change() runs against the world state even when nothing is delivered; unknown list is an error', () => {
  const { r, changes } = sim("listChanged('widgets'), listChanged('tools', { change: (s) => { s.n = 9; } })");
  assert.match(changes[0].error, /unknown list/);
  assert.equal(r.state.n, 9);
});

test('resourceUpdated reaches only subscriptions that acknowledged the URI', () => {
  const { changes, listens } = sim("listen({ resourceSubscriptions: ['r://a'] }), listen({ toolsListChanged: true }), resourceUpdated('r://a'), resourceUpdated('r://b')");
  assert.deepEqual([...changes[0].delivered], [listens[0].id]);
  assert.equal(changes[0].wire[0].msg.method, 'notifications/resources/updated');
  assert.equal(changes[0].wire[0].msg.params.uri, 'r://a');
  assert.deepEqual([...changes[1].delivered], []);
  assert.match(changes[1].warn, /r:\/\/b/);
});

test('endListen: cancel, graceful close and drop; a closed subscription stops receiving', () => {
  const { ends, changes, listens } = sim("listen({ toolsListChanged: true }, { name: 'a' }), listen({ toolsListChanged: true }, { name: 'b' }), listen({ toolsListChanged: true }, { name: 'c' }), endListen('a', 'cancel'), endListen(" + "'b', 'server'), endListen('c', 'drop'), endListen('a'), listChanged('tools')");
  const [a, b, c, again] = ends;
  assert.equal(a.wire[0].dir, 'client → server');
  assert.equal(a.wire[0].msg.method, 'notifications/cancelled');
  assert.equal(a.wire[0].msg.params.requestId, listens[0].id);
  assert.equal(b.wire[0].msg.id, listens[1].id);
  assert.equal(b.wire[0].msg.result.resultType, 'complete');
  assert.equal(b.wire[0].msg.result._meta[SUB], listens[1].id);
  assert.equal(c.wire, undefined);
  assert.match(c.warn, /MUST re-send subscriptions\/listen/);
  assert.match(again.error, /already closed/);
  assert.deepEqual([...changes[0].delivered], []);
});

test('a reconnect ends every open subscription and the connect event says to listen again', () => {
  const { connects, changes, r } = sim("listen({ toolsListChanged: true }, { name: 'n' }), connect({ client: 'modern' }), listChanged('tools')");
  assert.match(connects[1].warn, /ended 1 open subscription\(s\) \(n\).*MUST re-send/);
  assert.deepEqual([...changes[0].delivered], []);
  assert.ok(!r.events.filter((e) => e.type === 'connect')[0].warn);
});

test('listen on a legacy connection answers -32601; on a failed connection it errors; the stream opens nothing', () => {
  const legacy = sim("connect({ client: 'legacy' }), listen({ toolsListChanged: true }), listChanged('tools')");
  assert.equal(legacy.listens[0].ok, false);
  assert.equal(legacy.listens[0].rpcError.code, -32601);
  assert.deepEqual([...legacy.changes[0].delivered], []);
  const bad = sim("connect({ client: 'modern', versions: ['2099-01-01'] }), listen({ toolsListChanged: true })");
  assert.equal(bad.listens[0].ok, false);
  assert.match(bad.listens[0].error, /not connected/);
});

test('filter problems: request-scoped types, unknown fields and bad types are flagged and open nothing', () => {
  const { listens } = sim("listen({ progress: true }), listen({ bogus: 1 }), listen({ toolsListChanged: 'yes' }), listen({ resourceSubscriptions: 'r://a' })");
  assert.match(listens[0].problems[0], /request-scoped/);
  assert.match(listens[1].problems[0], /unknown filter field/);
  assert.match(listens[2].problems[0], /must be a boolean/);
  assert.match(listens[3].problems[0], /array of URI strings/);
  assert.equal(listens.filter((l) => l.ok && Object.keys(l.ack).length).length, 0);
});

test('Events (subscribe, push) stay a separate mechanism: no subscriptionId, no listen events', () => {
  const { r, listens } = sim("subscribe('e'), push('e', 'p')");
  assert.equal(listens.length, 0);
  assert.ok(r.events.some((e) => e.type === 'event-sub'));
  assert.ok(!JSON.stringify(r.events.filter((e) => e.type === 'push' || e.type === 'event-sub')).includes(SUB));
});

test('harness support: delivery follows SUBSCRIPTIONS.list_changed, the stream is no for gemini-cli and unknown elsewhere', () => {
  const steps = "listen({ toolsListChanged: true }), listChanged('tools')";
  const cc = sim(steps);
  assert.ok(cc.listens[0].caveats.some((c) => /SUBSCRIPTIONS|subscriptions\/listen/i.test(c) && /unknown|undocumented|not documented/i.test(c)), `${cc.listens[0].caveats}`);
  for (const h of Object.keys(cc.S.harnesses)) {
    const sel = cc.S.selectionOf(cc.def, { harness: h });
    assert.equal(cc.S.resolveSupport(h, 'SUBSCRIPTIONS.listen_rpc', sel).status, h === 'gemini-cli' ? 'no' : 'unknown', h);
  }
  // claude -p only refreshes the tool list: list_changed is partial there, so the event carries a caveat.
  const headless = sim(steps, { opts: { harness: 'claude-code', mode: 'headless' } });
  assert.ok(headless.changes[0].caveats.length > 0);
  // Codex only logs list_changed unless the feature flag is on: a warning without it, a caveat with it.
  const codex = sim(steps, { opts: { harness: 'codex' } });
  assert.match(codex.changes[0].warn, /does not act on list-changed/);
  const flagged = sim(steps, { opts: { harness: 'codex', optIns: ['--enable mcp_tool_list_changed'] } });
  assert.ok(flagged.changes[0].caveats.length > 0);
});

test('apiSpec lists the subscription offer and the scenes that exercise it', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/subscriptions/subscriptions.sim.js'));
  const spec = S.apiSpec(def);
  assert.equal(spec.subscriptions.modelled, true);
  assert.deepEqual(plain(spec.subscriptions.offer), { toolsListChanged: true, promptsListChanged: false, resourcesListChanged: false, resourceSubscriptions: ['board://status'] });
  assert.ok(spec.subscriptions.scenes['subscriptions/listen'].length >= 5);
  assert.ok(spec.subscriptions.scenes['notifications/tools/list_changed'].length >= 2);
  assert.ok(spec.subscriptions.scenes['notifications/resources/updated'].length >= 1);
  const none = sim("listen({})").S.apiSpec(sim("listen({})").def);
  assert.equal(none.subscriptions.modelled, true);
});

test('a sim that does not use subscriptions replays exactly as before (no listen state in its events)', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/mail/mail.sim.js'));
  const r = S.run(def, S.nodes(def)[0].id);
  assert.ok(r.events.every((e) => !['listen', 'list-changed', 'listen-end'].includes(e.type)));
});

// ---- list changes have an agent effect (opt-in: listChanged(what, { refetch: true })) ----
function refetchSim(steps, opts = {}) {
  const src = `const { start, call, stop, connect, listen, listChanged, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], subscriptions: { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true } },
  worlds: { W: () => ({ unlocked: false }) },
  tools: {
    t: { implements: ['A'], doc: 'always there', run() { return 1; } },
    admin: { implements: ['A'], doc: 'appears when unlocked', enabled: (s) => s.unlocked, run() { return 2; } },
  },
  prompts: { p: { implements: ['A'], get() { return { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }] }; } } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), listen({ toolsListChanged: true, promptsListChanged: true }), ${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, opts);
  return { S, r, changes: r.events.filter((e) => e.type === 'list-changed') };
}
const UNLOCK = "{ change: (s) => { s.unlocked = true; }, refetch: true }";

test('listChanged refetch: the agent re-lists tools and its tool set gains the new tool', () => {
  const { changes } = refetchSim(`listChanged('tools', ${UNLOCK})`);
  const c = changes[0];
  assert.deepEqual(plain(c.refetch.before), ['t']);
  assert.deepEqual(plain(c.refetch.added), ['admin']);
  assert.deepEqual(plain(c.agentTools), ['t', 'admin']);
  assert.equal(c.refetch.stale, false);
  assert.equal(c.refetch.wire[0].msg.method, 'tools/list');
  assert.deepEqual(plain(c.refetch.wire[1].msg.result.tools).map((t) => t.name), ['t', 'admin']);
  assert.match(c.parts[0].text, /appears when unlocked/);
});

test('listChanged refetch: a harness that does not refresh that list leaves the agent stale', () => {
  const { changes } = refetchSim("listChanged('prompts', { refetch: true })", { harness: 'claude-code', mode: 'headless' });
  const c = changes[0];
  assert.equal(c.refetch.method, 'prompts/list');
  assert.equal(c.refetch.stale, true);
  assert.match(c.warn, /stale/);
  const tools = refetchSim(`listChanged('tools', ${UNLOCK})`, { harness: 'claude-code', mode: 'headless' }).changes[0];
  assert.equal(tools.refetch.stale, false);
});

test('listChanged refetch: a partial harness shows the refetch with a caveat; nothing delivered means no refetch', () => {
  const { changes } = refetchSim(`listChanged('tools', ${UNLOCK})`, { harness: 'codex', optIns: ['--enable mcp_tool_list_changed'] });
  assert.ok(changes[0].caveats.length > 0);
  assert.deepEqual(plain(changes[0].agentTools), ['t', 'admin']);
  const none = refetchSim("listChanged('resources', { refetch: true })").changes[0];
  assert.equal(none.refetch, undefined);
  assert.equal(none.agentTools, undefined);
});
