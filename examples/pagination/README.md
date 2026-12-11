# pagination

A small catalog server that shows MCP list pagination and list caching (spec 2026-07-28).
`toolsConfig`, `promptsConfig` and `resourcesConfig` set a `pageSize`, a `ttlMs` and a `cacheScope`;
the `listTools()`, `listPrompts()` and `listResources()` steps follow `nextCursor` until it is absent
and record every page's request, response and cache hint under the step's collapsed "MCP wire".
`listTools({ cursor })` pins one request, which is how a scene shows the `-32602` for a cursor the
server never issued. The resources list spells its second cursor as the empty string, which is a
valid cursor: the client tests `nextCursor` for absence, not for falsiness.

Tools and prompts fall back to `def.mcp.ttlMs` / `cacheScope`; resources fall back to `0` / `public`.
Listing puts the tool definitions in the agent's context; prompts and resources only fill the
user's menu and picker. Per-harness support is not flagged: no adapter documents pagination, so it
stays unknown.
