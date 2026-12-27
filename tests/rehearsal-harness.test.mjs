import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { loadSim, loadEngine } from '../build.mjs';
import { toolsFor } from '../mcp.mjs';
import { startServer, reviewFilePath, summarizeReview, readReview } from '../serve.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');

import { MCP_EXT_SIM, CC_CHANNELS, EXT_SIM_CHANNELS, withExtSim } from './ext-sim.mjs';

// ---- claude-code adapter (REHEARSAL-T-HARNESS-CLAUDE) --------------------------------------------------
// Facts read from https://code.claude.com/docs/en/{mcp,channels,channels-reference,hooks,changelog}, rechecked 2026-12-26.

const ccRows = (S, opts) => Object.fromEntries(S.supportMatrix('claude-code', S.selectionOf({}, { harness: 'claude-code', ...opts })).flatMap((r) => [[r.feature, r], ...(r.parts || []).map((p) => [p.feature, p])]));

test('claude-code: every flag is sourced or honestly unknown, and the unknown ones are exactly the undocumented ones', () => {
  withExtSim((S) => {
    assert.equal(JSON.stringify(S.validateAdapter('claude-code', S.harnesses['claude-code'])), '[]');
    const rows = ccRows(S, {});
    const unknown = Object.values(rows).filter((r) => !r.parts && r.declared === 'unknown').map((r) => r.feature).sort();
    assert.deepEqual([...unknown], ['COMPLETION', 'DEPRECATED.logging', 'DEPRECATED.sampling', 'MRTR']);
    for (const r of Object.values(rows)) {
      if (r.parts) continue;
      if (r.declared === 'unknown') assert.equal(r.source, null, `${r.feature}: an unknown flag cites no source`);
      else assert.match(r.source, r.feature === 'APPS' ? /^https:\/\/modelcontextprotocol\.io\/extensions\/client-matrix/ : /^https:\/\/code\.claude\.com\/docs\/en\//, `${r.feature} is sourced (APPS to the MCP client matrix, the rest to the vendor docs)`);
    }
    // Unknown surfaces as a warning in the resolved matrix rather than reading as yes or no.
    assert.ok(rows['DEPRECATED.sampling'].caveats.some((c) => /unknown/.test(c)));
    // No flag the docs only partly cover reads as yes.
    assert.equal(rows.SKILLS.declared, 'partial');
    assert.equal(rows['SUBSCRIPTIONS.listen'].declared, 'partial');
    assert.equal(rows.ERRORS.declared, 'partial');
    assert.equal(ccRows(S, { version: '2.1.147' }).PAGINATION.status, 'yes');
    assert.equal(ccRows(S, { version: '2.1.146' }).PAGINATION.status, 'partial');
    assert.equal(ccRows(S, { mode: 'interactive' })['PROGRESS.progress'].status, 'yes');
    assert.equal(ccRows(S, { mode: 'headless' })['PROGRESS.progress'].status, 'partial');
  });
});

test('claude-code: channels are opt-in, research preview, claude.ai/Console auth, and not on 2026-07-28', () => {
  withExtSim((S, def, n) => {
    const push = (opts) => S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...opts }).events.find((e) => e.type === 'push');
    const ok = push(CC_CHANNELS);
    assert.equal(ok.wakes, true);
    // The agent sees a <channel> tag; the user sees a one-line summary, not the tag.
    assert.match(ok.parts[0].text, /^<channel source="demo" event="mail_arrived">\nNew mail from ALICE: Disk full\n<\/channel>$/);
    assert.equal(ok.user, '← demo: New mail from ALICE: Disk full');
    assert.ok(ok.caveats.some((c) => /only partly supported: Research preview/.test(c)), 'research preview is a visible caveat');

    const dropped = (opts, re) => {
      const e = push({ ...CC_CHANNELS, ...opts });
      assert.equal(e.wakes, false);
      assert.equal(e.parts.length, 0);
      assert.equal(e.user, null);
      assert.match(e.warn, re);
    };
    dropped({ optIns: [] }, /needs opt-in --channels/);
    dropped({ protocol: '2026-07-28' }, /not on protocol 2026-07-28/);
    assert.equal(push({ ...CC_CHANNELS, mode: 'headless' }).wakes, true, 'channels run under claude -p too');
    dropped({ auth: 'api-key' }, /needs claude\.ai or console auth/);
    // A selection that leaves protocol or auth open delivers, with conditional caveats.
    const open = push({ optIns: ['--channels'] });
    assert.equal(open.wakes, true);
    assert.ok(open.caveats.some((c) => /no protocol selected/.test(c)));
    assert.ok(open.caveats.some((c) => /no auth selected/.test(c)));
    // The launch command carries the opt-in.
    assert.equal(S.launchCommand('claude-code', { mode: 'interactive', optIns: ['--channels'] }, {}), 'claude --channels');
  });
});

test('claude-code: tasks need v2.1.304+, a 2026-07-28 connection and an interactive session', () => {
  withExtSim((S, def, n) => {
    const done = (opts) => S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...opts }).events.find((e) => e.type === 'task-complete');
    const base = { version: '2.1.304', protocol: '2026-07-28' };
    assert.equal(done(base).warn, null);
    assert.match(done({ ...base, version: '2.1.303' }).warn, /needs version 2\.1\.304 or later/);
    assert.match(done({ ...base, protocol: '2025-11-25' }).warn, /needs protocol 2026-07-28 or later/);
    // Headless needs an SDK/stream-json session with CLAUDE_AUTO_BACKGROUND_TASKS=1, which a selection cannot say.
    assert.match(done({ ...base, mode: 'headless' }).warn, /interactive mode only/);
    // The docs say tasks/result, tasks/list and notifications/tasks are not used.
    assert.match(ccRows(S, {}).TASKS.note, /notifications\/tasks are not used/);
  });
});

test('claude-code: skills over MCP are beta, v2.1.331+, and absent under claude -p', () => {
  withExtSim((S, def, n) => {
    const skill = (opts) => S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...opts }).events.find((e) => e.type === 'skill');
    const ok = skill({ version: '2.1.331' });
    assert.equal(ok.warn, null);
    assert.ok(ok.caveats.some((c) => /only partly supported: Public beta/.test(c)));
    assert.match(skill({ version: '2.1.330' }).warn, /needs version 2\.1\.331 or later/);
    assert.match(skill({ version: '2.1.331', mode: 'headless' }).warn, /interactive mode only/);
    // No version pinned: loads, with a conditional caveat.
    assert.ok(skill({}).caveats.some((c) => /needs version 2\.1\.331 or later; no version selected/.test(c)));
  });
});

test('claude-code: elicitation and list_changed are interactive; claude -p is partial; sampling is unknown', () => {
  withExtSim((S) => {
    const interactive = ccRows(S, { mode: 'interactive' });
    const headless = ccRows(S, { mode: 'headless' });
    for (const part of ['ELICITATION.form', 'ELICITATION.url', 'SUBSCRIPTIONS.list_changed']) {
      assert.equal(interactive[part].status, 'yes', part);
      assert.equal(headless[part].status, 'partial', part);
    }
    assert.match(headless['ELICITATION.form'].caveats[0], /Elicitation hook/);
    assert.equal(interactive.PROMPTS.status, 'yes');
    assert.equal(headless.PROMPTS.status, 'unknown');
    assert.match(interactive.PROMPTS.note, /\/mcp__server__prompt/);
    assert.equal(interactive['DEPRECATED.sampling'].status, 'unknown');
    assert.equal(interactive['DEPRECATED.roots'].status, 'yes');
    assert.equal(interactive.APPS.status, 'no');
    assert.match(interactive.RESOURCES.note, /ui:\/\//);
    assert.equal(headless.RESOURCES.status, 'partial');
    assert.deepEqual([...Object.values(interactive).filter((r) => r.feature.startsWith('TRANSPORT.')).map((r) => r.status)], ['yes', 'yes', 'yes']);
  });
});

test('claude-code: what the user and the agent see from each hook', () => {
  withExtSim((S) => {
    const hook = S.harnesses['claude-code'].hook;
    // SessionStart: context reaches the agent as a system reminder, show reaches the user.
    const start = hook('SessionStart', { context: 'C!', show: 'S!' });
    assert.match(start.agent, /^<system-reminder>\nSessionStart hook additional context: C!\n<\/system-reminder>$/);
    assert.equal(start.user, 'S!');
    // Stop: block feeds the agent and continues the turn; show is for the user; plain context reaches nobody.
    const stop = hook('Stop', { block: 'B!', show: 'S!' });
    assert.equal(stop.agent, 'Stop hook feedback:\nB!');
    assert.equal(stop.continues, true);
    assert.equal(stop.user, 'S!');
    const plain = hook('Stop', { context: 'C!' });
    assert.equal(plain.agent, null);
    assert.equal(plain.continues, false);
    assert.match(plain.warn, /no route for plain Stop-hook output/);
    // Async: cannot block, the user sees nothing, the agent hears on its next turn.
    const async = hook('PostToolUse', { context: 'C!', show: 'S!', block: 'B!' }, { async: true });
    assert.equal(async.user, null);
    assert.equal(async.continues, false);
    assert.match(async.agent, /PostToolUse async hook output: C!/);
    assert.match(async.warn, /cannot block/);
    assert.match(async.warn, /systemMessage is never shown to the user/);
    assert.match(async.warn, /next turn/);
    // HTTP hooks do not run on SessionStart.
    const http = hook('SessionStart', { context: 'C!' }, { http: true });
    assert.equal(http.agent, null);
    assert.match(http.warn, /does not run HTTP hooks on SessionStart/);
    assert.equal(hook('Stop', { block: 'B!' }, { http: true }).continues, true);
  });
});

test('claude-code: hook capabilities resolve per mode', () => {
  withExtSim((S) => {
    assert.equal(ccRows(S, { mode: 'interactive' })['hooks.async'].status, 'yes');
    const headless = ccRows(S, { mode: 'headless' })['hooks.async'];
    assert.equal(headless.status, 'partial');
    assert.match(headless.caveats[0], /killed and finalized as cancelled/);
    assert.equal(ccRows(S, {})['hooks.http'].status, 'yes');
  });
});

test('claude-code replays mail and mini-mail: every scene passes under the channel selection, and the 2026-07-28 trade is visible', () => {
  for (const sim of ['examples/mail/mail.sim.js', 'examples/mini-mail/mini-mail.sim.js']) {
    const { S, def } = loadSim(join(ROOT, sim));
    // The sims pin the channel selection themselves.
    assert.equal(S.selectionOf(def, {}).optIns.join(), '--channels', sim);
    const a = S.analyze(def);
    assert.deepEqual([...a.problems], [], sim);
    for (const node of S.nodes(def)) assert.equal(a.status[node.id], 'pass', `${sim}: ${node.title}`);
    const events = S.nodes(def).filter((x) => x.leaf).flatMap((x) => S.run(def, x.id).events);
    const pushes = events.filter((e) => e.type === 'push');
    assert.ok(pushes.length > 0 && pushes.every((e) => e.wakes && /^← /.test(e.user)), sim);
    // Tasks are unavailable on the 2025-11-25 connection channels force: the task-complete step warns.
    const tasks = events.filter((e) => e.type === 'task-complete');
    assert.ok(tasks.length > 0 && tasks.every((e) => /needs protocol 2026-07-28 or later/.test(e.warn)), sim);

    // On 2026-07-28 the trade flips: tasks work and channels are not registered, so EVENT-WAKE breaks.
    const flipped = S.analyze(def, { protocol: '2026-07-28' });
    assert.equal(flipped.rows.find((r) => r.id === 'EVENT-WAKE').state, 'broken', sim);
    const after = S.nodes(def).filter((x) => x.leaf).flatMap((x) => S.run(def, x.id, undefined, undefined, { protocol: '2026-07-28' }).events);
    assert.ok(after.filter((e) => e.type === 'task-complete').every((e) => e.warn === null), sim);
    assert.ok(after.filter((e) => e.type === 'push').every((e) => !e.wakes && /not on protocol 2026-07-28/.test(e.warn)), sim);
  }
});
// ---- Codex adapter (REHEARSAL-T-HARNESS-CODEX) ----------------------------------------------

const EXAMPLES = ['examples/mail/mail.sim.js', 'examples/mini-mail/mini-mail.sim.js'];

test('codex: support table is sourced where OpenAI documents a feature and unknown everywhere else', () => {
  withExtSim((S) => {
    const h = S.harnesses.codex;
    assert.equal(JSON.stringify(S.validateAdapter('codex', h)), '[]');
    const m = Object.fromEntries(S.supportMatrix('codex').map((r) => [r.feature, r]));
    const yes = Object.values(m).filter((r) => r.status === 'yes').map((r) => r.feature).sort();
    assert.deepEqual(yes, ['AUTH', 'ELICITATION', 'MRTR', 'PAGINATION', 'RESOURCES', 'TASKS', 'TOOLS', 'hooks.async']);
    const vendor = /^https:\/\/(developers\.openai\.com\/codex\/(mcp|hooks)$|learn\.chatgpt\.com\/docs\/changelog$|github\.com\/openai\/codex\/blob\/rust-v0\.180\.0\/)/;
    for (const f of [...yes, 'TRANSPORT']) assert.match(m[f].source || m[f].parts[0].source, vendor, f);
    // A fact taken from OpenAI's code and not its docs says so.
    const entries = Object.entries(h.support.mcp).flatMap(([k, e]) => (e.parts ? Object.entries(e.parts).map(([p, pe]) => [`${k}.${p}`, pe]) : [[k, e]]));
    for (const [k, e] of entries) if (/github\.com/.test(e.source || '')) assert.match(e.note, /^read from source: /, k);
    // Everything OpenAI does not document is unknown, never yes: no source, an unknown caveat on use.
    for (const f of ['PROMPTS', 'SKILLS', 'APPS', 'COMPLETION', 'ERRORS', 'hooks.http']) {
      assert.equal(m[f].status, 'unknown', f);
      assert.equal(m[f].source, null, f);
    }
    // TRANSPORT splits: stdio and HTTP documented, SSE not mentioned.
    assert.deepEqual(m.TRANSPORT.parts.map((p) => `${p.feature}=${p.status}`), ['TRANSPORT.stdio=yes', 'TRANSPORT.http=yes', 'TRANSPORT.sse=unknown']);
    assert.equal(m.TRANSPORT.status, 'partial');
    // Elicitation is interactive only: codex exec cancels it.
    const headless = S.selectionOf({}, { harness: 'codex', mode: 'headless' });
    assert.equal(S.resolveSupport('codex', 'ELICITATION.form', headless).status, 'no');
    // Tasks start at 0.180.0.
    const old = S.selectionOf({}, { harness: 'codex', version: '0.179.0', protocol: '2026-07-28' });
    assert.equal(S.resolveSupport('codex', 'TASKS', old).status, 'no');
  });
});

test('codex hooks: what the user and the agent see, per event', () => {
  withExtSim((S) => {
    const h = S.harnesses.codex;
    // SessionStart / UserPromptSubmit: additionalContext is developer context; show is the user-visible systemMessage.
    const ss = h.hook('SessionStart', { context: 'C!', show: 'S!' });
    assert.equal(ss.user, 'S!');
    assert.match(ss.agent, /C!/);
    assert.match(ss.role, /^developer/);
    // Stop: block starts a continuation whose prompt is the reason; context has no channel.
    const stop = h.hook('Stop', { block: 'B!', context: 'ignored' });
    assert.equal(stop.agent, 'B!');
    assert.equal(stop.continues, true);
    assert.match(stop.warn, /no additionalContext/);
    // PreToolUse: additionalContext is developer context, block is a denial; PermissionRequest can deny too.
    assert.match(h.hook('PreToolUse', { context: 'x' }, {}).agent, /PreToolUse hook\]\nx/);
    const perm = h.hook('PermissionRequest', { block: 'no' }, {});
    assert.match(perm.agent, /denied the approval: no/);
    assert.equal(perm.warn, null);
    assert.match(h.hook('PreToolUse', { block: 'no' }, {}).agent, /denied the tool call: no/);
    // PostToolUse block replaces the tool result.
    assert.match(h.hook('PostToolUse', { block: 'fb' }, {}).role, /replaces the tool result/);
    // UserPromptSubmit block stops the prompt.
    const ups = h.hook('UserPromptSubmit', { block: 'nope' }, {});
    assert.equal(ups.agent, null);
    assert.match(ups.user, /Prompt blocked by hook: nope/);
    // Async: queued for the next safe point, cannot block.
    const as = h.hook('PostToolUse', { context: 'A!', block: 'X' }, { async: true });
    assert.match(as.agent, /queued async PostToolUse hook output\]\nA!/);
    assert.match(as.warn, /cannot block/);
    assert.equal(as.continues, false);
  });
});

test('codex hooks in headless mode carry the hook-trust warning unless bypassed', () => {
  withExtSim((S) => {
    const h = S.harnesses.codex;
    const head = h.hook('SessionStart', { context: 'C!' }, { selection: { mode: 'headless', optIns: [] } });
    assert.match(head.warn, /codex exec skips an untrusted one/);
    assert.equal(h.hook('SessionStart', { context: 'C!' }, { selection: { mode: 'headless', optIns: ['--dangerously-bypass-hook-trust'] } }).warn, null);
    assert.equal(h.hook('SessionStart', { context: 'C!' }, { selection: { mode: 'interactive' } }).warn, null);
    assert.equal(S.launchCommand('codex', { mode: 'headless', optIns: ['--dangerously-bypass-hook-trust'] }), 'codex exec --dangerously-bypass-hook-trust');
  });
});

for (const rel of EXAMPLES) {
  test(`${rel} replays under codex: only the EVENT-WAKE requirement fails (no documented wake), nothing else`, () => {
    const { S, def } = loadSim(join(ROOT, rel));
    for (const harness of ['codex']) {
      const a = S.analyze(def, { harness });
      assert.deepEqual([...a.problems], []);
      for (const n of S.nodes(def).filter((x) => x.leaf)) {
        const r = S.run(def, n.id, undefined, undefined, { harness });
        const bad = r.checks.filter((c) => !c.pass);
        for (const c of bad) assert.equal(c.req, 'EVENT-WAKE', `${n.title}: ${c.label}`);
        if (r.events.some((e) => e.type === 'push')) assert.ok(bad.length >= 1, 'the push step cannot wake Codex, so the wake expectation is red');
        const sess = r.events.find((e) => e.type === 'session');
        // The sim's harnessOptions pin Claude Code's --channels opt-in, and a sim's harnessOptions apply to
        // every harness (a known limit), so the sim's own selection renders that flag on the Codex line too.
        // Without the Claude Code pin the line is the plain Codex launch.
        assert.equal(sess.launch.replace(/^(\S+=\S+ )*/, ''), 'codex --channels');
        const plain = S.run(def, n.id, undefined, undefined, { harness, optIns: [] }).events.find((e) => e.type === 'session');
        assert.equal(plain.launch.replace(/^(\S+=\S+ )*/, ''), 'codex');
        assert.equal(sess.banner.title, 'OpenAI Codex');
        for (const e of r.events.filter((x) => x.type === 'push')) assert.equal(e.wakes, false);
        for (const e of r.events.filter((x) => x.type === 'hook' && x.async)) assert.ok(!(e.caveats || []).some((c) => /async hooks/i.test(c)), 'async hooks are documented');
      }
    }
    const exp = S.exportSpec(def, { harness: 'codex', mode: 'headless', optIns: ['--dangerously-bypass-hook-trust'] });
    assert.equal(exp.harnessSelection.mode + exp.harnessSelection.optIns.join(), 'headless--dangerously-bypass-hook-trust');
    assert.equal(exp.harnessSupport.find((r) => r.feature === 'hooks.async').status, 'yes');
    assert.equal(exp.harnessSupport.find((r) => r.feature === 'ELICITATION').status, 'no');
  });
}

// ---- Antigravity (agy) adapter, modelled from antigravity.google/docs and the vendor's CLI changelog ----
const AGY_VENDOR = /^https:\/\/(antigravity\.google\/docs\/|raw\.githubusercontent\.com\/google-antigravity\/)/;
const MINI_MAIL_SIM = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');
const AGY_UNKNOWN = ['CORE', 'PROMPTS', 'ELICITATION', 'MRTR', 'TASKS', 'SKILLS', 'PAGINATION', 'COMPLETION', 'ERRORS', 'DEPRECATED'];

test('antigravity: conforms to the contract and flags only documented facts as yes', () => {
  const { S, def } = loadSim(MINI_MAIL_SIM);
  assert.equal(JSON.stringify(S.validateAdapter('antigravity', S.harnesses.antigravity)), '[]');
  const cli = S.supportMatrix('antigravity', S.selectionOf(def, { harness: 'antigravity', surface: 'cli' }));
  const row = (k) => cli.find((r) => r.feature === k);
  for (const k of AGY_UNKNOWN) assert.equal(row(k).status, 'unknown', k);
  assert.equal(row('TOOLS').status, 'yes');
  assert.equal(row('AUTH').status, 'yes');
  assert.equal(row('RESOURCES').status, 'yes');
  assert.equal(row('hooks.http').status, 'no');
  assert.equal(row('hooks.async').status, 'unknown');
  const m = S.harnesses.antigravity.support.mcp;
  assert.deepEqual([m.SUBSCRIPTIONS.parts.list_changed.status, m.SUBSCRIPTIONS.parts.listen.status], ['yes', 'unknown']);
  const progress = (surface) => S.resolveSupport('antigravity', 'PROGRESS.progress', S.selectionOf({}, { harness: 'antigravity', surface })).status;
  assert.deepEqual([progress('cli'), progress('ide'), progress('app')], ['yes', 'unknown', 'unknown']);
  const tr = S.harnesses.antigravity.support.mcp.TRANSPORT.parts;
  assert.deepEqual([tr.stdio.status, tr.http.status, tr.sse.status], ['yes', 'yes', 'no']);
  // Every yes/no carries a vendor URL.
  for (const [k, e] of Object.entries(S.harnesses.antigravity.support.mcp)) {
    for (const x of e.parts ? Object.values(e.parts) : [e]) if (x.status === 'yes' || x.status === 'no') assert.match(x.source, AGY_VENDOR, k);
  }
});

test('antigravity: MCP Apps render only in the App at 2.34.0 or later; CLI and IDE are plain text', () => {
  const { S, def } = loadSim(MINI_MAIL_SIM);
  // Resolved against no sim: mini-mail's harnessOptions pin Claude Code's version (2.1.331), which a sim's
  // harnessOptions apply to every harness (a known limit) and which would close the open-version case below.
  const apps = (o) => S.resolveSupport('antigravity', 'APPS', S.selectionOf({}, { harness: 'antigravity', ...o }));
  for (const surface of ['cli', 'ide']) {
    const r = apps({ surface, version: '2.40.0' });
    assert.equal(r.status, 'no', surface);
    assert.match(r.unmet[0], /app only/);
    assert.match(r.note, /plain text/);
  }
  assert.equal(apps({ surface: 'app', version: '2.33.0' }).status, 'no');
  assert.equal(apps({ surface: 'app', version: '2.34.0' }).status, 'yes');
  const open = apps({ surface: 'app' });
  assert.equal(open.status, 'yes');
  assert.ok(open.caveats.some((c) => /needs version 2\.34\.0/.test(c)));
});

test('antigravity: hooks deliver to the agent and the user as the hooks docs say', () => {
  const { S } = loadSim(MINI_MAIL_SIM);
  const h = S.harnesses.antigravity;
  const ss = h.hook('SessionStart', { context: 'C!', show: 'S!' });
  assert.match(ss.agent, /systemMessage injected by SessionStart hook\]\nC!/);
  assert.equal(ss.user, 'S!');
  assert.equal(ss.warn, null);
  assert.match(h.hook('SessionStart', { show: 'S!' }, { selection: { mode: 'headless' } }).warn, /-p mode.*non-zero/);
  assert.equal(h.hook('SessionStart', { block: 'no' }).continues, false);
  assert.match(h.hook('SessionStart', { block: 'no' }).warn, /no documented blocking/);
  const stop = h.hook('Stop', { block: 'B!', context: 'x', show: 'y' });
  assert.equal(stop.continues, true);
  assert.match(stop.agent, /B!/);
  assert.match(stop.warn, /reaches nobody/);
  assert.match(stop.warn, /`show` is dropped/);
  assert.equal(stop.user, null);
  assert.match(h.hook('PreToolUse', { block: 'nope' }).warn, /agent or to you/);
  const sel = (surface, version = null) => ({ selection: { mode: 'interactive', surface, version } });
  for (const event of ['PostToolUse', 'UserPromptSubmit']) {
    for (const o of [sel('cli'), sel('app'), sel('cli', '1.6.4')]) {
      const r = h.hook(event, { context: 'x' }, o);
      assert.match(r.agent, /additional_context from a plugin/, event);
      assert.match(r.warn, /portable/, event);
    }
    for (const o of [sel('ide'), sel('cli', '1.5.0')]) {
      const r = h.hook(event, { context: 'x' }, o);
      assert.equal(r.agent, null, event);
      assert.match(r.warn, /reaches nobody/, event);
    }
  }
  const denied = h.hook('UserPromptSubmit', { context: 'x', block: 'no' });
  assert.equal(denied.agent, null);
  assert.match(denied.warn, /never sees it/);
  assert.match(h.hook('PostToolUse', { block: 'no' }).warn, /`block` is ignored/);
  const asyncOut = h.hook('PostToolUse', { context: 'x' }, { async: true });
  assert.equal(asyncOut.async, false);
  assert.match(asyncOut.warn, /do not describe async/);
  assert.equal(h.toolName('mail', 'send'), 'mcp_mail_send');
  const push = h.push('mail', 'mail.arrived', 'hi');
  assert.equal(push.wakes, false);
  assert.match(push.warn, /documents no inbound MCP events/);
});

for (const [name, path] of [['mail', MAIL_SIM], ['mini-mail', MINI_MAIL_SIM]]) {
  test(`antigravity: ${name}.sim.js replays under the harness in both modes with caveats`, () => {
    const { S, def } = loadSim(path);
    for (const mode of ['interactive', 'headless']) {
      const leaves = S.nodes(def).filter((n) => n.leaf);
      assert.ok(leaves.length > 0);
      let caveated = 0;
      for (const n of leaves) {
        const r = S.run(def, n.id, undefined, undefined, { harness: 'antigravity', mode });
        const start = r.events.find((e) => e.type === 'session');
        // The sims pin Claude Code's --channels opt-in, and a sim's harnessOptions apply to every harness (a
        // known limit), so the sim's own selection carries the flag onto the agy line; without it the line is plain.
        const cmd = (l) => l.replace(/^(\S+=\S+ )*/, '');
        assert.equal(cmd(start.launch), mode === 'headless' ? 'agy -p --channels' : 'agy --channels');
        const plain = S.run(def, n.id, undefined, undefined, { harness: 'antigravity', mode, optIns: [] }).events.find((e) => e.type === 'session');
        assert.equal(cmd(plain.launch), mode === 'headless' ? 'agy -p' : 'agy');
        assert.equal(start.banner.title, 'Antigravity CLI');
        for (const e of r.events) if (e.type === 'push') { assert.equal(e.wakes, false); assert.equal(e.parts.length, 0); assert.match(e.warn, /Antigravity/); }
        if (r.events.some((e) => e.caveats && e.caveats.length)) caveated++;
      }
      assert.ok(caveated > 0, `unknown rows surface as caveats (${mode})`);
    }
    const exp = S.exportSpec(def, { harness: 'antigravity', surface: 'ide' });
    assert.equal(exp.harnessSelection.surface, 'ide');
    assert.equal(exp.harnessSupport.find((r) => r.feature === 'APPS').status, 'no');
    // plus hooks.async, and PROGRESS, which is documented for the CLI only.
    assert.equal(exp.harnessSupport.filter((r) => r.status === 'unknown').length, AGY_UNKNOWN.length + 2);
  });
}

// ---- GitHub Copilot adapter (VS Code agent mode, Copilot CLI, Copilot SDK) ----
const COPILOT_UNKNOWN = ['TASKS', 'SKILLS', 'SUBSCRIPTIONS.listen', 'COMPLETION', 'ERRORS', 'DEPRECATED.roots', 'DEPRECATED.logging', 'hooks.async'];
const copilotAt = (S, key, opts) => S.resolveSupport('copilot', key, S.selectionOf({}, { harness: 'copilot', ...opts })).status;

test('copilot: the adapter conforms and every undocumented feature is unknown, never yes', () => {
  const S = loadEngine();
  assert.equal(JSON.stringify(S.validateAdapter('copilot', S.harnesses.copilot)), '[]');
  for (const surface of ['cli', 'ide', 'sdk']) {
    for (const k of COPILOT_UNKNOWN) assert.equal(copilotAt(S, k, { surface }), 'unknown', `${surface} ${k}`);
    assert.equal(copilotAt(S, 'TOOLS', { surface }), 'yes');
  }
});

test('copilot: support depends on the surface', () => {
  const S = loadEngine();
  const rows = {
    // [cli, ide, sdk]
    CORE: ['yes', 'yes', 'yes'],
    'ELICITATION.form': ['yes', 'yes', 'yes'],
    'ELICITATION.url': ['unknown', 'yes', 'yes'],
    'DEPRECATED.sampling': ['yes', 'yes', 'unknown'],
    RESOURCES: ['partial', 'partial', 'partial'],
    APPS: ['unknown', 'partial', 'partial'],
    PROMPTS: ['unknown', 'unknown', 'partial'],
    MRTR: ['unknown', 'unknown', 'partial'],
    PAGINATION: ['unknown', 'unknown', 'partial'],
    'SUBSCRIPTIONS.list_changed': ['yes', 'unknown', 'unknown'],
    'PROGRESS.progress': ['yes', 'unknown', 'unknown'],
    'PROGRESS.cancellation': ['yes', 'unknown', 'unknown'],
    'hooks.http': ['yes', 'unknown', 'unknown'],
  };
  for (const [key, want] of Object.entries(rows)) {
    assert.deepEqual(['cli', 'ide', 'sdk'].map((surface) => copilotAt(S, key, { surface })), want, key);
  }
  const apps = S.resolveSupport('copilot', 'APPS', S.selectionOf({}, { harness: 'copilot', surface: 'ide' }));
  assert.match(apps.caveats[0], /only partly supported: experimental; VS Code renders Apps inline only/);
  assert.equal(copilotAt(S, 'TRANSPORT'), 'partial');
});

test('copilot: a CLI older than the changelog entry reads unknown, not no', () => {
  const S = loadEngine();
  for (const [key, before, since] of [['CORE', '1.0.80', '1.0.81'], ['SUBSCRIPTIONS.list_changed', '1.0.84', '1.0.85'], ['PROGRESS.cancellation', '1.0.84', '1.0.85'], ['hooks.http', '1.0.34', '1.0.35']]) {
    assert.equal(copilotAt(S, key, { version: before }), 'unknown', key);
    assert.equal(copilotAt(S, key, { version: since }), 'yes', key);
  }
});

test('copilot: tool names are server-tool, sanitized and capped at 64', () => {
  const h = loadEngine().harnesses.copilot;
  assert.equal(h.toolName('mail', 'send'), 'mail-send');
  assert.equal(h.toolName('My Server', 'weather.lookup@v2'), 'My-Server-weather-lookup-v2');
  assert.equal(h.toolName('s'.repeat(40), 't'.repeat(40)).length, 64);
});

test('copilot: hooks deliver what the Copilot hook docs say reaches the agent', () => {
  const S = loadEngine();
  const h = S.harnesses.copilot;
  const start = h.hook('SessionStart', { context: 'C!' });
  assert.match(start.agent, /sessionStart hook additionalContext\]\nC!/);
  assert.equal(start.warn, null);
  const prompt = h.hook('UserPromptSubmit', { context: 'C!' });
  assert.equal(prompt.agent, null);
  assert.match(prompt.warn, /no additionalContext for the UserPromptSubmit hook/);
  const stopCtx = h.hook('Stop', { context: 'C!' });
  assert.equal(stopCtx.agent, null);
  assert.match(stopCtx.warn, /agentStop hooks take no additionalContext/);
  const blk = h.hook('Stop', { block: 'B!' });
  assert.equal(blk.continues, true);
  assert.match(blk.agent, /agentStop hook \(decision: block\):\nB!/);
  const asy = h.hook('PostToolUse', { context: 'A!' }, { async: true });
  assert.match(asy.warn, /no async hooks/);
  assert.equal(asy.async, false);
  assert.match(asy.agent, /A!/);
  assert.match(h.hook('Stop', { show: 'S!' }).warn, /do not say hook output is shown to the user/);
  const deny = h.hook('PreToolUse', { block: 'B!' });
  assert.equal(deny.agent, 'preToolUse hook denied the tool call: B!');
  assert.equal(deny.role, 'tool · hook denial');
  assert.equal(deny.warn, null);
});

for (const [name, file] of [['mail', MAIL_SIM], ['mini-mail', join(ROOT, 'examples/mini-mail/mini-mail.sim.js')]]) {
  test(`copilot: ${name}.sim.js replays under the harness on every surface`, () => {
    const { S, def } = loadSim(file);
    let sawWakeFailure = false;
    for (const surface of ['cli', 'ide', 'sdk']) {
      const opts = { harness: 'copilot', surface };
      const a = S.analyze(def, opts);
      assert.deepEqual([...a.problems], [], surface);
      for (const n of S.nodes(def).filter((x) => x.leaf)) {
        const r = S.run(def, n.id, undefined, undefined, opts);
        // The one honest red: these sims require an MCP event to wake an idle agent, and Copilot
        // documents no inbound event delivery, so exactly the EVENT-WAKE checks fail.
        const failed = r.checks.filter((c) => !c.pass);
        assert.ok(failed.every((c) => c.req === 'EVENT-WAKE'), `${surface}: ${n.title}: ${failed.map((c) => c.req)}`);
        const pushes = r.events.filter((e) => e.type === 'push');
        assert.ok(pushes.every((e) => e.wakes === false && e.warn), `${surface}: ${n.title}`);
        if (failed.length) sawWakeFailure = true;
        const session = r.events.find((e) => e.type === 'session');
        assert.equal(session.harness, 'copilot');
        assert.equal(session.selection.surface, surface);
        // The sims pin Claude Code's --channels opt-in, and a sim's harnessOptions apply to every harness (a
        // known limit), so the sim's own selection carries the flag onto the copilot line; without it the line is plain.
        assert.match(session.launch, /(^| )copilot --channels$/);
        const plain = S.run(def, n.id, undefined, undefined, { ...opts, optIns: [] }).events.find((e) => e.type === 'session');
        assert.match(plain.launch, /(^| )copilot$/);
        for (const e of r.events.filter((x) => x.type === 'tool')) {
          assert.match(e.parts[0].text, new RegExp(`"name":"${def.server}-`));
        }
      }
    }
    assert.ok(sawWakeFailure, 'the sim exercises an event push');
    const headless = S.run(def, S.nodes(def)[0].id, undefined, undefined, { harness: 'copilot', mode: 'headless', optIns: [] });
    assert.match(headless.events.find((e) => e.type === 'session').launch, /(^| )copilot -p$/);
  });
}

test('copilot: a pushed MCP event is not known to wake the agent and warns', () => {
  withExtSim((S, def, n) => {
    for (const surface of ['cli', 'ide']) {
      const r = S.run(def, n.id, undefined, undefined, { harness: 'copilot', surface });
      const push = r.events.find((e) => e.type === 'push');
      assert.equal(push.wakes, false);
      assert.equal(push.parts.length, 0);
      assert.match(push.warn, /does not document inbound MCP events/);
      assert.ok(push.caveats.some((c) => /subscriptions\/listen event push \(channels\) support is unknown/.test(c)), surface);
      const skill = r.events.find((e) => e.type === 'skill');
      assert.ok(skill.caveats.some((c) => /Skills over MCP extension support is unknown/.test(c)));
      const task = r.events.find((e) => e.type === 'task-complete');
      assert.ok(task.caveats.some((c) => /Tasks extension.*unknown/.test(c)));
    }
  });
});

// ---- gemini-cli adapter (REHEARSAL-T-HARNESS-GEMINI) -----------------------------------------
const GEMINI_UNKNOWN = ['SKILLS', 'PROGRESS.cancellation', 'COMPLETION', 'ERRORS', 'DEPRECATED.logging', 'SUBSCRIPTIONS.listen'];
const GEMINI_NO = ['CORE', 'ELICITATION.form', 'ELICITATION.url', 'MRTR', 'SUBSCRIPTIONS.listen_rpc', 'TASKS', 'APPS', 'DEPRECATED.sampling', 'hooks.http', 'hooks.async'];

test('gemini-cli: conforms to the contract; no implementation found stays unknown, and no is sourced', () => {
  const S = loadEngine();
  const h = S.harnesses['gemini-cli'];
  assert.equal(JSON.stringify(S.validateAdapter('gemini-cli', h)), '[]');
  const sel = S.selectionOf({}, { harness: 'gemini-cli' });
  for (const key of GEMINI_UNKNOWN) {
    const r = S.resolveSupport('gemini-cli', key, sel);
    assert.equal(r.status, 'unknown', key);
    assert.ok(r.caveats.some((c) => /support is unknown/.test(c)), key);
  }
  const vendor = /^https:\/\/(geminicli\.com\/docs\/|github\.com\/google-gemini\/gemini-cli\/blob\/v0\.74\.1\/)/;
  for (const [status, keys] of [['no', GEMINI_NO], ['partial', ['PAGINATION']], ['yes', ['TRANSPORT.stdio', 'TRANSPORT.http', 'TRANSPORT.sse', 'TOOLS', 'RESOURCES', 'PROMPTS', 'SUBSCRIPTIONS.list_changed', 'PROGRESS.progress', 'DEPRECATED.roots']]]) {
    for (const key of keys) {
      const r = S.resolveSupport('gemini-cli', key, sel);
      assert.equal(r.status, status, key);
      assert.match(r.source, vendor, key);
    }
  }
});

test('gemini-cli: MCP auth is yes interactive and partial headless (OAuth needs a browser)', () => {
  const S = loadEngine();
  const at = (mode) => S.resolveSupport('gemini-cli', 'AUTH', S.selectionOf({}, { harness: 'gemini-cli', mode }));
  assert.equal(at('interactive').status, 'yes');
  assert.equal(at('headless').status, 'partial');
  assert.match(at('headless').caveats[0], /local browser/);
});

test('gemini-cli: tool names are mcp_{server}_{tool}, the middle replaced past 63 characters', () => {
  const S = loadEngine();
  const h = S.harnesses['gemini-cli'];
  assert.equal(h.toolName('mail', 'send'), 'mcp_mail_send');
  assert.equal(h.toolName('a b', 'ns:send.now'), 'mcp_a_b_ns:send.now');
  assert.equal(h.toolName('m', 'x'.repeat(57)), `mcp_m_${'x'.repeat(57)}`);
  assert.equal(h.toolName('m', `${'x'.repeat(70)}_end`), `mcp_m_${'x'.repeat(24)}...${'x'.repeat(26)}_end`);
});

test('gemini-cli: hook delivery per event and mode', () => {
  const S = loadEngine();
  const h = S.harnesses['gemini-cli'];
  // hook(event, out, opts): opts.selection is the resolved run selection, the one signature every adapter reads.
  assert.match(h.hook('SessionStart', { context: 'C!' }, { selection: { mode: 'interactive' } }).agent, /first history turn\]\nC!/);
  assert.match(h.hook('SessionStart', { context: 'C!' }, { selection: { mode: 'headless' } }).agent, /prepended to the prompt\]\nC!/);
  assert.match(h.hook('SessionStart', { context: 'C!' }).agent, /first history turn\]\nC!/);
  const blocked = h.hook('SessionStart', { block: 'no' });
  assert.equal(blocked.agent, null);
  assert.match(blocked.warn, /advisory/);
  assert.match(h.hook('PostToolUse', { context: 'X' }).agent, /appended to the tool result\]\nX/);
  assert.match(h.hook('UserPromptSubmit', { context: 'X' }).agent, /this turn's prompt only/);
  assert.match(h.hook('PreToolUse', { block: 'B' }).agent, /tool error\]\nB/);
  const stopCtx = h.hook('Stop', { context: 'C' });
  assert.equal(stopCtx.agent, null);
  assert.match(stopCtx.warn, /no additionalContext for AfterAgent/);
  assert.match(h.hook('PostToolUse', { context: 'x' }, { async: true }).warn, /runs command hooks synchronously/);
});

for (const [name, file] of [['mail', 'examples/mail/mail.sim.js'], ['mini-mail', 'examples/mini-mail/mini-mail.sim.js']]) {
  test(`gemini-cli: ${name} sim replays in both modes`, () => {
    for (const mode of ['interactive', 'headless']) {
      const { S, def } = loadSim(join(ROOT, file));
      const leaves = S.nodes(def).filter((x) => x.leaf);
      assert.ok(leaves.length > 0);
      let caveated = 0;
      for (const n of leaves) {
        const r = S.run(def, n.id, undefined, undefined, { harness: 'gemini-cli', mode });
        const sess = r.events.find((e) => e.type === 'session');
        // The sims pin Claude Code's --channels opt-in, and a sim's harnessOptions apply to every harness (a
        // known limit), so the sim's own selection carries the flag onto the gemini line; without it the line is plain.
        assert.match(sess.launch, mode === 'headless' ? /gemini -p --channels$/ : /gemini --channels$/);
        const plain = S.run(def, n.id, undefined, undefined, { harness: 'gemini-cli', mode, optIns: [] }).events.find((e) => e.type === 'session');
        assert.match(plain.launch, mode === 'headless' ? /gemini -p$/ : /gemini$/);
        for (const e of r.events) if (e.caveats) caveated += 1;
        for (const e of r.events.filter((x) => x.type === 'hook' && x.event === 'SessionStart')) {
          for (const p of e.parts) assert.match(p.text, mode === 'headless' ? /prepended to the prompt/ : /first history turn/);
        }
        for (const e of r.events.filter((x) => x.type === 'push')) assert.match(e.warn, /Gemini CLI documents no inbound MCP Events/);
      }
      if (name === 'mail') assert.ok(caveated > 0, 'undocumented MCP features surface as caveats');
    }
  });
}

test('apiSpec documents the MCP server and is the one structure behind --export-json', () => {
  withExtSim((S, def, n) => {
    const spec = JSON.parse(JSON.stringify(S.apiSpec(def)));
    assert.equal(spec.server.name, 'demo');
    assert.equal(spec.harness, 'claude-code');
    // resources is true because the sim has skills: the skills extension requires the resources
    // capability (wave 2b); the sim defines no resources of its own, so resources.modelled stays false.
    assert.deepEqual(spec.capabilities, { tools: true, tasks: true, inputRequired: false, skills: true, events: true, apps: false, hooks: true, resources: true, prompts: false });
    assert.deepEqual(JSON.parse(JSON.stringify(S.serverProtocol(def).capabilities.resources)), {});
    assert.equal(spec.resources.modelled, false);
    assert.equal(spec.prompts.modelled, false);
    assert.ok(spec.support.some((x) => x.feature === 'TOOLS'));

    const [tool] = spec.tools;
    assert.equal(tool.name, 'run_job');
    assert.equal(tool.async, true);
    assert.deepEqual(tool.implements, ['TASK-ASYNC']);
    assert.equal(tool.doc, 'Starts an async job.');
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: { name: { type: 'string' } } });
    assert.equal(tool.resultShape.properties.taskId.type, 'string');
    assert.deepEqual(tool.scenes, [{ id: n.id, title: n.title }]);

    assert.equal(spec.hooks[0].event, 'PostToolUse');
    assert.equal(spec.hooks[0].async, true);
    assert.deepEqual(spec.hooks[0].scenes, [], 'the engine never fires PostToolUse, so no scene exercises it');
    assert.deepEqual(spec.skills[0].scenes.map((x) => x.id), [n.id]);
    assert.deepEqual(spec.events[0].scenes.map((x) => x.id), [n.id]);

    // the export carries the very same structure
    assert.deepEqual(JSON.parse(JSON.stringify(S.exportSpec(def).apiSpec)), spec);
  });
});

test('apiSpec reads the selected adapter: every harness, including antigravity and copilot, gets its own names and support', () => {
  withExtSim((S, def) => {
    const names = { 'claude-code': 'mcp__demo__run_job', codex: 'mcp__demo__run_job', 'gemini-cli': 'mcp_demo_run_job', antigravity: 'mcp_demo_run_job', copilot: 'demo-run_job' };
    assert.deepEqual(Object.keys(names).sort(), Object.keys(S.harnesses).sort(), 'one row per adapter');
    for (const [harness, qualified] of Object.entries(names)) {
      const spec = S.apiSpec(def, { harness });
      assert.equal(spec.harness, harness);
      assert.equal(spec.tools[0].qualifiedName, qualified, harness);
      const want = S.supportMatrix(harness, S.selectionOf(def, { harness })).map((x) => `${x.feature}=${x.status}`);
      assert.deepEqual(spec.support.map((x) => `${x.feature}=${x.status}`), want, harness);
    }
    // Surface-split facts come through: Antigravity renders MCP Apps only in the App, Copilot elicits only in the IDE.
    assert.equal(S.apiSpec(def, { harness: 'antigravity', surface: 'app', version: '2.34.0' }).support.find((x) => x.feature === 'APPS').status, 'yes');
    assert.equal(S.apiSpec(def, { harness: 'antigravity', surface: 'cli' }).support.find((x) => x.feature === 'APPS').status, 'no');
    assert.equal(S.apiSpec(def, { harness: 'copilot', surface: 'ide' }).support.find((x) => x.feature === 'ELICITATION').status, 'yes');
  });
});

