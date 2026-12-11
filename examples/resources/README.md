# resources

A small docs server that shows MCP resources (spec 2026-07-28) as context the host or the user picks,
not the model. Listing resources fills the user's picker (paginated, with `ttlMs` and `cacheScope`) and
puts nothing in the agent's context; a resource annotated for the assistant only is not offered to the
user. A read attaches content where the reader sits: an `@` pick by the user arrives as user context, a
read by the agent is a tool result. A URI template (`docs://pages/{slug}`) serves pages the list never
names, and a missing page is `-32602`, never empty contents. One resource asks the user a question first
(`input_required`, then the retry), and a decline ends the read. Update notifications are dropped
until a `subscriptions/listen` stream asks for them.

Sim API: `def.resources`, `def.resourceTemplates`, `def.resourcesConfig`, and the steps
`listResources`, `readResource`, `watchResources`, `resourceNotify`. Each step's JSON-RPC is under its
collapsed "MCP wire".
