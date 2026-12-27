// MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663): CreateTaskResult, polling with
// tasks/get, input_required answered with tasks/update, failed, cooperative tasks/cancel, and the
// -32021 a client without the extension gets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TASKS_SIM = join(ROOT, 'examples/tasks/tasks.sim.js');
const EXT = 'io.modelcontextprotocol/tasks';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const plain = (v) => JSON.parse(JSON.stringify(v));
const CC = { harness: 'claude-code', version: '2.1.331', protocol: '2026-07-28' };

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-tasks-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-scene sim with an async tool `job`; steps and the start step are overridable.
function sim(o = {}) {
  const src = `const S = AgentSim.steps;
const { start, user, call, say, stop, expect, taskProgress, taskInput, taskComplete, taskFail, taskCancel } = S;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'jobs', requirements: { A: 'a' },
  ${o.noMcp ? '' : `mcp: ${o.mcp || "{ implements: ['A'], versions: ['2026-07-28'] }"},`}
  worlds: { W: () => ({ runs: 0, answers: [] }) },
  tools: { job: { implements: ['A'], doc: 'd', async: true, ${o.task || "task: { ttlMs: 60000, pollIntervalMs: 1000, input(s, k, a) { s.answers.push(k + ':' + a.action); } },"}
    run(s) { s.runs++; return { taskId: 'j1', status: 'working' }; } } },
  scenes: { W: [scene('leaf', [${o.start || (o.noMcp ? "start('s')" : "start('s', { mcp: { client: 'modern' } })")}, call('job'), ${o.steps || ''} expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `t${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, o.opts || CC);
  const tasks = r.events.filter((e) => e.type.startsWith('task-'));
  return { S, def, r, connect: r.events.find((e) => e.type === 'connect'), tool: r.events.find((e) => e.type === 'tool'), tasks, task: tasks[tasks.length - 1] };
}
const msgs = (ev) => plain(ev.wire.map((w) => w.msg));
const methods = (ev) => msgs(ev).filter((m) => m.method).map((m) => m.method);

test('examples/tasks replays on claude-code: every scene passes, no gaps; check exits 0', () => {
  const { S, def } = loadSim(TASKS_SIM);
  const a = S.analyze(def, { harness: 'claude-code' });
  assert.deepEqual([...a.problems], []);
  for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', n.title);
  assert.ok(a.rows.every((r) => r.state === 'holds'));
  const chk = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'check', TASKS_SIM], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('examples/tasks under a harness that does not document tasks: the client declares nothing and the handle requirement breaks', () => {
  const { S, def } = loadSim(TASKS_SIM);
  for (const harness of ['gemini-cli', 'antigravity', 'copilot']) {
    const a = S.analyze(def, { harness });
    const row = a.rows.find((r) => r.id === 'TASK-HANDLE');
    assert.equal(row.state, 'broken', harness);
  }
});

test('examples/tasks under codex: the handle holds on 2026-07-28; polling inside the turn is not modelled', () => {
  const { S, def } = loadSim(TASKS_SIM);
  const state = (o, id) => S.analyze(def, { harness: 'codex', ...o }).rows.find((r) => r.id === id).state;
  assert.equal(state({}, 'TASK-HANDLE'), 'holds');
  assert.equal(state({}, 'TASK-POLL'), 'broken');
  assert.equal(state({ protocol: '2025-11-25' }, 'TASK-HANDLE'), 'broken');
});

test('a client offering tasks declares the extension, and tools/call answers with a CreateTaskResult', () => {
  const { connect, tool, r } = sim();
  const discover = msgs(connect)[0];
  assert.deepEqual(discover.params._meta[CAPS], { extensions: { [EXT]: {} } });
  const call = msgs(tool);
  assert.deepEqual(call[0].params._meta[CAPS], { extensions: { [EXT]: {} } });
  const res = call[1].result;
  assert.equal(res.resultType, 'task');
  assert.equal(res.taskId, 'j1');
  assert.equal(res.status, 'working');
  assert.equal(res.ttlMs, 60000);
  assert.equal(res.pollIntervalMs, 1000);
  assert.ok(res.createdAt && res.lastUpdatedAt);
  assert.equal(res.content, undefined, 'a task handle carries no content');
  assert.equal(tool.asyncTask, true);
  assert.equal(tool.parts[1].role, 'user · task_handle (MCP Task)');
  assert.equal(r.state.runs, 1);
});

test('a client without the extension gets -32021 naming it, and the tool never runs', () => {
  const { tool, r } = sim({ start: "start('s', { mcp: { client: 'modern', capabilities: {} } })" });
  assert.equal(tool.rpcError.code, -32021);
  assert.deepEqual(plain(tool.rpcError.data), { requiredCapabilities: { extensions: { [EXT]: {} } } });
  assert.equal(tool.asyncTask, false);
  assert.equal(r.state.runs, 0);
});

test('a harness whose tasks support is no or unknown does not declare the extension', () => {
  // claude -p: tasks need an interactive session (or an SDK session the selection cannot express).
  const headless = sim({ opts: { ...CC, mode: 'headless' } });
  assert.deepEqual(plain(msgs(headless.connect)[0].params._meta[CAPS]), {});
  assert.equal(headless.tool.rpcError.code, -32021);
  // Codex before 0.180.0 has no tasks: no declaration.
  const codex = sim({ opts: { harness: 'codex', version: '0.179.0' } });
  assert.equal(codex.tool.rpcError.code, -32021);
});

test('completion is learned by polling: one tasks/get, one transcript line, the result to the agent, an idle agent wakes', () => {
  const { task, r } = sim({ steps: "say('started'), stop(), taskComplete('j1', { ok: true })," });
  assert.equal(task.type, 'task-complete');
  assert.deepEqual(methods(task), ['tasks/get']);
  const res = msgs(task)[1].result;
  assert.equal(res.resultType, 'complete');
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.result, { content: [{ type: 'text', text: '{\n  "ok": true\n}' }] });
  assert.equal(task.user, 'MCP task j1 (jobs/job) completed.');
  assert.equal(task.wakes, true);
  assert.equal(task.parts.length, 1);
  assert.equal(task.parts[0].role, 'user · task_result (j1)');
  assert.equal(task.warn, null);
  assert.equal(r.idle, true, 'the final stop() idles the session again');
});

test('a busy agent is not woken; progress goes to the user only', () => {
  const { tasks } = sim({ steps: "taskProgress('j1', 'step 2 of 5'), taskComplete('j1', 1)," });
  const [prog, done] = tasks;
  assert.equal(prog.type, 'task-progress');
  assert.equal(prog.taskStatus, 'working');
  assert.deepEqual(plain(prog.parts), []);
  assert.equal(prog.user, '/tasks · MCP task j1 (jobs/job): step 2 of 5');
  assert.equal(msgs(prog)[1].result.statusMessage, 'step 2 of 5');
  assert.equal(done.wakes, undefined);
});

test('input_required: the question is polled, the user answers, tasks/update carries the response, the tool hears it', () => {
  const form = "{ message: 'Proceed?', requestedSchema: { type: 'object', properties: { go: { type: 'boolean' } } } }";
  const { task, r } = sim({ steps: `taskInput('j1', ${form}, { action: 'accept', content: { go: true } }, 'confirm'),` });
  assert.deepEqual(methods(task), ['tasks/get', 'tasks/update', 'tasks/get']);
  const m = msgs(task);
  assert.equal(m[1].result.status, 'input_required');
  assert.equal(m[1].result.inputRequests.confirm.method, 'elicitation/create');
  assert.equal(m[1].result.inputRequests.confirm.params.message, 'Proceed?');
  assert.deepEqual(m[2].params.inputResponses, { confirm: { action: 'accept', content: { go: true } } });
  assert.equal(m[2].params.taskId, 'j1');
  assert.deepEqual(m[3].result, { resultType: 'complete' });
  assert.equal(m[5].result.status, 'working');
  assert.deepEqual(plain(task.parts), [], 'the agent never sees the question');
  assert.equal(task.user, 'jobs asks (MCP task j1)');
  assert.deepEqual(plain(r.state.answers), ['confirm:accept']);
  assert.deepEqual(plain(task.problems), []);
});

test('input_required: a reused key and a secret in form mode are flagged', () => {
  const form = "{ message: 'Token?', requestedSchema: { type: 'object', properties: { api_token: { type: 'string' } } } }";
  const { tasks } = sim({ steps: `taskInput('j1', ${form}, { action: 'decline' }, 'k'), taskInput('j1', ${form}, { action: 'decline' }, 'k'),` });
  assert.ok(tasks[0].problems.some((p) => /secret|password|token/i.test(p)), JSON.stringify(tasks[0].problems));
  assert.ok(tasks[1].problems.some((p) => /already used/.test(p)));
  assert.match(tasks[1].warn, /Task input problems/);
});

test('the task result function sees the answers given through tasks/update', () => {
  const form = "{ message: 'n?', requestedSchema: { type: 'object', properties: { n: { type: 'integer' } } } }";
  const { task } = sim({ steps: `taskInput('j1', ${form}, { action: 'accept', content: { n: 3 } }, 'n'), taskComplete('j1', (s, ctx) => ctx.task.inputs.n.content.n * 2),` });
  assert.equal(task.result, 6);
});

test('failed carries the JSON-RPC error; a non-JSON-RPC error is flagged', () => {
  const ok = sim({ steps: "taskFail('j1', { code: -32603, message: 'boom' })," }).task;
  assert.equal(ok.taskStatus, 'failed');
  assert.deepEqual(plain(msgs(ok)[1].result.error), { code: -32603, message: 'boom' });
  assert.equal(msgs(ok)[1].error, undefined, 'tasks/get itself succeeds');
  assert.equal(ok.parts[0].text, 'Error: MCP error -32603: boom');
  assert.equal(ok.user, 'MCP task j1 (jobs/job) failed.');
  assert.equal(ok.warn, null);
  const bad = sim({ steps: "taskFail('j1', { message: 'tool said no' })," }).task;
  assert.match(bad.warn, /isError\) is a completed task/);
});

test('tasks/cancel: acknowledged, the agent is told no result is coming, and the task is not followed again', () => {
  const { tasks } = sim({ steps: "taskCancel('j1'), taskComplete('j1', 1)," });
  const [cancel, late] = tasks;
  assert.deepEqual(methods(cancel), ['tasks/cancel']);
  assert.deepEqual(msgs(cancel)[1].result, { resultType: 'complete' });
  assert.equal(cancel.taskStatus, 'cancelled');
  assert.equal(cancel.parts[0].text, 'MCP task j1 was stopped; no result is coming.');
  assert.equal(cancel.user, 'MCP task j1 (jobs/job) stopped.');
  // cancelled is terminal: the server cannot complete it afterwards.
  assert.equal(late.refused, true);
  assert.match(late.error, /already cancelled/);
});

test('tasks/cancel is cooperative: the server carries on and its late result reaches nobody', () => {
  const { tasks } = sim({ steps: "taskCancel('j1', { by: 'agent', outcome: 'working' }), taskComplete('j1', 1), taskCancel('j1')," });
  const [cancel, late, again] = tasks;
  assert.equal(cancel.taskStatus, 'working');
  assert.equal(cancel.user, null, 'the agent stopped it, so no user line');
  assert.match(cancel.warn, /cooperative/);
  assert.equal(late.taskStatus, 'completed');
  assert.equal(late.wire, undefined);
  assert.equal(late.user, undefined);
  assert.deepEqual(plain(late.parts), []);
  assert.match(late.warn, /stopped following task j1/);
  assert.equal(again.refused, true);
});

test('terminal statuses never change, and an unknown task id is -32602 on tasks/get', () => {
  const twice = sim({ steps: "taskComplete('j1', 1), taskFail('j1', { code: -32603, message: 'x' })," }).task;
  assert.equal(twice.refused, true);
  assert.match(twice.error, /already completed/);
  const unknown = sim({ steps: "taskComplete('nope', 1)," }).task;
  assert.equal(unknown.refused, true);
  assert.equal(msgs(unknown)[1].error.code, -32602);
  assert.deepEqual(plain(unknown.parts), []);
});

test('without a protocol layer the same steps replay with no wire; undocumented harnesses keep the generic line', () => {
  const cc = sim({ noMcp: true, steps: "taskComplete('j1', 1)," }).task;
  assert.equal(cc.wire, undefined);
  assert.equal(cc.user, 'MCP task j1 (jobs/job) completed.');
  assert.equal(cc.parts.length, 1);
  const codex = sim({ noMcp: true, opts: { harness: 'codex' }, steps: "taskComplete('j1', 1)," }).task;
  assert.equal(codex.user, 'Background task j1 finished');
  assert.equal(codex.warn, null, 'an open condition is a caveat, not a warning');
  assert.ok(codex.caveats.some((c) => /needs version 0\.180\.0/.test(c)));
});

test('an async tool over a legacy initialize connection warns that no task can be returned', () => {
  const { connect, tool } = sim({
    mcp: "{ implements: ['A'], versions: ['2026-07-28', '2025-11-25'] }",
    start: "start('s', { mcp: { client: 'legacy' } })",
  });
  assert.equal(connect.era, 'legacy');
  assert.match(tool.warn, /legacy initialize connection the server cannot return a CreateTaskResult/);
});

test('apiSpec lists the tasks extension, its methods, delivery and the scenes per status; export carries task status', () => {
  const { S, def } = loadSim(TASKS_SIM);
  const spec = plain(S.apiSpec(def, { harness: 'claude-code' }));
  assert.equal(spec.capabilities.tasks, true);
  assert.equal(spec.tasks.extension, EXT);
  assert.deepEqual(spec.tasks.methods, ['tasks/get', 'tasks/update', 'tasks/cancel']);
  assert.equal(spec.tasks.delivery, 'poll');
  assert.deepEqual(spec.tasks.tools, ['export_report']);
  for (const st of ['working', 'input_required', 'completed', 'failed', 'cancelled']) assert.ok(spec.tasks.statuses[st].length > 0, st);
  assert.deepEqual(spec.tools[0].task, { ttlMs: 3600000, pollIntervalMs: 5000, takesInput: true });
  assert.equal(plain(S.apiSpec(def, { harness: 'codex' })).tasks.delivery, 'unknown');
  const ex = plain(S.exportSpec(def, { harness: 'claude-code' }));
  const evs = ex.scenes.flatMap((s) => s.events);
  assert.ok(evs.some((e) => e.type === 'task-input' && e.taskStatus === 'working' && e.key === 'drafts'));
  assert.ok(evs.some((e) => e.type === 'task-failed' && e.taskStatus === 'failed'));
});
