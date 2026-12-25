// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Completion — MCP argument completion (spec 2026-07-28), modelled as a user-side step.
//   While the user fills a prompt argument or a resource-template variable, the harness asks
//   completion/complete and shows the suggestions. The user sees the dropdown; the agent sees nothing.
const { start, stop, complete, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const LANGS = ['python', 'pytorch', 'pyside', 'javascript', 'java', 'go', 'rust'];
const FRAMEWORKS = { python: ['flask', 'django', 'fastapi'], javascript: ['express', 'next'] };

AgentSim.define({
  name: 'Completion',
  server: 'review',
  harness: 'claude-code',
  mcp: { implements: ['CMP-CAP'], versions: ['2026-07-28'] },
  requirements: {
    'CMP-CAP': 'The server declares the completions capability and answers completion/complete.',
    'CMP-PROMPT': 'Typing in a prompt argument gets ranked suggestions for that prefix.',
    'CMP-CONTEXT': 'Already-filled arguments (context.arguments) narrow the next argument.',
    'CMP-TEMPLATE': 'A resource-template variable is completed through ref/resource.',
    'CMP-LIMIT': 'At most 100 values come back; total and hasMore say the rest exists.',
    'CMP-ERROR': 'An unknown prompt is -32602; a valid argument with no completer gives no values.',
    'CMP-USER': 'The user sees the suggestions; the agent sees nothing and no prompt runs.',
  },
  worlds: { Repo: () => ({ ran: 0 }) },
  tools: {
    status: { implements: ['CMP-CAP'], doc: 'Reports the repository state.', example: {}, run: () => ({ dirty: false }) },
  },
  prompts: {
    'code-review': {
      implements: ['CMP-PROMPT'],
      arguments: [{ name: 'language', required: true }, { name: 'framework' }, { name: 'note' }],
      get: (s, a) => { s.ran++; return `Review this ${a.language} code.`; },
    },
  },
  resourceTemplates: {
    file: { implements: ['CMP-TEMPLATE'], uriTemplate: 'file:///{path}', name: 'Source file', read: (s, v) => `contents of ${v.path}` },
  },
  completions: {
    language: {
      implements: ['CMP-PROMPT', 'CMP-USER', 'CMP-ERROR'], ref: { type: 'ref/prompt', name: 'code-review' }, argument: 'language',
      complete: (s, v) => LANGS.filter((l) => l.startsWith(v)),
    },
    framework: {
      implements: ['CMP-CONTEXT'], ref: { type: 'ref/prompt', name: 'code-review' }, argument: 'framework',
      complete: (s, v, { context }) => (FRAMEWORKS[(context.arguments || {}).language] || []).filter((f) => f.startsWith(v)),
    },
    path: {
      implements: ['CMP-TEMPLATE', 'CMP-LIMIT'], ref: { type: 'ref/resource', uri: 'file:///{path}' }, argument: 'path',
      complete: (s, v) => Array.from({ length: 120 }, (_, i) => `src/file${i}.js`).filter((p) => p.startsWith(v)),
    },
  },
  scenes: {
    Repo: [
      scene('User types a prompt argument', [
        start('s1', { mcp: { client: 'modern' } }),
        complete('code-review', 'language', 'py'),
        expect('CMP-PROMPT', 'three languages start with py, ranked as the server listed them',
          (s, r, t, h, p, c, last) => last.completion.values.join() === 'python,pytorch,pyside'),
        expect('CMP-USER', 'nothing reached the agent and no prompt ran', (s, r, t, h, p, c, last) => s.ran === 0 && last.completion.parts.length === 0),
        expect('CMP-CAP', 'the server answered completion/complete on the wire', (s, r, t, h, p, conn) => !!conn && conn.ok),
        stop(),
      ]),
      scene('An earlier argument narrows the next', [
        start('s1', { mcp: { client: 'modern' } }),
        complete('code-review', 'framework', 'f', { context: { arguments: { language: 'python' } } }),
        expect('CMP-CONTEXT', 'only python frameworks starting with f', (s, r, t, h, p, c, last) => last.completion.values.join() === 'flask,fastapi'),
        complete('code-review', 'framework', '', { context: { arguments: { language: 'javascript' } } }),
        expect('CMP-CONTEXT', 'javascript gets its own list', (s, r, t, h, p, c, last) => last.completion.values.join() === 'express,next'),
        stop(),
      ]),
      scene('A resource template variable', [
        start('s1', { mcp: { client: 'modern' } }),
        complete({ type: 'ref/resource', uri: 'file:///{path}' }, 'path', 'src/'),
        expect('CMP-TEMPLATE', 'the template variable was completed', (s, r, t, h, p, c, last) => last.completion.values[0] === 'src/file0.js'),
        expect('CMP-LIMIT', '100 of 120 come back with hasMore', (s, r, t, h, p, c, last) => last.completion.values.length === 100 && last.completion.total === 120 && last.completion.hasMore === true),
        stop(),
      ]),
      scene('Unknown prompt and an argument nobody completes', [
        start('s1', { mcp: { client: 'modern' } }),
        complete('nope', 'language', 'p'),
        expect('CMP-ERROR', 'an unknown prompt is -32602', (s, r, t, h, p, c, last) => last.completion.rpcError.code === -32602),
        complete('code-review', 'note', 'x'),
        expect('CMP-ERROR', 'a valid argument with no completer returns no values, not an error', (s, r, t, h, p, c, last) => !last.completion.error && last.completion.values.length === 0),
        stop(),
      ]),
    ],
  },
});
