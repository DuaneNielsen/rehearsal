# Rehearsal reference

[Quickstart](../README.md#quickstart) · [Example simulations](../examples/) · [MCP coverage](../MCP-MATRIX.md)

- [Commands](#commands) and [project scripts](#project-scripts)
- [Replay and review](#replay-and-review), [saving a branch](#saving-a-branch) and [approval history](#reviews-and-stamps)
- [Sim files](#a-sim-file), [modelling options](#opt-in-modelling-options) and [checks](#what-the-check-refuses)
- [Harness adapters](#harness-adapters) and [protocol negotiation](#protocol-negotiation)
- [MCP events](#event-delivery), [MCP apps](#app-display-modes) and [streaming](#event-streams)
- [Security](#security) and [service actors](#service-actors)

## Commands

Run `npx rehearsal <command> <file.sim.js>` from the project where you installed Rehearsal.
Use `npx rehearsal examples` to list examples and `npx rehearsal init <dir> [example]` to copy one.

| Command | Behavior |
| --- | --- |
| `check` | tree, traceability matrix, gaps, checks needing review; exit 1 on a broken check or a gap (`--fail-on-review`: also on a check needing review). Also times each scene's replay and prints a `Slow scenes` note (never a failure) for any over `--slow-ms N` (default 2000), plus the total replay time |
| `build` | writes `./out/<name>.html`, one self-contained replay page |
| `text` | every scenario as a plain transcript, then the check |
| `reqs` | Markdown requirements document (id, text, implementers, testing scenes, status); `--out file.md` or stdout |
| `api-spec` | clean API spec & task-importable Definition-of-Done tasks (no multi-harness matrix prose); `--format json\|md` (default `json`, inferred from `.md` `--out`), `--out file` or stdout |
| `spec` | a folder to build tests from: `--out DIR` writes Markdown per tool and per world, JSON unit cases and starting states; `--out DIR --check` writes nothing and exits 1 when the folder no longer matches the sim or its review |
| `export` | deterministic JSON spec export on stdout |
| `serve` | live HTTP + SSE dev server, per-path review sync (`<sim>.review.json`), Save to sim |
| `mcp` | zero-dependency MCP server (stdio, or Streamable HTTP with `--http PORT`) + embedded live UI |
| `prompts` | the user turns of every path as test prompts for a real agent, as JSON, with the tools the script calls; `--approved` keeps fully approved paths, `--scene S` one path |
| `play` | MCP server (stdio) with the sim's own tools, answered by the sim: `--scene S --journal FILE` |
| `turn`, `path` | start the next user turn of a played path; report whether the agent stayed on it (exit 1 when not); `--findings` puts where it first left it on the review page |
| `findings` | list where agent runs first left the script; `--id ID` with `--verdict script\|design\|fixtures\|none` or `--clear` judges one |
| `record` | demo MP4 (needs Chrome and ffmpeg) |
| `examples`, `init <dir> [example]` | list bundled examples, copy one |
| `ls [folder]` | the sims being served and the ones served before; with a folder, its `*.sim.js` files |
| `show <page link \| sim.js> [scene]` | one scene as scripted, its review and its test runs. A scene is its key, path, id or title |
| `help [command]` | the menu of commands, or one command's usage |

A served page's address names its sim (`?sim=`) and the scene or test chosen, so a pasted link can be read with
`show` from anywhere on the same machine. **Load…** in the header opens another sim in the same page: it lists
recent sims and browses folders, for a browser on this machine only, and is refused while a test runs. Opening a
sim runs its code. The list of known sims is kept in `~/.local/state/rehearsal` (`REHEARSAL_STATE` moves it).

## Project scripts

To add an example, create `examples/<name>/<name>.sim.js` and a README.md next to it.
The `examples` and `init` commands and the packaging test discover it automatically.

The npm scripts for `check`, `build`, `export`, `api-spec`, `serve`, `mcp` and `record`
use [Agent Mail](../examples/mail/mail.sim.js). Run `npm test` for unit tests,
`npm run test:pack` to install and exercise the tarball and `npm run test:ui` for the headless Chrome tests. `npm run test:vm` runs a stand-in agent, not a model, in real machines;
it needs smolvm.

## Replay and review

In **Replay**, filter the scenario list by workflow. Expand **Error paths** to see the
alternatives under a happy path. A scene you select opens paused. **Review next** plays
the next unreviewed scene automatically, starting with happy paths. Space pauses and resumes.
The arrow keys step backward and forward. These shortcuts stay inactive while you type in
a note, answer or search field.

Each scene on the path ends with its own **Approve** button. Approving a scene folds it to its
title and a torn strip that says how many steps it holds and what happened in them, and brings up the next one that needs a look. An approved scene stays folded on every
path that shares it; click the strip to open it.

**Undo** on an approved scene takes that approval back, and
reopens the feedback it accepted, also after a reload. **↶ Undo** beside the playback buttons
(or Ctrl+Z) takes back the last review change, a whole **Approve full path** included, and
puts back the feedback it replaced. It goes back as far as the page was opened.

**Accept** resolves the feedback on a step and approves the scene at its current trace.
**Accept feedback on this path** does the same for the whole path. The notes and answers
remain in the review file as `resolved` history and appear dimmed. **Approve full path**
lists blocking scenes and stays disabled while a scene still has feedback, including
requests for changes, updates, questions, answers and notes. Batch approval preserves that feedback.

In **Demo**, a badge tracks a Monitor or `asyncRewake` hook watcher from startup to the
push that ends it. Both the badge and transcript mark the step that fires the watcher.
`AgentSim.markdownHTML` escapes agent replies (`say`) and renders GitHub-flavoured
Markdown, including paragraphs, headings, lists, tables, fenced code, emphasis and inline code.

A sim can declare optional `reviewPaths` entries with a `title`, a `happy` scene and an
`errors` array of scenes. Refer to scenes by unique title or full path key. Scenes
outside these groups stay accessible under their original scenario trees.

`spec` marks each scene and case `approved` only when the review file approves it as it plays now. A unit case holds the
world's fixture, `setup` changes to reach the state before the call, `args`, `result` or `error`, and the state `changes`.
Changes are JSON Patch operations with the old value added as `was`. Its README lists the gaps, such as tools no scene calls.

## Testing with a real agent

A sim can stand in for the server it describes, so you can see what a real agent does before the server exists.

`rehearsal test x.sim.js` lists one test per scenario path and its last result, and runs nothing.
`rehearsal test x.sim.js --scene S` runs one, `--all` runs every one, once each unless you give `--runs N`.
Each run uses your model account; `--budget USD` caps one message.

It needs [smolvm](https://github.com/smol-machines/smolvm) on the PATH, and nothing else in Rehearsal does. Every run gets a
new machine, deleted afterwards. The first run builds the agent's image, which takes about a minute, and keeps it in
`~/.cache/rehearsal` (`--rebuild-image` to refresh it).

- The agent is Claude Code (`claude -p`) with `claude-sonnet-5`; `--model M` changes the model.
- Press **Configure Claude** on the Test tab and choose your Claude subscription or an API key. What you save is kept in
  `~/.config/rehearsal`, readable only by you: the subscription's token, from `claude setup-token`, in
  `claude-subscription-token`, or an API key in `anthropic-api-key`. The page, the command line and a restarted server
  all find it. **Sign out** deletes it; if a token or key may have leaked, revoke it where you got it.
  The account is checked when you save it, when you press **Test connection**, and every 30 minutes while the page is open and
  visible. For a subscription a check is one very short message to Haiku, sent by the `claude` on this machine; for an API
  key it is free. From a terminal, set
  `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` instead. The machine gets a placeholder; smolvm puts the real value on
  requests to `api.anthropic.com`, the only address the machine can reach.
- A run that leaves the script is asked two more questions once it is scored. First, openly, what it took the request to mean and
  what was missing. Then it is shown the script up to where it went another way and two calls past that, and asked what led it
  there, what that should have said, and whether the script or the fixtures are wrong. Both answers are shown where it left. It is the agent's own account, so treat it as a lead.
  `--no-debrief`, or `debrief: false` in `x.tests.mjs`, turns it off.
- The sim stays outside. The agent sees the simulated tools, an empty folder and a shell, not the script.

| result | means |
| --- | --- |
| `on script` | it got there. Skipped lookups, extra calls, a refusal it got past and failed `expect` lines are listed, not judged |
| `wandered` | it got there, but made 8 or more calls in a row that the script does not have (`--allow-extra 7`) |
| `diverged` | it did not get there: a checkpoint was never made or was refused, a message never ran, or an invariant was broken |
| `error` | the agent could not start or finish, or never got the simulated tools, so the run says nothing about the script |

While a test runs, its row in the Test tab says Running where the Run button was (or Queued), and that opens the run as
it goes: the calls made so far, then the script's calls still to come. Nothing is judged until it ends.

A checkpoint is a scripted call that changes something in the sim, and the last scripted call of the scene. Results of
kept runs are worked out again whenever they are read.

The result of a test is the worst run of its last start; earlier starts are kept but not counted. Runs are kept in `x.runs/` beside the sim: the calls, the replies, the cost and the
comparison with the script. A result stays when the sim changes, slightly
faded, until the test runs again.

### On the page

`rehearsal serve x.sim.js` has a **Test** tab with every test: ready to run, not ready and why, or how its last run went. A run is
drawn as its trajectory, as long as the run was. It stays on the line while it follows the script, and drops to the lane below for calls
the script does not have, one dot each. A dashed red stretch is scripted calls it skipped, with a dot for each and how many under it. A small arrow marks each place it left
the script: calls it skipped, or one that was refused. Extra calls that lead back to the script are a detour, not a place it left. The end is a green tick when it got there or a red cross when it did not. Nothing runs until you press **Run** or **Run all**,
which says how many agent runs it is about to start. **Stop** ends the machines and drops the runs it cut off. Only the
machine the server is on can start or stop tests.

Open a test to see its runs one under the other, and the chosen one call by call: on script, extra, or never called. Each call is drawn as in Replay, a line with what went in and what came out; click either to open it, with the tool's description, the script's version where the agent sent something else, and **Question** and **Flag** for the step it belongs to. At each place it left
the script, and where it stopped if it did not reach the end, the page shows the last call on the script with what came back, what was
expected, what the agent did and said, and what it said when asked afterwards. Click any part of a path, or the red result, to go there. The test's title opens its whole scenario, every scene on the way with what the user says there; click a scene to open it in Replay. **Show in scenario** goes to that step in Replay, where
the same finding is marked, and **Back to test** returns. A run's findings replace those of the test's earlier starts,
judged or not. What you said to fix is kept in the findings file, and `rehearsal findings` lists it until it is cleared. Opening a test that is not ready shows what it needs and which of that is built.

An agent gets the same over `rehearsal mcp`: `rehearsal_test_results` draws every test's run in text, one column for each call, and
with `scene` every run of one test, what its extra calls were, what the agent said about it and what you judged. `rehearsal test`
prints the trajectory when a run ends. A run that skipped calls in five places and stopped short:

```text
           v v     v            v  v
  |    =   .=.==== .============.==.......... X
   ++++ +++       +
```

`=` made, `!` refused, `.` never made, `+` extra, `v` each place it left the script.

### A coordinator and its workers in a test

When the script has workers (`startWorker` and the steps after it), the run follows the subagents the agent really starts.
Hooks of Claude Code tell who made each call, so a worker's calls are never counted as extra calls of the agent.

- A subagent is matched to a scripted worker by the words of its prompt that tell the scripted prompts apart, so give each
  worker a name or an id in its prompt. One that fits nobody is listed as a worker the script does not have.
- Each worker is compared on its own. The order between workers is free, and so is how far one runs on after its last
  scripted step.
- The run diverges when a scripted worker is never started, never gets its message, or never makes a scripted call that
  changes something (or is refused and does not get past it). A lookup or a report it leaves out is listed only.
- The result has a line for every step of every worker, in the text and on the Test tab.
- An agent started in the shell (`claude -p`, `codex exec`) cannot be followed. The result names the command.
- Skills with `delivery: 'plugin'` are given to the agent as a plugin, so the test tries the skill as well.

Each user message is one `claude -p`, which ends only when every worker has stopped. So a message never comes in while workers
run, and a scene with `loseWorker` cannot be run: it counts as not ready. Other agents than Claude Code are not followed.

### Fixtures

A scene may count on things around the agent: a results file, a repository it can commit to. Say what it needs, in plain
words, in the sim:

```js
scene('Record a scored run', [/* steps */], [/* children */], {
  needs: { 'results-file': 'The results file of a finished run, at the path the user names.' },
})
```

Children inherit it. `act(title, scenes, { needs })` covers a group and `needs` on the sim covers every scene. A scene that
needs nothing says so with `needs: 'none'`, at any of those levels. `needs` changes neither the replay nor an approval.

The code that sets each one up goes in `x.tests.mjs`, under the same name:

```js
export default {
  fixtures: {
    'results-file': ({ write }) => write('results/run-1.json', '{"score": 0.4}'),
    'benchmark-repo': ({ exec }) => exec('git init -q bench && cd bench && echo "# Bench" > README.md'),
  },
};
```

It gets `write(path, text)`, `copy(from, to)`, `exec(command, { root, cwd })`, `work` (the agent's folder, where relative paths
start) and `scene`. It runs before the agent in every run's own machine, parents' fixtures first.

A test that cannot run says why: `needs a spec` when nobody has written what the scene needs, `requires fixtures` when some of
it has no set-up code. `--all` leaves those out. Having set-up code does not prove it sets up the right thing; each run
records which fixtures it supplied.

A negative test is not for an agent at all. It proves a refusal, and a good agent looks first and does not make the
doomed call. Give such a scene `{ kind: 'negative' }` (the fourth argument of `scene`): a test that ends there is shown
as `negative test`, is never run by an agent, and `check`, `spec` and Replay treat it as before. Scenes after it
keep their own tests, so mark the scene each path ends on.

### Hooks

When the script has a `SessionStart` or `Stop` hook that tells the agent something, the agent is told it too, through Claude
Code's own hooks. The words are the script's, at the point the script has them: what `SessionStart` says before a message, and
the `Stop` that sends the agent back to work. `Stop` says nothing to an agent that has already gone on to the calls after it, or
that has not made the calls before it. The run shows what each hook said, among the calls. Other hooks are not run; a run
lists those that add to the context in the script.

### Another agent

To use another agent, put its settings in `x.tests.mjs` beside the sim. Anything left out is as for Claude Code:

```js
export default {
  model: 'my-model',
  agent: {
    name: 'my-agent',
    base: 'node:24-slim',                       // the image to start from
    setup: ['npm install -g my-agent'],         // run once, with the network open
    hosts: ['api.example.com'],                 // all it can reach during a run
    credentials: () => [{ name: 'key', env: 'MY_API_KEY', host: 'api.example.com' }],
    version: ['my-agent', '--version'],
    // settings is a Claude Code settings file with the script's hooks, for an agent that can run them
    // plugin is the folder of a Claude Code plugin with the sim's own skills, or null
    command: ({ prompt, model, turn, mcpConfig, settings, plugin }) => ['my-agent', '--mcp', mcpConfig, '--model', model, prompt],
    read: (stdout) => ({ reply: stdout }),
  },
};
```

### By hand

The same steps without a machine, for any agent you start yourself:

1. `rehearsal prompts x.sim.js` lists the paths and the user messages in each.
2. `rehearsal turn x.sim.js --scene S --journal run.jsonl` starts a turn and prints its message.
3. Send that message to an agent whose only MCP server is `rehearsal play x.sim.js --scene S --journal run.jsonl`.
   With Claude Code: `claude -p "<message>" --mcp-config mcp.json --strict-mcp-config --setting-sources ""`, and
   `--resume <session>` for the turns after the first.
4. `rehearsal path x.sim.js --scene S --journal run.jsonl` compares the calls with the script.

The agent gets the sim's tool names, descriptions and schemas, and the results the sim gives for the arguments it sends.
What others do in the scene (`meanwhile`, `push`) and the sign-in happen for it at the same point as in the script.
The agent is on the path when it makes every scripted call and the scene's checks hold. The report marks calls made in
another message or order with `~`, calls the script does not have with `+`, missed ones with `-`, and names the arguments
that differ. It counts them (`Distance`), names the first point where the run leaves the script, and lists the hooks whose
output the agent did not get. It does not judge what the agent says.

The first point is the first scripted call the agent missed or had refused. When there is none, it is the first call made somewhere
else, a check that failed, or the point where the calls in a row the script does not have pass the allowance (7; `--allow-extra N`). A run
can stay on the path and still have one.

### Findings on the review page

`rehearsal path x.sim.js --scene S --journal run.jsonl --findings --model M --author A --replies replies.json` also puts that
point on the review page, on the step and scene that own it. `replies.json` is an array of what the agent said to each
message. Run it before you edit the sim: a run of an older version is refused. Each run
leaves its own finding, so you can see how much runs of one path differ.

Findings are drawn apart from your own notes and never change a note or an approval. The menu marks the path with `drift`;
click it to go to the step. There, say what needs fixing: the script, the tool design
(tools, hooks or skill) or the fixtures, and what is wrong with it; or clear it.
`rehearsal findings x.sim.js` lists them, and `--id ID --verdict script|design|fixtures|none --note TEXT` or `--clear` does
the same from the command line. They are kept in `x.findings.json` beside the sim.

`prompts` lists under `unplayed` the steps a tools-only server cannot stand in for, such as skills, workers and elicitation.
The agent has no files unless you give it some: a scene that has it read a repository needs one in its working directory.

## A sim file

Define the requirements, simulation and checks together in one JavaScript file.

| key | holds |
| --- | --- |
| `requirements` | `{ ID: 'one sentence' }` |
| `worlds` | named starting states. The name is a heading on the page, so say what the state is: `No notes yet`, not `Empty`. Reviews are kept under it, so renaming one later drops its approvals |
| `tools` | real functions over the state, each listing the ids it `implements` |
| `hooks` | `SessionStart`, `Stop`, ... returning `{ context, show, block }` (Rehearsal's harness-agnostic stand-in; real Claude Code hooks use `hookSpecificOutput.additionalContext`, `systemMessage`, and `{"decision":"block","reason":...}` or `{}`) |
| `invariants` | checks run after every step on every path, each naming the id it `tests` |
| `actions` | things the outside world can do, offered as buttons |
| `scenes` | the scenario tree: `scene(title, steps, children)` per world; `...act(title, [scenes])` groups a world's root scenes under a heading (a persona, a kind of scenario) with the world shown beside it |

A scenario is a path from a world down to a scene. Scenarios script inputs only. Every result comes
from the model, so two scenarios cannot disagree about what the system does. `start` takes
`env: { NAME: 'value' }`, the variables the harness launches with.

`examples/mail/mail.sim.js` is the worked example: the agent mail MCP server.

### Opt-in modelling options

- **Empty resources capability**: `resourcesConfig: {}` (or an explicit `resources: {}`) with no
  resources declares `capabilities.resources: {}` and `resources/list` answers `{ resources: [] }`.
  A sim that declares neither still answers -32601.
- **`tools.<name>.unlisted: true`**: `tools/list` never shows the tool, but `tools/call` still runs
  it, whatever `enabled` says. This models a server that hides a toolset from the listing and keeps it callable.
- **`skills.<name>.delivery: 'plugin'`**: a skill the harness loads from plugin files by its
  description, not over MCP. `loadSkill` keeps the load step and the catalog text, but skips the
  MCP Skills support row, its warning and the `skills/*` wire; a sim whose skills are all plugin
  skills declares no skills extension. A plugin skill prints as `/<name>` (the live slash name, e.g.
  `/acme:drive`), never prefixed with the MCP server name. The default stays MCP delivery.
- **Stop hook `additionalContext`**: a hook may return `{ additionalContext: 'text' }` on `Stop`.
  Under `claude-code` it reaches the agent as a system reminder and continues the turn, and the user
  sees `Stop hook says: ...` (hooks docs, checked 2026-12-26). Other harnesses warn that it reaches nobody.
  `context` on Stop is unchanged (warns, reaches nobody).
- **`expect` sees a `meanwhile` reply**: each `w.call` log entry of the `meanwhile` (world) event
  carries the tool's `result`, and the latest world event is `last.world` (the 7th `expect`
  argument), so `last.world.log[0].result` reads the reply without stashing it in state.
- **`scene(title, steps, children, { kind: 'negative' })`**: a negative test, proved by replay and never given to a real
  agent. Classify it as you write the scene: if the scripted agent has to do something a sensible one would not (call a
  tool it can tell is bound to be refused), it is negative. A refusal it could only learn of by trying stays an agent
  test. The default is `'positive'`. See [Fixtures](#fixtures).
- **`scene(title, steps, children, { expectViolation: 'REQ' })`**: commits the red side of an
  invariant. The scene's own steps pass only when the invariant that tests `REQ` goes red in them
  (the check reads "Invariant broken, as expected"); an invariant that holds fails the scene. A
  scene without the option still fails `check` when an invariant breaks. An array names several.
- **`w.call(tool, args, agent, { session })`** in `meanwhile`: the session id the call carries,
  default the agent. Pass an existing session id to model a second actor that shares another's
  session (a worker spawned inside the coordinator's session), or a distinct one to keep them apart.

## Protocol negotiation

### The MCP protocol layer (2026-07-28 stateless core)

A sim that leaves it out replays with no protocol layer: tools are always reachable. To model it,
declare the server's protocol as `mcp: { implements, versions, serverInfo, instructions, ttlMs,
cacheScope }` (`versions` may be a function of the world state; dates from `2026-07-28` on are
modern, earlier ones legacy) and connect with `start(session, { mcp: { client } })` or a
`connect({ client })` step. `client` is `modern`, `dual` or `legacy`; `versions`,
`legacyProtocol`, `capabilities`, `clientInfo` and `omit` (leave a `_meta` key out) script the rest.

- **Modern / dual-era client** probes with `server/discover`. A `-32022` retries with a mutual
  version (never `initialize`); a dual-era client falls back to `initialize` on any non-MCP
  error; a modern-only client fails.
- **Legacy client** sends `initialize`; a modern-only server refuses it with `-32022` naming its
  versions.
- **User** sees one connect line (connected, or `1 MCP server failed to connect`). **Agent**
  sees the server `instructions` (Claude Code: `# MCP Server Instructions`; the connect line in
  the replay expands to the same text; `check` advises when `mcp.instructions` is empty, and
  `--strict-advice` makes that exit 1) and, on failure, no
  tool definitions: a later `call` returns `No such tool available`.
- On a modern connection every `tools/call` carries `_meta` (`protocolVersion`,
  `clientCapabilities`, `clientInfo`) and its result `resultType` and `serverInfo`. A tool's
  `requires: { elicitation: {} }` answers `-32021` with `data.requiredCapabilities` when the client
  did not declare it. Each event's `wire` holds the JSON-RPC both ways; the page shows it
  collapsed, as something neither the user nor the agent sees.

`examples/mcp-core/mcp-core.sim.js` is the worked example. `mcp.mjs` itself is dual-era:
`server/discover`, per-request `_meta` validation (`-32602`, `-32022`), `resultType`, `serverInfo`
and cache hints for modern requests, and the 2024-11-05 `initialize` handshake (with `ping`) for
legacy clients; `--modern-only` refuses `initialize`, naming the supported versions.

`rehearsal mcp <sim> --http PORT` serves the same handler over Streamable HTTP instead of stdio:
one POST endpoint at `http://127.0.0.1:PORT/mcp` (`--http-host` to bind elsewhere, `0` for an
ephemeral port, printed on stderr). It validates `MCP-Protocol-Version` (against the body's
`_meta`), `Mcp-Method`, `Mcp-Name` (on `tools/call`, `resources/read`, `prompts/get`, base64
sentinel accepted) and `Mcp-Param-*` (`-32020`, HTTP 400), `Content-Type` (415), `Accept` (406)
and `Origin` (403; loopback origins and each `--http-origin URL` allowed), answers GET and DELETE
with 405 (no HTTP+SSE stream), a notification with 202 and `-32601` with 404, and replies JSON.
It is modern-only: `initialize` is refused with `-32022`.

### Multi round-trip requests (MRTR)

A tool asks the client for more input by returning `ctx.inputRequired({ inputRequests,
requestState })` (also `AgentSim.inputRequired`) instead of a result. `inputRequests` maps a key to
`{ method, params }`, where `method` is `elicitation/create`, `sampling/createMessage` or
`roots/list`. The `mrtr(tool, args, answers)` step scripts the client: `answers` is one
`inputResponses` map per round, or `(inputRequests, round, state, requestState) => map`; `null`
means the client stops retrying. Each retry is a new `tools/call` with a new JSON-RPC id,
`inputResponses` and `requestState` echoed unchanged. The tool reads `ctx.inputResponses`,
`ctx.requestState`, `ctx.round` and `ctx.clientCapabilities` (from the connection, or
`mrtr(..., { capabilities })` without one). A `requestState`-only answer is retried at once.

- **User** sees each round's elicitation form or link, a sampling request to their model, and
  (dimmed) roots the client shares on its own. **Agent** sees one `tool_use` and the final
  `tool_result`; a stopped client gives it a tool error.
- The step flags (as `problems`) an input_required with neither field, a method outside the three,
  a request for a capability the client did not declare, malformed answers, and a server error
  after missing answers (it SHOULD ask again). A `call` step that gets `input_required` is an error.
- One loop (`mrtrLoop` in `engine.js`) runs every input_required round: the `mrtr` step
  (`tools/call`, with the same preflight and error policy as `call`), `resources/read` of a
  resource with `ask` (so a client that did not declare `elicitation` is flagged there too),
  `prompts/get`, and the single-round `elicit` step, which keeps its own event shape. Tasks'
  `taskInput` answers through `tasks/update` and is separate. `apiSpec` lists each tool's and each
  prompt's `inputRequired` methods. `examples/mrtr/mrtr.sim.js` is the worked example.
- A prompt's `get(state, args, ctx)` may return `ctx.inputRequired(...)` too. The
  `prompt(name, args, answers, { capabilities })` step scripts the client exactly as `mrtr` does;
  each retry is a new `prompts/get` carrying `inputResponses` and `requestState`. The user sees
  each round's form or link, the agent only the final messages; a stopped client puts nothing in
  the conversation. The `MRTR` and per-method support rows gate it as they gate tools, and a
  prompt that completes at once keeps its one-round event. `examples/prompts` shows one.

### Deprecation flags on a resource that asks

A resource's `ask` is an elicitation by default. Give it `method: 'roots/list'` or
`method: 'sampling/createMessage'` (plus `params`) and `readResource` shows the same deprecation
flags the `mrtr` step raises (in `ev.deprecations`, the warning text, `analyze().deprecations`
and `apiSpec().deprecated`), including `sampling.includeContext`. A plain elicitation raises none.

### List changes with an agent effect (`refetch`)

`listChanged('tools' | 'prompts' | 'resources', { change?, refetch: true })` also plays the client
re-listing after the notification. The event gains `refetch` (the list request and response, the names,
`stale`) and, for tools, `agentTools`: the set the agent holds afterwards, which gains or loses tools that
declare `enabled(state)`. Where the harness does not refresh that list the agent stays stale and the event
warns; where its support is undocumented the refetch is shown with a caveat. Without `refetch` nothing changes.

### Authorization extensions and token refresh

`authorize()` (HTTP only; a stdio server has no auth) takes opt-in options for the two MCP
authorization extensions and for an expired token. Without them a step is unchanged.

- `extension: 'client-credentials'` with `credentials: 'jwt' | 'secret'`, `clientId`, and optionally
  `aud` and `expectedIssuer`: no browser and no consent; the token request carries `resource`.
- `extension: 'enterprise-managed'` with `idp` (and `policy: 'deny'` for the IdP refusing): the ID-JAG
  exchange at the IdP, then the jwt-bearer grant at the authorization server.
- `refreshToken: true` on a grant, then `expired: true` on a later step: the 401 `invalid_token`, the
  refresh, the retried call. `refreshFails: true` (or a grant with no refresh token) sends the user
  back through consent. The event carries `refresh: 'ok' | 'failed' | 'none'`.

## Harness adapters

The Claude Code adapter records the behaviour checked on 2026-12-26 (v2.1.358) against the
[MCP](https://code.claude.com/docs/en/mcp), [channels](https://code.claude.com/docs/en/channels),
[channel reference](https://code.claude.com/docs/en/channels-reference),
[hooks](https://code.claude.com/docs/en/hooks), [tools](https://code.claude.com/docs/en/tools-reference),
[headless](https://code.claude.com/docs/en/headless) and [changelog](https://code.claude.com/docs/en/changelog) pages. This covers SessionStart,
UserPromptSubmit, Stop, async delivery, HTTP hook restrictions on SessionStart and Setup,
channels, tasks, skills over MCP and elicitation. Unverified features are marked `unknown`.

`engine.js` holds one adapter per harness (`claude-code`, `codex`, `gemini-cli`, `antigravity`, `copilot`; Copilot has three surfaces: `cli`, `ide` for VS Code agent mode, `sdk`). An adapter has
a `label`, a `launch` command per mode (`{ interactive: 'claude', headless: 'claude -p' }`), a
`banner` (`{ glyph, title }`), the `modes` and `surfaces` it runs in, `defaults` for the
selection, `toolName()`, `hook()` and `push()`, and a `support` table:

- `support.mcp` has one entry per row of the MCP standards matrix (`AgentSim.MCP_FEATURES`,
  milestones `REHEARSAL-M-MCP-*`): `CORE`, `TRANSPORT`, `TOOLS`, `RESOURCES`, `PROMPTS`,
  `ELICITATION`, `MRTR`, `SUBSCRIPTIONS`, `TASKS`, `SKILLS`, `APPS`, `AUTH`, `PROGRESS`,
  `PAGINATION`, `COMPLETION`, `ERRORS`, `DEPRECATED`.
- `support.hooks` has `http` and `async`, in the same shape.

Each entry is `{ status, conditions?, source, note? }`, where `status` is `yes | partial | no |
unknown`, `source` is the URL the fact comes from (or `null` when unverified), and `conditions`
may name `modes`, `surfaces`, `minVersion`, `optIn` and `minProtocol`.
`AgentSim.validateAdapter(id, adapter)` lists contract violations.

A run replays under a selection `{ mode, surface, version, protocol, optIns }`: the adapter's
`defaults`, then the sim's `harnessOptions`, then the caller (`run`/`analyze`/`exportSpec` take
`mode`, `surface`, `version`, `protocol`, `optIns` or `selection`; the page has a mode control
and reads `?mode=&surface=&version=`). A condition the selection fails makes the
feature unavailable, and the step warns. A `partial`, an `unknown`, or a condition the selection
leaves open (no version pinned) becomes a caveat on the step, shown as an amber warning and
exported as `caveats`. The export also carries `harnessSelection` and the resolved
`harnessSupport` matrix.

The Antigravity adapter was checked on 2026-12-26 against antigravity.google/docs (hooks, MCP, MCP Apps, build MCP
servers, build plugins) and the CLI [changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)
(1.6.4); none of it was tested against a running `agy` session. A hook's `context` under `PostToolUse` or
`UserPromptSubmit` is modelled as a portable (Agent Plugins 1.1.0) plugin hook, in the App and the CLI only. Not
modelled: a native `PostToolUse` hook replacing the tool output (`overwriteResult`), and the
`NotificationTimeoutSeconds` wake of a command that is still running.

The Copilot adapter was checked on 2026-12-26 against the GitHub Copilot [hooks](https://docs.github.com/en/copilot/reference/hooks-configuration),
[CLI command](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) and
[SDK MCP](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/mcp) pages, the VS Code
[MCP guide](https://code.visualstudio.com/api/extension-guides/ai/mcp), the CLI
[changelog](https://github.com/github/copilot-cli/blob/main/changelog.md) (1.0.129) and the
[SDK source](https://github.com/github/copilot-sdk). An entry read from the source says `read from source` in its
note; none of it was tested against a running Copilot. A `minVersion` is a CLI version, and an older one reads
`unknown`. Not modelled: the CLI puts only allowlisted servers' instructions in the system prompt up front and
retrieves the others on demand, while the replay shows every server's; a truncated tool name gets no numeric
suffix and Unicode is replaced, not Punycode-encoded; experimental Tasks for `taskSupport: "required"` tools.

The Codex adapter was checked on 2026-12-26 against the [MCP](https://developers.openai.com/codex/mcp),
[hooks](https://developers.openai.com/codex/hooks) and [changelog](https://learn.chatgpt.com/docs/changelog) pages and
OpenAI's [source](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs) at 0.180.0. An entry read from the source
and not from the docs says `read from source` in its note; none of it was tested against a running Codex. Not
modelled: Codex keeps a tool call open while it polls an MCP task, and it asks for progress without showing it.
The tool list is refreshed on `list_changed` only with `--enable mcp_tool_list_changed`, so the subscriptions
example breaks its refresh requirement under `codex` without that opt-in.

The Gemini CLI adapter was checked on 2026-12-26 against the [MCP](https://geminicli.com/docs/tools/mcp-server/) and
[hooks](https://geminicli.com/docs/hooks/) pages and Google's [source](https://github.com/google-gemini/gemini-cli/tree/v0.74.1/packages/core)
at 0.74.1. An entry read from the source says `read from source` in its note; none of it was tested against a running
Gemini CLI. An `unknown` means no statement or implementation was found. Not modelled: Gemini CLI reads only the first
page of `tools/list` and `prompts/list`, and the engine replays every page. Google's
[README](https://github.com/google-gemini/gemini-cli/blob/v0.74.1/README.md) limits the CLI to Gemini Code Assist
Standard or Enterprise, Code Assist for GitHub and paid API or Vertex keys since 2026-06-18.

The `examples/` sims pin the Claude Code channel selection in
`harnessOptions` (`--channels`, protocol 2025-11-25): Claude Code's v2 runtime does not register a
channel server that negotiates 2026-07-28, and MCP Tasks need 2026-07-28, so a sim cannot have both.

## Saving a branch

`rehearsal serve` can write steps into the sim file as a new scene. Where it goes follows from the step
they start from (`AgentSim.branchPlacement(def, nodeId, step)`):

- At the end of a scene (all its own steps ran), the branch is that scene's last child.
- Part-way through a scene, it is the next sibling of that scene. The new scene starts with the
  scene's steps that already ran, copied from the source, so it replays the same path.

POST `{ simSha256, pathKey, pos, title, steps }` to `/api/save-branch` on the serve process, which:

- answers loopback peers only, refuses a cross-origin request, and only takes `application/json`;
- writes only the sim file it serves (nothing in the request names a path);
- refuses with 409 when the file on disk no longer has the sha256 sent, or when the parent
  already has a scene with that title;
- finds the parent's `scene(...)` call in the source (by its call site; a scene built by a helper
  function is refused with 422), splices the new scene in as text, then loads and replays the result
  and refuses with 422 unless it holds the old tree plus the new scene, replaying what the steps did;
- writes it atomically (a temp file beside the sim, then rename, keeping the file mode);
- reloads the sim and runs the check, returning the gaps. The saved scene has no `expect` yet, so the check
  lists `leaf "<title>" checks no requirement` until you add one.

Open pages reload the sim and show the new scene.

## What the check refuses

- a requirement that no tool or hook implements, or that no scene tests
- a tool, hook or check that cites no requirement, or an unknown id
- a leaf scene that checks nothing, or does not end with the agent idle
- a branch that repeats its sibling's steps
- a non-root scene whose own steps call `start()`, and any scene with more than one `start()`: a new session below the root is a scenario inside a scenario. Make it its own root scene that starts from the world (the review UI shows the same warning on the scene)

Paths that end in the same server state are listed as information.

## Reviews and stamps

`serve` and `mcp` keep the owner's review of each scene in `<name>.review.json` beside the sim. An
approval records the scene's `traceHash` (its observable behaviour) and, as `reqStamps`, a stamp
(the FNV-1a hash, `AgentSim.requirementStamp(text)`) of the text of every requirement the scene's
own checks cite. A change to the trace turns the approval into `changed`. Rewording a requirement
does not change the trace, so the stamp catches it:

- `check` lists, under `## Needs review`, every check of an approved scene whose cited requirement
  text no longer matches its stamp, naming the requirement, the scene and the check. It does not
  fail the run; `--fail-on-review` makes it exit 1.
- The page marks such a scene `↻` in the tree (status `needs_review`, under "needs attention"),
  counts it in the review summary, tags the check `needs review`, and offers `↻ Re-approve`.
- `summarizeReview` (and the MCP `rehearsal_status`, `rehearsal_list_scenes` and
  `rehearsal_get_feedback` tools) report `needs_review` per scene with its `needsReview` checks.
- Re-approving the scene refreshes its stamps. An approval posted without `reqStamps` is stamped
  by the server from the sim on disk. `AgentSim.staleChecks(def, review, analysis)` is the one
  comparison everything above uses; `analyze` returns `cites` and `stamps` per scene.

Neither the sim file nor older review files change: a review record with no `reqStamps` reports
nothing new.

## Event delivery

`push(event, payload)` delivers through the harness channel and also appends to the run's one event
log. `eventsList()` models `events/list`; `eventsPoll(event, { cursor, limit })` models `events/poll`
(cursor-based, returns `events`, `nextCursor`, `hasMore`). Webhook delivery is server-to-server and is
not modelled. See [MCP coverage](../MCP-MATRIX.md) row 18.

## App display modes

The `app()` bridge models the host's side of two more `ui/*` exchanges; the app HTML is still never
run. `{ displayMode: 'inline' | 'fullscreen' | 'pip' }` is the app's `ui/request-display-mode`: the
host answers with the mode actually set (the current one when it declines) and, on a change, sends
`ui/notifications/host-context-changed`. A tool's `ui.displayModes` is the app's declared
`availableDisplayModes` and `def.uiHost = { availableDisplayModes }` is the host's; a mode outside
either is declined with a problem. `{ teardown: 'reason', fail?: 'message' }` is the host's
`ui/resource-teardown` request and the app's answer (`{}` or a `-32000` error); after it the app
is gone and later interactions are problems. Both are opt-in: a trace that uses neither is
unchanged. `size-changed` is not modelled. See [MCP coverage](../MCP-MATRIX.md) row 17.

## Event streams

`eventsStream(event, { cursor?, heartbeatMs?, heartbeat?, name? })` models `events/stream` (push
delivery) over the same event log and the listen registry. The step answers with
`notifications/events/active` (cursor, `truncated: false`, the granted `heartbeatMs`) and, for a
`cursor` of the form `c<n>`, replays the log after it; without one the stream starts from now. Each
later `push()` of that event carries the occurrence as `notifications/events/event` (`eventId`,
`name`, `data`, `cursor`) on its `wire`. The stream is an entry in the listen registry, so
`endListen(name, 'cancel' | 'server')` closes it and a reconnect or restart drops it. An unknown event
or bad cursor is `-32602`; a server with no events answers `-32601`. `eventsList` and `eventsPoll`
are unchanged. Webhook delivery is server-to-server and is not modelled. See [MCP coverage](../MCP-MATRIX.md) row 18.

## Waking an idle agent: the waiter

`backgroundWatch(event, opts)` models the agent starting something in the background that hears a server event. The
default, `via: 'command'`, is the waiter: a command that blocks until the event, prints it and exits. Use it unless a
scene is about one harness's own mechanism. The same step plays under all five harnesses:

```js
backgroundWatch('mail.arrived', { command: 'node wait.mjs --source events.log', filter: (mail) => mail.urgent }),
stop(),
push('mail.arrived', { urgent: true }),   // the waiter exits; the idle session wakes
```

- `command` is required. `filter(payload)` is optional: a push it refuses leaves the watcher armed and the agent asleep.
- One-shot: after it fires, start another. An event pushed in between is reported by the next one at once.
- `claude-code`, `antigravity`, `copilot`: the command runs in the background and its end wakes the idle agent, which
  receives the event. `gemini-cli`: only with the opt-ins `tools.shell.backgroundCompletionBehavior=inject` and
  `experimental.modelSteering`. `codex`: it does not wake when a command ends, so the replay shows a relay that
  queues a fixed message as the user with `codex queue`; the event text is not in it.
- `dropWaiter(event)` ends the watcher without an event, as a killed waiter does; the agent is not told. Server code
  (tools, `rest`, hooks) sees it through `ctx.waiting(event)`, which stands for the waiter's heartbeat: a real server
  records when it last heard from the waiter and, when that is too long ago, asks the user to tell the agent.
- An `expect` reads the step as `all.watch` (7th argument); `all.watch.caught` is set when an event was already waiting.

The real scripts, and what was observed on which version, are in [examples/wake](../examples/wake/README.md).

## Coordinator: one agent to talk to, one worker for each topic

The user talks to one agent, the coordinator. It starts a worker for each topic; a worker has a context of its own and reports
when it stops. The same steps play under all five harnesses, each with its own calls:

```js
startWorker('worker-1', 'You are worker-1. Your one job is topic 1. ...'),
stop(),
workerCall('worker-1', 'take_topic', { id: '1' }),          // a real call to the modelled server, as the worker
workerReport('worker-1', 'Topic 1 needs an answer: ...'),   // ends its turn; wakes an idle coordinator where that is known
messageWorker('worker-1', 'The answer is recorded. Carry on.'),
loseWorker('worker-1'),                                     // it dies; the coordinator is not told
```

- A worker's calls cost the coordinator no context: the page draws them on a band and says who sees them. Tools read the worker's
  name as `ctx.agent`. The arguments can be a function of the worker's last result and the state.
- Workers run beside the coordinator, so `workerCall` is allowed while the coordinator is idle and does not wake it.
- After a report the worker is idle until `messageWorker`. A new `start()` loses every worker: they belong to the
  session that started them, so what must last belongs on the server.
- A step that could not happen (a call by a lost worker, a second start under one name) changes nothing and has an `error`.
- An `expect` reads the latest worker step as `all.worker` (7th argument): `what`, `worker`, `result`, `error`, `parts`.
- Under `codex` a report does not wake an idle coordinator: it sees the report at its next turn. A stop hook that asks for a waiter
  starts one: the scene "The coordinator cannot leave without a waiter" in `examples/coordinator`.
- What a harness does not document is a caveat on the step: for `gemini-cli` and `copilot`, whether a report wakes an idle
  coordinator and a second message to a worker; for `copilot`, the names of the calls.

`rehearsal test` runs a team for real with Claude Code: the agent starts its own subagents, their calls reach the simulated
tools as theirs, and each is held to its worker's steps. See [A coordinator and its workers in a test](#a-coordinator-and-its-workers-in-a-test).

A server, a skill and what was observed with real agents are in [examples/coordinator](../examples/coordinator/README.md).

## Antigravity: background watcher wake-up

Antigravity (`agy`) documents no MCP event channel, so a sim whose events come from an outside stream
(`GET /api/v1/events` SSE) cannot use `push()` alone under `harness: 'antigravity'`: the event is dropped and
nothing wakes an idle session. What agy documents is a background task whose completion wakes the agent. The
`backgroundWatch(event, opts)` step models the agent starting one:

```js
backgroundWatch('mail.arrived', { command: 'curl -N http://localhost:8080/api/v1/events | head -n 1', endpoint: 'GET /api/v1/events' }),
stop(),
push('mail.arrived', { from: 'OPS' }),   // the watcher finishes; the idle session wakes
```

- `via: 'run_command'` (needs `command`; optional `waitMs` is `WaitMsBeforeAsync`) starts a
  `run_command` background task. `via: 'tool'` (needs `tool`, optional `args`) is an MCP tool configured with
  `tools.<name>.background: "always"`; the step shows that setting. `endpoint` is a label (a declared `rest`
  endpoint adds its requirements); `name` is the watcher id (default `w1`, `w2`, ...).
- The next `push()` of that event completes the watcher. It is one-shot: after it, start another
  `backgroundWatch` to hear the next event. A completion wakes an idle session; mid-turn it is queued and does not
  wake. The event log and any open `eventsStream` see the push as usual.
- Sourced (antigravity.google/docs: hooks, mcp, schedule; the CLI changelog): the `run_command` and `manage_task`
  arguments, the per-tool `background` setting, and that a finished background task wakes the agent.
  **Unknown, so not modelled:** the completion message text (the notice wording is display-only), whether it carries
  the task's stdout, so the event payload is not injected and the replay says so; when a mid-turn completion is read;
  whether `IsDaemon` or `WaitMsBeforeAsync` tasks wake differently; whether an MCP tool's background call wakes
  the way a `run_command` task does.
- Other harnesses have only the waiter above (and Claude Code the two below): any other `via` is recorded with a
  warning and their `push()` is unchanged. A `push()` with no open watcher under antigravity is dropped exactly as before. See
  [MCP coverage](../MCP-MATRIX.md) row 18.

## Security

### Principals, scopes and 401/403

Security is modelled only when the sim declares it. With no `mcp.auth` nothing is guarded and every caller is the
default local principal `{ subject: 'local', issuer: 'local', scopes: ['*'], claims: {} }`, readable as
`ctx.principal` (tools, rest endpoints, hooks, events). Declare `mcp: { auth: { issuer?, server? } }` to turn it on:

- A granted `authorize({ ..., principal: { subject, issuer?, scopes?, claims? }, session?: 'name' })` binds the
  session to that principal (the identity the IdP returns; `scopes` default to the granted scope, `session` to the
  current one). Several sessions may carry the same subject. The step's user line says who signed in; the event
  carries `principal`, and later tool/rest events name who they ran as. A step-up widens the same session's scopes.
- A session holding no token has `ctx.principal === null`. A tool or rest endpoint that declares `auth: true`,
  `scopes: ['a']` or an `authorize(state, args, ctx)` hook (returns a deny reason string, or nothing to allow) is
  answered **401** with its `WWW-Authenticate` challenge when there is no token, **403 insufficient_scope** (naming the
  scope) when scopes are missing, and **403** with the reason when the hook denies. The event carries `challenge`;
  no login tool is needed in the sim, and `'*'` satisfies any scope.
- `apiSpec` lists `auth` and `scopes` per tool; a tool that requires auth on a server declaring no `mcp.auth`
  is a problem (a rest endpoint's older `auth: 'required'` label stays documentation unless `mcp.auth` is declared). Who the caller is (from the token) is client-side; owners and certification stay server rules.

## Service actors

`authorize({ ..., actor: 'runner' })` and `rest(endpoint, req, { actor: 'runner' })` (or `rest(method, path, req, { actor })`)
mark a non-agent caller, such as a service using client credentials. The actor's token binds a principal under its
own name (not the agent session's), its REST calls run as that principal, and the replay draws them in a separate
band ("Not the agent") instead of the user's terminal or the agent's context; the events carry `actor` and no agent
`parts`. An actor that has not signed in is challenged 401 like any tokenless caller.
An actor's step is not the agent's turn: an idle agent stays idle, and the next watched event wakes it.

## Claude Code: channels are stdio-only; HTTP servers use a watcher

Claude Code channels (`notifications/claude/channel`, `--channels`) are for local stdio servers. MCP events (public
beta from v2.1.345, `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`, claude.ai Pro/Max/Ultra, interactive terminal with Code
Mode off, protocol 2026-07-28) can also wake Claude from a remote HTTP server; **the replay does not model them**. So under `claude-code` a `push()` depends on `def.mcp.transports`:

- stdio only (`transports: { http: false }`): delivered as a channel, as before.
- HTTP only (`transports: { stdio: false }`): dropped with a recorded warning; the idle session stays asleep, and a
  `subscribe()` line is not shown to the agent. The event is still in the event log.
- both (the default): delivered as a stdio channel, with a warning that the HTTP deployment gets nothing.

`backgroundWatch` models two other wake paths for an HTTP server: `via: 'monitor'` (the Monitor tool on the SSE feed;
each line reaches Claude and wakes it: the headless docs say so for a waiting `claude -p` run, and for an idle
interactive session it was observed on 2026-12-26) and `via: 'hook'` (an `asyncRewake` command hook, which wakes the
idle session only when the command exits with code 2, as the replay assumes; `hookEvent` defaults to `SessionStart`).
Both need `command`; the event payload is not injected, although Claude receives what the command prints. Not modelled:
the Monitor deadline (5 minutes by default, at most 30), its expiry notice, and a watch staying armed after a line. The replay draws a Monitor watcher as the `Monitor(description)`
tool call with its command, and a hook watcher as the `asyncRewake` hook; "Ran command" is only for `run_command`.

A requirement may be `{ text, owner: 'server' | 'client' }`. The owner shows in the traceability view and export,
and a server element (tool, event, rest endpoint, ...) that `implements` a client-owned requirement is a problem:
how an agent is woken is the client's behaviour, checked with `expect`, not a server feature. A client-owned
requirement needs no implementing element: a passing `expect` makes it `holds`, and no test makes it `untested`.
