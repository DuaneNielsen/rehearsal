# mcp-core

A small deploy server that shows the MCP 2026-07-28 stateless core from both sides: the
`server/discover` probe and its instructions reaching the agent, per-request `_meta` on every
`tools/call` and `resultType` on every result, a newer client retrying after `-32022`, a tool that
answers `-32021` when the client did not declare `elicitation`, a legacy client refused at
`initialize`, and, against an old legacy-only build, a modern-only client failing while a dual-era
client falls back to `initialize`. Each step's JSON-RPC is under its collapsed "MCP wire".
