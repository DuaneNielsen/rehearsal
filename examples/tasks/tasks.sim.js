// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Report Exporter — the MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663), as the
// user and the agent see it.
//
// export_report is long-running, so the server answers tools/call with a CreateTaskResult
// (resultType "task") instead of the report. The client follows the task by polling tasks/get,
// answers a mid-task question with tasks/update, and may stop it with tasks/cancel, which is
// cooperative. The agent sees the task handle, then only the end: the result, the failure, or
// "no result is coming". Progress and questions go to the user. A client that did not declare
// the extension gets -32021 and never a task.
const { start, user, call, say, stop, expect, taskProgress, taskInput, taskComplete, taskFail, taskCancel } = AgentSim.steps;
const scene = AgentSim.scene;

const msgs = (ev) => (ev && ev.wire ? ev.wire.map((w) => w.msg) : []);
const methods = (ev) => msgs(ev).filter((m) => m.method).map((m) => m.method);
const lastResult = (ev) => { const r = msgs(ev).filter((m) => m.result || m.error); return r[r.length - 1]; };

const approveForm = {
  message: 'The Q3 report has 3 draft sections. Include them?',
  requestedSchema: {
    type: 'object',
    properties: { include_drafts: { type: 'boolean', title: 'Include draft sections' } },
    required: ['include_drafts'],
  },
};

AgentSim.define({
  name: 'Report Exporter (MCP Tasks)',
  server: 'reports',
  harness: 'claude-code',
  // MCP tasks in Claude Code need v2.1.304+ and a 2026-07-28 connection.
  harnessOptions: { version: '2.1.331', protocol: '2026-07-28' },

  intent: {
    summary: 'A report server whose export runs as an MCP task: what the user and the agent see while it works, when it asks a question, fails or is stopped.',
  },

  requirements: {
    'TASK-HANDLE': 'export_report returns a task handle at once (resultType "task" with taskId, status, ttlMs and pollIntervalMs) and the agent keeps working.',
    'TASK-POLL': 'The client follows the task with tasks/get; on completion the transcript gets one line and the result goes to the agent, waking an idle session.',
    'TASK-INPUT': 'A question during the task (input_required) goes to the user, never the agent, and the answer reaches the server through tasks/update.',
    'TASK-FAIL': 'A JSON-RPC error during the task ends it as failed, and the agent learns the error.',
    'TASK-CANCEL': 'Stopping the task sends tasks/cancel and tells the agent no result is coming; if the server finishes anyway, the result is lost.',
    'TASK-EXT': 'A client that did not declare the tasks extension gets -32021 naming it, never a task, and nothing is exported.',
    'TASK-PROTO': 'The server speaks 2026-07-28 and advertises the tasks extension in server/discover.',
  },

  mcp: {
    implements: ['TASK-PROTO'],
    versions: ['2026-07-28'],
    serverInfo: { name: 'reports', version: '1.0.0' },
  },

  worlds: {
    Ready: () => ({ exports: [], includeDrafts: null }),
  },

  tools: {
    export_report: {
      implements: ['TASK-HANDLE', 'TASK-POLL', 'TASK-INPUT', 'TASK-FAIL', 'TASK-CANCEL', 'TASK-EXT'],
      doc: 'Export a quarterly report to PDF. Runs as an MCP task; the result is the file path and page count.',
      example: { quarter: 'Q3' },
      async: true,
      task: {
        ttlMs: 3600000,
        pollIntervalMs: 5000,
        // tasks/update delivers the user's answer to the running export.
        input(s, key, answer) {
          if (key === 'drafts') s.includeDrafts = answer.action === 'accept' && !!(answer.content && answer.content.include_drafts);
        },
      },
      run(s, a) {
        const q = String(a.quarter || 'Q3');
        s.exports.push(q);
        return { taskId: `exp-${q.toLowerCase()}`, status: 'working' };
      },
    },
  },

  invariants: [
    {
      tests: 'TASK-INPUT',
      label: 'task progress and questions never enter the agent context',
      check: (ev) => (ev.type === 'task-progress' || ev.type === 'task-input' ? ev.parts.length === 0 : undefined),
    },
  ],

  scenes: {
    Ready: [
      scene('Export starts as a task', [
        start('s1', { mcp: { client: 'modern' } }),
        expect('TASK-PROTO', 'server/discover advertises the tasks extension', (_s, _r, _t, _h, _p, conn) =>
          conn.ok && !!lastResult(conn).result.capabilities.extensions[AgentSim.TASKS_EXT]),
        user('Export the Q3 report.'),
        call('export_report', { quarter: 'Q3' }),
        expect('TASK-HANDLE', 'tools/call answers with a CreateTaskResult, not the report', (_s, last, ev) => {
          const r = lastResult(ev).result;
          return ev.asyncTask && last.taskId === 'exp-q3' && r.resultType === 'task' && r.status === 'working'
            && r.ttlMs === 3600000 && r.pollIntervalMs === 5000 && !r.content;
        }),
        say('The export is running as a background task; I will pick up the file when it is ready.'),
        stop(),
      ], [
        scene('Export finishes while Claude is idle', [
          taskProgress('exp-q3', 'Rendering page 40 of 120'),
          taskComplete('exp-q3', () => ({ path: '/tmp/reports/q3.pdf', pages: 120 })),
          expect('TASK-POLL', 'a tasks/get poll returns the completed result, the user sees one line and the idle agent wakes', (_s, last, _t, _h, _p, _c, { task }) => {
            const r = lastResult(task).result;
            return last.pages === 120 && methods(task).join() === 'tasks/get' && r.status === 'completed' && !!r.result.content
              && task.user === 'MCP task exp-q3 (reports/export_report) completed.' && task.wakes === true && task.parts.length === 1;
          }),
          say('The Q3 report is ready: /tmp/reports/q3.pdf, 120 pages.'),
          stop(),
        ]),
        scene('Export asks whether to include drafts', [
          taskInput('exp-q3', approveForm, { action: 'accept', content: { include_drafts: false } }, 'drafts'),
          expect('TASK-INPUT', 'the question reached the user via tasks/get and the answer the export via tasks/update', (s, _r, _t, _h, _p, _c, { task }) => {
            const ask = msgs(task)[1].result;
            return s.includeDrafts === false && methods(task).join() === 'tasks/get,tasks/update,tasks/get'
              && ask.status === 'input_required' && ask.inputRequests.drafts.method === 'elicitation/create'
              && task.problems.length === 0 && task.taskStatus === 'working';
          }),
          taskComplete('exp-q3', (s, ctx) => ({ path: '/tmp/reports/q3.pdf', pages: 96, drafts: ctx.task.inputs.drafts.content.include_drafts })),
          expect('TASK-POLL', 'the result reflects the answer', (_s, last) => last.pages === 96 && last.drafts === false),
          say('The Q3 report is ready without the draft sections: /tmp/reports/q3.pdf, 96 pages.'),
          stop(),
        ]),
        scene('Export fails on the server', [
          taskFail('exp-q3', { code: -32603, message: 'Renderer crashed on page 41' }),
          expect('TASK-FAIL', 'the agent gets the JSON-RPC error of the failed task', (_s, _r, _t, _h, _p, _c, { task }) => {
            const r = lastResult(task).result;
            return task.taskStatus === 'failed' && r.status === 'failed' && r.error.code === -32603
              && /Renderer crashed/.test(task.parts[0].text) && !task.warn;
          }),
          say('The export failed on the server (renderer crashed on page 41). Want me to retry?'),
          stop(),
        ]),
        scene('User stops the export', [
          taskCancel('exp-q3'),
          expect('TASK-CANCEL', 'tasks/cancel went out and the agent is told no result is coming', (_s, _r, _t, _h, _p, _c, { task }) =>
            methods(task).join() === 'tasks/cancel' && task.taskStatus === 'cancelled' && /no result is coming/.test(task.parts[0].text)),
          say('Stopped the Q3 export; no file was produced.'),
          stop(),
        ]),
        // Cancellation is cooperative: the server acknowledges tasks/cancel but carries on.
        scene('User stops the export, the server finishes it anyway', [
          taskCancel('exp-q3', { outcome: 'working' }),
          expect('TASK-CANCEL', 'the ack warns that the task may still finish', (_s, _r, _t, _h, _p, _c, { task }) =>
            task.taskStatus === 'working' && /cooperative/.test(task.warn)),
          say('Asked the server to stop the Q3 export.'),
          stop(),
          taskComplete('exp-q3', () => ({ path: '/tmp/reports/q3.pdf', pages: 120 })),
          expect('TASK-CANCEL', 'the late result reaches nobody: no poll, no line, nothing in context', (_s, _r, _t, _h, _p, _c, { task }) =>
            !task.wire && !task.user && task.parts.length === 0 && /stopped following/.test(task.warn)),
          stop(),
        ]),
      ]),
      scene('Client without the tasks extension', [
        start('s1', { mcp: { client: 'modern', capabilities: {} } }),
        user('Export the Q3 report.'),
        call('export_report', { quarter: 'Q3' }),
        expect('TASK-EXT', 'the server answers -32021 naming the extension and exports nothing', (s, _r, ev) => {
          const e = ev.rpcError;
          return !!e && e.code === -32021 && !!e.data.requiredCapabilities.extensions[AgentSim.TASKS_EXT] && s.exports.length === 0;
        }),
        say('The reports server needs MCP task support, which this client did not declare.'),
        stop(),
      ]),
    ],
  },
});
