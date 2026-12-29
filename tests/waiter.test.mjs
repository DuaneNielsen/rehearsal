// The waiter: backgroundWatch via 'command' in the engine, and the scripts in examples/wake that do it for real.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

import { feeder } from '../examples/wake/patterns.tests.mjs';
import { loadSettings, readiness } from '../runner.mjs';
const example = (file) => fileURLToPath(new URL(`../examples/wake/${file}`, import.meta.url));
const { S, def } = loadSim(example('wake.sim.js'));
const nodes = S.nodes(def);
const node = (title) => nodes.find((n) => n.title === title).id;
const GEMINI = ['tools.shell.backgroundCompletionBehavior=inject', 'experimental.modelSteering'];
const run = (title, harness, extra = {}) => {
  const r = S.run(def, node(title), undefined, undefined, { harness, ...extra });
  return { r, pushes: r.events.filter((e) => e.type === 'push'), watches: r.events.filter((e) => e.type === 'watch') };
};
const TOOL = { 'claude-code': 'Bash', codex: 'exec_command', 'gemini-cli': 'run_shell_command', antigravity: 'run_command', copilot: 'bash' };

for (const [harness, tool] of Object.entries(TOOL)) {
  test(`${harness}: the same scene wakes the idle agent through its own waiter`, () => {
    const { pushes, watches, r } = run('A failed build wakes the agent', harness);
    assert.equal(watches[0].via, 'command');
    assert.equal(watches[0].call.tool, tool);
    assert.equal(pushes[0].wakes, false, 'filtered out');
    assert.equal(pushes[0].parts.length, 0);
    assert.match(pushes[0].warn, /does not pass the filter/);
    assert.equal(pushes[1].wakes, true);
    assert.equal(pushes[1].parts.length, 1);
    assert.equal(r.checks.filter((c) => !c.pass).map((c) => c.label).join(', '), '');
    assert.ok(r.checks.length >= 4);
  });
}

test('the agent gets the event text from the waiter; codex gets a fixed message as the user, without it', () => {
  assert.match(run('A failed build wakes the agent', 'claude-code').pushes[1].parts[0].text, /build 43 failed/);
  const codex = run('A failed build wakes the agent', 'codex').pushes[1];
  assert.equal(codex.parts[0].role, 'user · codex queue (relay)');
  assert.doesNotMatch(codex.parts[0].text, /build 43/);
});

test('codex: the relay stays running, so arming again starts nothing', () => {
  const { watches, pushes } = run('It waits again and hears the next one', 'codex');
  assert.match(watches[1].warn, /already running/);
  assert.equal(pushes[2].wakes, true);
});

test('gemini-cli without its two settings: the waiter ends and the agent stays asleep', () => {
  const { pushes, r } = run('A failed build wakes the agent', 'gemini-cli', { optIns: [GEMINI[0]] });
  assert.equal(pushes[1].wakes, false);
  assert.equal(pushes[1].parts.length, 0);
  assert.match(pushes[1].warn, /experimental\.modelSteering/);
});

test('an event between two waiters is reported by the next one, once, and the filter applies to it', () => {
  const { watches } = run('A failure between two waits is not lost', 'claude-code');
  assert.equal(watches[1].caught.text, 'build 44 failed');
  assert.equal(watches[1].parts.length, 2);
});

for (const harness of Object.keys(TOOL)) {
  test(`${harness}: a waiter that dies is noticed by the server, and the user's pasted line brings it back`, () => {
    const { r, watches } = run('The waiter dies and the user says so', harness);
    assert.equal(r.checks.filter((c) => !c.pass).map((c) => c.label).join(', '), '');
    assert.equal(r.events.filter((e) => e.type === 'watch-drop')[0].ids.length, 1);
    assert.equal(watches.at(-1).caught.text, 'build 44 failed');
  });
}

// The scripts, run for real.
const dir = () => mkdtempSync(join(tmpdir(), 'rehearsal-waiter-'));
const children = new Set();
after(() => { for (const c of children) c.kill('SIGKILL'); });
function waiter(cwd, args, env = {}) {
  const child = spawn(process.execPath, [example('wait.mjs'), ...args], { cwd, env: { ...process.env, WAKE_POLL_MS: '20', WAKE_SETTLE_MS: '20', ...env } });
  children.add(child);
  child.on('close', () => children.delete(child));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
  return { child, done };
}
const armed = async (cwd, name = 'default') => {
  for (let i = 0; i < 500; i++) {
    try { readFileSync(join(cwd, '.wake', `${name}.cursor`)); return; } catch { await new Promise((r) => setTimeout(r, 10)); }
  }
  throw new Error('the waiter never armed');
};

test('wait.mjs: old lines are ignored, one event per run, and nothing is lost between runs', async () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'events.log'), 'old\n');
    const first = waiter(cwd, ['--source', 'events.log']);
    await armed(cwd);
    appendFileSync(join(cwd, 'events.log'), 'one\ntwo\n');
    assert.deepEqual(await first.done, { code: 0, out: 'one\n' });
    assert.deepEqual(await waiter(cwd, ['--source', 'events.log']).done, { code: 0, out: 'two\n' });
    assert.equal(readFileSync(join(cwd, '.wake/default.events'), 'utf8'), 'one\ntwo\n');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs: a second waiter is refused, --status says so, and a killed one leaves nothing behind', async () => {
  const cwd = dir();
  const status = () => spawnSync(process.execPath, [example('wait.mjs'), '--status'], { cwd }).status;
  try {
    const first = waiter(cwd, ['--source', 'events.log']);
    await armed(cwd);
    assert.equal(status(), 0);
    const second = await waiter(cwd, ['--source', 'events.log']).done;
    assert.equal(second.code, 3);
    assert.match(second.out, /already running/);
    first.child.kill('SIGTERM');
    await first.done;
    assert.equal(status(), 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs: an events URL is polled with its cursor', async () => {
  const events = [{ id: 1 }];
  const heard = [];
  const server = createServer((req, res) => {
    const query = new URL(req.url, 'http://x').searchParams;
    heard.push(query.get('waiter'));
    const after = Number(query.get('after') || 0);
    res.end(JSON.stringify({ events: events.slice(after), nextCursor: String(events.length) }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cwd = dir();
  try {
    const w = waiter(cwd, ['--source', `http://127.0.0.1:${server.address().port}/events`]);
    await armed(cwd);
    events.push({ id: 2 });
    assert.deepEqual(await w.done, { code: 0, out: '{"id":2}\n' });
    assert.ok(heard.length >= 2 && heard.every((n) => n === 'default'), `every poll is a heartbeat: ${heard}`);
  } finally { server.close(); rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs: a server that is down is reported once, not on every try', async () => {
  const cwd = dir();
  try {
    const w = waiter(cwd, ['--source', 'http://127.0.0.1:1/events']);
    let err = '';
    w.child.stderr.on('data', (d) => { err += d; });
    await new Promise((r) => setTimeout(r, 600));
    w.child.kill('SIGTERM');
    await w.done;
    assert.equal(err.split('\n').filter(Boolean).length, 1, err);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('check-waiter.mjs: tells a session to start a waiter only when none runs, and blocks Stop until one does', async () => {
  const cwd = dir();
  const env = { ...process.env, CLAUDE_PROJECT_DIR: cwd, WAKE_GRACE_TRIES: '0' };
  const check = (input, extra = [], from = cwd) => spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log', ...extra], { cwd: from, env, input: JSON.stringify(input), encoding: 'utf8' }).stdout;
  try {
    const start = JSON.parse(check({ hook_event_name: 'SessionStart' }));
    assert.match(start.hookSpecificOutput.additionalContext, /wait\.mjs --source \S+events\.log --as default --dir \S+\.wake/);
    assert.match(JSON.parse(check({}, ['--relay'])).hookSpecificOutput.additionalContext, /codex-relay\.sh/);
    assert.equal(JSON.parse(check({ hook_event_name: 'Stop' })).decision, 'block');
    assert.equal(JSON.parse(check({ hook_event_name: 'Stop', stop_hook_active: true })).decision, 'block', 'a second try is no way out');
    const w = waiter(cwd, ['--source', 'events.log']);
    await armed(cwd);
    assert.equal(check({ hook_event_name: 'SessionStart' }), '');
    mkdirSync(join(cwd, 'sub'));
    assert.equal(check({ hook_event_name: 'Stop' }, [], join(cwd, 'sub')), '', 'a subdirectory sees the same waiter');
    w.child.kill('SIGTERM');
    await w.done;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('codex-relay.sh: a named waiter is named in the message, and a stop file is said out loud', () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'codex'), '#!/bin/sh\necho "$@" >> calls\nmkdir -p .wake; touch .wake/stop\n');
    chmodSync(join(cwd, 'codex'), 0o755);
    const env = { ...process.env, PATH: `${cwd}${delimiter}${process.env.PATH}`, CODEX_THREAD_ID: 't', CODEX_HOME: cwd };
    const relay = () => spawnSync(example('codex-relay.sh'), ['true', '--as', 'builds', '--dir', '.wake'], { cwd, env, encoding: 'utf8', timeout: 20000 });
    assert.equal(relay().status, 0);
    assert.match(readFileSync(join(cwd, 'calls'), 'utf8'), /\.wake\/builds\.events/);
    const stopped = relay();
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /stop exists/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const harness of Object.keys(TOOL)) {
  test(`${harness}: all three wake patterns replay with every check passing`, async () => {
    const loaded = loadSim(example('patterns.sim.js'));
    const scenes = loaded.S.nodes(loaded.def).filter((n) => n.leaf);
    assert.equal(scenes.length, 3);
    for (const node of scenes) {
      const r = loaded.S.run(loaded.def, node.id, { harness });
      assert.equal(r.checks.filter((c) => !c.pass).map((c) => c.label).join(', '), '', node.title);
    }
  });
}

test('the patterns\' feeder writes the next failure only once a new waiter has started', async () => {
  const cwd = dir();
  const feed = spawn('sh', ['-c', feeder(cwd, 1)], { stdio: 'ignore' });
  children.add(feed);
  try {
    writeFileSync(join(cwd, 'events.log'), '');
    const heard = [];
    for (let i = 0; i < 3; i += 1) heard.push((await waiter(cwd, ['--source', 'events.log']).done).out.trim());
    assert.equal(heard.join(' | '), 'build 43 failed | build 44 failed | watch closed: do not start the waiter again');
  } finally { feed.kill('SIGKILL'); rmSync(cwd, { recursive: true, force: true }); }
});

test('patterns.tests.mjs sets up every scene, and points the agent at the real hook', async () => {
  const loaded = loadSim(example('patterns.sim.js'));
  const settings = await loadSettings(example('patterns.sim.js'));
  for (const node of loaded.S.nodes(loaded.def).filter((n) => n.leaf)) assert.equal(readiness(loaded, node, settings).state, 'ready', node.title);
  const argv = settings.agent.command({ prompt: 'p', model: 'm', turn: 1, mcpConfig: 'c', settings: 's' });
  assert.equal(argv[argv.indexOf('--settings') + 1], '/home/agent/hooks.json');
});

test('check-waiter.mjs answers in each harness\'s shape, and .wake/stop switches it off', () => {
  const cwd = dir();
  const check = (input, extra = [], env = {}) => spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log', ...extra], { cwd, env: { ...process.env, WAKE_GRACE_TRIES: '0', ...env }, input: JSON.stringify(input), encoding: 'utf8' }).stdout;
  try {
    assert.equal(JSON.parse(check({ hook_event_name: 'AfterAgent' })).decision, 'block');
    assert.equal(JSON.parse(check({ hook_event_name: 'SessionStart' })).additionalContext, undefined);
    assert.match(JSON.parse(check({ hook_event_name: 'SessionStart' }, ['--copilot'])).additionalContext, /wait\.mjs/);
    assert.match(JSON.parse(check({ hookEventName: 'SessionStart', cwd })).injectSteps[0].systemMessage.systemMessage, /wait\.mjs/);
    assert.equal(JSON.parse(check({ hookEventName: 'Stop', cwd })).decision, 'continue');
    assert.equal(JSON.parse(check({ hookEventName: 'Stop', continuationActive: true, cwd })).decision, 'continue');
    assert.equal(check({ hookEventName: 'Stop', terminationReason: 'USER_CANCELED', cwd }), '{}\n', 'the user stopped it');
    assert.equal(check({ hook_event_name: 'Stop', agent_id: 'a1' }), '', 'a subagent needs no waiter');
    mkdirSync(join(cwd, '.wake'), { recursive: true });
    writeFileSync(join(cwd, '.wake/stop'), '');
    assert.equal(check({ hook_event_name: 'Stop' }), '');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs: a pid file left by a killed waiter goes stale, so a new one may start', async () => {
  const cwd = dir();
  try {
    mkdirSync(join(cwd, '.wake'));
    writeFileSync(join(cwd, '.wake/default.pid'), String(process.pid)); // a live process id, but no heartbeat
    utimesSync(join(cwd, '.wake/default.pid'), new Date(0), new Date(0));
    assert.equal(spawnSync(process.execPath, [example('wait.mjs'), '--status'], { cwd }).status, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('codex-relay.sh: queues a fixed message for the thread each time the waiter returns, and stops on the stop file', () => {
  const cwd = dir();
  try {
    // A codex that records its arguments, and ends the relay after two messages.
    writeFileSync(join(cwd, 'codex'), '#!/bin/sh\necho "$@" >> calls\n[ "$(wc -l < calls)" -ge 2 ] && touch .wake/stop\nexit 0\n');
    chmodSync(join(cwd, 'codex'), 0o755);
    const env = { ...process.env, PATH: `${cwd}${delimiter}${process.env.PATH}`, CODEX_THREAD_ID: 'thread-1', CODEX_HOME: cwd };
    const r = spawnSync(example('codex-relay.sh'), ['sh', '-c', 'mkdir -p .wake; echo secret-event'], { cwd, env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^queue --remote unix:\/\/ --thread thread-1 --message A watched event arrived\./);
    assert.doesNotMatch(calls.join(' '), /secret-event/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('check-waiter.mjs: after five tries the turn may end, the user is told, and a new turn starts counting again', () => {
  const cwd = dir();
  const stop = (again) => JSON.parse(spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log'], { cwd, env: { ...process.env, WAKE_GRACE_TRIES: '0' }, input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: again }), encoding: 'utf8' }).stdout);
  try {
    for (let i = 0; i < 5; i += 1) assert.equal(stop(i > 0).decision, 'block', `try ${i + 1}`);
    const last = stop(true);
    assert.equal(last.decision, undefined);
    assert.match(last.systemMessage, /5 times without starting its waiter/);
    assert.equal(stop(false).decision, 'block');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('check-waiter.mjs --while: asks only while a waiter is needed, and a check that breaks counts as needed', () => {
  const cwd = dir();
  const stop = (command) => spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log', '--while', command, '--quiet', '600', '--batch'], { cwd, env: { ...process.env, WAKE_GRACE_TRIES: '0' }, input: JSON.stringify({ hook_event_name: 'Stop' }), encoding: 'utf8' }).stdout;
  try {
    assert.equal(stop('exit 1'), '');
    assert.match(JSON.parse(stop('exit 0')).reason, /wait\.mjs .* --batch --quiet 600/);
    assert.equal(JSON.parse(stop('no-such-command-here')).decision, 'block');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs --all --batch: the first wait reports what is there already, in one go', async () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'events.log'), 'one\ntwo\nhalf');
    assert.deepEqual(await waiter(cwd, ['--source', 'events.log', '--all', '--batch']).done, { code: 0, out: 'one\ntwo\n' });
    appendFileSync(join(cwd, 'events.log'), ' a line\n');
    assert.deepEqual(await waiter(cwd, ['--source', 'events.log', '--all', '--batch']).done, { code: 0, out: 'half a line\n' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs --quiet: a long silence is an event too, and loses nothing', async () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'events.log'), 'old\n');
    const silent = await waiter(cwd, ['--source', 'events.log', '--quiet', '0.2']).done;
    assert.equal(silent.code, 0);
    assert.match(silent.out, /Nothing has happened/);
    assert.match(readFileSync(join(cwd, '.wake/default.events'), 'utf8'), /Nothing has happened/);
    appendFileSync(join(cwd, 'events.log'), 'new\n');
    assert.deepEqual(await waiter(cwd, ['--source', 'events.log', '--quiet', '30']).done, { code: 0, out: 'new\n' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs --quiet --while: silence is no news while nobody is expected to work', async () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'events.log'), '');
    const w = waiter(cwd, ['--source', 'events.log', '--quiet', '0.1', '--while', 'test -e working']);
    await armed(cwd);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(w.child.exitCode, null, 'still waiting');
    writeFileSync(join(cwd, 'working'), '');
    assert.match((await w.done).out, /Nothing has happened/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('codex-relay.sh: refuses to run where it cannot reach Codex, so the stop hook sees no waiter', () => {
  const cwd = dir();
  try {
    const r = spawnSync(example('codex-relay.sh'), ['touch', 'ran'], { cwd, env: { ...process.env, CODEX_THREAD_ID: 't', CODEX_HOME: join(cwd, 'none') }, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /NOT started.*require_escalated/);
    assert.throws(() => readFileSync(join(cwd, 'ran')));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs: ends when the relay that started it is gone', async () => {
  const cwd = dir();
  const relay = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.add(relay);
  try {
    const w = waiter(cwd, ['--source', 'events.log'], { WAKE_PARENT: String(relay.pid) });
    await armed(cwd);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(w.child.exitCode, null, 'its relay runs');
    relay.kill('SIGKILL');
    assert.equal((await w.done).code, 1);
    assert.equal(spawnSync(process.execPath, [example('wait.mjs'), '--status'], { cwd }).status, 1);
  } finally { relay.kill('SIGKILL'); rmSync(cwd, { recursive: true, force: true }); }
});

test('check-waiter.mjs --relay: in Codex the hook starts the relay itself, for that session, and it ends with Codex', async () => {
  const cwd = dir();
  const codex = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.add(codex);
  const read = (file) => { try { return readFileSync(join(cwd, file), 'utf8'); } catch { return ''; } };
  const until = async (ok, what) => { for (let i = 0; i < 300; i += 1) { if (ok()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`never: ${what}`); };
  const status = () => spawnSync(process.execPath, [example('wait.mjs'), '--status'], { cwd }).status;
  try {
    writeFileSync(join(cwd, 'codex'), '#!/bin/sh\necho "$@" >> calls\n');
    chmodSync(join(cwd, 'codex'), 0o755);
    writeFileSync(join(cwd, 'events.log'), '');
    const env = { ...process.env, PATH: `${cwd}${delimiter}${process.env.PATH}`, CODEX_HOME: cwd, WAKE_OWNER: String(codex.pid), WAKE_POLL_MS: '20', WAKE_GRACE_TRIES: '0' };
    const hook = (input) => spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log', '--relay'], { cwd, env, input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'lead-1', ...input }), encoding: 'utf8' }).stdout;
    assert.equal(hook({ agent_id: 'a1' }), '');
    assert.equal(status(), 1, 'a subagent gets none');
    assert.equal(hook({}), '', 'the turn may end');
    assert.equal(status(), 0);
    appendFileSync(join(cwd, 'events.log'), 'one\n');
    await until(() => read('calls').includes('\n'), 'the message');
    assert.match(read('calls'), /--thread lead-1 --message A watched event arrived/);
    await until(() => status() === 0, 'the next wait');
    codex.kill('SIGKILL');
    await until(() => status() === 1, 'the end of the waiter');
    // Where the relay cannot run, the agent is asked after all.
    assert.equal(JSON.parse(spawnSync(process.execPath, [example('check-waiter.mjs'), '--source', 'events.log', '--relay'], { cwd, env: { ...env, WAKE_OWNER: '', CODEX_HOME: join(cwd, 'none') }, input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'lead-1' }), encoding: 'utf8' }).stdout).decision, 'block');
  } finally { codex.kill('SIGKILL'); rmSync(cwd, { recursive: true, force: true }); }
});

test('wait.mjs --batch: events a moment apart wake the agent once', async () => {
  const cwd = dir();
  try {
    writeFileSync(join(cwd, 'events.log'), '');
    const w = waiter(cwd, ['--source', 'events.log', '--batch'], { WAKE_SETTLE_MS: '1000' });
    await armed(cwd);
    appendFileSync(join(cwd, 'events.log'), 'one\n');
    await new Promise((r) => setTimeout(r, 300));
    appendFileSync(join(cwd, 'events.log'), 'two\n');
    assert.deepEqual(await w.done, { code: 0, out: 'one\ntwo\n' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
