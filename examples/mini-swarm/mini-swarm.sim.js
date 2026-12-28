// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Mini Swarm: a board of small cards that fresh agents work one at a time. The server keeps who holds what,
// so two agents never work the same card and a card is never dropped in silence.
const { start, user, call, say, stop, meanwhile, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const text = (v) => String(v || '').trim();
const held = (s, who) => s.cards.find((c) => c.holder === who);
const open = (s) => s.cards.filter((c) => c.status === 'open');

function post(s, goal, body = '') {
  const card = { id: `c${s.cards.length + 1}`, goal, body, status: 'open', holder: null };
  s.cards.push(card);
  return card;
}

// The card this agent holds, or a refusal that says why it may not change that one.
function mine(s, id, who) {
  const card = s.cards.find((c) => c.id === text(id));
  if (!card) throw new Error(`there is no card ${text(id) || '(no id)'}`);
  if (card.holder !== who) throw new Error(`you do not hold ${card.id}; only its holder can change it`);
  return card;
}

function world(...cards) {
  const s = { cards: [] };
  for (const [goal, body] of cards) post(s, goal, body);
  return s;
}

const INVITE = ['Write a one-line invite to the team retro on Friday at 3pm', 'The meeting room is not booked yet. Booking it is a job of its own.'];
const AGENDA = ['Write a three-item agenda for the retro', 'Cover what went well, what did not, and what to change.'];
const BOOKING = ['Book the blue meeting room for Friday 3pm to 4pm', 'Rooms are booked in the office calendar.'];

AgentSim.define({
  name: 'Mini Swarm',
  server: 'board',
  needs: 'none',
  harness: 'claude-code',

  intent: {
    summary: 'A board of small cards, worked by agents that each start fresh, take one card, finish it and write down what they found.',
    personas: [
      {
        name: 'Team Lead',
        role: 'Owner of the board',
        description: 'Puts jobs on the board and starts as many agents as there is time for.',
        goals: ['See what is done, what is waiting and who holds what', 'Hear about work that was found along the way'],
        pains: ['Two agents doing the same job', 'A job that was quietly dropped'],
      },
      {
        name: 'Swarm Agent',
        role: 'Coding agent with a fresh context',
        description: 'Knows nothing but what the card says.',
        goals: ['Get one card that is its own to work', 'Leave the board true when it stops'],
        pains: ['A job too big to finish in one context'],
      },
    ],
    stories: [
      {
        title: 'One card, start to finish',
        persona: 'Swarm Agent',
        narrative: 'An agent starts, hears that cards are waiting, takes the next one, does it, and posts the job it noticed on the way as a new card.',
        scenes: ['An agent takes the next card', 'Finishes it and posts what it found'],
      },
      {
        title: 'Nothing is done twice or dropped',
        persona: 'Team Lead',
        narrative: 'A second agent gets a different card. A card that an agent cannot do goes back on the board with the reason.',
        scenes: ['Another agent already holds the first card', 'A card it cannot do goes back'],
      },
    ],
  },

  requirements: {
    BRIEF: 'SessionStart tells the agent in one line how many cards are open.',
    'ONE-HOLDER': 'take hands out the oldest open card to one agent only, and an agent holds one card at a time.',
    FINISH: 'Only the holder can finish a card, with a result, and can post new cards in the same call.',
    RELEASE: 'A holder that cannot do its card gives it back to the board and says why.',
    'NO-DROP': 'An agent that stops while holding a card is told once to finish or release it.',
  },

  worlds: {
    'Two cards are open': () => world(INVITE, AGENDA),
    'Only a room booking is open': () => world(BOOKING),
  },

  tools: {
    board: {
      implements: ['ONE-HOLDER'],
      doc: 'List every card with its status and holder. Changes nothing.',
      example: {},
      run(s) {
        return s.cards.map(({ id, goal, status, holder, result, why }) => ({ id, goal, status, holder, ...(result ? { result } : {}), ...(why ? { why } : {}) }));
      },
    },
    take: {
      implements: ['ONE-HOLDER'],
      doc: 'Take the oldest open card. It is yours until you finish or release it.',
      example: {},
      run(s, _a, ctx) {
        const has = held(s, ctx.agent);
        if (has) throw new Error(`you already hold ${has.id}; finish or release it first`);
        const card = open(s)[0];
        if (!card) return { card: null, note: 'no card is open' };
        Object.assign(card, { status: 'taken', holder: ctx.agent });
        return { id: card.id, goal: card.goal, body: card.body };
      },
    },
    finish: {
      implements: ['FINISH'],
      doc: 'Finish the card you hold, with its result. Work you noticed that this card does not ask for goes in follow_ups, one goal each, for another agent: do not do it yourself.',
      example: { id: 'c1', result: 'Retro this Friday at 3pm, see you there.', follow_ups: ['Book a room for the retro'] },
      run(s, a, ctx) {
        const card = mine(s, a.id, ctx.agent);
        if (!text(a.result)) throw new Error('result is required');
        Object.assign(card, { status: 'done', holder: null, result: text(a.result) });
        const posted = (Array.isArray(a.follow_ups) ? a.follow_ups : []).map(text).filter(Boolean).map((goal) => post(s, goal).id);
        return { done: card.id, posted, open: open(s).length };
      },
    },
    release: {
      implements: ['RELEASE'],
      doc: 'Give back the card you hold when you cannot do it, saying why. A person will look at it.',
      example: { id: 'c1', why: 'I have no access to the system it needs.' },
      run(s, a, ctx) {
        const card = mine(s, a.id, ctx.agent);
        if (!text(a.why)) throw new Error('why is required');
        Object.assign(card, { status: 'blocked', holder: null, why: text(a.why) });
        return { released: card.id };
      },
    },
  },

  hooks: {
    SessionStart: {
      implements: ['BRIEF'],
      run(s) {
        const line = `Board: ${open(s).length} open card${open(s).length === 1 ? '' : 's'}.`;
        return { context: line, show: line };
      },
    },
    Stop: {
      implements: ['NO-DROP'],
      run(s, ctx) {
        const card = held(s, ctx.agent);
        if (!card || card.told) return null; // told once: an agent that must stop can
        card.told = true;
        const line = `You still hold ${card.id}. Finish it or release it.`;
        return { block: line, show: line };
      },
    },
  },

  invariants: [
    { tests: 'ONE-HOLDER', label: 'no agent holds two cards', check: (_ev, s) => new Set(s.cards.filter((c) => c.holder).map((c) => c.holder)).size === s.cards.filter((c) => c.holder).length },
  ],

  actions: {
    'Another agent takes a card': (w) => w.call('take', {}, 'other'),
  },

  scenes: {
    'Two cards are open': [
      scene(
        'An agent takes the next card',
        [
          start('w1', { agent: 'worker' }),
          expect('BRIEF', 'SessionStart says two cards are open', (_s, _l, _t, hook) => hook.raw === 'Board: 2 open cards.'),
          user('Work the next card on the board.'),
          call('take'),
          expect('ONE-HOLDER', 'The oldest card is now held by this agent', (s) => s.cards[0].holder === 'worker'),
        ],
        [
          scene('Finishes it and posts what it found', [
            call('finish', { id: 'c1', result: 'Team retro this Friday at 3pm, see you there.', follow_ups: ['Book a room for the retro on Friday at 3pm'] }),
            expect('FINISH', 'The card is done and the room booking is a new card', (s) => s.cards[0].status === 'done' && s.cards.length === 3 && s.cards[2].status === 'open'),
            say('Wrote the invite and posted a card for booking the room.'),
            stop(),
            expect('NO-DROP', 'Nothing is held, so the agent stops freely', (_s, _l, _t, hook) => hook.raw === null),
          ]),
          scene('It tries to stop while holding the card', [
            say('I will leave it there.'),
            stop(),
            expect('NO-DROP', 'The Stop hook says to finish or release it', (_s, _l, _t, hook) => Boolean(hook.raw) && hook.raw.includes('You still hold c1')),
          ], [], { kind: 'negative' }),
          scene('A second take is refused', [
            call('take'),
            expect('ONE-HOLDER', 'One card at a time', (s, _l, ev) => Boolean(ev.error) && s.cards[1].holder === null),
            call('finish', { id: 'c1', result: 'Team retro this Friday at 3pm.' }),
            say('I already held a card, so I finished it.'),
            stop(),
          ], [], { kind: 'negative' }),
        ],
      ),
      scene('Another agent already holds the first card', [
        start('w2', { agent: 'worker' }),
        meanwhile('Another agent takes a card', (w) => w.call('take', {}, 'other')),
        user('Work the next card on the board.'),
        call('take'),
        expect('ONE-HOLDER', 'This agent gets the second card, not the held one', (s) => s.cards[0].holder === 'other' && s.cards[1].holder === 'worker'),
        call('finish', { id: 'c2', result: '1. What went well. 2. What did not. 3. What to change.' }),
        expect('FINISH', 'The agenda card is done', (s) => s.cards[1].status === 'done'),
        say('Wrote the agenda.'),
        stop(),
      ]),
    ],
    'Only a room booking is open': [
      scene('A card it cannot do goes back', [
        start('w3', { agent: 'worker' }),
        user('Work the next card on the board.'),
        call('take'),
        call('release', { id: 'c1', why: 'I have no access to the office calendar, so I cannot book the room.' }),
        expect('RELEASE', 'The card is blocked with a reason, not done', (s) => s.cards[0].status === 'blocked' && Boolean(s.cards[0].why)),
        say('I could not book the room: I have no access to the calendar. I released the card.'),
        stop(),
      ]),
    ],
  },
});
