# [![Rehearsal — Design MCP tools before you build them. Watch the 2:22 demo.](docs/rehearsal.png)](https://github.com/user-attachments/assets/b293cd5e-7205-4783-889b-8fd013cb9d70 "Watch the Rehearsal demo")

Rehearsal is a simulator for Model Context Protocol (MCP) tools and agent hooks.
Watch a scenario in the **user’s terminal**, then step through the **agent’s context**, each tool call beside its result.
Inspect each tool call, flag a problem and verify the fix before building the server.

Coding agent reading this? Start with [AGENTS.md](AGENTS.md): `npx github:DuaneNielsen/rehearsal help` needs no install.

[Quickstart](#quickstart) · [Work with an agent](#work-with-an-agent) · [Examples](examples/) · [Reference](docs/reference.md)

## Demo

**Can a reader find a book by author?** Watch a library checkout from the first
prompt to the approved design. At **1:14**, a reviewer flags a search that only
takes free text. At **1:44**, compare the original `query` with the new `author` field.

https://github.com/user-attachments/assets/b293cd5e-7205-4783-889b-8fd013cb9d70

[Read the transcript](docs/library-demo.md) · [Direct video link](https://github.com/user-attachments/assets/b293cd5e-7205-4783-889b-8fd013cb9d70)

## Quickstart

You'll need **Node.js 24 or newer**, npm and Git. Run these commands in a new
project directory. The bundled **Mini Mail** simulation runs locally without
a model, an API key or a mail server.

```sh
npm init -y
npm install github:DuaneNielsen/rehearsal
npx rehearsal init my-sim mini-mail
npx rehearsal check my-sim/mini-mail.sim.js
npx rehearsal serve my-sim/mini-mail.sim.js
```

The check should report **six requirements** and **zero gaps**. Open the URL
printed by `serve` (by default `http://127.0.0.1:4173`).

1. In **Replay**, select **Read note, reply, and finish cleanly**.
   Click **Restart**, then **Play** to include the start of the session.
2. Watch the Stop hook alert the agent to a new note. Inspect `read_notes` and
   `send_note` to see the message and the reply.
3. When the replay ends, switch to **Demo** and press **Play** again for the
   user’s view. Return to **Replay** to flag a step or ask a question.

To share the replay as a single HTML file, run
`npx rehearsal build my-sim/mini-mail.sim.js` and open `out/mini-mail.html`.

## Work with an agent

In a [simulation file](examples/mini-mail/mini-mail.sim.js), you or your agent
script the conversation and tool calls in JavaScript. The tools run against
simulated state. When you change a tool, you can replay the same conversation
to see what changed in its results.

To give a coding agent access to your simulation, configure its MCP client to
launch this command over stdio from the project directory.

```sh
npx rehearsal mcp my-sim/mini-mail.sim.js
```

Try a design change with your agent.

> Open Mini Mail. What happens if two notes arrive while the agent is busy?
> Add a scenario that checks the agent gets one alert with the correct count.
> Show me the replay before changing the hook.

Use **Flag** on a step and save your feedback. Ask the agent to read it with
`rehearsal_get_feedback`, update the simulation and run the checks. Replay the
change and click **Accept** when it works. Rehearsal keeps the review beside
the simulation and marks affected scenes for another look when their behavior changes.

After you run tests with a real agent, `rehearsal_test_results` shows your coding agent where
each run left the script.

## From simulation to implementation

Run `npx rehearsal <command> <file.sim.js>` to check a design or share it with the people building it.

| Command | What you get |
| --- | --- |
| `check` | A report linking requirements to the tools that implement them and the scenes that test them. Broken checks and gaps fail the run. |
| `reqs` | A Markdown requirements document with coverage and status. |
| `api-spec` | An API specification and implementation tasks in JSON or Markdown. |
| `spec` | A folder of Markdown specs and JSON unit cases, one per tool and world. |
| `export` | A deterministic JSON description of the simulation. |
| `prompts`, `play`, `path` | A [test with a real agent](docs/reference.md#testing-with-a-real-agent): your sim answers its tool calls, and a report shows whether it stayed on the path. |
| `test` | [Real agent runs](docs/reference.md#testing-with-a-real-agent) of each scenario, every run in a fresh small VM, scored against the script. Requires smolvm. |
| `record` | An MP4 of the demo. Requires Chrome and FFmpeg. |
| `ls`, `show` | The sims this machine has served, and one scene of one of them with its review and test runs. `show` takes a link pasted from the page. |
| `help` | Every command, and `help <command>` for its options. |

## Explore further

- [Browse the examples](examples/) or run `npx rehearsal examples`. Start with [tools](examples/mcp-tools/), [hooks and events](examples/mini-mail/), [a fixed procedure](examples/release-steps/), [a swarm board](examples/mini-swarm/), [waking an agent on an event](examples/wake/), [a coordinator and its workers](examples/coordinator/) or [authorization](examples/authorization/).
- [Write a simulation](docs/reference.md#a-sim-file), [save a new branch](docs/reference.md#saving-a-branch) or [review a workflow](docs/reference.md#replay-and-review).
- [Compare harnesses](docs/reference.md#harness-adapters) for Claude Code, Codex CLI, Gemini CLI, Antigravity and GitHub Copilot. The **Protocol** view distinguishes supported, partial, unsupported and unknown behavior.
- [MCP coverage](MCP-MATRIX.md) · [All commands](docs/reference.md#commands) · [Development and tests](docs/reference.md#project-scripts) · [MIT license](LICENSE)
