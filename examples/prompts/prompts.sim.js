// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Prompts — MCP prompts (spec 2026-07-28), modelled as a user-side step, not an agent tool call.
//   The user invokes a server prompt (a slash command); the harness calls prompts/get and the
//   returned messages enter the conversation. The user sees the command; the agent sees the messages.
const { start, say, stop, prompt, expect } = AgentSim.steps;
const scene = AgentSim.scene;

AgentSim.define({
  name: 'Prompts',
  server: 'review',
  harness: 'claude-code',
  mcp: { implements: ['PRM-CAP'], versions: ['2026-07-28'] },
  requirements: {
    'PRM-CAP': 'The server declares the prompts capability and answers prompts/get.',
    'PRM-USER': 'A prompt is invoked by the user and its messages reach the agent without a tool call.',
    'PRM-ARGS': 'Prompt arguments reach the prompt; a missing required argument is -32602.',
    'PRM-CONTENT': 'Prompt messages can carry text, embedded resources and resource links.',
    'PRM-NAME': 'An unknown prompt name is -32602.',
    'PRM-INPUT': 'A prompt may ask the user for input (input_required) and completes on the retried prompts/get.',
  },
  worlds: { Repo: () => ({ diff: 'diff --git a/app.js b/app.js\n+console.log(1)', used: [], notes: [] }) },
  tools: {
    status: { implements: ['PRM-CAP'], doc: 'Reports the repository state.', example: {}, run: () => ({ dirty: true }) },
  },
  prompts: {
    'review-diff': {
      implements: ['PRM-USER', 'PRM-ARGS', 'PRM-CONTENT', 'PRM-NAME'],
      title: 'Review a diff',
      description: 'Asks for a review of the working diff at a chosen depth.',
      arguments: [
        { name: 'depth', description: 'quick or thorough', required: true },
        { name: 'focus', description: 'what to look at' },
      ],
      get(s, a) {
        s.used.push(a.depth);
        return {
          description: 'Review the working diff',
          messages: [
            { role: 'user', content: { type: 'text', text: `Do a ${a.depth} review${a.focus ? ` focused on ${a.focus}` : ''}.` } },
            { role: 'user', content: { type: 'resource', resource: { uri: 'diff://working', mimeType: 'text/x-diff', text: s.diff } } },
            { role: 'user', content: { type: 'resource_link', uri: 'file:///repo/STYLE.md', name: 'STYLE.md' } },
          ],
        };
      },
    },
    'release-notes': {
      implements: ['PRM-INPUT'],
      title: 'Draft release notes',
      description: 'Asks who the notes are for, then drafts them from the diff.',
      // MRTR (2026-07-28): the first prompts/get answers input_required with an elicitation; the
      // client retries with the user's answer under the same key and the requestState echoed.
      get(s, a, ctx) {
        const ans = ctx.inputResponses && ctx.inputResponses.audience;
        if (!ans) {
          return ctx.inputRequired({
            inputRequests: {
              audience: {
                method: 'elicitation/create',
                params: {
                  message: 'Who are these release notes for?',
                  requestedSchema: { type: 'object', properties: { audience: { type: 'string', enum: ['customers', 'engineers'] } }, required: ['audience'] },
                },
              },
            },
            requestState: 'notes-1',
          });
        }
        s.notes.push(ans.content.audience);
        return `Draft release notes for ${ans.content.audience} from this diff:\n${s.diff}`;
      },
    },
  },
  scenes: {
    Repo: [
      scene('Prompt asks the user for input first', [
        start('s1', { mcp: { client: 'modern', capabilities: { elicitation: {} } } }),
        prompt('release-notes', {}, [{ audience: { action: 'accept', content: { audience: 'customers' } } }]),
        expect('PRM-INPUT', 'the prompt ran twice and built the notes for the chosen audience',
          (s) => s.notes.length === 1 && s.notes[0] === 'customers'),
        say('Drafting customer-facing release notes.'),
        stop(),
      ]),
      scene('User runs a prompt with arguments', [
        start('s1', { mcp: { client: 'modern' } }),
        prompt('review-diff', { depth: 'thorough', focus: 'error handling' }),
        expect('PRM-USER', 'the prompt ran once, from the user, with no tool call', (s, r, tool) => s.used.length === 1 && !tool),
        expect('PRM-CONTENT', 'the agent got text, the embedded diff and the style link',
          (s) => s.used[0] === 'thorough'),
        expect('PRM-CAP', 'the server connected and answered prompts/get', (s, r, tool, hook, push, conn) => !!conn && conn.ok),
        say('Reviewing the diff with error handling in mind.'),
        stop(),
      ]),
      scene('Required argument missing', [
        start('s1', { mcp: { client: 'modern' } }),
        prompt('review-diff', { focus: 'naming' }),
        expect('PRM-ARGS', 'the prompt never ran', (s) => s.used.length === 0),
        stop(),
      ]),
      scene('Unknown prompt', [
        start('s1', { mcp: { client: 'modern' } }),
        prompt('nope', {}),
        expect('PRM-NAME', 'nothing ran', (s) => s.used.length === 0),
        stop(),
      ]),
    ],
  },
});
