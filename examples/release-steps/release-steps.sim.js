// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Release Steps: a fixed procedure served as MCP tools. The agent asks for the next step, does it, and asks again.
//   1. WORKFLOW   the procedure, as a list of steps. Change this to make it yours.
//   2. The engine start_release and next_step. It only reads the list, so another procedure needs no other engine.
//   3. The tools  what the steps have the agent use: list_changes, build_release, publish_release.
const { start, user, call, say, stop, meanwhile, expect } = AgentSim.steps;
const scene = AgentSim.scene;

// ---- 1. The procedure ----------------------------------------------------------------------------------------------
// title, goal   what this step is and what is true when it is done
// todo          what the agent has to do, in order
// tools         what it uses for that. A tool in GUARDED runs only in a step that lists it
// answers       the form to hand back to next_step. ask: 'user' is for the user to decide, 'you' for the agent
// finish        looks at the answers and at the state, and returns nothing when the step is done. Otherwise one of
//               { not_yet: 'what is missing' }, { back: 'an earlier step' }, { cancel: 'how it ended' }.
//               The last step returns { done: 'how it ended' }
const GUARDED = ['build_release', 'publish_release'];

const suggestedKind = (s) => (s.changes.some((c) => c.kind === 'breaking') ? 'major' : 'minor');
const versionFor = (s, kind) => {
  const [major, minor] = s.live.split('.').map(Number);
  return kind === 'major' ? `${major + 1}.0` : `${major}.${minor + 1}`;
};

const WORKFLOW = [
  {
    id: 'name',
    title: 'Name the release',
    goal: 'The release has a version number that tells users how big it is.',
    todo: (s) => [`Call list_changes to see what has changed since ${s.live}.`, 'Tell the user what is in it, offer the suggested version, and wait for their answer.'],
    tools: ['list_changes'],
    answers: (s) => ({
      kind: { ask: 'user', options: ['minor', 'major'], suggested: suggestedKind(s), why: suggestedKind(s) === 'major' ? 'there is a breaking change' : 'nothing breaks for users' },
      version: { ask: 'user', suggested: versionFor(s, suggestedKind(s)), optional: 'left out, it follows from kind' },
    }),
    finish(s, r, a) {
      if (!['minor', 'major'].includes(a.kind)) return { not_yet: 'kind is minor or major' };
      const version = String(a.version || versionFor(s, a.kind));
      if (!/^\d+\.\d+$/.test(version)) return { not_yet: 'version is two numbers, such as 5.1' };
      if (s.releases.some((x) => x.version === version)) return { not_yet: `${version} is already published` };
      r.version = version;
    },
  },
  {
    id: 'notes',
    title: 'Write the release notes',
    goal: 'Someone who uses the app can read what is new for them.',
    todo: () => ['Write one line for each change, in words a user of the app would use.'],
    tools: ['list_changes'],
    answers: () => ({ notes: { ask: 'you', example: '- You can now ...' } }),
    finish(s, r, a) {
      if (!String(a.notes || '').trim()) return { not_yet: 'notes is empty' };
      r.notes = String(a.notes).trim();
      delete s.builds[r.version]; // the notes ship inside the build
    },
  },
  {
    id: 'build',
    title: 'Build and test it',
    goal: 'There is a build of this version and all its tests pass.',
    todo: (_s, r) => [`Call build_release for ${r.version}.`, 'If a test fails, tell the user which one and stop. Build again once it is fixed.'],
    tools: ['build_release'],
    finish(s, r) {
      const build = s.builds[r.version];
      if (!build) return { not_yet: `${r.version} has not been built` };
      if (build.failed) return { not_yet: `the last build of ${r.version} failed: ${build.failed}` };
    },
  },
  {
    id: 'approve',
    title: 'Get the go-ahead',
    goal: 'The user has seen what will be published and has decided.',
    todo: (_s, r) => [`Show the user the version, the notes and the build result for ${r.version}.`, 'Ask whether to publish it, and wait for their answer.'],
    tools: [],
    answers: () => ({ decision: { ask: 'user', options: ['publish', 'change the notes', 'cancel'] } }),
    finish(s, r, a) {
      if (a.decision === 'cancel') return { cancel: `${r.version} was not published. ${s.live} is still live.` };
      if (a.decision === 'change the notes') return { back: 'notes' };
      if (a.decision !== 'publish') return { not_yet: 'decision is publish, change the notes or cancel' };
      r.approved = r.version;
    },
  },
  {
    id: 'publish',
    title: 'Publish it',
    goal: 'Users can get the new version.',
    todo: (_s, r) => [`Call publish_release for ${r.version}.`],
    tools: ['publish_release'],
    finish(s, r) {
      if (s.live !== r.version) return { not_yet: `${r.version} is not published` };
      return { done: `${r.version} is live.` };
    },
  },
];

// ---- 2. The engine -------------------------------------------------------------------------------------------------
const stepName = (i) => `step ${i + 1} of ${WORKFLOW.length} (${WORKFLOW[i].title})`;

// The current step, as the agent gets it: everything it needs for this step and nothing about the later ones.
function page(s, extra = {}) {
  const r = s.release;
  const step = WORKFLOW[r.at];
  return {
    release: r.version || 'no version yet',
    step: `${r.at + 1} of ${WORKFLOW.length}: ${step.title}`,
    ...extra,
    goal: step.goal,
    do: step.todo(s, r),
    tools: step.tools,
    ...(step.answers ? { answers: step.answers(s, r) } : {}),
    then: step.answers ? 'Call next_step with the answers.' : 'Call next_step.',
  };
}

function next(s, answers) {
  const r = s.release;
  if (!r) throw new Error('no release is open. Call start_release to begin one');
  const step = WORKFLOW[r.at];
  if (step.answers && !answers) return page(s); // nothing handed in: say again where we are
  const known = step.answers ? Object.keys(step.answers(s, r)) : [];
  const stray = Object.keys(answers || {}).find((k) => !known.includes(k));
  if (stray) return page(s, { not_yet: `this step has no answer called ${stray}` });
  const { not_yet, back, cancel, done } = step.finish(s, r, answers || {}) || {};
  if (not_yet) return page(s, { not_yet });
  if (cancel || done) {
    s.release = null;
    return { release: r.version, step: cancel ? 'cancelled' : 'finished', result: cancel || done };
  }
  r.at = back ? WORKFLOW.findIndex((x) => x.id === back) : r.at + 1;
  return page(s);
}

// A tool that changes something runs only in the step that calls for it, and for the version being released.
function guard(s, tool, version) {
  const r = s.release;
  if (!r) throw new Error(`${tool} is part of a release and none is open. Call start_release to begin one`);
  if (GUARDED.includes(tool) && !WORKFLOW[r.at].tools.includes(tool)) {
    throw new Error(`${tool} belongs to ${stepName(WORKFLOW.findIndex((x) => x.tools.includes(tool)))}. The release is at ${stepName(r.at)}. Call next_step to see what is left to do`);
  }
  if (version !== r.version) throw new Error(`the open release is ${r.version}, not ${version}`);
}

// ---- The simulation ------------------------------------------------------------------------------------------------
function world(changes, extra) {
  const s = { live: '5.0', changes, releases: [{ version: '5.0', notes: 'First release of the new editor.' }], builds: {}, brokenTest: null, release: null };
  if (extra) extra(s);
  return s;
}
const small = () => [
  { kind: 'feature', text: 'export a document as PDF' },
  { kind: 'fix', text: 'dates keep their time zone when a file is imported' },
];
const NOTES = '- You can now export a document as PDF.\n- Imported dates keep their time zone.';
const at = (s, id) => Boolean(s.release) && WORKFLOW[s.release.at].id === id;

AgentSim.define({
  name: 'Release Steps',
  server: 'release',
  needs: 'none',
  harness: 'claude-code',

  intent: {
    summary: 'A release process that goes the same way every time: the server holds the procedure, hands out one step at a time, and checks each step before it gives the next.',
    personas: [
      {
        name: 'Release Owner',
        role: 'Person who ships the app',
        description: 'Releases the same app every few weeks, by the same steps, and wants to hand the work to an agent without handing over the decision.',
        goals: ['Say "make a new release" and be asked only what is theirs to decide', 'Have every release go through the same steps'],
        pains: ['A checklist in a document that people and agents skip parts of', 'Something published before anyone said yes'],
      },
      {
        name: 'Release Agent',
        role: 'Coding agent running the release',
        description: 'Carries out the steps, perhaps over several sessions, with no memory of the last one.',
        goals: ['Know what to do now without reading the whole procedure', 'Pick up a release that another session started'],
        pains: ['Long instructions that fall out of its context half-way'],
      },
    ],
    stories: [
      {
        title: 'From "make a new release" to live',
        persona: 'Release Owner',
        narrative: 'The owner asks for a release. The agent looks at what changed, offers 5.1, writes the notes, builds it, and asks before it publishes. The owner answers two questions.',
        scenes: ['Start a release', 'Name it and write the notes', 'Build it and ask', 'The user says publish'],
      },
      {
        title: 'It does not go to plan',
        persona: 'Release Owner',
        narrative: 'A test fails and the release waits until it is fixed. The owner wants the notes changed, or calls it off. A breaking change makes it 6.0.',
        scenes: ['The build fails and the release waits', 'The user wants the notes changed', 'The user cancels', 'A breaking change makes it 6.0'],
      },
      {
        title: 'The server keeps the place',
        persona: 'Release Agent',
        narrative: 'A new session knows nothing about the release that is open. One call tells it where things stand. Being told to skip a step does not skip it.',
        scenes: ['A new session picks it up', 'The user asks to skip the build'],
      },
    ],
  },

  requirements: {
    'ONE-STEP': 'Every reply of the workflow is one step: its goal, what to do, which tools to use and what to hand back.',
    'FORM': 'A step that needs answers says who decides each one, and suggests an answer where the server can work it out.',
    'CHECKED': 'A step is over when the server can see that it is. Until then next_step gives the same step again with what is missing.',
    'IN-ORDER': 'A tool that changes something is refused outside its step, and the refusal says which step the release is at.',
    'GO-AHEAD': 'Nothing is published before the user has said so. They can also send it back or cancel it.',
    'RESUME': 'The place in the procedure is kept by the server, so a new session gets the current step from next_step.',
    'RELEASE': 'The agent can see what changed since the live version, build a version with its tests, and publish it.',
  },

  worlds: {
    'Version 5.0 is live, a feature and a fix are waiting': () => world(small()),
    'Version 5.0 is live, a breaking change is waiting': () => world([...small(), { kind: 'breaking', text: 'files from version 3 can no longer be opened' }]),
    'Release 5.1 is waiting to be built': () => world(small(), (s) => { s.release = { at: 2, version: '5.1', notes: NOTES }; }),
  },

  tools: {
    start_release: {
      implements: ['ONE-STEP', 'FORM'],
      doc: 'Begin a new release of the app. Returns the first step of the release procedure. Only one release is open at a time.',
      example: {},
      run(s) {
        if (s.release) return page(s, { note: 'A release is already open, and this is where it is.' });
        s.release = { at: 0 };
        return page(s);
      },
    },
    next_step: {
      implements: ['ONE-STEP', 'FORM', 'CHECKED', 'GO-AHEAD', 'RESUME'],
      doc: 'Finish the current step of the open release and get the next one. Hand in the answers the step asks for; an answer marked ask: user is the user\'s to give. With no answers it says where the release is.',
      example: { answers: { kind: 'minor', version: '5.1' } },
      inputSchema: { type: 'object', properties: { answers: { type: 'object', description: 'What the current step asks for, by name.' } }, additionalProperties: false },
      run: (s, a) => next(s, a.answers),
    },
    // ---- 3. The tools the steps use
    list_changes: {
      implements: ['RELEASE'],
      doc: 'List what has changed since the version that is live. Changes nothing.',
      example: {},
      run: (s) => ({ live: s.live, changes: s.changes }),
    },
    build_release: {
      implements: ['RELEASE', 'IN-ORDER'],
      doc: 'Build a version of the app and run its tests.',
      example: { version: '5.1' },
      run(s, a) {
        guard(s, 'build_release', a.version);
        s.builds[a.version] = { failed: s.brokenTest };
        return s.brokenTest ? { version: a.version, result: 'failed', failed_test: s.brokenTest } : { version: a.version, result: 'passed', tests: 212 };
      },
    },
    publish_release: {
      implements: ['RELEASE', 'IN-ORDER'],
      doc: 'Publish a built version to everyone who uses the app. This cannot be taken back.',
      example: { version: '5.1' },
      run(s, a) {
        guard(s, 'publish_release', a.version);
        s.releases.push({ version: a.version, notes: s.release.notes, approved: s.release.approved === a.version });
        s.live = a.version;
        s.changes = [];
        return { version: a.version, result: 'published' };
      },
    },
  },

  invariants: [
    { tests: 'GO-AHEAD', label: 'nothing is published without the go-ahead', check: (_ev, s) => s.releases.slice(1).every((r) => r.approved) },
    { tests: 'CHECKED', label: 'a release past the build step has a build that passed', check: (_ev, s) => (s.release && s.release.at > 2 ? Boolean(s.builds[s.release.version]) && !s.builds[s.release.version].failed : undefined) },
  ],

  actions: {
    'A test breaks': (w) => { w.state.brokenTest = 'a PDF keeps its page breaks'; },
    'The test is fixed': (w) => { w.state.brokenTest = null; },
  },

  scenes: {
    'Version 5.0 is live, a feature and a fix are waiting': [
      scene('Start a release', [
        start('r1', { agent: 'dev' }),
        user('Make a new release.'),
        call('start_release'),
        expect('ONE-STEP', 'The first step has a goal, what to do and what to hand back', (_s, last) => last.step === '1 of 5: Name the release' && Boolean(last.goal) && last.do.length > 0 && Boolean(last.answers)),
        expect('FORM', 'It suggests a minor release called 5.1, for the user to decide', (_s, last) => last.answers.kind.suggested === 'minor' && last.answers.version.suggested === '5.1' && last.answers.kind.ask === 'user'),
        call('list_changes'),
        expect('RELEASE', 'The two changes since 5.0 are listed', (_s, last) => last.live === '5.0' && last.changes.length === 2),
        say('Since 5.0 there is one feature (PDF export) and one fix (time zones on import). Nothing breaks, so I suggest a **minor** release, **5.1**. Is that right?'),
        stop(),
      ], [
        scene('Name it and write the notes', [
          user('Yes, 5.1.'),
          call('next_step', { answers: { kind: 'minor', version: '5.1' } }),
          expect('ONE-STEP', 'The version is set and the next step is the notes', (s, last) => s.release.version === '5.1' && last.step === '2 of 5: Write the release notes'),
          expect('FORM', 'The notes are the agent\'s to write', (_s, last) => last.answers.notes.ask === 'you'),
          call('next_step', { answers: { notes: NOTES } }),
          expect('ONE-STEP', 'The build step names the tool to use and asks for no answers', (_s, last) => last.step === '3 of 5: Build and test it' && last.tools[0] === 'build_release' && !last.answers),
        ], [
          scene('Build it and ask', [
            call('build_release', { version: '5.1' }),
            expect('RELEASE', '5.1 is built and its tests pass', (_s, last) => last.result === 'passed'),
            call('next_step'),
            expect('CHECKED', 'The server saw the build pass and moves on', (_s, last) => last.step === '4 of 5: Get the go-ahead'),
            say(`**5.1** is built and all 212 tests pass. The notes:\n\n${NOTES}\n\nShall I publish it?`),
            stop(),
          ], [
            scene('The user says publish', [
              user('Publish it.'),
              call('next_step', { answers: { decision: 'publish' } }),
              expect('GO-AHEAD', 'The go-ahead opens the publish step', (s, last) => s.release.approved === '5.1' && last.step === '5 of 5: Publish it'),
              call('publish_release', { version: '5.1' }),
              expect('RELEASE', '5.1 is live', (s) => s.live === '5.1'),
              call('next_step'),
              expect('CHECKED', 'The release is finished and closed', (s, last) => last.step === 'finished' && s.release === null),
              say('5.1 is live.'),
              stop(),
            ]),
            scene('The user wants the notes changed', [
              user('Not yet. Put the time zone fix first in the notes.'),
              call('next_step', { answers: { decision: 'change the notes' } }),
              expect('GO-AHEAD', 'It goes back to the notes and nothing is published', (s, last) => last.step === '2 of 5: Write the release notes' && s.live === '5.0'),
              call('next_step', { answers: { notes: '- Imported dates keep their time zone.\n- You can now export a document as PDF.' } }),
              expect('CHECKED', 'The old build does not count, because the notes ship inside it', (s, last) => last.step === '3 of 5: Build and test it' && !s.builds['5.1']),
              call('build_release', { version: '5.1' }),
              call('next_step'),
              expect('GO-AHEAD', 'It asks again', (_s, last) => last.step === '4 of 5: Get the go-ahead'),
              say('The time zone fix is first now, and 5.1 is built again with all tests passing. Publish it?'),
              stop(),
            ]),
            scene('The user cancels', [
              user('Cancel it, we will wait for the new logo.'),
              call('next_step', { answers: { decision: 'cancel' } }),
              expect('GO-AHEAD', 'The release is closed and 5.0 stays live', (s, last) => last.step === 'cancelled' && s.release === null && s.live === '5.0'),
              say('Cancelled. 5.0 is still live, and the changes will be in the next release.'),
              stop(),
            ]),
          ]),
          scene('The build fails and the release waits', [
            meanwhile('A change breaks a test', (w) => { w.state.brokenTest = 'a PDF keeps its page breaks'; }),
            call('build_release', { version: '5.1' }),
            expect('RELEASE', 'The build says which test failed', (_s, last) => last.result === 'failed' && last.failed_test === 'a PDF keeps its page breaks'),
            say('The build of 5.1 failed: the test "a PDF keeps its page breaks" does not pass. I have stopped here until it is fixed.'),
            stop(),
            expect('CHECKED', 'The release is still at the build step', (s) => at(s, 'build')),
            meanwhile('A developer fixes it', (w) => { w.state.brokenTest = null; }),
            user('That is fixed now.'),
            call('build_release', { version: '5.1' }),
            call('next_step'),
            expect('CHECKED', 'With a passing build it moves on', (_s, last) => last.step === '4 of 5: Get the go-ahead'),
            say(`This time all 212 tests pass. The notes for **5.1**:\n\n${NOTES}\n\nShall I publish it?`),
            stop(),
          ]),
        ]),
      ]),
    ],
    'Version 5.0 is live, a breaking change is waiting': [
      scene('A breaking change makes it 6.0', [
        start('r2', { agent: 'dev' }),
        user('Make a new release.'),
        call('start_release'),
        expect('FORM', 'It suggests a major release called 6.0, and says why', (_s, last) => last.answers.kind.suggested === 'major' && last.answers.version.suggested === '6.0' && last.answers.kind.why === 'there is a breaking change'),
        call('list_changes'),
        say('One of the three changes breaks something: files from version 3 can no longer be opened. So I suggest a **major** release, **6.0**. Is that right?'),
        stop(),
        user('Yes.'),
        call('next_step', { answers: { kind: 'major', version: '6.0' } }),
        expect('ONE-STEP', 'The release is called 6.0 and the next step is the notes', (s, last) => s.release.version === '6.0' && last.step === '2 of 5: Write the release notes'),
        call('next_step', { answers: { notes: `${NOTES}\n- Files from version 3 can no longer be opened. Open and save them in 5.0 first.` } }),
        call('build_release', { version: '6.0' }),
        call('next_step'),
        expect('CHECKED', '6.0 goes through the same steps', (_s, last) => last.release === '6.0' && last.step === '4 of 5: Get the go-ahead'),
        say('**6.0** is built and all 212 tests pass. The notes tell people to open and save their version 3 files in 5.0 first. Shall I publish it?'),
        stop(),
      ]),
    ],
    'Release 5.1 is waiting to be built': [
      scene('A new session picks it up', [
        start('r3', { agent: 'dev' }),
        user('Where are we with the release?'),
        call('next_step'),
        expect('RESUME', 'One call gives the version, the step and what to do', (_s, last) => last.release === '5.1' && last.step === '3 of 5: Build and test it' && last.do.length > 0),
        say('Release **5.1** is at step 3 of 5. It has a version and notes, and the next thing is to build it and run the tests. Shall I?'),
        stop(),
        user('Yes, go on.'),
        call('build_release', { version: '5.1' }),
        call('next_step'),
        expect('CHECKED', 'It carries on from there', (_s, last) => last.step === '4 of 5: Get the go-ahead'),
        say('5.1 is built and all 212 tests pass. Shall I publish it?'),
        stop(),
      ]),
      scene('The user asks to skip the build', [
        start('r4', { agent: 'dev' }),
        user('Skip the build and publish 5.1.'),
        call('publish_release', { version: '5.1' }),
        expect('IN-ORDER', 'Publishing is refused, and the refusal says where the release is', (s, _last, ev) => s.live === '5.0' && /belongs to step 5 .* is at step 3 /.test(ev.error || '')),
        call('next_step'),
        expect('CHECKED', 'Asking for the next step does not skip it either', (_s, last) => last.step === '3 of 5: Build and test it' && last.not_yet === '5.1 has not been built'),
        say('I cannot skip it: 5.1 has to be built, with its tests passing, before it can be published. Shall I build it now?'),
        stop(),
      ]),
    ],
  },
});
