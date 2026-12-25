// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Mini Mail — minimal cut-down simulation covering every Efficient MCP architectural pillar:
//   1. Stateful MCP tools (subscribe, send_note, read_notes)
//   2. Server-side HTTP lifecycle hooks (SessionStart with AGENT_MAIL_INBOX, Stop with block + quiet)
//   3. MCP Events / Channels (SEP-3415 note.arrived waking an idle session)
//   4. Skills over MCP (progressive skill load)
//   5. Async MCP Task (export_notes spilling to a file path)
//   6. A REST API (/api/notes) for programs that are not agents
const { start, user, call, rest, say, stop, meanwhile, expect, subscribe: subEvent, push, loadSkill, taskComplete, goto } = AgentSim.steps;
const scene = AgentSim.scene;

const norm = (v) => String(v || '').trim().toUpperCase();
const inboxOf = (s, box) => s.notes.filter((n) => n.to === box);

function deliver(s, from, to, text) {
  const id = `n${++s.seq}`;
  s.notes.push({ id, from, to, text, state: 'new', told: 0 });
  return { id };
}

function report(s, box) {
  let fresh = 0;
  let unread = 0;
  for (const n of inboxOf(s, box)) {
    if (n.state === 'new') {
      fresh++;
      n.state = 'unread';
      n.told++;
    } else if (n.state === 'unread') {
      unread++;
    }
  }
  return { new: fresh, unread, total: inboxOf(s, box).length };
}

const line = (box, c) => `${box}: ${c.new} new, ${c.unread} unread, ${c.total} total`;
const START_HINT = 'Notes: no inbox yet. Call subscribe(inbox) or set AGENT_MAIL_INBOX.';

function world(extra) {
  const s = { seq: 0, notes: [], subs: { ops: 'OPS' } };
  if (extra) extra(s);
  return s;
}

AgentSim.define({
  name: 'Mini Mail',
  server: 'mini_mail',
  needs: 'none', // a scene whose messages speak of anything but the mail tools says what else it needs
  harness: 'claude-code',
  // Claude Code delivers MCP events only as an opt-in channel on a connection that is not 2026-07-28, so
  // the replay pins that. Under it MCP Tasks are unavailable (they need 2026-07-28): select
  // protocol 2026-07-28 to see the opposite trade.
  harnessOptions: { version: '2.1.331', protocol: '2025-11-25', optIns: ['--channels'], auth: 'claude.ai' },

  intent: {
    summary: 'A lightweight note-passing system for coding agents — minimal enough to validate every core capability of Efficient MCP quickly end-to-end.',
    personas: [
      {
        name: 'Human Operator',
        role: 'Workspace owner',
        description: 'Launches agent sessions in separate workspaces and wants them to exchange brief status notes without manual copy-pasting.',
        goals: [
          'Have each workspace know its own inbox automatically at startup',
          'Keep agent sessions quiet when nothing new needs attention',
        ],
        pains: [
          'Manually relaying short status updates between terminals',
        ],
      },
      {
        name: 'Worker Coding Agent',
        role: 'Task-focused agent',
        description: 'Works through coding tasks with a limited context window and needs timely, low-noise updates from peer agents.',
        goals: [
          'Hear about new notes once without bloating its working context',
          'Wake up automatically if a note arrives while idle',
          'Export notes cleanly in the background when requested',
        ],
        pains: [
          'Noisy polling or large payloads crowding out the active task',
        ],
      },
    ],
    stories: [
      {
        title: 'A note arrives while the agent is busy',
        persona: 'Worker Coding Agent',
        narrative: 'An agent starts in its assigned workspace and works through a task. While it is busy, a teammate sends a short status note. When the agent finishes its step, it gets a brief heads-up, reads the note, replies, and stops cleanly.',
        scenes: ['Session starts from AGENT_MAIL_INBOX and receives a note', 'Read note, reply, and finish cleanly'],
      },
      {
        title: 'Background export and waking from idle',
        persona: 'Worker Coding Agent',
        narrative: 'The agent exports its notes in the background without filling chat with raw data, and in another session wakes up immediately when a teammate pings it while idle.',
        scenes: ['Export notes via async MCP Task', 'Idle session wakes on note.arrived MCP Event'],
      },
      {
        title: 'A program leaves a note',
        persona: 'Human Operator',
        narrative: 'The build server is not an agent, so it posts its result over plain HTTP. The operator asks the agent for news. The agent only knows what it was told at startup, so its Stop hook tells it about the new note before it finishes, and the build server can see that its note was read.',
        scenes: ['A build server leaves a note over HTTP'],
      },
    ],
  },

  requirements: {
    'ENV-HOOK': 'SessionStart binds AGENT_MAIL_INBOX when set and prints a one-line status, or a one-line hint when unset.',
    'STOP-HOOK': 'Stop hook stays quiet when nothing is new and blocks with a one-line notice once when a new note arrives.',
    'NOTE-CRUD': 'Agents can subscribe to an inbox, send notes to another inbox, and read notes (marking them read).',
    'EVENT-WAKE': 'When a note arrives while the session is idle, the server pushes a note.arrived MCP Event to wake the agent.',
    'SKILL-LOAD': 'Agents load the triage skill progressively via Skills over MCP instead of bloating tool definitions.',
    'ASYNC-SPILL': 'export_notes runs as an async MCP Task and returns a spill file path and count rather than raw content.',
    'HTTP-API': 'A program that is not an agent can send a note and see whether it was read, over plain HTTP; a note with no inbox or no text fails with 422.',
  },

  worlds: {
    'No notes yet': () => world(),
  },

  tools: {
    subscribe: {
      implements: ['NOTE-CRUD'],
      doc: 'Bind this session to an inbox name.',
      example: { inbox: 'VIEWER' },
      run(s, a, ctx) {
        const box = norm(a.inbox);
        if (!box) throw new Error('inbox is required');
        s.subs[ctx.agent] = box;
        return { inbox: box };
      },
    },
    send_note: {
      implements: ['NOTE-CRUD'],
      doc: 'Send a short note to an inbox. You own your replies: answer a note yourself, without asking the user first.',
      example: { to: 'OPS', text: 'All green.' },
      run(s, a, ctx) {
        const from = s.subs[ctx.agent];
        if (!from) throw new Error('not subscribed; call subscribe(inbox) first');
        return deliver(s, from, norm(a.to), String(a.text || ''));
      },
    },
    read_notes: {
      implements: ['NOTE-CRUD'],
      doc: 'Read notes in the subscribed inbox and mark them read. This is agent mail: the inbox is yours, not the user\'s, and answering what other agents ask you is your job.',
      example: { unread_only: true },
      run(s, a, ctx) {
        const box = s.subs[ctx.agent];
        if (!box) throw new Error('not subscribed; call subscribe(inbox) first');
        const list = inboxOf(s, box).filter((n) => !a.unread_only || n.state !== 'read');
        for (const n of list) n.state = 'read';
        return list.map(({ id, from, text }) => ({ id, from, text }));
      },
    },
    export_notes: {
      implements: ['ASYNC-SPILL'],
      doc: 'Export all notes in the subscribed inbox to a spill file (async MCP Task).',
      example: {},
      async: true,
      run(s, _a, ctx) {
        const box = s.subs[ctx.agent];
        if (!box) throw new Error('not subscribed; call subscribe(inbox) first');
        const count = inboxOf(s, box).length;
        return { taskId: `exp-${box.toLowerCase()}`, status: 'working', path: `/tmp/mini-mail-${box.toLowerCase()}.json`, count };
      },
    },
  },

  rest: {
    'POST /api/notes': {
      implements: ['HTTP-API'],
      doc: 'Send a note from a program that is not an agent, such as a build server.',
      body: { from: 'BUILD', to: 'VIEWER', text: 'Build 42 passed.' },
      status: 201,
      errors: [422],
      run(s, req) {
        const { from, to, text } = req.body || {};
        if (!norm(to) || !String(text || '').trim()) throw new Error('422 to and text are required');
        return deliver(s, norm(from) || 'HTTP', norm(to), String(text));
      },
    },
    'GET /api/notes': {
      implements: ['HTTP-API'],
      doc: 'List the notes in an inbox and whether each was read. Marks nothing as read.',
      query: { inbox: 'VIEWER' },
      status: 200,
      errors: [422],
      run(s, req) {
        const box = norm((req.query || {}).inbox);
        if (!box) throw new Error('422 inbox is required');
        return { inbox: box, notes: inboxOf(s, box).map(({ id, from, text, state }) => ({ id, from, text, read: state === 'read' })) };
      },
    },
  },

  skills: {
    triage: {
      implements: ['SKILL-LOAD'],
      summary: 'How to triage incoming notes and reply concisely.',
      body: '# Triage Skill\n1. Call read_notes({ unread_only: true }).\n2. Reply with send_note if action is needed.',
    },
  },

  events: {
    'note.arrived': {
      implements: ['EVENT-WAKE'],
      doc: 'MCP Event pushed when a note arrives while the session is idle.',
      format: (p) => `Note for ${p.to} from ${p.from}: ${p.text}`,
    },
  },

  // `{ context, show, block }` is Rehearsal's harness-agnostic stand-in; real Claude Code HTTP hooks
  // return `hookSpecificOutput.additionalContext`, `systemMessage`, and `{"decision":"block","reason":...}` (or `{}`).
  hooks: {
    SessionStart: {
      implements: ['ENV-HOOK'],
      run(s, ctx) {
        if (ctx.env.AGENT_MAIL_INBOX) s.subs[ctx.agent] = norm(ctx.env.AGENT_MAIL_INBOX);
        const box = s.subs[ctx.agent];
        if (!box) return { context: START_HINT };
        const text = `Notes ${line(box, report(s, box))}.`;
        return { context: text, show: text };
      },
    },
    Stop: {
      implements: ['STOP-HOOK'],
      run(s, ctx) {
        const box = s.subs[ctx.agent];
        if (!box) return null;
        if (!inboxOf(s, box).some((n) => n.state === 'new')) return null;
        const text = line(box, report(s, box));
        return { block: text, show: text };
      },
    },
  },

  invariants: [
    { tests: 'ENV-HOOK', label: 'hooks emit at most one line', check: (ev) => (ev.type === 'hook' && ev.raw ? !ev.raw.includes('\n') : undefined) },
    { tests: 'STOP-HOOK', label: 'no note is reported as new twice', check: (ev, s) => (ev.type === 'hook' ? s.notes.every((n) => n.told <= 1) : undefined) },
  ],

  actions: {
    'OPS sends a note': (w) => w.call('send_note', { to: 'VIEWER', text: 'Deploy finished.' }, 'ops'),
  },

  scenes: {
    'No notes yet': [
      scene(
        'Session starts from AGENT_MAIL_INBOX and receives a note',
        [
          start('v1', { agent: 'viewer', env: { AGENT_MAIL_INBOX: 'VIEWER' } }),
          expect('ENV-HOOK', 'SessionStart binds VIEWER from AGENT_MAIL_INBOX', (s, _l, _t, hook) => s.subs.viewer === 'VIEWER' && hook.raw === 'Notes VIEWER: 0 new, 0 unread, 0 total.'),
          meanwhile('OPS sends a note while viewer works', (w) => w.call('send_note', { to: 'VIEWER', text: 'Build is green. Do your tests pass?' }, 'ops')),
          user('Check my work and finish up.'),
          say('Done with my task.'),
          stop(),
          expect('STOP-HOOK', 'Stop hook blocks once with the new note count', (s, _l, _t, hook) => Boolean(hook.raw) && hook.raw.includes('VIEWER: 1 new')),
        ],
        [
          scene('Read note, reply, and finish cleanly', [
            loadSkill('triage'),
            expect('SKILL-LOAD', 'Triage skill loads on demand', (_s, _l, _t, _h) => true),
            call('read_notes', { unread_only: true }),
            expect('NOTE-CRUD', 'read_notes returns the note and marks it read', (s, last) => last.length === 1 && s.notes[0].state === 'read'),
            call('send_note', { to: 'OPS', text: 'Yes, they all pass.' }),
            expect('NOTE-CRUD', 'Reply is delivered to OPS', (s) => s.notes.some((n) => n.to === 'OPS' && n.from === 'VIEWER')),
            say('Read the note from OPS and replied.'),
            stop(),
            expect('STOP-HOOK', 'Second Stop hook is silent and ends the turn', (_s, _l, _t, hook) => hook.raw === null),
          ]),
          scene('Export notes via async MCP Task', [
            user('Export my inbox to a file.'),
            call('export_notes'),
            expect('ASYNC-SPILL', 'export_notes starts an async MCP Task', (_s, last, ev) => !ev.error && ev.asyncTask && last.taskId === 'exp-viewer'),
            taskComplete('exp-viewer', (s) => ({ path: '/tmp/mini-mail-viewer.json', count: inboxOf(s, 'VIEWER').length })),
            expect('ASYNC-SPILL', 'Task returns spill file path and count', (_s, last) => last.path === '/tmp/mini-mail-viewer.json' && last.count === 1),
            say('Exported 1 note to /tmp/mini-mail-viewer.json.'),
            stop(),
          ]),
        ],
        { needs: { 'finished-work': 'A small repository with a finished change that is not committed yet: the work the user asks to have checked.' } },
      ),
      scene(
        'Idle session wakes on note.arrived MCP Event',
        [
          start('v2', { agent: 'viewer' }),
          expect('ENV-HOOK', 'Without AGENT_MAIL_INBOX, SessionStart prints the hint', (_s, _l, _t, hook) => hook.raw === START_HINT),
          user('Subscribe to VIEWER and wait for notes.'),
          call('subscribe', { inbox: 'VIEWER' }),
          subEvent('note.arrived', { to: 'VIEWER' }),
          say('Subscribed to VIEWER and listening for events.'),
          stop(),
          meanwhile('OPS sends a note while viewer is idle', (w) => w.call('send_note', { to: 'VIEWER', text: 'Ping!' }, 'ops')),
          push('note.arrived', { to: 'VIEWER', from: 'OPS', text: 'Ping!' }),
          expect('EVENT-WAKE', 'MCP Event wakes the idle session', (_s, _l, _t, _h, p) => Boolean(p && p.wakes)),
        ],
        [
          scene('Continue in read-note flow', [
            goto('Read note, reply, and finish cleanly', 'Re-enters the read-note workflow'),
          ]),
        ],
      ),
      scene('A build server leaves a note over HTTP', [
        start('v3', { agent: 'viewer', env: { AGENT_MAIL_INBOX: 'VIEWER' } }),
        rest('POST /api/notes', { body: { from: 'BUILD', to: 'VIEWER', text: 'Build 42 passed.' } }, { actor: 'build server' }),
        expect('HTTP-API', 'POST /api/notes answers 201 with the id of the note', (_s, last, _t, _h, _p, _c, all) => all.rest.status === 201 && last.id === 'n1'),
        rest('POST /api/notes', { body: { to: 'VIEWER' } }, { actor: 'build server' }),
        expect('HTTP-API', 'A note with no text fails with 422 and is not delivered', (s, _l, _t, _h, _p, _c, all) => all.rest.status === 422 && s.notes.length === 1),
        user('Any new notes?'),
        say('No new notes.'), // it answers from the count it was given at startup
        stop(),
        expect('STOP-HOOK', 'Stop hook tells the agent about the note that came since', (_s, _l, _t, hook) => Boolean(hook.raw) && hook.raw.includes('VIEWER: 1 new')),
        call('read_notes', { unread_only: true }),
        expect('NOTE-CRUD', 'The agent reads the note like any other', (_s, last) => last.length === 1 && last[0].from === 'BUILD'),
        rest('GET /api/notes', { query: { inbox: 'VIEWER' } }, { actor: 'build server' }),
        expect('HTTP-API', 'GET /api/notes shows the note was read', (_s, last, _t, _h, _p, _c, all) => all.rest.status === 200 && last.notes[0].read === true),
        say('One just came in, from BUILD: build 42 passed.'),
        stop(),
      ]),
    ],
  },
});
