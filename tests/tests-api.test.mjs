// The live server's side of the Test tab, with a stand-in agent on a stand-in smolvm: no model, no VM.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { miniMail } from './helpers/mini-mail.mjs';
import { judgeFinding, readFindings } from '../findings.mjs';
import { createHandler } from '../mcp.mjs';
import { pathText } from '../results.mjs';
import { startServer } from '../serve.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIRST = 'Check my work and finish up.';
const FINISH = 'Read note, reply, and finish cleanly';
const EXPORT = 'Export notes via async MCP Task';

async function live(settings, fn, { needs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-api-'));
  const sim = join(dir, 'mini-mail.sim.js');
  writeFileSync(sim, miniMail({ needs }));
  const tests = join(dir, 'mini-mail.tests.mjs');
  const write = (text) => writeFileSync(tests, `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${text};\n`);
  write(settings);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache'), REHEARSAL_CONFIG: join(dir, 'config'), REHEARSAL_CLAUDE: join(ROOT, 'tests/helpers/fake-claude.mjs'), FAKE_CLAUDE_LOG: join(dir, 'claude.jsonl'), REHEARSAL_API: 'http://127.0.0.1:9' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const srv = await startServer({ simPath: sim, port: 0 });
  const get = async (path) => (await fetch(srv.url + path)).json();
  const post = async (what, body, headers = {}) => {
    const res = await fetch(`${srv.url}/api/tests/${what}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
    return { status: res.status, ...(await res.json()) };
  };
  const test = async (title) => (await get('/api/tests')).tests.find((t) => t.title === title);
  const until = async (check, what) => {
    const end = Date.now() + 20_000;
    for (;;) {
      const v = await check();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  const idle = () => until(async () => (await get('/api/tests')).tests.every((t) => !t.active), 'the runs to end');
  try {
    await fn({ dir, sim, write, get, post, test, until, idle, vms: () => readdirSync(join(dir, 'fake/vms')) });
  } finally {
    await srv.stopTests();
    await srv.close();
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  }
}
const agent = (plan, more = '{}') => `{ agent: standIn(${JSON.stringify(plan)}, ${more}) }`;

test('a run under way can be watched: its calls so far, the rest still to come, nothing judged', () => live(agent({}), async ({ dir, write, get, post, test: one, until, idle }) => {
  const go = join(dir, 'go');
  write(agent({ [FIRST]: [['read_notes', { unread_only: true }], ['hold', { until: go }]] }));
  const { scene, key } = await one(FINISH);
  await post('start', { scenes: [scene], runs: 1 });
  const id = await until(async () => (await one(FINISH)).active?.live[0]?.id, 'the run to start');
  const watched = await until(async () => {
    const run = await get(`/api/tests/runs/${key}/${id}`);
    return run.flow?.[0].rows[0].kind === 'made' && run;
  }, 'its first call');
  assert.equal(watched.live, true);
  assert.deepEqual(watched.flow[0].rows.map((r) => [r.kind, Boolean(r.diverged)]), [['made', false], ['not reached', false]]);
  assert.deepEqual([watched.track, watched.places, watched.result], [[['made', 1], ['not reached', 1]], [], undefined]);
  writeFileSync(go, '');
  await idle();
  const done = await get(`/api/tests/runs/${key}/${id}`);
  assert.deepEqual([done.live, done.result], [undefined, 'diverged'], 'the same address is the kept run afterwards');
}));

test('started from the page, a test leaves its runs beside the script, and a finding on the scenario', () => live(agent({ [FIRST]: [['read_notes', { unread_only: true }], ['read_notes', {}]] }), async ({ sim, get, post, test: one, idle }) => {
  const first = await one(FINISH);
  assert.deepEqual([first.state, first.calls, first.runs], ['not run', 2, []]);
  assert.equal((await post('start', { scenes: [first.scene], runs: 2, model: 'model-x' })).status, 200);
  await idle();
  const t = await one(FINISH);
  assert.deepEqual([t.state, t.runs.length, t.runs[0].model], ['diverged', 2, 'model-x']);
  const run = await get(`/api/tests/runs/${t.key}/${t.runs[0].id}`);
  assert.deepEqual(run.flow[0].rows.map((r) => [r.kind, Boolean(r.script), Boolean(r.agent), Boolean(r.diverged)]), [['made', true, true, false], ['extra', false, true, false], ['missed', true, false, true]]);
  assert.deepEqual(t.runs[0].track, [['made', 1], ['extra', 1], ['left', 1], ['missed', 1]]);
  assert.match(run.flow[0].rows[0].agent.result, /Build is green/, 'what the agent was told');
  assert.match(run.flow[0].rows[0].script.result, /Build is green/, 'what the script says it is told');
  const found = readFindings(sim);
  assert.deepEqual(found.map((f) => [f.path, f.author, f.test.run]).sort(), t.runs.map((r) => [t.scene, 'rehearsal test', r.id]).sort());
  // The next start replaces what the last one left on the page, judged or not, and keeps what the owner said in the file.
  judgeFinding(sim, found[0].id, 'script', 'owner', 'nobody asked');
  await post('start', { scenes: [t.scene], runs: 1 });
  await idle();
  assert.equal((await one(FINISH)).runs.length, 1, 'only the last start counts');
  const shown = async () => (await get('/api/findings')).map((f) => f.id);
  const [second] = await shown();
  assert.equal((await shown()).length, 1);
  assert.equal(found.some((f) => f.id === second), false);
  // An owner who was writing about the other old run while the test ran again can still save it.
  const late = await post('../findings', { ids: [found[1].id], verdict: 'design', note: 'too vague' });
  assert.equal(late.status, 200);
  assert.deepEqual(await shown(), [second], 'and it does not come back to the page');
  const listed = () => spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), '../findings.mjs'), sim], { encoding: 'utf8' }).stdout;
  for (const words of ['nobody asked', 'too vague', 'has run again since']) assert.ok(listed().includes(words), listed());
  // One nobody judged goes with the start after; what the owner said stays until it is cleared.
  await post('start', { scenes: [t.scene], runs: 1 });
  await idle();
  await post('start', { scenes: [t.scene], runs: 1 });
  await idle();
  assert.equal(readFindings(sim).some((f) => f.id === second), false);
  assert.ok(listed().includes('nobody asked') && listed().includes('too vague'));
  judgeFinding(sim, found[0].id, 'cleared', 'owner');
  assert.equal(listed().includes('nobody asked'), false);
}));

test('a run in text: a column for each call, extra calls on the line below, and how it ended', () => {
  assert.equal(pathText([['made', 2]]), '|== OK');
  assert.equal(pathText([['extra', 3], ['left', 1], ['extra', 1], ['made', 1], ['failed', 1], ['extra', 1], ['missed', 2]]), '    v\n|    =! .. X\n ++++  +');
  assert.equal(pathText([['made', 1], ['left', 1], ['not reached', 1]]), '  v\n|=. X');
  assert.equal(pathText([['left', 1], ['extra', 1]], { left: false }), '|  OK\n +');
  assert.equal(pathText([['made', 5], ['extra', 1]], { width: 4 }), '|====\n|=  OK\n  +', 'a long run goes on below');
});

test('an agent reads the results over MCP: every test, then the runs of one', () => live(agent({ [FIRST]: [['read_notes', { unread_only: true }], ['read_notes', {}], ['read_notes', {}]] }), async ({ sim, post, test: one, idle }) => {
  const handle = createHandler({ simPath: sim });
  const rpc = (method, params) => handle({ jsonrpc: '2.0', id: 1, method, params });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const results = async (args = {}) => (await rpc('tools/call', { name: 'rehearsal_test_results', arguments: args })).result;
  assert.match((await results({ scene: FINISH })).content[0].text, /Ready to run, and not run yet/);
  await post('start', { scenes: [(await one(FINISH)).scene], runs: 2 });
  await idle();
  judgeFinding(sim, readFindings(sim)[0].id, 'design', 'owner', 'too vague');
  const all = await results();
  assert.equal(all.structuredContent, undefined, 'a client that prefers structured content would hide the drawing');
  const text = all.content[0].text;
  assert.match(text, /^\d+ tests: 1 with results/);
  assert.ok(text.includes('    v\n  |=  . X\n    ++'), text);
  assert.match(text, /0 of 2 runs on script/);
  assert.ok(text.includes(`- ${EXPORT}`), text);
  const detail = (await results({ scene: FINISH })).content[0].text;
  assert.match(detail, /Run 1 of 2: diverged[\s\S]*Run 2 of 2: diverged/);
  assert.match(detail, /- message 1, before (\w+): 2 extra: read_notes ×2\n  - message 1: never called \1/);
  assert.match(detail, /Expected: Calls /);
  assert.match(detail, /The owner says the tool design is wrong: too vague/);
  const no = await results({ scene: 'nope' });
  assert.equal(no.isError, true);
  assert.ok(no.content[0].text.includes(FINISH), 'the refusal names the tests');
}));

test('one extra call too many is marked where it happened', () => live(agent({ [FIRST]: [['read_notes', { unread_only: true }], ...Array(5).fill(['read_notes', {}]), ['send_note', { to: 'OPS', text: 'ok' }]] }), async ({ get, post, test: one, idle }) => {
  await post('start', { scenes: [(await one(FINISH)).scene], runs: 1 });
  await idle();
  const t = await one(FINISH);
  assert.equal(t.state, 'wandered');
  const { flow } = await get(`/api/tests/runs/${t.key}/${t.runs[0].id}`);
  assert.deepEqual(flow[0].rows.map((r) => r.kind), ['made', ...Array(5).fill('extra'), 'made']);
  assert.deepEqual(flow[0].rows.map((r, i) => (r.diverged ? i : -1)).filter((i) => i >= 0), [4], 'the fourth extra call');
  assert.deepEqual(flow[0].rows.at(-1).argsDiffer, ['text']);
  assert.deepEqual(t.runs[0].track, [['made', 1], ['extra', 3], ['left', 1], ['extra', 2], ['made', 1]]);
}));

test('what is not ready cannot be started, and building its fixture is seen without a restart', () => live(agent({}), async ({ write, post, test: one }) => {
  const t = await one(FINISH);
  assert.deepEqual([t.state, t.missing, t.needs.map((n) => [n.name, n.text, n.built])], ['requires fixtures', ['repo'], [['repo', 'A repo to work in', false]]]);
  const no = await post('start', { scenes: [t.scene] });
  assert.equal(no.status, 409);
  assert.match(no.error, /requires fixtures/);
  write('{ agent: standIn({}), fixtures: { repo: async () => {} } }');
  assert.equal((await one(FINISH)).state, 'not run');
}, { needs: "  needs: { repo: 'A repo to work in' }," }));

test('a scene with no spec cannot be started', () => live(agent({}), async ({ post, test: one }) => {
  const t = await one(FINISH);
  assert.equal(t.state, 'needs a spec');
  assert.equal((await post('start', { scenes: [t.scene] })).status, 409);
}, { needs: '' }));

test('a negative test is listed as one and never given to an agent', () => live(agent({}), async ({ sim, post, test: one, vms }) => {
  const text = readFileSync(sim, 'utf8');
  const marked = text.replace(/(hook\.raw === null\),\n\s*\])\),/, "$1, [], { kind: 'negative' }),");
  assert.notEqual(marked, text, 'mini-mail no longer ends the scene that way');
  writeFileSync(sim, marked);
  const t = await one(FINISH);
  assert.deepEqual([t.state, t.runs], ['negative', []]);
  const refused = await post('start', { scenes: [t.scene] });
  assert.equal(refused.status, 409);
  assert.match(refused.error, /negative/);
  assert.deepEqual(vms(), []);
}));

test('Stop ends the machines and keeps nothing of what was cut off', () => live(agent({ [FIRST]: [] }, "{ command: () => ['sleep', '2'] }"), async ({ dir, post, test: one, until, vms }) => {
  const scenes = [(await one(FINISH)).scene, (await one(EXPORT)).scene];
  await post('start', { scenes, runs: 3 });
  assert.deepEqual((await one(FINISH)).active, { done: 0, of: 3, live: [] });
  assert.equal((await post('start', { scenes: [scenes[0]] })).status, 409, 'it is already running');
  await until(() => vms().some((v) => /^rehearsal-20/.test(v)), 'a machine');
  assert.equal((await post('stop')).status, 200);
  assert.deepEqual(vms(), []);
  const t = await one(FINISH);
  assert.deepEqual([t.state, t.active], ['not run', null]);
  assert.equal(existsSync(join(dir, 'mini-mail.findings.json')), false);
}));

test('only the page this server served can start or stop a test, and only with sensible settings', () => live(agent({}), async ({ post, test: one, vms }) => {
  const { scene } = await one(FINISH);
  for (const what of ['start', 'stop']) {
    assert.equal((await post(what, { scenes: [scene] }, { origin: 'http://elsewhere.example' })).status, 403);
    assert.equal((await post(what, { scenes: [scene] }, { 'content-type': 'text/plain' })).status, 415);
  }
  for (const bad of [{}, { scenes: [] }, { scenes: [scene], runs: 0 }, { scenes: [scene], runs: 21 }, { scenes: [scene], model: '--help' }]) assert.equal((await post('start', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await post('start', { scenes: ['nope'] })).status, 404);
  assert.deepEqual(vms(), []);
}));

test('with no smolvm the page says why nothing can run', () => live(agent({}), async ({ get, post, test: one }) => {
  process.env.REHEARSAL_SMOLVM = '/nowhere/smolvm';
  assert.match((await get('/api/tests')).problem, /smolvm/);
  assert.equal((await post('start', { scenes: [(await one(FINISH)).scene] })).status, 409);
}));

test('the account set on the page: a token or a key goes to its owner\'s file, and neither reaches a command line or a reply', () => {
  const names = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const before = names.map((k) => process.env[k]);
  for (const k of names) delete process.env[k];
  const KEY = 'sk-ant-api03-' + 'k'.repeat(40);
  const TOKEN = 'sk-ant-oat01-' + 't'.repeat(90);
  return live("{ agent: { base: 'x', setup: [], version: null, command: () => ['true'], read: null } }", async ({ dir, get, post, test: one, idle }) => {
    const { scene } = await one(FINISH);
    const claude = async () => { const { kind, from } = (await get('/api/tests')).claude; return { kind, from }; };
    const file = join(dir, 'config/anthropic-api-key');
    const go = async () => { assert.equal((await post('start', { scenes: [scene], runs: 1 })).status, 200); await idle(); };
    const given = () => readFileSync(join(dir, 'fake/given.txt'), 'utf8').trim().split('\n').at(-1);
    assert.deepEqual(await claude(), { kind: null, from: null });
    assert.equal((await post('check')).status, 409);
    assert.equal((await post('start', { scenes: [scene], runs: 1 })).status, 409);
    assert.match((await post('configure', { kind: 'key', value: TOKEN })).error, /choose Claude subscription/);
    assert.match((await post('configure', { kind: 'token', value: KEY })).error, /choose API key/);
    assert.match((await post('configure', { kind: 'token', value: 'hello' })).error, /sk-ant-oat/);
    assert.equal((await post('configure', { kind: 'other', value: KEY })).status, 400);
    assert.equal((await post('configure', { kind: 'key', value: KEY }, { origin: 'http://elsewhere.example' })).status, 403);
    assert.deepEqual(await claude(), { kind: null, from: null }, 'nothing refused was kept');
    // Copied from a terminal, a long token has line breaks in it.
    assert.equal((await post('configure', { kind: 'token', value: ` ${TOKEN.slice(0, 60)}\n${TOKEN.slice(60)}\n` })).status, 200);
    assert.deepEqual(await claude(), { kind: 'token', from: 'page' });
    const tokenFile = join(dir, 'config/claude-subscription-token');
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(tokenFile, 'utf8'), `${TOKEN}\n`);
    // What a restarted server or the command line finds: the saved file, with nothing set in this process.
    const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', `const { account } = await import(${JSON.stringify(new URL('../key.mjs', import.meta.url).href)}); const a = account(); console.log(a.kind, a.value.length);`], { encoding: 'utf8', env: { ...process.env, REHEARSAL_CONFIG: join(dir, 'config') } });
    assert.equal(fresh.stdout, `token ${TOKEN.length}\n`, fresh.stderr);
    await go();
    assert.equal(given(), `CLAUDE_CODE_OAUTH_TOKEN ${TOKEN}`);
    // The latest choice counts, over the environment too.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'from-the-shell';
    assert.equal((await post('configure', { kind: 'key', value: KEY })).status, 200);
    assert.deepEqual(await claude(), { kind: 'key', from: 'page' });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(tokenFile), false, 'one account is kept at a time');
    await go();
    assert.equal(given(), `ANTHROPIC_API_KEY ${KEY}`);
    await post('configure', { kind: null });
    assert.equal(existsSync(file), false);
    assert.deepEqual(await claude(), { kind: 'token', from: 'environment' });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    assert.deepEqual(await claude(), { kind: null, from: null });
    for (const text of [readFileSync(join(dir, 'fake/calls.jsonl'), 'utf8'), JSON.stringify(await get('/api/tests'))]) assert.equal(text.includes(KEY) || text.includes(TOKEN), false);
  }).finally(() => names.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }));
});

test('an account is checked when it is set, on request, and by an open page only when the last check is old', () => {
  const names = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const before = names.map((k) => process.env[k]);
  for (const k of names) delete process.env[k];
  const token = (word) => `sk-ant-oat01-${word}-${'t'.repeat(60)}`;
  return live("{ agent: { base: 'x', setup: [], version: null, command: () => ['true'], read: () => ({ reply: '' }) } }", async ({ dir, get, post }) => {
    const claude = async () => (await get('/api/tests')).claude;
    const asked = () => (existsSync(join(dir, 'claude.jsonl')) ? readFileSync(join(dir, 'claude.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    const bad = await post('configure', { kind: 'token', value: token('bad') });
    assert.deepEqual([bad.status, bad.error], [400, 'Failed to authenticate. API Error: 401 OAuth access token is invalid.']);
    assert.equal((await claude()).kind, null, 'a refused token is not kept');
    process.env.ANTHROPIC_API_KEY = 'not-this-one';
    await post('configure', { kind: 'token', value: token('good') });
    const now = await claude();
    assert.deepEqual([now.kind, now.check.state, now.due, now.checking], ['token', 'ok', false, false]);
    assert.deepEqual([asked().length, asked()[1].token, asked()[1].key], [2, token('good'), undefined], 'only the token being checked');
    assert.equal(existsSync(asked()[1].config), false, 'its configuration is its own, and gone');
    await post('check', { beat: true });
    assert.equal(asked().length, 2, 'just checked');
    await post('check');
    assert.equal(asked().length, 3);
    const real = Date.now;
    try {
      Date.now = () => real() + 31 * 60_000;
      assert.equal((await claude()).due, true);
      await post('check', { beat: true });
    } finally { Date.now = real; }
    assert.equal(asked().length, 4);
    // Not being able to tell is not a refusal.
    await post('configure', { kind: 'token', value: token('busy') });
    assert.deepEqual([(await claude()).kind, (await claude()).check.state, (await claude()).check.why], ['token', 'unknown', 'You have hit your limit']);
    process.env.REHEARSAL_CLAUDE = join(dir, 'no-such-program');
    await post('check');
    assert.match((await claude()).check.why, /claude is not installed/);
    // An API key is looked up instead.
    const api = createServer((req, res) => { res.writeHead(req.headers['x-api-key'].includes('bad') ? 401 : 200); res.end('{}'); });
    await new Promise((r) => api.listen(0, '127.0.0.1', r));
    process.env.REHEARSAL_API = `http://127.0.0.1:${api.address().port}`;
    try {
      assert.match((await post('configure', { kind: 'key', value: 'sk-ant-api03-bad-' + 'k'.repeat(40) })).error, /refused the key \(401\)/);
      assert.equal((await claude()).kind, 'token', 'the one that was there stays');
      await post('configure', { kind: 'key', value: 'sk-ant-api03-' + 'k'.repeat(40) });
      assert.deepEqual([(await claude()).kind, (await claude()).check.state], ['key', 'ok']);
    } finally { api.close(); }
    await post('configure', { kind: null });
  }).finally(() => names.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }));
});
