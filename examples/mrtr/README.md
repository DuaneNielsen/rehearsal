# mrtr

A release server that shows MCP multi round-trip requests (spec 2026-07-28). `publish` never sends
a request of its own: it answers `tools/call` with `resultType: "input_required"`, asking the client
for its roots (`roots/list`), a release note from the user's model (`sampling/createMessage`) and
the user's confirmation (`elicitation/create`), and carries what it already knows in an opaque
`requestState`. The client retries the same call as a new request with a new JSON-RPC id,
`inputResponses` and the `requestState` echoed back.

- **Everything answered in one round:** two requests, then the release goes out.
- **User skips the form:** the server asks again for just the confirmation, not an error.
- **User walks away:** the client stops retrying; nothing is published and the agent gets an error.
- **Client without sampling:** the server asks only for what the client declared and writes the
  note itself.

The user sees the questions; the agent sees one tool call and its final result. Each `mrtr` step
keeps every round's JSON-RPC under its collapsed "MCP wire". The sim keeps `requestState` as plain
JSON so it can be read; a real server must integrity-protect it (HMAC or AEAD).
