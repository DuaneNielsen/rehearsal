// The live server's side of the Test tab, with a stand-in agent on a stand-in smolvm: no model, no VM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeFinding, readFindings } from '../findings.mjs';
import { startServer } from '../serve.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIRST = 'Check my work and finish up.';
const FINISH = 'Read note, reply, and finish cleanly';
const EXPORT = 'Export notes via async MCP Task';

async function live(settings, fn, { needs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-api-'));
  const sim = join(dir, 'mini-mail.sim.js');
  cpSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), sim);
  if (needs !== undefined) writeFileSync(sim, readFileSync(sim, 'utf8').replace("  needs: 'none',", needs));
  const tests = join(dir, 'mini-mail.tests.mjs');
  const write = (text) => writeFileSync(tests, `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${text};\n`);
  write(settings);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache'), REHEARSAL_CONFIG: join(dir, 'config') };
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

test('started from the page, a test leaves its runs beside the script, and a finding on the scenario', () => live(agent({ [FIRST]: [['read_notes', { unread_only: true }], ['read_notes', {}]] }), async ({ sim, get, post, test: one, idle }) => {
  const first = await one(FINISH);
  assert.deepEqual([first.state, first.calls, first.runs], ['not run', 2, []]);
  assert.equal((await post('start', { scenes: [first.scene], runs: 2, model: 'model-x' })).status, 200);
  await idle();
  const t = await one(FINISH);
  assert.deepEqual([t.state, t.runs.length, t.runs[0].model], ['diverged', 2, 'model-x']);
  const run = await get(`/api/tests/runs/${t.key}/${t.runs[0].id}`);
  assert.deepEqual(run.flow[0].rows.map((r) => [r.kind, Boolean(r.script), Boolean(r.agent), Boolean(r.diverged)]), [['made', true, true, false], ['extra', false, true, false], ['missed', true, false, true]]);
  assert.match(run.flow[0].rows[0].agent.result, /Build is green/, 'what the agent was told');
  assert.match(run.flow[0].rows[0].script.result, /Build is green/, 'what the script says it is told');
  const found = readFindings(sim);
  assert.deepEqual(found.map((f) => [f.path, f.author, f.test.run]).sort(), t.runs.map((r) => [t.scene, 'rehearsal test', r.id]).sort());
  // The next start replaces what the last one left, but not what somebody judged.
  judgeFinding(sim, found[0].id, 'script', 'owner');
  await post('start', { scenes: [t.scene], runs: 1 });
  await idle();
  assert.equal((await one(FINISH)).runs.length, 1, 'only the last start counts');
  assert.equal(readFindings(sim).length, 2);
  assert.ok(readFindings(sim).some((f) => f.id === found[0].id && f.verdict === 'script'));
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

test('Stop ends the machines and keeps nothing of what was cut off', () => live(agent({ [FIRST]: [] }, "{ command: () => ['sleep', '2'] }"), async ({ dir, post, test: one, until, vms }) => {
  const scenes = [(await one(FINISH)).scene, (await one(EXPORT)).scene];
  await post('start', { scenes, runs: 3 });
  assert.deepEqual((await one(FINISH)).active, { done: 0, of: 3 });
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

test('an API key entered on the page is kept for its owner only, reaches smolvm by environment, and can be forgotten', () => {
  const names = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const before = names.map((k) => process.env[k]);
  for (const k of names) delete process.env[k];
  const KEY = 'sk-ant-api03-' + 'k'.repeat(40);
  return live("{ agent: { base: 'x', setup: [], version: null, command: () => ['true'], read: null } }", async ({ dir, get, post, test: one, idle }) => {
    const { scene } = await one(FINISH);
    assert.equal((await get('/api/tests')).key, 'needed');
    assert.equal((await post('start', { scenes: [scene], runs: 1 })).status, 409);
    assert.match((await post('key', { key: 'sk-ant-oat01-' + 'k'.repeat(40) })).error, /subscription token/);
    assert.equal((await post('key', { key: 'hello' })).status, 400);
    assert.equal((await post('key', { key: KEY }, { origin: 'http://elsewhere.example' })).status, 403);
    assert.equal(existsSync(join(dir, 'config')), false, 'nothing refused was kept');
    assert.equal((await post('key', { key: ` ${KEY}\n` })).status, 200);
    const listed = await get('/api/tests');
    assert.deepEqual([listed.key, listed.problem], ['saved', null]);
    assert.equal(JSON.stringify(listed).includes(KEY), false);
    assert.equal(statSync(join(dir, 'config/anthropic-api-key')).mode & 0o777, 0o600);
    assert.equal((await post('start', { scenes: [scene], runs: 1 })).status, 200);
    await idle();
    const calls = readFileSync(join(dir, 'fake/calls.jsonl'), 'utf8');
    assert.match(calls, /"claude=ANTHROPIC_API_KEY@api\.anthropic\.com"/);
    assert.equal(calls.includes(KEY), false, 'never on a command line');
    assert.deepEqual(readFileSync(join(dir, 'fake/given.txt'), 'utf8').trim().split('\n'), [KEY]);
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
    await post('key', { key: '' });
    assert.equal((await get('/api/tests')).key, 'needed');
    assert.deepEqual(readdirSync(join(dir, 'config')), []);
  }).finally(() => names.forEach((k, i) => { if (before[i] !== undefined) process.env[k] = before[i]; }));
});
