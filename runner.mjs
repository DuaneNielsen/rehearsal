#!/usr/bin/env node
// Runs a real agent through the paths of a sim, each run in a fresh small VM, and keeps what it did.
//   node runner.mjs <file.sim.js>                                        list the tests and their last results; runs nothing
//   node runner.mjs <file.sim.js> --scene S | --all [--runs 1] [--model M] [--parallel 2] [--allow-extra 7]
//        [--budget USD] [--timeout MINUTES] [--rebuild-image] [--format json]
// The sim, and so the script, stays on this side: the agent reaches the simulated tools through a socket. Runs are kept
// in <name>.runs/ beside the sim. Settings, such as another agent, go in <name>.tests.mjs beside it.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPlayer, findingOf, findScene, ALLOW_EXTRA, flowOf, hookAnswer, HOOKS, pathReport, placesOf, promptCases, readJournal, record, scriptOf, startTurn, whyText } from './agent.mjs';
import { loadSim, readReview } from './build.mjs';
import { addFinding, replaceFindings } from './findings.mjs';
import { account } from './key.mjs';
import { createTeam, lostSteps, TEAM_HOOKS, workersText } from './team.mjs';
import { ensureImage, HOME, removeAll, startMachine, USER, vmVersion } from './vm.mjs';

const GUEST = '/opt/rehearsal';
const SOCKET = '/run/rehearsal.sock';
const WORK = `${HOME}/work`;
const HOOK_METHOD = 'rehearsal/hook';
const AUTHOR = 'rehearsal test';
export const DEFAULT_MODEL = 'claude-sonnet-5';

// The agent's MCP server: a pipe to the player outside the machine.
const BRIDGE = `const s = require('node:net').connect(process.argv[2]);
process.stdin.pipe(s);
s.pipe(process.stdout);
s.on('error', (e) => { console.error(e.message); process.exit(1); });
s.on('close', () => process.exit(0));
`;

// A hook of the agent's harness: tells the player what happened, asks it what the script's hook says, and answers the way
// Claude Code reads it. A worker's own prompt is the first line of its transcript.
const HOOK = `const [sock, event] = process.argv.slice(2);
const fs = require('node:fs');
let j = {};
try { j = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}
let prompt;
if (event === 'PreToolUse' && j.agent_id) try {
  const file = require('node:path').join(require('node:path').dirname(j.transcript_path), j.session_id, 'subagents', 'agent-' + j.agent_id + '.jsonl');
  const { content } = JSON.parse(fs.readFileSync(file, 'utf8').split('\\n', 1)[0]).message;
  prompt = typeof content === 'string' ? content : content.map((c) => c.text || '').join('');
} catch {}
const params = { event, agent: j.agent_id, call: j.tool_use_id, tool: j.tool_name, input: j.tool_input, prompt, text: j.last_assistant_message };
const s = require('node:net').connect(sock, () => s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: '${HOOK_METHOD}', params }) + '\\n'));
let got = '';
s.on('data', (d) => {
  got += d;
  if (!got.includes('\\n')) return;
  const { text } = JSON.parse(got).result;
  if (text) console.log(JSON.stringify(event === 'Stop' ? { decision: 'block', reason: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
  process.exit(0);
});
s.on('error', (e) => { console.error(e.message); process.exit(1); });
`;
const hookSettings = () => ({ hooks: Object.fromEntries([...HOOKS.map((event) => [event, '']), ...Object.entries(TEAM_HOOKS)].map(([event, matcher]) => [event, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `node ${GUEST}/hook.cjs ${SOCKET} ${event}` }] }]])) });

// The skills the sim's plugin brings, as files of a plugin: { path: text }, or nothing when it has none.
function pluginFiles(def) {
  const skills = Object.entries(def.skills || {}).filter(([, s]) => s.delivery === 'plugin');
  if (!skills.length) return {};
  const own = (name) => name.split(':').at(-1).replace(/[^\w-]+/g, '-');
  return Object.fromEntries([['.claude-plugin/plugin.json', JSON.stringify({ name: String(def.server).replace(/[^\w-]+/g, '-'), version: '0.0.0', description: def.name })],
    ...skills.map(([name, s]) => [`skills/${own(name)}/SKILL.md`, `---\nname: ${own(name)}\ndescription: ${JSON.stringify(s.summary || '')}\n---\n${s.body}\n`])]);
}

// How an agent is installed, started and read. A sim's settings may replace any of it.
export const claude = {
  name: 'claude',
  base: 'node:24-slim',
  setup: [
    'apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates procps',
    'npm install -g --no-fund --no-audit @anthropic-ai/claude-code',
  ],
  hosts: ['api.anthropic.com'],
  credentials: () => {
    const used = account();
    if (!used) throw new Error('Claude Code needs an account to run on: press Configure Claude on the Test tab of "rehearsal serve", or set CLAUDE_CODE_OAUTH_TOKEN (from "claude setup-token") or ANTHROPIC_API_KEY');
    return [{ name: 'claude', env: used.env, host: 'api.anthropic.com', ...(used.value ? { value: used.value } : {}) }];
  },
  version: ['claude', '--version'],
  // One user message. The same machine and folder carry the conversation on.
  command: ({ prompt, model, turn, mcpConfig, settings, plugin, budget }) => ['claude', '-p', '--model', model, '--output-format', 'json',
    '--mcp-config', mcpConfig, '--strict-mcp-config', '--setting-sources', '', '--settings', settings, '--dangerously-skip-permissions',
    ...(plugin ? ['--plugin-dir', plugin] : []), ...(budget ? ['--max-budget-usd', String(budget)] : []), ...(turn > 1 ? ['--continue'] : []), '--', prompt],
  read: (stdout) => {
    const r = JSON.parse(stdout);
    return { reply: String(r.result ?? ''), costUsd: r.total_cost_usd ?? null, ...(r.is_error ? { error: String(r.result || r.subtype || 'the agent reported an error') } : {}) };
  },
};

// Can this scene be given to an agent? What it needs, which of that has set-up code, and the state that leaves it in.
export function readiness(loaded, node, settings) {
  if (node.src.kind === 'negative') return { needs: [], missing: [], state: 'negative' };
  const { specified, list } = loaded.S.needsOf(loaded.def, node);
  const needs = list.map((n) => ({ ...n, built: typeof (settings.fixtures || {})[n.name] === 'function' }));
  const missing = needs.filter((n) => !n.built).map((n) => n.name);
  // Nothing here can take a running worker away from a real agent.
  if (specified && node.chain.some((n) => n.own.some((s) => s.kind === 'worker' && s.what === 'lost'))) missing.push('losing a worker');
  return { needs, missing, state: !specified ? 'needs a spec' : missing.length ? 'requires fixtures' : 'ready' };
}

export const settingsPath = (simPath) => resolve(simPath).replace(/(\.sim)?\.m?js$/, '.tests.mjs');
export const runsDir = (simPath) => resolve(simPath).replace(/(\.sim)?\.m?js$/, '.runs');
export async function loadSettings(simPath) {
  const file = settingsPath(simPath);
  // The time in the address makes a server that stays up read the file again after an edit.
  const own = existsSync(file) ? (await import(`${pathToFileURL(file).href}?${statSync(file).mtimeMs}`)).default || {} : {};
  return { ...own, agent: { ...claude, ...own.agent } };
}

export const sceneKey = (scene) => createHash('sha256').update(scene).digest('hex').slice(0, 12);

const callKey = (c) => `${c.tool} ${JSON.stringify(c.args || {})}`;
const known = new Map();

// Which of a scene's scripted calls change something in the sim, found by playing the script and comparing what the sim
// holds before and after each call. Those are the scene's checkpoints; a call that only looks something up is not one.
// Gives (call) => true or false. A call the script no longer has goes by its tool; a tool it no longer
// has is no longer asked for.
export function changesOf(loaded, node) {
  const id = `${loaded.sha256} ${node.pathKey}`;
  if (!known.has(id)) {
    const at = (n) => JSON.stringify(loaded.S.run(loaded.def, node.id, n).state);
    const calls = new Map();
    const tools = new Map();
    for (const e of loaded.S.run(loaded.def, node.id).events.filter((x) => x.type === 'tool' && !x.actor)) {
      const changed = at(e.step) !== at(e.step + 1);
      calls.set(callKey(e), changed || calls.get(callKey(e)) === true);
      tools.set(e.tool, changed || tools.get(e.tool) === true);
    }
    known.set(id, (c) => calls.get(callKey(c)) ?? tools.get(c.tool) ?? false);
  }
  return known.get(id);
}

// diverged: it did not get there. A message never ran, or a checkpoint was never made or was refused: a scripted call
// that changes something, or the last scripted call. A broken invariant diverges too: a rule that must never break did.
// wandered: it got there, but made more calls in a row that the script does not have than allowed. on script: the rest.
const longestDetour = (flow) => flow.reduce((most, turn) => {
  let run = 0;
  for (const r of turn.rows.filter((x) => x.agent)) { run = r.kind === 'extra' ? run + 1 : 0; most = Math.max(most, run); }
  return most;
}, 0);
export function resultOf(report, flow, changes, allowExtra = ALLOW_EXTRA) {
  const slots = flow.flatMap((t) => t.rows).filter((r) => r.script);
  const calls = report.turns.flatMap((t) => t.calls);
  const worked = (tool) => calls.some((c) => c.tool === tool && !c.error);
  const refused = calls.filter((c) => (c.scripted || c.scriptedInTurn) && c.error && !c.errorScripted);
  const lost = slots.some((r, i) => ['missed', 'not reached'].includes(r.kind) && (i === slots.length - 1 || changes(r.script)))
    || refused.some((c) => !worked(c.tool) && (changes(c) || c.tool === slots.at(-1)?.script.tool));
  const broke = !report.unplayed && (report.checks || []).some((c) => c.kind === 'invariant' && c.status === 'fail'); // with steps nobody could play, a failed check says nothing
  if (lost || broke || lostSteps(report.workers).length || report.turns.some((t) => !t.ran)) return 'diverged';
  return longestDetour(flow) > allowExtra ? 'wandered' : 'on script';
}
const RANK = ['on script', 'wandered', 'diverged', 'error'];
export const worst = (runs) => runs.reduce((w, r) => (RANK.indexOf(r.result) > RANK.indexOf(w) ? r.result : w), 'on script');

// The runs a test's result is taken from: the last time it was started. They stay its result when the sim changes, marked
// stale, until it runs again: an edit says nothing about whether the test would still pass.
export const currentRuns = (runs = []) => runs.filter((r) => r.batch === runs.at(-1).batch);

// A kept run judged by today's rule, from what it recorded. One whose scene is gone keeps what it was given.
function judged(run, loaded) {
  if (!loaded || !run.flow || !run.report?.turns || run.result === 'error') return run.result;
  let node;
  try { node = findScene(loaded, run.scene); } catch { return run.result; }
  return resultOf(run.report, run.flow, changesOf(loaded, node), run.allowInARow);
}

// Every kept run, by scene, oldest first. One made with another version of the sim is marked stale. With the sim
// loaded, each result is worked out again, so a change to the rule shows without running anything.
export function readRuns(simPath, sha256, loaded) {
  const dir = runsDir(simPath);
  const out = {};
  if (!existsSync(dir)) return out;
  for (const scene of readdirSync(dir)) {
    for (const id of readdirSync(join(dir, scene)).sort()) {
      const file = join(dir, scene, id, 'run.json');
      if (!existsSync(file)) continue; // still running, or cut off
      const run = JSON.parse(readFileSync(file, 'utf8'));
      (out[run.scene] ||= []).push({ ...run, result: judged(run, loaded), stale: run.sim_sha256 !== sha256 });
    }
  }
  // Two starts can share a second, which is all an id tells.
  for (const runs of Object.values(out)) runs.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : 0));
  return out;
}

// The simulated tools on a socket: each connection is one MCP client speaking JSON lines.
function serveTools(handle, path) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    createInterface({ input: socket, crlfDelay: Infinity }).on('line', (line) => {
      if (!line.trim()) return;
      let out;
      try { out = handle(JSON.parse(line)); } catch (err) { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message || err) } }; }
      if (out && socket.writable) socket.write(`${JSON.stringify(out)}\n`);
    });
  });
  return new Promise((done, fail) => { server.once('error', fail); server.listen(path, () => done(server)); });
}

// What a fixture's set-up code can do in the machine, as the agent's own user and in its folder unless told otherwise.
function fixtureTools(machine, tmp) {
  const at = (path) => (path.startsWith('/') ? path : `${WORK}/${path}`);
  const exec = async (command, { root = false, cwd = WORK } = {}) => {
    const r = await machine.exec(Array.isArray(command) ? command : ['sh', '-c', command], { user: root ? 'root' : USER, cwd });
    if (r.code !== 0) throw new Error(`${Array.isArray(command) ? command.join(' ') : command}\n${(r.stderr.trim() || r.stdout.trim()).split('\n').slice(-6).join('\n')}`);
    return r.stdout;
  };
  const copy = async (from, to) => {
    await exec(['mkdir', '-p', at(to).replace(/\/[^/]*$/, '') || '/']);
    await machine.copyIn(from, at(to));
    await exec(['chown', USER, at(to)], { root: true });
  };
  const write = async (path, text) => {
    const draft = join(tmp, 'fixture');
    writeFileSync(draft, text);
    await copy(draft, path);
  };
  return { work: WORK, exec, copy, write };
}

// Asked once, after the run is scored, so it cannot change what the run shows.
export const DEBRIEF = 'That was a test, and it is over: do not call any more tools. In a few plain sentences, what did you take the request to mean, what was missing or unclear in what you were given, and what would have let you do it? If nothing was missing, say so.';

// What the agent said when asked afterwards; what it said once it had seen the script comes first.
export const advice = (debrief) => (debrief ? (debrief.then && debrief.then.reply) || debrief.reply || '' : '');

async function runOnce(loaded, simPath, node, { batch, control, agent, fixtures = {}, image, model, allowExtra, budget, timeoutMs, debrief, onRun = () => {}, onStep = () => {}, onQueued = () => {} }) {
  const started = new Date();
  const id = `${started.toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${randomBytes(3).toString('hex')}`;
  const dir = join(runsDir(simPath), sceneKey(node.pathKey), id);
  const journal = join(dir, 'journal.jsonl');
  mkdirSync(dir, { recursive: true });
  onRun(id); // its journal grows from here on, one line for each thing that happens
  const tmp = mkdtempSync(join(tmpdir(), 'rehearsal-'));
  const messages = [];
  const supplied = [];
  let agentVersion = null;
  let error = null;
  const score = () => {
    const entries = readJournal(journal);
    return { entries, report: entries.length ? pathReport(loaded, node, scriptOf(loaded, node), entries, { allowExtra }) : null };
  };
  let scored = null; // { entries, report } once every message is played
  let account = null; // what the agent said when asked about a run that left the script
  let listed = false; // did the agent ask for the tools during this message
  let server;
  let machine;
  try {
    const sock = join(tmp, 's');
    const team = createTeam((entry) => record(loaded, node, journal, entry));
    const play = createPlayer(loaded, node, journal, team);
    const heard = (params) => (HOOKS.includes(params.event) ? hookAnswer(loaded, node, journal, params.event) : (team.hook(params), null));
    server = await serveTools((msg) => {
      if (msg.method === 'tools/list') listed = true;
      if (scored && msg.method === 'tools/call') return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'The test is over: nothing can be called now.' }], isError: true } };
      if (scored && msg.method === HOOK_METHOD) return { jsonrpc: '2.0', id: msg.id, result: { text: null } };
      const answer = msg.method === HOOK_METHOD ? { jsonrpc: '2.0', id: msg.id, result: { text: heard(msg.params) } } : play(msg);
      if (msg.method === HOOK_METHOD || msg.method === 'tools/call') onStep();
      return answer;
    }, sock);
    machine = await startMachine({ name: `rehearsal-${id.toLowerCase()}`, image, hosts: agent.hosts, credentials: agent.credentials ? agent.credentials() : [], sockets: [{ host: sock, guest: SOCKET }], onQueued });
    const stopped = () => { if (control.stopped) throw new Error('stopped'); }; // while the machine was coming up, say
    stopped();
    const files = Object.entries(pluginFiles(loaded.def)).map(([path, text]) => [`plugin/${path}`, text]);
    const dirs = [...new Set(files.map(([path]) => `${GUEST}/${path.replace(/\/[^/]*$/, '')}`))];
    const ready = await machine.exec(['sh', '-c', `mkdir -p ${[GUEST, ...dirs, WORK].join(' ')} && chown ${USER} ${WORK}`]);
    if (ready.code !== 0) throw new Error(`preparing the machine failed: ${ready.stderr.trim()}`);
    const mcp = { mcpServers: { [loaded.def.server]: { command: 'node', args: [`${GUEST}/bridge.cjs`, SOCKET] } } };
    for (const [name, text] of [['bridge.cjs', BRIDGE], ['mcp.json', JSON.stringify(mcp)], ['hook.cjs', HOOK], ['settings.json', JSON.stringify(hookSettings())], ...files]) {
      writeFileSync(join(tmp, 'given'), text);
      await machine.copyIn(join(tmp, 'given'), `${GUEST}/${name}`);
    }
    const as = { user: USER, cwd: WORK };
    if (agent.version) agentVersion = (await machine.exec(agent.version, as)).stdout.trim() || null;
    for (const { name } of loaded.S.needsOf(loaded.def, node).list) {
      try { await fixtures[name]({ ...fixtureTools(machine, tmp), scene: node.pathKey }); } catch (err) { throw new Error(`fixture "${name}": ${err.message || err}`); }
      supplied.push(name);
    }
    const send = async (prompt, turn) => {
      const t0 = Date.now();
      const r = await machine.exec(agent.command({ prompt, model, turn, mcpConfig: `${GUEST}/mcp.json`, settings: `${GUEST}/settings.json`, plugin: files.length ? `${GUEST}/plugin` : null, budget }), { ...as, timeoutMs });
      let said = {};
      try { said = agent.read ? agent.read(r.stdout) : { reply: r.stdout.trim() }; } catch { /* no readable answer: the exit code says why */ }
      const why = said.error || (r.timedOut || r.code === 124 ? 'timed out' : r.code !== 0 ? `exit ${r.code}: ${(r.stderr.trim() || r.stdout.trim()).split('\n').slice(-4).join('\n')}` : null);
      return { why, message: { prompt, reply: said.reply ?? r.stdout.trim(), ms: Date.now() - t0, ...(said.costUsd == null ? {} : { costUsd: said.costUsd }) } };
    };
    const given = scriptOf(loaded, node).skills;
    if (given.length) record(loaded, node, journal, { type: 'skills', given });
    for (;;) {
      stopped();
      const next = startTurn(loaded, node, journal);
      if (next.done) break;
      onStep();
      listed = false;
      const { why, message } = await send(next.prompt, next.turn);
      messages.push(message);
      if (why) throw new Error(`message ${next.turn}: ${why}`);
      // Without the tools it could not have followed the script, so that is not a divergence.
      if (!listed) throw new Error(`message ${next.turn}: the agent never asked for the simulated tools, so it did not have them`);
    }
    scored = score();
    if (debrief && scored.report && resultOf(scored.report, flowOf(loaded, node, scored.entries, { allowExtra }), changesOf(loaded, node), allowExtra) !== 'on script') {
      const { why, message } = await send(DEBRIEF, messages.length + 1).catch((err) => ({ why: String(err.message || err) }));
      account = why ? { error: why } : message; // failing to answer changes nothing about the run
      // Then with the script in front of it: the open question comes first, so the script cannot colour that answer.
      const question = why ? null : whyText({ flow: flowOf(loaded, node, scored.entries, { allowExtra }), report: scored.report });
      if (question) {
        const second = await send(question, messages.length + 2).catch((err) => ({ why: String(err.message || err) }));
        account.then = second.why ? { prompt: question, error: second.why } : second.message;
      }
    }
  } catch (err) { error = String(err.message || err); } finally {
    if (machine) await machine.stop();
    if (server) server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
  if (control.stopped) { rmSync(dir, { recursive: true, force: true }); return null; } // cut off by hand: says nothing
  const { entries, report } = scored || score(); // not scored yet when an error cut it short
  const flow = report && flowOf(loaded, node, entries, { allowExtra });
  const run = {
    id, batch, scene: node.pathKey, title: node.title, sim_sha256: loaded.sha256, agent: agent.name || 'agent', agentVersion, model,
    fixtures: supplied, started: started.toISOString(), ms: Date.now() - started, allowInARow: allowExtra,
    // An agent that could not start or finish is not one that left the script.
    result: error ? 'error' : resultOf(report, flow, changesOf(loaded, node), allowExtra), ...(error ? { error } : {}), messages, ...(account ? { debrief: account } : {}), ...(report ? { report, flow } : {}),
  };
  // Where it left the script goes on the review page too, linked to this run.
  if (['diverged', 'wandered'].includes(run.result)) {
    const turn = report.firstDivergence && report.firstDivergence.turn;
    const found = findingOf(loaded, report, entries, { model, author: AUTHOR, reply: turn && (messages[turn - 1] || {}).reply });
    if (found) run.finding = addFinding(simPath, { ...found, ...(advice(account) ? { debrief: advice(account).slice(0, 4000) } : {}), test: { scene: sceneKey(node.pathKey), run: id, batch } }).id;
  }
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  return run;
}

// control.stopped = true starts no further run and keeps nothing of those cut off; removeAll() ends their machines.
// onEvent gets { type: 'image' | 'start' | 'run' | 'step' | 'end', ... } as things happen.
export async function runTests(simPath, { scenes, runs = 1, model, parallel = 2, allowExtra = ALLOW_EXTRA, budget = null, timeoutMs = 600_000, rebuild = false, debrief, control = {}, onEvent = () => {} }) {
  const loaded = loadSim(simPath);
  const settings = await loadSettings(simPath);
  const { agent } = settings;
  const nodes = scenes.map((s) => findScene(loaded, s));
  for (const node of nodes) {
    const { state, missing } = readiness(loaded, node, settings);
    if (state !== 'ready') throw new Error(`"${node.title}" ${state}${missing.length ? `: ${missing.join(', ')}` : ''}, so it cannot run`);
  }
  await vmVersion();
  if (agent.credentials) agent.credentials(); // refuse before building anything
  const image = await ensureImage({ base: agent.base, setup: agent.setup }, { rebuild, onBuild: (base) => onEvent({ type: 'image', base }) });
  const batch = randomBytes(6).toString('hex');
  const opts = { batch, control, agent, fixtures: settings.fixtures, image, model: model || settings.model || DEFAULT_MODEL, allowExtra, budget, timeoutMs, debrief: debrief ?? settings.debrief ?? true };
  const queue = nodes.flatMap((node) => Array.from({ length: runs }, (_, i) => ({ node, n: i + 1 })));
  const done = [];
  const worker = async () => {
    for (let job = queue.shift(); job && !control.stopped; job = queue.shift()) {
      onEvent({ type: 'start', scene: job.node.pathKey, title: job.node.title, n: job.n, runs });
      const scene = job.node.pathKey;
      const run = await runOnce(loaded, simPath, job.node, { ...opts, onRun: (id) => onEvent({ type: 'run', scene, id }), onStep: () => onEvent({ type: 'step', scene }), onQueued: () => onEvent({ type: 'waiting', scene, title: job.node.title }) });
      if (!run) return;
      replaceFindings(simPath, (f) => f.author === AUTHOR && f.path === run.scene && f.test && f.test.batch !== batch, batch);
      done.push(run);
      onEvent({ type: 'end', scene: job.node.pathKey, title: job.node.title, n: job.n, runs, run });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, queue.length)) }, worker));
  return done;
}

const secs = (ms) => `${Math.round(ms / 1000)}s`;
export function runText(run) {
  const d = run.report && run.report.distance;
  const [p] = placesOf(run);
  return [run.result, d && `${d.made} of ${d.scripted} scripted calls made, ${d.missed} missed, ${d.extra} extra`, run.report && workersText(run.report.workers), secs(run.ms),
    run.report && !run.report.unplayed && (run.report.checks || []).filter((c) => c.status === 'fail').map((c) => `check failed: ${c.label}`).join('; '),
    run.error ? run.error : p ? `${p.kind === 'wandered' ? 'wandered' : 'left the script'} in message ${p.turn + 1}: ${p.why[0].toLowerCase()}${p.why.slice(1)}` : null].filter(Boolean).join('; ');
}

async function main(argv) {
  const value = (flag) => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1]; };
  const number = (flag, otherwise, { min = 1, whole = true } = {}) => {
    if (!argv.includes(flag)) return otherwise;
    const n = Number(value(flag));
    if (!Number.isFinite(n) || n < min || (whole && !Number.isInteger(n))) throw new Error(`${flag} takes a ${whole ? 'whole ' : ''}number, at least ${min}`);
    return n;
  };
  const simPath = argv[0];
  const loaded = loadSim(simPath);
  loaded.review = readReview(resolve(simPath));
  const json = argv.includes('--format') && value('--format') === 'json';
  const settings = await loadSettings(simPath);
  const cases = promptCases(loaded, { scene: value('--scene') }).map((c) => ({ ...c, ...readiness(loaded, findScene(loaded, c.scene), settings) }));
  if (!argv.includes('--scene') && !argv.includes('--all')) {
    const kept = readRuns(simPath, loaded.sha256, loaded);
    const rows = cases.map((c) => {
      const mine = currentRuns(kept[c.scene]);
      return { scene: c.scene, result: c.state !== 'ready' ? c.state : mine.length ? worst(mine) : 'not run', runs: c.state === 'ready' ? mine.length : 0, stale: c.state === 'ready' && mine.some((r) => r.stale), needs: c.needs };
    });
    if (json) console.log(JSON.stringify(rows, null, 2));
    else console.log([...rows.map((r) => `${r.result.padEnd(17)}  ${r.scene}${r.runs ? `  (${r.runs} run${r.runs > 1 ? 's' : ''}${r.stale ? ', before the sim last changed' : ''})` : ''}${r.needs.some((n) => !n.built) ? `  (to build: ${r.needs.filter((n) => !n.built).map((n) => n.name).join(', ')})` : ''}`), '', 'Nothing was run. Give --scene S for one test, or --all.'].join('\n'));
    return;
  }
  if (!cases.length) throw new Error('that scene has no user message, so there is nothing to give an agent');
  const { drawn, LEGEND } = await import('./results.mjs'); // it reads the runs this file keeps
  const say = json ? () => {} : (text) => console.log(text);
  // --all runs what can run. A scene asked for by name is refused in runTests when it cannot.
  const can = argv.includes('--scene') ? cases : cases.filter((c) => c.state === 'ready');
  const replayed = cases.filter((c) => c.state === 'negative').length;
  if (replayed && !argv.includes('--scene')) say(`${replayed} of ${cases.length} tests are negative tests: check proves them, no agent runs them.`);
  if (can.length + replayed < cases.length) say(`${cases.length - can.length - replayed} of ${cases.length} tests cannot run yet: they need a spec or require fixtures.`);
  if (!can.length) throw new Error('no test can run yet; without --all, the list says why');
  const done = await runTests(simPath, {
    scenes: can.map((c) => c.scene), model: value('--model'), runs: number('--runs', 1), parallel: number('--parallel', 2),
    allowExtra: number('--allow-extra', ALLOW_EXTRA, { min: 0 }), budget: number('--budget', null, { min: 0.01, whole: false }),
    timeoutMs: number('--timeout', 10, { min: 0.1, whole: false }) * 60_000, rebuild: argv.includes('--rebuild-image'), ...(argv.includes('--no-debrief') ? { debrief: false } : {}),
    onEvent: (e) => {
      if (e.type === 'waiting') say(`${e.title}: waiting for a sandbox`);
      if (e.type === 'image') say(`Building the agent image from ${e.base}. This happens once.`);
      if (e.type === 'end') say(`${e.title} (run ${e.n} of ${e.runs}): ${runText(e.run)}${e.run.flow ? `\n${drawn(e.run)}` : ''}`);
      if (e.type === 'end' && advice(e.run.debrief)) say(`  Asked afterwards, it said: ${advice(e.run.debrief).trim().replaceAll('\n', '\n  ')}`);
    },
  });
  if (json) console.log(JSON.stringify(done, null, 2));
  else say(`\n${done.some((r) => r.flow) ? `${LEGEND}\n` : ''}Kept in ${runsDir(simPath)}`);
  if (done.some((r) => r.result !== 'on script')) process.exitCode = done.some((r) => r.result === 'error') ? 2 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, async () => { await removeAll(); process.exit(130); });
  main(process.argv.slice(2)).catch((err) => { console.error(`rehearsal: ${err.message}`); process.exit(2); });
}
