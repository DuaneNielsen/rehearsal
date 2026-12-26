import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';
import { createPlayer, findScene, findingOf, flowOf, pathReport, placesOf, promptCases, readJournal, scriptOf, startTurn, whyText } from '../agent.mjs';
import { trackOf } from '../results.mjs';
import { addFinding, judgeFinding, readFindings } from '../findings.mjs';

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

// Two messages: the parent scene has the first, its child the second.
const twoMessages = (dir) => {
  const file = join(dir, 'build.sim.js');
  writeFileSync(file, `(() => { const { scene, steps: s } = AgentSim; const tool = (name) => ({ doc: name, implements: ['R'], example: { q: 'a' }, run: (st, a) => { if (a.q === 'bad') throw new Error('no such q'); st.did.push(name); return { name, ...a }; } });
    AgentSim.define({ name: 'agent-b', server: 'b', requirements: { R: 'work is recorded' }, worlds: { W: () => ({ did: [] }) },
      hooks: { SessionStart: () => ({ context: 'read the plan first' }) },
      tools: { ...Object.fromEntries(['plan', 'step', 'save', 'other'].map((n) => [n, tool(n)])), look: { doc: 'look', implements: ['R'], example: { q: 'a' }, run: (st, a) => a } },
      scenes: { W: [scene('Plan it', [s.start('s'), s.user('plan it'), s.call('plan', { q: 'a' }), s.call('step', { q: 'a' }), s.say('ok'), s.stop()],
        [scene('Save it', [s.user('save it'), s.call('look', { q: 'a' }), s.call('save', { q: 'a' }), s.expect('R', 'it is saved', (st) => st.did.includes('save')), s.say('ok'), s.stop()])])] } }); })();`);
  const loaded = loadSim(file);
  return { file, loaded, node: findScene(loaded, 'Save it') };
};
let runs = 0;
const ran = (dir, { loaded, node }, messages, opts) => {
  const journal = join(dir, `run${runs += 1}.jsonl`);
  const player = createPlayer(loaded, node, journal);
  for (const calls of messages) {
    startTurn(loaded, node, journal);
    for (const c of calls) { const [tool, q = 'a'] = c.split(':'); callOn(player, tool, { q }); }
  }
  const entries = readJournal(journal);
  return { journal, entries, report: pathReport(loaded, node, scriptOf(loaded, node), entries, opts) };
};

test('the first divergence is found on the scene and step that own it', () => withDir((dir) => {
  const at = twoMessages(dir);
  const where = (messages, opts) => {
    const { report } = ran(dir, at, messages, opts);
    const d = report.firstDivergence;
    return { onPath: report.onPath, ...(d ? { kind: d.kind, turn: d.turn, scene: d.scene, on: d.type === 'tool' ? at.loaded.S.run(at.loaded.def, at.node.id).events.find((e) => e.type === 'tool' && e.step === d.step).tool : d.type } : {}) };
  };
  const parent = 'W::Plan it';
  const child = 'W::Plan it > Save it';
  eq(where([['plan', 'step'], ['look', 'save']]), { onPath: true });
  // Two or three extra calls are fine.
  eq(where([['plan', 'other', 'other', 'step'], ['look', 'save', 'look']]), { onPath: true });
  // Missed, on the parent scene's step, with other calls instead: the missed call is what is flagged, not the extras.
  eq(where([['plan', 'other', 'other', 'other', 'other', 'other'], ['look', 'save']]), { onPath: false, kind: 'missed', turn: 1, scene: parent, on: 'step' });
  eq(where([['plan', 'step'], ['look']]), { onPath: false, kind: 'missed', turn: 2, scene: child, on: 'save' });
  eq(where([['plan', 'step'], []]), { onPath: false, kind: 'missed', turn: 2, scene: child, on: 'look' });
  // The script has it in message 2 and the agent did it in message 1: reported there, and still on the path.
  eq(where([['plan', 'step', 'save'], ['look']]), { onPath: true, kind: 'moved', turn: 1, scene: parent, on: 'step' });
  // A read is different: looking in message 1 is no substitute for looking in message 2.
  eq(where([['plan', 'step', 'look'], ['save']]), { onPath: false, kind: 'missed', turn: 2, scene: child, on: 'look' });
  // The same work in another order inside one message.
  eq(where([['step', 'plan'], ['look', 'save']]), { onPath: true, kind: 'moved', turn: 1, scene: parent, on: 'plan' });
  // On the path, but only after far more calls than the script needs.
  eq(where([['plan', 'step'], ['other', 'look', 'look', 'other', 'other', 'save']], { allowExtra: 2 }), { onPath: true, kind: 'extra', turn: 2, scene: child, on: 'save' });
  eq(where([['plan', 'step'], ['other', 'look', 'look', 'other', 'other', 'save']]), { onPath: true }); // three in a row is not wandering
  eq(where([['plan', 'step'], ['other', 'look', 'look', 'other', 'other', 'save']], { allowExtra: 3 }), { onPath: true }); // four extra in all, but only three in a row
  // Extra calls that lead back to the script are not where it left, when it misses a call later on.
  eq(where([['plan', 'other', 'other', 'other', 'other', 'step'], ['look']]), { onPath: false, kind: 'missed', turn: 2, scene: child, on: 'save' });
  // Every skip is a place of its own, one for each message, and the drawing marks both.
  const two = ran(dir, at, [['plan', 'other', 'other', 'other', 'other'], ['save']]);
  const flow = flowOf(at.loaded, at.node, two.entries);
  eq(placesOf({ flow, report: two.report }).map((p) => [p.kind, p.turn, p.expected]), [['left', 0, 'Calls step({"q":"a"})'], ['left', 1, 'Calls look({"q":"a"})']]);
  eq(trackOf(flow), [['made', 1], ['extra', 4], ['left', 1], ['missed', 1], ['left', 1], ['missed', 1], ['made', 1]]);
  eq(where([['plan', 'step:bad'], ['look', 'save']]), { onPath: false, kind: 'failed', turn: 1, scene: parent, on: 'step' });
}));

test('a failed check is the divergence when the calls match, unless part of the script could not be played', () => withDir((dir) => {
  const { loaded, node } = written(dir, `, s.call('find', { q: 'b' }), s.expect('FIND', 'b is found', (st, last) => last.q === 'b'), s.say('ok')`);
  const journal = join(dir, 'j.jsonl');
  startTurn(loaded, node, journal);
  callOn(createPlayer(loaded, node, journal), 'find', { q: 'c' });
  const script = scriptOf(loaded, node);
  const d = pathReport(loaded, node, script, readJournal(journal)).firstDivergence;
  eq([d.kind, d.expected], ['check', 'FIND: b is found']);
  assert.equal(pathReport(loaded, node, { ...script, unplayed: ['rest'] }, readJournal(journal)).firstDivergence, undefined);
}));

// A build read again and again for its step: the same call each time, told apart only by the answer.
const steps = `(() => { const { scene, steps: s } = AgentSim; AgentSim.define({ name: 'steps-t', server: 'build', requirements: { STEP: 'steps are done' }, worlds: { W: () => ({ n: 0 }) },
  tools: { read: { doc: 'Read the step', implements: ['STEP'], example: {}, run: (st) => ({ step: st.n }) }, done: { doc: 'Finish a step', implements: ['STEP'], example: {}, run: (st, a) => { st.n += a.n || 1; return { ok: true }; } }, last: { doc: 'Finish', implements: ['STEP'], example: {}, run: () => ({ ok: true }) }, more: { doc: 'More', implements: ['STEP'], example: {}, run: () => ({ ok: true }) }, end: { doc: 'End', implements: ['STEP'], example: {}, run: () => ({ ok: true }) } },
  scenes: { W: [scene('Build', [s.start('sess'), s.user('go'), s.call('read', {}), s.call('done', {}), s.call('read', {}), s.call('done', {}), s.call('read', {}), s.call('last', {}), s.call('more', {}), s.call('end', {}), s.say('ok')])] } }); })();`;

test('of several scripted calls that are the same, the one that was answered alike is taken', () => withDir((dir) => {
  const file = join(dir, 'steps.sim.js');
  writeFileSync(file, steps);
  const loaded = loadSim(file);
  const node = findScene(loaded, 'Build');
  const journal = join(dir, 'j.jsonl');
  const player = createPlayer(loaded, node, journal);
  startTurn(loaded, node, journal);
  callOn(player, 'done', { n: 2 }); // both steps in one call, so its read can stand for the second of the script's or the third
  callOn(player, 'read', {});
  const entries = readJournal(journal);
  const flow = flowOf(loaded, node, entries);
  eq(flow[0].rows.filter((r) => r.script.tool === 'read').map((r) => r.kind), ['missed', 'missed', 'made']);
  // It left at the first call, again in the middle, and stopped at the last: every place, with what it had last read and what was next.
  const report = pathReport(loaded, node, scriptOf(loaded, node), entries);
  const places = placesOf({ flow, report });
  eq(places.map((p) => [p.kind, p.u, p.last && p.last.tool]), [['left', 0, null], ['left', 2, 'done'], ['stopped', 5, 'read']]);
  eq([places[1].why, places[1].expected, places[1].actual], ['2 scripted calls were never made', 'Calls read({}), then done', 'Went on to read without them.']);
  assert.match(places[2].last.result, /2/);
  assert.match(places[2].expected, /^Calls last\(\{\}\), and 2 more after it/);
  // The question shows the script to there and two calls on, never the rest.
  const asked = whyText({ flow, report });
  assert.match(asked, /1\. read .*\n {2}2\. done[\s\S]*5\. read\n {2}--> you stopped here\.\n {2}6\. last {3}\(expected next\)\n {2}7\. more {3}\(expected next\)\n\nAnswer/);
  assert.doesNotMatch(asked, /\bend\b/);
  assert.equal(whyText({ flow, report: { ...report, firstDivergence: null } }), null);
}));

test('the distance counts scripted calls made and missed, and splits the extra ones', () => withDir((dir) => {
  const at = twoMessages(dir);
  const { report } = ran(dir, at, [['plan', 'plan', 'other', 'save'], ['other']]);
  eq(report.distance, { scripted: 4, made: 2, moved: 1, missed: 2, extra: 3, repeats: 1, unscripted: 2 });
  eq(report.hooksNotRun, ['SessionStart']);
}));

test('a finding names the run, keeps its verdict when the command runs again, and stays beside those of other runs', () => withDir((dir) => {
  const at = twoMessages(dir);
  const by = { model: 'm1', author: 'tester', reply: 'Saved it.' };
  const finding = (messages) => { const r = ran(dir, at, messages); return findingOf(at.loaded, r.report, r.entries, by); };
  const first = addFinding(at.file, finding([['plan:z'], ['look', 'save']]));
  eq([first.path, first.scene, first.model, first.author, first.reply, first.message], ['W::Plan it > Save it', 'W::Plan it', 'm1', 'tester', 'Saved it.', 1]);
  eq(first.argsDiffer, ['plan: q']);
  assert.match(first.run, /^\d{4}-/);
  judgeFinding(at.file, first.id, 'design', 'owner', ' the hook is vague ');
  assert.deepEqual([addFinding(at.file, first)].map((f) => [f.verdict, f.verdictNote]), [['design', 'the hook is vague']]);
  const second = addFinding(at.file, finding([['plan', 'step'], ['look']]));
  const third = addFinding(at.file, finding([['plan', 'step'], ['save']]));
  eq(readFindings(at.file).map((f) => f.id), [first.id, second.id, third.id]);
  assert.notEqual(second.id, third.id);
  assert.throws(() => judgeFinding(at.file, 'nope', 'script', 'owner'), /no finding/);
  assert.throws(() => judgeFinding(at.file, first.id, 'maybe', 'owner'), /verdict must be/);
  assert.equal(finding([['plan', 'step'], ['look', 'save']]), null);
  // A damaged file is reported, not written over.
  writeFileSync(join(dir, 'build.findings.json'), '{');
  assert.throws(() => addFinding(at.file, first), /is not JSON/);
}));

test('path --findings writes the finding, leaves the review file alone, and refuses a run of an older sim', () => withDir((dir) => {
  const at = twoMessages(dir);
  const review = join(dir, 'build.review.json');
  const mine = JSON.stringify({ version: 1, paths: { 'W::Plan it': { status: 'needs_change', note: 'mine' } } });
  writeFileSync(review, mine);
  const { journal } = ran(dir, at, [['plan'], ['look', 'save']]);
  writeFileSync(join(dir, 'replies.json'), JSON.stringify(['Planned.', 'Saved.']));
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), ...args], { encoding: 'utf8' });
  const path = ['path', '--journal', journal, '--scene', at.node.pathKey, '--findings', '--model', 'm1', '--replies', join(dir, 'replies.json'), at.file];
  const out = run(...path);
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stdout, /Distance: 3 of 4 scripted calls made, 1 missed, 0 extra/);
  assert.match(out.stdout, /First leaves the script in message 1, in "W::Plan it"/);
  const [f] = JSON.parse(run('findings', at.file, '--format', 'json').stdout);
  eq([f.kind, f.reply], ['missed', 'Planned.']);
  assert.equal(readFileSync(review, 'utf8'), mine);
  assert.match(run('findings', at.file, '--id', f.id, '--verdict', 'script', '--note', 'nobody asked for it').stdout, /\[to fix: script, says the agent\]\n  WRONG:  nobody asked for it/);
  assert.match(run('findings', at.file, '--id', f.id, '--clear').stdout, /No findings/);
  writeFileSync(at.file, `${readFileSync(at.file, 'utf8')}\n`);
  const stale = run(...path);
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /the sim changed since this run/);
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

test('a run that never makes a scripted call, with its own calls between the ones it missed, still says where it left', () => {
  const call = (tool) => ({ tool, args: {} });
  const extra = (tool) => ({ kind: 'extra', agent: call(tool), diverged: false });
  const missed = (tool) => ({ kind: 'missed', script: call(tool), diverged: false });
  const flow = [{ rows: [extra('whoami'), missed('create')] }, { rows: [extra('get'), missed('register')] }];
  const report = { firstDivergence: { kind: 'missed', turn: 1 } };
  const [first] = placesOf({ flow, report, result: 'diverged' });
  assert.equal(first.expected, 'Calls create({}), then register');
  assert.equal(first.actual, 'Called whoami, then ended its turn without them.');
});
