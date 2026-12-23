import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';
import { createPlayer, findScene, pathReport, promptCases, readJournal, scriptOf, startTurn } from '../agent.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const eq = (a, b, m) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), m);
const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-agent-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const examples = readdirSync(join(ROOT, 'examples')).map((n) => join(ROOT, 'examples', n, `${n}.sim.js`));
let id = 0;
const callOn = (player, name, args) => player({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
// Plays the script the way a perfect agent would.
const follow = (loaded, node, journal, each = () => {}) => {
  const script = scriptOf(loaded, node);
  const player = createPlayer(loaded, node, journal);
  script.turns.forEach((turn, t) => {
    assert.equal(startTurn(loaded, node, journal).prompt, turn.prompt);
    for (const c of turn.items.filter((x) => x.kind === 'call')) each(c, callOn(player, c.tool, c.args), t);
  });
  return pathReport(loaded, node, script, readJournal(journal));
};

test('an agent that makes the scripted calls gets the sim results and stays on the path, in every playable example', () => withDir((dir) => {
  let played = 0;
  let compared = 0;
  for (const file of examples) {
    const loaded = loadSim(file);
    for (const c of promptCases(loaded)) {
      if (c.unplayed) continue;
      const node = findScene(loaded, c.scene);
      const scripted = loaded.S.run(loaded.def, node.id).events.filter((e) => e.type === 'tool');
      const results = [];
      const report = follow(loaded, node, join(dir, `${played}.jsonl`), (_, reply) => results.push(reply.result && reply.result.content.length === 1 ? reply.result.content[0].text : null));
      const texts = scripted.slice(-results.length).map((e) => e.resultText);
      results.forEach((text, i) => {
        if (text === null || text === undefined || texts[i] === undefined) return; // refused, mixed content, or a task
        assert.equal(text, texts[i].replace(/^Error: /, ''), `${file}: ${c.scene}`); // the harness adds the word
        compared += 1;
      });
      assert.equal(report.onPath, true, `${file}: ${c.scene}\n${JSON.stringify(report, null, 1)}`);
      played += 1;
    }
  }
  assert.ok(played >= 10, `${played} paths played`);
  assert.ok(compared >= 10, `${compared} results compared`);
}));

const mail = loadSim(join(ROOT, 'examples/mail/mail.sim.js'));
const target = () => {
  const c = promptCases(mail).filter((x) => !x.unplayed).sort((a, b) => b.turns.flatMap((t) => t.calls).length - a.turns.flatMap((t) => t.calls).length)[0];
  return findScene(mail, c.scene);
};

test('a skipped call is reported, with the checks that were not reached', () => withDir((dir) => {
  const node = target();
  const script = scriptOf(mail, node);
  const journal = join(dir, 'j.jsonl');
  script.turns.forEach(() => startTurn(mail, node, journal));
  const r = pathReport(mail, node, script, readJournal(journal));
  assert.equal(r.onPath, false);
  assert.ok(r.turns.flatMap((t) => t.missing).length > 0);
  assert.equal(startTurn(mail, node, journal).done, true);
}));

test('a call the script does not have is listed without leaving the path; an unknown tool is refused', () => withDir((dir) => {
  const node = target();
  const journal = join(dir, 'j.jsonl');
  const script = scriptOf(mail, node);
  const player = createPlayer(mail, node, journal);
  const first = script.turns.flatMap((t) => t.items).find((x) => x.kind === 'call');
  const report = follow(mail, node, journal);
  assert.equal(report.onPath, true);
  callOn(player, first.tool, first.args);
  const again = pathReport(mail, node, script, readJournal(journal));
  assert.equal(again.turns.flatMap((t) => t.calls).filter((c) => !c.scripted).length, 1);
  assert.equal(callOn(player, 'no_such_tool', {}).error.code, -32602);
}));

const sim = (body) => `(() => { const { scene, steps: s } = AgentSim; AgentSim.define({ name: 'agent-t', server: 'shop', requirements: { FIND: 'items are found' }, worlds: { W: () => ({ who: null }) },
  tools: { find: { doc: 'Find an item', implements: ['FIND'], example: { q: 'a' }, run: (st, a) => ({ q: a.q, who: st.who }) } },
  scenes: { W: [scene('Shop', [s.start('sess'), s.user('find b')${body}])] } }); })();`;
const written = (dir, body) => {
  const file = join(dir, 'shop.sim.js');
  writeFileSync(file, sim(body));
  const loaded = loadSim(file);
  return { loaded, node: findScene(loaded, 'Shop') };
};

test('of several calls to one tool, the closest to the script is held to its check', () => withDir((dir) => {
  const { loaded, node } = written(dir, `, s.call('find', { q: 'b' }), s.expect('FIND', 'b is found', (st, last) => last.q === 'b'), s.say('ok')`);
  const journal = join(dir, 'j.jsonl');
  const player = createPlayer(loaded, node, journal);
  startTurn(loaded, node, journal);
  for (const q of ['a', 'b', 'c']) callOn(player, 'find', { q });
  const r = pathReport(loaded, node, scriptOf(loaded, node), readJournal(journal));
  assert.equal(r.onPath, true, JSON.stringify(r));
  eq(r.turns[0].calls.map((c) => c.scripted), [false, true, false]);
}));

test('the client signs in and repeats the call: the agent calls once and gets the signed-in answer', () => withDir((dir) => {
  const { loaded, node } = written(dir, `, s.call('find', { q: 'b' }), s.authorize({ principal: { subject: 'ann' } }), s.call('find', { q: 'b' }), s.expect('FIND', 'found again', (st, last) => last.q === 'b'), s.say('ok')`);
  const script = scriptOf(loaded, node);
  eq(script.turns[0].items.filter((x) => x.kind !== 'world' && x.kind !== 'check').map((x) => x.kind), ['call', 'retry']);
  const journal = join(dir, 'j.jsonl');
  startTurn(loaded, node, journal);
  assert.ok(callOn(createPlayer(loaded, node, journal), 'find', { q: 'b' }).result);
  assert.equal(pathReport(loaded, node, script, readJournal(journal)).onPath, true);
}));

test('a journal belongs to one scene', () => withDir((dir) => {
  const [a, b] = promptCases(mail);
  const journal = join(dir, 'j.jsonl');
  startTurn(mail, findScene(mail, a.scene), journal);
  assert.throws(() => startTurn(mail, findScene(mail, b.scene), journal), /use a new journal/);
}));

test('the commands: prompts, turn, play over stdio and path', () => withDir(async (dir) => {
  const bin = join(ROOT, 'bin/rehearsal.mjs');
  const sim = join(ROOT, 'examples/mail/mail.sim.js');
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
  const node = target();
  const at = ['--scene', node.pathKey, '--journal', join(dir, 'j.jsonl')];
  const cases = JSON.parse(run('prompts', sim).stdout).cases;
  const c = cases.find((x) => x.scene === node.pathKey);
  assert.equal(JSON.parse(run('turn', sim, ...at).stdout).prompt, c.turns[0].prompt);
  const child = spawn(process.execPath, [bin, 'play', sim, ...at], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  let out = '';
  for await (const d of child.stdout) out += d;
  const [init, list] = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  eq(list.result.tools.map((t) => t.name), Object.entries(mail.def.tools).filter(([, t]) => !t.unlisted).map(([k]) => k));
  assert.ok(list.result.tools.every((t) => t.description && t.inputSchema.type === 'object'));
  const report = run('path', sim, ...at);
  assert.equal(report.status, 1);
  assert.match(report.stdout, /^Left the path in turn 1\./);
}));
