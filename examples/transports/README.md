# transports

A small query server (`report_desk`, one tool `query(region, sql)`) that shows the MCP 2026-07-28
transports from both sides. Each `transport(kind, opts)` step plays one request through a transport;
the user sees the tool call (and stderr, or the failure), the agent sees only the final tool result,
and the framing, headers and retries are under the step's collapsed "MCP wire".

- **stdio** — one single-line JSON-RPC message per line; logs on stderr, never stdout; the server
  exits on stdin EOF. A restart loses the in-flight request, the client re-sends it with a new id and
  re-sends `subscriptions/listen`; notifications share one channel and are told apart by
  `io.modelcontextprotocol/subscriptionId`. Flagged mistakes: a pretty-printed (multi-line) message,
  text on stdout, forgetting to re-subscribe.
- **Streamable HTTP** — one POST per message to one endpoint, replied to with JSON or a request-scoped
  SSE stream (progress notifications, then the response). Every POST carries `MCP-Protocol-Version`,
  `Mcp-Method`, `Mcp-Name` (tools/call) and `Mcp-Param-*` for arguments marked `mcpHeaders`
  (`x-mcp-header`); non-ASCII values travel as `=?base64?...?=`. The server rejects a foreign Origin
  (403), a header/body mismatch (400, `-32020`), an unknown method (404, `-32601`) and GET (405), and
  runs nothing. A broken SSE stream is not resumable: the client re-issues the request with a new id
  (`serverRanBeforeDrop` shows a non-idempotent tool running twice).
- **HTTP+SSE (deprecated)** — `transport('sse')` is the old client's GET; the single endpoint answers 405.

`headers` overrides on the step (a `null` value drops a header) play a non-conforming client against
the server's validation. A sim declares what its server offers with
`mcp.transports = { stdio?: false, http?: false | { endpoint?, origins? } }`; the default Origin
allow-list is loopback only. Per-harness support comes from each adapter's `TRANSPORT` entry
(`stdio`, `http`, `sse` parts), so a harness that does not support a transport warns on the step.
