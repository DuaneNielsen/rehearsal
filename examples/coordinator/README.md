# coordinator

One agent, several unrelated topics. The agent the user talks to is the **coordinator**: it starts one **worker** for each topic,
each in a context of its own, and stays free to talk. Topics can be added while others are under way. The example plans
museum exhibits; put your own topics in their place.

```
rehearsal serve coordinator.sim.js           # switch the harness on the page to see the calls each one makes
claude --plugin-dir examples/coordinator     # the real thing, from the root of this repository
```

## Files

| file | what it is |
| --- | --- |
| `server.mjs` | a small MCP server that holds the state of every exhibit |
| `skills/coordinator/SKILL.md` | makes the main agent the coordinator |
| `.claude-plugin/`, `.mcp.json` | the two together as a Claude Code plugin |
| `coordinator.sim.js` | the same behaviour as a simulation |

## Why it works

- **The topic exists on the server first.** The coordinator creates it, gets an id, and gives the worker a short brief with that id.
- **The server hands out one task at a time**, in the answer to `take_exhibit` and `finish_step`. A worker needs only the id.
- **One worker holds a topic.** A second one is refused unless it says `replace: true`.
- **A worker stops at a question for the owner** and reports it. The coordinator asks the user, records the answer on the server,
  and messages the same worker.
- **Nothing that matters is only in a worker.** When one dies, or the session is closed, a new worker takes the same id
  and carries on at the step where the last one stopped.

## What was observed

Real agents on Linux, 2026-12-29, with this server and this skill. "Yes" means it happened in a run.
In these runs the skill was still named `lead`, with "lead" where it now says "coordinator"; one
`rehearsal test` run since the change was on script.

| | Claude Code 2.1.358 | Antigravity 1.6.5 | Codex CLI 0.180.0 |
| --- | --- | --- | --- |
| one worker for each topic | yes | yes | yes |
| topic added while workers run | yes | not shown | yes |
| a report wakes the idle coordinator | yes | yes | **no**; with the hook, yes |
| the answer goes to the same worker | yes | yes | yes |
| a new session carries on | yes | yes | yes |
| starts a worker with | `Agent` | `invoke_subagent` | `spawn_agent` |
| messages it with | `SendMessage` | `send_message` | `followup_task` |

- **Claude Code**: three headless runs, one of them with the server alone and no skill; it still started one worker for
  each exhibit.
- **Claude Code in `rehearsal test`**, 26 runs with claude-sonnet-5: every coordinator started its workers with `Agent`, none through the
  shell. With an earlier wording of the skill ("send that worker") the coordinator messaged the worker that had asked in 1 of 4 runs;
  in the others it started a new one or did nothing. Since the skill names `SendMessage` it did so in 8 of 8, and the last 9
  runs, three of each scene, were all on script. `rehearsal test coordinator.sim.js --all` repeats them.
- **Antigravity**: one headless run, then a second session that finished the rest. A message sent while the coordinator was busy waited for the end of its turn, so adding a
  topic beside running workers was not seen.
- **Codex** on gpt-6-luna, interactive. A worker's report never woke the idle coordinator. Told in the skill to wait inside its turn,
  most coordinators did and one left twice with a worker running, so this is not left to the coordinator: see below. Codex's own
  `send_message` does not restart a worker that has stopped; `followup_task` does. A local open model had `send_input` for that.
  Codex starts subagents only when the user or a skill asks for them, so the skill is needed here.
- **Gemini CLI and Copilot** were not run. The simulation shows what they document and marks the rest as unknown.

## Codex: a coordinator that cannot miss a report

The server writes a line to `exhibits.jsonl.events` when a worker stops with a question or finishes, and
`server.mjs --under-way` says whether a worker is expected to be at work. With [check-waiter.mjs](../wake/README.md) as a stop
hook, a coordinator that ends its turn while workers run gets a waiter on that file, started by the hook and not by the coordinator, and
the waiter wakes it:

```json
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "timeout": 30, "command": "node /path/to/wake/check-waiter.mjs --relay --source exhibits.jsonl.events --all --batch --quiet 300 --while 'node /path/to/coordinator/server.mjs --state exhibits.jsonl --under-way'" } ] } ] } }
```

That is `.codex/hooks.json`; Codex asks you to trust it once. In three runs on gpt-6-luna, with workers slowed down to take
minutes and the user saying "end your turn right away", every idle coordinator was woken for the questions and again for the
finished exhibits, and nothing was left running after Codex was closed. When only the owner's answer is missing, or all is
finished, no waiter is asked for. With `--quiet 300` the waiter
also speaks up after five minutes without news while a worker should be at work, so one that died is noticed; keep it below
the ten minutes after which the server counts a silent worker as gone. That part is covered by tests, not by a real run.
The scene "The coordinator cannot leave without a waiter" plays the version for apps where the agent has to start it.

## Installing it elsewhere

Antigravity reads the skill from `.agents/skills/coordinator/SKILL.md` and the server from `.agents/mcp_config.json`. Codex reads
the skill from the same place and the server from `config.toml`:

```toml
[mcp_servers.exhibits]
command = "node"
args = ["/path/to/coordinator/server.mjs", "--state", "/path/to/exhibits.jsonl"]
```
