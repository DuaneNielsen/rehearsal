// mcp.mjs over MCP 2026-07-28 Streamable HTTP (`rehearsal mcp --http PORT`): the header and Origin
// validation (admitHttp), the shared handler behind both transports, and the spawned server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHandler, admitHttp, startHttpServer, handleLine, parseArgs, mcpParamHeaders, HTTP_ENDPOINT } from '../mcp.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');
const PV = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const SINFO = 'io.modelcontextprotocol/serverInfo';
const V = '2026-07-28';
const meta = () => ({ [PV]: V, [CAPS]: {} });

// A conforming client's request: body plus the standard headers; o.headers overrides (null drops).
function req(method, params = {}, o = {}) {
  const body = { jsonrpc: '2.0', ...(o.notification ? {} : { id: o.id ?? 1 }), method, params: { ...params, _meta: meta() } };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': V,
    'Mcp-Method': method,
  };
  if (method === 'tools/call' || method === 'prompts/get') headers['Mcp-Name'] = params.name;
  if (method === 'resources/read') headers['Mcp-Name'] = params.uri;
  for (const [k, v] of Object.entries(o.headers || {})) {
    if (v === null) delete headers[k];
    else headers[k] = v;
  }
  return { method: o.httpMethod || 'POST', path: o.path || HTTP_ENDPOINT, headers, raw: o.raw ?? JSON.stringify(body) };
}

test('admitHttp: a conforming POST is admitted and hands the body to the handler unchanged', () => {
  const r = req('tools/call', { name: 'rehearsal_check', arguments: {} });
  const a = admitHttp(r);
  assert.equal(a.reject, undefined);
  assert.deepEqual(a.msg, JSON.parse(r.raw));
  // Session and resumption headers are ignored, not refused.
  assert.ok(admitHttp(req('tools/list', {}, { headers: { 'Mcp-Session-Id': 'abc', 'Last-Event-ID': '7' } })).msg);
  // Header names are case-insensitive.
  const lower = req('tools/list');
  lower.headers = Object.fromEntries(Object.entries(lower.headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.ok(admitHttp(lower).msg);
});

test('admitHttp: path, Origin, method, Content-Type and Accept', () => {
  assert.equal(admitHttp(req('tools/list', {}, { path: '/other' })).reject.status, 404);
  const o = admitHttp(req('tools/list', {}, { headers: { Origin: 'http://evil.example' } })).reject;
  assert.equal(o.status, 403);
  assert.equal(o.body.error.code, -32600);
  for (const ok of ['http://localhost', 'http://localhost:5173', 'http://127.0.0.1:9', 'http://[::1]:3000']) {
    assert.ok(admitHttp(req('tools/list', {}, { headers: { Origin: ok } })).msg, ok);
  }
  assert.ok(admitHttp(req('tools/list', {}, { headers: { Origin: 'https://app.example' } }), { origins: ['https://app.example'] }).msg);
  // GET (the deprecated HTTP+SSE client's stream) and DELETE are 405 with Allow: POST.
  for (const m of ['GET', 'DELETE', 'PUT']) {
    const r = admitHttp(req('tools/list', {}, { httpMethod: m })).reject;
    assert.equal(r.status, 405, m);
    assert.deepEqual(r.headers, { Allow: 'POST' });
    assert.equal(r.body, null);
  }
  assert.equal(admitHttp(req('tools/list', {}, { headers: { 'Content-Type': 'text/plain' } })).reject.status, 415);
  assert.ok(admitHttp(req('tools/list', {}, { headers: { 'Content-Type': 'application/json; charset=utf-8' } })).msg);
  assert.equal(admitHttp(req('tools/list', {}, { headers: { Accept: 'text/event-stream' } })).reject.status, 406);
  assert.equal(admitHttp(req('tools/list', {}, { headers: { Accept: null } })).reject.status, 406);
  assert.ok(admitHttp(req('tools/list', {}, { headers: { Accept: '*/*' } })).msg);
});

test('admitHttp: body framing (-32700, -32600 for a batch or a non-request)', () => {
  const p = admitHttp(req('tools/list', {}, { raw: '{not json' })).reject;
  assert.equal(p.status, 400);
  assert.equal(p.body.error.code, -32700);
  const batch = admitHttp(req('tools/list', {}, { raw: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]) })).reject;
  assert.equal(batch.status, 400);
  assert.equal(batch.body.error.code, -32600);
  const resp = admitHttp(req('tools/list', {}, { raw: JSON.stringify({ jsonrpc: '2.0', id: 4, result: {} }) })).reject;
  assert.equal(resp.body.error.code, -32600);
  assert.equal(resp.body.id, 4);
});

test('admitHttp: MCP-Protocol-Version and Mcp-Method are required and must match the body', () => {
  const miss = admitHttp(req('tools/list', {}, { id: 9, headers: { 'MCP-Protocol-Version': null } })).reject;
  assert.equal(miss.status, 400);
  assert.equal(miss.body.error.code, -32020);
  assert.equal(miss.body.id, 9);
  assert.match(miss.body.error.message, /MCP-Protocol-Version header is missing/);
  const mism = admitHttp(req('tools/list', {}, { headers: { 'MCP-Protocol-Version': '2026-01-01' } })).reject;
  assert.equal(mism.body.error.code, -32020);
  assert.match(mism.body.error.message, /does not match body value '2026-07-28'/);
  // No _meta version in the body: the header alone decides, and an unsupported one is -32022.
  const raw = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const unsup = admitHttp(req('tools/list', {}, { raw, headers: { 'MCP-Protocol-Version': '2024-11-05' } })).reject;
  assert.equal(unsup.status, 400);
  assert.equal(unsup.body.error.code, -32022);
  assert.deepEqual(unsup.body.error.data, { supported: ['2026-07-28'], requested: '2024-11-05' });
  assert.equal(admitHttp(req('tools/list', {}, { headers: { 'Mcp-Method': null } })).reject.body.error.code, -32020);
  const mm = admitHttp(req('tools/list', {}, { headers: { 'Mcp-Method': 'tools/call' } })).reject;
  assert.equal(mm.body.error.code, -32020);
  assert.match(mm.body.error.message, /Mcp-Method header value 'tools\/call' does not match body value 'tools\/list'/);
});

test('admitHttp: Mcp-Name on tools/call and resources/read, with the base64 sentinel', () => {
  const call = (headers, name = 'rehearsal_check') => admitHttp(req('tools/call', { name, arguments: {} }, { headers }));
  assert.match(call({ 'Mcp-Name': null }).reject.body.error.message, /Mcp-Name header is missing/);
  assert.match(call({ 'Mcp-Name': 'rehearsal_export' }).reject.body.error.message, /Mcp-Name header value 'rehearsal_export' does not match body value 'rehearsal_check'/);
  assert.ok(call({ 'Mcp-Name': `=?base64?${Buffer.from('rehearsal_check').toString('base64')}?=` }).msg);
  assert.match(call({ 'Mcp-Name': '=?base64?!!?=' }).reject.body.error.message, /invalid characters/);
  // A non-ASCII name travels only as the sentinel.
  assert.ok(call({ 'Mcp-Name': `=?base64?${Buffer.from('outil_é').toString('base64')}?=` }, 'outil_é').msg);
  const uri = 'rehearsal://spec/export.json';
  assert.ok(admitHttp(req('resources/read', { uri })).msg);
  assert.equal(admitHttp(req('resources/read', { uri }, { headers: { 'Mcp-Name': null } })).reject.body.error.code, -32020);
  // Other methods need no Mcp-Name.
  assert.ok(admitHttp(req('server/discover')).msg);
});

test('admitHttp: Mcp-Param-* mirrors x-mcp-header arguments', () => {
  const tools = [{ name: 'q', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, n: { type: 'integer' } } } }];
  assert.deepEqual(mcpParamHeaders(tools), { q: { region: 'Region' } });
  const call = (args, headers) => admitHttp(req('tools/call', { name: 'q', arguments: args }, { headers }), { tools });
  assert.ok(call({ region: 'eu', n: 1 }, { 'Mcp-Param-Region': 'eu' }).msg);
  assert.match(call({ region: 'eu' }, {}).reject.body.error.message, /Mcp-Param-Region header is missing/);
  assert.match(call({ region: 'eu' }, { 'Mcp-Param-Region': 'us' }).reject.body.error.message, /value 'us' does not match body value 'eu'/);
  // An absent argument needs no header.
  assert.ok(call({ n: 1 }, {}).msg);
});

test('stdio and HTTP share one handler: the same message gets the same reply', async () => {
  const handle = createHandler({ simPath: MAIL_SIM, era: 'modern-only' });
  const srv = await startHttpServer({ handle, port: 0 });
  try {
    const msg = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rehearsal_check', arguments: {}, _meta: meta() } };
    const viaStdio = JSON.parse(await handleLine(handle, JSON.stringify(msg)));
    const r = req('tools/call', msg.params, { id: 3 });
    const res = await fetch(srv.url, { method: 'POST', headers: r.headers, body: JSON.stringify(msg) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const viaHttp = await res.json();
    assert.deepEqual(viaHttp, viaStdio);
    assert.equal(viaHttp.result.structuredContent.passed, true);
    assert.equal(viaHttp.result._meta[SINFO].name, 'rehearsal');
    // stdio framing errors are still -32700 on one line.
    assert.equal(JSON.parse(await handleLine(handle, '{oops')).error.code, -32700);
    assert.equal(await handleLine(handle, '   '), null);
  } finally {
    await srv.close();
  }
});

test('startHttpServer: status codes for results, errors, notifications, rejections and the body cap', async () => {
  const handle = createHandler({ simPath: MAIL_SIM, era: 'modern-only' });
  const srv = await startHttpServer({ handle, port: 0, maxBody: 2048 });
  const post = async (r) => {
    const res = await fetch(`${srv.url.replace(HTTP_ENDPOINT, '')}${r.path}`, { method: r.method, headers: r.headers, body: r.method === 'POST' ? r.raw : undefined });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  try {
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const d = await post(req('server/discover'));
    assert.equal(d.status, 200);
    assert.deepEqual(d.body.result.supportedVersions, ['2026-07-28']);
    assert.equal(d.body.result.resultType, 'complete');
    const list = await post(req('tools/list'));
    assert.ok(list.body.result.tools.some((t) => t.name === 'rehearsal_check'));
    const read = await post(req('resources/read', { uri: 'rehearsal://spec/export.json' }));
    assert.equal(read.status, 200);
    assert.equal(read.body.result.contents[0].mimeType, 'application/json');
    const nf = await post(req('nope/never'));
    assert.equal(nf.status, 404);
    assert.equal(nf.body.error.code, -32601);
    const unknownTool = await post(req('tools/call', { name: 'no_such_tool', arguments: {} }));
    assert.equal(unknownTool.status, 400);
    assert.equal(unknownTool.body.error.code, -32602);
    // The HTTP endpoint is modern-only: initialize is refused by the shared handler.
    const init = await post(req('initialize', { protocolVersion: '2024-11-05' }));
    assert.equal(init.status, 400);
    assert.equal(init.body.error.code, -32022);
    const note = await post(req('notifications/initialized', {}, { notification: true }));
    assert.equal(note.status, 202);
    assert.equal(note.body, null);
    const get = await post(req('tools/list', {}, { httpMethod: 'GET' }));
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    const hdr = await post(req('tools/list', {}, { headers: { 'Mcp-Method': null } }));
    assert.equal(hdr.status, 400);
    assert.equal(hdr.body.error.code, -32020);
    const big = await post(req('tools/list', {}, { raw: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(4096), _meta: meta() } }) }));
    assert.equal(big.status, 413);
  } finally {
    await srv.close();
  }
});

test('parseArgs: --http is opt-in and binds loopback by default', () => {
  assert.equal(parseArgs([MAIL_SIM]).http, null);
  const o = parseArgs([MAIL_SIM, '--http', '8123', '--http-origin', 'https://a.example', '--http-origin', 'https://b.example']);
  assert.equal(o.http, 8123);
  assert.equal(o.httpHost, '127.0.0.1');
  assert.deepEqual(o.httpOrigins, ['https://a.example', 'https://b.example']);
  assert.equal(parseArgs([MAIL_SIM, '--http', '0', '--http-host', '::1']).httpHost, '::1');
});

test('rehearsal mcp --http 0: the spawned server answers a modern client over Streamable HTTP', async () => {
  const child = spawn(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'mcp', MAIL_SIM, '--no-ui', '--http', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.setEncoding('utf8');
  const url = await new Promise((resolveP, rejectP) => {
    const t = setTimeout(() => rejectP(new Error(`no endpoint line: ${err}`)), 10000);
    child.stderr.on('data', (c) => {
      err += c;
      const m = /rehearsal MCP endpoint: (\S+)/.exec(err);
      if (m) { clearTimeout(t); resolveP(m[1]); }
    });
    child.once('exit', (code) => rejectP(new Error(`exited ${code}: ${err}`)));
  });
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const r = req('tools/call', { name: 'rehearsal_status', arguments: {} });
    const res = await fetch(url, { method: 'POST', headers: r.headers, body: r.raw });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.structuredContent.checks.passed, true);
    // stdin is not read in HTTP mode: the server keeps serving although stdin is closed.
    const again = await fetch(url, { method: 'POST', headers: req('tools/list').headers, body: req('tools/list').raw });
    assert.equal(again.status, 200);
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
  }
});
