// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Deploy Desk — what MCP 2026-07-28 deprecated and removed, as the user and the agent see it.
//
// Deprecated, still working: roots and sampling (only as inputRequests inside an input_required
// result), logging (request-scoped notifications/message, only for a request whose _meta carried
// io.modelcontextprotocol/logLevel). Removed: ping, logging/setLevel, notifications/roots/list_changed,
// the initialize handshake, resources/subscribe and resources/unsubscribe. Each step that touches one
// flags it on its event (ev.deprecations): a warning for deprecated, an error for removed on a modern
// connection; analyze() lists the requirements that rest on them.
const { start, user, say, stop, mrtr, logCall, removed, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const MODERN = { mcp: { client: 'modern', capabilities: { roots: {}, sampling: {} } } };
const LEGACY = { mcp: { client: 'legacy' } };
const ROOTS = { roots: [{ uri: 'file:///work/app', name: 'app' }] };
const SUMMARY = { role: 'assistant', content: { type: 'text', text: 'Ships the cache fix.' }, model: 'claude-sonnet-5', stopReason: 'endTurn' };

const flags = (ev) => ((ev && ev.deprecations) || []).map((f) => `${f.method}:${f.level}`);
const lines = (ev) => ev.wire.filter((w) => w.msg.method === 'notifications/message').map((w) => w.msg.params);
const levels = (ev) => lines(ev).map((p) => p.level);

AgentSim.define({
  name: 'Deploy Desk (deprecated and removed MCP features)',
  server: 'deploy_desk',
  harness: 'claude-code',

  intent: {
    summary: 'A deploy server that still uses roots, sampling and logging, to show how the simulator flags a requirement resting on a deprecated feature (warning) or a removed one (error).',
  },

  requirements: {
    'DEP-INPUT': 'Roots and sampling reach the client only as inputRequests inside an input_required result; each is flagged deprecated (warning).',
    'DEP-INCLUDE': 'sampling includeContext thisServer/allServers is flagged deprecated; omitting it is clean.',
    'DEP-LOG-OPTIN': 'The server sends notifications/message only for a request whose _meta carried io.modelcontextprotocol/logLevel, at or above that level.',
    'DEP-LOG-AGENT': 'The user may see log lines; the agent sees only the tool result.',
    'DEP-SETLEVEL': 'logging/setLevel is removed: rejected on a modern connection, still the way a legacy connection sets its level.',
    'DEP-REMOVED': 'ping, notifications/roots/list_changed, initialize and resources/subscribe are removed; a modern server rejects or ignores them.',
    'DEPLOY': 'deploy ships the current build.',
  },

  mcp: {
    implements: ['DEP-LOG-OPTIN', 'DEP-REMOVED'],
    versions: ['2026-07-28', '2025-11-25'],
    serverInfo: { name: 'deploy-desk', version: '1.0.0' },
    logging: true,
  },

  worlds: { Ready: () => ({ build: '41', deployed: [] }) },

  tools: {
    plan: {
      implements: ['DEP-INPUT', 'DEP-INCLUDE'],
      doc: 'Plan a deploy: asks the client for its roots and a sampled summary.',
      example: {},
      run(s, a, ctx) {
        const r = ctx.inputResponses || {};
        if (!r.workspace) {
          const params = { messages: [{ role: 'user', content: { type: 'text', text: `Summarise build ${s.build}.` } }], maxTokens: 60 };
          if (a.context) params.includeContext = 'thisServer';
          return ctx.inputRequired({ inputRequests: { workspace: { method: 'roots/list' }, summary: { method: 'sampling/createMessage', params } } });
        }
        return { root: r.workspace.roots[0].uri, summary: r.summary.content.text };
      },
    },
    deploy: {
      implements: ['DEPLOY', 'DEP-LOG-OPTIN', 'DEP-LOG-AGENT', 'DEP-SETLEVEL'],
      logs: true,
      doc: 'Deploy the current build, logging its steps.',
      example: {},
      run(s, a, ctx) {
        ctx.log('debug', 'reading manifest', 'deploy');
        ctx.log('info', { step: 'upload', build: s.build }, 'deploy');
        ctx.log('error', 'mirror is slow', 'deploy');
        s.deployed.push(s.build);
        return { deployed: s.build };
      },
    },
  },

  invariants: [
    {
      tests: 'DEP-LOG-AGENT',
      label: 'no log line reaches the agent',
      check: (ev) => (ev.logging ? ev.parts.every((p) => !/mirror is slow|reading manifest/.test(p.text)) : undefined),
    },
  ],

  scenes: {
    Ready: [
      scene('Modern client', [start('s1', MODERN), user('Plan and deploy build 41.')], [
        scene('Roots and sampling still work, flagged deprecated', [
          mrtr('plan', {}, [{ workspace: ROOTS, summary: SUMMARY }]),
          expect('DEP-INPUT', 'both arrive as inputRequests, flagged as warnings', (s, r, ev) =>
            ev.completed && flags(ev).join() === 'roots/list:warning,sampling/createMessage:warning' && /deprecated/.test(ev.warn)),
          say('Planned: ships the cache fix.'),
          stop(),
        ]),
        scene('includeContext is flagged too', [
          mrtr('plan', { context: true }, [{ workspace: ROOTS, summary: SUMMARY }]),
          expect('DEP-INCLUDE', 'sampling.includeContext joins the flags', (s, r, ev) => flags(ev).includes('sampling.includeContext:warning')),
          say('Planned.'),
          stop(),
        ]),
        scene('Logs only when the request asks', [
          logCall('deploy', {}, { logLevel: 'info' }),
          expect('DEP-LOG-OPTIN', 'info and error arrive, debug does not; _meta carried the level', (s, r, ev) =>
            levels(ev).join() === 'info,error' && ev.wire[0].msg.params._meta['io.modelcontextprotocol/logLevel'] === 'info'
            && ev.logging.mode === 'meta' && ev.logging.dropped === 1),
          expect('DEP-LOG-AGENT', 'the agent saw one tool_use and one tool_result', (s, r, ev) => ev.parts.length === 2 && s.deployed.length === 1),
          expect('DEPLOY', 'build 41 went out', (s) => s.deployed.join() === '41'),
          say('Deployed build 41.'),
          stop(),
        ]),
        scene('No log level, no log lines', [
          logCall('deploy', {}),
          expect('DEP-LOG-OPTIN', 'the server MUST NOT send notifications/message', (s, r, ev) => lines(ev).length === 0 && ev.logging.dropped === 3),
          say('Deployed build 41.'),
          stop(),
        ]),
        scene('logging/setLevel is gone', [
          logCall('deploy', {}, { setLevel: 'debug', expectRejected: true }),
          expect('DEP-SETLEVEL', 'rejected with -32601, flagged as an error, and no lines came', (s, r, ev) =>
            ev.logging.setLevelRejected && ev.wire[1].msg.error.code === -32601 && flags(ev).includes('logging/setLevel:error') && lines(ev).length === 0),
          say('Deployed build 41.'),
          stop(),
        ]),
        scene('Removed requests are rejected', [
          removed('ping', { expectRejected: true, implements: ['DEP-REMOVED'] }),
          expect('DEP-REMOVED', 'ping gets -32601', (s, r, ev, h, p, c, last) => last.removed.outcome === 'rejected' && last.removed.rpcError.code === -32601),
          removed('notifications/roots/list_changed', { expectRejected: true, implements: ['DEP-REMOVED'] }),
          expect('DEP-REMOVED', 'the notification is ignored', (s, r, ev, h, p, c, last) => last.removed.outcome === 'ignored' && flags(last.removed).join() === 'notifications/roots/list_changed:error'),
          removed('initialize', { expectRejected: true, params: { protocolVersion: '2025-11-25' }, implements: ['DEP-REMOVED'] }),
          expect('DEP-REMOVED', 'a dual server still answers initialize for a legacy client', (s, r, ev, h, p, c, last) => last.removed.outcome === 'served'),
          stop(),
        ]),
      ]),
      scene('Legacy client', [start('s2', LEGACY), user('Deploy build 41.')], [
        scene('logging/setLevel still sets the level', [
          logCall('deploy', {}, { setLevel: 'error' }),
          expect('DEP-SETLEVEL', 'the level took: only the error line, flagged as warnings', (s, r, ev) =>
            ev.logging.mode === 'setLevel' && levels(ev).join() === 'error' && flags(ev).includes('logging/setLevel:warning')),
          say('Deployed build 41.'),
          stop(),
        ]),
        scene('ping still works here, flagged legacy-only', [
          removed('ping', { implements: ['DEP-REMOVED'] }),
          expect('DEP-REMOVED', 'served, and the flag is a warning', (s, r, ev, h, p, c, last) => last.removed.outcome === 'served' && flags(last.removed).join() === 'ping:warning'),
          stop(),
        ]),
      ]),
    ],
  },
});
