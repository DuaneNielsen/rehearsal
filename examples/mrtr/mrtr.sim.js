// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Release Desk — MCP multi round-trip requests (MRTR, spec 2026-07-28), as the user and the agent see it.
//
// The server never sends a request of its own. When publish needs more input it answers the
// tools/call with resultType "input_required": inputRequests (roots/list, sampling/createMessage,
// elicitation/create, each only if the client declared that capability) and an opaque requestState.
// The client gathers the answers and retries the same call as a NEW request (new JSON-RPC id) with
// inputResponses and the requestState echoed unchanged. A missing answer gets asked again, not an
// error. The user sees the questions; the agent sees one tool call and its final result.
const { start, user, say, stop, mrtr, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const FULL = { elicitation: { form: {} }, sampling: {}, roots: {} };
const NO_SAMPLING = { elicitation: { form: {} }, roots: {} };
const connectWith = (capabilities) => ({ mcp: { client: 'modern', capabilities } });

// Rehearsal keeps requestState as plain JSON so the wire is readable. A real server MUST protect
// its integrity (HMAC or AEAD) because it steers business logic, and bind it to the principal,
// the request and a short expiry.
const pack = (o) => JSON.stringify(o);
const unpack = (s) => (s ? JSON.parse(s) : {});

const confirmForm = (version) => ({
  method: 'elicitation/create',
  params: {
    mode: 'form',
    message: `Publish ${version} to the registry?`,
    requestedSchema: {
      type: 'object',
      properties: { confirm: { type: 'boolean', title: 'Publish now' }, channel: { type: 'string', enum: ['latest', 'next'], title: 'Channel' } },
      required: ['confirm'],
    },
  },
});
const notesSample = (version) => ({
  method: 'sampling/createMessage',
  params: {
    messages: [{ role: 'user', content: { type: 'text', text: `Write a one-line release note for ${version}.` } }],
    systemPrompt: 'You write terse release notes.',
    maxTokens: 60,
  },
});

const ROOTS = { roots: [{ uri: 'file:///work/app', name: 'app' }] };
const NOTE = { role: 'assistant', content: { type: 'text', text: 'Faster cold start.' }, model: 'claude-sonnet-5', stopReason: 'endTurn' };
const YES = { action: 'accept', content: { confirm: true, channel: 'latest' } };

const rounds = (ev) => (ev && ev.rounds ? ev.rounds : []);
const ids = (ev) => (ev && ev.wire ? ev.wire.filter((w) => w.dir === 'client → server').map((w) => w.msg.id) : []);
const retries = (ev) => (ev && ev.wire ? ev.wire.filter((w) => w.dir === 'client → server').slice(1).map((w) => w.msg.params) : []);

AgentSim.define({
  name: 'Release Desk (MCP multi round-trip requests)',
  server: 'release_desk',
  harness: 'claude-code',

  intent: {
    summary: 'A release server whose publish tool asks the client for its roots, a sampled release note and the user\'s confirmation through input_required rounds instead of server-initiated requests.',
  },

  requirements: {
    'MRTR-RETRY': 'The client retries the original tools/call as a new request with a new JSON-RPC id, carrying inputResponses under the requested keys and the requestState echoed unchanged.',
    'MRTR-REASK': 'When an answer the server needs is missing, the server answers input_required again for just that input instead of an error.',
    'MRTR-STOP': 'The client may stop retrying; nothing is published and the agent gets an error, not a half-done result.',
    'MRTR-CAPS': 'The server asks only for input the client declared a capability for; without sampling it writes the note itself.',
    'MRTR-AGENT': 'The agent sees one tool call and its final result; the rounds, the questions and the requestState stay between client and server.',
    'PUBLISH': 'publish releases the workspace version on the chosen channel once the user confirms.',
  },

  mcp: {
    implements: ['MRTR-RETRY'],
    versions: ['2026-07-28'],
    serverInfo: { name: 'release-desk', version: '1.0.0' },
    instructions: 'publish asks the user to confirm before it releases anything.',
  },

  worlds: {
    Ready: () => ({ version: '2.4.0', published: [] }),
  },

  tools: {
    publish: {
      implements: ['PUBLISH', 'MRTR-REASK', 'MRTR-CAPS', 'MRTR-STOP', 'MRTR-AGENT'],
      doc: 'Publish the workspace\'s current version. Asks the user to confirm.',
      example: {},
      run(s, a, ctx) {
        // Stateless across rounds: everything known so far travels in requestState.
        const got = unpack(ctx.requestState);
        const r = ctx.inputResponses || {};
        if (r.workspace) got.root = r.workspace.roots[0].uri;
        if (r.notes) got.note = r.notes.content.text;
        if (r.confirm) got.answer = r.confirm.action === 'accept' ? r.confirm.content : { declined: r.confirm.action };
        const caps = ctx.clientCapabilities;
        if (!got.note && !caps.sampling) got.note = `Release ${s.version}.`;
        const ask = {};
        if (!got.root && caps.roots) ask.workspace = { method: 'roots/list', params: {} };
        if (!got.note) ask.notes = notesSample(s.version);
        if (!got.answer) ask.confirm = confirmForm(s.version);
        if (Object.keys(ask).length) return ctx.inputRequired({ inputRequests: ask, requestState: pack(got) });
        if (got.answer.declined || !got.answer.confirm) return { published: false, reason: got.answer.declined || 'not confirmed' };
        s.published.push({ version: s.version, channel: got.answer.channel || 'latest', note: got.note, root: got.root || null });
        return { published: true, version: s.version, channel: got.answer.channel || 'latest', note: got.note };
      },
    },
  },

  invariants: [
    {
      tests: 'MRTR-AGENT',
      label: 'no requestState, inputRequests or user answer reaches the agent',
      check: (ev) => ev.type !== 'mrtr' || ev.parts.every((p) => !/requestState|inputRequests|inputResponses/.test(p.text)),
    },
  ],

  scenes: {
    Ready: [
      scene('User asks to publish', [
        start('s1', connectWith(FULL)),
        user('Publish the release.'),
      ], [
        scene('Everything answered in one round', [
          mrtr('publish', {}, [{ workspace: ROOTS, notes: NOTE, confirm: YES }]),
          expect('PUBLISH', '2.4.0 went out on latest with the sampled note', (s) => s.published.length === 1 && s.published[0].note === 'Faster cold start.'),
          expect('MRTR-RETRY', 'two requests with different ids; the retry echoes requestState and answers every key',
            (s, r, ev) => {
              const [a, b] = ids(ev);
              const [retry] = retries(ev);
              return rounds(ev).length === 2 && a !== b && retry.requestState === rounds(ev)[0].requestState
                && ['workspace', 'notes', 'confirm'].every((k) => k in retry.inputResponses) && ev.problems.length === 0;
            }),
          expect('MRTR-AGENT', 'the agent saw one tool_use and one tool_result', (s, r, ev) => ev.parts.length === 2 && ev.completed),
          say('Published 2.4.0 on latest.'),
          stop(),
        ]),
        scene('User skips the form, the server asks again', [
          mrtr('publish', {}, [{ workspace: ROOTS, notes: NOTE }, { confirm: { action: 'accept', content: { confirm: true, channel: 'next' } } }]),
          expect('MRTR-REASK', 'round 2 asked only for the missing confirm, and round 3 published', (s, r, ev) => {
            const rd = rounds(ev);
            return rd.length === 3 && Object.keys(rd[1].inputRequests).join() === 'confirm' && ev.completed && ev.problems.length === 0;
          }),
          expect('MRTR-RETRY', 'every retry carried the latest requestState unchanged and a fresh id', (s, r, ev) => {
            const rs = retries(ev);
            return new Set(ids(ev)).size === 3 && rs.every((p, i) => p.requestState === rounds(ev)[i].requestState);
          }),
          say('Published 2.4.0 on next.'),
          stop(),
        ]),
        scene('User walks away from the form', [
          mrtr('publish', {}, [{ workspace: ROOTS, notes: NOTE }, null]),
          expect('MRTR-STOP', 'nothing was published and the agent got an error', (s, r, ev) => s.published.length === 0 && ev.stopped && /^Error:/.test(ev.resultText)),
          say('The release needs your confirmation; nothing was published.'),
          stop(),
        ]),
      ]),
      scene('Client without sampling', [
        start('s4', connectWith(NO_SAMPLING)),
        user('Publish the release.'),
        mrtr('publish', {}, (reqs) => (reqs.confirm ? { workspace: ROOTS, confirm: YES } : null)),
        expect('MRTR-CAPS', 'no sampling/createMessage was requested and the server wrote its own note', (s, r, ev) =>
          rounds(ev).every((rd) => Object.values(rd.inputRequests || {}).every((q) => q.method !== 'sampling/createMessage'))
          && s.published[0].note === 'Release 2.4.0.' && ev.problems.length === 0),
        say('Published 2.4.0.'),
        stop(),
      ]),
    ],
  },
});
