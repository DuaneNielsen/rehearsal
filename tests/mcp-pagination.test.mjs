// MCP pagination and list caching (2026-07-28): cursors on tools/prompts/resources lists,
// ttlMs/cacheScope per page, invalid cursor -32602, empty-string cursor, apiSpec.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/pagination/pagination.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-pag-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim({ body = '', steps, mcp = "mcp: { versions: ['2026-07-28'], implements: ['A'] }," } = {}) {
  const src = `const { start, stop, expect, listTools, listPrompts, listResources } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, ${mcp}
  worlds: { W: () => ({}) },
  tools: { t1: { implements: ['A'], doc: 'd', run() { return 1; } }, t2: { doc: 'd', run() { return 2; } }, t3: { doc: 'd', run() { return 3; } } },
  prompts: { p1: { implements: ['A'], get: () => 'x' }, p2: { get: () => 'y' } },
  ${body}
  scenes: { W: [AgentSim.scene('leaf', [${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { S, def, r, ev: (type) => r.events.filter((e) => e.type === type), a: S.analyze(def) };
}
const params = (wire) => wire.filter((w) => w.dir === 'client → server').map((w) => w.msg.params);
const results = (wire) => wire.filter((w) => w.dir === 'server → client').map((w) => w.msg.result);

test('examples/pagination replays under every harness and passes the file check', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('tools/list: follows nextCursor to its absence, each page carries ttlMs and cacheScope', () => {
  const { ev } = sim({ body: "toolsConfig: { pageSize: 2, ttlMs: 1500, cacheScope: 'private' },", steps: "start('s', { mcp: { client: 'modern' } }), listTools()" });
  const l = ev('tools').filter((e) => e.list).pop();
  assert.equal(l.pages, 2);
  assert.deepEqual(plain(l.tools), ['t1', 't2', 't3']);
  const res = results(l.wire);
  assert.equal(res.length, 2);
  assert.ok(res[0].nextCursor);
  assert.equal('nextCursor' in res[1], false);
  for (const r of res) assert.deepEqual([r.resultType, r.ttlMs, r.cacheScope], ['complete', 1500, 'private']);
  assert.equal(params(l.wire)[1].cursor, res[0].nextCursor);
  assert.equal(l.pageCaches.length, 2);
});

test('tools/list: without pageSize the list is one page and nextCursor is absent; defaults come from def.mcp', () => {
  const { ev } = sim({ mcp: "mcp: { versions: ['2026-07-28'], implements: ['A'], ttlMs: 900, cacheScope: 'private' },", steps: "start('s', { mcp: { client: 'modern' } }), listTools()" });
  const l = ev('tools').filter((e) => e.list).pop();
  assert.equal(l.pages, 1);
  assert.equal('nextCursor' in results(l.wire)[0], false);
  assert.deepEqual(plain(l.cache), { ttlMs: 900, cacheScope: 'private' });
});

test('invalid cursor is -32602 and nothing is listed', () => {
  const { ev } = sim({ body: 'toolsConfig: { pageSize: 2 },', steps: "start('s', { mcp: { client: 'modern' } }), listTools({ cursor: 'bogus' })" });
  const l = ev('tools').filter((e) => e.list).pop();
  assert.equal(l.rpcError.code, -32602);
  assert.deepEqual(plain(l.tools), []);
  assert.deepEqual(plain(l.parts), []);
  assert.ok(l.error.includes('-32602'));
  assert.equal(l.cache, null);
});

test('a pinned valid cursor makes one request and lists only that page', () => {
  const { ev } = sim({ body: "toolsConfig: { pageSize: 2, cursor: (o) => 'k' + o },", steps: "start('s', { mcp: { client: 'modern' } }), listTools({ cursor: 'k2' })" });
  const l = ev('tools').filter((e) => e.list).pop();
  assert.equal(l.pages, 1);
  assert.deepEqual(plain(l.tools), ['t3']);
});

test('an empty-string cursor is a valid cursor: the client keeps paging on it', () => {
  const { ev } = sim({
    body: "promptsConfig: { pageSize: 1, cursor: (o) => (o === 1 ? '' : 'z') },",
    steps: "start('s', { mcp: { client: 'modern' } }), listPrompts()",
  });
  const l = ev('prompts-list')[0];
  assert.equal(l.pages, 2);
  assert.deepEqual(plain(l.prompts), ['p1', 'p2']);
  assert.equal(results(l.wire)[0].nextCursor, '');
  assert.equal(params(l.wire)[1].cursor, '');
  assert.deepEqual(plain(l.parts), []);
});

test('prompts/list: user menu only, per-page cache, own ttl overrides def.mcp', () => {
  const { ev } = sim({ body: "promptsConfig: { pageSize: 1, ttlMs: 10, cacheScope: 'private' },", steps: "start('s', { mcp: { client: 'modern' } }), listPrompts()" });
  const l = ev('prompts-list')[0];
  assert.equal(l.pages, 2);
  assert.deepEqual(plain(l.pageCaches), [{ ttlMs: 10, cacheScope: 'private' }, { ttlMs: 10, cacheScope: 'private' }]);
  assert.equal(params(l.wire)[0]._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.deepEqual(plain(l.parts), []);
});

test('prompts/list on a server with no prompts capability is -32601', () => {
  const { ev } = sim({ steps: "start('s', { mcp: { client: 'modern' } }), listPrompts()", mcp: "mcp: { versions: ['2026-07-28'], implements: ['A'], capabilities: { tools: {} } }," });
  assert.equal(ev('prompts-list')[0].rpcError.code, -32601);
});

test('resources/list: cursor errors and the empty-string cursor work through the shared paging', () => {
  const body = "resources: { a: { uri: 'x://a', text: 'a' }, b: { uri: 'x://b', text: 'b' }, c: { uri: 'x://c', text: 'c' } }, resourcesConfig: { pageSize: 2, ttlMs: 5, cursor: (o) => (o === 2 ? '' : 'q') },";
  const { ev } = sim({ body, steps: "start('s', { mcp: { client: 'modern' } }), listResources(), listResources({ cursor: 'nope' })" });
  const [ok, bad] = ev('resources-list');
  assert.equal(ok.pages, 2);
  assert.equal(ok.entries.length, 3);
  assert.equal(ok.pageCaches.length, 2);
  assert.equal(bad.rpcError.code, -32602);
});

test('legacy connection: list results carry no resultType, ttlMs or cacheScope', () => {
  const { ev } = sim({ mcp: "mcp: { versions: ['2025-11-25'], implements: ['A'] },", steps: "start('s', { mcp: { client: 'legacy' } }), listTools()" });
  const res = results(ev('tools').filter((e) => e.list).pop().wire)[0];
  assert.equal(res.ttlMs, undefined);
  assert.equal(res.cacheScope, undefined);
});

test('analyze flags invalid pageSize, ttlMs, cacheScope and cursor declarations', () => {
  const { a } = sim({ body: "toolsConfig: { pageSize: -1, ttlMs: 1.5, cacheScope: 'world' }, promptsConfig: { pageSize: 2, cursor: () => 'same' },", steps: "start('s', { mcp: { client: 'modern' } })" });
  const p = [...a.problems].join('\n');
  assert.match(p, /toolsConfig\.pageSize must be a non-negative integer/);
  assert.match(p, /toolsConfig\.ttlMs must be an integer >= 0/);
  assert.match(p, /toolsConfig\.cacheScope must be public or private/);
  assert.match(p, /promptsConfig\.cursor returns the same cursor/);
});

test('apiSpec reports the pagination settings per list', () => {
  const { S, def } = sim({ body: "toolsConfig: { pageSize: 2, ttlMs: 7 },", steps: "start('s', { mcp: { client: 'modern' } })" });
  const spec = S.apiSpec(def);
  assert.deepEqual(plain(spec.pagination.tools), { pageSize: 2, ttlMs: 7 });
  assert.equal(spec.pagination.prompts.pageSize, 0);
});
