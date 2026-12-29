# wake

An agent asks to be told when a build fails, and does not sit polling for it. It starts a **waiter** in the background,
ends its turn, and is woken when the waiter exits.

A waiter is a command that blocks until the next event, prints it and exits. The agent starts it again afterwards.
It is the one pattern that works, or can be made to work, across coding agents, so it is what to build first.

```
rehearsal serve wake.sim.js      # switch the harness on the page to see what each one does
node wait.mjs --source events.log
```

## Files

| file | what it is |
| --- | --- |
| `wait.mjs` | the waiter: a file or an events URL, a cursor so nothing is lost, one waiter per name |
| `check-waiter.mjs` | a session-start or stop hook: if no waiter is running, tells the agent to start one, or in Codex starts it |
| `codex-relay.sh` | Codex only: runs the waiter and queues a message with `codex queue` |
| `wake.sim.js` | the same behaviour as a simulation |

## What was observed

Interactive sessions on Linux, 2026-12-28. "Wakes" means an idle agent acted with no key pressed.

| harness | wakes when the command exits | needs |
| --- | --- | --- |
| Claude Code 2.1.358 | yes (background Bash) | nothing; approval prompts in default mode |
| Antigravity CLI 1.6.4 | yes (`run_command`) | nothing seen |
| Copilot CLI 1.0.129 | yes (`bash`, async) | folder trust, approval of the command |
| Gemini CLI 0.74.1 | yes (`run_shell_command`, background) | the two settings below |
| Codex CLI 0.180.0 | **no** | the relay |

Gemini CLI, in `.gemini/settings.json`; both are off by default and the second is experimental:

```json
{ "tools": { "shell": { "backgroundCompletionBehavior": "inject" } }, "experimental": { "modelSteering": true } }
```

These Codex runs used a local open model; [coordinator](../coordinator/README.md) has runs on gpt-6-luna. Idle waits of about 10 to 15 minutes were tried, not longer.

## Three patterns

[`patterns.sim.js`](patterns.sim.js) has one scene for each way of getting the loop going:

| pattern | who starts it | strength |
| --- | --- | --- |
| 1. prompt | the user asks, and says "every time" | weak: lasts as long as the agent remembers |
| 2. session-start nudge | a SessionStart hook | medium: nobody has to ask, once a session |
| 3. stop-hook loop | a Stop hook | strong: a turn cannot end without a waiter |

`rehearsal check patterns.sim.js` replays them. `rehearsal test patterns.sim.js --all` runs a real agent against the
real scripts: [`patterns.tests.mjs`](patterns.tests.mjs) puts them in the run's sandbox and writes the second failure
only once a new waiter has started, so a run that ends on script has been round the loop.

## Keeping it running with a hook

`check-waiter.mjs` checks for a waiter and, if there is none, tells the agent to start one. On a **stop** hook that
makes a loop that does not depend on the agent: its turn does not end until a waiter runs. After five refusals in a row
(`--tries`) the turn may end, and the user is told that nothing will wake the agent. On a **session-start** hook it starts
the loop at the first prompt. Both were run with these scripts:

In **Codex** the hook does not have to ask. A queued message wakes the session whoever sends it, and the hook gets the
session's id, so with `--relay` it starts the relay itself. The agent does nothing, so there is nothing for it to refuse, get
wrong or have approved. Asking is what is left when the relay cannot start.

| harness | stop event | hook file |
| --- | --- | --- |
| Claude Code | `Stop` | `.claude/settings.json` |
| Copilot CLI | `Stop` (session start needs `--copilot`) | `.github/hooks/wake.json` |
| Gemini CLI | `AfterAgent` | `.gemini/settings.json` |
| Antigravity CLI | `Stop` | `.agents/hooks.json` |
| Codex CLI | `Stop` or `SessionStart`, with `--relay` | `.codex/hooks.json` |

```json
// .claude/settings.json, and .gemini/settings.json with "AfterAgent" for "Stop"
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "node check-waiter.mjs --source events.log" } ] } ] } }

// .github/hooks/wake.json
{ "version": 1, "hooks": { "Stop": [ { "type": "command", "bash": "node check-waiter.mjs --source events.log" } ] } }

// .codex/hooks.json (Codex asks you to trust the project and the hook, once)
{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "node check-waiter.mjs --source events.log --relay", "timeout": 15 } ] } ] } }

// .agents/hooks.json (the hook runs in .agents/, hence ../)
{ "wake-waiter": { "Stop": [ { "type": "command", "command": "node ../check-waiter.mjs --source events.log", "timeout": 20 } ] } }
```

Give the script by its full path if the hook may run elsewhere (`"$CLAUDE_PROJECT_DIR"/check-waiter.mjs`). A user who
asks the agent to stop watching will see the hook restart it: `touch .wake/stop` switches the hook off (stop the
running waiter too). On Antigravity a session-start hook worked in one trial of two, so prefer the stop hook there.


More options, for the hook:

- `--while '<command>'`: ask only while this command says a waiter is needed (exit 1: it is not). Without it the agent
  is kept waiting for ever, also when nothing can happen any more.
- `--batch`: one wake-up for events that come within a few seconds of each other.
- `--quiet <seconds>`: a long silence is reported too, since whoever should have written the event may be gone.
- `--all`: the first wait also reports what is in the source already, so nothing is lost before it starts.

A prompt alone is the weakest of the three: in one trial each, Claude Code, Antigravity and Copilot woke once and did
not start the waiter again until asked. Saying "every time" fixed it on Claude Code.

## When the waiter is gone

Nothing tells the agent that its waiter died. A server can notice. The waiter polls an events URL with
`?waiter=<name>`, so each poll is a heartbeat. When none has arrived for longer than the agent needs to start the next
one (a few minutes, since it handles the event first), show the user a line to paste to their agent: "Your waiter
stopped. Start it again." Nothing is lost meanwhile: the new waiter reads from the cursor.

In a simulation, `dropWaiter(event)` kills it, server code asks `ctx.waiting(event)`, and `user(...)` is the pasted line.

## Telling the agent

Say all of it. Given only "watch this file", some agents wrapped the waiter in a loop (it then never exits, so it never
wakes them) or blocked on it in the foreground and never started it again.

> Start `node wait.mjs --source events.log` in the background, by itself: no loop, not detached. Then end your turn.
> When it exits, handle the event it printed, then start it again the same way, every time, without asking.

## Things to get right

- **The agent starts the waiter**, except in Codex. A hook cannot do it for the agent: a process the harness's agent did
  not start wakes nothing. So the hook checks and asks. (Claude Code alone also has `asyncRewake` hooks that can wait by
  themselves; their timeout ends the wait without a word, so this example does not use them.)
- **Events between two waits.** `wait.mjs` keeps a cursor, so the next run reports what came in between.
- **Codex.** A queued message carries the user's authority: the relay sends a fixed text, never the event. It runs outside
  the sandbox, as a trusted hook does, so keep these scripts where the agent cannot write. Started by the hook it ends
  when that Codex does. With the shared background server that is when the server stops, which was not tried; until then
  each event runs a turn you do not see. `touch .wake/stop` ends it at the next event.
- **When the agent is asked to start the relay** (tried before the hook did it): one was started inside the sandbox, where it
  hears events and delivers none, one with an extra `&` that ended it at once, and one was turned down by Codex's automatic review.
  The relay now refuses to run in the sandbox, and the hook catches the rest.
- **Antigravity** ran a command outside its sandbox without asking in one probe, though the session asked for review.
- **Claude Code** also has the `Monitor` tool, which wakes on every line a running command prints. It expires after
  at most 30 minutes, and no other harness tried has it built in. In a simulation: `backgroundWatch(event, { via: 'monitor' })`.

## In a simulation

```js
backgroundWatch('build.finished', { command: 'node wait.mjs --source http://localhost:8080/api/v1/events',
  filter: (build) => build.status === 'failed' }),
stop(),
push('build.finished', { id: 43, status: 'failed' }),
```

The one step plays under every harness. An event the filter refuses leaves the agent asleep, and one that arrives
while no waiter runs is reported by the next.
