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
test('engine models MCP Events, Skills over MCP, MCP Tasks, and multi-harness differences', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ext-'));
  try {
    const simPath = join(dir, 'ext.sim.js');
    writeFileSync(simPath, MCP_EXT_SIM, 'utf8');
    const { S, def } = loadSim(simPath);
    const n = S.nodes(def)[0];

    const claude = S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...CC_CHANNELS });
    const pushClaude = claude.events.find((e) => e.type === 'push');
    assert.equal(pushClaude.wakes, true);
    assert.match(pushClaude.parts[0].text, /<channel source="demo" event="mail_arrived">/);
    const skillEv = claude.events.find((e) => e.type === 'skill');
    assert.ok(skillEv.tokens > 0);
    assert.equal(skillEv.warn, null);

    const codex = S.run(def, n.id, undefined, undefined, { harness: 'codex' });
    const pushCodex = codex.events.find((e) => e.type === 'push');
    assert.equal(pushCodex.wakes, false);
    assert.match(pushCodex.warn, /documents no inbound MCP events/);
    assert.equal(pushCodex.parts.length, 0);

    const exported = S.exportSpec(def);
    assert.equal(exported.skills.length, 1);
    assert.equal(exported.events.length, 1);
    assert.equal(exported.hooks[0].async, true);
    assert.equal(exported.tools[0].async, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('the replay page script parses', () => {
  const r = spawnSync(process.execPath, ['--check', join(ROOT, 'ui.js')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('every harness adapter conforms to the support contract, one entry per MCP matrix row', () => {
  withExtSim((S) => {
    assert.equal(Object.keys(S.MCP_FEATURES).length, 17);
    for (const f of Object.values(S.MCP_FEATURES)) assert.match(f.milestone, /^REHEARSAL-M-MCP-[A-Z]+$/);
    for (const [id, h] of Object.entries(S.harnesses)) {
      assert.equal(JSON.stringify(S.validateAdapter(id, h)), '[]', id);
      assert.equal(Object.keys(h.support.mcp).sort().join(), Object.keys(S.MCP_FEATURES).sort().join(), id);
      assert.equal(typeof h.hook, 'function');
      assert.equal(typeof h.push, 'function');
      for (const k of ['supportsHttpHooks', 'supportsAsyncHooks', 'supportsEvents', 'supportsSkills', 'supportsTasks']) assert.equal(h[k], undefined, `${id}.${k}`);
    }
    // The contract catches a malformed entry.
    const bad = { ...S.harnesses.codex, support: { mcp: { ...S.harnesses.codex.support.mcp, TOOLS: { status: 'maybe', source: 'docs' } }, hooks: S.harnesses.codex.support.hooks } };
    const problems = S.validateAdapter('bad', bad);
    assert.ok(problems.some((p) => /status "maybe"/.test(p)));
    assert.ok(problems.some((p) => /source must be a URL or null/.test(p)));
  });
});

test('no adapter is migrated any more: an undocumented skill or task is an unknown caveat, not a hard no', () => {
  withExtSim((S, def, n) => {
    const by = (r, type) => r.events.find((e) => e.type === type);
    // Every adapter now carries sourced facts (see each adapter's tests); none uses the v0.2 legacy flags.
    const codex = S.run(def, n.id, undefined, undefined, { harness: 'codex' });
    // Codex is no longer migrated: OpenAI's docs are silent on skills and tasks, so they are unknown (a caveat, not a hard no).
    assert.equal(by(codex, 'skill').warn, null);
    assert.match(by(codex, 'skill').caveats[0], /Skills over MCP extension support is unknown/);
    assert.equal(by(codex, 'task-complete').warn, null);
    assert.match(by(codex, 'task-complete').caveats[0], /Tasks extension.*needs version 0\.180\.0 or later; no version selected/);
  });
});

test('launch command and banner come from the adapter and the selected mode', () => {
  withExtSim((S, def, n) => {
    const session = (opts) => S.run(def, n.id, undefined, undefined, opts).events.find((e) => e.type === 'session');
    assert.equal(session({ harness: 'claude-code' }).launch, 'claude');
    assert.equal(JSON.stringify(session({ harness: 'claude-code' }).banner), JSON.stringify({ glyph: '✻', title: 'Claude Code' }));
    assert.equal(session({ harness: 'claude-code', mode: 'headless' }).launch, 'claude -p');
    assert.equal(session({ harness: 'codex', mode: 'headless' }).launch, 'codex exec');
    assert.equal(session({ harness: 'gemini-cli' }).launch, 'gemini');
    assert.equal(S.launchCommand('claude-code', { mode: 'interactive', optIns: ['--channels'] }, { A: '1' }), 'A=1 claude --channels');
    // The sim sets the selection; the caller overrides it.
    def.harnessOptions = { mode: 'headless', version: '2.1.400' };
    assert.equal(session({ harness: 'claude-code' }).selection.mode, 'headless');
    assert.equal(session({ harness: 'claude-code' }).selection.version, '2.1.400');
    assert.equal(session({ harness: 'claude-code', selection: { mode: 'interactive' } }).launch, 'claude');
  });
});

test('conditional, partial and unknown support resolve against the selection and surface as replay warnings', () => {
  withExtSim((S, def, n) => {
    const cc = S.harnesses['claude-code'];
    cc.support.mcp.SUBSCRIPTIONS = {
      status: 'partial',
      conditions: { modes: ['interactive'], optIn: '--channels', minVersion: '2.1.300' },
      source: 'https://code.claude.com/docs/en/channels.md',
      note: 'channels research preview',
    };
    cc.support.mcp.SKILLS = { status: 'unknown', source: null };
    const push = (opts) => S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...opts }).events.find((e) => e.type === 'push');

    // Opt-in missing: unavailable, the event does not wake the agent.
    const noOptIn = push({});
    assert.equal(noOptIn.wakes, false);
    assert.equal(noOptIn.parts.length, 0);
    assert.match(noOptIn.warn, /needs opt-in --channels/);

    // Headless: unavailable for the mode.
    assert.match(push({ mode: 'headless', optIns: ['--channels'] }).warn, /interactive mode only/);

    // Too old: unavailable for the version.
    assert.match(push({ optIns: ['--channels'], version: '2.1.100' }).warn, /needs version 2\.1\.300 or later/);

    // Opted in, no version pinned: delivered, with a partial and a conditional caveat.
    const open = push({ optIns: ['--channels'] });
    assert.equal(open.wakes, true);
    assert.ok(open.caveats.some((c) => /only partly supported: channels research preview/.test(c)));
    assert.ok(open.caveats.some((c) => /conditional: needs version 2\.1\.300/.test(c)));

    // Version pinned and new enough: only the partial caveat remains.
    const pinned = push({ optIns: ['--channels'], version: '2.1.331' });
    assert.equal(pinned.wakes, true);
    assert.equal(pinned.caveats.length, 1);

    // Unknown: the skill still loads, with an unknown-support caveat and no hard warning.
    const sk = S.run(def, n.id, undefined, undefined, { harness: 'claude-code' }).events.find((e) => e.type === 'skill');
    assert.equal(sk.warn, null);
    assert.match(sk.caveats[0], /Skills over MCP extension support is unknown/);

    // The export carries the selection and the resolved matrix; caveats change the trace.
    const exp = S.exportSpec(def, { harness: 'claude-code', optIns: ['--channels'] });
    assert.equal(exp.harnessSelection.optIns.join(), '--channels');
    assert.equal(exp.harnessSupport.length, 19);
    const sub = exp.harnessSupport.find((r) => r.feature === 'SUBSCRIPTIONS');
    assert.equal(sub.status, 'partial');
    assert.equal(sub.milestone, 'REHEARSAL-M-MCP-SUBSCRIPTIONS');
    assert.ok(exp.scenes[0].events.some((e) => e.caveats));
  });
});

test('RV-CONTRACT-1: a condition can exclude a protocol, cap it, and require an auth', () => {
  withExtSim((S, def, n) => {
    const cc = S.harnesses['claude-code'];
    // Claude Code channels: opt-in, not on the 2026-07-28 protocol, claude.ai or Console auth only.
    cc.support.mcp.SUBSCRIPTIONS = {
      status: 'partial',
      conditions: { optIn: '--channels', excludeProtocols: ['2026-07-28'], auth: ['claude.ai', 'console'] },
      source: 'https://code.claude.com/docs/en/channels.md',
      note: 'channels research preview',
    };
    assert.equal(JSON.stringify(S.validateAdapter('claude-code', cc)), '[]');
    const base = { optIns: ['--channels'], auth: 'claude.ai' };
    const sup = (o) => S.resolveSupport('claude-code', 'SUBSCRIPTIONS', S.selectionOf(def, { harness: 'claude-code', ...base, ...o }));
    assert.equal(sup({ protocol: '2025-11-25' }).status, 'partial');
    const excluded = sup({ protocol: '2026-07-28' });
    assert.equal(excluded.status, 'no');
    assert.deepEqual([...excluded.unmet], ['not on protocol 2026-07-28']);
    assert.match(sup({ protocol: null }).caveats.join(' '), /conditional: not on protocol 2026-07-28; no protocol selected/);
    // Auth: API-key auth is unmet, unset auth is an open caveat.
    assert.match(sup({ protocol: '2025-11-25', auth: 'api-key' }).unmet[0], /needs claude\.ai or console auth \(selected: api-key\)/);
    assert.match(sup({ protocol: '2025-11-25', auth: null }).caveats.join(' '), /needs claude\.ai or console auth; no auth selected/);
    // The replay drops the push on the excluded protocol.
    const push = S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...base, protocol: '2026-07-28' }).events.find((e) => e.type === 'push');
    assert.equal(push.wakes, false);
    assert.match(push.warn, /not on protocol 2026-07-28/);
    // An upper bound encodes the same fact another way.
    cc.support.mcp.SUBSCRIPTIONS = { status: 'yes', conditions: { maxProtocol: '2025-11-25' }, source: null };
    assert.equal(JSON.stringify(S.validateAdapter('claude-code', cc)), '[]');
    assert.equal(S.resolveSupport('claude-code', 'SUBSCRIPTIONS', { ...S.selectionOf(def, { harness: 'claude-code' }), protocol: '2025-06-18' }).status, 'yes');
    assert.match(S.resolveSupport('claude-code', 'SUBSCRIPTIONS', { ...S.selectionOf(def, { harness: 'claude-code' }), protocol: '2026-07-28' }).unmet[0], /needs protocol 2025-11-25 or earlier/);
    cc.support.mcp.SUBSCRIPTIONS.conditions = { excludeProtocols: '2026-07-28' };
    assert.ok(S.validateAdapter('claude-code', cc).some((p) => /excludeProtocols must be a list/.test(p)));
  });
});

test('RV-CONTRACT-2: one matrix row holds sub-features whose facts differ', () => {
  withExtSim((S, def, n) => {
    const cc = S.harnesses['claude-code'];
    cc.support.mcp.SUBSCRIPTIONS = {
      parts: {
        list_changed: { status: 'yes', source: 'https://code.claude.com/docs/en/mcp.md' },
        listen: { status: 'partial', conditions: { optIn: '--channels' }, source: 'https://code.claude.com/docs/en/channels.md', note: 'channels research preview' },
      },
    };
    cc.support.mcp.DEPRECATED = {
      parts: { roots: { status: 'yes', source: null }, sampling: { status: 'no', source: null } },
    };
    assert.equal(JSON.stringify(S.validateAdapter('claude-code', cc)), '[]');
    const sel = S.selectionOf(def, { harness: 'claude-code', optIns: ['--channels'] });
    const subs = S.resolveSupport('claude-code', 'SUBSCRIPTIONS', sel);
    assert.equal(subs.status, 'partial');
    assert.deepEqual(subs.parts.map((p) => [p.feature, p.status]), [['SUBSCRIPTIONS.list_changed', 'yes'], ['SUBSCRIPTIONS.listen', 'partial']]);
    const dep = S.resolveSupport('claude-code', 'DEPRECATED', sel);
    assert.equal(dep.status, 'partial');
    assert.equal(S.resolveSupport('claude-code', 'DEPRECATED.roots', sel).status, 'yes');
    assert.equal(S.resolveSupport('claude-code', 'DEPRECATED.sampling', sel).status, 'no');
    // A part the row does not declare resolves unknown; a row without parts answers for its parts.
    assert.equal(S.resolveSupport('claude-code', 'DEPRECATED.logging', sel).status, 'unknown');
    assert.equal(S.resolveSupport('claude-code', 'TOOLS.anything', sel).status, 'yes');
    // The push step reads the listen part: without the opt-in it is dropped, with it delivered.
    const push = (o) => S.run(def, n.id, undefined, undefined, { harness: 'claude-code', ...o }).events.find((e) => e.type === 'push');
    assert.equal(push({}).wakes, false);
    assert.match(push({}).warn, /needs opt-in --channels/);
    assert.equal(push({ optIns: ['--channels'] }).wakes, true);
    assert.match(push({ optIns: ['--channels'] }).caveats[0], /event push \(channels\) is only partly supported/);
    // The export carries the parts.
    const exp = S.exportSpec(def, { harness: 'claude-code', optIns: ['--channels'] });
    assert.equal(exp.harnessSupport.find((r) => r.feature === 'DEPRECATED').parts.length, 2);
    // Unknown part names, and parts on a row that does not split, are refused.
    cc.support.mcp.DEPRECATED.parts.elicit = { status: 'no', source: null };
    cc.support.mcp.TOOLS = { parts: { list: { status: 'yes', source: null } } };
    const problems = S.validateAdapter('claude-code', cc);
    assert.ok(problems.some((p) => /DEPRECATED has unknown part elicit/.test(p)), problems.join('\n'));
    assert.ok(problems.some((p) => /TOOLS cannot be split into parts/.test(p)), problems.join('\n'));
  });
});

test('RV-CONTRACT-3: an unmet condition can switch a feature to any status', () => {
  withExtSim((S, def) => {
    const gm = S.harnesses['gemini-cli'];
    // Antigravity-style MCP Apps: yes on the IDE surface, plain text (partial) on the CLI.
    gm.support.mcp.APPS = {
      status: 'yes',
      conditions: { surfaces: ['ide'] },
      otherwise: { status: 'partial', note: 'the CLI shows the plain text content' },
      source: 'https://example.com/apps',
    };
    assert.equal(JSON.stringify(S.validateAdapter('gemini-cli', gm)), '[]');
    const at = (surface) => S.resolveSupport('gemini-cli', 'APPS', S.selectionOf(def, { harness: 'gemini-cli', surface }));
    assert.equal(at('ide').status, 'yes');
    assert.equal(at('ide').caveats.length, 0);
    const cli = at('cli');
    assert.equal(cli.status, 'partial');
    assert.equal(cli.declared, 'yes');
    assert.match(cli.caveats[0], /MCP Apps extension is only partly supported: the CLI shows the plain text content \[ide only \(selected: cli\)\]/);
    // A plain string works too, and the default stays 'no'.
    gm.support.mcp.APPS = { status: 'yes', conditions: { modes: ['interactive'] }, otherwise: 'unknown', source: null };
    assert.equal(S.resolveSupport('gemini-cli', 'APPS', S.selectionOf(def, { harness: 'gemini-cli', mode: 'headless' })).status, 'unknown');
    delete gm.support.mcp.APPS.otherwise;
    assert.equal(S.resolveSupport('gemini-cli', 'APPS', S.selectionOf(def, { harness: 'gemini-cli', mode: 'headless' })).status, 'no');
    // otherwise needs a valid status and a condition to apply to.
    gm.support.mcp.APPS = { status: 'yes', otherwise: 'maybe', source: null };
    const problems = S.validateAdapter('gemini-cli', gm);
    assert.ok(problems.some((p) => /otherwise status "maybe"/.test(p)));
    assert.ok(problems.some((p) => /otherwise without conditions/.test(p)));
  });
});

test('RV-CONTRACT-4/5: ui.js types no hardcoded launch command and no hardcoded busy glyph', () => {
  const src = readFileSync(join(ROOT, 'ui.js'), 'utf8');
  assert.doesNotMatch(src, /\}claude`/);
  assert.doesNotMatch(src, /✻/);
  assert.match(src, /const text = st\.kind === 'start' \? S\.launchCommand\(harnessId, selection\(\), st\.env\)/);
});

test('RV-CONTRACT-6: the MCP tool schemas take their harness enum from AgentSim.harnesses', () => {
  const S = loadEngine();
  S.harnesses['new-harness'] = { ...S.harnesses.codex, label: 'New harness' };
  const tools = toolsFor(Object.keys(S.harnesses));
  const withHarness = tools.filter((t) => t.inputSchema.properties.harness);
  assert.deepEqual(withHarness.map((t) => t.name), ['rehearsal_list_scenes', 'rehearsal_inspect_scene', 'rehearsal_check', 'rehearsal_export']);
  for (const t of withHarness) {
    assert.deepEqual(t.inputSchema.properties.harness.enum, ['claude-code', 'codex', 'gemini-cli', 'antigravity', 'copilot', 'new-harness'], t.name);
    for (const k of ['mode', 'surface', 'version', 'protocol', 'optIns', 'auth']) assert.ok(t.inputSchema.properties[k], `${t.name}.${k}`);
  }
});

