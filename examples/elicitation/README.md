# elicitation

A small deploy server that shows MCP elicitation (spec 2026-07-28) as a question the tool asks the
user mid-call. In form mode the user picks an environment and the answer reaches the tool. A declined
form deploys nothing. A sign-in goes through URL mode, so the secret stays out of band and the agent
never sees it. Each `elicit` step shows the form (or the URL and its host) to the user, and the
`input_required` request and its retry are under its collapsed "MCP wire".
