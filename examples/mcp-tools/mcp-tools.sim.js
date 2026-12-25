// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Ledger — MCP tools (spec 2026-07-28 server/tools), as the user and the agent see them.
//   A tool declares title, inputSchema, outputSchema and annotations; tools/call returns content
//   blocks (text, image, resource_link) and structuredContent. A failure the model can fix is an
//   isError result; an unknown tool is a -32602 protocol error. The tool list changes over time,
//   and over Streamable HTTP a tool with an invalid x-mcp-header is dropped by the client.
const { start, user, call, say, stop, listTools, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const text = (t) => ({ type: 'text', text: t });

AgentSim.define({
  name: 'Ledger (MCP tools)',
  server: 'ledger',
  harness: 'claude-code',

  intent: { summary: 'A small ledger server that shows the MCP tool definition, the result content types, the two error channels and a changing tool list.' },

  requirements: {
    STRUCT: 'A tool with an outputSchema returns structuredContent that fits it, with the same JSON in a text block.',
    CONTENT: 'A result may mix text, image and resource_link blocks; the agent reads each as text or a stub.',
    EXEC_ERROR: 'A failure the model can fix (an overdraft) is an isError result the agent sees, not a protocol error.',
    PROTO_ERROR: 'A tool the server does not list is a -32602 protocol error, not an isError result.',
    LIST: 'The server lists only its enabled tools, and a re-list shows what appeared.',
    HEADER: 'Over Streamable HTTP the client drops a tool whose x-mcp-header is on a number property; over stdio it keeps it.',
  },

  mcp: { implements: ['LIST', 'PROTO_ERROR'], versions: ['2026-07-28'], listChanged: true, ttlMs: 60000 },

  worlds: { Open: () => ({ balance: 100, auditor: false }) },

  tools: {
    balance: {
      implements: ['STRUCT'],
      title: 'Account balance',
      doc: 'Read the account balance.',
      example: {},
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { balance: { type: 'integer' }, currency: { type: 'string' } }, required: ['balance', 'currency'] },
      annotations: { readOnlyHint: true },
      resultKind: 'mcp',
      run(s) {
        const out = { balance: s.balance, currency: 'USD' };
        return { content: [text(JSON.stringify(out))], structuredContent: out };
      },
    },
    receipt: {
      implements: ['CONTENT'],
      title: 'Receipt',
      doc: 'Fetch the receipt for the last transfer.',
      example: {},
      resultKind: 'mcp',
      run() {
        return {
          content: [
            text('Receipt for transfer 17.'),
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==' },
            { type: 'resource_link', uri: 'file:///ledger/receipts/17.pdf', name: '17.pdf', mimeType: 'application/pdf' },
          ],
        };
      },
    },
    transfer: {
      implements: ['EXEC_ERROR'],
      title: 'Transfer money',
      doc: 'Transfer an amount out of the account.',
      example: { amount: 30 },
      inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 1 } }, required: ['amount'] },
      annotations: { destructiveHint: true },
      resultKind: 'mcp',
      run(s, a) {
        if (a.amount > s.balance) return { isError: true, content: [text(`Insufficient funds: balance is ${s.balance}, asked for ${a.amount}.`)] };
        s.balance -= a.amount;
        return { content: [text(`Transferred ${a.amount}. Balance is ${s.balance}.`)] };
      },
    },
    unlock_audit: {
      implements: ['LIST'],
      doc: 'Switch on the auditor role.',
      example: {},
      run(s) { s.auditor = true; return { auditor: true }; },
    },
    audit: {
      implements: ['LIST'],
      doc: 'Read the audit log (auditors only).',
      example: {},
      enabled: (s) => s.auditor,
      run: () => ({ entries: 2 }),
    },
    quote: {
      implements: ['HEADER'],
      doc: 'Quote a fee for an amount.',
      example: { amount: 30, region: 'us' },
      inputSchema: { type: 'object', properties: { amount: { type: 'number', 'x-mcp-header': 'Amount' }, region: { type: 'string', 'x-mcp-header': 'Region' } } },
      run: (s, a) => ({ fee: Math.round(a.amount * 0.01) }),
    },
  },

  scenes: {
    Open: [
      scene('Structured result', [
        start('s1', { mcp: { client: 'modern' } }),
        user('What is my balance?'),
        call('balance'),
        expect('STRUCT', 'structuredContent fits the outputSchema and the agent reads the text mirror',
          (s, r, ev) => r.structuredContent.balance === 100 && ev.contentTypes[0] === 'text' && !ev.warn),
        say('You have 100 USD.'),
        stop(),
      ]),
      scene('Mixed content', [
        start('s1', { mcp: { client: 'modern' } }),
        user('Show me the receipt.'),
        call('receipt'),
        expect('CONTENT', 'text, image and resource_link blocks all reached the agent',
          (s, r, ev) => ev.contentTypes.join() === 'text,image,resource_link' && /\[image image\/png/.test(ev.resultText) && /resource_link file:\/\/\/ledger/.test(ev.resultText)),
        say('Here is the receipt.'),
        stop(),
      ]),
      scene('Overdraft is an execution error', [
        start('s1', { mcp: { client: 'modern' } }),
        user('Send 500.'),
        call('transfer', { amount: 500 }),
        expect('EXEC_ERROR', 'isError result, agent sees the message, no protocol error',
          (s, r, ev) => ev.isError === true && !ev.rpcError && /Insufficient funds/.test(ev.resultText) && s.balance === 100),
        call('transfer', { amount: 30 }),
        expect('EXEC_ERROR', 'the retry with a smaller amount succeeds', (s) => s.balance === 70),
        say('Sent 30 instead.'),
        stop(),
      ]),
      scene('Unlisted tool, then it appears', [
        start('s1', { mcp: { client: 'modern' } }),
        user('Show the audit log.'),
        call('audit'),
        expect('PROTO_ERROR', 'an unlisted tool is -32602, not an isError result',
          (s, r, ev) => ev.rpcError && ev.rpcError.code === -32602 && !ev.isError),
        call('unlock_audit'),
        listTools(),
        expect('LIST', 'the re-list shows audit and the server advertises listChanged',
          (s, r, ev, h, p, c, { listTools: list }) => list.added.join() === 'audit' && list.listChanged === true),
        call('audit'),
        expect('LIST', 'audit now answers', (s, r) => r.entries === 2),
        say('Done.'),
        stop(),
      ]),
      scene('x-mcp-header over HTTP', [
        start('s1', { mcp: { client: 'modern' } }),
        user('Quote a fee.'),
        listTools({ transport: 'http' }),
        expect('HEADER', 'quote is dropped over HTTP for the number header; the rest stay',
          (s, r, ev, h, p, c, { listTools: list }) => list.dropped.map((d) => d.name).join() === 'quote' && !list.tools.includes('quote') && list.tools.includes('balance')),
        listTools({ transport: 'stdio' }),
        expect('HEADER', 'over stdio the annotation is ignored and quote stays',
          (s, r, ev, h, p, c, { listTools: list }) => list.dropped.length === 0 && list.tools.includes('quote')),
        say('Quotes are unavailable over HTTP.'),
        stop(),
      ]),
    ],
  },
});
