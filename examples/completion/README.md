# completion

A review server that shows MCP argument completion (spec 2026-07-28). While the user fills a prompt
argument or a resource-template variable, the harness sends `completion/complete` and shows the
ranked suggestions in a dropdown. The user sees the suggestions; the agent sees nothing, because
completion is not part of the conversation and no prompt runs.

Scenes: a prompt argument by prefix, a second argument narrowed by `context.arguments`, a
resource-template variable (`ref/resource`) whose 120 matches come back as 100 values with
`total` and `hasMore`, an unknown prompt (`-32602`) and a valid argument with no completer (no
values, not an error). The wire is under each step's collapsed "MCP wire".
