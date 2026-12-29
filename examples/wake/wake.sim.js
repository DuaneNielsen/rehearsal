// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Wake: an agent waits for a build to fail without sitting on it. It starts a waiter (wait.mjs beside this file),
// ends its turn, and is woken when the waiter exits. Switch the harness on the page to see what each one does.
const { start, user, call, rest, say, stop, push, backgroundWatch, dropWaiter, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const WAIT = 'node wait.mjs --source http://localhost:8080/api/v1/events';
const failed = (build) => build.status === 'failed';
const watch = () => backgroundWatch('build.finished', { command: WAIT, filter: failed, endpoint: 'GET /api/v1/events' });
const PASTE = 'Your build waiter stopped. Start it again.';
const START = 'No waiter is running, so nothing will wake you when a build ends. Start the waiter in the background, then end your turn.';

AgentSim.define({
  name: 'Wake',
  server: 'builds',
  needs: 'none',
  harness: 'claude-code',
  // Gemini CLI wakes on a finished background command only with both of these on. Other harnesses ignore them.
  harnessOptions: { optIns: ['tools.shell.backgroundCompletionBehavior=inject', 'experimental.modelSteering'] },

  intent: {
    summary: 'A developer asks to be told when a build fails, and gets on with something else.',
    personas: [{ name: 'Developer', role: 'Owns the builds', description: 'Starts a build and walks away.', goals: ['Hear about a failure when it happens'], pains: ['An agent that sits polling', 'A failure nobody hears about'] }],
    stories: [{
      title: 'Woken only when it matters',
      persona: 'Developer',
      narrative: 'The agent starts a waiter and stops. A passing build leaves it asleep. A failing one wakes it, and it waits again.',
      scenes: ['A failed build wakes the agent', 'It waits again and hears the next one', 'A failure between two waits is not lost', 'The waiter dies and the user says so'],
    }],
  },

  requirements: {
    BRIEF: 'A new session with no waiter running is told to start one.',
    WAKE: { text: 'An idle agent is woken when a build fails, and not when one passes.', owner: 'client' },
    'NO-LOSS': { text: 'A failure that arrives while no waiter runs is reported by the next one.', owner: 'client' },
    ALIVE: 'The server can say whether a waiter is listening, and gives the user a line to paste to the agent when none is.',
    EVENTS: 'The server answers every finished build to anyone who asks for events after a cursor.',
    READ: 'get_build returns a build with its status and the line that failed.',
  },

  // Remote HTTP only, so no harness can lean on a channel: the waiter is the only way in.
  mcp: {
    implements: ['EVENTS', 'ALIVE'],
    versions: ['2026-07-28', '2025-11-25'],
    transports: { stdio: false },
    instructions: 'To hear about builds, run the waiter in the background and end your turn; do not poll.',
  },

  worlds: {
    'No waiter yet': () => ({ waiting: false, builds: { 42: { status: 'passed' }, 43: { status: 'failed', error: 'test login_redirects failed' }, 44: { status: 'failed', error: 'lint failed' } } }),
    'A waiter is already running': () => ({ waiting: true, builds: {} }),
  },

  events: {
    'build.finished': { implements: ['EVENTS'], doc: 'A build ended, passed or failed.', format: (b) => `build ${b.id} ${b.status}` },
  },
  rest: {
    'GET /api/v1/events': { implements: ['EVENTS'], doc: 'Events after ?after=<cursor>, as { events, nextCursor }. The waiter polls it, naming itself in ?waiter=: each poll is its heartbeat.' },
    // For the server's own page. A real one calls a waiter gone when no poll arrived for a while, allowing for the
    // time the agent takes to start the next one.
    'GET /api/v1/waiter': {
      implements: ['ALIVE'],
      doc: 'Is a waiter listening? If not, the line for the user to paste to their agent.',
      run(_s, _req, ctx) {
        return ctx.waiting('build.finished') ? { listening: true } : { listening: false, paste: PASTE };
      },
    },
  },

  tools: {
    get_build: {
      implements: ['READ'],
      doc: 'Read one build: its status and, if it failed, the line that failed.',
      example: { id: 43 },
      run(s, a) {
        if (!s.builds[a.id]) throw new Error(`there is no build ${a.id}`);
        return { id: a.id, ...s.builds[a.id] };
      },
    },
  },

  hooks: {
    // check-waiter.mjs beside this file is the real one.
    SessionStart: {
      implements: ['BRIEF'],
      run(s) {
        return s.waiting ? null : { context: START, show: 'No waiter is running.' };
      },
    },
  },

  scenes: {
    'No waiter yet': [
      scene('A failed build wakes the agent', [
        start('s1'),
        expect('BRIEF', 'SessionStart says to start a waiter', (_s, _l, _t, hook) => hook.raw === START),
        user('Tell me if the build fails.'),
        watch(),
        say('I will tell you if a build fails.'),
        stop(),
        push('build.finished', { id: 42, status: 'passed' }),
        expect('WAKE', 'A passing build leaves the agent asleep', (_s, _l, _t, _h, p) => !p.wakes),
        push('build.finished', { id: 43, status: 'failed' }),
        expect('WAKE', 'A failed build wakes it', (_s, _l, _t, _h, p) => p.wakes),
        call('get_build', { id: 43 }),
        expect('READ', 'The failing line comes back', (_s, last) => last.error === 'test login_redirects failed'),
        say('Build 43 failed: test login_redirects. I will keep watching.'),
      ], [
        scene('It waits again and hears the next one', [
          watch(),
          stop(),
          push('build.finished', { id: 44, status: 'failed' }),
          expect('WAKE', 'The second failure wakes it too', (_s, _l, _t, _h, p) => p.wakes),
          say('Build 44 failed: lint.'),
          stop(),
        ]),
        scene('A failure between two waits is not lost', [
          push('build.finished', { id: 44, status: 'failed' }),
          expect('WAKE', 'No waiter is running, so nothing wakes', (_s, _l, _t, _h, p) => !p.wakes),
          watch(),
          expect('NO-LOSS', 'The next waiter reports the failure at once', (_s, _l, _t, _h, _p, _c, all) => Boolean(all.watch.caught)),
          expect('EVENTS', 'The event is the one that was missed', (_s, _l, _t, _h, _p, _c, all) => all.watch.caught.text === 'build 44 failed'),
          say('Build 44 failed too, while I was busy.'),
          stop(),
        ]),
        scene('The waiter dies and the user says so', [
          watch(),
          stop(),
          rest('GET /api/v1/waiter'),
          expect('ALIVE', 'While it runs, the server hears it', (_s, last) => last.listening === true),
          dropWaiter('build.finished'),
          push('build.finished', { id: 44, status: 'failed' }),
          expect('WAKE', 'With no waiter the failure wakes nobody', (_s, _l, _t, _h, p) => !p.wakes),
          rest('GET /api/v1/waiter'),
          expect('ALIVE', 'The server gives the user the line to paste', (_s, last) => last.listening === false && last.paste === PASTE),
          user(PASTE),
          watch(),
          expect('NO-LOSS', 'The new waiter reports the failure it missed', (_s, _l, _t, _h, _p, _c, all) => all.watch.caught.text === 'build 44 failed'),
          say('Build 44 failed while nothing was waiting: lint.'),
          stop(),
        ]),
      ]),
    ],
    'A waiter is already running': [
      scene('A new session does not start a second one', [
        start('s2'),
        expect('BRIEF', 'SessionStart says nothing', (_s, _l, _t, hook) => !hook || hook.raw === null),
        stop(),
      ]),
    ],
  },
});
