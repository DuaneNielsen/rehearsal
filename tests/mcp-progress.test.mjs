// MCP progress and cancellation (2026-07-28): the progressCall step and examples/progress.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';
import { createHandler } from '../mcp.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLE = join(ROOT, 'examples/progress/progress.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-progress-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

// A one-tool sim; `body` is the tool's run(s, a, ctx), `opts` the progressCall options.
function sim({ body, opts = '{}', extra = '', harness, mode } = {}) {
  const src = `const { start, user, progressCall, expect, stop } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${harness ? `harness: '${harness}',` : ''}
  worlds: { W: () => ({ done: 0 }) },
  tools: { t: { implements: ['A'], reportsProgress: true, doc: 'd', example: {}, run(s, a, ctx) { ${body || 'for (let i = 1; i <= 3; i++) { s.done = i; if (!ctx.progress(i, { total: 3, message: "m" + i })) break; } return s.done;'} } } },
  scenes: { W: [AgentSim.scene('leaf', [start('s'), user('go'), ${extra}progressCall('t', {}, ${opts}), expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, mode ? { mode } : {});
  return { S, def, r, ev: r.events.find((e) => e.type === 'tool') };
}

test('examples/progress replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(EXAMPLE);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), EXAMPLE, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('opt-in: the request carries _meta.progressToken and the notifications reference it, in order', () => {
  const { ev } = sim({ opts: "{ token: 7 }" });
  const w = plain(ev.wire);
  assert.equal(w[0].msg.params._meta.progressToken, 7);
  const notes = w.filter((x) => x.msg.method === 'notifications/progress').map((x) => x.msg.params);
  assert.deepEqual(notes, [
    { progressToken: 7, progress: 1, total: 3, message: 'm1' },
    { progressToken: 7, progress: 2, total: 3, message: 'm2' },
    { progressToken: 7, progress: 3, total: 3, message: 'm3' },
  ]);
  assert.equal(w[w.length - 1].msg.id, w[0].msg.id, 'the response closes the request');
  assert.equal(ev.problems.length, 0);
});

test('the agent sees only tool_use and the final result, never the notifications', () => {
  const { ev } = sim();
  assert.equal(ev.parts.length, 2);
  assert.ok(!ev.parts.some((p) => /progress/.test(p.text) && /m1/.test(p.text)));
  assert.equal(ev.resultText, '3');
});

test('no token: nothing is sent, and progress the server still emits is flagged once', () => {
  const { ev } = sim({ opts: '{ token: null }' });
  assert.equal(ev.progress.optedIn, false);
  assert.equal(plain(ev.wire).length, 2);
  assert.equal(ev.problems.length, 1);
  assert.match(ev.problems[0], /no progressToken/);
});

test('token rules: a boolean token and a token already in flight are flagged', () => {
  assert.match(sim({ opts: '{ token: true }' }).ev.problems[0], /string or an integer/);
  assert.match(sim({ opts: "{ token: 'a', inFlight: ['a'] }" }).ev.problems[0], /unique across active requests/);
});

test('progress MUST increase: a repeated value is flagged', () => {
  const { ev } = sim({ body: 'ctx.progress(2); ctx.progress(2); return 1;' });
  assert.equal(ev.problems.length, 1);
  assert.match(ev.problems[0], /does not increase/);
});

test('stdio cancel: notifications/cancelled names the request, no response, the tool is told to stop', () => {
  const { ev, r } = sim({ opts: "{ transport: 'stdio', cancelAfter: 2, reason: 'because' }" });
  const w = plain(ev.wire);
  const cancelled = w.find((x) => x.msg.method === 'notifications/cancelled');
  assert.deepEqual(cancelled.msg.params, { requestId: w[0].msg.id, reason: 'because' });
  assert.equal(cancelled.dir, 'client → server');
  assert.ok(!w.some((x) => x.msg.result), 'a cancelled request gets no response');
  assert.equal(ev.progress.notifications.length, 2);
  assert.equal(r.state.done, 2);
  assert.match(ev.resultText, /Cancelled: because/);
  assert.ok(ev.caveats.length >= 1, 'the cancellation support caveat rides on the event');
});

test('http cancel: closing the stream is the cancellation, no notification', () => {
  const { ev } = sim({ opts: "{ transport: 'http', cancelAfter: 1 }" });
  assert.equal(ev.cancel.notification, null);
  assert.ok(!plain(ev.wire).some((x) => x.msg.method === 'notifications/cancelled'));
  assert.match(ev.cancel.how, /stream is closed/);
});

test('a server that ignores the cancel is flagged for its late notifications, which are not delivered', () => {
  const { ev } = sim({ body: 'for (let i = 1; i <= 3; i++) ctx.progress(i); return 3;', opts: '{ cancelAfter: 1 }' });
  assert.equal(ev.cancel.late.length, 2);
  assert.equal(ev.progress.notifications.length, 1);
  assert.match(ev.warn, /arrived after the cancel/);
});

test('timeout: progress resets the idle clock, the maximum still cancels; no reset cancels on idle', () => {
  const body = 'for (let i = 1; i <= 4; i++) if (!ctx.progress(i, { afterMs: 2000 })) break; return 1;';
  const reset = sim({ body, opts: '{ idleMs: 3000, maxMs: 5000 }' }).ev;
  assert.equal(reset.progress.notifications.length, 2);
  assert.match(reset.cancel.reason, /maximum 5000/);
  assert.equal(reset.cancel.by, 'client');
  const noReset = sim({ body, opts: '{ idleMs: 3000, resetOnProgress: false }' }).ev;
  assert.equal(noReset.progress.notifications.length, 1);
  assert.match(noReset.cancel.reason, /no response for 3000/);
  const fine = sim({ body, opts: '{ idleMs: 3000 }' }).ev;
  assert.equal(fine.cancel, undefined, 'progress every 2 s keeps a 3 s idle timeout alive');
});

test('harness honesty: claude-code shows progress interactively, partly under claude -p; codex stays unknown', () => {
  const shown = sim({ harness: 'claude-code' }).ev;
  assert.ok(!(shown.caveats || []).some((c) => /idle timeout|keeping a call alive/.test(c)), `${shown.caveats}`);
  const cc = sim({ harness: 'claude-code', mode: 'headless' }).ev;
  const cx = sim({ harness: 'codex' }).ev;
  assert.ok(cc.caveats.some((c) => /keeping a call alive/.test(c)), 'the documented claude -p limit is carried');
  assert.ok(cx.caveats.length >= 1 && cx.caveats.every((c) => !/keeping a call alive/.test(c)));
});

test('apiSpec marks the tool as reporting progress', () => {
  const { S, def } = loadSim(EXAMPLE);
  const spec = plain(S.apiSpec(def));
  assert.equal(spec.tools.find((t) => t.name === 'export_rows').reportsProgress, true);
});

test('mcp.mjs: a request carrying a progressToken is served normally, with no progress and no cancel from the server', async () => {
  const handle = createHandler({ simPath: EXAMPLE });
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, progressToken: 'p1' };
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rehearsal_status', arguments: {}, _meta: meta } });
  assert.equal(res.result.resultType, 'complete');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null, 'a cancel notification gets no reply');
});

// ---- Rate limit, overlap and the cancel race (2026-07-28) -------------------------------------

const FIVE = 'for (let i = 1; i <= 5; i++) ctx.progress(i, { total: 5, message: "m" + i, afterMs: 100 }); return 5;';

test('rate limit: a throttled server drops notifications inside the interval but always sends the final one', () => {
  const { ev } = sim({ body: FIVE, opts: '{ minIntervalMs: 250 }' });
  assert.deepEqual(plain(ev.progress.notifications).map((n) => n.progress), [1, 4, 5]);
  assert.equal(ev.progress.throttled, 2);
  assert.equal(ev.problems.length, 0);
  assert.equal(plain(ev.wire).filter((x) => x.msg.method === 'notifications/progress').length, 3);
});

test('rate limit: an unthrottled flood is flagged, a throttled one is not', () => {
  const flood = sim({ body: FIVE, opts: '{ floodPerSecond: 3 }' }).ev;
  assert.equal(flood.progress.notifications.length, 5);
  assert.ok(flood.problems.some((p) => /rate limit: 5 progress notifications within 1000 ms/.test(p)));
  const ok = sim({ body: FIVE, opts: '{ floodPerSecond: 3, minIntervalMs: 250 }' }).ev;
  assert.equal(ok.problems.length, 0);
  assert.equal(sim({ body: FIVE, opts: '{ floodPerSecond: 10 }' }).ev.problems.length, 0);
});

test('overlap: two concurrent requests stream under their own tokens, interleaved, each increasing', () => {
  const { ev } = sim({ opts: "{ token: 'a', concurrent: [{ token: 'b' }] }" });
  const w = plain(ev.wire);
  const ids = w.filter((x) => x.msg.method === 'tools/call').map((x) => x.msg.id);
  assert.equal(new Set(ids).size, 2, 'two distinct request ids');
  const order = w.filter((x) => x.msg.method === 'notifications/progress').map((x) => x.msg.params.progressToken + x.msg.params.progress);
  assert.deepEqual(order, ['a1', 'b1', 'a2', 'b2', 'a3', 'b3']);
  assert.equal(w.filter((x) => x.msg.result).length, 2, 'each request gets its own response');
  assert.deepEqual(plain(ev.progress.streams).map((x) => x.notifications), [3, 3]);
  assert.equal(ev.problems.length, 0);
});

test('overlap: a token shared by two active requests is flagged as ambiguous; non-increasing progress per stream is flagged', () => {
  const dup = sim({ opts: "{ token: 'a', concurrent: [{ token: 'a' }] }" }).ev;
  assert.ok(dup.problems.some((p) => /shared by two active requests/.test(p)));
  const bad = sim({ body: 'ctx.progress(2); ctx.progress(1); return 1;', opts: "{ token: 'a', concurrent: [{ token: 'b' }] }" }).ev;
  assert.ok(bad.problems.some((p) => /overlap: progress 1 on token "b" does not increase/.test(p)));
});

test('cancel race, result first: the response was already delivered, the late cancel is ignored by the server', () => {
  const { ev, r } = sim({ opts: "{ race: 'result-first' }" });
  assert.equal(ev.race.order, 'result-first');
  assert.equal(ev.race.delivered, true);
  assert.equal(ev.resultText, '3', 'the agent sees the result');
  const w = plain(ev.wire);
  assert.ok(w.findIndex((x) => x.msg.result) < w.findIndex((x) => x.msg.method === 'notifications/cancelled'));
  assert.equal(ev.problems.length, 0);
  assert.equal(r.state.done, 3);
});

test('cancel race, cancel first: the client ignores the crossing response; the server finished, so its effects stand', () => {
  const { ev, r } = sim({ opts: "{ race: 'cancel-first', reason: 'stop' }" });
  const w = plain(ev.wire);
  assert.ok(w.findIndex((x) => x.msg.method === 'notifications/cancelled') < w.findIndex((x) => x.msg.result));
  assert.equal(ev.race.delivered, false);
  assert.equal(ev.race.sideEffectsStand, true);
  assert.match(ev.resultText, /^Cancelled: stop/);
  assert.equal(r.state.done, 3, 'the work was done');
  assert.ok(ev.problems.some((p) => /cancel race/.test(p)));
});

test('cancel race over HTTP sends no notification either way', () => {
  for (const race of ['result-first', 'cancel-first']) {
    const { ev } = sim({ opts: `{ transport: 'http', race: '${race}' }` });
    assert.equal(ev.race.notification, null);
    assert.ok(!plain(ev.wire).some((x) => x.msg.method === 'notifications/cancelled'));
  }
});
