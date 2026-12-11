// Shared fixture for the rehearsal test files: an inline MCP-extensions sim and helpers to load it.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

export const MCP_EXT_SIM = `
const { start, user, call, say, stop, subscribe, push, loadSkill, taskComplete, expect } = AgentSim.steps;
const scene = AgentSim.scene;

AgentSim.define({
  name: 'Extended MCP demo',
  server: 'demo',
  harness: 'claude-code',
  requirements: {
    'PUSH-WAKE': 'An inbound MCP event wakes an idle agent.',
    'SKILL-LAZY': 'A server skill loads its body on demand.',
    'TASK-ASYNC': 'A slow tool returns a task handle and finishes asynchronously.',
    'HOOK-AUDIT': 'An async PostToolUse hook logs without blocking.',
  },
  worlds: { Empty: () => ({ received: [], done: false }) },
  tools: {
    run_job: {
      implements: ['TASK-ASYNC'],
      doc: 'Starts an async job.',
      example: { name: 'build' },
      async: true,
      run(s, a) { return { taskId: 'task-1', status: 'working', name: a.name }; },
    },
  },
  hooks: {
    PostToolUse: {
      implements: ['HOOK-AUDIT'],
      async: true,
      run() { return { context: 'audit logged' }; },
    },
  },
  skills: {
    triage: {
      implements: ['SKILL-LAZY'],
      summary: 'How to triage incoming events',
      body: 'Step 1: read the event.\\nStep 2: summarize concisely.',
    },
  },
  events: {
    mail_arrived: {
      implements: ['PUSH-WAKE'],
      doc: 'Fires when new mail arrives.',
      format: (p) => 'New mail from ' + p.from + ': ' + p.subject,
    },
  },
  scenes: {
    Empty: [
      scene('Idle wake + skill + async task', [
        start('s1'),
        subscribe('mail_arrived', { role: 'OPS' }),
        stop(),
        push('mail_arrived', { from: 'ALICE', subject: 'Disk full' }),
        expect('PUSH-WAKE', 'event pushed', (_s, _l, _t, _h, p) => p && p.event === 'mail_arrived'),
        loadSkill('triage'),
        expect('SKILL-LAZY', 'skill loaded', () => true),
        call('run_job', { name: 'cleanup' }),
        taskComplete('task-1', { freed_mb: 512 }),
        expect('TASK-ASYNC', 'task completed with result', (_s, last) => last && last.freed_mb === 512),
        expect('HOOK-AUDIT', 'async hook declared', () => true),
        stop(),
      ]),
    ],
  },
});
`;


// Claude Code delivers a push only as an opt-in channel on a connection that is not 2026-07-28.
export const CC_CHANNELS = { version: '2.1.331', protocol: '2025-11-25', optIns: ['--channels'], auth: 'claude.ai' };
export const EXT_SIM_CHANNELS = MCP_EXT_SIM.replace("harness: 'claude-code',", `harness: 'claude-code', harnessOptions: ${JSON.stringify(CC_CHANNELS)},`);

export const withExtSim = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-contract-'));
  try {
    const simPath = join(dir, 'ext.sim.js');
    writeFileSync(simPath, MCP_EXT_SIM, 'utf8');
    const loaded = loadSim(simPath);
    return fn(loaded.S, loaded.def, loaded.S.nodes(loaded.def)[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

