# mcp-tools

A small ledger server that shows MCP tools (spec 2026-07-28, server/tools) as the user and the agent see them.

- **Definition.** A tool may declare `title`, `inputSchema`, `outputSchema`, `annotations` and `icons`; they appear in `apiSpec` and the export. Annotations are untrusted unless the server is.
- **Results.** A tool with `resultKind: 'mcp'` returns a CallToolResult: `content` blocks (text, image, audio, resource_link, resource) and optional `structuredContent`. The agent reads text blocks as text and the others as stubs. The tool event warns when a block is malformed, when `structuredContent` does not fit the `outputSchema`, or when it has no JSON mirror in a text block.
- **Two error channels.** `isError: true` is a tool execution error the agent sees and can fix (an overdraft). A tool the server does not list is a `-32602` protocol error.
- **A changing list.** `enabled(state)` hides a tool until the world allows it; the `listTools()` step re-lists (`tools/list`, with `ttlMs` and `cacheScope`) and shows what appeared. `def.mcp.listChanged: true` advertises the capability; the notification itself belongs to `subscriptions/listen`, which the engine does not model yet.
- **x-mcp-header.** `listTools({ transport: 'http' })` drops a tool whose header is on a `number` property, is empty, is not an HTTP token or repeats another header; over stdio the annotation is ignored.

The per-harness support flag for tools (`support.mcp.TOOLS`) is unchanged: no harness documents how it treats structuredContent, content types or annotations, so those stay unmodelled per harness.
