// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Progress and cancellation — MCP progress (spec 2026-07-28) on a long-running export.
//   A call opts in with _meta.progressToken; the tool reports through ctx.progress(n, {total, message});
//   the user sees the progress lines, the agent sees only the final result. The user may interrupt: on
//   stdio the client sends notifications/cancelled, on Streamable HTTP it closes the stream and sends
//   nothing, and a cancelled request gets no response. A client timeout cancels the same way; progress
//   resets the idle timeout but the maximum still applies.
const { start, user, say, stop, progressCall, expect } = AgentSim.steps;
const scene = AgentSim.scene;

AgentSim.define({
  name: 'Progress',
  server: 'export',
  harness: 'claude-code',
  requirements: {
    'PROG-REPORT': 'A long call reports increasing progress to the user; the agent sees only the result.',
    'PROG-OPTIN': 'The server reports progress only for a request that carried a progressToken.',
    'PROG-CANCEL-STDIO': 'On stdio the client sends notifications/cancelled and gets no response.',
    'PROG-CANCEL-HTTP': 'On Streamable HTTP closing the stream cancels; no notification is sent.',
    'PROG-TIMEOUT': 'A timeout cancels the request; progress resets the idle clock but not the maximum.',
  },
  worlds: { 'Nothing exported yet': () => ({ exported: 0, started: 0 }) },
  tools: {
    export_rows: {
      implements: ['PROG-REPORT', 'PROG-OPTIN', 'PROG-CANCEL-STDIO', 'PROG-CANCEL-HTTP', 'PROG-TIMEOUT'],
      reportsProgress: true,
      doc: 'Exports 4 batches of rows, reporting progress after each.',
      example: {},
      run(s, a, ctx) {
        s.started++;
        for (let i = 1; i <= 4; i++) {
          s.exported = i * 250;
          // ctx.progress returns false once the request is cancelled: stop working.
          if (!ctx.progress(i, { total: 4, message: `batch ${i}`, afterMs: a.batchMs || 1000 })) return { exported: s.exported, complete: false };
        }
        return { exported: s.exported, complete: true };
      },
    },
  },
  scenes: {
    'Nothing exported yet': [
      scene('Progress reaches the user', [
        start('s1'),
        user('Export the table.'),
        progressCall('export_rows', {}, { token: 'exp-1' }),
        expect('PROG-REPORT', 'four increasing notifications, the agent got the full result',
          (s, r, ev) => ev.progress.notifications.length === 4 && ev.progress.notifications[3].progress === 4 && r.complete === true && ev.problems.length === 0),
        say('Exported 1000 rows.'),
        stop(),
      ]),
      scene('Client sent no token', [
        start('s1'),
        user('Export the table.'),
        progressCall('export_rows', {}, { token: null }),
        expect('PROG-OPTIN', 'nothing went on the wire but the request and the response, and the unsolicited progress was flagged',
          (s, r, ev) => ev.progress.optedIn === false && ev.progress.notifications.length === 0 && ev.wire.length === 2 && ev.problems.length === 1),
        say('Exported 1000 rows.'),
        stop(),
      ]),
      scene('User interrupts over stdio', [
        start('s1'),
        user('Export the table.'),
        progressCall('export_rows', {}, { transport: 'stdio', cancelAfter: 2, reason: 'User requested cancellation' }),
        expect('PROG-CANCEL-STDIO', 'notifications/cancelled named the request, no response came, the tool stopped at 500 rows',
          (s, r, ev) => ev.cancel.notification.method === 'notifications/cancelled' && ev.cancel.notification.params.requestId === ev.wire[0].msg.id
            && !ev.wire.some((w) => w.msg.result) && s.exported === 500),
        say('Stopped after 500 rows.'),
        stop(),
      ]),
      scene('User interrupts over HTTP', [
        start('s1'),
        user('Export the table.'),
        progressCall('export_rows', {}, { transport: 'http', cancelAfter: 3 }),
        expect('PROG-CANCEL-HTTP', 'the stream was closed, not a notification',
          (s, r, ev) => ev.cancel.notification === null && !ev.wire.some((w) => w.msg.method === 'notifications/cancelled')),
        say('Stopped after 750 rows.'),
        stop(),
      ]),
      scene('Idle timeout survives progress, the maximum does not', [
        start('s1'),
        user('Export the table.'),
        progressCall('export_rows', { batchMs: 2000 }, { idleMs: 3000, maxMs: 5000 }),
        expect('PROG-TIMEOUT', 'each gap is inside the idle limit, but the 5 s maximum cancelled the call',
          (s, r, ev) => ev.cancel.by === 'client' && /maximum 5000/.test(ev.cancel.reason) && ev.progress.notifications.length === 2),
        say('The export timed out after 750 rows.'),
        stop(),
      ]),
    ],
  },
});
