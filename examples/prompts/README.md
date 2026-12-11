# prompts

A small review server that shows MCP prompts (spec 2026-07-28). Prompts are user-controlled: the user
types a slash command (`/mcp__review__review-diff` in Claude Code), the harness calls `prompts/get`,
and the returned messages enter the conversation. The user sees the command and a one-line summary;
the agent sees the messages (text, an embedded resource, a resource link) as the turn's input, with no
tool call. Scenes also cover a missing required argument and an unknown prompt name, which are both
`-32602`. The `prompts/get` exchange is under each step's collapsed "MCP wire".

`release-notes` is a multi round-trip prompt (MRTR): its first `prompts/get` answers
`resultType: "input_required"` with a form elicitation asking who the notes are for, the user
answers, and the client retries `prompts/get` as a new request carrying `inputResponses` under the
same key and the `requestState` echoed unchanged. The user sees the form; the agent sees only the
final messages. The rounds run on the same `mrtrLoop` as the `mrtr` step.
