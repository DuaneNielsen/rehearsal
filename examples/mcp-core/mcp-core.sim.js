// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Deploy Desk — the MCP 2026-07-28 stateless core, as the user and the agent see it.
//
// No initialize handshake: the client probes with server/discover, every request carries
// _meta io.modelcontextprotocol/{protocolVersion, clientCapabilities, clientInfo}, every result
// carries resultType and _meta serverInfo. The scenes show what each side sees when the eras
// match, when versions mismatch (-32022 and a retry), when a capability is missing (-32021),
// and when a legacy client meets a modern-only server or a modern client meets an old build.
const { start, user, call, say, stop, note, connect, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const META = AgentSim.META;
const reqOf = (ev) => ev && ev.wire && ev.wire[0].msg;
const resOf = (ev) => ev && ev.wire && ev.wire[ev.wire.length - 1].msg;

AgentSim.define({
  name: 'Deploy Desk (MCP stateless core)',
  server: 'deploy_desk',
  harness: 'claude-code',

  intent: {
    summary: 'A small deploy server used to show the 2026-07-28 MCP stateless core: discovery, per-request metadata, result types, version and capability errors, and era compatibility.',
  },

  requirements: {
    DISCOVER: 'The server answers server/discover with its supported versions, capabilities, serverInfo, instructions and cache hints; the instructions reach the agent.',
    META: 'Every request carries _meta protocolVersion and clientCapabilities (clientInfo too), and every result carries resultType "complete" and _meta serverInfo.',
    VERSION: 'A request for a version the server does not speak gets -32022 naming the supported versions, and the client retries with a mutual one instead of falling back to initialize.',
    CAPABILITY: 'approve_deploy needs the elicitation client capability; without it the server answers -32021 naming it and nothing is approved.',
    ERA: 'A legacy client is refused at initialize with the supported versions named; a modern-only client fails against the old legacy build while a dual-era client falls back to initialize.',
    STATUS: 'status reports the build that is live and the one waiting for approval.',
  },

  // The server's protocol declaration. The old build (world "Old build") is legacy-only.
  mcp: {
    implements: ['DISCOVER', 'META', 'VERSION', 'ERA'],
    versions: (s) => (s.oldBuild ? ['2025-11-25'] : ['2026-07-28']),
    serverInfo: { name: 'deploy-desk', version: '3.0.0' },
    instructions: 'Call status before approve_deploy. Approval asks the user to confirm.',
    ttlMs: 60000,
    cacheScope: 'public',
  },

  worlds: {
    Current: () => ({ live: 41, pending: 42, approved: [] }),
    'Old build': () => ({ live: 41, pending: 42, approved: [], oldBuild: true }),
  },

  tools: {
    status: {
      implements: ['STATUS'],
      doc: 'Show the live build and the build waiting for approval.',
      example: {},
      run: (s) => ({ live: s.live, pending: s.pending }),
    },
    approve_deploy: {
      implements: ['CAPABILITY'],
      doc: 'Approve the pending build for deploy (asks the user to confirm).',
      example: { build: 42 },
      requires: { elicitation: {} },
      run(s, a) {
        if (Number(a.build) !== s.pending) throw new Error(`build ${a.build} is not pending`);
        s.approved.push(s.pending);
        s.live = s.pending;
        s.pending = null;
        return { approved: s.live };
      },
    },
  },

  scenes: {
    Current: [
      scene('Modern client discovers the server and calls a tool', [
        start('m1', { mcp: { client: 'modern', clientInfo: { name: 'claude-code', version: '3.0.0' } } }),
        expect('DISCOVER', 'discover succeeds on 2026-07-28 with versions, serverInfo and cache hints',
          (_s, _l, _t, _h, _p, c) => {
            const r = resOf(c).result;
            return c.ok && c.era === 'modern' && reqOf(c).method === 'server/discover'
              && r.resultType === 'complete' && r.supportedVersions.join() === '2026-07-28'
              && r._meta[META.serverInfo].name === 'deploy-desk' && r.ttlMs === 60000 && r.cacheScope === 'public';
          }),
        expect('DISCOVER', 'the server instructions are in the agent context',
          (_s, _l, _t, _h, _p, c) => c.parts.some((p) => /Call status before approve_deploy/.test(p.text))),
        expect('ERA', 'no initialize is sent', (_s, _l, _t, _h, _p, c) => c.wire.every((w) => w.msg.method !== 'initialize')),
        user('What is waiting to deploy?'),
        call('status'),
        expect('META', 'tools/call carries the required _meta', (_s, _l, t) => {
          const m = reqOf(t).params._meta;
          return m[META.protocolVersion] === '2026-07-28' && typeof m[META.clientCapabilities] === 'object' && m[META.clientInfo].name === 'claude-code';
        }),
        expect('META', 'the result carries resultType and serverInfo', (_s, _l, t) => {
          const r = resOf(t).result;
          return r.resultType === 'complete' && r._meta[META.serverInfo].version === '3.0.0';
        }),
        expect('STATUS', 'status shows live 41, pending 42', (_s, last) => last.live === 41 && last.pending === 42),
        say('Build 42 is waiting; 41 is live.'),
        stop(),
      ], [
        scene('Approve without the elicitation capability', [
          user('Approve 42.'),
          call('approve_deploy', { build: 42 }),
          expect('CAPABILITY', 'the server answers -32021 naming elicitation', (_s, _l, t) => t.rpcError
            && t.rpcError.code === -32021 && 'elicitation' in t.rpcError.data.requiredCapabilities),
          expect('CAPABILITY', 'nothing is approved', (s) => s.pending === 42 && s.approved.length === 0),
          say('The client did not declare elicitation, so the server cannot ask you to confirm; nothing was approved.'),
          stop(),
        ]),
      ]),
      scene('Client that declares elicitation approves the deploy', [
        start('m2', { mcp: { client: 'modern', capabilities: { elicitation: { form: {} } } } }),
        user('Approve 42.'),
        call('approve_deploy', { build: 42 }),
        note('The confirmation itself is a multi round-trip request (input_required), modelled by the MRTR row, not here.'),
        expect('CAPABILITY', 'with elicitation declared the tool runs', (s, _l, t) => !t.error && s.live === 42 && s.approved.join() === '42'),
        say('Approved: 42 is live.'),
        stop(),
      ]),
      scene('Newer client retries on the version the server speaks', [
        start('m3', { mcp: { client: 'modern', versions: ['2027-01-15', '2026-07-28'] } }),
        expect('VERSION', 'the first probe gets -32022 with supported and requested', (_s, _l, _t, _h, _p, c) => {
          const e = c.wire[1].msg.error;
          return e.code === -32022 && e.data.requested === '2027-01-15' && e.data.supported.join() === '2026-07-28';
        }),
        expect('VERSION', 'the retry uses 2026-07-28 and connects without initialize', (_s, _l, _t, _h, _p, c) => c.ok
          && c.protocol === '2026-07-28' && c.wire.length === 4 && c.wire.every((w) => w.msg.method !== 'initialize')),
        user('Status?'),
        call('status'),
        expect('META', 'later requests use the agreed version', (_s, _l, t) => reqOf(t).params._meta[META.protocolVersion] === '2026-07-28'),
        say('41 live, 42 pending.'),
        stop(),
      ]),
      scene('Legacy client is refused at initialize', [
        start('l1', { mcp: { client: 'legacy', legacyProtocol: '2025-11-25' } }),
        expect('ERA', 'initialize is rejected and the error names 2026-07-28', (_s, _l, _t, _h, _p, c) => !c.ok
          && reqOf(c).method === 'initialize' && /2026-07-28/.test(resOf(c).error.message) && resOf(c).error.data.supported.includes('2026-07-28')),
        expect('ERA', 'the user is told why the server failed', (_s, _l, _t, _h, _p, c) => /failed to connect · deploy_desk/.test(c.user)),
        user('What is waiting to deploy?'),
        call('status'),
        expect('ERA', 'the agent has no such tool', (_s, _l, t) => /No such tool available/.test(t.error)),
        say('The deploy_desk server is not connected; it needs a client that speaks MCP 2026-07-28.'),
        stop(),
      ]),
    ],
    'Old build': [
      scene('Modern-only client against the old build', [
        start('o1', { mcp: { client: 'modern' } }),
        expect('ERA', 'discover gets a non-modern error and the client stops', (_s, _l, _t, _h, _p, c) => !c.ok
          && c.wire.length === 2 && resOf(c).error.code === -32601 && /looks legacy/.test(c.error)),
        say('deploy_desk is an old build that only speaks the initialize handshake.'),
        stop(),
      ]),
      scene('Dual-era client falls back to initialize', [
        start('o2', { mcp: { client: 'dual' } }),
        expect('ERA', 'discover fails, initialize succeeds on 2025-11-25', (_s, _l, _t, _h, _p, c) => c.ok && c.era === 'legacy'
          && c.protocol === '2025-11-25' && c.wire.map((w) => w.msg.method).filter(Boolean).join() === 'server/discover,initialize'),
        user('Status?'),
        call('status'),
        expect('META', 'legacy requests carry no _meta and results no resultType', (_s, _l, t) => !reqOf(t).params._meta && resOf(t).result.resultType === undefined),
        say('41 live, 42 pending (over the legacy handshake).'),
        stop(),
      ]),
    ],
  },
});
