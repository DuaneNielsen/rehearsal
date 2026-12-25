// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Report Desk — MCP 2026-07-28 transports (stdio and Streamable HTTP), as each side sees them.
//
// One tool, query(region, sql), is played over both transports. On stdio the user and the agent see the
// same tool call and the wire is newline-delimited JSON with logs on stderr. On Streamable HTTP every
// message is its own POST, the server validates Origin and the MCP-Protocol-Version / Mcp-Method /
// Mcp-Name / Mcp-Param-* headers against the body, and a broken SSE stream loses the request. The agent
// only ever sees the final tool result; framing, headers and retries are in each step's wire.
const { start, user, say, stop, transport, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const answered = (s, r, ev) => ev && ev.type === 'transport' && !ev.error;
const rejected = (status, code) => (s, r, ev) => ev.httpStatus === status && (code === undefined || ev.resultText.includes(String(code))) && !!ev.error && !s.ran;
const q = { region: 'us-west1', sql: 'SELECT 1' };
const calls = (ev) => ev.wire.filter((w) => w.msg && w.msg.method === 'tools/call');

AgentSim.define({
  name: 'Report Desk (MCP transports)',
  server: 'report_desk',
  harness: 'claude-code',

  intent: {
    summary: 'A tiny query server used to show the 2026-07-28 MCP transports: stdio framing, restarts and subscription demultiplexing, and Streamable HTTP validation, SSE responses and the lost-stream retry.',
  },

  requirements: {
    STDIO_FRAME: 'stdio carries one single-line JSON-RPC message per line; logs go to stderr and stdout holds only MCP messages.',
    STDIO_RESTART: 'After a server restart the in-flight request is lost and re-sent, and subscriptions/listen is re-sent; notifications are told apart by subscriptionId.',
    HTTP_HEADERS: 'Every POST carries MCP-Protocol-Version, Mcp-Method, Mcp-Name (tools/call) and Mcp-Param-* headers that match the body; non-ASCII values travel as a base64 sentinel.',
    HTTP_REJECT: 'The server rejects a bad Origin (403), a header/body mismatch (400 -32020), an unknown method (404 -32601) and GET/DELETE (405), and runs nothing.',
    HTTP_STREAM: 'A response is JSON or a request-scoped SSE stream; a broken stream loses the request and the client re-issues it with a new id.',
    HTTP_SSE_LEGACY: 'The deprecated HTTP+SSE transport is not served: a legacy client gets 405 on its GET.',
  },

  mcp: {
    implements: ['STDIO_FRAME', 'HTTP_HEADERS', 'HTTP_SSE_LEGACY'],
    versions: ['2026-07-28'],
    serverInfo: { name: 'report-desk', version: '1.2.0' },
    transports: { stdio: true, http: { endpoint: '/mcp', origins: ['http://localhost', 'https://desk.example.com'] } },
  },

  worlds: { Desk: () => ({ ran: 0, runs: [] }) },

  tools: {
    query: {
      implements: ['STDIO_FRAME', 'STDIO_RESTART', 'HTTP_HEADERS', 'HTTP_REJECT', 'HTTP_STREAM'],
      doc: 'Run a read-only SQL query in a region. The region is mirrored to the Mcp-Param-Region header.',
      example: q,
      mcpHeaders: { region: 'Region' },
      run(s, a) {
        s.ran++;
        s.runs.push(a.region);
        return { region: a.region, rows: 1 };
      },
    },
  },

  scenes: {
    Desk: [
      scene('stdio', [start('s1', { mcp: { client: 'modern' } }), user('How many orders came in?')], [
        scene('Logs go to stderr', [
          transport('stdio', { call: 'query', args: q, stderr: 'query planner: using index orders_region' }),
          expect('STDIO_FRAME', 'one framed line each way, the log stayed on stderr and nothing is flagged',
            (s, r, ev) => answered(s, r, ev) && !!ev.stderr && ev.problems.length === 0 && ev.wire.filter((w) => w.msg).length === 2),
          say('One row came back.'),
          stop(),
        ]),
        scene('The server restarts mid-request', [
          transport('stdio', { call: 'query', args: q, listen: true, restart: true, interleave: true }),
          expect('STDIO_RESTART', 'the request was re-sent with a new id and listen was re-sent; the notification carries the new subscriptionId',
            (s, r, ev) => ev.restarted && ev.problems.length === 0
              && ev.wire.filter((w) => w.msg && w.msg.method === 'subscriptions/listen').length === 2
              && new Set(calls(ev).map((w) => w.msg.id)).size === 2
              && ev.wire.some((w) => w.msg && w.msg.method === 'notifications/tools/list_changed' && w.msg.params._meta['io.modelcontextprotocol/subscriptionId'] === ev.subscriptionId)),
          say('Got it after a restart.'),
          stop(),
        ]),
        scene('A client that forgets to re-subscribe is flagged', [
          transport('stdio', { call: 'query', args: q, listen: true, restart: true, resubscribe: false }),
          expect('STDIO_RESTART', 'the lost subscription is flagged', (s, r, ev) => ev.problems.some((p) => /re-send subscriptions\/listen/.test(p))),
          stop(),
        ]),
        scene('A server that logs to stdout is flagged', [
          transport('stdio', { call: 'query', args: q, stdoutNoise: 'listening on port 9000' }),
          expect('STDIO_FRAME', 'stdout noise is flagged', (s, r, ev) => ev.problems.some((p) => /stdout/.test(p))),
          stop(),
        ]),
        scene('A pretty-printed message is flagged', [
          transport('stdio', { call: 'query', args: q, pretty: true }),
          expect('STDIO_FRAME', 'the embedded newline is flagged', (s, r, ev) => ev.problems.some((p) => /newline/.test(p))),
          stop(),
        ]),
        scene('The client closes stdin', [
          transport('stdio', { call: 'query', args: q, eof: true }),
          expect('STDIO_FRAME', 'the server exits on EOF', (s, r, ev) => ev.wire.some((w) => /EOF on stdin/.test(w.note || ''))),
          stop(),
        ]),
      ]),

      scene('http', [start('s1', { mcp: { client: 'modern' } }), user('Count this week\'s orders.')], [
        scene('A JSON reply', [
          transport('http', { call: 'query', args: q }),
          expect('HTTP_HEADERS', 'the POST carried the version, method, name and region headers',
            (s, r, ev) => answered(s, r, ev) && ev.httpStatus === 200
              && /MCP-Protocol-Version: 2026-07-28/.test(ev.wire[0].http) && /Mcp-Method: tools\/call/.test(ev.wire[0].http)
              && /Mcp-Name: query/.test(ev.wire[0].http) && /Mcp-Param-Region: us-west1/.test(ev.wire[0].http)),
          say('One row came back.'),
          stop(),
        ]),
        scene('A non-ASCII region travels as a base64 sentinel', [
          transport('http', { call: 'query', args: { region: 'Zürich-1', sql: 'SELECT 1' } }),
          expect('HTTP_HEADERS', 'the header is the base64 sentinel and the server decoded it',
            (s, r, ev) => answered(s, r, ev) && /Mcp-Param-Region: =\?base64\?WsO8cmljaC0x\?=/.test(ev.wire[0].http) && s.runs[0] === 'Zürich-1'),
          stop(),
        ]),
        scene('An SSE reply with progress', [
          transport('http', { call: 'query', args: q, response: 'sse', progress: 2 }),
          expect('HTTP_STREAM', 'two progress notifications then the final response on one request-scoped stream',
            (s, r, ev) => answered(s, r, ev) && ev.stream && ev.wire[1].msg.length === 3 && ev.wire[1].msg[2].result.resultType === 'complete'),
          stop(),
        ]),
        scene('A broken stream loses the request', [
          transport('http', { call: 'query', args: q, dropAfter: 1, progress: 2 }),
          expect('HTTP_STREAM', 'the request was re-issued with a new id and the tool ran once',
            (s, r, ev) => ev.retried && !ev.error && s.ran === 1 && calls(ev).length === 2 && new Set(calls(ev).map((w) => w.msg.id)).size === 2),
          stop(),
        ]),
        scene('A tool that ran before the break runs twice, and is flagged', [
          transport('http', { call: 'query', args: q, dropAfter: 1, progress: 2, serverRanBeforeDrop: true }),
          expect('HTTP_STREAM', 'the double run is flagged', (s, r, ev) => s.ran === 2 && ev.problems.some((p) => /ran twice/.test(p))),
          stop(),
        ]),
        scene('A foreign Origin is refused', [
          transport('http', { call: 'query', args: q, origin: 'https://evil.example.net' }),
          expect('HTTP_REJECT', '403 and nothing ran', rejected(403)),
          stop(),
        ]),
        scene('A listed Origin is accepted', [
          transport('http', { call: 'query', args: q, origin: 'https://desk.example.com' }),
          expect('HTTP_REJECT', 'the allowed browser origin is served', (s, r, ev) => answered(s, r, ev) && s.ran === 1),
          stop(),
        ]),
        scene('The version header disagrees with the body', [
          transport('http', { call: 'query', args: q, headers: { 'MCP-Protocol-Version': '2025-11-25' } }),
          expect('HTTP_REJECT', '400 -32020 and nothing ran', rejected(400, -32020)),
          stop(),
        ]),
        scene('Mcp-Name is missing', [
          transport('http', { call: 'query', args: q, headers: { 'Mcp-Name': null } }),
          expect('HTTP_REJECT', '400 -32020 and nothing ran', rejected(400, -32020)),
          stop(),
        ]),
        scene('Mcp-Param-Region is missing', [
          transport('http', { call: 'query', args: q, headers: { 'Mcp-Param-Region': null } }),
          expect('HTTP_REJECT', '400 -32020 and nothing ran', rejected(400, -32020)),
          stop(),
        ]),
        scene('Mcp-Param-Region disagrees with the body', [
          transport('http', { call: 'query', args: q, headers: { 'Mcp-Param-Region': 'eu-central1' } }),
          expect('HTTP_REJECT', '400 -32020 and nothing ran', rejected(400, -32020)),
          stop(),
        ]),
        scene('An unknown method is a 404 with -32601', [
          transport('http', { call: 'query', args: q, method: 'widgets/list' }),
          expect('HTTP_REJECT', '404 -32601 and nothing ran', rejected(404, -32601)),
          stop(),
        ]),
        scene('GET is refused', [
          transport('http', { call: 'query', args: q, httpMethod: 'GET' }),
          expect('HTTP_REJECT', '405 and nothing ran', rejected(405)),
          stop(),
        ]),
        scene('A legacy HTTP+SSE client', [
          transport('sse'),
          expect('HTTP_SSE_LEGACY', 'the GET is answered 405 and the user sees the connection failure',
            (s, r, ev) => ev.transport === 'sse' && ev.outcome === 'http 405' && /failed to connect/.test(ev.user)),
          stop(),
        ]),
      ]),
    ],
  },
});
