// MCP 2026-07-28 transports: the transport step (stdio, Streamable HTTP, deprecated HTTP+SSE), the
// server's header/Origin validation, per-harness support flags and apiSpec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIM = join(ROOT, 'examples/transports/transports.sim.js');
const { S, def } = loadSim(SIM);
const plain = (v) => JSON.parse(JSON.stringify(v));

const leaf = (title) => S.nodes(def).find((n) => n.leaf && n.title === title);
const run = (title, opts) => S.run(def, leaf(title).id, undefined, undefined, opts || {});
const transportEv = (title, opts) => run(title, opts).events.find((e) => e.type === 'transport');

test('examples/transports replays: every scene passes with no gaps, under every harness', () => {
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def).filter((x) => x.leaf)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('http: the POST carries the standard headers and the response is plain JSON', () => {
  const ev = transportEv('A JSON reply');
  assert.equal(ev.httpStatus, 200);
  const head = ev.wire[0].http;
  assert.match(head, /^POST \/mcp\n/);
  assert.match(head, /Accept: application\/json, text\/event-stream/);
  assert.match(head, /MCP-Protocol-Version: 2026-07-28/);
  assert.match(head, /Mcp-Method: tools\/call/);
  assert.match(head, /Mcp-Name: query/);
  assert.match(head, /Mcp-Param-Region: us-west1/);
  // The body repeats the version in _meta, and the reply carries resultType.
  assert.equal(ev.wire[0].msg.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.equal(ev.wire[1].msg.result.resultType, 'complete');
  assert.match(ev.wire[1].http, /200 application\/json/);
  // No session id on a 2026-07-28 connection.
  assert.doesNotMatch(head, /session/i);
  // The agent sees only the tool use and the final result.
  assert.deepEqual(plain(ev.parts.map((p) => p.role)), ['assistant · tool_use', 'user · tool_result']);
  assert.match(ev.parts[1].text, /"rows": 1/);
});

test('http: non-ASCII header values use the base64 sentinel and the server decodes them', () => {
  const ev = transportEv('A non-ASCII region travels as a base64 sentinel');
  assert.match(ev.wire[0].http, /Mcp-Param-Region: =\?base64\?WsO8cmljaC0x\?=/);
  assert.equal(ev.error, null);
  const r = run('A non-ASCII region travels as a base64 sentinel');
  assert.equal(r.state.runs[0], 'Zürich-1');
});

test('http: an SSE reply carries progress notifications, then the response, on one request-scoped stream', () => {
  const ev = transportEv('An SSE reply with progress');
  const events = ev.wire[1].msg;
  assert.equal(events.length, 3);
  assert.equal(events[0].method, 'notifications/progress');
  assert.equal(events[0].params.progressToken, ev.wire[0].msg.params._meta.progressToken);
  assert.equal(events[2].id, ev.wire[0].msg.id);
  assert.match(ev.wire[1].http, /text\/event-stream/);
  assert.match(ev.wire[1].http, /X-Accel-Buffering: no/);
});

test('http: a broken stream is not resumed; the request is re-issued with a new id', () => {
  const ev = transportEv('A broken stream loses the request');
  assert.equal(ev.retried, true);
  const posts = ev.wire.filter((w) => w.http && w.http.startsWith('POST'));
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0].msg.id, posts[1].msg.id);
  for (const p of posts) assert.doesNotMatch(p.http, /Last-Event-ID/i);
  assert.ok(ev.wire.some((w) => /no Last-Event-ID resume/.test(w.note || '')));
  assert.deepEqual(plain(ev.problems), []);
  assert.match(ev.user, /re-issued/);
});

test('http: a tool that ran before the stream broke ran twice, and says so', () => {
  const r = run('A tool that ran before the break runs twice, and is flagged');
  const ev = r.events.find((e) => e.type === 'transport');
  assert.equal(r.state.ran, 2);
  assert.ok(ev.problems.some((p) => /ran twice/.test(p)));
  assert.match(ev.warn, /Transport problems/);
});

const REJECTIONS = [
  ['A foreign Origin is refused', 403, /Origin https:\/\/evil\.example\.net is not allowed/],
  ['The version header disagrees with the body', 400, /-32020.*MCP-Protocol-Version header value '2025-11-25'/],
  ['Mcp-Name is missing', 400, /-32020.*Mcp-Name header is missing/],
  ['Mcp-Param-Region is missing', 400, /-32020.*Mcp-Param-Region header is missing/],
  ['Mcp-Param-Region disagrees with the body', 400, /-32020.*Mcp-Param-Region header value 'eu-central1'/],
  ['An unknown method is a 404 with -32601', 404, /-32601/],
  ['GET is refused', 405, /HTTP 405/],
];
for (const [title, status, text] of REJECTIONS) {
  test(`http: ${title} (${status}) and the tool never runs`, () => {
    const r = run(title);
    const ev = r.events.find((e) => e.type === 'transport');
    assert.equal(ev.httpStatus, status);
    assert.match(ev.error, text);
    assert.equal(r.state.ran, 0);
    assert.match(ev.parts[1].text, /^Error: /);
  });
}

test('http: an allowed browser Origin is served', () => {
  const r = run('A listed Origin is accepted');
  assert.equal(r.state.ran, 1);
});

test('sse: the deprecated HTTP+SSE client gets 405 and a failed-connection line; harness support is honest', () => {
  const ev = transportEv('A legacy HTTP+SSE client');
  assert.equal(ev.outcome, 'http 405');
  assert.match(ev.warn, /HTTP\+SSE is deprecated/);
  // Claude Code documents SSE as supported (deprecated); Antigravity documents it unsupported.
  assert.ok(!/does not support the sse transport/.test(ev.warn));
  const agy = transportEv('A legacy HTTP+SSE client', { harness: 'antigravity' });
  assert.match(agy.warn, /does not support the sse transport/);
  // Codex's docs are silent on SSE, so the step carries a caveat rather than a claim.
  const codex = transportEv('A legacy HTTP+SSE client', { harness: 'codex' });
  assert.ok((codex.caveats || []).some((c) => /not (yet )?documented|unknown|HTTP\+SSE/i.test(c)), JSON.stringify(codex.caveats));
});

test('stdio: one single-line message per line, stderr stays off the wire, EOF ends the server', () => {
  const ev = transportEv('Logs go to stderr');
  assert.deepEqual(plain(ev.problems), []);
  assert.equal(ev.stderr, 'query planner: using index orders_region');
  assert.deepEqual(plain(ev.wire.filter((w) => w.msg).map((w) => w.dir)), ['client → server', 'server → client']);
  assert.ok(ev.wire.every((w) => !w.http), 'no HTTP envelope on stdio');
  // The agent never sees stderr.
  assert.ok(ev.parts.every((p) => !/query planner/.test(p.text)));
  const eof = transportEv('The client closes stdin');
  assert.ok(eof.wire.some((w) => /EOF on stdin; exited with status 0/.test(w.note || '')));
});

test('stdio: a restart loses the in-flight request, listen is re-sent and notifications carry the new subscriptionId', () => {
  const ev = transportEv('The server restarts mid-request');
  const SID = 'io.modelcontextprotocol/subscriptionId';
  const listens = ev.wire.filter((w) => w.msg && w.msg.method === 'subscriptions/listen').map((w) => w.msg.id);
  assert.equal(listens.length, 2);
  assert.equal(ev.subscriptionId, listens[1]);
  const acks = ev.wire.filter((w) => w.msg && w.msg.method === 'notifications/subscriptions/acknowledged');
  assert.deepEqual(acks.map((a) => a.msg.params._meta[SID]), listens);
  const notice = ev.wire.find((w) => w.msg && w.msg.method === 'notifications/tools/list_changed');
  assert.equal(notice.msg.params._meta[SID], listens[1]);
  // The notification sits between the retried request and its response and is not taken for the response.
  const idx = (m) => ev.wire.findIndex((w) => w.msg === m);
  const finalRes = ev.wire.find((w) => w.msg && w.msg.result && w.msg.result.resultType);
  assert.ok(idx(notice.msg) < idx(finalRes.msg));
  assert.ok(ev.wire.some((w) => /request id \d+ is lost/.test(w.note || '')));
  assert.deepEqual(plain(ev.problems), []);
});

test('stdio: framing and subscription mistakes are flagged', () => {
  assert.ok(transportEv('A client that forgets to re-subscribe is flagged').problems.some((p) => /re-send subscriptions\/listen/.test(p)));
  assert.ok(transportEv('A server that logs to stdout is flagged').problems.some((p) => /stdout/.test(p)));
  assert.ok(transportEv('A pretty-printed message is flagged').problems.some((p) => /newline/.test(p)));
});

test('a server that does not offer a transport refuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-transport-'));
  try {
    const src = `const { start, transport, expect, stop } = AgentSim.steps; const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], transports: { http: false } },
  worlds: { W: () => ({ n: 0 }) },
  tools: { t: { implements: ['A'], doc: 'd', run(s) { s.n++; return s.n; } } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), transport('http', { call: 't' }), transport('stdio', { call: 't' }), expect('A', 'ran only on stdio', (s) => s.n === 1), stop()])] } });`;
    const p = join(dir, 'x.sim.js');
    writeFileSync(p, src, 'utf8');
    const { S: S2, def: d2 } = loadSim(p);
    const r = S2.run(d2, S2.nodes(d2)[0].id);
    const [h, s] = r.events.filter((e) => e.type === 'transport');
    assert.equal(h.outcome, 'refused');
    assert.match(h.user, /does not offer http/);
    assert.equal(s.outcome, 'ok');
    assert.equal(r.state.n, 1);
    assert.deepEqual(plain(S2.apiSpec(d2).transports), { stdio: true, http: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('apiSpec lists the transports, the tool header mapping and the scenes that exercise the tool', () => {
  const spec = S.apiSpec(def);
  assert.equal(spec.transports.stdio, true);
  assert.equal(spec.transports.http.endpoint, '/mcp');
  assert.deepEqual([...spec.transports.http.origins], ['http://localhost', 'https://desk.example.com']);
  const q = spec.tools.find((t) => t.name === 'query');
  assert.deepEqual({ ...q.mcpHeaders }, { region: 'Region' });
  assert.ok(q.scenes.length > 10);
  // Sims that never declare transports keep the defaults.
  const mail = loadSim(join(ROOT, 'examples/mail/mail.sim.js'));
  assert.deepEqual({ stdio: mail.S.apiSpec(mail.def).transports.stdio, http: mail.S.apiSpec(mail.def).transports.http.endpoint }, { stdio: true, http: '/mcp' });
});

test('transport works with the other wave-2a features: mcp results, the listen registry and expect\'s last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-transport-'));
  try {
    const src = `const { start, transport, listen, listChanged, expect, stop } = AgentSim.steps; const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'] },
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A'], doc: 'd', resultKind: 'mcp', outputSchema: { type: 'object', required: ['n'] }, run() { return { content: [{ type: 'text', text: '{"n":1}' }], structuredContent: { n: 1 } }; } } },
  scenes: { W: [scene('leaf', [start('s', { mcp: { client: 'modern' } }), listen({ toolsListChanged: true }, { name: 'tools' }),
    transport('stdio', { call: 't', restart: true }),
    expect('A', 'last.transport', (s, r, t, h, p, c, last) => last.transport.type === 'transport' && last.transport.restarted && r.structuredContent.n === 1),
    listChanged('tools'), stop()])] } });`;
    const p = join(dir, 'x.sim.js');
    writeFileSync(p, src, 'utf8');
    const { S: S2, def: d2 } = loadSim(p);
    const r = S2.run(d2, S2.nodes(d2)[0].id);
    const tev = r.events.find((e) => e.type === 'transport');
    // A resultKind 'mcp' tool's CallToolResult goes on the wire as is, and the agent reads its text.
    const resp = tev.wire.filter((w) => w.msg && w.msg.result).pop().msg.result;
    assert.deepEqual(plain(resp.structuredContent), { n: 1 });
    assert.equal(tev.resultText, '{"n":1}');
    assert.deepEqual([...tev.problems], []);
    // The restart also ends the subscription the listen step opened.
    assert.match(tev.warn, /restart ended 1 open subscription/);
    assert.deepEqual(plain(r.events.find((e) => e.type === 'list-changed').delivered), []);
    assert.equal(r.checks.find((c) => c.label === 'last.transport').pass, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
