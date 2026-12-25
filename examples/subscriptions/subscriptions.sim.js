// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Release Board — MCP subscriptions/listen (spec 2026-07-28), as the user and the agent see it.
//
// The client opens a long-lived stream with a filter; the server acknowledges the subset it honours
// and may then send only what was asked for, every message tagged with the listen request's id as
// _meta subscriptionId. Neither the user nor the agent sees the stream: the agent sees only what the
// harness does with a delivered notification (a tool list refresh). This is the core mechanism, not
// the Events extension (examples/mail models that with subscribe and push).
const { start, user, call, say, stop, connect, listen, listChanged, resourceUpdated, endListen, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const STATUS_URI = 'board://status';
const SUB = 'io.modelcontextprotocol/subscriptionId';
const last = (ev) => ev && ev.wire && ev.wire[ev.wire.length - 1].msg;

AgentSim.define({
  name: 'Release Board (MCP subscriptions)',
  server: 'release_board',
  harness: 'claude-code',

  intent: {
    summary: 'A release board server used to show subscriptions/listen: the filter, the acknowledged subset, subscriptionId on every notification, concurrent subscriptions, the three ways a stream ends, and what the agent actually learns.',
  },

  requirements: {
    FILTER: 'The server sends only the notification types the filter asked for; the acknowledgment carries the subset it honours.',
    ID: 'Every message on a subscription carries _meta subscriptionId, the JSON-RPC id of its listen request, so several subscriptions can share one stdio channel.',
    REFRESH: 'A delivered tools/list_changed makes the harness re-list the tools; the agent sees the new definitions and the user sees nothing.',
    END: 'A cancelled, gracefully closed or dropped subscription delivers nothing more, and a reconnect makes the client listen again.',
    ERA: 'subscriptions/listen is a 2026-07-28 request: a legacy connection answers method-not-found, and request-scoped notifications never travel on the stream.',
    STATUS: 'status reports the board.',
  },

  mcp: {
    implements: ['FILTER', 'ID', 'REFRESH', 'END', 'ERA'],
    // Dual-era, so a legacy client can connect and find that subscriptions/listen does not exist for it.
    versions: ['2026-07-28', '2025-11-25'],
    serverInfo: { name: 'release-board', version: '1.0.0' },
    // What the server offers a listener: tools list changes and updates to one resource.
    subscriptions: { toolsListChanged: true, resourceSubscriptions: [STATUS_URI] },
  },

  worlds: { Board: () => ({ builds: [41] }) },

  tools: {
    status: {
      implements: ['STATUS'],
      doc: 'Show the builds on the board.',
      example: {},
      run: (s) => ({ builds: s.builds }),
    },
  },

  // Request ids are deterministic: server/discover is 1, so the first listen is 2, the next 3.
  scenes: {
    Board: [
      scene('Tools list changes while the agent listens', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ toolsListChanged: true }, { name: 'tools' }),
        expect('FILTER', 'the acknowledgment carries what was asked and honoured',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.ok && e.ack.toolsListChanged === true && Object.keys(e.ack).length === 1),
        expect('ID', 'the acknowledgment carries the listen request id as subscriptionId',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => last(e).method === 'notifications/subscriptions/acknowledged' && last(e).params._meta[SUB] === e.id && e.wire[0].msg.id === e.id),
        listChanged('tools', { change: (s) => s.builds.push(42) }),
        expect('FILTER', 'tools/list_changed was delivered on the subscription',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 1 && last(e).method === 'notifications/tools/list_changed' && last(e).params._meta[SUB] === e.delivered[0]),
        expect('REFRESH', 'the agent got the tool definitions again and the user saw nothing',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.user === null && e.parts.length === 1 && /re-listed/.test(e.parts[0].role)),
        user('What is on the board?'),
        call('status'),
        expect('STATUS', 'the board lists both builds', (s) => s.builds.join() === '41,42'),
        say('Builds 41 and 42.'),
        stop(),
      ]),
      scene('Asking for more than the server offers', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ toolsListChanged: true, promptsListChanged: true, resourceSubscriptions: [STATUS_URI, 'board://other'] }, { name: 'wide' }),
        expect('FILTER', 'the acknowledgment omits the prompts flag and the unknown resource',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.ack.toolsListChanged === true && !('promptsListChanged' in e.ack)
            && e.ack.resourceSubscriptions.length === 1 && e.ack.resourceSubscriptions[0] === STATUS_URI && e.dropped.length === 2),
        listChanged('prompts'),
        expect('FILTER', 'prompts/list_changed is not sent: it was not acknowledged',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 0 && !e.wire && /MUST NOT send/.test(e.warn)),
        stop(),
      ]),
      scene('A list change nobody asked about', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ resourceSubscriptions: [STATUS_URI] }, { name: 'status' }),
        listChanged('tools'),
        expect('FILTER', 'tools/list_changed is withheld, so the agent keeps its tool list',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 0 && e.parts.length === 0),
        stop(),
      ]),
      scene('Two subscriptions share one channel', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ toolsListChanged: true }, { name: 'tools' }),
        listen({ resourceSubscriptions: [STATUS_URI] }, { name: 'status' }),
        expect('ID', 'each subscription has its own request id', (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.id === 3),
        resourceUpdated(STATUS_URI),
        expect('ID', 'the update reaches only the subscription that asked, tagged with its id',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.join() === '3' && last(e).params.uri === STATUS_URI && last(e).params._meta[SUB] === 3),
        listChanged('tools'),
        expect('ID', 'the tools notification reaches only the tools subscription',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.join() === '2' && last(e).params._meta[SUB] === 2),
        stop(),
      ]),
      scene('Cancelling, server shutdown, and a dropped transport', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ toolsListChanged: true }, { name: 'a' }),
        listen({ toolsListChanged: true }, { name: 'b' }),
        listen({ toolsListChanged: true }, { name: 'c' }),
        endListen('a', 'cancel'),
        expect('END', 'the client cancels with notifications/cancelled naming the listen request',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => last(e).method === 'notifications/cancelled' && last(e).params.requestId === e.id),
        endListen('b', 'server'),
        expect('END', 'a graceful server close answers the listen request, with subscriptionId in _meta',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => last(e).id === e.id && last(e).result.resultType === 'complete' && last(e).result._meta[SUB] === e.id),
        endListen('c', 'drop'),
        expect('END', 'a drop carries no response and tells the client to listen again',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => !e.wire && /MUST re-send subscriptions\/listen/.test(e.warn)),
        listChanged('tools'),
        expect('END', 'nothing is delivered once every subscription has ended',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 0),
        stop(),
      ]),
      scene('A reconnect drops the subscription', [
        start('s1', { mcp: { client: 'modern' } }),
        listen({ toolsListChanged: true }, { name: 'tools' }),
        connect({ client: 'modern' }),
        expect('END', 'the server kept no subscription across the reconnect',
          (_s, _l, _t, _h, _p, c) => /MUST re-send subscriptions\/listen/.test(c.warn)),
        listChanged('tools'),
        expect('END', 'so the notification goes nowhere until the client listens again',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 0),
        listen({ toolsListChanged: true }, { name: 'tools-again' }),
        listChanged('tools'),
        expect('END', 'after listening again it is delivered',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.delivered.length === 1),
        stop(),
      ]),
      scene('Legacy connection and request-scoped types', [
        start('s1', { mcp: { client: 'legacy' } }),
        listen({ toolsListChanged: true }),
        expect('ERA', 'a legacy connection answers method-not-found',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => !e.ok && e.rpcError.code === -32601),
        connect({ client: 'modern' }),
        listen({ progress: true }),
        expect('ERA', 'progress is request-scoped and is flagged when put in a filter',
          (_s, _l, _t, _h, _p, _c, { subscription: e }) => e.problems.length === 1 && /request-scoped/.test(e.problems[0])),
        stop(),
      ]),
    ],
  },
});
