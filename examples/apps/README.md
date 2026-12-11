# apps

A small sales server that shows MCP Apps (extension `io.modelcontextprotocol/ui`, ext-apps
2026-01-26) as a tool whose result the host renders as a sandboxed page.

- The `app` step runs a tool that declares `ui: { resourceUri: 'ui://...' }`. The user sees the
  iframe; the agent sees only the tool result, never the HTML or `structuredContent`.
- The app's side is a list of interactions: `{ call }` (a `tools/call` the host forwards, rejected
  unless the tool's `visibility` includes `"app"`), `{ context }` (`ui/update-model-context`; each
  update replaces the last, only the latest reaches the model), `{ message }` (`ui/message`),
  `{ openLink }` (`ui/open-link`). The `ui/*` postMessage traffic is under the collapsed "MCP App
  bridge".
- `visibility: ['app']` keeps a tool out of the agent's tool list.
- The host renders only when the harness supports Apps and the client advertised the extension
  with `mimeTypes: ['text/html;profile=mcp-app']`. This sim runs as Antigravity's app surface;
  switch the harness to Claude Code and the same scenes show the text-only fallback (the spec's
  client matrix lists Claude Code as not supporting MCP Apps).
