// MCP tools (2026-07-28 server/tools): tool definition fields, CallToolResult content types,
// structuredContent vs outputSchema, isError vs -32602, the changing tool list, x-mcp-header.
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
const TOOLS_SIM = join(ROOT, 'examples/mcp-tools/mcp-tools.sim.js');
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-tools-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// One tool plus the steps; returns the replayed events.
function run(toolSrc, stepsSrc, mcp = "{ implements: ['T'], versions: ['2026-07-28'] }") {
  const src = `const { start, call, stop, listTools, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { T: 't' }, mcp: ${mcp},
  worlds: { W: () => ({ on: false }) },
  tools: { t: { implements: ['T'], doc: 'd', example: {}, ${toolSrc} } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), ${stepsSrc}, expect('T', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { S, def, events: r.events, tool: r.events.find((e) => e.type === 'tool'), list: r.events.find((e) => e.type === 'tools' && e.list) };
}

test('examples/mcp-tools replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(TOOLS_SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), TOOLS_SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('structuredContent that fits the outputSchema and mirrors in text raises no warning; the wire result carries both', () => {
  const { tool } = run(
    "outputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, resultKind: 'mcp', run: () => ({ content: [{ type: 'text', text: '{\"n\":1}' }], structuredContent: { n: 1 } })",
    "call('t')");
  assert.equal(tool.warn, undefined);
  assert.equal(tool.resultText, '{"n":1}');
  assert.deepEqual(plain(tool.wire[1].msg.result.structuredContent), { n: 1 });
  assert.equal(tool.wire[1].msg.result.resultType, 'complete');
});

test('structuredContent that breaks the outputSchema, or has no text mirror, is flagged', () => {
  const bad = run(
    "outputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, resultKind: 'mcp', run: () => ({ content: [], structuredContent: { n: 'x' } })",
    "call('t')").tool;
  assert.match(bad.warn, /structuredContent \$\.n: expected integer, got string/);
  assert.match(bad.warn, /no serialized JSON in a text block/);
  const none = run("outputSchema: { type: 'object' }, resultKind: 'mcp', run: () => ({ content: [{ type: 'text', text: 'hi' }] })", "call('t')").tool;
  assert.match(none.warn, /declares an outputSchema but returned no structuredContent/);
});

test('content blocks: image, audio, resource_link and embedded resource read as stubs; an invalid block is flagged', () => {
  const { tool } = run(
    `resultKind: 'mcp', run: () => ({ content: [
      { type: 'text', text: 'a' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'audio', mimeType: 'audio/wav', data: 'BB' },
      { type: 'resource_link', uri: 'file:///x', name: 'x' },
      { type: 'resource', resource: { uri: 'file:///y', text: 'body' } },
      { type: 'video' } ] })`,
    "call('t')");
  assert.deepEqual(plain(tool.contentTypes), ['text', 'image', 'audio', 'resource_link', 'resource', 'video']);
  assert.equal(tool.resultText, 'a\n[image image/png · 4 base64 chars]\n[audio audio/wav · 2 base64 chars]\n[resource_link file:///x · x]\nbody');
  assert.match(tool.warn, /content\[5\]: type must be one of text, image, audio, resource_link, resource/);
});

test('isError is a tool execution error the agent sees; it is not an rpc error', () => {
  const { tool } = run("resultKind: 'mcp', run: () => ({ isError: true, content: [{ type: 'text', text: 'date must be in the future' }] })", "call('t')");
  assert.equal(tool.isError, true);
  assert.equal(tool.rpcError, undefined);
  assert.equal(tool.wire[1].msg.result.isError, true);
  assert.equal(tool.parts[1].text, 'date must be in the future');
});

test('a tool the server does not list is -32602 Unknown tool; a re-list shows it once enabled', () => {
  const { tool, events } = run(
    "enabled: (s) => s.on, run: () => 1",
    "call('t')");
  assert.equal(tool.rpcError.code, -32602);
  assert.match(tool.rpcError.message, /Unknown tool: t/);
  const defs = events.find((e) => e.type === 'tools');
  assert.equal(defs.parts[0].text, '', 'a disabled tool is not in the definitions the agent got');
});

test('listTools: tools/list wire carries resultType, ttlMs and cacheScope; capability tools.listChanged follows def.mcp.listChanged', () => {
  const { list, def, S } = run("run: () => 1", 'listTools()', "{ implements: ['T'], versions: ['2026-07-28'], listChanged: true, ttlMs: 5000, cacheScope: 'private' }");
  const [req, res] = list.wire.map((w) => w.msg);
  assert.equal(req.method, 'tools/list');
  assert.equal(res.result.resultType, 'complete');
  assert.equal(res.result.ttlMs, 5000);
  assert.equal(res.result.cacheScope, 'private');
  assert.equal(res.result.tools[0].name, 't');
  assert.equal(list.listChanged, true);
  const c = plain(S.apiSpec(def)).capabilities;
  assert.equal(c.tools, true);
});

test('x-mcp-header: HTTP drops tools with number, empty, non-token or duplicate headers; boolean, integer and string stay; stdio ignores it', () => {
  const props = {
    ok: "{ type: 'string', 'x-mcp-header': 'Region' }",
    flag: "{ type: 'boolean', 'x-mcp-header': 'Flag' }",
    n: "{ type: 'integer', 'x-mcp-header': 'N' }",
  };
  const schema = (extra) => `inputSchema: { type: 'object', properties: { ${Object.entries(props).map(([k, v]) => `${k}: ${v}`).join(', ')}${extra ? `, ${extra}` : ''} } }, run: () => 1`;
  const good = run(schema(''), "listTools({ transport: 'http' })").list;
  assert.deepEqual(plain(good.dropped), []);
  assert.deepEqual(plain(good.headers.t), { 'Mcp-Param-Region': 'ok', 'Mcp-Param-Flag': 'flag', 'Mcp-Param-N': 'n' });
  const reasons = (extra) => run(schema(extra), "listTools({ transport: 'http' })").list.dropped[0].reasons.join(' | ');
  assert.match(reasons("num: { type: 'number', 'x-mcp-header': 'Num' }"), /number is not allowed/);
  assert.match(reasons("e: { type: 'string', 'x-mcp-header': '' }"), /is empty/);
  assert.match(reasons("b: { type: 'string', 'x-mcp-header': 'Bad Name' }"), /not an HTTP field-name token/);
  assert.match(reasons("d: { type: 'string', 'x-mcp-header': 'region' }"), /repeats the one on "ok" \(case-insensitively\)/);
  const stdio = run(schema("num: { type: 'number', 'x-mcp-header': 'Num' }"), "listTools({ transport: 'stdio' })").list;
  assert.deepEqual(plain(stdio.dropped), []);
  assert.deepEqual(plain(stdio.tools), ['t']);
});

test('apiSpec exposes title, inputSchema, outputSchema, annotations and resultKind of a declared tool', () => {
  const { S, def } = loadSim(TOOLS_SIM);
  const spec = plain(S.apiSpec(def));
  const bal = spec.tools.find((t) => t.name === 'balance');
  assert.equal(bal.title, 'Account balance');
  assert.deepEqual(bal.outputSchema.required, ['balance', 'currency']);
  assert.deepEqual(bal.annotations, { readOnlyHint: true });
  assert.equal(bal.resultKind, 'mcp');
  assert.equal(bal.inputSchema.additionalProperties, false);
  // A tool that declares nothing keeps the inferred shape and gains no new keys.
  const q = spec.tools.find((t) => t.name === 'unlock_audit');
  assert.equal(q.title, undefined);
  assert.equal(q.outputSchema, undefined);
});

test('mcp.mjs: an unknown tool is a -32602 protocol error, a failing tool stays an isError result', async () => {
  const h = createHandler({ simPath: MAIL_SIM });
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const unknown = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope', arguments: {}, _meta: meta } });
  assert.equal(unknown.error.code, -32602);
  assert.match(unknown.error.message, /Unknown tool: nope/);
  const failing = await h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rehearsal_answer_question', arguments: {}, _meta: meta } });
  assert.equal(failing.result.isError, true);
});

// ---- unlisted tools (#11006): hidden from tools/list, still callable -------------------------

test('unlisted:true hides a tool from tools/list but tools/call still runs it', () => {
  const { tool, list } = run("unlisted: true, run: () => ({ ok: true })", "listTools(), call('t')");
  assert.ok(list && !list.tools.includes('t'), 'tools/list must not show the unlisted tool');
  assert.equal(tool.warn, undefined);
  assert.equal(tool.wire[1].msg.error, undefined, 'tools/call must not be refused as an unknown tool');
  assert.deepEqual(plain(tool.result), { ok: true });
});

test('a plain tool is listed (control for the unlisted test)', () => {
  const { list } = run("run: () => ({ ok: true })", "listTools()");
  assert.ok(list.tools.includes('t'));
});

test('an enabled:false tool that is not unlisted is still refused as unknown (unchanged)', () => {
  const { tool } = run("enabled: () => false, run: () => ({ ok: true })", "call('t')");
  assert.equal(tool.wire[1].msg.error.code, -32602);
});

test('an unlisted tool with enabled:false is hidden and still callable', () => {
  const { tool } = run("unlisted: true, enabled: () => false, run: () => ({ ok: true })", "call('t')");
  assert.equal(tool.wire[1].msg.error, undefined);
  assert.deepEqual(plain(tool.result), { ok: true });
});
