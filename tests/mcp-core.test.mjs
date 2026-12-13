// MCP 2026-07-28 stateless core: the engine's protocol layer (connect step, def.mcp, tool
// requires) and mcp.mjs as a dual-era server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';
import { createHandler } from '../mcp.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CORE_SIM = join(ROOT, 'examples/mcp-core/mcp-core.sim.js');
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');
const PV = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const INFO = 'io.modelcontextprotocol/clientInfo';
const SINFO = 'io.modelcontextprotocol/serverInfo';
// The engine runs in a vm realm, so compare its objects as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-core-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A tiny sim with a protocol declaration; scenes and mcp are overridable.
function sim(o = {}) {
  const src = `const { start, user, call, say, stop, connect, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a', P: 'p' },
  ${o.noMcp ? '' : `mcp: ${o.mcp || "{ implements: ['P'], versions: ['2026-07-28'], instructions: 'Use t.' }"},`}
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', ${o.requires ? `requires: ${o.requires},` : ''} run(s) { s.n++; return s.n; } } },
  scenes: { W: [scene('leaf', [${o.steps || "start('s', { mcp: { client: 'modern' } }), call('t')"}, expect('A', 'ok', () => true), expect('P', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || {});
  return { S, def, r, connect: r.events.find((e) => e.type === 'connect'), tool: r.events.find((e) => e.type === 'tool'), tools: r.events.find((e) => e.type === 'tools') };
}

test('examples/mcp-core replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(CORE_SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), CORE_SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('modern connect: discover probe, instructions reach the agent, tools/call carries _meta, result carries resultType', () => {
  const { connect, tool, tools } = sim();
  assert.equal(connect.ok, true);
  assert.equal(connect.era, 'modern');
  assert.equal(connect.protocol, '2026-07-28');
  const [req, res] = connect.wire.map((w) => w.msg);
  assert.equal(req.method, 'server/discover');
  assert.equal(req.params._meta[PV], '2026-07-28');
  assert.deepEqual(plain(req.params._meta[CAPS]), {});
  assert.equal(req.params._meta[INFO].name, 'claude-code');
  assert.equal(res.result.resultType, 'complete');
  assert.deepEqual(plain(res.result.supportedVersions), ['2026-07-28']);
  assert.equal(res.result._meta[SINFO].name, 'x');
  assert.equal(res.result.ttlMs, 0);
  assert.equal(res.result.cacheScope, 'public');
  assert.deepEqual(plain(res.result.capabilities), { tools: {} });
  // Claude Code delivers server instructions as a system section.
  assert.match(connect.parts[0].text, /^# MCP Server Instructions\n\n## x\nUse t\.$/);
  assert.match(connect.user, /x MCP server connected \(protocol 2026-07-28 · x 0\.0\.0\)/);
  // Claude Code's sourced table (REHEARSAL-T-HARNESS-CLAUDE) declares CORE 'partial': the v2 runtime negotiates
  // 2026-07-28 only with servers that support it, depending on version and flag fetching. The step says so.
  assert.ok(connect.caveats.some((c) => /Stateless core.*only partly supported: The v2 client runtime/.test(c)), 'CORE support is partial, so the step says so');
  assert.equal(tools.parts.length, 1);
  const call = tool.wire[0].msg;
  assert.equal(call.method, 'tools/call');
  assert.equal(call.params._meta[PV], '2026-07-28');
  assert.ok(CAPS in call.params._meta);
  assert.notEqual(call.id, req.id, 'request ids are unique');
  const out = tool.wire[1].msg.result;
  assert.equal(out.resultType, 'complete');
  assert.equal(out._meta[SINFO].name, 'x');
  assert.equal(out.content[0].text, '1');
});

test('other harnesses get the instructions with a warning that the delivery is undocumented', () => {
  const { connect } = sim({ opts: { harness: 'codex' } });
  assert.equal(connect.ok, true);
  assert.match(connect.parts[0].text, /## x\nUse t\./);
  assert.match(connect.warn, /Codex CLI: how server instructions reach the model is undocumented/);
  assert.equal(connect.wire[0].msg.params._meta[INFO].name, 'codex');
});

test('-32022: a client retries with a mutual version, and fails without one; never falls back to initialize', () => {
  const ok = sim({ steps: "start('s', { mcp: { client: 'dual', versions: ['2027-01-15', '2026-07-28'] } }), call('t')" }).connect;
  assert.equal(ok.ok, true);
  assert.equal(ok.wire.length, 4);
  const e = ok.wire[1].msg.error;
  assert.equal(e.code, -32022);
  assert.deepEqual(plain(e.data), { supported: ['2026-07-28'], requested: '2027-01-15' });
  assert.equal(ok.wire[2].msg.params._meta[PV], '2026-07-28');
  const bad = sim({ steps: "start('s', { mcp: { client: 'dual', versions: ['2027-01-15'] } }), call('t')" });
  assert.equal(bad.connect.ok, false);
  assert.match(bad.connect.error, /no mutually supported protocol version/);
  assert.ok(bad.connect.wire.every((w) => w.msg.method !== 'initialize'), 'a modern error never falls back');
});

test('-32602: a request missing required _meta is malformed; a dual client then falls back and is refused by a modern-only server', () => {
  const { connect, tool, tools } = sim({ steps: "start('s', { mcp: { client: 'dual', omit: ['clientCapabilities'] } }), call('t')" });
  const msgs = connect.wire.map((w) => w.msg);
  assert.equal(msgs[1].error.code, -32602);
  assert.match(msgs[1].error.message, /io\.modelcontextprotocol\/clientCapabilities/);
  assert.equal(msgs[2].method, 'initialize');
  assert.equal(msgs[3].error.code, -32022);
  assert.match(msgs[3].error.message, /speaks MCP 2026-07-28/);
  assert.equal(connect.ok, false);
  assert.match(connect.user, /1 MCP server failed to connect · x/);
  // Not connected: no tool definitions in context, and the call never reaches the server.
  assert.equal(tools.parts.length, 0);
  assert.match(tools.warn, /not connected/);
  assert.equal(tool.error, 'No such tool available: mcp__x__t');
  assert.equal(tool.result, undefined);
});

test('a legacy-only server: modern client fails deterministically, dual-era client falls back to initialize', () => {
  const mcp = "{ implements: ['P'], versions: ['2025-11-25'], instructions: 'Old.' }";
  const modern = sim({ mcp });
  assert.equal(modern.connect.ok, false);
  assert.equal(modern.connect.wire[1].msg.error.code, -32601);
  assert.match(modern.connect.error, /looks legacy/);
  assert.equal(modern.r.state.n, 0, 'the tool never ran');
  const dual = sim({ mcp, steps: "start('s', { mcp: { client: 'dual' } }), call('t')" });
  assert.equal(dual.connect.ok, true);
  assert.equal(dual.connect.era, 'legacy');
  assert.equal(dual.connect.protocol, '2025-11-25');
  assert.match(dual.connect.parts[0].text, /Old\./);
  const req = dual.tool.wire[0].msg;
  assert.equal(req.params._meta, undefined, 'legacy requests carry no per-request _meta');
  assert.equal(dual.tool.wire[1].msg.result.resultType, undefined);
});

test('the harness protocol selection picks the client era when the step does not', () => {
  const legacy = sim({ steps: "start('s', { mcp: {} }), call('t')", opts: { protocol: '2025-06-18' } }).connect;
  assert.equal(legacy.client, 'legacy');
  assert.equal(legacy.wire[0].msg.method, 'initialize');
  assert.equal(legacy.wire[0].msg.params.protocolVersion, '2025-06-18');
  assert.equal(legacy.ok, false);
  const assumed = sim({ steps: "start('s', { mcp: {} }), call('t')" }).connect;
  assert.equal(assumed.client, 'dual');
  assert.match(assumed.warn, /assuming a dual-era client/);
});

test('-32021: a tool needing an undeclared client capability is refused and does not run', () => {
  const no = sim({ requires: '{ elicitation: {} }' });
  assert.equal(no.tool.rpcError.code, -32021);
  assert.deepEqual(plain(no.tool.rpcError.data.requiredCapabilities), { elicitation: {} });
  assert.match(no.tool.resultText, /^Error: MCP error -32021: /);
  assert.equal(no.r.state.n, 0);
  const yes = sim({ requires: '{ elicitation: {} }', steps: "start('s', { mcp: { client: 'modern', capabilities: { elicitation: {} } } }), call('t')" });
  assert.equal(yes.tool.error, null);
  assert.equal(yes.r.state.n, 1);
});

test('connect step reconnects mid-session and relists tools; sims without def.mcp keep no protocol layer', () => {
  const re = sim({ steps: "start('s', { mcp: { client: 'legacy' } }), call('t'), connect({ client: 'modern' }), call('t')" });
  const connects = re.r.events.filter((e) => e.type === 'connect');
  assert.deepEqual(plain(connects.map((c) => c.ok)), [false, true]);
  const calls = re.r.events.filter((e) => e.type === 'tool');
  assert.match(calls[0].error, /No such tool/);
  assert.equal(calls[1].error, null);
  assert.equal(re.r.events.filter((e) => e.type === 'tools' && e.parts.length).length, 1);
  const bare = sim({ noMcp: true, steps: "start('s'), call('t')" });
  assert.equal(bare.connect, undefined);
  assert.equal(bare.tool.wire, undefined);
  assert.equal(bare.S.exportSpec(bare.def).mcp, null);
});

test('analyze: a protocol declaration must cite a requirement, and the export carries it', () => {
  const bad = sim({ mcp: "{ versions: ['2026-07-28'] }" });
  assert.ok(bad.S.analyze(bad.def).problems.some((p) => /server protocol \(def\.mcp\) cites no requirement/.test(p)));
  const { S, def } = loadSim(CORE_SIM);
  const x = S.exportSpec(def);
  assert.equal(x.mcp.versions, 'per-world');
  assert.equal(x.mcp.serverInfo.name, 'deploy-desk');
  assert.ok('elicitation' in x.tools.find((t) => t.name === 'approve_deploy').requires);
  const leaf = x.scenes.find((s) => s.title === 'Approve without the elicitation capability');
  const ev = leaf.events.find((e) => e.type === 'tool' && e.tool === 'approve_deploy');
  assert.equal(ev.rpcError.code, -32021);
  assert.ok(leaf.events.find((e) => e.type === 'connect').wire.length >= 2);
});

test('answerRpc: ping is removed for modern requests', () => {
  const { S, def } = loadSim(CORE_SIM);
  const srv = S.serverProtocol(def, {});
  const meta = { [PV]: '2026-07-28', [CAPS]: {} };
  assert.equal(S.answerRpc(srv, { jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: meta } }).error.code, -32601);
  assert.equal(S.answerRpc(srv, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: meta } }), null);
});

test('serverProtocol: mcp.capabilities.experimental and mcp.experimental merge into initialize and server/discover (#11024)', () => {
  const vendorExp = { vendor: { root: '/repo', plan_dir: '/repo/.vendor/plan', compat: 1 } };
  const viaCaps = sim({
    mcp: `{ versions: ['2026-07-28', '2024-11-05'], capabilities: { experimental: ${JSON.stringify(vendorExp)} } }`,
    steps: `start('s', { mcp: { client: 'legacy' } })`,
  });
  const initRes = viaCaps.r.events.find((e) => e.type === 'connect').wire[1].msg.result;
  assert.deepEqual(plain(initRes.capabilities), { tools: {}, experimental: vendorExp });

  const viaDiscover = sim({
    mcp: `{ versions: ['2026-07-28', '2024-11-05'], capabilities: { experimental: ${JSON.stringify(vendorExp)} } }`,
    steps: `start('s', { mcp: { client: 'modern' } })`,
  });
  const discRes = viaDiscover.r.events.find((e) => e.type === 'connect').wire[1].msg.result;
  assert.deepEqual(plain(discRes.capabilities), { tools: {}, experimental: vendorExp });

  const viaFn = sim({
    mcp: `{ versions: ['2026-07-28', '2024-11-05'], experimental: (st) => ({ vendor: { root: st.root || '/default' } }) }`,
    steps: `start('s', { mcp: { client: 'legacy' } })`,
  });
  const fnRes = viaFn.r.events.find((e) => e.type === 'connect').wire[1].msg.result;
  assert.deepEqual(plain(fnRes.capabilities), { tools: {}, experimental: { vendor: { root: '/default' } } });

  // Without experimental declared, capabilities stay untouched (opt-in).
  const plainSim = sim({
    mcp: `{ versions: ['2026-07-28', '2024-11-05'] }`,
    steps: `start('s', { mcp: { client: 'legacy' } })`,
  });
  const plainRes = plainSim.r.events.find((e) => e.type === 'connect').wire[1].msg.result;
  assert.deepEqual(plain(plainRes.capabilities), { tools: {} });
  assert.equal(plainRes.capabilities.experimental, undefined);
});

test('apiSpec().protocol summarizes current standards, legacy standards, and simulator gaps with official spec IDs', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'));
  const mini = plain(S.apiSpec(def)).protocol;
  assert.equal(mini.target, '2026-07-28');
  assert.ok(mini.current.some((x) => x.standard.includes('SEP-2663')), 'mini-mail lists Tasks SEP-2663');
  assert.ok(mini.current.some((x) => x.standard.includes('SEP-3415')), 'mini-mail lists Events SEP-3415');
  assert.equal(mini.harnesses.length, Object.keys(S.harnesses).length, 'lists all registered harnesses');
  assert.ok(mini.harnesses.every((h) => h.features.length === mini.harnessFeatureLabels.length));
  assert.ok(mini.unsupported.length > 0, 'lists standards not supported by the simulator');

  const legacySim = sim({
    mcp: `{ versions: ['2025-06-18'] }`,
    steps: `start('s', { mcp: { client: 'legacy' } })`,
  });
  const leg = plain(legacySim.S.apiSpec(legacySim.def)).protocol;
  assert.equal(leg.era, 'legacy');
  assert.ok(leg.legacy.some((x) => x.version === '2025-06-18' && x.standard.includes('MCP Core')), 'flags legacy handshake with version and spec ID');
});

// ---- mcp.mjs as a dual-era server -----------------------------------------------------------

const modernMeta = (extra = {}) => ({ [PV]: '2026-07-28', [CAPS]: {}, [INFO]: { name: 'test', version: '1' }, ...extra });

test('mcp.mjs: server/discover, per-request _meta, resultType, serverInfo, cache hints, no ping', async () => {
  const h = createHandler({ simPath: MAIL_SIM });
  const d = await h({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta() } });
  assert.equal(d.result.resultType, 'complete');
  assert.deepEqual(d.result.supportedVersions, ['2026-07-28', '2024-11-05']);
  assert.deepEqual(d.result.capabilities, { tools: {}, resources: {} });
  assert.match(d.result.instructions, /rehearsal_open/);
  assert.equal(d.result._meta[SINFO].name, 'rehearsal');
  assert.equal(d.result.ttlMs, 0);
  assert.equal(d.result.cacheScope, 'public');

  const list = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta() } });
  assert.equal(list.result.resultType, 'complete');
  assert.ok(list.result.tools.some((t) => t.name === 'rehearsal_status'));
  assert.equal(list.result.ttlMs, 0);

  const call = await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rehearsal_status', arguments: {}, _meta: modernMeta() } });
  assert.equal(call.result.resultType, 'complete');
  assert.equal(call.result._meta[SINFO].version, '0.2.0');
  assert.equal(call.result.structuredContent.checks.passed, true);
  assert.equal(call.result.ttlMs, undefined, 'tools/call is not a cacheable result');

  const read = await h({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'rehearsal://spec/export.json', _meta: modernMeta() } });
  assert.equal(read.result.resultType, 'complete');
  assert.equal(read.result.cacheScope, 'public');

  const ping = await h({ jsonrpc: '2.0', id: 5, method: 'ping', params: { _meta: modernMeta() } });
  assert.equal(ping.error.code, -32601);
});

test('mcp.mjs: missing _meta is -32602, an unsupported version is -32022 with supported and requested', async () => {
  const h = createHandler({ simPath: MAIL_SIM });
  const none = await h({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(none.error.code, -32602);
  assert.match(none.error.message, /io\.modelcontextprotocol\/protocolVersion, io\.modelcontextprotocol\/clientCapabilities/);
  assert.match(none.error.message, /send initialize for 2024-11-05/);
  const noCaps = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { [PV]: '2026-07-28' } } });
  assert.equal(noCaps.error.code, -32602);
  assert.match(noCaps.error.message, /clientCapabilities/);
  const v = await h({ jsonrpc: '2.0', id: 3, method: 'server/discover', params: { _meta: modernMeta({ [PV]: '1900-01-01' }) } });
  assert.equal(v.error.code, -32022);
  assert.deepEqual(v.error.data, { supported: ['2026-07-28', '2024-11-05'], requested: '1900-01-01' });
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null, 'notifications get no response');
});

test('mcp.mjs: initialize selects legacy for the process; modern requests still served statelessly; --modern-only refuses initialize', async () => {
  const h = createHandler({ simPath: MAIL_SIM });
  const init = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.resultType, undefined);
  assert.deepEqual(await h({ jsonrpc: '2.0', id: 2, method: 'ping' }), { jsonrpc: '2.0', id: 2, result: {} });
  const legacyList = await h({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(legacyList.result.resultType, undefined);
  const modernList = await h({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: modernMeta() } });
  assert.equal(modernList.result.resultType, 'complete');

  const m = createHandler({ simPath: MAIL_SIM, era: 'modern-only' });
  const refused = await m({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(refused.error.code, -32022);
  assert.match(refused.error.message, /speaks MCP 2026-07-28/);
  assert.deepEqual(refused.error.data, { supported: ['2026-07-28'], requested: '2025-11-25' });
  const d = await m({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: modernMeta() } });
  assert.deepEqual(d.result.supportedVersions, ['2026-07-28']);
});

test('mcp.mjs over stdio: a modern client probes with server/discover and calls a tool, --modern-only refuses initialize', async () => {
  const session = async (extraArgs, script) => {
    const child = spawn(process.execPath, [join(ROOT, 'mcp.mjs'), MAIL_SIM, '--no-ui', ...extraArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    const rpc = async (id, method, params) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timeout waiting for ${method}`);
    };
    try {
      await script(rpc);
    } finally {
      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
    }
  };
  await session([], async (rpc) => {
    const d = await rpc('discover-1', 'server/discover', { _meta: modernMeta() });
    assert.equal(d.result.resultType, 'complete');
    const c = await rpc(2, 'tools/call', { name: 'rehearsal_check', arguments: {}, _meta: modernMeta() });
    assert.equal(c.result.structuredContent.passed, true);
    assert.equal(c.result._meta[SINFO].name, 'rehearsal');
  });
  await session(['--modern-only'], async (rpc) => {
    const r = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(r.error.code, -32022);
    assert.deepEqual(r.error.data.supported, ['2026-07-28']);
  });
});

test('instructions: round-trip through server/discover and initialize, reach the agent, and the connect event carries them', () => {
  const ins = 'Golden path:\n1. call t\n2. read the result';
  const mcp = `{ implements: ['P'], versions: ['2026-07-28', '2025-11-25'], instructions: ${JSON.stringify(ins)} }`;
  for (const client of ['modern', 'legacy']) {
    const { connect } = sim({ mcp, steps: `start('s', { mcp: { client: '${client}' } }), call('t')` });
    assert.equal(connect.ok, true);
    const res = connect.wire.map((w) => w.msg).find((m) => m.result);
    assert.equal(res.result.instructions, ins, client + ' wire result');
    assert.equal(connect.instructions, ins, client + ' connect event');
    assert.match(connect.parts[0].text, /Golden path:\n1\. call t/);
  }
});

test('instructions: an empty or missing declaration is advice (not a gap); a non-string is a gap', () => {
  const S = sim({ mcp: "{ implements: ['P'], versions: ['2026-07-28'] }" }).S;
  const adv = (m) => { const o = sim({ mcp: m }); return S.analyze(o.def); };
  const none = adv("{ implements: ['P'], versions: ['2026-07-28'] }");
  assert.equal(none.advice.length, 1);
  assert.match(none.advice[0], /mcp\.instructions is empty/);
  assert.equal(none.problems.length, 0);
  assert.equal(adv("{ implements: ['P'], versions: ['2026-07-28'], instructions: '  ' }").advice.length, 1);
  const ok = adv("{ implements: ['P'], versions: ['2026-07-28'], instructions: 'Use t.' }");
  assert.deepEqual([ok.advice.length, ok.problems.length], [0, 0]);
  assert.ok(adv("{ implements: ['P'], versions: ['2026-07-28'], instructions: 42 }").problems.some((p) => /instructions must be a string/.test(p)));
  assert.equal(S.analyze(sim({ noMcp: true }).def).advice.length, 0);
});
