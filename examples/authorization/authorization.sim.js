// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Authorization — MCP authorization (spec 2026-07-28), HTTP transports only.
//   The user sees the browser sign-in; the agent sees nothing: the token never enters its context.
//   authorize() replays 401 + WWW-Authenticate -> RFC 9728 metadata -> registration -> OAuth 2.1 code
//   flow with PKCE and the RFC 8707 resource parameter -> RFC 9207 iss check, with the token stored per
//   issuer. A 403 insufficient_scope is a step-up. A stdio server takes credentials from the environment.
const { start, user, call, say, stop, authorize, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const SERVER = 'https://ledger.example.com/mcp';
const ISSUER = 'https://login.example.com';
const prm = { authorization_servers: [ISSUER] };
const as = { issuer: ISSUER, client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true };

AgentSim.define({
  name: 'Authorization',
  server: 'ledger',
  harness: 'claude-code',
  requirements: {
    'AUTH-FLOW': 'A 401 challenge leads to browser consent and a token kept per issuer; the agent never sees it.',
    'AUTH-STEPUP': 'A 403 insufficient_scope challenge asks for wider scope from the same issuer.',
    'AUTH-DENY': 'A denied consent leaves the server unavailable and no token stored.',
    'AUTH-ISS': 'A redirect whose iss is not the issuer is rejected.',
    'AUTH-STDIO': 'A stdio server takes credentials from the environment, not OAuth.',
  },
  worlds: { 'No entries yet': () => ({ entries: [] }) },
  tools: {
    post: {
      implements: ['AUTH-FLOW', 'AUTH-STEPUP', 'AUTH-DENY', 'AUTH-ISS', 'AUTH-STDIO'],
      doc: 'Posts a ledger entry.',
      example: {},
      run(s) { s.entries.push('e'); return { posted: s.entries.length }; },
    },
  },
  scenes: {
    'No entries yet': [
      scene('Sign in on the first call', [
        start('s1'),
        user('Post an entry.'),
        authorize({ server: SERVER, scope: 'ledger.read', prm, as }),
        expect('AUTH-FLOW', 'consent granted, no problems, nothing in the agent context',
          (s, r, t, h, p, c, { auth: a }) => a.authorized && a.problems.length === 0 && a.parts.length === 0 && a.status === 401),
        call('post'),
        say('Posted.'),
        stop(),
      ], [
        scene('A write needs more scope', [
          authorize({ server: SERVER, scope: 'ledger.write', challenge: 'insufficient_scope', prm, as }),
          expect('AUTH-STEPUP', 'step-up kept read and added write', (s, r, t, h, p, c, { auth: a }) => a.status === 403 && a.scope === 'ledger.read ledger.write'),
          say('Posted with write access.'),
          stop(),
        ]),
        scene('Mixed-up redirect is rejected', [
          authorize({ server: SERVER, scope: 'ledger.read', prm, as, iss: 'https://evil.example.net' }),
          expect('AUTH-ISS', 'the client refused the redirect', (s, r, t, h, p, c, { auth: a }) => !a.authorized && a.problems.some((x) => /RFC 9207/.test(x))),
          say('The sign-in was rejected.'),
          stop(),
        ]),
      ]),
      scene('User denies consent', [
        start('s1'),
        user('Post an entry.'),
        authorize({ server: SERVER, scope: 'ledger.read', prm, as, consent: 'deny' }),
        expect('AUTH-DENY', 'denied, with no problem in the flow itself', (s, r, t, h, p, c, { auth: a }) => a.consent === 'deny' && a.problems.length === 0),
        say('You declined the sign-in, so I cannot post.'),
        stop(),
      ]),
      scene('A stdio server uses the environment', [
        start('s1', { env: { LEDGER_TOKEN: 'from-env' } }),
        user('Post an entry.'),
        authorize({ server: 'stdio://ledger', transport: 'stdio', prm, as }),
        expect('AUTH-STDIO', 'authorization is flagged as not applicable to stdio', (s, r, t, h, p, c, { auth: a }) => a.problems.some((x) => /HTTP transports only/.test(x))),
        stop(),
      ]),
    ],
  },
});
