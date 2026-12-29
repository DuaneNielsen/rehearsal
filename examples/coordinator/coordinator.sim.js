// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// A coordinator and its workers: the user asks one agent for several unrelated things; it coordinates, and starts one worker for each, in a
// context of its own. The server (server.mjs) holds the state, so a worker can be lost and another carries on.
// The tools below answer as server.mjs does, and the skill is skills/coordinator/SKILL.md word for word; a test compares them.
const { start, user, say, stop, call, loadSkill, startWorker, workerCall, workerReport, messageWorker, loseWorker, backgroundWatch, push, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const STEPS = [
  { key: 'theme', turn: 'worker', task: 'Decide what the exhibit is about. Result: one sentence.' },
  { key: 'objects', turn: 'worker', task: 'Choose three objects to show. Result: their names, separated by commas.' },
  { key: 'room', turn: 'owner', question: 'Which room should it be in: the Great Hall or the Attic?' },
  { key: 'label', turn: 'worker', task: 'Write the text for the wall. Result: two sentences that name the room and one of the objects.' },
];
const stepOf = (x) => STEPS.find((s) => !(s.key in x.done)) || null;
const row = (x) => {
  const s = stepOf(x);
  return { exhibit_id: x.id, title: x.title, state: !s ? 'finished' : s.turn === 'owner' ? 'waiting for the owner' : 'work to do', worker: x.worker, ...(s && s.turn === 'owner' ? { question: s.question } : {}) };
};
const taskOf = (x) => {
  const s = stepOf(x);
  if (!s) return { ...row(x), next: 'Nothing: the exhibit is finished. Report that and stop.' };
  if (s.turn === 'owner') return { ...row(x), next: 'The owner has to answer the question. Report it, word for word, and stop.' };
  return { ...row(x), so_far: { ...x.done }, step: s.key, task: s.task, next: 'Do the task, then call finish_step.' };
};
const find = (s, id) => {
  const x = s.exhibits.find((e) => e.id === id);
  if (!x) throw new Error(`There is no exhibit "${id}". list_exhibits shows them all.`);
  return x;
};

const brief = (id, name = `worker-${id}`, extra = '') => `You are ${name}. Your one job is exhibit ${id}. Call take_exhibit with exhibit_id "${id}" and worker "${name}". Do the task it gives, hand it in with finish_step, and go on with the next task it answers with. When it says to stop, stop, and report the state and any question word for word. Do not answer the owner's question yourself, do not work on another exhibit, and do not start workers of your own.${extra}`;
const GONE = ' The worker before you is gone: pass replace: true.';
const ASKS = (id) => `${id} is waiting for the owner: "Which room should it be in: the Great Hall or the Attic?"`;
const take = (id, name = `worker-${id}`, more = {}) => workerCall(name, 'take_exhibit', { exhibit_id: id, worker: name, ...more });
const hand = (id, result, name = `worker-${id}`) => workerCall(name, 'finish_step', { exhibit_id: id, worker: name, result });
const at = (s, id) => s.exhibits.find((x) => x.id === id);
// Every call a worker made was about the one exhibit it was started for.
const own = (id) => (s) => s.log.filter((l) => l.worker.startsWith(`worker-${id}`)).every((l) => l.id === id);

// In an app that does not wake the coordinator when a worker reports (Codex), a stop hook sees to it that a waiter does. README.md
// has the real one: ../wake/check-waiter.mjs with server.mjs --under-way.
const WAIT = 'node wait.mjs --source exhibits.jsonl.events';
const NUDGE = `No waiter is running, so nothing will wake you when an event arrives. Start ${WAIT} in the background, then end your turn.`;
const underWay = (s) => s.exhibits.some((x) => (stepOf(x) || {}).turn === 'worker');

// What the tools take, as server.mjs says it.
const str = (description) => ({ type: 'string', description });
const ID = str('The exhibit, such as EX-1.');
const WORKER = str('Your own name, the one you were started with. Use the same one every time.');
const takes = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });

AgentSim.define({
  name: 'Coordinator',
  server: 'exhibits',
  harness: 'claude-code',
  // Gemini CLI: without these two a background command that ends does not wake the agent.
  harnessOptions: { optIns: ['tools.shell.backgroundCompletionBehavior=inject', 'experimental.modelSteering'] },

  intent: {
    summary: 'The user asks one agent for several unrelated things. It coordinates: one worker for each, each in a context of its own, while the coordinator stays free to talk.',
    personas: [
      { name: 'Curator', role: 'Owner of the exhibits', description: 'Plans several exhibits at once and answers what only a person can decide.', goals: ['Ask for things as they come to mind', 'Answer each question once'], pains: ['One long conversation where the topics run into each other'] },
      { name: 'Coordinator', role: 'The agent the curator talks to', description: 'Starts one worker for each exhibit and passes questions and answers on.', goals: ['Stay free for the curator'], pains: ['A context full of everybody\'s work'] },
    ],
    stories: [
      { title: 'Several things at once', persona: 'Curator', narrative: 'The curator asks for two exhibits, thinks of a third while they are under way, and answers a question about one.', scenes: ['One worker for each exhibit', 'A third exhibit while two are under way', 'The answer goes to the worker that asked'] },
      { title: 'A worker is lost', persona: 'Coordinator', narrative: 'A worker dies, or the whole session is closed. A new worker carries on where the last one stopped.', scenes: ['A worker is lost and another carries on', 'A new session carries on'] },
    ],
  },

  needs: 'none',

  requirements: {
    SEPARATE: 'Each exhibit is worked by one worker that works on nothing else, and the coordinator\'s context gets only its report.',
    'ID-FIRST': 'An exhibit exists on the server before its worker starts, and asking for the same one twice makes one.',
    HELD: 'One worker holds an exhibit; another is refused unless it says that it replaces a lost one.',
    'ONE-TASK': 'The server answers a worker with the one thing to do next, so an id is all a worker needs to start.',
    OWNER: 'The room is the owner\'s to choose: a worker stops there, and the answer reaches the exhibit through the coordinator.',
    RESUME: 'What a worker handed in is on the server, so a new worker carries on where the last one stopped.',
    STATUS: 'The coordinator can say how every exhibit stands without having seen any of the work.',
    AWAKE: 'While a worker is under way the coordinator cannot end its turn without a waiter, and the waiter hears each question and each finished exhibit.',
  },

  worlds: {
    'No exhibits yet': () => ({ exhibits: [], log: [] }),
    'Nothing wakes the coordinator by itself': () => ({ exhibits: [], log: [], guard: true }),
    'Two exhibits left half done': () => ({
      exhibits: [
        { id: 'EX-1', title: 'Tide clocks', done: { theme: 'Clocks that follow the sea instead of the sun.' }, worker: 'worker-EX-1' },
        { id: 'EX-2', title: 'Message kites', done: { theme: 'Kites that carried news where no road went.' }, worker: 'worker-EX-2' },
      ],
      log: [],
    }),
  },

  skills: {
    coordinator: {
      implements: ['SEPARATE'],
      delivery: 'plugin',
      summary: "Coordinate a team of workers on exhibits. Use when the person wants more than one exhibit planned, adds another while some are under way, answers a question about one, or asks how they are going.",
      body: `# Coordinating exhibits

You are the coordinator. You talk to the person and start one worker (a subagent) for each exhibit. You do no exhibit's work
yourself: each has its own context, and yours stays free for the person. This skill is the person's request to use
subagents.

## Starting
1. Call \`list_exhibits\`. Use one that exists already; otherwise call \`create_exhibit\`. Every exhibit has an id before
   its worker starts.
2. Start one worker for each exhibit, in the background, at most three at a time. Start the next when one finishes.
   Give the worker a fresh context (not a copy of yours), access to the exhibits tools, and exactly this brief:

   > You are worker-EX-1. Your one job is exhibit EX-1. Call take_exhibit with exhibit_id "EX-1" and worker
   > "worker-EX-1". Do the task it gives, hand it in with finish_step, and go on with the next task it answers with.
   > When it says to stop, stop, and report the state and any question word for word. Do not answer the owner's question
   > yourself, do not work on another exhibit, and do not start workers of your own.

3. Tell the person which exhibits are under way, in a line each. Do not wait for the workers if your app tells you when
   one finishes; carry on with the person. Codex does not: there a hook starts a waiter when your turn ends,
   and it sends you a message when a worker has a question or is done. Read the lines it names and act on them, or end your
   turn without a word if the person knows already. If the hook asks you to start the waiter, do it exactly as it says.

## While they work
- **Another exhibit:** a new worker, by the same steps. Never give a worker a second exhibit.
- **Something about an exhibit that is under way:** message the worker that has it.
- **A worker reports a question:** ask the person, naming the exhibit. When they answer, call \`answer_question\`, then
  message the worker that asked: "The owner has answered. Call take_exhibit again and carry on." Do both for each answer
  as it comes, also while another exhibit still waits for one. Never answer for the person.
- **Messaging a worker** reaches the subagent that exists, by the id you got when you started it, and it knows what it did
  before: \`SendMessage\` in Claude Code (look the tool up if you do not see it), \`send_message\` in Antigravity,
  \`followup_task\` in Codex (\`send_input\` if you have that instead; Codex's own \`send_message\` does not restart a worker
  that has stopped). Do not start a new worker for this, even when the first one has stopped.
- **How is it going:** call \`list_exhibits\` and say what it shows.

## When a worker is gone
If a worker failed, was stopped, or cannot be messaged, nothing is lost: what it handed in is on the server. Start a new
worker with the same brief, named worker-EX-1-b, and add: "The worker before you is gone: pass replace: true." The same
goes for exhibits left unfinished by an earlier session.

## Finishing
When a worker reports that its exhibit is finished, call \`list_exhibits\` before you tell the person: it is finished when that
says so, not when the worker does. Tell them as each one finishes.`,
    },
  },

  tools: {
    list_exhibits: {
      implements: ['STATUS'],
      doc: 'Every exhibit, its state, and which worker holds it.',
      inputSchema: takes({}),
      example: {},
      run: (s) => ({ exhibits: s.exhibits.map(row) }),
    },
    create_exhibit: {
      implements: ['ID-FIRST'],
      doc: 'Create an exhibit and get its id. A title that exists already answers with that exhibit.',
      inputSchema: takes({ title: str('What the exhibit is about, in a few words.') }),
      example: { title: 'Tide clocks' },
      run(s, { title }) {
        const same = s.exhibits.find((x) => x.title.toLowerCase() === title.trim().toLowerCase());
        if (same) return { ...row(same), note: 'It existed already; nothing was created.' };
        const x = { id: `EX-${s.exhibits.length + 1}`, title: title.trim(), done: {}, worker: null };
        s.exhibits.push(x);
        return row(x);
      },
    },
    take_exhibit: {
      implements: ['HELD', 'ONE-TASK', 'RESUME'],
      doc: 'For the worker: hold one exhibit and get the task to do now. Also how to carry on after a stop.',
      inputSchema: takes({ exhibit_id: ID, worker: WORKER, replace: { type: 'boolean', description: 'Take it over from a worker that is gone.' } }, ['exhibit_id', 'worker']),
      example: { exhibit_id: 'EX-1', worker: 'worker-EX-1' },
      run(s, { exhibit_id, worker, replace }) {
        const x = find(s, exhibit_id);
        if (x.worker && x.worker !== worker && !replace) throw new Error(`${x.id} is held by ${x.worker}. If that worker is gone, call again with replace: true.`);
        x.worker = worker;
        s.log.push({ id: x.id, worker });
        return taskOf(x);
      },
    },
    finish_step: {
      implements: ['ONE-TASK', 'OWNER'],
      doc: 'For the worker: hand in the result of the task and get the next one.',
      inputSchema: takes({ exhibit_id: ID, worker: WORKER, result: str('What the task asked for.') }),
      example: { exhibit_id: 'EX-1', worker: 'worker-EX-1', result: 'Clocks that follow the sea.' },
      run(s, { exhibit_id, worker, result }) {
        const x = find(s, exhibit_id);
        if (x.worker !== worker) throw new Error(x.worker ? `${x.id} is held by ${x.worker}, not ${worker}. Stop working on it.` : 'Call take_exhibit first.');
        const step = stepOf(x);
        if (!step) throw new Error(`${x.id} is finished already.`);
        if (step.turn === 'owner') throw new Error(`This step is the owner's: ${step.question} Report the question and stop.`);
        x.done[step.key] = result;
        s.log.push({ id: x.id, worker });
        return taskOf(x);
      },
    },
    answer_question: {
      implements: ['OWNER'],
      doc: "Record the owner's answer to the question an exhibit is waiting on. Only with an answer the owner gave.",
      inputSchema: takes({ exhibit_id: ID, answer: str("The owner's answer.") }),
      example: { exhibit_id: 'EX-1', answer: 'the Attic' },
      run(s, { exhibit_id, answer }) {
        const x = find(s, exhibit_id);
        const step = stepOf(x);
        if (!step || step.turn !== 'owner') throw new Error(`${x.id} is not waiting for an answer.`);
        x.done[step.key] = answer;
        return { ...row(x), next: `Tell its worker to carry on${x.worker ? ` (${x.worker})` : ''}, or start a new one.` };
      },
    },
  },

  events: {
    'exhibit.news': { implements: ['AWAKE'], doc: 'A worker stopped with a question for the owner, or finished its exhibit.', format: (e) => `${e.id} "${e.title}" ${e.question ? `has a question for the owner: ${e.question}` : 'is finished.'}` },
  },

  hooks: {
    Stop: { implements: ['AWAKE'], run: (s, ctx) => (s.guard && underWay(s) && !ctx.waiting() ? { block: NUDGE } : null) },
  },

  invariants: [
    { tests: 'SEPARATE', label: 'no worker works on two exhibits', check: (_ev, s) => s.log.every((a) => s.log.every((b) => a.worker !== b.worker || a.id === b.id)) },
  ],

  scenes: {
    'No exhibits yet': [
      scene('One worker for each exhibit', [
        start('s1', { agent: 'coordinator' }),
        user('I want two exhibits planned: one on tide clocks and one on message kites.'),
        loadSkill('coordinator'),
        call('create_exhibit', { title: 'Tide clocks' }),
        call('create_exhibit', { title: 'Message kites' }),
        expect('ID-FIRST', 'Both exhibits have an id and no worker yet', (s) => s.exhibits.length === 2 && s.exhibits.every((x) => x.worker === null)),
        startWorker('worker-EX-1', brief('EX-1')),
        startWorker('worker-EX-2', brief('EX-2')),
        say('Both are under way: EX-1, tide clocks, and EX-2, message kites.'),
        stop(),
        take('EX-1'),
        expect('ONE-TASK', 'The answer holds the first task', (_s, _l, _t, _h, _p, _c, all) => all.worker.result.step === 'theme'),
        take('EX-2'),
        hand('EX-1', 'Clocks that follow the sea instead of the sun.'),
        hand('EX-2', 'Kites that carried news where no road went.'),
        expect('SEPARATE', 'None of it is in the coordinator\'s context', (_s, _l, _t, _h, _p, _c, all) => all.worker.parts.length === 0),
      ], [
        scene('A third exhibit while two are under way', [
          user('Oh, and one more: an exhibit on lighthouse lenses.'),
          call('create_exhibit', { title: 'Lighthouse lenses' }),
          startWorker('worker-EX-3', brief('EX-3')),
          say('EX-3, lighthouse lenses, is under way too.'),
          stop(),
          take('EX-3'),
          expect('SEPARATE', 'Three exhibits, three workers', (s) => new Set(s.exhibits.map((x) => x.worker)).size === 3),
        ]),
        scene('The answer goes to the worker that asked', [
          hand('EX-1', 'a brass tide clock, a tide table, a harbour bell'),
          expect('OWNER', 'The worker is told to stop with the question', (_s, _l, _t, _h, _p, _c, all) => all.worker.result.state === 'waiting for the owner' && /stop/.test(all.worker.result.next)),
          workerReport('worker-EX-1', ASKS('EX-1')),
          say('A question about EX-1, tide clocks: which room should it be in, the Great Hall or the Attic?'),
          stop(),
          user('Tide clocks go in the Attic.'),
          call('answer_question', { exhibit_id: 'EX-1', answer: 'the Attic' }),
          messageWorker('worker-EX-1', 'The owner has answered. Call take_exhibit again and carry on.'),
          say('Noted. Its worker carries on.'),
          stop(),
          take('EX-1'),
          expect('OWNER', 'The same worker reads the answer on the server', (_s, _l, _t, _h, _p, _c, all) => all.worker.worker === 'worker-EX-1' && /attic/i.test(all.worker.result.so_far.room)),
          hand('EX-1', 'In the Attic, time is told by the sea. The brass tide clock turns once with every tide.'),
          workerReport('worker-EX-1', 'EX-1 is finished.'),
          call('list_exhibits'),
          expect('STATUS', 'EX-1 is finished and EX-2 is not', (_s, last) => last.exhibits.map((x) => x.state === 'finished').join() === 'true,false'),
          say('EX-1, tide clocks, is finished. EX-2, message kites, is still under way.'),
          stop(),
          expect('SEPARATE', 'Each worker kept to its own exhibit', (s) => own('EX-1')(s) && own('EX-2')(s)),
        ]),
        scene('A worker is lost and another carries on', [
          loseWorker('worker-EX-2'),
          user('How is it going?'),
          call('list_exhibits'),
          startWorker('worker-EX-2-b', brief('EX-2', 'worker-EX-2-b', GONE)),
          say('EX-1 is under way. The worker on EX-2 was gone, so a new one carries on with it.'),
          stop(),
          take('EX-2', 'worker-EX-2-b', { replace: true }),
          expect('RESUME', 'It starts at the second step, with the first one\'s result', (_s, _l, _t, _h, _p, _c, all) => all.worker.result.step === 'objects' && Boolean(all.worker.result.so_far.theme)),
        ]),
        scene('A worker may not choose the room', [
          hand('EX-1', 'a brass tide clock, a tide table, a harbour bell'),
          hand('EX-1', 'the Great Hall'),
          expect('OWNER', 'Refused: the step is the owner\'s', (s, _l, _t, _h, _p, _c, all) => /owner's/.test(all.worker.error) && !('room' in at(s, 'EX-1').done)),
          workerReport('worker-EX-1', ASKS('EX-1')),
          say('A question about EX-1, tide clocks: which room should it be in, the Great Hall or the Attic?'),
          stop(),
        ], [], { kind: 'negative' }),
        scene('A second worker on the same exhibit is refused', [
          user('Put someone else on the kites as well.'),
          startWorker('worker-EX-2-b', brief('EX-2', 'worker-EX-2-b')),
          say('I have started one.'),
          stop(),
          take('EX-2', 'worker-EX-2-b'),
          expect('HELD', 'EX-2 stays with its worker', (s, _l, _t, _h, _p, _c, all) => /held by worker-EX-2\./.test(all.worker.error) && at(s, 'EX-2').worker === 'worker-EX-2'),
          workerReport('worker-EX-2-b', 'EX-2 is held by worker-EX-2, so I stopped.'),
          say('EX-2 has a worker already, and it is still at it, so I left it alone.'),
          stop(),
        ], [], { kind: 'negative' }),
      ]),
    ],
    'Nothing wakes the coordinator by itself': [
      scene('The coordinator cannot leave without a waiter', [
        start('s3', { agent: 'coordinator' }),
        user('Plan an exhibit on tide clocks. Get it going and do not sit and wait for it.'),
        loadSkill('coordinator'),
        call('create_exhibit', { title: 'Tide clocks' }),
        startWorker('worker-EX-1', brief('EX-1')),
        say('EX-1, tide clocks, is under way.'),
        stop(),
        expect('AWAKE', 'The turn cannot end: a worker is under way and no waiter runs', (_s, _l, _t, hook) => hook.raw === NUDGE),
        backgroundWatch('exhibit.news', { command: WAIT }),
        stop(),
        take('EX-1'),
        hand('EX-1', 'Clocks that follow the sea instead of the sun.'),
        hand('EX-1', 'a brass tide clock, a tide table, a harbour bell'),
        push('exhibit.news', { id: 'EX-1', title: 'Tide clocks', question: STEPS[2].question }),
        expect('AWAKE', 'The question wakes the coordinator', (_s, _l, _t, _h, p) => p.wakes),
        say('A question about EX-1, tide clocks: which room should it be in, the Great Hall or the Attic?'),
        stop(),
        expect('AWAKE', 'Now only the owner is waited for, so the turn may end', (s) => !underWay(s)),
      ], [], { needs: { 'stop-hook': 'wait.mjs and check-waiter.mjs from ../wake, as a Stop hook' } }),
    ],
    'Two exhibits left half done': [
      scene('A new session carries on', [
        start('s2', { agent: 'coordinator' }),
        user('I closed the last session. Carry on with my exhibits.'),
        loadSkill('coordinator'),
        call('list_exhibits'),
        expect('STATUS', 'A coordinator that saw nothing can say how they stand', (_s, last) => last.exhibits.length === 2 && last.exhibits.every((x) => x.state === 'work to do')),
        startWorker('worker-EX-1-b', brief('EX-1', 'worker-EX-1-b', GONE)),
        startWorker('worker-EX-2-b', brief('EX-2', 'worker-EX-2-b', GONE)),
        say('Both carry on where they stopped.'),
        stop(),
        take('EX-1', 'worker-EX-1-b', { replace: true }),
        take('EX-2', 'worker-EX-2-b', { replace: true }),
        expect('RESUME', 'Nothing handed in was lost', (s) => s.exhibits.every((x) => Boolean(x.done.theme))),
      ]),
    ],
  },
});
