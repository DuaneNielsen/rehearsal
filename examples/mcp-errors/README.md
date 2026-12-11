# mcp-errors

Worked scenes for the MCP 2026-07-28 error code policy.

- A tool that runs and fails is an `isError` result (event `errorKind: 'execution'`); the model reads it.
- A protocol problem is a JSON-RPC error (`errorKind: 'protocol'`, `rpcError`, `errorPolicy`): `-32602` for an
  unknown tool, `-32021` for a missing client capability (`tool.requires`), or whatever a tool raises with
  `throw AgentSim.rpcFail(code, message, data)`.
- `AgentSim.errorPolicy(code)` classifies a code: `defined`, `standard`, `application`, `legacy`
  (-32000..-32019), `reserved` (undefined -32020..-32099) or `forbidden` (-32002, -32042). Anything not ok
  puts a warning on the tool event.

`rpcFail` raises a JSON-RPC error only on a modern (2026-07-28) connection; elsewhere it is an `isError` result.
