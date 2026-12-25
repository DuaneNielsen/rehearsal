// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Resources — MCP resources (spec 2026-07-28), modelled as context the HOST or USER picks.
//   Listing fills the user's picker and puts nothing in the agent's context. A read is what attaches
//   content: by the user (an @-mention) it arrives as user context, by the agent it is a tool result.
//   Lists are paginated and carry ttlMs/cacheScope; a missing resource is -32602, never empty
//   contents; a read may ask the user for input (input_required); updates arrive on a
//   subscriptions/listen stream and are dropped when nobody listens.
const { start, user, say, stop, expect, listResources, readResource, watchResources, resourceNotify } = AgentSim.steps;
const scene = AgentSim.scene;

const tokenForm = {
  message: 'Which deploy environment should the runbook cover?',
  requestedSchema: { type: 'object', properties: { env: { type: 'string', enum: ['staging', 'prod'], title: 'Environment' } }, required: ['env'] },
};

AgentSim.define({
  name: 'Resources',
  server: 'docs',
  harness: 'claude-code',
  requirements: {
    'RES-PICK': 'Listing resources fills the user\'s picker and puts nothing in the model\'s context.',
    'RES-READ': 'Reading a resource attaches its contents where the reader sits (user context or tool result).',
    'RES-TEMPLATE': 'A URI template serves a family of resources the list does not enumerate.',
    'RES-MISSING': 'A missing resource is an error (-32602), never empty contents.',
    'RES-AUDIENCE': 'Annotations steer who a resource is for: user-only is not fed to the model unprompted.',
    'RES-NOTIFY': 'Updates reach the client only over a subscriptions/listen stream that asked for them.',
    'RES-INPUT': 'A read may need user input first (input_required), and a refusal ends the read.',
  },
  worlds: { Docs: () => ({ readme: 'Welcome to the docs server.' }) },
  mcp: { implements: ['RES-PICK'], versions: ['2026-07-28'] },
  resourcesConfig: { pageSize: 2, ttlMs: 300000, cacheScope: 'public', listChanged: true, subscribe: true },
  resources: {
    readme: {
      implements: ['RES-READ', 'RES-PICK', 'RES-NOTIFY'], uri: 'docs://readme', name: 'README', title: 'Project README',
      mimeType: 'text/markdown', annotations: { audience: ['user', 'assistant'], priority: 0.9, lastModified: '2026-11-20T10:00:00Z' },
      text: (s) => s.readme,
    },
    changelog: { implements: ['RES-PICK'], uri: 'docs://changelog', name: 'Changelog', mimeType: 'text/markdown', text: '## 1.2.0\n- resources demo' },
    scratch: {
      implements: ['RES-AUDIENCE'], uri: 'docs://agent-notes', name: 'Agent notes', mimeType: 'text/plain',
      annotations: { audience: ['assistant'], priority: 0.2 }, text: 'Prefer short answers.',
    },
    runbook: {
      implements: ['RES-INPUT'], uri: 'docs://runbook', name: 'Runbook', mimeType: 'text/markdown', ask: tokenForm,
      text: 'Deploy runbook (see template for the environment).',
    },
  },
  resourceTemplates: {
    page: {
      implements: ['RES-TEMPLATE', 'RES-MISSING'], uriTemplate: 'docs://pages/{slug}', name: 'Doc page', mimeType: 'text/markdown',
      read: (s, v) => ({ intro: '# Intro\nStart here.', usage: '# Usage\nRun it.' }[v.slug] || null),
    },
  },
  scenes: {
    Docs: [
      scene('User browses and attaches', [
        start('s1', { mcp: { client: 'modern' } }),
        listResources(),
        expect('RES-PICK', 'the picker lists user-facing resources and the agent saw nothing', (s, r, t) => t.shown.length === 3 && t.parts.length === 0 && !t.shown.includes('docs://agent-notes')),
        readResource('docs://readme', { by: 'user' }),
        expect('RES-READ', 'the contents arrived as user context', (s, r, t) => t.parts[0].role.startsWith('user · attached resource') && t.resultText.includes('Welcome')),
        say('Read the README.'),
        stop(),
      ]),
      scene('Template reads and a missing page', [
        start('s1', { mcp: { client: 'modern' } }),
        listResources({ templates: true }),
        readResource('docs://pages/intro', { by: 'agent' }),
        expect('RES-TEMPLATE', 'the template served a page the list never named', (s, r, t) => t.ok && t.resultText.includes('Start here')),
        readResource('docs://pages/nope', { by: 'agent' }),
        expect('RES-MISSING', 'the missing page is -32602, not empty contents', (s, r, t) => !t.ok && t.rpcError.code === -32602),
        stop(),
      ]),
      scene('Audience annotation', [
        start('s1', { mcp: { client: 'modern' } }),
        readResource('docs://agent-notes', { by: 'user' }),
        expect('RES-AUDIENCE', 'a user pick of an assistant-only resource is flagged', (s, r, t) => t.problems.length === 1),
        stop(),
      ]),
      scene('Read asks the user first', [
        // The client declares elicitation, so the server may ask it (input_required) for the env.
        start('s1', { mcp: { client: 'modern', capabilities: { elicitation: {} } } }),
        readResource('docs://runbook', { by: 'user', answer: { action: 'accept', content: { env: 'staging' } } }),
        expect('RES-INPUT', 'input_required then a completed read', (s, r, t) => t.ok && t.wire.length === 4 && t.inputRequired.resultType === 'input_required'),
        readResource('docs://runbook', { by: 'user', answer: { action: 'decline' } }),
        expect('RES-INPUT', 'a declined question ends the read', (s, r, t) => !t.ok && t.declined === true),
        stop(),
      ]),
      scene('Updates need a listen stream', [
        start('s1', { mcp: { client: 'modern' } }),
        resourceNotify('updated', 'docs://readme'),
        expect('RES-NOTIFY', 'with no stream the update is dropped', (s, r, t) => t.delivered === false),
        watchResources({ uris: ['docs://readme'], list: true }),
        resourceNotify('updated', 'docs://readme'),
        expect('RES-NOTIFY', 'a watched uri is delivered', (s, r, t) => t.delivered === true),
        resourceNotify('list_changed'),
        expect('RES-NOTIFY', 'the list change is delivered', (s, r, t) => t.delivered === true),
        resourceNotify('updated', 'docs://changelog'),
        expect('RES-NOTIFY', 'an unwatched uri is dropped', (s, r, t) => t.delivered === false),
        stop(),
      ]),
    ],
  },
});
