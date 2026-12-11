# subscriptions

A release board server that shows MCP `subscriptions/listen` (spec 2026-07-28), the core stream that
replaced `resources/subscribe` and the HTTP GET endpoint. It is **not** the Events extension: that is
the `subscribe` and `push` steps in `examples/mail`.

Steps (all in `AgentSim.steps`):

- `listen(filter, { name? })` opens a subscription. The filter takes `toolsListChanged`,
  `promptsListChanged`, `resourcesListChanged` and `resourceSubscriptions: [uri]`. The server answers
  with `notifications/subscriptions/acknowledged` carrying the subset it honours. What a server offers
  is `def.mcp.subscriptions`.
- `listChanged('tools' | 'prompts' | 'resources', { change?(state) })` is the server's list changing.
  It is delivered only on a subscription whose acknowledgment includes that type, tagged with
  `_meta subscriptionId`. Under Claude Code a delivered tools change re-lists the tool definitions to
  the agent; the user sees nothing.
- `resourceUpdated(uri)` sends `notifications/resources/updated` on subscriptions that acknowledged `uri`.
- `endListen(nameOrId, 'cancel' | 'server' | 'drop')` ends one: the client's `notifications/cancelled`,
  the server's graceful `complete` result, or a transport drop with no message.

A `connect` step ends every open subscription (the server keeps no state across a reconnect), and a
listen on a legacy connection answers method-not-found. Request-scoped types (`progress`, `message`)
in a filter are flagged. The harness support part is `SUBSCRIPTIONS.listen_rpc` (unknown for every
adapter: none documents opening the stream); delivery follows `SUBSCRIPTIONS.list_changed`.
