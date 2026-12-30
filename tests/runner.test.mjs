import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSim } from '../build.mjs';
import { findScene, scriptOf } from '../agent.mjs';
import { readFindings } from '../findings.mjs';
import { miniMail } from './helpers/mini-mail.mjs';
import { currentRuns, DEBRIEF, readRuns, resultOf, worst } from '../runner.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIM = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');
const FINISH = 'Read note, reply, and finish cleanly';
const EXPORT = 'Export notes via async MCP Task';
const FIRST = 'Check my work and finish up.';
const SECOND = 'Export my inbox to a file.';
const loaded = loadSim(SIM);
const scripted = scriptOf(loaded, findScene(loaded, FINISH)).turns[0].items.filter((x) => x.kind === 'call').map((c) => [c.tool, c.args]);

// A sim in its own folder with settings beside it, and a machine tool that is folders and local processes.
async function bench(settings, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-runner-'));
  try {
    const sim = join(dir, 'mini-mail.sim.js');
    writeFileSync(sim, miniMail());
    mkdirSync(join(dir, 'fake/vms'), { recursive: true });
    if (settings) writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${settings};\n`);
    const env = { ...process.env, REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache'), REHEARSAL_CONFIG: join(dir, 'config') };
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    const run = (args, more = {}) => new Promise((done) => {
      const child = spawn(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'test', sim, ...args], { env: { ...env, ...more } });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => done({ code, out, err, json: () => JSON.parse(out) }));
    });
    const calls = () => (existsSync(join(dir, 'fake/calls.jsonl')) ? readFileSync(join(dir, 'fake/calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
    const verb = (v) => calls().filter((c) => c.slice(0, 2).join(' ') === v);
    await fn({ dir, sim, run, calls, verb, left: () => readdirSync(join(dir, 'fake/vms')) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const agent = (plan, more = '{}') => `{ agent: standIn(${JSON.stringify(plan)}, ${more}) }`;

test('an agent that makes the scripted calls is on script; each run has its own machine, gone afterwards', () => bench(agent({ [FIRST]: scripted }), async ({ run, verb, left, sim }) => {
  const r = await run(['--scene', FINISH, '--runs', '3', '--format', 'json']);
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual(r.json().map((x) => [x.result, x.report.distance.made, x.report.distance.missed]), Array(3).fill(['on script', 2, 0]));
  assert.equal(new Set(verb('machine create').map((c) => c[c.indexOf('--name') + 1])).size, 3);
  assert.deepEqual(left(), []);
  assert.equal(verb('pack create').length, 1);
  await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(verb('pack create').length, 1, 'the image is kept');
  assert.equal(Object.values(readRuns(sim, loadSim(sim).sha256))[0].length, 4);
}));

test('only the bridge, the hook and their settings go into the machine, with none of the script', () => bench(agent({ [FIRST]: scripted }), async ({ run, verb }) => {
  await run(['--scene', FINISH, '--runs', '1']);
  assert.deepEqual(verb('machine cp').map((c) => c.at(-1).split(':')[1]), ['/opt/rehearsal/bridge.cjs', '/opt/rehearsal/mcp.json', '/opt/rehearsal/hook.cjs', '/opt/rehearsal/settings.json']);
  const made = verb('machine create')[0];
  assert.equal(made.includes('--volume'), false);
  assert.deepEqual(made.filter((_, i) => made[i - 1] === '--deny-cidr'), ['0.0.0.0/0', '::/0'], 'an agent with no hosts is offline');
}));

test('a missed call is diverged, and too many extra ones is wandered', () => bench(agent({ [FIRST]: [scripted[0]] }), async ({ dir, run }) => {
  const missed = await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(missed.code, 1);
  assert.match(missed.out, /diverged; 1 of 2 scripted calls made, 1 missed, 0 extra; .*left the script in message 1/);
  const extra = [...Array(8).fill(['read_notes', {}]), ...scripted];
  writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${agent({ [FIRST]: extra })};\n`);
  assert.match((await run(['--scene', FINISH, '--runs', '1'])).out, /wandered; 2 of 2 scripted calls made, 0 missed, 8 extra/);
  assert.match((await run(['--scene', FINISH, '--runs', '1', '--allow-extra', '8'])).out, /on script; 2 of 2/);
  assert.match((await run([])).out, /^on script +.*Read note.*\(1 run\)$/m, 'only the last start counts');
}));

test('every message of a scene goes to the same machine, in order', () => bench(agent({ [FIRST]: [], [SECOND]: [['export_notes', {}]] }), async ({ run, verb }) => {
  const [r] = (await run(['--scene', EXPORT, '--runs', '1', '--format', 'json'])).json();
  assert.equal(r.result, 'on script');
  assert.deepEqual(r.messages.map((m) => m.prompt), [FIRST, SECOND]);
  assert.match(r.messages[1].reply, /exp-viewer/);
  assert.equal(verb('machine create').length, 1);
}));

test('an agent that fails or hangs is an error, not a divergence, and its machine is still removed', () => bench(agent({}, "{ command: () => ['sh', '-c', 'echo no key >&2; exit 7'] }"), async ({ dir, run, left }) => {
  const r = await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(r.code, 2);
  assert.match(r.out, /error; .*message 1: exit 7: no key/);
  writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${agent({}, "{ command: () => ['sleep', '30'] }")};\n`);
  assert.match((await run(['--scene', FINISH, '--runs', '1', '--timeout', '0.1'])).out, /error; .*message 1: timed out/);
  assert.deepEqual(left(), []);
}));

test('a run that left the script is asked why once it is scored, and nothing it does then counts', () => bench(agent({ [FIRST]: [scripted[0]], [DEBRIEF]: [scripted[1]] }, '{ hooks: false }'), async ({ dir, sim, run }) => {
  const left = await run(['--scene', FINISH, '--runs', '1', '--format', 'json']);
  const [r] = left.json();
  assert.deepEqual([r.result, r.report.distance.made, r.messages.length, r.debrief.prompt], ['diverged', 1, 1, DEBRIEF]);
  assert.match(r.debrief.reply, /The test is over/, 'the call it made then was not played');
  assert.match(r.debrief.then.prompt, /the script you were tested against[\s\S]*you left the script here[\s\S]*expected next/, 'then it is shown where it left');
  assert.equal(readFindings(sim)[0].debrief, r.debrief.reply);
  assert.equal((await run(['--scene', FINISH, '--runs', '1', '--no-debrief', '--format', 'json'])).json()[0].debrief, undefined);
  const beside = (text) => writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default ${text};\n`);
  beside(agent({ [FIRST]: scripted }));
  assert.equal((await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).json()[0].debrief, undefined, 'on script: nothing to ask');
  beside(`{ agent: { ...standIn({}), command: (o) => (o.turn > 1 ? ['sh', '-c', 'exit 9'] : standIn({}).command(o)) } }`);
  const mute = (await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).json()[0];
  assert.deepEqual([mute.result, mute.error, mute.debrief.error.slice(0, 6)], ['diverged', undefined, 'exit 9']);
}));

test('an agent that never asks for the tools is an error: it could not have followed the script', () => bench(agent({}, "{ command: () => ['echo', 'hello'], read: (out) => ({ reply: out }) }"), async ({ run }) => {
  const [r] = (await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).json();
  assert.deepEqual([r.result, r.error], ['error', 'message 1: the agent never asked for the simulated tools, so it did not have them']);
}));

test('a machine that does not go away at once is deleted again, and named when it stays', () => bench(agent({ [FIRST]: scripted }), async ({ run, left }) => {
  const once = await run(['--scene', FINISH, '--runs', '1'], { FAKE_SMOLVM_STUCK: '1' });
  assert.deepEqual([once.code, once.err, left()], [0, '', []]);
  const never = await run(['--scene', FINISH, '--runs', '1'], { FAKE_SMOLVM_STUCK: '99' });
  assert.equal(never.code, 0);
  assert.equal(left().length, 1);
  assert.match(never.err, new RegExp(`could not delete the machine ${left()[0]} \\(Error: database is locked\\)`));
}));

test('a subagent is followed through the hooks: its calls are its own, not extra ones of the agent', () => bench(agent({ [FIRST]: [
  ...scripted,
  ['event', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { prompt: 'Look around.' } }],
  ['event', { hook_event_name: 'SubagentStart', agent_id: 'a1' }],
  ['event', { hook_event_name: 'PreToolUse', agent_id: 'a1', tool_use_id: 'T1', tool_name: 'mcp__mail__export_notes' }],
  ['export_notes', {}, 'T1'],
  ['event', { hook_event_name: 'SubagentStop', agent_id: 'a1', last_assistant_message: 'Nothing new.' }],
] }, '{ hooks: true }'), async ({ run }) => {
  const [r] = (await run(['--scene', FINISH, '--format', 'json'])).json();
  assert.equal(r.result, 'on script');
  assert.equal(r.report.distance.extra, 0);
  const [w] = r.report.workers;
  assert.deepEqual([w.agent, w.extra], ['a1', true]);
  assert.deepEqual(w.rows.map((x) => [x.kind, x.what, x.agent.tool || x.agent.text]), [['extra', 'start', 'Look around.'], ['extra', 'call', 'export_notes'], ['extra', 'report', 'Nothing new.']]);
}));

test('without --scene or --all nothing runs', () => bench(agent({}), async ({ run, calls }) => {
  const r = await run([]);
  assert.equal(r.code, 0);
  assert.equal(r.out.match(/^not run /gm).length, 4);
  assert.match(r.out, /Nothing was run/);
  assert.deepEqual(calls(), []);
}));

test('Claude needs a login before anything is built', () => bench(null, async ({ run, verb }) => {
  const none = await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(none.code, 2);
  assert.match(none.err, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.deepEqual(verb('machine run'), []);
}));

test('a login is handed over by name and host only', () => bench("{ agent: { base: 'x', setup: [], version: null, command: () => ['true'], read: null } }", async ({ run, calls, verb }) => {
  await run(['--scene', FINISH, '--runs', '1'], { CLAUDE_CODE_OAUTH_TOKEN: 'value-to-look-for' });
  const made = verb('machine create')[0];
  assert.equal(made[made.indexOf('--credential') + 1], 'claude=CLAUDE_CODE_OAUTH_TOKEN@api.anthropic.com');
  assert.equal(made[made.indexOf('--allow-host') + 1], 'api.anthropic.com');
  assert.equal(JSON.stringify(calls()).includes('value-to-look-for'), false);
}));

test('a failed image build says which command failed and leaves nothing behind', () => bench("{ agent: { base: 'x', setup: ['echo broken >&2; exit 4'], credentials: null } }", async ({ dir, run, left }) => {
  const r = await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(r.code, 2);
  assert.match(r.err, /failed at: echo broken >&2; exit 4\nbroken/);
  assert.deepEqual([left(), readdirSync(join(dir, 'cache'))], [[], []]);
}));

test('without smolvm the message says where to get it; bad numbers are refused', () => bench(agent({}), async ({ run }) => {
  assert.match((await run(['--scene', FINISH], { REHEARSAL_SMOLVM: '/nowhere/smolvm' })).err, /needs smolvm, which is not installed: https/);
  for (const [flag, v] of [['--runs', '0'], ['--runs', '1.5'], ['--allow-extra', '-1'], ['--budget', 'x']]) assert.match((await run(['--scene', FINISH, flag, v])).err, new RegExp(`${flag} takes a`));
}));

test('a result stays when the sim changes, and says so', () => bench(agent({ [FIRST]: scripted }), async ({ run, sim }) => {
  await run(['--scene', FINISH, '--runs', '1']);
  assert.equal(Object.values(readRuns(sim, 'other'))[0][0].stale, true);
  writeFileSync(sim, `${readFileSync(sim, 'utf8')}\n// changed\n`);
  const { out } = await run([]);
  assert.match(out, /^on script .*\(1 run, before the sim last changed\)$/m);
  assert.equal(out.match(/^not run /gm).length, 3);
}));

// The mini-mail sim, saying something else about what it needs; nothing at all when onSim is left out.
const withNeeds = (sim, onSim) => writeFileSync(sim, miniMail({ needs: onSim ? `  needs: ${JSON.stringify(onSim)},` : '' }));

test('a scene nobody wrote needs for, or with fixtures still to build, cannot run', () => bench(agent({ [FIRST]: scripted }), async ({ sim, run, calls }) => {
  withNeeds(sim);
  assert.match((await run([])).out, /^needs a spec +.*Read note/m);
  const none = await run(['--scene', FINISH]);
  assert.equal(none.code, 2);
  assert.match(none.err, /"Read note, reply, and finish cleanly" needs a spec, so it cannot run/);
  assert.match((await run(['--all'])).err, /no test can run yet/);
  withNeeds(sim, { 'team-file': 'A file with the team names.' });
  assert.match((await run([])).out, /^requires fixtures +.*Read note.*\(to build: team-file\)$/m);
  assert.match((await run(['--scene', FINISH])).err, /requires fixtures: team-file, so it cannot run/);
  assert.deepEqual(calls(), [], 'no machine was started');
}));

test('built fixtures are set up in the machine before the agent starts, afresh for each run', () => bench(null, async ({ dir, sim, run }) => {
  withNeeds(sim, { 'team-file': 'A file with the team names.', repo: 'A folder.' });
  const look = "['sh', '-c', 'cat team.txt data/x; echo changed >> team.txt']";
  writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};
export default {
  agent: standIn({}, { command: () => ${look}, read: (out) => ({ reply: out }) }),
  fixtures: { 'team-file': ({ write }) => write('team.txt', 'ops\\n'), repo: async ({ exec, write }) => { await exec('mkdir data'); await write('data/x', 'one\\n'); } },
};
`);
  const runs = (await run(['--scene', FINISH, '--runs', '2', '--parallel', '1', '--format', 'json'])).json();
  assert.deepEqual(runs.map((r) => [r.messages[0].reply, r.fixtures]), Array(2).fill(['ops\none\n', ['team-file', 'repo']]));
  writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};
export default { agent: standIn({}), fixtures: { 'team-file': ({ exec }) => exec('echo no disk >&2; exit 1'), repo: () => {} } };
`);
  const [bad] = (await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).json();
  assert.equal(bad.result, 'error');
  assert.match(bad.error, /fixture "team-file": echo no disk >&2; exit 1\nno disk/);
  assert.deepEqual([bad.fixtures, bad.messages], [[], []]);
}));

test('runs are in the order they started, also within one second', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-order-'));
  try {
    for (const [id, started, batch] of [['20260101T000000-ff', '2026-01-01T00:00:00.100Z', 'a'], ['20260101T000000-00', '2026-01-01T00:00:00.900Z', 'b']]) {
      mkdirSync(join(dir, 'x.runs/s', id), { recursive: true });
      writeFileSync(join(dir, 'x.runs/s', id, 'run.json'), JSON.stringify({ id, started, batch, scene: 'S', sim_sha256: 'h' }));
    }
    assert.deepEqual(currentRuns(readRuns(join(dir, 'x.sim.js'), 'h').S).map((r) => r.batch), ['b']);
    assert.deepEqual(readRuns(join(dir, 'x.sim.js'), 'h').S.map((r) => r.batch), ['a', 'b']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the worst run is the result of a test', () => {
  const runs = (...rs) => rs.map((result) => ({ result }));
  assert.equal(worst(runs('on script', 'wandered')), 'wandered');
  assert.equal(worst(runs('diverged', 'on script')), 'diverged');
  const report = (d, more = {}) => ({ distance: { missed: 0, extra: 0, ...d }, turns: [{ ran: true, calls: [] }], checks: [], ...more });
  // A scripted slot of the drawing: `look` changes nothing, everything else does.
  const slot = (tool, kind = 'made') => ({ kind, script: { tool, args: {} } });
  const judge = (rep, ...slots) => resultOf(rep, [{ rows: slots }], (c) => c.tool !== 'look');
  const all = [slot('save'), slot('look'), slot('send')];
  assert.equal(judge(report({}), ...all), 'on script');
  const off = (n) => Array(n).fill({ kind: 'extra', agent: {} });
  const back = { ...slot('look'), agent: {} };
  assert.equal(judge(report({ extra: 7 }), ...off(7), ...all), 'on script');
  assert.equal(judge(report({ extra: 8 }), ...off(8), ...all), 'wandered');
  assert.equal(judge(report({ extra: 10 }), ...off(5), back, ...off(5), ...all), 'on script', 'two short detours are not wandering');
  assert.equal(judge(report({ missed: 1 }), slot('save'), slot('look', 'missed'), slot('send')), 'on script', 'a skipped lookup is listed, not judged');
  assert.equal(judge(report({ missed: 1 }), slot('save', 'missed'), slot('look'), slot('send')), 'diverged');
  assert.equal(judge(report({ missed: 1 }), slot('save'), slot('look', 'missed')), 'diverged', 'the last call is the goal');
  assert.equal(judge(report({}, { checks: [{ status: 'fail' }] }), ...all), 'on script');
  assert.equal(judge(report({}, { checks: [{ status: 'fail', kind: 'invariant' }] }), ...all), 'diverged');
  assert.equal(judge(report({}, { checks: [{ status: 'fail', kind: 'invariant' }], unplayed: ['load-skill'] }), ...all), 'on script');
  const refused = (...more) => report({}, { turns: [{ ran: true, calls: [{ tool: 'save', scripted: true, error: 'no' }, ...more] }] });
  assert.equal(judge(refused(), slot('save', 'failed'), slot('send')), 'diverged');
  assert.equal(judge(refused({ tool: 'save' }), slot('save', 'failed'), slot('send')), 'on script', 'it got through on a second go');
  assert.equal(judge(report({}, { turns: [{ ran: false, calls: [] }] }), ...all), 'diverged');
});

test('the agent hears what the script\'s hooks say, and Stop sends it back to work', () => bench(agent({ 'VIEWER: 1 new, 0 unread, 1 total': scripted }, '{ hooks: true }'), async ({ dir, run }) => {
  const [r] = JSON.parse((await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).out);
  assert.equal(r.result, 'on script');
  assert.match(r.messages[0].reply, /^told: Notes VIEWER: 0 new, 0 unread, 0 total\.\nsent back: VIEWER: 1 new/);
  assert.deepEqual(r.flow[0].rows.map((x) => [x.kind, x.event]), [['hook', 'SessionStart'], ['hook', 'Stop'], ['made', undefined], ['made', undefined]]);
  assert.equal(r.report.hooksNotRun, undefined);
  const journal = readFileSync(join(dir, 'mini-mail.runs', readdirSync(join(dir, 'mini-mail.runs'))[0], r.id, 'journal.jsonl'), 'utf8');
  assert.equal(journal.split('\n').filter((l) => l.includes('"event":"Stop"')).length, 2, 'the second Stop ran too, and said nothing');
}));

test('what the agent does after Stop sent it back is played after that Stop, so its check holds', () => bench(agent({ 'VIEWER: 1 new, 0 unread, 1 total': scripted, [SECOND]: [['export_notes', {}]] }, '{ hooks: true }'), async ({ run }) => {
  const [r] = JSON.parse((await run(['--scene', EXPORT, '--runs', '1', '--format', 'json'])).out);
  assert.equal(r.result, 'on script');
  assert.match(r.messages[0].reply, /sent back: VIEWER: 1 new/);
  assert.equal(r.report.distance.extra, 2, 'the note is read and answered in a scene that does not script it');
  assert.deepEqual(r.report.checks.filter((c) => c.status !== 'pass'), []);
}));

test('mini-mail: Stop tells an agent that answered from the startup count about the newer note, and leaves one that looked alone', async () => {
  const scene = 'No notes yet::A build server leaves a note over HTTP';
  const read = [['read_notes', { unread_only: true }]];
  for (const [when, sentBack] of [['VIEWER: 1 new, 0 unread, 1 total', true], ['Any new notes?', false]]) {
    await bench(agent({ [when]: read }, '{ hooks: true }'), async ({ run }) => {
      const [r] = JSON.parse((await run(['--scene', scene, '--format', 'json'])).out);
      assert.equal(r.result, 'on script', JSON.stringify(r.flow));
      assert.equal(r.messages[0].reply.includes('sent back: VIEWER: 1 new'), sentBack, r.messages[0].reply);
    });
  }
});

test('Stop says nothing to an agent that already did the work, and a hook nobody ran is reported', async () => {
  await bench(agent({ [FIRST]: scripted }, '{ hooks: true }'), async ({ run }) => {
    const [r] = JSON.parse((await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).out);
    assert.equal(r.result, 'on script');
    assert.ok(!r.messages[0].reply.includes('sent back'), r.messages[0].reply);
  });
  await bench(agent({ [FIRST]: scripted }), async ({ run }) => {
    const [r] = JSON.parse((await run(['--scene', FINISH, '--runs', '1', '--format', 'json'])).out);
    assert.deepEqual(r.report.hooksNotRun, ['SessionStart', 'Stop']);
  });
});

test('the work the mini-mail example sets up is finished, passes its tests and is not committed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-fixture-'));
  try {
    const sh = (command) => execFileSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8' });
    const { default: settings } = await import(pathToFileURL(SIM.replace('.sim.js', '.tests.mjs')).href);
    await settings.fixtures['finished-work']({ write: async (path, text) => writeFileSync(join(dir, path), text), exec: async (command) => sh(command) });
    assert.equal(sh('git status --porcelain'), ' M README.md\n M slug.js\n M slug.test.js\n');
    const { slug } = await import(pathToFileURL(join(dir, 'slug.js')).href);
    assert.deepEqual([slug('Hello, big World!'), slug('Hello, big World!', 10)], ['hello-big-world', 'hello-big']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
