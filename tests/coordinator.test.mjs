import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { createExhibits } from '../examples/coordinator/server.mjs';

const SERVER = new URL('../examples/coordinator/server.mjs', import.meta.url).pathname;
const inDir = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'team-'));
  try { await fn(join(dir, 'state.jsonl')); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('an exhibit goes from an id to finished, stopping for the owner', inDir((path) => {
  const call = createExhibits(path);
  assert.equal(call('create_exhibit', { title: 'Tide clocks' }).exhibit_id, 'EX-1');
  assert.match(call('create_exhibit', { title: 'tide CLOCKS' }).note, /existed already/);
  const me = { exhibit_id: 'EX-1', worker: 'worker-EX-1' };
  assert.equal(call('take_exhibit', me).step, 'theme');
  assert.equal(call('finish_step', { ...me, result: 'Clocks that follow the sea.' }).step, 'objects');
  const stop = call('finish_step', { ...me, result: 'a, b, c' });
  assert.equal(stop.state, 'waiting for the owner');
  assert.match(stop.next, /stop/);
  assert.throws(() => call('finish_step', { ...me, result: 'the Attic' }), /owner's/);
  assert.match(call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' }).next, /worker-EX-1/);
  assert.throws(() => call('answer_question', { exhibit_id: 'EX-1', answer: 'again' }), /not waiting/);
  assert.equal(call('take_exhibit', me).so_far.room, 'the Attic');
  assert.equal(call('finish_step', { ...me, result: 'In the Attic.' }).state, 'finished');
}));

test('one worker holds an exhibit; a replacement carries on where it stopped', inDir((path) => {
  let now = Date.now();
  const call = createExhibits(path, { now: () => now });
  call('create_exhibit', { title: 'Kites' });
  call('take_exhibit', { exhibit_id: 'EX-1', worker: 'a' });
  call('finish_step', { exhibit_id: 'EX-1', worker: 'a', result: 'Kites.' });
  assert.throws(() => call('take_exhibit', { exhibit_id: 'EX-1', worker: 'b' }), /held by a/);
  assert.equal(call('take_exhibit', { exhibit_id: 'EX-1', worker: 'b', replace: true }).step, 'objects');
  assert.throws(() => call('finish_step', { exhibit_id: 'EX-1', worker: 'a', result: 'late' }), /held by b/);
  now += 11 * 60_000;
  assert.equal(call('take_exhibit', { exhibit_id: 'EX-1', worker: 'c' }).step, 'objects', 'a silent worker lets go');
}));

test('two server processes on one state file lose nothing', inDir(async (path) => {
  const start = () => {
    const child = spawn(process.execPath, [SERVER, '--state', path], { stdio: ['pipe', 'pipe', 'inherit'] });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)(m); });
    let n = 0;
    return { child, ask: (method, params) => new Promise((done) => { n += 1; waiting.set(n, done); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`); }) };
  };
  const servers = [start(), start()];
  try {
    assert.match((await servers[0].ask('initialize', {})).result.instructions, /coordinator skill/);
    assert.equal((await servers[0].ask('tools/list')).result.tools.length, 5);
    assert.equal((await servers[0].ask('server/discover')).error.code, -32601);
    await Promise.all(servers.flatMap((s, i) => Array.from({ length: 10 }, (_, k) => s.ask('tools/call', { name: 'create_exhibit', arguments: { title: `topic ${i}-${k}` } }))));
    const { exhibits } = JSON.parse((await servers[1].ask('tools/call', { name: 'list_exhibits' })).result.content[0].text);
    assert.equal(new Set(exhibits.map((x) => x.exhibit_id)).size, 20);
    assert.equal((await servers[1].ask('tools/call', { name: 'take_exhibit', arguments: { exhibit_id: 'EX-1' } })).result.isError, true);
    assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 20);
  } finally { for (const s of servers) s.child.kill(); }
}));

test('the coordinator hears of questions and finished exhibits, not of every step', inDir((path) => {
  const call = createExhibits(path);
  const me = { exhibit_id: 'EX-1', worker: 'a' };
  const heard = () => (existsSync(`${path}.events`) ? readFileSync(`${path}.events`, 'utf8') : '');
  call('create_exhibit', { title: 'Kites' });
  call('take_exhibit', me);
  call('finish_step', { ...me, result: 'Kites.' });
  assert.equal(heard(), '');
  call('finish_step', { ...me, result: 'a, b, c' });
  assert.match(heard(), /^EX-1 "Kites" has a question for the owner: Which room.*\n$/);
  call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
  call('take_exhibit', me);
  call('finish_step', { ...me, result: 'In the Attic.' });
  assert.match(heard(), /\nEX-1 "Kites" is finished\.\n$/);
}));

test('a waiter is needed from the moment there is work until it stops for the owner, ends or goes silent', inDir((path) => {
  let now = Date.now();
  const call = createExhibits(path, { now: () => now });
  const me = { exhibit_id: 'EX-1', worker: 'a' };
  assert.equal(call.underWay(), false);
  call('create_exhibit', { title: 'Kites' });
  assert.equal(call.underWay(), true, 'its worker may not have called yet');
  call('take_exhibit', me);
  call('finish_step', { ...me, result: 'Kites.' });
  assert.equal(call.underWay(), true);
  now += 11 * 60_000;
  assert.equal(call.underWay(), false, 'its worker is gone');
  call('finish_step', { ...me, result: 'a, b, c' });
  assert.equal(call.underWay(), false, 'the owner has to answer');
  call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' });
  assert.equal(call.underWay(), true, 'its worker has to carry on');
  call('finish_step', { ...me, result: 'In the Attic.' });
  assert.equal(call.underWay(), false);
}));

test('the silence of a dead worker is reported before it counts as gone', () => {
  const quiet = Number(readFileSync(new URL('../examples/coordinator/README.md', import.meta.url), 'utf8').match(/--quiet (\d+) --while/)[1]);
  let now = 0;
  const dir = mkdtempSync(join(tmpdir(), 'team-'));
  try {
    const call = createExhibits(join(dir, 's.jsonl'), { now: () => now });
    call('create_exhibit', { title: 'Kites' });
    now = quiet * 1000;
    assert.equal(call.underWay(), true, 'the waiter asks at this moment');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
