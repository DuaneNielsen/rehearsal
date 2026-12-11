# tasks

A report server whose `export_report` runs as an MCP task (the `io.modelcontextprotocol/tasks`
extension, SEP-2663, on a 2026-07-28 connection). The server answers `tools/call` with a
`CreateTaskResult` (`resultType: "task"`) and the client follows the task by polling `tasks/get`.

The scenes show what the user and the agent each see:

- **finishes while Claude is idle**: progress shows in the user's `/tasks` entry, then one
  transcript line says the task completed. The result goes to the agent, which wakes up.
- **asks whether to include drafts**: the task moves to `input_required`, the user answers a form,
  and the answer reaches the server through `tasks/update`. The agent never sees the question.
- **fails on the server**: a JSON-RPC error ends the task as `failed` and the agent gets the error.
- **user stops the export**: `tasks/cancel` is sent and the agent is told no result is coming.
  Cancellation is cooperative, so in the sibling scene the server finishes anyway and nobody sees the
  late result.
- **client without the tasks extension**: the server answers `-32021` naming the extension, and
  nothing is exported.

Each task step's `tasks/get`, `tasks/update` and `tasks/cancel` traffic is under its collapsed "MCP
wire". On Claude Code (v2.1.304+, 2026-07-28, interactive) every scene passes. On a harness whose
docs say nothing about tasks, the client declares no extension, so the handle scenes break. That
result is correct: those harnesses are not known to support tasks.
