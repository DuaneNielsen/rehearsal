# progress

A long-running export that shows MCP progress and cancellation (spec 2026-07-28). The `progressCall`
step opts the request in with `_meta.progressToken`; the tool reports through `ctx.progress(n, {total,
message, afterMs})`. The user sees the progress lines; the agent sees only the final result. The
scenes cover: a client that sends no token (the server must stay silent), the user interrupting over
stdio (the client sends `notifications/cancelled`, no response comes) and over Streamable HTTP
(closing the stream is the cancellation, nothing is sent), and a timeout where progress resets the
idle clock but the maximum still applies. The notifications and the cancel are under each call's
collapsed "MCP wire".
