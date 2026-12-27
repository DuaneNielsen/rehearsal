// Finding a sim: the list of known ones, "ls", "show", "help", and opening another sim in a served page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin', 'rehearsal.mjs');
const home = mkdtempSync(join(tmpdir(), 'rehearsal-local-'));
process.env.REHEARSAL_STATE = join(home, 'state');
const { startServer } = await import('../serve.mjs');
const { recent, simId } = await import('../sims.mjs');
const { sceneKey } = await import('../runner.mjs');
const { loadSim } = await import('../build.mjs');

const copy = (name) => { const dir = join(home, name); mkdirSync(dir, { recursive: true }); cpSync(join(ROOT, 'examples', 'mail'), dir, { recursive: true }); return join(dir, 'mail.sim.js'); };
const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: process.env });
// The CLI asks the server over the network, so it must not block this process while it does.
const later = async (...args) => {
  const { spawn } = await import('node:child_process');
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: process.env });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (status) => done({ status, stdout, stderr }));
  });
};
test.after(() => rmSync(home, { recursive: true, force: true }));

test('help lists every command and has a page for each', () => {
  const menu = cli('help').stdout;
  for (const name of ['ls', 'show', 'serve', 'check', 'test', 'findings', 'init']) {
    assert.match(menu, new RegExp(`^  ${name} `, 'm'));
    assert.match(cli('help', name).stdout, new RegExp(`^${name}: [\\s\\S]*usage: rehearsal ${name}`));
    assert.equal(cli(name, '--help').stdout, cli('help', name).stdout);
  }
  assert.equal(cli('help', 'nope').status, 2);
});

test('"show" opens a scene that has no user message, and says it is not tested', () => {
  const path = join(home, 'quiet.sim.js');
  writeFileSync(path, [
    'const { start, stop, say, user } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 'q', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: {},",
    "  scenes: { W: [scene('Starts and stops', [start('s'), say('hello'), stop()], []), scene('Asked', [start('s'), user('hi'), say('yes'), stop()], [])] } });",
  ].join('\n'));
  const out = cli('show', path, 'W::Starts and stops');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /## As scripted[\s\S]*This scene has no user message, so there is no test of it\./);
});

test('a served sim is listed, its link is read by "show", and the page can open another', async (t) => {
  const first = copy('one');
  const second = copy('two');
  const srv = await startServer({ simPath: first, port: 0, record: true, loadable: true });
  t.after(() => srv.close());
  assert.deepEqual(recent().map((s) => s.path), [first]);
  assert.match(cli('ls').stdout, new RegExp(`Being served:\\n  ${srv.url}  `));
  assert.match(cli('ls', dirname(second)).stdout, /mail\.sim\.js/);

  const { S, def } = loadSim(first);
  const leaf = S.nodes(def).find((n) => n.leaf);
  for (const link of [`${srv.url}/?sim=${simId(first)}#test/${sceneKey(leaf.pathKey)}`, `${srv.url}/#test/${sceneKey(leaf.pathKey)}`, `${srv.url}/?sim=${simId(first)}&scene=${sceneKey(leaf.pathKey)}#replay`]) {
    const shown = await later('show', link);
    assert.equal(shown.status, 0, shown.stderr);
    for (const part of [first, leaf.pathKey, '## As scripted', '## Review', '## Test runs']) assert.ok(shown.stdout.includes(part), `${part} in ${shown.stdout.slice(0, 300)}`);
  }
  assert.match(cli('show', first).stdout, new RegExp(sceneKey(leaf.pathKey)));

  // What the page's copy button gives names one run, or one place in it where it left the script.
  const key = sceneKey(leaf.pathKey);
  const record = { id: 'r1', batch: 'b1', scene: leaf.pathKey, started: '2026-01-01T00:00:00Z', ms: 1000, result: 'diverged', messages: [{ reply: 'I did nothing.' }],
    report: { distance: { scripted: 1, made: 0, missed: 1, extra: 0 }, firstDivergence: { turn: 1, kind: 'missed', title: 'A scripted call was never made', expected: 'Calls x', actual: 'Nothing' } },
    flow: [{ prompt: 'do it', ran: true, diverged: true, rows: [{ kind: 'missed', script: { tool: 'x', args: {} } }] }] };
  mkdirSync(join(first.replace(/\.sim\.js$/, '.runs'), key, 'r1'), { recursive: true });
  writeFileSync(join(first.replace(/\.sim\.js$/, '.runs'), key, 'r1', 'run.json'), JSON.stringify(record));
  const one = await later('show', `${simId(first)}#test/${key}/r1`);
  assert.match(one.stdout, /Run r1: diverged/, one.stderr);
  assert.doesNotMatch(one.stdout, /## As scripted/);
  const there = await later('show', `${simId(first)}#test/${key}/r1/1`);
  assert.match(there.stdout, /place 1 of 1, message 1[\s\S]*> do it[\s\S]*Expected: [\s\S]*I did nothing\./, there.stderr);
  assert.match((await later('show', `${simId(first)}#test/${key}/none`)).stderr, /no run "none"/);

  // A note on the open page: posted by reference, refused from elsewhere or for a place that is not there.
  const posted = await later('point', `${simId(first)}#test/${key}/r1/1`, 'Is the script right here?');
  assert.match(posted.stdout, /^Posted to /, posted.stderr);
  assert.match((await later('point', `${simId(first)}#test/${key}/none`, 'x')).stderr, /no run "none"/);
  const note = (body, headers = {}) => fetch(`${srv.url}/api/point`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await note({ note: 'x' }, { origin: 'http://elsewhere.example' })).status, 403);
  assert.equal((await note({ note: ' ' })).status, 400);
  assert.equal((await note({ note: 'x', scene: '../etc' })).status, 400);
  const events = (await fetch(`${srv.url}/events`)).body.getReader();
  let seen = '';
  while (!seen.includes('event: points')) seen += new TextDecoder().decode((await events.read()).value);
  while (!seen.includes('Is the script right here?')) seen += new TextDecoder().decode((await events.read()).value);
  await events.cancel();

  const post = (body, headers = {}) => fetch(`${srv.url}/api/load`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const listed = await (await fetch(`${srv.url}/api/files?dir=${encodeURIComponent(home)}`)).json();
  assert.ok(listed.folders.includes('two'));
  assert.equal((await post({ path: second }, { origin: 'http://elsewhere.example' })).status, 403);
  assert.equal((await post({ path: join(home, 'none.sim.js') })).status, 404);
  const broken = join(home, 'broken.sim.js');
  writeFileSync(broken, 'not a sim (');
  assert.equal((await post({ path: broken })).status, 400);
  assert.equal(srv.simPath, first);
  assert.equal((await post({ path: second })).status, 200);
  assert.equal(srv.simPath, second);
  assert.equal((await (await fetch(`${srv.url}/api/sim`)).json()).simId, simId(second));
  assert.deepEqual(recent().map((s) => s.path), [second, first]);
  assert.equal((await post({ id: simId(first) })).status, 200);
  assert.equal(srv.simPath, first);
  // A name from elsewhere that points at this machine is refused (DNS rebinding).
  const status = await new Promise((done) => request(`${srv.url}/api/files`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); done(res.statusCode); }).end());
  assert.equal(status, 403);
});

test('a server not asked to keep the list or to load stays as it was', async (t) => {
  const sim = copy('three');
  const srv = await startServer({ simPath: sim, port: 0 });
  t.after(() => srv.close());
  assert.ok(!recent().some((s) => s.path === sim));
  assert.equal((await fetch(`${srv.url}/api/files`)).status, 404);
});
