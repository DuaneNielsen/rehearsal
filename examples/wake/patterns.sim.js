// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Three ways to get an agent into a waiting loop with wait.mjs, one world each. "rehearsal test" runs them with a real
// agent and the real scripts: patterns.tests.mjs beside this file sets that up.
//
//   pattern                  who starts the loop                  strength
//   1. prompt                the user's words                     weak: it lasts as long as the agent remembers
//   2. session-start nudge   a SessionStart hook                  medium: started without being asked, once a session
//   3. stop-hook loop        a Stop hook, at the end of a turn    strong: a turn cannot end without a waiter
const { start, user, call, rest, say, stop, push, backgroundWatch, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const WAIT = 'node wait.mjs --source events.log';
const watch = () => backgroundWatch('build.finished', { command: WAIT });
const NUDGE = `No waiter is running, so nothing will wake you when a build ends. Start ${WAIT} in the background, then end your turn. When it exits, handle the event and start it again.`;
const ONCE = 'Watch for failed builds: run node wait.mjs --source events.log in the background and end your turn. It exits with one line when something happens. Each time a build fails, look it up, tell me what broke, and start the waiter again, every time, until a line says the watch is closed.';
const TELL = 'From here on, tell me what broke each time a build fails, until the watch is closed.';

// The same two failures and the same ending, however the loop began.
const failure = (id, error) => [
  push('build.finished', { id, status: 'failed' }),
  expect('LOOP', `The failure of build ${id} wakes the agent`, (_s, _l, _t, _h, p) => p.wakes),
  call('get_build', { id }),
  expect('READ', 'The failing line comes back', (_s, last) => last.error === error),
  say(`Build ${id} failed: ${error}.`),
];
const closing = () => [
  rest('POST /api/v1/watch/close', {}, { actor: 'ops' }),
  push('build.finished', { closed: true }),
  expect('EVENTS', 'The end of the watch is reported too', (_s, _l, _t, _h, p) => p.wakes),
  say('The watch is closed, so I am not waiting any more.'),
  stop(),
];
// Without a hook the agent starts the next waiter by itself; with the Stop hook it is sent back to do it.
const again = () => [watch(), stop()];
const sentBack = () => [
  stop(),
  expect('LOOP', 'The turn cannot end without a waiter', (_s, _l, _t, hook) => hook.raw === NUDGE),
  watch(),
  stop(),
];

AgentSim.define({
  name: 'Wake patterns',
  server: 'builds',
  harness: 'claude-code',
  harnessOptions: { optIns: ['tools.shell.backgroundCompletionBehavior=inject', 'experimental.modelSteering'] },

  intent: {
    summary: 'A developer wants to hear about every failed build, not only the first.',
    personas: [{ name: 'Developer', role: 'Owns the builds', description: 'Starts builds and walks away.', goals: ['Hear about each failure'], pains: ['An agent that stops listening after one'] }],
    stories: [{
      title: 'It keeps listening',
      persona: 'Developer',
      narrative: 'However the waiting starts, the agent handles a failure and waits again.',
      scenes: ['Pattern 1: the prompt asks for it', 'Pattern 2: the session-start hook asks for it', 'Pattern 3: the stop hook keeps it going'],
    }],
  },

  requirements: {
    LOOP: { text: 'After handling one failure the agent is waiting again and hears the next.', owner: 'client' },
    ASK: 'With no waiter running, the server\'s hook tells the agent to start one.',
    EVENTS: 'The server reports each finished build, and says when the watch is closed.',
    READ: 'get_build returns a build with its status and the line that failed.',
  },

  mcp: {
    implements: ['EVENTS'],
    transports: { stdio: false },
    instructions: 'When an event says a build finished, look the build up with get_build and report what failed.',
  },

  worlds: {
    'Prompt only': () => ({ hook: null, closed: false }),
    'Session-start hook': () => ({ hook: 'SessionStart', closed: false }),
    'Stop hook': () => ({ hook: 'Stop', closed: false }),
  },

  events: {
    'build.finished': { implements: ['EVENTS'], doc: 'A build ended, or the watch did.', format: (b) => (b.closed ? 'watch closed: do not start the waiter again' : `build ${b.id} ${b.status}`) },
  },
  rest: {
    'POST /api/v1/watch/close': { implements: ['EVENTS'], doc: 'Stop watching.', run(s) { s.closed = true; return { closed: true }; } },
  },

  tools: {
    get_build: {
      implements: ['READ'],
      doc: 'Read one build: its status and, if it failed, the line that failed.',
      example: { id: 43 },
      run(_s, a) {
        const builds = { 42: { status: 'passed' }, 43: { status: 'failed', error: 'test login_redirects failed' }, 44: { status: 'failed', error: 'lint failed' } };
        if (!builds[a.id]) throw new Error(`there is no build ${a.id}`);
        return { id: a.id, ...builds[a.id] };
      },
    },
  },

  // check-waiter.mjs beside this file is the real one, and what "rehearsal test" runs.
  hooks: {
    SessionStart: { implements: ['ASK'], run: (s) => (s.hook === 'SessionStart' ? { context: NUDGE, show: 'No waiter is running.' } : null) },
    Stop: { implements: ['ASK'], run: (s, ctx) => (s.hook === 'Stop' && !s.closed && !ctx.waiting() ? { block: NUDGE } : null) },
  },

  scenes: {
    'Prompt only': [
      scene('Pattern 1: the prompt asks for it', [
        start('p1'),
        user(ONCE),
        watch(),
        say('Waiting.'),
        stop(),
        ...failure(43, 'test login_redirects failed'), ...again(),
        ...failure(44, 'lint failed'), ...again(),
        ...closing(),
      ], [], { needs: { 'pattern-prompt': 'wait.mjs and an events file that gets one failure for each new waiter; no hooks' } }),
    ],
    'Session-start hook': [
      scene('Pattern 2: the session-start hook asks for it', [
        start('p2'),
        expect('ASK', 'SessionStart says to start a waiter', (_s, _l, _t, hook) => hook.raw === NUDGE),
        user(TELL),
        watch(),
        say('Waiting.'),
        stop(),
        ...failure(43, 'test login_redirects failed'), ...again(),
        ...failure(44, 'lint failed'), ...again(),
        ...closing(),
      ], [], { needs: { 'pattern-session-start': 'the same, with check-waiter.mjs as a SessionStart hook' } }),
    ],
    'Stop hook': [
      scene('Pattern 3: the stop hook keeps it going', [
        start('p3'),
        user('What happened to build 42?'),
        call('get_build', { id: 42 }),
        say('Build 42 passed.'),
        ...sentBack(),
        ...failure(43, 'test login_redirects failed'), ...sentBack(),
        ...failure(44, 'lint failed'), ...sentBack(),
        ...closing(),
      ], [], { needs: { 'pattern-stop': 'the same, with check-waiter.mjs as a Stop hook' } }),
    ],
  },
});
