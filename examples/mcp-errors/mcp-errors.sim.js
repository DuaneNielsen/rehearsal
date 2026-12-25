// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Ledger — MCP 2026-07-28 error code policy, as the user and the agent see it.
//
// Two kinds of failure: a tool that ran and failed is an isError result (the model reads it and
// can recover); a protocol problem is a JSON-RPC error. The spec reserves -32020..-32099 for
// itself (defines -32020/-32021/-32022), calls -32000..-32019 legacy, and forbids -32002 and -32042.
const { start, user, call, say, stop, expect } = AgentSim.steps;
const scene = AgentSim.scene;
const { rpcFail } = AgentSim;

AgentSim.define({
  name: 'Ledger (MCP error codes)',
  server: 'ledger',
  harness: 'claude-code',
  intent: { summary: 'A tiny ledger server that shows which failures are isError results and which are JSON-RPC errors, and flags error codes the 2026-07-28 spec forbids.' },
  requirements: {
    EXEC: 'A tool that runs and fails answers a CallToolResult with isError true, so the model sees the message; it is not a JSON-RPC error.',
    UNKNOWN: 'A tools/call for a tool the server does not have is -32602 (invalid params).',
    CAPS: 'A missing client capability is -32021 with data.requiredCapabilities.',
    POLICY: 'The server never emits -32002, -32042, a legacy -32000..-32019 code, or an undefined code in -32020..-32099.',
  },
  mcp: { implements: ['UNKNOWN'], versions: ['2026-07-28'], serverInfo: { name: 'ledger', version: '1.0.0' } },
  worlds: { W: () => ({ balance: 10 }) },
  tools: {
    withdraw: {
      implements: ['EXEC'], doc: 'Withdraw an amount.', example: { amount: 5 },
      run(s, a) { if (a.amount > s.balance) throw new Error('insufficient funds'); s.balance -= a.amount; return s.balance; },
    },
    export_file: {
      implements: ['CAPS'], doc: 'Export with confirmation.', example: {}, requires: { elicitation: {} },
      run: () => 'exported',
    },
    old_style: {
      implements: ['POLICY'], doc: 'A buggy tool that answers with the old resource-not-found code.', example: {},
      run() { throw rpcFail(-32002, 'Resource not found'); },
    },
    custom: {
      implements: ['POLICY'], doc: 'A tool answering with an undefined reserved code.', example: {},
      run() { throw rpcFail(-32050, 'Something'); },
    },
  },
  scenes: {
    W: [
      scene('Tool failure is isError, protocol failure is a JSON-RPC error', [
        start('e1', { mcp: { client: 'modern' } }),
        user('Withdraw 50.'),
        call('withdraw', { amount: 50 }),
        expect('EXEC', 'the failure is an isError result the model reads', (_s, _l, t) =>
          t.errorKind === 'execution' && t.isError === true && !t.rpcError
          && t.wire[1].msg.result.isError === true && /insufficient funds/.test(t.wire[1].msg.result.content[0].text)),
        call('nope'),
        expect('UNKNOWN', 'an unknown tool is -32602', (_s, _l, t) => t.errorKind === 'protocol' && t.rpcError.code === -32602),
        call('export_file'),
        expect('CAPS', 'a missing capability is -32021 naming it', (_s, _l, t) => t.rpcError.code === -32021
          && 'elicitation' in t.rpcError.data.requiredCapabilities && t.errorPolicy.class === 'defined'),
        expect('POLICY', 'the codes used so far are all permitted', (_s, _l, t) => t.errorPolicy.ok),
        say('Withdraw failed (insufficient funds); the export needs a client that can ask you to confirm.'),
        stop(),
      ]),
      scene('A server emitting a forbidden code is flagged', [
        start('e2', { mcp: { client: 'modern' } }),
        call('old_style'),
        expect('POLICY', '-32002 is forbidden and warned about', (_s, _l, t) => t.errorPolicy.class === 'forbidden' && !t.errorPolicy.ok && /MUST NOT/.test(t.warn)),
        call('custom'),
        expect('POLICY', 'an undefined reserved code is flagged', (_s, _l, t) => t.errorPolicy.class === 'reserved' && !t.errorPolicy.ok),
        say('The ledger server answered with error codes the MCP spec does not allow.'),
        stop(),
      ]),
    ],
  },
});
