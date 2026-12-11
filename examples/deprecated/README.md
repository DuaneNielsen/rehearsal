# deprecated

A deploy server that still leans on features MCP 2026-07-28 deprecated or removed, to show how a
sim flags a requirement that depends on them.

| feature | status in 2026-07-28 | what the sim does |
| --- | --- | --- |
| roots, sampling, `includeContext` thisServer/allServers | deprecated | `mrtr` step: still answered, as `inputRequests`; the event carries `deprecations` (warning) |
| logging (`notifications/message`) | deprecated | `logCall` step: sent only when the request carried `_meta` `io.modelcontextprotocol/logLevel` |
| `logging/setLevel`, `ping`, `notifications/roots/list_changed`, `initialize`, `resources/subscribe`, `resources/unsubscribe` | removed | `removed` step: -32601 (initialize: -32022), a notification is ignored; a legacy connection still serves them |

- **Warning vs error.** A deprecated feature, or a removed one exercised over a legacy connection, flags
  at level `warning`. A removed one on a modern connection flags at `error`, and `analyze()` adds a
  problem for every requirement the step cites unless the step passes `expectRejected: true` (a
  deliberate demonstration). `analyze().deprecations` lists requirement x method x level, and
  `apiSpec().deprecated` lists what the replayed scenes use, with the scenes.
- **Who sees what.** The user may see log lines (what each harness shows is its `DEPRECATED.logging`
  support, unknown where undocumented); the agent sees only the tool result. Removed requests reach
  neither.
- **Not modelled:** Dynamic Client Registration and HTTP+SSE keep their existing warnings in the
  `authorize` and `transport` steps; they are listed in the registry table but not re-flagged here.
