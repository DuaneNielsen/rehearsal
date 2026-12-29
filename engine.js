// rehearsal engine. Runs unchanged in the browser page and in node.
//
// A sim file is ONE structure that describes one agentic experience:
//   requirements  { ID: 'one sentence' }
//   worlds        { name: () => state }                              named starting states
//   tools         { name: { implements: [ID], doc, example, async?, task?, run(state, args, ctx) } }
//                 async: true serves the tool as an MCP task (see the Tasks extension section)
//   hooks         { SessionStart: { implements: [ID], async?, run(state, ctx) } }   returns { context, show, block }
//                 (Stop also takes additionalContext: claude-code only, where it continues the turn)
//   skills        { name: { implements: [ID], summary, body, delivery? } }  Skills over MCP (progressive load);
//                 delivery: 'plugin' marks a skill the harness loads from plugin files by its description:
//                 same load step, and the catalog and load print /<name> (no server prefix), but no MCP Skills support row, extension or wire
//   prompts       { name: { implements: [ID], arguments?, get(state, args, ctx) } }  user-invoked (prompts/get);
//                 get may return ctx.inputRequired(...) to run MRTR rounds first (see the MCP prompts section)
//   events        { name: { implements: [ID], doc, format?(payload, state, ctx) } } MCP Events / Channels
//                 push (channel), poll (eventsList / eventsPoll over one cursor log) are delivery modes of
//                 the same events; webhook delivery is server-to-server and out of scope (see MCP-MATRIX row 18)
//   invariants    [ { tests: ID, label, check(event, state) } ]      checked after every step on every path
//   actions       { label: (world) => ... }                          things the outside world can do
//   scenes        { worldName: [ scene(title, steps, children) ] }   the scenario tree
//                 act(title, [scene, ...]) groups root scenes of a world under a heading (spread it into the array)
//                 scene(title, steps, children, { expectViolation: 'REQ' | ['REQ'] }) commits the red side of an
//                 invariant: the scene passes only when that requirement's invariant goes red in its own steps
//
// A scenario is a path from a world to a scene. Scenarios script inputs only. Tools and hooks
// are real functions over the state, so every result on screen is computed by the one model.
// The harness adapter decides who sees what: the user, the agent, both or nobody.
(function (g) {
  const T0 = Date.UTC(2026, 10, 25, 9, 0, 0);
  const tok = (s) => (s ? Math.ceil(String(s).length / 4) : 0);
  const pretty = (v) => JSON.stringify(v, null, 2);

  // Deterministic 32-bit FNV-1a hex hash (runs identically in browser and Node).
  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  // ---- Harness adapter contract -------------------------------------------------------------
  //
  // An adapter declares, for every MCP feature row of the standards matrix (REHEARSAL-M-MCP-*),
  // a support entry:
  //
  //   { status: 'yes' | 'partial' | 'no' | 'unknown',
  //     conditions?: { modes?: ['interactive'|'headless'], surfaces?: ['cli'|'ide'|...],
  //                    minVersion?: '2.1.304', optIn?: '--channels',
  //                    minProtocol?: '2025-11-25', maxProtocol?: '2025-11-25',
  //                    excludeProtocols?: ['2026-07-28'], auth?: ['claude.ai', 'console'] },
  //     otherwise?: 'partial' | { status, note?, source? },  // the status when a condition is
  //                                                          // unmet; default 'no'
  //     source: 'https://...' | null,   // where the fact comes from; null = unverified
  //     note?: 'free text' }
  //
  // A row whose facts differ inside it (SUBSCRIPTIONS: list_changed vs listen; DEPRECATED:
  // roots vs sampling) declares them per sub-feature instead:
  //
  //   { parts: { list_changed: <entry>, listen: <entry> }, source?, note? }
  //
  // The sub-feature names a row accepts are listed in MCP_FEATURES[row].parts. A row with parts
  // resolves to the common status of its parts, or 'partial' when they differ. Resolving
  // 'ROW.part' reads that part, or the row entry when the row declares no parts.
  //
  // Hook capabilities (support.hooks.http, support.hooks.async) use the same entry shape.
  // The replay resolves each entry against a harness selection { mode, surface, version,
  // protocol, optIns, auth } that the sim (def.harnessOptions) and the page can set. A condition
  // the selection does not meet switches the feature to its 'otherwise' status ('no' unless
  // declared); a condition the selection leaves open (no version pinned, say), a 'partial' and
  // an 'unknown' become caveats, shown as warnings in the replay.
  const MCP_FEATURES = {
    CORE: { milestone: 'REHEARSAL-M-MCP-CORE', title: 'Stateless core, server/discover and per-request _meta' },
    TRANSPORT: {
      milestone: 'REHEARSAL-M-MCP-TRANSPORT', title: 'Transports: stdio and Streamable HTTP',
      parts: { stdio: 'stdio transport', http: 'Streamable HTTP transport', sse: 'HTTP+SSE transport (deprecated)' },
    },
    TOOLS: { milestone: 'REHEARSAL-M-MCP-TOOLS', title: 'Tools: list, call, structured results, errors' },
    RESOURCES: { milestone: 'REHEARSAL-M-MCP-RESOURCES', title: 'Resources: list, read, templates' },
    PROMPTS: { milestone: 'REHEARSAL-M-MCP-PROMPTS', title: 'Prompts' },
    ELICITATION: {
      milestone: 'REHEARSAL-M-MCP-ELICITATION', title: 'Elicitation (form and URL modes)',
      parts: { form: 'form-mode elicitation', url: 'URL-mode elicitation' },
    },
    MRTR: { milestone: 'REHEARSAL-M-MCP-MRTR', title: 'Multi round-trip requests (input_required)' },
    SUBSCRIPTIONS: {
      milestone: 'REHEARSAL-M-MCP-SUBSCRIPTIONS', title: 'subscriptions/listen and list-changed events',
      parts: {
        list_changed: 'list-changed notifications',
        listen: 'subscriptions/listen event push (channels)',
        listen_rpc: 'subscriptions/listen stream (core, 2026-07-28)',
      },
    },
    TASKS: { milestone: 'REHEARSAL-M-MCP-TASKS', title: 'Tasks extension (io.modelcontextprotocol/tasks)' },
    SKILLS: { milestone: 'REHEARSAL-M-MCP-SKILLS', title: 'Skills over MCP extension' },
    APPS: { milestone: 'REHEARSAL-M-MCP-APPS', title: 'MCP Apps extension' },
    AUTH: { milestone: 'REHEARSAL-M-MCP-AUTH', title: 'Authorization' },
    PROGRESS: {
      milestone: 'REHEARSAL-M-MCP-PROGRESS', title: 'Progress and cancellation',
      parts: { progress: 'progress notifications', cancellation: 'request cancellation' },
    },
    PAGINATION: { milestone: 'REHEARSAL-M-MCP-PAGINATION', title: 'Pagination and list caching' },
    COMPLETION: { milestone: 'REHEARSAL-M-MCP-COMPLETION', title: 'Argument completion' },
    ERRORS: { milestone: 'REHEARSAL-M-MCP-ERRORS', title: 'Error codes' },
    DEPRECATED: {
      milestone: 'REHEARSAL-M-MCP-DEPRECATED', title: 'Deprecated features: roots, sampling, logging',
      parts: { roots: 'roots', sampling: 'sampling', logging: 'logging' },
    },
  };
  const HOOK_FEATURES = {
    http: { title: 'HTTP hooks' },
    async: { title: 'Async hooks' },
  };
  const SUPPORT_STATUSES = ['yes', 'partial', 'no', 'unknown'];
  const CONDITION_KEYS = ['modes', 'surfaces', 'minVersion', 'optIn', 'minProtocol', 'maxProtocol', 'excludeProtocols', 'auth'];
  const SELECTION_DEFAULTS = { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [], auth: null };
  const MODES = ['interactive', 'headless'];

  // Builds a full support table from the v0.2 yes/no flags, so the three adapters keep their
  // behaviour. Rows the flags never covered are 'unknown'; tools are 'yes' because the engine has
  // always let every harness call tools. Facts are unverified (source null) until the
  // per-harness tasks replace them with sourced entries.
  function legacySupport(flags) {
    const legacy = (v) => ({ status: v ? 'yes' : 'no', source: null, note: 'migrated from the v0.2 yes/no flag; unverified' });
    const mcp = {};
    for (const key of Object.keys(MCP_FEATURES)) mcp[key] = { status: 'unknown', source: null };
    // No harness documents which MCP era its client speaks (modern 2026-07-28, dual-era or legacy
    // initialize-only), so CORE stays unknown; a sim models the era with connect({ client }) or a
    // harness protocol selection, and every connect event carries this caveat.
    mcp.CORE = { status: 'unknown', source: null, note: 'client era (modern, dual-era or legacy) is undocumented; set connect({ client }) or a harness protocol' };
    mcp.TOOLS = legacy(true);
    mcp.SKILLS = legacy(flags.skills);
    mcp.TASKS = legacy(flags.tasks);
    mcp.SUBSCRIPTIONS = legacy(flags.events);
    return { mcp, hooks: { http: legacy(flags.httpHooks), async: legacy(flags.asyncHooks) } };
  }

  // Claude Code's support table. Every fact is read from the vendor docs, rechecked on 2026-12-26 (v2.1.358):
  //   MCP       https://code.claude.com/docs/en/mcp
  //   changelog https://code.claude.com/docs/en/changelog
  //   channels  https://code.claude.com/docs/en/channels  and  .../channels-reference
  //   hooks     https://code.claude.com/docs/en/hooks
  // A feature the docs do not mention is 'unknown', never 'yes' and never 'no'.
  const CC_MCP = 'https://code.claude.com/docs/en/mcp';
  const CC_CHANNELS = 'https://code.claude.com/docs/en/channels';
  const CC_HOOKS = 'https://code.claude.com/docs/en/hooks';
  // backgroundWatch via 'command', the waiter: a command that blocks until the event, prints it and exits. It is the
  // portable way to wake an idle agent, so it is every adapter's default. What each harness did with it was observed
  // on real runs; examples/wake/README.md records the versions, the dates and what was not tried.
  const WAKE_TESTED = 'https://github.com/DuaneNielsen/rehearsal/blob/main/examples/wake/README.md';
  const WAITERS = {
    'claude-code': { tool: 'Bash', args: (command) => ({ command, run_in_background: true }), done: (id) => `Background command ${id} completed (exit code 0)` },
    antigravity: { tool: 'run_command', args: (command) => ({ CommandLine: command }), done: (id) => `Background task ${id} finished` },
    copilot: { tool: 'bash', args: (command) => ({ command, mode: 'async' }), done: (id) => `Shell command ${id} has completed successfully` },
    'gemini-cli': {
      tool: 'run_shell_command', args: (command) => ({ command, is_background: true }), done: (id) => `Background command ${id} exited`,
      needs: ['tools.shell.backgroundCompletionBehavior=inject', 'experimental.modelSteering'],
    },
    // Codex does not wake when a command ends. A relay runs the waiter and queues a fixed message with `codex queue`.
    // The message arrives as the user's, so it never carries the event text: the agent reads the event from a file.
    codex: {
      tool: 'exec_command', relay: true,
      args: (command) => ({ cmd: `./codex-relay.sh ${command}`, sandbox_permissions: 'require_escalated' }),
      done: () => 'A watched event arrived. Read the newest lines in .wake/default.events.',
    },
  };
  // A coordinator and its workers (startWorker and the steps after it): the coordinator starts workers, each in a context of its own. start and
  // message are the coordinator's calls in the harness's own words, or null where no name is documented; wakes: true when a
  // worker's report starts the idle coordinator's next turn, null when nobody has seen or documented it. unknown lists what is
  // not known, and the replay shows it beside the step it is about. examples/coordinator/README.md has the real runs.
  const WORKERS = {
    'claude-code': {
      source: 'https://code.claude.com/docs/en/sub-agents', wakes: true, unknown: {},
      start: (w) => ({ tool: 'Agent', args: { description: w.name, subagent_type: 'general-purpose', prompt: w.prompt } }),
      message: (w, text) => ({ tool: 'SendMessage', args: { to: w.id, message: text } }),
    },
    antigravity: {
      source: 'https://antigravity.google/docs/subagents/', wakes: true, unknown: {},
      start: (w) => ({ tool: 'invoke_subagent', args: { type_name: 'worker', role: w.name, initial_prompt: w.prompt } }),
      message: (w, text) => ({ tool: 'send_message', args: { Recipient: w.id, Message: text } }),
    },
    // The names are those Codex CLI 0.180.0 gives an OpenAI model; it gave a local open model send_input for followup_task.
    codex: {
      source: 'https://developers.openai.com/codex/subagents', wakes: false,
      start: (w) => ({ tool: 'spawn_agent', args: { task_name: w.name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), fork_turns: 'none', message: w.prompt } }),
      message: (w, text) => ({ tool: 'followup_task', args: { target: w.id, message: text } }),
      unknown: { report: 'A report did not wake an idle coordinator when this was tried (Codex CLI 0.180.0, on gpt-6-luna and on a local open model). The coordinator sees it at its next turn; examples/coordinator/README.md shows the waiter and stop hook that start one.' },
    },
    'gemini-cli': {
      source: 'https://geminicli.com/docs/core/subagents/', wakes: null, message: null,
      start: (w) => ({ tool: 'generalist', args: { request: w.prompt } }),
      unknown: {
        start: 'Gemini CLI documents a subagent as a tool the main agent calls, not that it runs in the background; the argument name is illustrative.',
        report: 'Gemini CLI documents that a subagent reports back when its task is complete, not that a report wakes an idle session.',
        message: 'Gemini CLI documents no way to send a subagent a second message. Start a new one: the server has the state.',
      },
    },
    copilot: {
      source: 'https://docs.github.com/en/copilot/concepts/agents/copilot-cli/fleet', wakes: null, start: null, message: null,
      unknown: {
        start: 'Copilot documents subagents with a context window each (/fleet), not the names of the calls.',
        report: 'Copilot does not document whether a subagent\'s report wakes an idle session.',
        message: 'Copilot does not document sending a subagent a second message. Start a new one: the server has the state.',
      },
    },
  };
  const CC_TOOLS = 'https://code.claude.com/docs/en/tools-reference';
  const CC_HEADLESS = 'https://code.claude.com/docs/en/headless';
  const CC_CHANGELOG = 'https://code.claude.com/docs/en/changelog';
  const ccUnknown = (note) => ({ status: 'unknown', source: null, note });
  const CC_ELICIT_HEADLESS = { status: 'partial', note: 'In claude -p and Agent SDK sessions there is no dialog: an Elicitation hook (or onElicitation callback) can answer, otherwise Claude Code asks the server to cancel the task.', source: CC_MCP };
  const CLAUDE_CODE_SUPPORT = {
    mcp: {
      CORE: {
        status: 'partial', source: CC_MCP,
        note: 'On v2.1.323+ Claude Code connects only through the v2 client runtime (TypeScript SDK 2.x): it negotiates 2026-07-28 with servers that support it and uses the earlier handshake with the others. MCP_SDK_GENERATION=v1 is a compatibility mode that always uses the earlier handshake. Select a protocol to see per-feature effects.',
      },
      TRANSPORT: {
        source: CC_MCP,
        parts: {
          stdio: { status: 'yes', source: CC_MCP },
          http: { status: 'yes', source: CC_MCP, note: 'The recommended remote transport.' },
          sse: { status: 'yes', source: CC_MCP, note: 'Deprecated in the docs: use HTTP where available.' },
        },
        note: 'WebSocket (type "ws", header-only auth) is also accepted by Claude Code; the engine has no row for it.',
      },
      TOOLS: {
        status: 'yes', source: CC_MCP,
        note: 'Tool names reach the agent as mcp__server__tool. On tools/list_changed, -p and Agent SDK sessions refresh only the tool list.',
      },
      RESOURCES: {
        status: 'yes', conditions: { modes: ['interactive'] },
        otherwise: { status: 'partial', note: 'With claude -p a resource mention stays plain text.', source: CC_MCP },
        source: CC_MCP,
        note: 'Resources are @-mentioned like files. ui:// and text/html;profile=mcp-app resources are excluded from @ suggestions and the resource list tool (a server with only UI resources shows an empty list); reading one by URI still works.',
      },
      PROMPTS: {
        status: 'yes', conditions: { modes: ['interactive'] },
        otherwise: { status: 'unknown', note: 'The docs describe prompts only as slash commands typed at the prompt; claude -p is not covered.', source: CC_MCP },
        source: CC_MCP,
        note: 'Each prompt is listed as /server:prompt (MCP) and also runs as /mcp__server__prompt with space-separated arguments; the result is injected into the conversation.',
      },
      ELICITATION: {
        source: CC_MCP,
        parts: {
          form: {
            status: 'yes', conditions: { modes: ['interactive'] }, otherwise: CC_ELICIT_HEADLESS, source: CC_MCP,
            note: 'The user sees a dialog with the server\'s form fields. The Elicitation hook can auto-respond without a dialog. Declared as elicitation {form:{}} (form only) on claude.ai connectors on revisions before 2026-07-28.',
          },
          url: {
            status: 'yes', conditions: { modes: ['interactive'] }, otherwise: CC_ELICIT_HEADLESS, source: CC_MCP,
            note: 'The user is asked whether to open the link. Declared on 2026-07-28 connections, and on earlier revisions for stdio/sse/http/ws servers from the user\'s own config on v2.1.287+; not on claude.ai connectors before 2026-07-28. Over-long URLs can only be declined.',
          },
        },
      },
      MRTR: ccUnknown('The docs describe input_required only for tasks (inputRequests answered through tasks/update); the standalone multi round-trip request is not mentioned either way.'),
      SUBSCRIPTIONS: {
        source: CC_MCP,
        parts: {
          list_changed: {
            status: 'yes', conditions: { modes: ['interactive'] },
            otherwise: { status: 'partial', note: 'claude -p and the Agent SDK refresh only the tool list on list_changed notifications.', source: CC_MCP },
            source: CC_MCP,
          },
          listen: {
            // The engine's push() models Claude Code channels (notifications/claude/channel), a Claude Code
            // extension that is not the MCP subscriptions/listen call.
            status: 'partial',
            conditions: { optIn: '--channels', excludeProtocols: ['2026-07-28'], auth: ['claude.ai', 'console'] },
            otherwise: { status: 'no', note: 'Channels are research preview and opt-in per session with --channels (the flag is not in --help); they need claude.ai or Console API-key auth, are unavailable on Bedrock, Google Cloud and Foundry, and a server that negotiates 2026-07-28 is not registered as a channel on the v2 runtime.', source: CC_CHANNELS },
            source: CC_CHANNELS,
            note: 'Research preview; the flag syntax and protocol contract may change. Team and Enterprise need the channelsEnabled managed setting, and the server must be on an approved allowlist (or use --dangerously-load-development-channels, which claude -p ignores). Channels also run with claude -p, where tools that need terminal input are disabled. This is notifications/claude/channel, a Claude Code extension, not MCP subscriptions/listen. Not modelled: MCP events (public beta, v2.1.345+, CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1, claude.ai Pro/Max/Ultra, interactive terminal with Code Mode off, HTTP or stdio on 2026-07-28, ' + CC_MCP + '), which can wake Claude from a remote HTTP server.',
          },
        },
      },
      TASKS: {
        status: 'yes', conditions: { minVersion: '2.1.304', minProtocol: '2026-07-28', modes: ['interactive'] },
        otherwise: { status: 'no', note: 'Needs v2.1.304+ and a 2026-07-28 connection (HTTP, stdio or claude.ai connector). Outside an interactive session it also needs an SDK/stream-json session with CLAUDE_AUTO_BACKGROUND_TASKS=1, which a selection cannot express, so claude -p reads as unavailable.', source: CC_MCP },
        source: CC_MCP,
        note: 'Uses tasks/get, tasks/update and tasks/cancel; tasks/result, tasks/list and notifications/tasks are not used, so completion is learned by polling rather than pushed. Further gates: v2.1.317 in sessions without feature-flag fetching, v2.1.331 for subagent calls, VS Code and desktop; servers from .mcp.json or a plugin get no tasks in cloud sessions.',
      },
      SKILLS: {
        status: 'partial', conditions: { minVersion: '2.1.331', modes: ['interactive'] },
        otherwise: { status: 'no', note: 'MCP skills need v2.1.331+ and are not supported in claude -p, cloud sessions, GitHub Actions, remote-control server mode or the Agent SDK.', source: CC_MCP },
        source: CC_MCP,
        note: 'Public beta. Skills are named server:skill and run as /server:skill; the user types the command or Claude loads the skill (auto mode: a classifier decides without reading it; manual and acceptEdits modes prompt). Needs a recent model and, outside cloud providers, a direct Anthropic connection with flag fetching on. On for Pro, Max, Ultra, API-key and Console logins; off for Team/Enterprise /login until the organization turns it on (on by default from 2027-01-21) and on cloud providers until an administrator does. Up to 100 skills per server.',
      },
      APPS: { status: 'no', source: 'https://modelcontextprotocol.io/extensions/client-matrix.md', note: 'The MCP extension client matrix lists Claude Code as not supporting MCP Apps (Claude web and Desktop do); the Claude Code docs only say ui:// resources are excluded from @ suggestions and the resource list.' },
      AUTH: {
        status: 'yes', source: CC_MCP,
        note: 'OAuth for remote servers, with WWW-Authenticate discovery, client-id-metadata documents and dynamic client registration, or pre-configured credentials; sign in with /mcp or claude mcp login. No OAuth for WebSocket servers.',
      },
      PROGRESS: {
        source: CC_MCP,
        parts: {
          progress: {
            status: 'yes', conditions: { modes: ['interactive'] },
            otherwise: { status: 'partial', note: 'With claude -p progress is documented only as keeping a call alive.', source: CC_MCP },
            source: CC_CHANGELOG,
            note: 'The user sees progress: the changelog fixes its rendering in the collapsed tool view and, from 2.1.283, shows the latest progress of a backgrounded call. The per-call idle timeout (5 minutes for HTTP/SSE/WebSocket/connectors, 30 for stdio) also counts it.',
          },
          cancellation: { status: 'partial', source: CC_MCP, note: 'Documented only for tasks: tasks/cancel is sent when Claude or the person stops a task while the server is connected, not on exit, and the server may still finish it. MCP-level request cancellation is not documented.' },
        },
      },
      PAGINATION: {
        status: 'yes', conditions: { minVersion: '2.1.147' },
        otherwise: { status: 'partial', note: 'Before v2.1.147 some lists stop at the first page.', source: CC_CHANGELOG },
        source: CC_CHANGELOG,
        note: 'tools/list (2.1.144), resources, templates and prompts (2.1.147) are followed past the first page. skills/list paging is not mentioned.',
      },
      COMPLETION: ccUnknown('Not mentioned in the MCP docs page.'),
      ERRORS: {
        status: 'partial', source: CC_MCP,
        note: 'Documented for tool results: with isError: true Claude receives the text as the tool\'s error message (long text is cut in the middle). Handling of JSON-RPC protocol errors in general is not documented.',
      },
      DEPRECATED: {
        source: CC_MCP,
        parts: {
          roots: { status: 'yes', source: CC_MCP, note: 'Answers roots/list with the launch directory plus every --add-dir directory and sends roots/list_changed; do not depend on it in cloud sessions.' },
          sampling: ccUnknown('The MCP docs page does not mention sampling/createMessage either way. The harness assessment says "no", but no vendor page states it.'),
          logging: ccUnknown('Not mentioned in the MCP docs page.'),
        },
      },
    },
    hooks: {
      http: {
        status: 'yes', source: CC_HOOKS,
        note: 'type "http" POSTs the hook input as JSON; a 2xx JSON body is parsed like command output, any other body, a non-2xx status or a connection failure is a non-blocking error. SessionStart supports only command and mcp_tool hooks, and Setup only command hooks, so an HTTP hook cannot run there.',
      },
      async: {
        status: 'yes', conditions: { modes: ['interactive'] },
        otherwise: { status: 'partial', note: 'With claude -p any async hook still running at teardown is killed and finalized as cancelled; start a detached process if the work must outlive the session.', source: CC_HOOKS },
        source: CC_HOOKS,
        note: '"async": true exists only on command hooks. It cannot block or control Claude (decision, permissionDecision and continue have no effect). additionalContext and systemMessage are delivered to Claude on the NEXT turn (an idle session waits for the next user interaction) and are not shown to the user; asyncRewake exits with code 2 to wake an idle session. timeout is not enforced on async hooks.',
      },
    },
  };
  const CODEX_MCP = 'https://developers.openai.com/codex/mcp';
  const CODEX_HOOKS = 'https://developers.openai.com/codex/hooks';
  const CODEX_CHANGELOG = 'https://learn.chatgpt.com/docs/changelog';
  const CODEX_SRC = 'https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/';
  function codexSupport() {
    // Rechecked 2026-12-26. 'read from source' means OpenAI's code at tag rust-v0.180.0, not its docs, and not a run.
    const unfound = (note) => ({ status: 'unknown', source: null, note });
    const fromSource = (status, file, note, extra) => ({ status, ...(extra || {}), source: CODEX_SRC + file, note: `read from source: ${note}` });
    const mcp = {};
    mcp.CORE = fromSource('partial', 'codex-mcp/src/server.rs', 'the default handshake is 2025-06-18; an eligible local stdio server is offered 2026-07-28 first (mcp_connection_sharing, on by default); HTTP needs --enable mcp_2026_07_28 (under development)');
    mcp.TRANSPORT = {
      parts: {
        stdio: { status: 'yes', source: CODEX_MCP, note: 'command, args, env, env_vars, cwd; lazy startup on first tool call by default' },
        http: { status: 'yes', source: CODEX_MCP, note: 'url; bearer token, headers helper, OAuth' },
        sse: unfound('no implementation found: the MCP page does not mention SSE and the transport config has only stdio and streamable HTTP'),
      },
    };
    mcp.TOOLS = {
      status: 'yes', source: CODEX_MCP,
      note: 'enabled_tools / disabled_tools filters, per-tool approval_mode, output_token_limit, tool_timeout_sec (default 60); reads the server instructions field',
    };
    mcp.AUTH = {
      status: 'yes', source: CODEX_MCP,
      note: 'OAuth with CIMD and DCR for Streamable HTTP, bearer tokens, ChatGPT session auth for trusted first-party servers; `codex mcp login <server> [--no-browser]`',
    };
    const elicit = () => fromSource('yes', 'core/src/config/mod.rs', 'the client declares form and URL elicitation (auth_elicitation, on by default); codex exec cancels every request, and approval policy never rejects them. The IDE extension was not checked', { conditions: { modes: ['interactive'] } });
    mcp.ELICITATION = { parts: { form: elicit(), url: elicit() } };
    mcp.MRTR = fromSource('yes', 'rmcp-client/src/rmcp_client.rs', 'input requests are answered on a 2026-07-28 session', { conditions: { minProtocol: '2026-07-28' } });
    mcp.RESOURCES = fromSource('yes', 'core/src/tools/handlers/mcp_resource_spec.rs', 'the model gets list_mcp_resources, list_mcp_resource_templates and read_mcp_resource');
    mcp.PROMPTS = unfound('no implementation found: no prompts/list or prompts/get call in the source');
    mcp.COMPLETION = unfound('no implementation found: no completion/complete call in the source');
    mcp.SKILLS = unfound('no implementation found for a user server: the docs say plugins can contain skills, which is not Skills over MCP');
    mcp.APPS = unfound('not settled: the source passes on the UI extension an app-server client declares; which Codex clients declare it was not checked');
    mcp.ERRORS = unfound('not checked: the source was not traced for every error code and isError');
    mcp.TASKS = {
      status: 'yes', conditions: { minVersion: '0.180.0', minProtocol: '2026-07-28' }, source: CODEX_CHANGELOG,
      note: '0.180.0: follows long-running MCP tasks to completion with live progress. Read from source: tools/call stays open while Codex polls tasks/get, so the model gets the result in the same turn. The engine does not model that: it replays a task as running in the background',
    };
    mcp.PAGINATION = fromSource('yes', 'codex-mcp/src/rmcp_client.rs', 'follows nextCursor on tools/list');
    mcp.PROGRESS = {
      parts: {
        progress: unfound('read from source (rmcp-client/src/logging_client_handler.rs): notifications/progress is only written to the log, so no display of it was found (the live progress of an MCP task is separate). The engine has no state for a client that asks for progress and does not show it'),
        cancellation: fromSource('yes', 'rmcp-client/src/request_cancellation.rs', 'a dropped request sends notifications/cancelled'),
      },
    };
    mcp.SUBSCRIPTIONS = {
      parts: {
        list_changed: fromSource('partial', 'features/src/lib.rs', 'by default the notification is only logged; with mcp_tool_list_changed (under development) a tool list change is honored within a turn', { conditions: { optIn: '--enable mcp_tool_list_changed' } }),
        listen: unfound('no implementation found for a user server: events/stream is set up only for the built-in codex_apps server'),
      },
    };
    const undeclared = () => fromSource('no', 'codex-mcp/src/rmcp_client.rs', 'initialize declares elicitation, experimental and extensions capabilities, not this one');
    mcp.DEPRECATED = {
      parts: {
        roots: undeclared(),
        sampling: undeclared(),
        logging: unfound('read from source (rmcp-client/src/logging_client_handler.rs): notifications/message is only written to the Codex log; no display of it was found'),
      },
    };
    return {
      mcp,
      hooks: {
        http: unfound('no implementation found: the handler types are command and mcp_tool (prompt and agent are parsed but skipped)'),
        async: { status: 'yes', source: CODEX_HOOKS, note: 'command hooks only (async: true); output lands at the next safe point; cannot block; up to 8 at once per session' },
      },
    };
  }
  const AGY_MCP = 'https://antigravity.google/docs/mcp/';
  const AGY_APPS = 'https://antigravity.google/docs/mcp-apps';
  const AGY_HOOKS = 'https://antigravity.google/docs/hooks/';
  const AGY_CHANGELOG = 'https://antigravity.google/docs/changelog/';
  const AGY_SCHEDULE = 'https://antigravity.google/docs/commands/schedule/';
  const AGY_BUILD = 'https://antigravity.google/docs/build-mcp-servers/';
  const AGY_PLUGINS = 'https://antigravity.google/docs/build-plugins/';
  const AGY_SLASH = 'https://antigravity.google/docs/slash-commands/';
  const AGY_CLI_LOG = 'https://raw.githubusercontent.com/google-antigravity/antigravity-cli/main/CHANGELOG.md';

  const COPILOT_VSCODE_MCP = 'https://code.visualstudio.com/api/extension-guides/ai/mcp';
  const COPILOT_CLI_MCP = 'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers';
  const COPILOT_SDK_MCP = 'https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/mcp';
  const COPILOT_HOOKS_REF = 'https://docs.github.com/en/copilot/reference/hooks-configuration';
  const COPILOT_CHANGELOG = 'https://github.com/github/copilot-cli/blob/main/changelog.md';

  const harnesses = {
    'claude-code': {
      label: 'Claude Code',
      workers: WORKERS['claude-code'],
      launch: { interactive: 'claude', headless: 'claude -p' },
      banner: { glyph: '✻', title: 'Claude Code' },
      modes: ['interactive', 'headless'],
      surfaces: ['cli', 'ide'],
      defaults: { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [] },
      support: CLAUDE_CODE_SUPPORT,
      toolName: (server, tool) => `mcp__${server}__${tool}`,
      // Observed in Claude Code's system prompt (not a documented URL): a "# MCP Server
      // Instructions" section with one "## <server>" block per connected server.
      serverInstructions: (server, text) => ({ agent: `# MCP Server Instructions\n\n## ${server}\n${text}` }),
      // How Claude Code presents an MCP task (https://code.claude.com/docs/en/mcp, "MCP tasks that run
      // on the server", read 2026-11-27): it follows the task by polling tasks/get (no
      // notifications/tasks); the transcript gets one line when the task ends and the result goes to
      // Claude, not the transcript; an idle Claude starts on the result unprompted; the /tasks entry
      // shows the latest progress; stopping sends tasks/cancel and tells Claude no result is coming,
      // and a stopped task is never followed again. The docs quote only the "completed." line; the
      // same form is assumed for the other terminal statuses.
      // Unconfirmed on 2026-12-26: for a local session the page now says "Ask Claude for the result"; only cloud
      // sessions are said to pick it up unprompted. wakesIdle stays until a live test settles it.
      tasks: {
        delivery: 'poll',
        wakesIdle: true,
        line: (server, tool, id, status) => `MCP task ${id} (${server}/${tool}) ${status}.`,
        progress: (server, tool, id, msg) => `/tasks · MCP task ${id} (${server}/${tool}): ${msg}`,
        stopped: (id) => `MCP task ${id} was stopped; no result is coming.`,
        source: CC_MCP,
      },
      // Checked against https://code.claude.com/docs/en/hooks on 2026-12-26:
      //  - SessionStart, UserPromptSubmit: plain stdout and hookSpecificOutput.additionalContext reach the
      //    agent as a system reminder that starts with the hook's name; `show` (systemMessage) is a
      //    warning shown to the user.
      //  - Stop: decision "block" + reason (or exit 2) stops Claude from stopping, and the reason is
      //    the agent's feedback, labelled "Stop hook feedback" in the transcript. Plain stdout on Stop is
      //    not documented as reaching anybody. hookSpecificOutput.additionalContext on Stop is non-error
      //    feedback that continues the conversation; the user sees "Stop hook says: ...".
      //    stop_hook_active and an 8-continuation cap guard loops
      //    (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP); the engine does not model the cap.
      //  - async ("async": true, command hooks only): cannot block; additionalContext and systemMessage
      //    reach the agent on the next turn and are never shown to the user.
      //  - HTTP hooks: not on SessionStart or Setup.
      hook(event, out, opts = {}) {
        const r = { agent: null, user: out.show || null, warn: null, continues: false, async: !!opts.async, role: null, caveat: null };
        if (opts.async) {
          // Neither field of an async hook's response is shown to the user.
          r.user = null;
          const w = [];
          if (out.block) w.push('Async hooks ("async": true) run in the background and cannot block or continue a turn.');
          if (out.show) w.push('An async hook\'s systemMessage is never shown to the user.');
          if (out.context) {
            r.agent = `<system-reminder>\n${event} async hook output: ${out.context}\n</system-reminder>`;
            w.push('Async hook output reaches the agent on its next turn; an idle session waits for the next user interaction.');
          }
          r.warn = w.join(' ') || null;
          return r;
        }
        if (opts.http && (event === 'SessionStart' || event === 'Setup')) {
          r.warn = `Claude Code does not run HTTP hooks on ${event} (only command${event === 'SessionStart' ? ' and mcp_tool' : ''} hooks).`;
          r.user = null;
          return r;
        }
        if (event === 'Stop') {
          if (out.block) {
            r.agent = `Stop hook feedback:\n${out.block}`;
            r.continues = true;
          }
          if (out.additionalContext) {
            const reminder = `<system-reminder>\nStop hook additional context: ${out.additionalContext}\n</system-reminder>`;
            r.agent = r.agent ? `${r.agent}\n${reminder}` : reminder;
            if (!out.block) r.role = 'system';
            r.continues = true;
            r.routed = true;
            r.user = [r.user, `Stop hook says: ${out.additionalContext}`].filter(Boolean).join('\n');
          }
          if (out.context) {
            r.warn = 'Claude Code documents no route for plain Stop-hook output to the agent. Return `block` (decision "block" with a reason) to reach the agent or `show` to reach the user.';
          }
        } else if (out.context) {
          r.agent = `<system-reminder>\n${event} hook additional context: ${out.context}\n</system-reminder>`;
        }
        return r;
      },
      // Channels (notifications/claude/channel) are for local stdio servers only (channels docs); the engine drops
      // a push() for a server that offers no stdio transport, and says so for one that offers both.
      channels: 'stdio',
      // Wake paths that reach an idle session from a remote HTTP server's outside event stream (backgroundWatch).
      // Monitor: each output line reaches Claude (tools-reference), and a claude -p run that is only waiting on
      // the watch "keeps responding to what the watch reports" (headless). For an idle interactive session no doc
      // sentence says so; a line, and the expiry notice, were observed waking one on 2026-12-26.
      // asyncRewake: wakes Claude only when the command exits with code 2, showing it stderr, or stdout (hooks).
      // Not modelled: the Monitor deadline (5 min default, 30 max, 10 with -p), its expiry notice, a watch
      // staying armed after a line, and the command's output as the agent's message.
      watcher: {
        via: ['command', 'monitor', 'hook'],
        command: WAITERS['claude-code'],
        wakesIdle: { monitor: true, hook: true },
        sources: [CC_TOOLS, CC_HEADLESS, CC_HOOKS],
        notes: (via, id, event) => (via === 'hook'
          ? [`Watcher ${id} is finished; start another backgroundWatch to hear the next ${event}.`,
            'Claude Code wakes only if the hook command exits with code 2, which this replay assumes. It shows Claude the hook\'s stderr, or stdout if stderr is empty; the replay does not add the event, since it cannot know what the command prints.']
          : [`The replay ends watcher ${id} here; a real Monitor watch stays armed until its command exits or its deadline passes (5 minutes by default), so start another backgroundWatch to model the next ${event}.`,
            'Each output line reaches Claude; the replay does not add the event, since it cannot know what the command prints.']),
        monitor: (command, opts = {}) => ({ tool: 'Monitor', args: { command, description: opts.description || 'watch the server event feed' } }),
        hook: (command, opts = {}) => ({ hooks: { [opts.hookEvent || 'SessionStart']: [{ hooks: [{ type: 'command', command, async: true, asyncRewake: true }] }] } }),
        done: (id, via) => (via === 'hook' ? `Async hook ${id} finished` : `Monitor ${id}: new output`),
      },
      push(server, event, text) {
        return {
          wakes: true,
          // The terminal shows a one-line summary of an inbound channel message, not the raw tag.
          user: `← ${server}: ${text}`,
          // The tag's `source` is the server's configured name; every meta key becomes an attribute.
          agent: `<channel source="${server}" event="${event}">\n${text}\n</channel>`,
          warn: null,
        };
      },
    },
    codex: {
      label: 'Codex CLI',
      workers: WORKERS.codex,
      watcher: { via: ['command'], command: WAITERS.codex, sources: [WAKE_TESTED] },
      launch: { interactive: 'codex', headless: 'codex exec' },
      banner: { glyph: '>_', title: 'OpenAI Codex' },
      modes: ['interactive', 'headless'],
      surfaces: ['cli', 'ide'],
      defaults: { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [] },
      // Sourced from OpenAI's own pages (developers.openai.com/codex/mcp and /codex/hooks, which
      // redirect to learn.chatgpt.com/docs/extend/mcp and /docs/hooks), its changelog and its source at
      // rust-v0.180.0, checked 2026-12-26. Where none of them says, the row is 'unknown'.
      support: codexSupport(),
      // Read from source (codex-mcp/src/tools.rs, rust-v0.180.0): the namespace is mcp__<server> and hooks
      // see mcp__<server>__<tool>. Sanitizing and hashing of long or clashing names is not modelled.
      toolName: (server, tool) => `mcp__${server}__${tool}`,
      // Codex hooks (hooks page). Command hooks get JSON on stdin; what they print is delivered as:
      //   additionalContext (and plain stdout on SessionStart/UserPromptSubmit/SubagentStart) -> developer
      //   context for the model; systemMessage -> a warning shown to the user; decision "block" + reason
      //   -> per event (below). async:true command hooks run in the background: output arrives at the
      //   next safe point (next model request in an active turn, else the next user turn) and cannot
      //   block or modify anything.
      hook(event, out, opts = {}) {
        const r = { agent: null, user: out.show || null, warn: null, continues: false, async: !!opts.async, role: null };
        const sel = opts.selection || {};
        // Non-managed hooks only run once reviewed with /hooks. Read from source (hooks/src/engine/discovery.rs):
        // that holds under `codex exec` too, unless --dangerously-bypass-hook-trust is given.
        const bypass = (sel.optIns || []).includes('--dangerously-bypass-hook-trust');
        if (sel.mode === 'headless' && !bypass) {
          r.warn = 'Codex runs a non-managed hook only once it is trusted (/hooks): codex exec skips an untrusted one. Pin --dangerously-bypass-hook-trust or trust the hooks first.';
        }
        const add = (w) => { r.warn = [r.warn, w].filter(Boolean).join(' '); };
        if (opts.async) {
          if (out.block) add('Codex async hooks run in the background and cannot block or modify the triggering operation; the feedback arrives at the next safe point.');
          if (out.context) {
            r.agent = `[queued async ${event} hook output]\n${out.context}`;
            r.role = 'developer · async hook (next safe point)';
          }
          return r;
        }
        switch (event) {
          case 'Stop':
            if (out.block) {
              // decision:"block" does not reject the turn: Codex starts a continuation whose prompt is the reason.
              r.agent = out.block;
              r.continues = true;
            }
            if (out.context) add('Codex Stop hooks have no additionalContext. Return `block` (decision:"block" + reason: it becomes a continuation prompt) to reach the agent or `show` (systemMessage) to reach the user.');
            break;
          case 'PreToolUse':
            if (out.block) { r.agent = `PreToolUse hook denied the tool call: ${out.block}`; r.role = 'tool · hook denial'; }
            if (out.context) { r.agent = (r.agent ? `${r.agent}\n` : '') + `[${event} hook]\n${out.context}`; r.role = r.role || 'developer · hook additionalContext'; }
            break;
          case 'PostToolUse':
            if (out.block) { r.agent = out.block; r.role = 'tool · hook feedback (replaces the tool result)'; }
            if (out.context) { r.agent = (r.agent ? `${r.agent}\n` : '') + out.context; r.role = r.role || 'developer · hook additionalContext'; }
            break;
          case 'UserPromptSubmit':
            if (out.block) {
              r.user = `Prompt blocked by hook: ${out.block}`;
              add('A UserPromptSubmit block stops the prompt: the agent never sees it.');
            }
            if (out.context) { r.agent = `[${event} hook]\n${out.context}`; r.role = 'developer · hook additionalContext'; }
            break;
          case 'PermissionRequest':
            if (out.block) { r.agent = `PermissionRequest hook denied the approval: ${out.block}`; r.role = 'tool · hook denial'; }
            if (out.context) { r.agent = (r.agent ? `${r.agent}\n` : '') + `[${event} hook]\n${out.context}`; r.role = r.role || 'developer · hook additionalContext'; }
            break;
          default:
            if (out.context) { r.agent = `[${event} hook]\n${out.context}`; r.role = 'developer · hook additionalContext'; }
            if (out.block && event !== 'SubagentStop') add(`${event} hooks cannot block in Codex.`);
        }
        return r;
      },
      // The MCP page documents no inbound server-to-client events, notifications, or any way to wake an idle session.
      push(server, event, text) {
        return {
          wakes: false,
          user: null,
          agent: null,
          warn: `Codex CLI documents no inbound MCP events (${server}:${event}); OpenAI's docs are silent, so this is unknown rather than unsupported. The model here: the idle session stays asleep until the next user prompt or external nudge.`,
        };
      },
    },
    'gemini-cli': (() => {
      // Rechecked 2026-12-26 against Google's Gemini CLI docs (geminicli.com/docs) and code at tag v0.74.1. 'read from
      // source' means that code, not the docs, and not a run. Neither names a version for any feature, so nothing
      // here carries a minVersion. A status is 'yes' or 'no' only where a doc or the code says so; 'no
      // implementation found' stays 'unknown'.
      const MCP = 'https://geminicli.com/docs/tools/mcp-server/';
      const HOOKS = 'https://geminicli.com/docs/hooks/';
      const HOOKS_REF = 'https://geminicli.com/docs/hooks/reference/';
      const SKILLS = 'https://geminicli.com/docs/cli/skills/';
      const SRC = 'https://github.com/google-gemini/gemini-cli/blob/v0.74.1/packages/core/';
      const CLIENT = 'src/tools/mcp-client.ts';
      const unfound = (note, source = MCP) => ({ status: 'unknown', source, note });
      const fromSource = (status, file, note) => ({ status, source: SRC + file, note: `read from source: ${note}` });
      const oldProtocol = () => fromSource('no', 'package.json', 'the pinned MCP SDK (1.32.2) supports protocol versions up to 2025-11-25, and this is a 2026-07-28 feature');
      const undeclared = (what) => fromSource('no', CLIENT, `the client declares only the roots capability, so not ${what}`);
      const mcp = {
        CORE: oldProtocol(),
        TRANSPORT: {
          parts: {
            stdio: { status: 'yes', source: MCP, note: 'command' },
            http: fromSource('yes', CLIENT, 'url with type "http" (a url with no type tries HTTP first); httpUrl is deprecated, though the MCP docs still use it'),
            sse: fromSource('yes', CLIENT, 'url with type "sse", or the fallback when a url with no type fails over HTTP; the MCP docs still call url the SSE endpoint'),
          },
        },
        TOOLS: { status: 'yes', source: MCP, note: 'results reach the model as llmContent and the user as returnDisplay; tools run behind a confirmation prompt unless the server is trusted (the code also requires a trusted folder)' },
        RESOURCES: { status: 'yes', source: MCP, note: 'listed in /mcp, referenced as @server://..., read with resources/read' },
        PROMPTS: { status: 'yes', source: MCP, note: 'exposed as slash commands, run with prompts/get' },
        ELICITATION: { parts: { form: undeclared('elicitation'), url: undeclared('elicitation') } },
        MRTR: oldProtocol(),
        SUBSCRIPTIONS: {
          parts: {
            list_changed: fromSource('yes', CLIENT, 'tool, resource and prompt list_changed notifications each refresh that list'),
            listen: unfound('no implementation found for inbound event push; the MCP docs describe none'),
            listen_rpc: oldProtocol(),
          },
        },
        TASKS: undeclared('the tasks extension'),
        SKILLS: unfound('Agent Skills are local SKILL.md folders activated by the activate_skill tool; the docs do not say whether skills can arrive over MCP, and no implementation was found in the MCP client', SKILLS),
        APPS: undeclared('the MCP Apps extension'),
        AUTH: {
          status: 'yes',
          conditions: { modes: ['interactive'] },
          otherwise: { status: 'partial', note: 'OAuth needs a local browser and fails in headless environments; static headers and service-account providers still work' },
          source: MCP,
          note: 'OAuth 2.0 with discovery and dynamic client registration for SSE and HTTP servers, plus custom headers and Google credential providers',
        },
        PROGRESS: {
          parts: {
            progress: fromSource('yes', CLIENT, 'tool calls carry a progressToken and notifications/progress are shown for the running call'),
            cancellation: unfound('no implementation found: the tool call passes a timeout and no abort signal to the SDK', SRC + CLIENT),
          },
        },
        PAGINATION: fromSource('partial', CLIENT, 'resources/list follows nextCursor; tools/list and prompts/list are requested once, so only their first page is seen (the engine cannot model that and replays every page)'),
        COMPLETION: unfound('no implementation found in the MCP client; the MCP docs do not mention it'),
        ERRORS: unfound('the MCP docs do not mention it'),
        DEPRECATED: {
          parts: {
            roots: fromSource('yes', CLIENT, 'declares roots with listChanged, answers roots/list with the workspace folders and sends notifications/roots/list_changed'),
            sampling: undeclared('sampling'),
            logging: unfound('no implementation found: no handler for notifications/message; the MCP docs do not mention it', SRC + CLIENT),
          },
        },
      };
      const noHttp = { status: 'no', source: HOOKS_REF, note: 'only "command" hooks are documented' };
      const asyncHooks = { status: 'no', source: HOOKS, note: 'hooks run synchronously: the CLI waits for all matching hooks before continuing (PreCompress alone is fired asynchronously)' };
      return {
        label: 'Gemini CLI',
        workers: WORKERS['gemini-cli'],
        watcher: { via: ['command'], command: WAITERS['gemini-cli'], sources: [WAKE_TESTED] },
        launch: { interactive: 'gemini', headless: 'gemini -p' },
        banner: { glyph: '✦', title: 'Gemini CLI' },
        modes: ['interactive', 'headless'],
        surfaces: ['cli', 'ide'],
        defaults: { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [] },
        support: { mcp, hooks: { http: noHttp, async: asyncHooks } },
        // Fully qualified name mcp_{server}_{tool}; past 63 characters the middle is replaced (generateValidName in
        // src/tools/mcp-tool.ts).
        toolName: (server, tool) => {
          const name = `mcp_${server}_${tool}`.replace(/[^A-Za-z0-9_.:-]/g, '_');
          return name.length > 63 ? `${name.slice(0, 30)}...${name.slice(-30)}` : name;
        },
        // Sim hook events map onto Gemini's: SessionStart, Stop (AfterAgent), PreToolUse (BeforeTool),
        // PostToolUse (AfterTool), UserPromptSubmit (BeforeAgent). Output: `show` is systemMessage,
        // `context` is hookSpecificOutput.additionalContext, `block` is decision "deny" with a reason.
        hook(event, out, opts = {}) {
          const r = { agent: null, user: out.show || null, warn: null, continues: false, async: false };
          const warn = (w) => { r.warn = [r.warn, w].filter(Boolean).join(' '); };
          if (opts.async) warn('Gemini CLI runs command hooks synchronously and waits for them, so async delivery needs an external Trigger.');
          if (event === 'Stop') {
            if (out.block) {
              r.agent = `AfterAgent hook feedback:\n${out.block}`;
              r.continues = true;
            }
            if (out.context) warn('Gemini CLI documents no additionalContext for AfterAgent. Return `block` (its reason becomes a new prompt) or `show` (systemMessage).');
          } else if (event === 'SessionStart') {
            if (out.block) warn('Gemini CLI SessionStart hooks are advisory: decision and continue are ignored, so a block does nothing.');
            if (out.context) {
              r.agent = opts.selection && opts.selection.mode === 'headless'
                ? `[SessionStart hook, prepended to the prompt]\n${out.context}`
                : `[SessionStart hook, first history turn]\n${out.context}`;
            }
          } else if (event === 'PreToolUse') {
            if (out.block) r.agent = `[BeforeTool hook denied the tool call: tool error]\n${out.block}`;
            else if (out.context) warn('Gemini CLI BeforeTool hooks cannot add context; a denial reason reaches the agent as a tool error.');
          } else if (event === 'PostToolUse') {
            if (out.context) r.agent = `[AfterTool hook, appended to the tool result]\n${out.context}`;
          } else if (event === 'UserPromptSubmit') {
            if (out.context) r.agent = `[BeforeAgent hook, appended to this turn's prompt only]\n${out.context}`;
          } else if (out.context) {
            r.agent = `[${event} hook]\n${out.context}`;
          }
          return r;
        },
        push(server, event, text) {
          return {
            wakes: false,
            user: null,
            agent: null,
            warn: `Gemini CLI documents no inbound MCP Events (${server}:${event}); use an external Trigger to wake a session.`,
          };
        },
      };
    })(),

    // Antigravity (agy). Checked 2026-12-26 against antigravity.google/docs (hooks, mcp, mcp-apps,
    // build-mcp-servers, build-plugins) and the vendor's CLI changelog on GitHub (latest then: CLI 1.6.4).
    // Anything those do not state is 'unknown', never 'yes'. Surfaces: the
    // CLI (agy, the default), the IDE, and the desktop App (the only surface that renders MCP Apps).
    antigravity: {
      label: 'Antigravity',
      workers: WORKERS.antigravity,
      launch: { interactive: 'agy', headless: 'agy -p' },
      banner: { glyph: '✦', title: 'Antigravity CLI' },
      modes: ['interactive', 'headless'],
      surfaces: ['cli', 'ide', 'app'],
      defaults: { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [] },
      support: {
        mcp: {
          CORE: { status: 'unknown', source: null, note: 'the docs name no supported MCP protocol version' },
          TRANSPORT: {
            parts: {
              stdio: { status: 'yes', source: AGY_MCP, note: 'command, args, env, cwd' },
              http: { status: 'yes', source: AGY_MCP, note: 'serverUrl; remote servers must use Streamable HTTP' },
              sse: { status: 'no', source: AGY_MCP, note: 'legacy HTTP+SSE and httpUrl are not supported in config files' },
            },
          },
          TOOLS: { status: 'yes', source: AGY_MCP, note: 'lazy-loaded by default (the agent reads a schema file and calls call_mcp_tool); eager tools are mcp_<server>_<tool>' },
          RESOURCES: { status: 'yes', source: AGY_HOOKS, note: 'the agent reads them with the list_resources and read_resource tools' },
          PROMPTS: { status: 'unknown', source: AGY_SLASH, note: 'MCP prompts are mentioned only for the / menu of Antigravity Mobile on paired Remote Control sessions, a surface not modelled here' },
          ELICITATION: { parts: { form: { status: 'unknown', source: AGY_CLI_LOG }, url: { status: 'unknown', source: AGY_CLI_LOG } }, note: 'the CLI changelog (1.6.2) says the CLI handles MCP tool elicitations but names no mode (form or url)' },
          MRTR: { status: 'unknown', source: null, note: 'not mentioned' },
          SUBSCRIPTIONS: { parts: { list_changed: { status: 'yes', source: AGY_BUILD, note: 'notifications/tools/list_changed re-fetches tools/list; resource and prompt list changes are not mentioned' }, listen: { status: 'unknown', source: null } }, note: 'no MCP event channel is documented. The documented way an outside event reaches an idle session is a background task that finishes and wakes the agent (see watcher; use the backgroundWatch step)' },
          TASKS: { status: 'unknown', source: AGY_MCP, note: 'tools.<name>.background ("off"|"always") runs the tool\'s calls as background tasks, but the page does not call it MCP Tasks' },
          SKILLS: { status: 'unknown', source: AGY_MCP, note: 'not an MCP primitive here; the page only suggests pairing a server with a separate skill' },
          APPS: {
            status: 'yes',
            conditions: { surfaces: ['app'], minVersion: '2.34.0' },
            otherwise: { status: 'no', source: AGY_APPS, note: 'the CLI and IDE run the tool as plain text with no iframe' },
            source: AGY_APPS,
            note: 'App only, and only when the client advertises io.modelcontextprotocol/ui; surfaces: inline, side panel (aux_pane), full page (global), file viewer (file). The 2.34.0 changelog entry says it came to eligible paid consumer plans',
          },
          AUTH: { status: 'yes', source: AGY_MCP, note: 'OAuth 2.0 + PKCE (manual client, CIMD, DCR), google_credentials, custom headers; CIMD on the App, CLI and IDE, not Remote Agents (build-mcp-servers page)' },
          PROGRESS: {
            parts: {
              progress: { status: 'yes', conditions: { surfaces: ['cli'] }, otherwise: 'unknown', source: AGY_CLI_LOG, note: 'CLI 1.1.11: long-running MCP tool calls report progress' },
              cancellation: { status: 'unknown', source: null },
            },
            note: 'the docs give call timeouts (180 s) and connect timeouts (300 s); cancellation of an MCP request is not mentioned',
          },
          PAGINATION: { status: 'unknown', source: null, note: 'not mentioned' },
          COMPLETION: { status: 'unknown', source: null, note: 'not mentioned' },
          ERRORS: { status: 'unknown', source: null, note: 'not mentioned' },
          DEPRECATED: { parts: { roots: { status: 'unknown', source: null }, sampling: { status: 'unknown', source: null }, logging: { status: 'unknown', source: null } }, note: 'not mentioned' },
        },
        hooks: {
          http: { status: 'no', source: AGY_HOOKS, note: 'command is the only supported handler type' },
          async: { status: 'unknown', source: AGY_HOOKS, note: 'handlers run with a timeout (default 30 s); async execution is not mentioned' },
        },
      },
      toolName: (server, tool) => `mcp_${server}_${tool}`,
      // Native hooks.json per /docs/hooks/. SessionStart, PreInvocation and PostInvocation can inject
      // steps: systemMessage reaches the agent, errorMessage reaches the user only. PreToolUse gates with
      // a decision; Stop can only return a decision and a reason; PostToolUse can only replace the tool
      // output (overwriteResult, not modelled: the engine has no replaced-output step).
      // Portable plugin hooks (Agent Plugins 1.1.0, /docs/build-plugins/) add two routes, in the App and
      // in local CLI sessions: PostToolUse additional_context (CLI 1.5.21) and UserPromptSubmit (CLI 1.6.1).
      hook(event, out, opts = {}) {
        const r = { agent: null, user: null, warn: null, continues: false, async: false };
        const sys = (text) => `[systemMessage injected by ${event} hook]\n${text}`;
        const warns = [];
        if (opts.async) warns.push('Antigravity hooks are command handlers with a timeout; the docs do not describe async execution, so this hook runs synchronously.');
        const headless = opts.selection && opts.selection.mode === 'headless';
        const showUser = (text) => {
          r.user = text;
          if (headless) warns.push('In -p mode an errorMessage marks the turn as errored and exits non-zero.');
        };
        const surface = (opts.selection && opts.selection.surface) || 'cli';
        const version = opts.selection && opts.selection.version;
        // Portable plugin hooks: the docs name the App, the CLI changelog names local CLI sessions.
        const portable = (cliSince) => surface === 'app' || (surface === 'cli' && !(version && cmpVersion(version, cliSince) < 0));
        const noPortable = () => `Antigravity documents portable plugin ${event} hooks for the App and local CLI sessions of a new enough version, not this selection; it reaches nobody.`;
        switch (event) {
          case 'SessionStart':
          case 'PreInvocation':
          case 'PostInvocation':
            if (out.context) r.agent = sys(out.context);
            if (out.show) showUser(out.show);
            if (out.block) {
              if (event === 'SessionStart') warns.push('SessionStart has no documented blocking output; `block` is ignored.');
              else warns.push(`${event} blocks only through terminationBehavior "terminate", which ends the loop rather than feeding the text back; shown to the user as an errorMessage.`);
              if (event !== 'SessionStart') showUser(out.block);
            }
            break;
          case 'Stop':
            if (out.block) {
              r.agent = `[systemMessage injected by Stop hook, decision "continue"]\n${out.block}`;
              r.continues = true;
            }
            if (out.context) warns.push('Stop returns only a decision and a reason; plain Stop-hook output reaches nobody. Return `block` to continue the turn.');
            if (out.show) warns.push('Stop has no documented way to show the user a message (its output is decision and reason only); `show` is dropped.');
            break;
          case 'PreToolUse':
            if (out.block) {
              r.agent = `[PreToolUse decision "deny"; reason]\n${out.block}`;
              warns.push('The docs say a PreToolUse reason is "shown to the agent or to you" without saying which; modelled as the agent.');
            }
            if (out.context) warns.push('PreToolUse output has no injectSteps; `context` reaches nobody. Use `overwrite` or a reason.');
            if (out.show) warns.push('PreToolUse has no documented user-facing message besides the ambiguous reason; `show` is dropped.');
            break;
          case 'PostToolUse':
            if (out.context) {
              if (portable('1.5.21')) {
                r.agent = `[additional_context from a plugin PostToolUse hook, appended to the tool result]\n${out.context}`;
                warns.push('Modelled as a portable (Agent Plugins 1.1.0) plugin hook, skipped if the tool failed or returned no text. A native hooks.json PostToolUse adds no context; it can only replace the output (overwriteResult).');
              } else warns.push(noPortable());
            }
            if (out.block) warns.push('PostToolUse has no documented blocking output; `block` is ignored.');
            if (out.show) warns.push('PostToolUse has no documented way to show the user a message; `show` is dropped.');
            break;
          case 'UserPromptSubmit':
            if (!(out.context || out.show || out.block)) break;
            if (!portable('1.6.1')) { warns.push(noPortable()); break; }
            warns.push('UserPromptSubmit exists only for portable (Agent Plugins 1.1.0) plugin hooks, not native hooks.json.');
            if (out.block) warns.push('A deny stops the prompt: the agent never sees it. The docs do not say whether you are shown the reason.');
            else if (out.context) r.agent = `[additional_context from a plugin UserPromptSubmit hook]\n${out.context}`;
            if (out.show) warns.push('A portable UserPromptSubmit hook has no documented user-facing message; `show` is dropped.');
            break;
          default:
            if (out.context || out.show || out.block) warns.push(`Antigravity has no ${event} hook (events: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop, and UserPromptSubmit for portable plugin hooks); it never fires.`);
        }
        r.warn = warns.join(' ') || null;
        return r;
      },
      push(server, event, text) {
        return {
          wakes: false,
          user: null,
          agent: null,
          warn: `Antigravity documents no inbound MCP events or channels (${server}:${event}); nothing wakes an idle session unless a background watcher is running for it (backgroundWatch), so the event is dropped.`,
        };
      },
      // Reactive background watcher: how an outside event (an SSE stream such as GET /api/v1/events) reaches an
      // idle Antigravity session. There is no MCP event channel; the agent starts a background task that
      // consumes the stream, and the task finishing wakes it. Documented: run_command takes CommandLine,
      // WaitMsBeforeAsync, IsDaemon and NotificationTimeoutSeconds, and manage_task lists, inspects, feeds and
      // kills background tasks (hooks page); "tools.<name>.background" = "always" runs an MCP tool's calls as
      // background tasks (mcp page); a background task that finishes wakes the agent (CLI changelog 1.5.10,
      // stated for agy acp; 1.5.27 names background task notifications); /schedule is the timer variant of
      // the same wake-up (schedule page). With NotificationTimeoutSeconds the agent is also woken while the
      // command is still running (CLI changelog 1.5.17); that wake is not modelled. NOT documented,
      // so left unknown: the text of the completion message, whether it carries the task's stdout (the event),
      // when a mid-turn completion is read, whether a WaitMsBeforeAsync or IsDaemon task wakes differently, and
      // whether an MCP tool's background call wakes the way a run_command task does.
      watcher: {
        via: ['command', 'run_command', 'tool'],
        command: WAITERS.antigravity,
        wakesIdle: true,
        sources: [AGY_HOOKS, AGY_MCP, AGY_CHANGELOG, AGY_SCHEDULE, AGY_CLI_LOG],
        // The tool call that starts a run_command watcher (only documented argument names).
        runCommand: (command, opts = {}) => ({ tool: 'run_command', args: { CommandLine: command, ...(opts.waitMs !== undefined ? { WaitMsBeforeAsync: opts.waitMs } : {}) } }),
        // The per-tool setting that makes an MCP tool's calls background tasks.
        toolConfig: (tool) => ({ tools: { [tool]: { background: 'always' } } }),
        // The completion notice; its wording is display-only and unverified.
        done: (id) => `Background task ${id} finished`,
        unknown: 'the completion message text, whether it carries the task output, and when a mid-turn completion is read',
      },
    },
    copilot: {
      label: 'GitHub Copilot',
      workers: WORKERS.copilot,
      watcher: { via: ['command'], command: WAITERS.copilot, sources: [WAKE_TESTED] },
      launch: { interactive: 'copilot', headless: 'copilot -p' },
      banner: { glyph: '◆', title: 'GitHub Copilot' }, // display-only; wording unverified
      // Three surfaces share the name: the Copilot CLI ('cli'), VS Code agent mode ('ide') and the
      // Copilot SDK ('sdk'). The docs differ per surface, so most entries below are surface-split.
      // Rechecked 2026-12-26 (CLI 1.0.129). 'read from source' means github/copilot-sdk, not docs, not a run.
      modes: ['interactive', 'headless'],
      surfaces: ['cli', 'ide', 'sdk'],
      defaults: { mode: 'interactive', surface: 'cli', version: null, protocol: null, optIns: [] },
      support: {
        mcp: {
          CORE: {
            status: 'yes', conditions: { minVersion: '1.0.81' }, otherwise: 'unknown', source: COPILOT_CHANGELOG,
            note: 'CLI 1.0.81 changelog: "Ship MCP 2026-07-28 support to CLI, SDK, IDE, and in-memory clients"; the version number is the CLI\'s, the SDK and VS Code number theirs differently',
          },
          TRANSPORT: {
            parts: {
              stdio: { status: 'yes', source: COPILOT_CLI_MCP },
              http: { status: 'yes', source: COPILOT_CLI_MCP, note: 'Streamable HTTP' },
              sse: { status: 'partial', source: COPILOT_CLI_MCP, note: 'legacy HTTP+SSE, documented as deprecated in the MCP specification' },
            },
          },
          TOOLS: { status: 'yes', source: COPILOT_VSCODE_MCP, note: 'subject to the session tool-approval policy; the CLI takes a per-server tools allowlist' },
          RESOURCES: {
            status: 'partial', conditions: { surfaces: ['ide'] }, source: COPILOT_VSCODE_MCP,
            note: 'sessions read resources for MCP Apps only; native servers do not appear in the resource browser',
            otherwise: { status: 'partial', source: COPILOT_CHANGELOG, note: 'the CLI has host RPCs to read and list resources (1.0.70) and a resource dashboard (1.0.100); nothing says the model reads resources on its own' },
          },
          PROMPTS: {
            status: 'partial', conditions: { surfaces: ['sdk'] }, otherwise: 'unknown', source: COPILOT_SDK_MCP,
            note: 'the SDK lists and gets prompts; VS Code documents that /mcp.<server>.<prompt> is not exposed in Copilot sessions; the CLI page is silent',
          },
          ELICITATION: {
            parts: {
              form: { status: 'yes', source: COPILOT_VSCODE_MCP, note: 'VS Code: during an active turn. CLI: the changelog (1.0.107) describes MCP elicitation forms. SDK: the client handles requests with onElicitationRequest (read from source)' },
              url: { status: 'yes', conditions: { surfaces: ['ide', 'sdk'] }, otherwise: 'unknown', source: COPILOT_VSCODE_MCP, note: 'VS Code: during an active turn. SDK: elicitation mode "url" (read from source, nodejs/src/types.ts). No CLI statement about URL mode' },
            },
          },
          MRTR: {
            status: 'partial', conditions: { surfaces: ['sdk'] }, otherwise: 'unknown', source: COPILOT_SDK_MCP,
            note: 'documented only for prompt retrieval in the SDK: a server can request sampling or elicitation through multi round-trip continuations',
          },
          SUBSCRIPTIONS: {
            parts: {
              list_changed: { status: 'yes', conditions: { surfaces: ['cli'], minVersion: '1.0.85' }, otherwise: 'unknown', source: COPILOT_CHANGELOG, note: 'CLI 1.0.85: same-turn tool-list refresh after change notifications, including modern subscription-based servers' },
              listen: { status: 'unknown', source: COPILOT_CHANGELOG, note: 'the CLI changelog mentions subscriptions only for list changes; nothing says a pushed event reaches or wakes an idle agent' },
            },
          },
          // The CLI changelog (1.0.41) has experimental Tasks for tools with taskSupport "required", the
          // older design; nothing says the CLI declares the io.modelcontextprotocol/tasks extension.
          TASKS: { status: 'unknown', source: COPILOT_CHANGELOG, note: 'the CLI has experimental Tasks for tools with taskSupport "required" (1.0.41), an older design; nothing mentions the tasks extension' },
          SKILLS: { status: 'unknown', source: COPILOT_VSCODE_MCP, note: 'the docs call skills separate from the MCP prompts protocol and ship them in agent plugins; Skills over MCP is not documented (a tracker mentions a VS Code flag)' },
          APPS: {
            status: 'partial', conditions: { surfaces: ['ide', 'sdk'] }, otherwise: 'unknown', source: COPILOT_VSCODE_MCP,
            note: 'experimental; VS Code renders Apps inline only, not fullscreen or picture-in-picture. SDK: needs enableMcpApps, the runtime MCP_APPS flag and the host\'s own renderer (read from source). No CLI statement',
          },
          AUTH: { status: 'yes', source: COPILOT_VSCODE_MCP, note: 'OAuth in Copilot sessions; the CLI command reference documents OAuth sign-in with /mcp auth, and takes headers and environment variables' },
          PROGRESS: {
            parts: {
              progress: { status: 'yes', conditions: { surfaces: ['cli'] }, otherwise: 'unknown', source: COPILOT_CHANGELOG, note: 'the CLI shows MCP progress messages in the timeline (0.0.389); nothing says the model sees them' },
              cancellation: { status: 'yes', conditions: { surfaces: ['cli'], minVersion: '1.0.85' }, otherwise: 'unknown', source: COPILOT_CHANGELOG, note: 'CLI 1.0.85: cancelling an MCP tool call notifies the server and ends the turn' },
            },
          },
          PAGINATION: {
            status: 'partial', conditions: { surfaces: ['sdk'] }, otherwise: 'unknown', source: COPILOT_SDK_MCP,
            note: 'documented only for the SDK\'s host-side prompt listing (one page and an optional nextCursor)',
          },
          COMPLETION: { status: 'unknown', source: null },
          ERRORS: { status: 'unknown', source: null },
          DEPRECATED: {
            parts: {
              roots: { status: 'unknown', source: COPILOT_VSCODE_MCP, note: 'deprecated in MCP; the VS Code page says to check the negotiated capability and returned roots, which does not say Copilot offers roots' },
              sampling: { status: 'yes', conditions: { surfaces: ['ide', 'cli'] }, otherwise: 'unknown', source: COPILOT_VSCODE_MCP, note: 'deprecated in MCP; with approval. VS Code: during an active turn. CLI: the changelog adds sampling in 1.0.13' },
              logging: { status: 'unknown', source: null, note: 'not documented' },
            },
          },
        },
        hooks: {
          http: { status: 'yes', conditions: { surfaces: ['cli'], minVersion: '1.0.35' }, otherwise: 'unknown', source: COPILOT_HOOKS_REF, note: 'preToolUse and permissionRequest URLs must be https; HTTP preToolUse hooks are fail-open; the CLI added HTTP hooks in 1.0.35' },
          async: { status: 'unknown', source: COPILOT_HOOKS_REF, note: 'no async hook option is documented; the notification event fires asynchronously and its additionalContext can start work in an idle session' },
        },
      },
      // The CLI command reference ("MCP tool name sanitization") and the SDK README: server-tool,
      // other characters replaced with "-", capped at 64. Punycode for Unicode and the numeric
      // suffix on a truncation collision are not modelled.
      toolName: (server, tool) => `${server}-${tool}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64),
      // No serverInstructions(): the CLI puts only allowlisted servers' instructions in the system
      // prompt up front and retrieves others on demand, which the engine cannot express.
      // Copilot hooks (CLI): sessionStart, userPromptSubmitted, preToolUse, postToolUse, agentStop.
      // Only additionalContext on sessionStart and postToolUse (and subagentStart, notification)
      // reaches the model; a preToolUse "deny" gives the agent its reason; an agentStop "block" forces another turn with its reason as the
      // prompt, and the CLI ends the turn after 8 consecutive blocks. The docs do not say hook
      // output is shown to the user.
      hook(event, out, opts = {}) {
        const r = { agent: null, user: out.show || null, warn: null, continues: false, async: false };
        const warns = [];
        if (opts.async) warns.push('Copilot documents no async hooks; the hook runs synchronously and blocks the agent.');
        if (out.show) warns.push('Copilot hook docs do not say hook output is shown to the user.');
        if (event === 'Stop') {
          if (out.block) {
            r.agent = `agentStop hook (decision: block):\n${out.block}`;
            r.continues = true;
          }
          if (out.context) warns.push('Copilot agentStop hooks take no additionalContext; return `block` to force another turn.');
        } else if (event === 'PreToolUse') {
          if (out.block) {
            r.agent = `preToolUse hook denied the tool call: ${out.block}`;
            r.role = 'tool · hook denial';
          }
          if (out.context) warns.push('Copilot documents no additionalContext for the PreToolUse hook; the agent does not see it.');
        } else if (event === 'SessionStart' || event === 'PostToolUse') {
          if (out.context) r.agent = `[${event === 'SessionStart' ? 'sessionStart' : 'postToolUse'} hook additionalContext]\n${out.context}`;
          if (out.block) warns.push(`Copilot ${event} hooks cannot block a turn.`);
        } else {
          if (out.context) warns.push(`Copilot documents no additionalContext for the ${event} hook; the agent does not see it.`);
          if (out.block) warns.push(`Copilot ${event} hooks cannot block a turn.`);
        }
        r.warn = warns.join(' ') || null;
        return r;
      },
      push(server, event, text) {
        return {
          wakes: false,
          user: null,
          agent: null,
          warn: `GitHub Copilot does not document inbound MCP events (${server}:${event}); the idle session is not known to wake.`,
        };
      },
    },
  };

  const harnessOf = (id) => harnesses[id] || harnesses['claude-code'];

  // Dotted numeric compare: '2.1.304' vs '2.1.33'. Non-numeric parts compare as 0.
  function cmpVersion(a, b) {
    const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  // The harness selection a run replays under: adapter defaults, then the sim's
  // def.harnessOptions, then the caller's opts (the page, the CLI, a test).
  function selectionOf(def, opts = {}) {
    const harnessId = opts.harness || def.harness || 'claude-code';
    const h = harnessOf(harnessId);
    const pick = (src) => {
      const o = {};
      if (!src) return o;
      for (const k of ['mode', 'surface', 'version', 'protocol', 'auth']) if (src[k] !== undefined && src[k] !== '') o[k] = src[k];
      if (src.optIns !== undefined) o.optIns = [].concat(src.optIns || []);
      return o;
    };
    const sel = { ...SELECTION_DEFAULTS, ...h.defaults, ...pick(def.harnessOptions), ...pick(opts.selection), ...pick(opts) };
    sel.optIns = [...(sel.optIns || [])];
    return { harness: harnesses[harnessId] ? harnessId : 'claude-code', ...sel };
  }

  // Splits a feature key: 'SKILLS', 'SUBSCRIPTIONS.listen', 'hooks.async'.
  function featureOf(h, key) {
    const isHook = key.startsWith('hooks.');
    if (isHook) {
      const name = key.slice(6);
      return { meta: HOOK_FEATURES[name] || { title: key }, entry: (h.support.hooks || {})[name] };
    }
    const [row, part] = key.split('.');
    const meta = MCP_FEATURES[row] || { title: key };
    const rowEntry = (h.support.mcp || {})[row];
    if (!part) return { meta, entry: rowEntry, row: true };
    // A part the row does not split out falls back to the row entry, under the row title.
    if (rowEntry && rowEntry.parts && rowEntry.parts[part]) {
      const partTitle = (meta.parts && meta.parts[part]) || part;
      return { meta: { ...meta, title: `${meta.title}: ${partTitle}` }, entry: rowEntry.parts[part] };
    }
    if (rowEntry && rowEntry.parts) return { meta, entry: undefined };
    return { meta, entry: rowEntry };
  }

  // Resolves one support entry against a selection. key is an MCP feature row ('SKILLS'), a
  // sub-feature of a row ('SUBSCRIPTIONS.listen') or a hook capability ('hooks.async').
  // Returns the effective status plus the caveats to warn with.
  function resolveSupport(harnessId, key, selection) {
    const h = harnessOf(harnessId);
    const sel = selection || selectionOf({}, { harness: harnessId });
    const { meta, entry: found, row } = featureOf(h, key);
    const entry = found || { status: 'unknown', source: null };
    if (row && entry.parts) {
      // A row split into sub-features: the common status of its parts, or partial when they differ.
      const names = Object.keys(entry.parts);
      const parts = names.map((p) => resolveSupport(harnessId, `${key}.${p}`, sel));
      const statuses = [...new Set(parts.map((p) => p.status))];
      const status = statuses.length === 1 ? statuses[0]
        : statuses.some((x) => x === 'yes' || x === 'partial') ? 'partial'
          : statuses.includes('unknown') ? 'unknown' : 'no';
      const caveats = [];
      for (const p of parts) for (const c of p.caveats) if (!caveats.includes(c)) caveats.push(c);
      return {
        feature: key, title: meta.title, milestone: meta.milestone || null,
        declared: entry.status || status, status, conditions: {}, unmet: [], open: [],
        source: entry.source || null, note: entry.note || null, caveats, parts,
      };
    }
    const c = entry.conditions || {};
    const unmet = [];
    const open = [];
    if (c.modes && !c.modes.includes(sel.mode)) unmet.push(`${c.modes.join(' or ')} mode only (selected: ${sel.mode})`);
    if (c.surfaces && !c.surfaces.includes(sel.surface)) unmet.push(`${c.surfaces.join(' or ')} only (selected: ${sel.surface})`);
    if (c.minVersion) {
      if (!sel.version) open.push(`needs version ${c.minVersion} or later; no version selected`);
      else if (cmpVersion(sel.version, c.minVersion) < 0) unmet.push(`needs version ${c.minVersion} or later (selected: ${sel.version})`);
    }
    if (c.optIn && !(sel.optIns || []).includes(c.optIn)) unmet.push(`needs opt-in ${c.optIn}`);
    // Protocol versions are ISO dates, so they compare as strings.
    if (c.minProtocol) {
      if (!sel.protocol) open.push(`needs protocol ${c.minProtocol} or later; no protocol selected`);
      else if (String(sel.protocol) < String(c.minProtocol)) unmet.push(`needs protocol ${c.minProtocol} or later (selected: ${sel.protocol})`);
    }
    if (c.maxProtocol) {
      if (!sel.protocol) open.push(`needs protocol ${c.maxProtocol} or earlier; no protocol selected`);
      else if (String(sel.protocol) > String(c.maxProtocol)) unmet.push(`needs protocol ${c.maxProtocol} or earlier (selected: ${sel.protocol})`);
    }
    if (c.excludeProtocols && c.excludeProtocols.length) {
      if (!sel.protocol) open.push(`not on protocol ${c.excludeProtocols.join(' or ')}; no protocol selected`);
      else if (c.excludeProtocols.includes(sel.protocol)) unmet.push(`not on protocol ${sel.protocol}`);
    }
    if (c.auth && c.auth.length) {
      if (!sel.auth) open.push(`needs ${c.auth.join(' or ')} auth; no auth selected`);
      else if (!c.auth.includes(sel.auth)) unmet.push(`needs ${c.auth.join(' or ')} auth (selected: ${sel.auth})`);
    }
    const available = entry.status === 'yes' || entry.status === 'partial';
    const other = typeof entry.otherwise === 'string' ? { status: entry.otherwise } : (entry.otherwise || { status: 'no' });
    const switched = available && unmet.length > 0;
    const status = switched ? other.status : entry.status;
    const note = switched ? (other.note || null) : (entry.note || null);
    const source = (switched && other.source) || entry.source || null;
    const caveats = [];
    const src = source ? ` (source: ${source})` : '';
    const why = switched ? ` [${unmet.join('; ')}]` : '';
    if (status === 'unknown') caveats.push(`${h.label}: ${meta.title} support is unknown${note ? ` (${note})` : ''}${why}; not documented either way.`);
    if (status === 'partial') caveats.push(`${h.label}: ${meta.title} is only partly supported${note ? `: ${note}` : ''}${why}${src}.`);
    if (status !== 'no' && open.length) caveats.push(`${h.label}: ${meta.title} is conditional: ${open.join('; ')}${src}.`);
    return {
      feature: key, title: meta.title, milestone: meta.milestone || null,
      declared: entry.status, status, conditions: c, unmet, open,
      source, note, caveats,
    };
  }

  // The full support matrix of one harness under a selection: one resolved row per feature.
  function supportMatrix(harnessId, selection) {
    const sel = selection || selectionOf({}, { harness: harnessId });
    return [
      ...Object.keys(MCP_FEATURES).map((k) => resolveSupport(harnessId, k, sel)),
      ...Object.keys(HOOK_FEATURES).map((k) => resolveSupport(harnessId, `hooks.${k}`, sel)),
    ];
  }

  // The shell command that launches the harness under a selection, with the launch environment.
  function launchCommand(harnessId, selection, env) {
    const h = harnessOf(harnessId);
    const mode = (selection && selection.mode) || h.defaults.mode;
    const cmd = h.launch[mode] || h.launch.interactive;
    const flags = ((selection && selection.optIns) || []).filter((f) => /^-/.test(f));
    return `${Object.entries(env || {}).map(([k, v]) => `${k}=${v} `).join('')}${[cmd, ...flags].join(' ')}`;
  }
  const bannerOf = (harnessId) => harnessOf(harnessId).banner;

  // Checks an adapter against the contract. Returns a list of problems (empty = conforms).
  function validateAdapter(id, h) {
    const p = [];
    const isList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
    const checkEntry = (where, e, allowedParts) => {
      if (!e || typeof e !== 'object') return p.push(`${id}: ${where} has no support entry`);
      if (e.parts) {
        if (!allowedParts) return p.push(`${id}: ${where} cannot be split into parts`);
        if (e.status !== undefined && !SUPPORT_STATUSES.includes(e.status)) p.push(`${id}: ${where} status "${e.status}" is not one of ${SUPPORT_STATUSES.join('|')}`);
        if (e.source !== undefined && e.source !== null && !/^https?:\/\//.test(e.source)) p.push(`${id}: ${where} source must be a URL or null`);
        if (!Object.keys(e.parts).length) p.push(`${id}: ${where} has an empty parts list`);
        for (const [part, pe] of Object.entries(e.parts)) {
          if (!allowedParts[part]) p.push(`${id}: ${where} has unknown part ${part} (known: ${Object.keys(allowedParts).join(', ')})`);
          else checkEntry(`${where}.${part}`, pe, null);
        }
        return;
      }
      if (!SUPPORT_STATUSES.includes(e.status)) p.push(`${id}: ${where} status "${e.status}" is not one of ${SUPPORT_STATUSES.join('|')}`);
      if (!('source' in e) || (e.source !== null && !/^https?:\/\//.test(e.source))) p.push(`${id}: ${where} source must be a URL or null`);
      for (const k of Object.keys(e.conditions || {})) if (!CONDITION_KEYS.includes(k)) p.push(`${id}: ${where} has unknown condition ${k}`);
      const c = e.conditions || {};
      if (c.modes && c.modes.some((m) => !MODES.includes(m))) p.push(`${id}: ${where} names an unknown mode`);
      if (c.surfaces && c.surfaces.some((s) => !(h.surfaces || []).includes(s))) p.push(`${id}: ${where} names a surface the adapter does not declare`);
      for (const k of ['excludeProtocols', 'auth']) if (c[k] !== undefined && !isList(c[k])) p.push(`${id}: ${where} condition ${k} must be a list of strings`);
      if (e.otherwise !== undefined) {
        const o = typeof e.otherwise === 'string' ? { status: e.otherwise } : e.otherwise;
        if (!o || !SUPPORT_STATUSES.includes(o.status)) p.push(`${id}: ${where} otherwise status "${o && o.status}" is not one of ${SUPPORT_STATUSES.join('|')}`);
        if (!Object.keys(c).length) p.push(`${id}: ${where} declares otherwise without conditions`);
        if (o && o.source !== undefined && o.source !== null && !/^https?:\/\//.test(o.source)) p.push(`${id}: ${where} otherwise source must be a URL or null`);
      }
    };
    if (!h.label) p.push(`${id}: no label`);
    for (const m of ['interactive']) if (!h.launch || !h.launch[m]) p.push(`${id}: no ${m} launch command`);
    if (!h.banner || !h.banner.title) p.push(`${id}: no banner`);
    for (const fn of ['toolName', 'hook', 'push']) if (typeof h[fn] !== 'function') p.push(`${id}: ${fn}() missing`);
    if (!h.defaults || !MODES.includes(h.defaults.mode)) p.push(`${id}: defaults.mode missing or unknown`);
    if (!h.support || !h.support.mcp) return p.concat(`${id}: no support.mcp table`);
    for (const [k, f] of Object.entries(MCP_FEATURES)) checkEntry(`MCP ${k}`, h.support.mcp[k], f.parts || null);
    for (const k of Object.keys(h.support.mcp)) if (!MCP_FEATURES[k]) p.push(`${id}: unknown MCP feature ${k}`);
    for (const k of Object.keys(HOOK_FEATURES)) checkEntry(`hooks.${k}`, (h.support.hooks || {})[k], null);
    return p;
  }

  // Attaches support caveats to an event (only when there are any, so traces without caveats
  // hash exactly as before).
  function caveat(R, ev, ...resolved) {
    const list = [];
    for (const r of resolved) for (const c of r.caveats) if (!list.includes(c)) list.push(c);
    if (list.length) ev.caveats = list;
    return ev;
  }
  const joinWarn = (...ws) => ws.filter(Boolean).join(' ') || null;

  // ---- MCP stateless core (2026-07-28) -------------------------------------------------------
  //
  // Modern MCP has no initialize handshake: every request carries its protocol version and the
  // client's capabilities in _meta, every result carries resultType, and server/discover tells a
  // client what the server speaks. Legacy (2025-11-25 and earlier) is the initialize handshake.
  // A sim opts in by declaring its server's protocol (def.mcp) and connecting with
  // start(session, { mcp: {...} }) or connect({...}); a sim that does neither replays exactly as
  // before (no wire, no handshake, tools always available).
  //
  //   def.mcp = { implements: [ID], versions: ['2026-07-28'] | (worldState) => [...],
  //               serverInfo?: { name, version }, instructions?: 'text',
  //               capabilities?: {...} | (worldState) => {...},
  //               experimental?: {...} | (worldState) => {...},
  //               ttlMs?: 0, cacheScope?: 'public' | 'private' }
  //   connect opts = { client: 'modern' | 'dual' | 'legacy', versions?: ['2026-07-28'],
  //                    legacyProtocol?: '2025-11-25', capabilities?: {}, clientInfo?: {...},
  //                    omit?: ['protocolVersion' | 'clientCapabilities' | 'clientInfo'] }
  //   tool.requires = { elicitation: {} }   client capabilities the tool needs (-32021 without)
  const MCP_MODERN = '2026-07-28';
  const MCP_LEGACY_DEFAULT = '2025-11-25';
  const isModernVersion = (v) => String(v) >= MCP_MODERN;
  const META = {
    protocolVersion: 'io.modelcontextprotocol/protocolVersion',
    clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
    clientInfo: 'io.modelcontextprotocol/clientInfo',
    logLevel: 'io.modelcontextprotocol/logLevel',
    serverInfo: 'io.modelcontextprotocol/serverInfo',
  };
  const MCP_ERRORS = { invalidParams: -32602, internal: -32603, methodNotFound: -32601, headerMismatch: -32020, missingCapability: -32021, unsupportedVersion: -32022 };
  // Error code policy (2026-07-28): -32000..-32019 is legacy (new code SHOULD NOT use it), -32020..-32099 is
  // reserved for the spec, which defines only -32020/-32021/-32022. -32002 (old resource-not-found, now -32602)
  // and -32042 (old URL-elicitation-required, now input_required) MUST NOT be emitted.
  function errorPolicy(code) {
    const defined = { [-32020]: 'HeaderMismatch', [-32021]: 'MissingRequiredClientCapability', [-32022]: 'UnsupportedProtocolVersion' };
    const std = { [-32700]: 'ParseError', [-32600]: 'InvalidRequest', [-32601]: 'MethodNotFound', [-32602]: 'InvalidParams', [-32603]: 'InternalError' };
    if (code === -32002) return { code, class: 'forbidden', ok: false, note: '-32002 (resource not found) MUST NOT be emitted; an unknown resource is -32602.' };
    if (code === -32042) return { code, class: 'forbidden', ok: false, note: '-32042 (URL elicitation required) MUST NOT be emitted; use an input_required result.' };
    if (defined[code]) return { code, class: 'defined', name: defined[code], ok: true, note: null };
    if (std[code]) return { code, class: 'standard', name: std[code], ok: true, note: null };
    if (code <= -32000 && code >= -32019) return { code, class: 'legacy', ok: false, note: `${code} is in the legacy server-error range (-32000..-32019); new implementations SHOULD NOT use it.` };
    if (code <= -32020 && code >= -32099) return { code, class: 'reserved', ok: false, note: `${code} is reserved for the MCP specification and is not a defined code.` };
    return { code, class: 'application', ok: true, note: null };
  }
  // A tool's run() throws this to answer with a JSON-RPC error instead of a tool-execution failure
  // (isError result): protocol problems are errors, "the tool ran and failed" is isError.
  function rpcFail(code, message, data) {
    const e = new Error(message);
    e.rpc = { code, message, ...(data === undefined ? {} : { data }) };
    return e;
  }
  // -32020..-32099 is reserved for the MCP specification: an error in it identifies a modern server.
  const isModernError = (e) => !!e && e.code <= -32020 && e.code >= -32099;

  // ---- Deprecated and removed features (2026-07-28) -------------------------------------------
  //
  // Deprecated (still work; earliest removal is the first revision on or after 2027-07-28): roots,
  // sampling (and its includeContext thisServer/allServers), logging, Dynamic Client Registration,
  // HTTP+SSE. Roots and sampling survive only as inputRequests inside an InputRequiredResult;
  // logging survives as request-scoped notifications/message, sent only for a request whose _meta
  // carried io.modelcontextprotocol/logLevel. REMOVED outright: ping, logging/setLevel,
  // notifications/roots/list_changed, the initialize handshake, resources/subscribe and
  // resources/unsubscribe. A sim flags a requirement that depends on a feature at one of two levels:
  //   'warning'  deprecated (or removed, but exercised over a legacy connection where it still works)
  //   'error'    removed, exercised on a modern connection: the server rejects it, so a requirement
  //              resting on it cannot hold (analyze adds it to problems unless the step says
  //              expectRejected: true, a deliberate demonstration of the rejection).
  // A step's event carries ev.deprecations = [flag]; analyze().deprecations collects the flags per
  // requirement and apiSpec().deprecated lists them with the scenes that exercise them.
  const MCP_DEPRECATED_SINCE = '2026-07-28';
  const MCP_EARLIEST_REMOVAL = '2027-07-28';
  const MCP_DEPRECATIONS = {
    'roots/list': { feature: 'roots', status: 'deprecated', note: 'sent only as an inputRequest inside an InputRequiredResult; pass directories as tool parameters, resource URIs or server configuration' },
    'sampling/createMessage': { feature: 'sampling', status: 'deprecated', note: 'sent only as an inputRequest inside an InputRequiredResult; call an LLM provider API directly' },
    'sampling.includeContext': { feature: 'sampling', status: 'deprecated', note: 'includeContext thisServer/allServers is deprecated with sampling; omit it (it defaults to "none")' },
    'notifications/message': { feature: 'logging', status: 'deprecated', note: 'request-scoped, and only for a request whose _meta carried io.modelcontextprotocol/logLevel; log to stderr on stdio or use OpenTelemetry' },
    'registration/dcr': { feature: 'dynamic client registration', status: 'deprecated', note: 'prefer pre-registration or Client ID Metadata Documents' },
    'transport/sse': { feature: 'HTTP+SSE transport', status: 'deprecated', note: 'use Streamable HTTP' },
    ping: { feature: 'ping', status: 'removed', note: 'there is no liveness request; a request either gets an answer or the transport fails' },
    'logging/setLevel': { feature: 'logging', status: 'removed', note: 'the level travels per request in _meta io.modelcontextprotocol/logLevel' },
    'notifications/roots/list_changed': { feature: 'roots', status: 'removed', note: 'the client sends current roots with each retried request, if the server asked' },
    initialize: { feature: 'initialize handshake', status: 'removed', note: 'every request carries its protocol version and client capabilities in _meta; server/discover replaces the handshake' },
    'resources/subscribe': { feature: 'resource subscriptions', status: 'removed', note: 'use subscriptions/listen' },
    'resources/unsubscribe': { feature: 'resource subscriptions', status: 'removed', note: 'end the subscriptions/listen stream' },
  };
  const REMOVED_NOTIFICATIONS = ['notifications/roots/list_changed'];
  // The flag for one method on a connection of the given era ('modern' | 'legacy' | null = unmodelled).
  function deprecationFlag(key, era) {
    const d = MCP_DEPRECATIONS[key];
    if (!d) return null;
    const removedHere = d.status === 'removed' && era !== 'legacy';
    return {
      method: key, feature: d.feature, status: d.status,
      level: removedHere ? 'error' : 'warning',
      since: MCP_DEPRECATED_SINCE,
      removal: d.status === 'removed' ? 'removed in 2026-07-28' : `earliest removal: first revision on or after ${MCP_EARLIEST_REMOVAL}`,
      note: d.note,
      ...(d.status === 'removed' && era === 'legacy' ? { legacyOnly: true } : {}),
    };
  }
  const flagText = (f) => (f.status === 'removed'
    ? `${f.method} (${f.feature}) was removed in ${MCP_DEPRECATED_SINCE}${f.legacyOnly ? '; it works only on this legacy connection' : ''}: ${f.note}.`
    : `${f.method} (${f.feature}) is deprecated since ${MCP_DEPRECATED_SINCE} (${f.removal}): ${f.note}.`);
  // The flags for what an MRTR loop asked for: roots/list, sampling/createMessage and includeContext.
  function inputRequestDeprecations(rounds, era) {
    const out = [];
    const add = (k) => { if (!out.some((f) => f.method === k)) out.push(deprecationFlag(k, era)); };
    for (const rd of rounds) {
      for (const rq of Object.values(rd.inputRequests || {})) {
        const m = rq && rq.method;
        if (m === 'roots/list' || m === 'sampling/createMessage') add(m);
        const ic = m === 'sampling/createMessage' && rq.params && rq.params.includeContext;
        if (ic === 'thisServer' || ic === 'allServers') add('sampling.includeContext');
      }
    }
    return out;
  }
  const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'];

  // The server's protocol declaration, normalised. state is the world state (versions may vary by world).
  function serverProtocol(def, state) {
    const m = def.mcp || {};
    const versions = [].concat((typeof m.versions === 'function' ? m.versions(state || {}) : m.versions) || [MCP_MODERN]);
    const derivedCapabilities = () => {
      const c = {};
      if (Object.keys(def.tools || {}).length) c.tools = m.listChanged ? { listChanged: true } : {};
      const rc = resourcesCapability(def);
      if (rc) c.resources = rc;
      if (Object.keys(def.prompts || {}).length) c.prompts = {};
      if (Object.keys(def.completions || {}).length) c.completions = {};
      // Deprecated: a server that emits notifications/message MUST declare logging (def.mcp.logging or tool.logs).
      if (m.logging || Object.values(def.tools || {}).some((t) => t.logs)) c.logging = {};
      const ext = {};
      if (Object.values(def.skills || {}).some((sk) => !isPluginSkill(sk))) {
        ext['io.modelcontextprotocol/skills'] = m.skillsDirectoryRead ? { directoryRead: true } : {};
        c.resources = c.resources || {}; // the skills extension requires the resources capability
      }
      if (Object.values(def.tools || {}).some((t) => t.async)) ext['io.modelcontextprotocol/tasks'] = {};
      if (Object.keys(def.events || {}).length) ext['io.modelcontextprotocol/events'] = {};
      if (Object.keys(ext).length) c.extensions = ext;
      return c;
    };
    const rawCaps = typeof m.capabilities === 'function' ? m.capabilities(state || {}) : m.capabilities;
    const rawExp = typeof m.experimental === 'function' ? m.experimental(state || {}) : m.experimental;
    const onlyExperimental = !!(rawCaps && typeof rawCaps === 'object'
      && Object.keys(rawCaps).length > 0
      && Object.keys(rawCaps).every((k) => k === 'experimental'));
    const capabilities = rawCaps && !onlyExperimental
      ? { ...rawCaps, ...(rawExp !== undefined && rawCaps.experimental === undefined ? { experimental: rawExp } : {}) }
      : {
          ...derivedCapabilities(),
          ...(onlyExperimental && rawCaps.experimental !== undefined ? { experimental: rawCaps.experimental } : {}),
          ...(rawExp !== undefined && !(onlyExperimental && rawCaps.experimental !== undefined) ? { experimental: rawExp } : {}),
        };
    const modern = versions.filter(isModernVersion);
    const legacy = versions.filter((v) => !isModernVersion(v));
    return {
      declared: !!def.mcp,
      versions, modern, legacy,
      era: modern.length && legacy.length ? 'dual' : modern.length ? 'modern' : 'legacy',
      serverInfo: m.serverInfo || { name: def.server, version: '0.0.0' },
      instructions: m.instructions || null,
      capabilities,
      ttlMs: m.ttlMs === undefined ? 0 : m.ttlMs,
      cacheScope: m.cacheScope || 'public',
      implements: m.implements || [],
      transports: m.transports || {},
    };
  }

  const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });

  // How the simulated server answers one protocol request (server/discover, initialize, ping or
  // any modern request's _meta check). Returns a JSON-RPC response, or null when the request
  // passes the checks and the caller should serve it (tools/call).
  function answerRpc(srv, req) {
    const { id, method } = req;
    const params = req.params || {};
    if (method === 'initialize') {
      if (srv.legacy.length) {
        const v = srv.legacy.includes(params.protocolVersion) ? params.protocolVersion : srv.legacy[0];
        const result = { protocolVersion: v, capabilities: srv.capabilities, serverInfo: srv.serverInfo };
        if (srv.instructions) result.instructions = srv.instructions;
        return { jsonrpc: '2.0', id, result };
      }
      // A modern-only server names the versions it speaks: a legacy client cannot fall forward.
      return rpcError(id, MCP_ERRORS.unsupportedVersion,
        `initialize is not supported: this server speaks MCP ${srv.versions.join(', ')} (per-request _meta, no handshake)`,
        { supported: srv.versions, requested: params.protocolVersion || null });
    }
    if (!srv.modern.length) {
      // A legacy-only server: anything before initialize is an unknown method to it.
      return rpcError(id, MCP_ERRORS.methodNotFound, `method not found: ${method}`);
    }
    const meta = params._meta || {};
    const missing = ['protocolVersion', 'clientCapabilities'].filter((k) => meta[META[k]] === undefined);
    if (missing.length) {
      return rpcError(id, MCP_ERRORS.invalidParams, `missing required _meta: ${missing.map((k) => META[k]).join(', ')}`);
    }
    const requested = meta[META.protocolVersion];
    if (!srv.modern.includes(requested)) {
      return rpcError(id, MCP_ERRORS.unsupportedVersion, 'Unsupported protocol version', { supported: srv.versions, requested });
    }
    if (method === 'ping') return rpcError(id, MCP_ERRORS.methodNotFound, 'method not found: ping (removed in 2026-07-28)');
    if (method === 'server/discover') {
      const result = {
        resultType: 'complete',
        supportedVersions: srv.versions,
        capabilities: srv.capabilities,
        _meta: { [META.serverInfo]: srv.serverInfo },
      };
      if (srv.instructions) result.instructions = srv.instructions;
      result.ttlMs = srv.ttlMs;
      result.cacheScope = srv.cacheScope;
      return { jsonrpc: '2.0', id, result };
    }
    return null;
  }

  // ---- MCP Tasks extension (io.modelcontextprotocol/tasks, SEP-2663) -------------------------
  //
  // A tool with async: true is served as a task. On a modern connection the server returns a
  // CreateTaskResult (resultType "task") only to a client that declared the extension in its
  // per-request capabilities, and -32021 otherwise. The client then follows the task with
  // tasks/get (the spec's default; notifications/tasks over subscriptions/listen is optional and
  // no adapter documents using it), answers input_required with tasks/update, and may send
  // tasks/cancel, which is cooperative. working and input_required are live; completed, failed and
  // cancelled are terminal and never change. Steps: taskProgress, taskInput, taskComplete,
  // taskFail, taskCancel. A sim that does not connect gets the same events without the wire.
  //
  //   tool.task = { ttlMs?: 3600000 | null, pollIntervalMs?: 5000, input?(state, key, answer, ctx) }
  const TASKS_EXT = 'io.modelcontextprotocol/tasks';
  const TASK_TERMINAL = ['completed', 'failed', 'cancelled'];
  // The status each task step exercises (for apiSpec); task-cancel counts as cancelled even when the server carries on.
  const TASK_STEP_STATUS = { 'task-progress': 'working', 'task-input': 'input_required', 'task-complete': 'completed', 'task-failed': 'failed', 'task-cancel': 'cancelled' };
  const hasTasksExt = (caps) => !!(caps && caps.extensions && caps.extensions[TASKS_EXT]);

  // A harness that offers tasks here declares the extension; one whose support is no or unknown
  // does not. Only sims with an async tool get it, so other sims' connect wire is unchanged.
  function defaultClientCapabilities(R) {
    if (!Object.values(R.def.tools || {}).some((t) => t.async)) return {};
    const s = R.sup('TASKS').status;
    return s === 'yes' || s === 'partial' ? { extensions: { [TASKS_EXT]: {} } } : {};
  }

  // The Task object the server reports (tasks/get result body, minus the status-specific payload).
  function taskSnapshot(task) {
    const t = { taskId: task.taskId, status: task.status };
    if (task.statusMessage) t.statusMessage = task.statusMessage;
    t.createdAt = task.createdAt;
    t.lastUpdatedAt = task.lastUpdatedAt;
    t.ttlMs = task.ttlMs;
    if (task.pollIntervalMs !== undefined) t.pollIntervalMs = task.pollIntervalMs;
    return t;
  }

  // The client's view of one task step on the wire, or undefined when the sim has no modern connection.
  function taskWire(R, msgs) {
    if (!R.conn || !R.conn.ok || R.conn.era !== 'modern') return undefined;
    const wire = [];
    // Each message is [method, params, result] or [method, params, null, jsonRpcError].
    for (const [method, params, result, rpcErr] of msgs) {
      const req = { jsonrpc: '2.0', id: ++R.rpcId, method, params: { ...params, _meta: requestMeta(R.conn.cl, R.conn.protocol) } };
      const res = rpcErr ? { jsonrpc: '2.0', id: req.id, error: rpcErr } : { jsonrpc: '2.0', id: req.id, result: { resultType: 'complete', ...result } };
      wire.push({ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res });
    }
    return wire;
  }
  const taskGet = (R, task, extra) => ['tasks/get', { taskId: task.taskId }, { ...taskSnapshot(task), ...(extra || {}) }];

  // The client side of a connection under the harness selection and the step's options.
  function clientOf(R, o = {}) {
    const selProto = R.sel.protocol;
    const assumed = !o.client && !selProto;
    const era = o.client || (selProto && !isModernVersion(selProto) ? 'legacy' : 'dual');
    const versions = [].concat(o.versions || (selProto && isModernVersion(selProto) ? [selProto] : [MCP_MODERN]));
    return {
      era, assumed, versions,
      legacyProtocol: o.legacyProtocol || (selProto && !isModernVersion(selProto) ? selProto : MCP_LEGACY_DEFAULT),
      capabilities: o.capabilities || defaultClientCapabilities(R),
      clientInfo: o.clientInfo || { name: R.harnessId, version: R.sel.version || 'unknown' },
      omit: o.omit || [],
    };
  }

  function requestMeta(cl, version) {
    const m = {};
    if (!cl.omit.includes('protocolVersion')) m[META.protocolVersion] = version;
    if (!cl.omit.includes('clientInfo')) m[META.clientInfo] = cl.clientInfo;
    if (!cl.omit.includes('clientCapabilities')) m[META.clientCapabilities] = cl.capabilities;
    return m;
  }

  // Runs the connection: the discover probe (modern / dual), the -32022 retry, the dual-era
  // fallback to initialize, or the legacy handshake. Returns the connection and its wire.
  function connectMcp(R, o) {
    const srv = serverProtocol(R.def, R.state);
    const cl = clientOf(R, o);
    const wire = [];
    const send = (method, params) => {
      const req = { jsonrpc: '2.0', id: ++R.rpcId, method, params };
      const res = answerRpc(srv, req) || rpcError(req.id, MCP_ERRORS.methodNotFound, `method not found: ${method}`);
      wire.push({ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res });
      return res;
    };
    const fail = (reason) => ({ ok: false, era: null, protocol: null, reason, srv, cl, wire });
    const legacy = () => {
      const res = send('initialize', { protocolVersion: cl.legacyProtocol, capabilities: cl.capabilities, clientInfo: cl.clientInfo });
      if (res.error) return fail(`initialize was rejected (${res.error.code}): ${res.error.message}`);
      return { ok: true, era: 'legacy', protocol: res.result.protocolVersion, serverInfo: res.result.serverInfo, instructions: res.result.instructions || null, srv, cl, wire };
    };
    if (cl.era === 'legacy') return legacy();
    let res = send('server/discover', { _meta: requestMeta(cl, cl.versions[0]) });
    if (res.error && res.error.code === MCP_ERRORS.unsupportedVersion && res.error.data) {
      // A modern server that does not speak the requested version: retry with a mutual one, never initialize.
      const mutual = cl.versions.find((v) => isModernVersion(v) && res.error.data.supported.includes(v) && v !== cl.versions[0]);
      if (!mutual) return fail(`no mutually supported protocol version (client: ${cl.versions.join(', ')}; server: ${res.error.data.supported.join(', ')})`);
      res = send('server/discover', { _meta: requestMeta(cl, mutual) });
    }
    if (res.result) {
      const version = (res.result.supportedVersions || []).find((v) => cl.versions.includes(v)) || cl.versions[0];
      return {
        ok: true, era: 'modern', protocol: version, retried: wire.length > 2,
        serverInfo: (res.result._meta || {})[META.serverInfo] || null,
        instructions: res.result.instructions || null, srv, cl, wire,
      };
    }
    if (isModernError(res.error)) return fail(`server/discover failed (${res.error.code}): ${res.error.message}`);
    // Any other error identifies a legacy server (the fallback is never keyed to one code).
    if (cl.era === 'dual') return legacy();
    return fail(`server/discover failed (${res.error.code}: ${res.error.message}); the server looks legacy (initialize only), which a modern-only client cannot use`);
  }

  // Emits the connect event (and, on success, the tool definitions it lists) for a connection.
  function emitConnect(R, o, withTools) {
    const c = connectMcp(R, o);
    R.conn = c;
    // The server holds no subscription state across a reconnect: the client must listen again.
    const lost = openListens(R);
    lost.forEach((l) => { l.open = false; });
    const s = R.sup('CORE');
    const server = R.def.server;
    const info = c.serverInfo ? ` · ${c.serverInfo.name} ${c.serverInfo.version}` : '';
    const parts = [];
    if (c.ok && c.instructions) {
      const m = typeof R.h.serverInstructions === 'function' ? R.h.serverInstructions(server, c.instructions) : null;
      parts.push({ role: 'system · MCP server instructions', text: m ? m.agent : `## ${server}\n${c.instructions}` });
    }
    const warns = [];
    if (c.ok && c.instructions && typeof R.h.serverInstructions !== 'function') warns.push(`${R.h.label}: how server instructions reach the model is undocumented; shown as plain system context.`);
    if (c.cl.assumed) warns.push(`No client era selected (connect({ client }) or a harness protocol); assuming a dual-era client.`);
    R.lastConnect = emit(R, caveat(R, {
      type: 'connect',
      ok: c.ok,
      era: c.era,
      client: c.cl.era,
      protocol: c.protocol,
      serverEra: c.srv.era,
      serverInfo: c.serverInfo || null,
      instructions: c.ok ? c.instructions || null : null,
      error: c.ok ? null : c.reason,
      user: c.ok
        ? `${server} MCP server connected (protocol ${c.protocol}${c.era === 'legacy' ? ', legacy initialize' : ''}${info})`
        : `1 MCP server failed to connect · ${server}: ${c.reason}`,
      warn: joinWarn(...warns, lost.length ? `The reconnect ended ${lost.length} open subscription(s) (${lost.map((l) => l.name).join(', ')}); the client MUST re-send subscriptions/listen.` : null),
      wire: c.wire,
      reqs: c.srv.implements,
      parts,
    }, s));
    if (withTools) emitToolDefs(R);
    return c;
  }

  // ---- MCP Apps (io.modelcontextprotocol/ui) ------------------------------------------------
  //
  // A tool opts in with tool.ui = { resourceUri: 'ui://...', visibility?: ['model','app'] }; the
  // sim declares the HTML resources in def.uiResources = { 'ui://...': { html, title?, csp?,
  // permissions?, prefersBorder?, mimeType? } }. The host fetches the resource and renders it in a
  // sandboxed iframe; the user sees the app, the agent sees the tool's text result and whatever
  // the app pushes with ui/update-model-context (latest only) or ui/message. Tools whose
  // visibility lacks 'model' never enter the agent's tool list; app-initiated calls need 'app'.
  const UI_EXT = 'io.modelcontextprotocol/ui';
  const APP_MIME = 'text/html;profile=mcp-app';
  const UI_PROTOCOL = '2026-01-26';
  const UI_DISPLAY_MODES = ['inline', 'fullscreen', 'pip'];
  const UI_CSP_KEYS =['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'];
  const UI_PERMISSION_KEYS = ['camera', 'microphone', 'geolocation', 'clipboardWrite'];
  const uiVisibility = (t) => (t && t.ui && Array.isArray(t.ui.visibility) ? t.ui.visibility : ['model', 'app']);
  function checkAppDef(def, toolName) {
    const p = [];
    const t = (def.tools || {})[toolName];
    if (!t) return [`unknown tool "${toolName}"`];
    if (!t.ui || !t.ui.resourceUri) return [`tool "${toolName}" declares no ui.resourceUri`];
    const uri = t.ui.resourceUri;
    if (!/^ui:\/\//.test(uri)) p.push(`resourceUri "${uri}" is not a ui:// URI`);
    const bad = uiVisibility(t).filter((v) => v !== 'model' && v !== 'app');
    if (bad.length) p.push(`visibility has unknown value(s) ${bad.join(', ')}`);
    const res = (def.uiResources || {})[uri];
    if (!res) return [...p, `resourceUri "${uri}" is not declared in uiResources`];
    if ((res.mimeType || APP_MIME) !== APP_MIME) p.push(`resource mimeType must be ${APP_MIME}`);
    if (!res.html) p.push('resource has no html');
    for (const k of Object.keys(res.csp || {})) {
      if (!UI_CSP_KEYS.includes(k)) p.push(`unknown csp key "${k}"`);
      else if (!Array.isArray(res.csp[k])) p.push(`csp.${k} must be an array of origins`);
    }
    for (const k of Object.keys(res.permissions || {})) if (!UI_PERMISSION_KEYS.includes(k)) p.push(`unknown permission "${k}"`);
    return p;
  }

  function emitToolDefs(R) {
    if (R.conn && !R.conn.ok) {
      emit(R, { type: 'tools', parts: [], warn: `${R.def.server} is not connected: none of its tools or skills enter context.` });
      return;
    }
    const listed = { ...R.def, tools: Object.fromEntries(Object.entries(R.def.tools || {}).filter(([, t]) => toolListed(R, t))) };
    R.listedNames = Object.keys(listed.tools);
    const parts = [toolDefinitionsPart(listed, R.harnessId)];
    const catalog = skillCatalogText(R.def);
    if (catalog) parts.push({ role: 'system · skill catalog (on-demand)', text: catalog });
    emit(R, { type: 'tools', parts });
  }

  // ---- MCP tools (2026-07-28 server/tools) ---------------------------------------------------
  //
  // A tool may declare the full MCP Tool shape; every field is optional and a tool that declares
  // none replays exactly as before.
  //   tool.title, tool.inputSchema, tool.outputSchema, tool.annotations, tool.icons
  //   tool.enabled(state)   false: the server does not list the tool (the set changes over time)
  //   tool.unlisted = true  tools/list never shows the tool (nor its definition in context), but
  //                         tools/call still runs it, whatever enabled says (a hidden toolset)
  //   tool.resultKind = 'mcp'   run() returns a CallToolResult { content, structuredContent?, isError? }
  //                             instead of a plain value; blocks are text, image, audio,
  //                             resource_link or resource
  // inputSchema defaults to a shape inferred from tool.example when absent. The step
  // listTools({ transport }) re-lists the tools (tools/list) and shows what the client keeps.
  const CONTENT_TYPES = ['text', 'image', 'audio', 'resource_link', 'resource'];
  const HEADER_TYPES = ['integer', 'string', 'boolean'];
  const TCHAR = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
  const jsType = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  const typeFits = (t, v) => (t === 'number' ? typeof v === 'number' : t === 'integer' ? Number.isInteger(v) : jsType(v) === t);

  // A small JSON Schema 2020-12 subset checker: type, enum, const, required, properties, items,
  // additionalProperties:false. Not a validator: it exists so a sim notices a result that does
  // not fit its own outputSchema. A network $ref is never resolved.
  function schemaProblems(schema, v, path = '$') {
    if (!schema || typeof schema !== 'object') return [];
    const p = [];
    if (typeof schema.$ref === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(schema.$ref)) {
      return [`${path}: $ref ${schema.$ref} is a network reference and is not resolved automatically`];
    }
    const types = schema.type === undefined ? null : [].concat(schema.type);
    if (types && !types.some((t) => typeFits(t, v))) return [`${path}: expected ${types.join('|')}, got ${jsType(v)}`];
    if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) p.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
    if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(v)) p.push(`${path}: must be ${JSON.stringify(schema.const)}`);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const k of schema.required || []) if (!(k in v)) p.push(`${path}: missing required "${k}"`);
      for (const [k, sub] of Object.entries(schema.properties || {})) if (k in v) p.push(...schemaProblems(sub, v[k], `${path}.${k}`));
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(v)) if (!(schema.properties || {})[k]) p.push(`${path}: unexpected "${k}"`);
      }
    }
    if (Array.isArray(v) && schema.items) v.forEach((x, i) => p.push(...schemaProblems(schema.items, x, `${path}[${i}]`)));
    return p;
  }

  // x-mcp-header (Streamable HTTP): the properties mirrored into Mcp-Param-* headers, or why the
  // definition is invalid. Only top-level properties are statically reachable here.
  function headerAnnotations(inputSchema) {
    const headers = {};
    const problems = [];
    const seen = {};
    for (const [prop, sch] of Object.entries((inputSchema && inputSchema.properties) || {})) {
      if (!sch || sch['x-mcp-header'] === undefined) continue;
      const h = sch['x-mcp-header'];
      const before = problems.length;
      if (typeof h !== 'string' || !h) problems.push(`x-mcp-header on "${prop}" is empty`);
      else if (!TCHAR.test(h)) problems.push(`x-mcp-header "${h}" on "${prop}" is not an HTTP field-name token`);
      else if (seen[h.toLowerCase()]) problems.push(`x-mcp-header "${h}" on "${prop}" repeats the one on "${seen[h.toLowerCase()]}" (case-insensitively)`);
      else seen[h.toLowerCase()] = prop;
      const t = [].concat(sch.type || []);
      if (!t.length || !t.every((x) => HEADER_TYPES.includes(x))) problems.push(`x-mcp-header on "${prop}": type ${t.join('|') || '(none)'} is not integer, string or boolean (number is not allowed)`);
      if (problems.length === before) headers[`Mcp-Param-${h}`] = prop;
    }
    return { headers, problems };
  }

  // The tool as tools/list returns it.
  function toolDescriptor(t, name) {
    const d = { name };
    if (t.title) d.title = t.title;
    d.description = t.doc || '';
    d.inputSchema = t.inputSchema || shapeOf(t.example || {});
    if (t.outputSchema) d.outputSchema = t.outputSchema;
    if (t.annotations) d.annotations = t.annotations;
    if (t.icons) d.icons = t.icons;
    return d;
  }

  const toolListed = (R, t) => !t.unlisted && (!t.enabled || !!t.enabled(R.state));
  // tools/call answers a tool the server lists, and an unlisted one (callable but never listed).
  const toolCallable = (R, t) => !!t.unlisted || toolListed(R, t);

  function blockProblems(b, i) {
    const w = `content[${i}]`;
    if (!b || typeof b !== 'object' || !CONTENT_TYPES.includes(b.type)) return [`${w}: type must be one of ${CONTENT_TYPES.join(', ')}`];
    if (b.type === 'text' && typeof b.text !== 'string') return [`${w}: text block has no text`];
    if ((b.type === 'image' || b.type === 'audio') && (typeof b.data !== 'string' || typeof b.mimeType !== 'string')) return [`${w}: ${b.type} block needs base64 data and mimeType`];
    if (b.type === 'resource_link' && (typeof b.uri !== 'string' || typeof b.name !== 'string')) return [`${w}: resource_link needs uri and name`];
    if (b.type === 'resource' && !(b.resource && typeof b.resource.uri === 'string' && ('text' in b.resource || 'blob' in b.resource))) return [`${w}: embedded resource needs uri and text or blob`];
    return [];
  }

  // What the model reads for one content block (the harness renders non-text blocks as a stub).
  function blockText(b) {
    if (b.type === 'text') return b.text;
    if (b.type === 'image' || b.type === 'audio') return `[${b.type} ${b.mimeType} · ${b.data.length} base64 chars]`;
    if (b.type === 'resource_link') return `[resource_link ${b.uri} · ${b.name}]`;
    const r = b.resource || {};
    return 'text' in r ? r.text : `[embedded resource ${r.uri} · blob ${r.mimeType || 'unknown type'}]`;
  }

  // run() of a resultKind 'mcp' tool -> the CallToolResult, what the model reads and the problems.
  function normalizeCallResult(t, value) {
    const v = value && typeof value === 'object' ? value : { content: [{ type: 'text', text: String(value) }] };
    const result = { content: v.content || [] };
    if ('structuredContent' in v) result.structuredContent = v.structuredContent;
    if (v.isError) result.isError = true;
    const problems = [];
    if (!Array.isArray(result.content)) problems.push('content is not an array');
    else result.content.forEach((b, i) => problems.push(...blockProblems(b, i)));
    if (t.outputSchema) {
      if (!('structuredContent' in v) && !v.isError) problems.push('the tool declares an outputSchema but returned no structuredContent');
      else if ('structuredContent' in v) problems.push(...schemaProblems(t.outputSchema, v.structuredContent).map((x) => `structuredContent ${x}`));
    }
    if ('structuredContent' in v && !(Array.isArray(result.content) && result.content.some((b) => b && b.type === 'text'))) {
      problems.push('structuredContent has no serialized JSON in a text block (SHOULD, for older clients)');
    }
    const text = Array.isArray(result.content) ? result.content.filter((b) => b && CONTENT_TYPES.includes(b.type) && !blockProblems(b, 0).length).map(blockText).join('\n') : '';
    return { result, text, problems };
  }

  // tools/list as the client sees it: the server's enabled tools in declaration order, and the
  // tools the client drops. Over Streamable HTTP an invalid x-mcp-header drops the tool; stdio
  // MAY ignore the annotation.
  function listedTools(R, transport) {
    const kept = [];
    const dropped = [];
    for (const [name, t] of Object.entries(R.def.tools || {})) {
      if (!toolListed(R, t)) continue;
      const d = toolDescriptor(t, name);
      const h = headerAnnotations(d.inputSchema);
      if (transport === 'http' && h.problems.length) dropped.push({ name, reasons: h.problems });
      else kept.push({ ...d, ...(transport === 'http' && Object.keys(h.headers).length ? { headers: h.headers } : {}) });
    }
    return { kept, dropped };
  }

  // ---- MCP pagination and list caching (2026-07-28) ----------------------------------------------
  //
  // tools/list, prompts/list, resources/list and resources/templates/list take an opaque cursor in
  // params and return nextCursor in the result; an ABSENT nextCursor is the end (an empty string is
  // a valid cursor, so the client must test for undefined, never for falsy). The page size is the
  // server's choice, an invalid cursor is -32602, and every COMPLETE list result carries ttlMs
  // (integer >= 0) and cacheScope (public | private); an input_required result carries neither.
  // Each page is cached on its own.
  //
  //   def.toolsConfig / def.promptsConfig / def.resourcesConfig
  //       { pageSize?: 0 (all on one page), ttlMs?, cacheScope?, cursor?: (offset) => string }
  //   tools and prompts fall back to def.mcp.ttlMs / cacheScope; resources to 0 / 'public'.
  //   cursor(offset) overrides how the server spells the cursor that resumes at that offset
  //   (default: "cur-N", opaque to the client); a request cursor the server never issued is -32602.
  //   steps  listTools({ cursor? })  listPrompts({ cursor? })  listResources({ cursor?, templates? })
  //   Without cursor the client follows nextCursor to the end; with one it makes that one request.
  const LIST_CONFIGS = { tools: 'toolsConfig', prompts: 'promptsConfig', resources: 'resourcesConfig' };
  const CACHE_SCOPES = ['public', 'private'];
  const defaultCursor = (offset) => `cur-${offset}`;
  function pageSlice(all, cfg, cursor) {
    const enc = cfg.cursor || defaultCursor;
    let from = 0;
    if (cursor !== undefined) {
      from = -1;
      for (let o = 1; o < all.length; o++) if (enc(o) === cursor) { from = o; break; }
      if (from < 0) return { error: { code: MCP_ERRORS.invalidParams, message: `Invalid cursor: ${JSON.stringify(cursor)}` } };
    }
    const size = cfg.pageSize || 0;
    const end = !size || from + size >= all.length;
    return { page: size ? all.slice(from, from + size) : all.slice(from), nextCursor: end ? undefined : enc(from + size) };
  }
  // Problems in the sim's pagination and cache-hint declarations (merged into analyze()).
  function checkListConfigs(def) {
    const p = [];
    const chk = (who, c) => {
      if (!c) return;
      if (c.pageSize !== undefined && !(Number.isInteger(c.pageSize) && c.pageSize >= 0)) p.push(`${who}.pageSize must be a non-negative integer`);
      if (c.ttlMs !== undefined && !(Number.isInteger(c.ttlMs) && c.ttlMs >= 0)) p.push(`${who}.ttlMs must be an integer >= 0`);
      if (c.cacheScope !== undefined && !CACHE_SCOPES.includes(c.cacheScope)) p.push(`${who}.cacheScope must be public or private`);
      if (c.cursor !== undefined && typeof c.cursor !== 'function') p.push(`${who}.cursor must be a function (offset) => string`);
    };
    chk('mcp', def.mcp);
    for (const v of Object.values(LIST_CONFIGS)) chk(v, def[v]);
    for (const v of Object.values(LIST_CONFIGS)) {
      const c = def[v];
      if (c && c.pageSize && typeof c.cursor === 'function') {
        const seen = new Set();
        for (let o = 1; o <= 3; o++) {
          const x = c.cursor(o);
          if (typeof x !== 'string') p.push(`${v}.cursor(${o}) must return a string`);
          else if (seen.has(x)) p.push(`${v}.cursor returns the same cursor for two offsets`);
          seen.add(x);
        }
      }
    }
    return p;
  }
  // One paged list against the simulated server (tools or prompts). all = the full list in the
  // server's deterministic order; the client follows nextCursor unless opts.cursor pins one request.
  function pagedList(R, { method, key, all, kind, capability, opts = {} }) {
    const def = R.def;
    const cfg = def[LIST_CONFIGS[kind]] || {};
    const srv = R.conn && R.conn.ok ? R.conn.srv : serverProtocol(def, R.state);
    const connected = !R.conn || R.conn.ok;
    const modern = !(R.conn && R.conn.ok && R.conn.era === 'legacy');
    const wire = [];
    const entries = [];
    const caches = [];
    let cursor = opts.cursor;
    let pages = 0;
    let err = null;
    do {
      const req = { jsonrpc: '2.0', id: ++R.rpcId, method, params: cursor === undefined ? {} : { cursor } };
      if (R.conn && R.conn.ok && R.conn.era === 'modern') req.params._meta = requestMeta(R.conn.cl, R.conn.protocol);
      let res;
      if (!connected) res = rpcError(req.id, MCP_ERRORS.methodNotFound, `${def.server} is not connected`);
      else if (capability && !srv.capabilities[capability]) res = rpcError(req.id, MCP_ERRORS.methodNotFound, `method not found: ${method} (no ${capability} capability)`);
      else {
        const sl = pageSlice(all, cfg, cursor);
        if (sl.error) res = rpcError(req.id, sl.error.code, sl.error.message);
        else {
          const result = { [key]: sl.page };
          if (sl.nextCursor !== undefined) result.nextCursor = sl.nextCursor;
          if (modern) Object.assign(result, { resultType: 'complete', ttlMs: cfg.ttlMs === undefined ? srv.ttlMs : cfg.ttlMs, cacheScope: cfg.cacheScope || srv.cacheScope });
          res = { jsonrpc: '2.0', id: req.id, result };
        }
      }
      wire.push({ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res });
      pages++;
      if (res.error) { err = res.error; break; }
      entries.push(...res.result[key]);
      if (res.result.ttlMs !== undefined) caches.push({ ttlMs: res.result.ttlMs, cacheScope: res.result.cacheScope });
      cursor = opts.cursor !== undefined ? undefined : res.result.nextCursor;
    } while (cursor !== undefined && pages < 50);
    return { entries, wire, pages, err, caches };
  }

  // ---- MCP resources (2026-07-28) ------------------------------------------------------------
  //
  // Resources are application-driven: the host or the user picks them, so listing one shows the
  // USER a picker and puts nothing in the agent's context; reading one is what puts content there.
  //
  //   def.resources         { name: { uri, title?, description?, mimeType?, size?, annotations?,
  //                                   implements?, text: string | (state) => string, blob?: base64,
  //                                   ask?: elicitation request (read returns input_required) } }
  //   def.resourceTemplates { name: { uriTemplate, title?, description?, mimeType?, annotations?,
  //                                   implements?, read(state, vars, ctx) => string | { text } | { blob }
  //                                   | null (the resource does not exist) } }
  //   def.resourcesConfig   { pageSize?, ttlMs?, cacheScope?, listChanged?, subscribe? }
  //                         declaring it (or an explicit resources: {}) with no resources is the empty capability:
  //                         resources/list answers { resources: [] }, not -32601
  //   steps  listResources({ templates? })  readResource(uri, { by, answer? })
  //          watchResources({ uris?, list?, name? })  resourceNotify('updated' | 'list_changed', uri?)
  // watchResources opens a subscriptions/listen stream in the same registry as listen(), so
  // resourceUpdated / listChanged('resources') / endListen act on it too.
  // A missing resource is -32602 on a modern connection and -32002 on a legacy one; a server must
  // never answer a missing resource with empty contents.
  const RES_AUDIENCES = ['user', 'assistant'];
  const RES_NOT_FOUND = { modern: -32602, legacy: -32002 };
  // An empty capability is declarable: def.resourcesConfig or an explicit def.resources: {} (a live server may declare resources: {} and lists none).
  const hasResources = (def) => def.resourcesConfig !== undefined || def.resources !== undefined || Object.keys(def.resourceTemplates || {}).length > 0;
  const resConfig = (def) => ({ pageSize: 0, ttlMs: 0, cacheScope: 'public', listChanged: false, subscribe: false, ...(def.resourcesConfig || {}) });
  // The capability object a server declares for its resources (null when it has none).
  function resourcesCapability(def) {
    if (!hasResources(def)) return null;
    const c = resConfig(def);
    return { ...(c.listChanged ? { listChanged: true } : {}), ...(c.subscribe ? { subscribe: true } : {}) };
  }
  const resourceText = (r, state) => (typeof r.text === 'function' ? r.text(state) : r.text);
  const resourceEntry = (r, state) => {
    const e = { uri: r.uri, name: r.name || r.uri };
    for (const k of ['title', 'description', 'mimeType', 'annotations']) if (r[k] !== undefined) e[k] = r[k];
    const size = r.size !== undefined ? r.size : (r.text !== undefined ? resourceText(r, state).length : undefined);
    if (size !== undefined) e.size = size;
    return e;
  };
  // RFC 6570 levels 1 and 2 ({var} stops at "/", {+var} runs on); null when the uri does not match.
  function matchTemplate(tpl, uri) {
    const names = [];
    const rx = tpl.replace(/[.*?^$()|[\]\\]/g, '\\$&').replace(/\{(\+?)([A-Za-z0-9_]+)\}/g, (_, plus, n) => {
      names.push(n);
      return plus ? '(.+)' : '([^/]+)';
    });
    const m = new RegExp(`^${rx}$`).exec(uri);
    if (!m) return null;
    const vars = {};
    names.forEach((n, i) => { vars[n] = m[i + 1]; });
    return vars;
  }
  // Problems in the sim's resource declarations (merged into analyze()).
  function checkResourceDefs(def) {
    const p = [];
    const seen = {};
    const ann = (who, a) => {
      if (a === undefined) return;
      if (a.audience !== undefined && (!Array.isArray(a.audience) || !a.audience.length || a.audience.some((x) => !RES_AUDIENCES.includes(x)))) p.push(`${who}: annotations.audience must be a list of ${RES_AUDIENCES.join('|')}`);
      if (a.priority !== undefined && !(typeof a.priority === 'number' && a.priority >= 0 && a.priority <= 1)) p.push(`${who}: annotations.priority must be a number from 0 to 1`);
      if (a.lastModified !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(a.lastModified)) p.push(`${who}: annotations.lastModified must be an ISO 8601 timestamp`);
    };
    for (const [name, r] of Object.entries(def.resources || {})) {
      const who = `resource ${name}`;
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(r.uri || '')) p.push(`${who}: uri "${r.uri}" is not an absolute RFC 3986 URI`);
      if (seen[r.uri]) p.push(`${who}: uri ${r.uri} is also declared by ${seen[r.uri]}`);
      seen[r.uri] = name;
      if (r.text === undefined && r.blob === undefined) p.push(`${who}: declares neither text nor blob`);
      if (r.ask) p.push(...checkElicitRequest(r.ask).map((x) => `${who}: ${x}`));
      ann(who, r.annotations);
    }
    for (const [name, t] of Object.entries(def.resourceTemplates || {})) {
      const who = `resource template ${name}`;
      const open = (t.uriTemplate || '').replace(/\{\+?[A-Za-z0-9_]+\}/g, '');
      if (!t.uriTemplate || /[{}]/.test(open)) p.push(`${who}: uriTemplate "${t.uriTemplate}" is not a valid RFC 6570 template (levels 1 and 2)`);
      if (typeof t.read !== 'function') p.push(`${who}: has no read(state, vars)`);
      ann(who, t.annotations);
    }
    const c = def.resourcesConfig || {};
    if (c.pageSize !== undefined && !(Number.isInteger(c.pageSize) && c.pageSize >= 0)) p.push('resourcesConfig.pageSize must be a non-negative integer');
    if (c.cacheScope !== undefined && !['public', 'private'].includes(c.cacheScope)) p.push('resourcesConfig.cacheScope must be public or private');
    return p;
  }

  // One resources request against the simulated server. serve(modern) returns { result } or
  // { error }, plus inputRequired for an input_required result. Returns { req, res, modern }.
  function resourceRpc(R, method, params, serve) {
    const connected = !R.conn || R.conn.ok;
    const modern = !(R.conn && R.conn.ok && R.conn.era === 'legacy');
    const req = { jsonrpc: '2.0', id: ++R.rpcId, method, params };
    if (modern && connected) req.params._meta = requestMeta(R.conn ? R.conn.cl : clientOf(R, {}), R.conn ? R.conn.protocol : MCP_MODERN);
    const caps = R.conn && R.conn.ok ? R.conn.srv.capabilities : serverProtocol(R.def, R.state).capabilities;
    let res;
    if (!connected) res = rpcError(req.id, MCP_ERRORS.methodNotFound, `${R.def.server} is not connected`);
    else if (!caps.resources) res = rpcError(req.id, MCP_ERRORS.methodNotFound, `method not found: ${method} (no resources capability)`);
    else {
      const out = serve(modern);
      if (out.error) res = rpcError(req.id, out.error.code, out.error.message);
      else {
        res = { jsonrpc: '2.0', id: req.id, result: { ...out.result } };
        if (modern) {
          const cfg = resConfig(R.def);
          res.result = { resultType: out.inputRequired ? 'input_required' : 'complete', ...res.result };
          if (!out.inputRequired) { res.result.ttlMs = cfg.ttlMs; res.result.cacheScope = cfg.cacheScope; }
        }
      }
    }
    return { req, res, modern };
  }

  function listResources(R, st) {
    const cfg = resConfig(R.def);
    const key = st.templates ? 'resourceTemplates' : 'resources';
    const tplEntry = (t) => ({ uriTemplate: t.uriTemplate, name: t.name || t.uriTemplate, ...Object.fromEntries(['title', 'description', 'mimeType', 'annotations'].filter((k) => t[k] !== undefined).map((k) => [k, t[k]])) });
    const all = st.templates
      ? Object.values(R.def.resourceTemplates || {}).map(tplEntry)
      : Object.values(R.def.resources || {}).map((r) => resourceEntry(r, R.state));
    const wire = [];
    const entries = [];
    const caches = [];
    let cursor = st.cursor;
    let pages = 0;
    let err = null;
    do {
      const r = resourceRpc(R, st.templates ? 'resources/templates/list' : 'resources/list', cursor === undefined ? {} : { cursor }, () => {
        const sl = pageSlice(all, cfg, cursor);
        if (sl.error) return { error: sl.error };
        const result = { [key]: sl.page };
        if (sl.nextCursor !== undefined) result.nextCursor = sl.nextCursor;
        return { result };
      });
      wire.push({ dir: 'client → server', msg: r.req }, { dir: 'server → client', msg: r.res });
      pages++;
      if (r.res.error) { err = r.res.error; break; }
      entries.push(...r.res.result[key]);
      if (r.res.result.ttlMs !== undefined) caches.push({ ttlMs: r.res.result.ttlMs, cacheScope: r.res.result.cacheScope });
      cursor = st.cursor !== undefined ? undefined : r.res.result.nextCursor;
    } while (cursor !== undefined && pages < 50);
    return { entries, wire, pages, err, cache: caches.length ? caches[caches.length - 1] : null, caches };
  }

  function readResource(R, st) {
    const def = R.def;
    const hit = Object.values(def.resources || {}).find((r) => r.uri === st.uri);
    let tpl = null;
    let vars = null;
    if (!hit) {
      for (const t of Object.values(def.resourceTemplates || {})) {
        const v = matchTemplate(t.uriTemplate, st.uri);
        if (v) { tpl = t; vars = v; break; }
      }
    }
    const src = hit || tpl;
    const answer = typeof st.answer === 'function' ? st.answer(R.last, R.state) : st.answer;
    const wire = [];
    let declined = false;
    const missing = (modern) => ({ error: { code: modern ? RES_NOT_FOUND.modern : RES_NOT_FOUND.legacy, message: `Resource not found: ${st.uri}` } });
    let retry = false;
    const serve = (modern) => {
      if (!src) return missing(modern);
      // The first request never carries input; only a modern server answers with input_required.
      if (src.ask && modern && !retry) {
        return { inputRequired: true, result: { inputRequests: { ask: src.ask.method && src.ask.method !== 'elicitation/create' ? { method: src.ask.method, params: src.ask.params || {} } : { method: 'elicitation/create', params: { message: src.ask.message, requestedSchema: src.ask.requestedSchema } } }, requestState: `rs-${R.step}` } };
      }
      if (src.ask && !(answer && answer.action === 'accept')) { declined = true; return { error: { code: -32603, message: `Reading ${st.uri} needs input the user did not give` } }; }
      let body;
      if (hit) body = hit.text === undefined ? { blob: hit.blob } : { text: resourceText(hit, R.state) };
      else {
        const v = tpl.read(R.state, vars, { elicitation: answer });
        if (v === null || v === undefined) return missing(modern);
        body = typeof v === 'string' ? { text: v } : v;
      }
      const mimeType = src.mimeType || (body.blob !== undefined ? 'application/octet-stream' : 'text/plain');
      return { result: { contents: [{ uri: st.uri, mimeType, ...body }] } };
    };
    // The rounds run on mrtrLoop, the one MRTR implementation: the retry is a new request carrying
    // inputResponses { ask } and the requestState echoed unchanged.
    const loop = mrtrLoop({
      caps: R.conn && R.conn.ok ? R.conn.cl.capabilities || {} : null,
      send: (round, responses, state) => {
        retry = round > 1;
        const params = { uri: st.uri };
        if (responses !== undefined) params.inputResponses = responses;
        if (state !== undefined) params.requestState = state;
        const x = resourceRpc(R, 'resources/read', params, serve);
        wire.push({ dir: 'client → server', msg: x.req }, { dir: 'server → client', msg: x.res });
        const res = x.res;
        if (res.result && res.result.resultType === 'input_required') return { req: x.req, res, ir: { inputRequests: res.result.inputRequests, requestState: res.result.requestState } };
        return { req: x.req, res, ...(res.error ? { rpc: res.error, out: { error: res.error.message } } : { out: { result: res.result } }) };
      },
      answer: () => ({ ask: answer }),
    });
    return { src, vars, res: loop.final.res, wire, declined, answer, mrtr: loop };
  }

  // Resource notifications ride the one subscriptions/listen registry (R.listens, see openListen
  // below): watchResources opens a listen whose filter asks for resource updates and/or resource
  // list changes, and resourceNotify delivers to the open listens whose acknowledgment covers it,
  // exactly as the resourceUpdated / listChanged('resources') steps do.
  function watchResources(R, st) {
    const cap = resourcesCapability(R.def);
    const problems = [];
    for (const u of st.uris || []) {
      if (!cap || !cap.subscribe) problems.push(`the server does not declare resources.subscribe, so ${u} will never be reported`);
      else if (!Object.values(R.def.resources || {}).some((r) => r.uri === u) && !Object.values(R.def.resourceTemplates || {}).some((t) => matchTemplate(t.uriTemplate, u))) problems.push(`${u} matches no resource or template`);
    }
    if (st.list && (!cap || !cap.listChanged)) problems.push('the server does not declare resources.listChanged, so list changes will not be reported');
    const notifications = {};
    if (st.list) notifications.resourcesListChanged = true;
    if ((st.uris || []).length) notifications.resourceSubscriptions = st.uris;
    const o = openListen(R, notifications, { name: st.name });
    if (o.error) problems.push(`subscriptions/listen failed: ${o.error}`);
    return { problems, notifications, wire: o.wire, listen: o };
  }

  // The open listens a resource notification reaches (what = 'list_changed' or 'updated').
  function resourceListeners(R, isList, uri) {
    return openListens(R).filter((l) => (isList ? !!l.ack.resourcesListChanged : (l.ack.resourceSubscriptions || []).includes(uri)));
  }

  function resourceNotifyWire(R, st) {
    const cap = resourcesCapability(R.def) || {};
    const isList = st.what === 'list_changed';
    const method = isList ? 'notifications/resources/list_changed' : 'notifications/resources/updated';
    const params = isList ? {} : { uri: st.uri };
    const capOk = isList ? !!cap.listChanged : !!cap.subscribe;
    const targets = capOk ? resourceListeners(R, isList, st.uri) : [];
    const delivered = targets.length > 0;
    const why = delivered ? null : isList
      ? (!cap.listChanged ? 'the server declares no resources.listChanged' : 'no subscriptions/listen stream asked for resourcesListChanged')
      : (!cap.subscribe ? 'the server declares no resources.subscribe' : `no subscriptions/listen stream lists ${st.uri} in resourceSubscriptions`);
    return { delivered, why, to: targets.map((l) => l.id), wire: targets.map((l) => listenNotice(l, method, params)) };
  }

  // The agent-side text of resource contents (binary is never decoded into context).
  function contentsText(contents) {
    return contents.map((c) => (c.text !== undefined ? c.text : `[binary ${c.mimeType}, ${Math.floor((c.blob || '').length * 3 / 4)} bytes, not shown to the model as text]`)).join('\n');
  }

  // ---- subscriptions/listen (2026-07-28 core, basic/patterns/subscriptions) --------------------
  //
  // The client opens a long-lived notification stream with a filter; the server answers with
  // notifications/subscriptions/acknowledged (the subset it honours) and may then send ONLY the
  // notification types the filter asked for, each carrying _meta subscriptionId (the JSON-RPC id of
  // the listen request). It replaces resources/subscribe and the HTTP GET stream, and it is NOT the
  // Events extension (the subscribe and push steps). Neither the user nor the agent sees the stream:
  // the agent sees only what the harness does with a delivered notification (a tool list refresh).
  //
  //   def.mcp.subscriptions = { toolsListChanged?: bool (default: the server has tools),
  //                             promptsListChanged?, resourcesListChanged?,
  //                             resourceSubscriptions?: true | ['uri', ...] }   what the server offers
  //                             (the two resource fields default to def.resourcesConfig's
  //                             listChanged / subscribe when the sim models resources)
  //   listen({ toolsListChanged: true, resourceSubscriptions: [uri] }, { name? })
  //   listChanged('tools' | 'prompts' | 'resources', { change?(state) })   the server's list changed
  //   resourceUpdated(uri)                                                  a subscribed resource changed
  //   endListen(nameOrId, 'cancel' | 'server' | 'drop')                     client cancel, graceful close, transport drop
  const SUB_ID = 'io.modelcontextprotocol/subscriptionId';
  const LIST_FLAGS = ['toolsListChanged', 'promptsListChanged', 'resourcesListChanged'];
  const LIST_KINDS = {
    tools: { flag: 'toolsListChanged', method: 'notifications/tools/list_changed' },
    prompts: { flag: 'promptsListChanged', method: 'notifications/prompts/list_changed' },
    resources: { flag: 'resourcesListChanged', method: 'notifications/resources/list_changed' },
  };
  // Request-scoped notifications travel on their own request's response stream, never on this one.
  const REQUEST_SCOPED = ['progress', 'message', 'logging'];

  function serverSubscriptions(def) {
    const m = (def.mcp && def.mcp.subscriptions) || {};
    return {
      toolsListChanged: m.toolsListChanged === undefined ? Object.keys(def.tools || {}).length > 0 : !!m.toolsListChanged,
      promptsListChanged: !!m.promptsListChanged,
      // Unless def.mcp.subscriptions says otherwise, resource notifications follow def.resourcesConfig.
      resourcesListChanged: m.resourcesListChanged === undefined ? !!(resourcesCapability(def) || {}).listChanged : !!m.resourcesListChanged,
      resourceSubscriptions: m.resourceSubscriptions === undefined ? !!(resourcesCapability(def) || {}).subscribe : (m.resourceSubscriptions || false),
    };
  }

  // The subset of a filter the server agrees to honour (what the acknowledgment carries).
  function honoured(offer, filter) {
    const ack = {};
    for (const f of LIST_FLAGS) if (filter[f] === true && offer[f]) ack[f] = true;
    const want = Array.isArray(filter.resourceSubscriptions) ? filter.resourceSubscriptions : [];
    const uris = offer.resourceSubscriptions === true ? want
      : Array.isArray(offer.resourceSubscriptions) ? want.filter((u) => offer.resourceSubscriptions.includes(u)) : [];
    if (uris.length) ack.resourceSubscriptions = uris;
    return ack;
  }

  function checkListenFilter(filter) {
    const p = [];
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return ['the notifications filter must be an object'];
    for (const [k, v] of Object.entries(filter)) {
      if (REQUEST_SCOPED.includes(k)) p.push(`"${k}" notifications are request-scoped and never travel on a subscription stream`);
      else if (LIST_FLAGS.includes(k)) { if (typeof v !== 'boolean') p.push(`${k} must be a boolean`); }
      else if (k === 'resourceSubscriptions') { if (!Array.isArray(v) || v.some((u) => typeof u !== 'string')) p.push('resourceSubscriptions must be an array of URI strings'); }
      else p.push(`unknown filter field "${k}"`);
    }
    return p;
  }

  // One log entry as an EventOccurrence (events/stream notifications/events/event params).
  const eventOccurrence = (e) => ({ eventId: `evt_${e.seq}`, name: e.event, timestamp: e.ts, data: e.payload, cursor: `c${e.seq}` });
  const openListens = (R) => R.listens.filter((l) => l.open);
  const findListen = (R, key) => R.listens.find((l) => String(l.id) === String(key) || l.name === key);
  const listenNotice = (l, method, params) => ({ dir: 'server → client', msg: { jsonrpc: '2.0', method, params: { _meta: { [SUB_ID]: l.id }, ...params } } });

  // Opens a subscription; returns the event body (the caller emits it).
  function openListen(R, filter, opts) {
    const c = R.conn;
    const id = ++R.rpcId;
    const meta = c && c.ok ? requestMeta(c.cl, c.protocol) : { [META.protocolVersion]: MCP_MODERN, [META.clientCapabilities]: {} };
    const req = { jsonrpc: '2.0', id, method: 'subscriptions/listen', params: { _meta: meta, notifications: filter } };
    const wire = [{ dir: 'client → server', msg: req }];
    const base = { id, name: opts.name || String(id), filter, reqs: c && c.srv ? c.srv.implements : ((R.def.mcp && R.def.mcp.implements) || []), user: null, parts: [] };
    let error = null;
    if (c && !c.ok) error = `${R.def.server} is not connected: ${c.reason}`;
    else if (c && c.era === 'legacy') {
      // The legacy era has the HTTP GET stream and resources/subscribe, not this request.
      const res = rpcError(id, MCP_ERRORS.methodNotFound, 'method not found: subscriptions/listen (legacy era: GET stream and resources/subscribe)');
      wire.push({ dir: 'server → client', msg: res });
      error = `the connection is legacy (${c.protocol}); subscriptions/listen needs a 2026-07-28 connection`;
      base.rpcError = res.error;
    } else if (c) {
      const res = answerRpc(c.srv, req);
      if (res) { wire.push({ dir: 'server → client', msg: res }); error = res.error.message; base.rpcError = res.error; }
    }
    if (error) return { ...base, ok: false, error, ack: null, dropped: [], wire };
    const offer = serverSubscriptions(R.def);
    const ack = honoured(offer, filter);
    const l = { id, name: base.name, filter, ack, open: true };
    R.listens.push(l);
    wire.push(listenNotice(l, 'notifications/subscriptions/acknowledged', { notifications: ack }));
    const dropped = [];
    for (const f of LIST_FLAGS) if (filter[f] === true && !ack[f]) dropped.push(f);
    for (const u of Array.isArray(filter.resourceSubscriptions) ? filter.resourceSubscriptions : []) if (!(ack.resourceSubscriptions || []).includes(u)) dropped.push(`resourceSubscriptions: ${u}`);
    return { ...base, ok: true, error: null, ack, dropped, wire };
  }

  // ---- Skills over MCP (io.modelcontextprotocol/skills, SEP-2640) ------------------------------
  //
  // A skill is a directory served over resources: SKILL.md plus supporting files. The server lists
  // entries { uri, frontmatter, resources } where resources is the complete manifest of
  // { uri, digest: 'sha256:..', size } or 'dynamic'. The host retains the entry it loaded from,
  // reads files on demand only, verifies size and digest before use, and binds any approval to the
  // whole manifest (a changed, added or removed file revokes it). Reading SKILL.md is not loading.
  //
  //   skills: { name: { implements, summary, body,                 body is SKILL.md
  //                     files?: { 'references/x.md': 'text' },     supporting files
  //                     frontmatter?: {...}, uri?, dynamic?, unlisted? } }
  //   def.mcp.skillsPageSize?: n          skills/list pages of n (a manifest is never split)
  //   def.mcp.skillsDirectoryRead?: true  declares directoryRead
  //   steps: skillsList() skillsGet(skill) skillFile(skill, path, { serverBytes? }) skillDir(skill, path)
  //          skillApprove(skill) skillEdit(skill, path, text|null) loadSkill(skill, { approval: 'required' })
  const SKILLS_EXT = 'io.modelcontextprotocol/skills';

  // SHA-256 of a string's UTF-8 bytes, synchronous so it runs in the browser page and in Node.
  function sha256(str) {
    const b = unescape(encodeURIComponent(String(str)));
    const isPrime = (n) => { for (let i = 2; i * i <= n; i++) if (n % i === 0) return false; return true; };
    const ps = [];
    for (let n = 2; ps.length < 64; n++) if (isPrime(n)) ps.push(n);
    const frac = (x) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
    const K = ps.map((p) => frac(Math.cbrt(p)));
    const H = ps.slice(0, 8).map((p) => frac(Math.sqrt(p)));
    const bytes = [];
    for (let i = 0; i < b.length; i++) bytes.push(b.charCodeAt(i));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (const w of [Math.floor(bitLen / 4294967296), bitLen >>> 0]) for (let s = 24; s >= 0; s -= 8) bytes.push((w >>> s) & 255);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let o = 0; o < bytes.length; o += 64) {
      const w = new Array(64);
      for (let i = 0; i < 16; i++) w[i] = ((bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3]) | 0;
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let [a, bb, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
      }
      [a, bb, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) | 0; });
    }
    return H.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }
  const byteSize = (s) => unescape(encodeURIComponent(String(s))).length;
  const skillRoot = (name, sk) => (sk.uri ? sk.uri.replace(/\/SKILL\.md$/, '') : `skill://${name}`);

  // The files the server serves now: the sim's files plus the edits a scene made.
  function skillFiles(R, name) {
    const sk = R.def.skills[name];
    const files = { 'SKILL.md': sk.body || '', ...(sk.files || {}) };
    for (const [p, t] of Object.entries(R.skillEdits[name] || {})) { if (t === null) delete files[p]; else files[p] = t; }
    return files;
  }
  // The entry the server returns for a skill, its manifest computed from the bytes served.
  function skillEntry(R, name) {
    const sk = R.def.skills[name];
    const root = skillRoot(name, sk);
    const entry = { uri: `${root}/SKILL.md`, frontmatter: { name, description: sk.summary || '', ...(sk.frontmatter || {}) } };
    entry.resources = sk.dynamic ? 'dynamic'
      : Object.entries(skillFiles(R, name)).map(([p, t]) => ({ uri: `${root}/${p}`, digest: `sha256:${sha256(t)}`, size: byteSize(t) }));
    return entry;
  }
  // What approval binds to: the complete set of file URIs and digests; null for a dynamic skill.
  const manifestKey = (entry) => (entry.resources === 'dynamic' ? null
    : sha256(entry.resources.map((r) => `${r.uri}@${r.digest}`).sort().join('\n')));
  // delivery: 'plugin' — the harness loads the skill from plugin files by its description; the
  // MCP Skills extension, its support row and its wire do not apply to it.
  const isPluginSkill = (sk) => sk.delivery === 'plugin';
  const skillStrict = (sk) => !!(sk.files || sk.dynamic || sk.frontmatter || sk.uri);
  // Frontmatter of a SKILL.md body: flat `key: value` lines between the --- fences, or null.
  function parseFrontmatter(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
    if (!m) return null;
    const out = {};
    for (const line of m[1].split(/\r?\n/)) { const kv = /^([\w-]+):\s*(.*)$/.exec(line); if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, ''); }
    return out;
  }
  const mimeOf = (p) => (/\.md$/i.test(p) ? 'text/markdown' : 'text/plain');

  function serveSkills(R, srv, req) {
    const { id, method } = req;
    const p = req.params || {};
    const names = Object.keys(R.def.skills || {}).filter((n) => !isPluginSkill(R.def.skills[n]));
    const ok = (r) => ({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...r, ttlMs: srv.ttlMs, cacheScope: srv.cacheScope } });
    const locate = (uri) => {
      for (const name of names) {
        const root = skillRoot(name, R.def.skills[name]);
        if (uri === root || uri.startsWith(`${root}/`)) return { name, root, path: uri === root ? '' : uri.slice(root.length + 1) };
      }
      return null;
    };
    if (method === 'skills/list') {
      const listed = names.filter((n) => !R.def.skills[n].unlisted);
      // The shared list pager: pages of skillsPageSize, cursors spelled "page:N"; a cursor the
      // server never issued is -32602, as for every other paged list.
      const sl = pageSlice(listed, { pageSize: (R.def.mcp && R.def.mcp.skillsPageSize) || 0, cursor: (o) => `page:${o}` }, p.cursor === undefined ? undefined : String(p.cursor));
      if (sl.error) return rpcError(id, sl.error.code, sl.error.message);
      return ok({ skills: sl.page.map((n) => skillEntry(R, n)), ...(sl.nextCursor !== undefined ? { nextCursor: sl.nextCursor } : {}) });
    }
    if (method === 'skills/get') {
      const loc = p.uri ? locate(String(p.uri)) : null;
      return loc && loc.path === 'SKILL.md' ? ok({ skill: skillEntry(R, loc.name) }) : rpcError(id, MCP_ERRORS.invalidParams, `unknown skill: ${p.uri}`);
    }
    if (method === 'resources/read') {
      const loc = p.uri ? locate(String(p.uri)) : null;
      const files = loc ? skillFiles(R, loc.name) : {};
      if (!loc || files[loc.path] === undefined) return rpcError(id, MCP_ERRORS.invalidParams, `unknown resource: ${p.uri}`);
      const tampered = R.skillTamper && R.skillTamper[p.uri];
      return ok({ contents: [{ uri: p.uri, mimeType: mimeOf(loc.path), text: tampered !== undefined && tampered !== null ? tampered : files[loc.path] }] });
    }
    if (method === 'resources/directory/read') {
      if (!(((srv.capabilities.extensions || {})[SKILLS_EXT] || {}).directoryRead)) return rpcError(id, MCP_ERRORS.methodNotFound, `method not found: ${method}`);
      const loc = p.uri ? locate(String(p.uri)) : null;
      const files = loc ? Object.keys(skillFiles(R, loc.name)) : [];
      const prefix = loc && loc.path ? `${loc.path}/` : '';
      const kids = {};
      for (const f of files) if (f.startsWith(prefix)) { const rest = f.slice(prefix.length).split('/'); kids[rest[0]] = rest.length > 1; }
      if (!loc || !Object.keys(kids).length) return rpcError(id, MCP_ERRORS.invalidParams, `invalid directory uri: ${p.uri}`);
      return ok({ resources: Object.entries(kids).map(([k, dir]) => ({ uri: `${loc.root}/${prefix}${k}`, name: k, mimeType: dir ? 'inode/directory' : mimeOf(k) })) });
    }
    return rpcError(id, MCP_ERRORS.methodNotFound, `method not found: ${method}`);
  }

  // One client request to the skills server: _meta stamped, the version check applied, wire recorded.
  function skillRpc(R, srv, wire, method, params) {
    const cl = R.conn && R.conn.cl ? R.conn.cl : clientOf(R, { client: 'modern' });
    const version = R.conn && R.conn.ok && R.conn.era === 'modern' ? R.conn.protocol : MCP_MODERN;
    const req = { jsonrpc: '2.0', id: ++R.rpcId, method, params: { ...params, _meta: requestMeta(cl, version) } };
    const res = answerRpc(srv, req) || serveSkills(R, srv, req);
    wire.push({ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res });
    return res;
  }

  // The client issues skills/* only after observing the declaration (extension + resources).
  function skillsGate(R, srv) {
    if (R.conn && !R.conn.ok) return `${R.def.server} is not connected.`;
    const caps = srv.capabilities || {};
    if (!(caps.extensions || {})[SKILLS_EXT]) return `${R.def.server} did not declare ${SKILLS_EXT}; the client does not issue skills/list or skills/get.`;
    if (!caps.resources) return `${R.def.server} declares the skills extension without the resources capability; skill files cannot be read.`;
    return null;
  }

  function resolveSkill(R, ref) {
    const skills = R.def.skills || {};
    if (skills[ref]) return ref;
    return Object.keys(skills).find((n) => skillEntry(R, n).uri === ref) || null;
  }

  // Refreshes the retained entry with skills/get; revokes the approval when the manifest changed.
  function refreshSkill(R, srv, wire, uri) {
    const res = skillRpc(R, srv, wire, 'skills/get', { uri });
    if (res.error) return { error: res.error.message };
    const entry = res.result.skill;
    const before = R.skillApproved[uri];
    const revoked = before !== undefined && before !== manifestKey(entry);
    if (revoked) delete R.skillApproved[uri];
    R.skillRetained[uri] = entry;
    return { entry, revoked };
  }

  // Verifies bytes against the retained entry: manifest membership, size, digest.
  function verifySkillBytes(entry, uri, text) {
    if (entry.resources === 'dynamic') return { ok: true, dynamic: true };
    const m = entry.resources.find((r) => r.uri === uri);
    if (!m) return { ok: false, reason: `${uri} is not in the retained manifest` };
    const size = byteSize(text);
    if (size !== m.size) return { ok: false, reason: `size ${size} does not match the manifest (${m.size})` };
    const digest = `sha256:${sha256(text)}`;
    if (digest !== m.digest) return { ok: false, reason: `digest ${digest.slice(0, 19)}… does not match the manifest (${m.digest.slice(0, 19)}…)` };
    return { ok: true };
  }

  const approvalMark = (R, entry) => {
    const bound = R.skillApproved[entry.uri];
    const key = manifestKey(entry);
    return bound === undefined || key === null ? 'none' : bound === key ? 'bound' : 'revoked';
  };

  // Common prologue of the skills steps: the declaration gate, the server and the wire.
  function skillStep(R, st, type) {
    const wire = [];
    const srv = serverProtocol(R.def, R.state);
    const name = st.skill === undefined ? null : resolveSkill(R, st.skill);
    const fail = (error) => { emit(R, { type, skill: name || st.skill, error, reqs: [], parts: [], ...(wire.length ? { wire } : {}) }); return null; };
    const gate = skillsGate(R, srv);
    if (gate) return fail(gate);
    if (st.skill !== undefined && !name) {
      // An unknown URI is asked of the server, which answers -32602, and the load stops.
      if (/^[a-z][\w+.-]*:\/\//i.test(String(st.skill))) {
        const res = skillRpc(R, srv, wire, 'skills/get', { uri: st.skill });
        return fail(res.error ? `${res.error.message} (${res.error.code}): loading stops` : `unknown skill: ${st.skill}`);
      }
      return fail(`unknown skill: ${st.skill}`);
    }
    return { srv, wire, name, fail };
  }

  function stepSkillsList(R, st) {
    const c = skillStep(R, { ...st, skill: undefined }, 'skills-list');
    if (!c) return;
    const entries = [];
    let pages = 0;
    let cursor;
    let last = {};
    for (;;) {
      const res = skillRpc(R, c.srv, c.wire, 'skills/list', cursor ? { cursor } : {});
      if (res.error) { c.fail(`skills/list failed (${res.error.code}): ${res.error.message}`); return; }
      pages++;
      last = res.result;
      entries.push(...res.result.skills);
      cursor = res.result.nextCursor;
      if (!cursor) break;
    }
    const problems = [];
    for (const e of entries) {
      R.skillRetained[e.uri] = e;
      const dir = e.uri.replace(/\/SKILL\.md$/, '').split('/').pop();
      if (dir !== e.frontmatter.name) problems.push(`${e.uri}: the parent directory "${dir}" does not match name "${e.frontmatter.name}"`);
      if (e.resources !== 'dynamic' && !e.resources.some((r) => r.uri === e.uri)) problems.push(`${e.uri}: the manifest omits SKILL.md`);
    }
    const lines = entries.map((e) => `/${R.def.server}:${e.frontmatter.name} — ${e.frontmatter.description} (${e.resources === 'dynamic' ? 'dynamic' : `${e.resources.length} file${e.resources.length === 1 ? '' : 's'}`})`);
    emit(R, {
      type: 'skills-list', ok: true, skills: entries.map((e) => ({ uri: e.uri, name: e.frontmatter.name })), pages,
      ttlMs: last.ttlMs, cacheScope: last.cacheScope, wire: c.wire, reqs: [],
      user: `${R.def.server} offers ${entries.length} skill${entries.length === 1 ? '' : 's'}: ${entries.map((e) => `/${R.def.server}:${e.frontmatter.name}`).join(', ') || 'none'}`,
      warn: problems.length ? `Skill listing problems: ${problems.join('; ')}.` : undefined,
      parts: [{ role: 'system · skill catalog (on-demand)', text: lines.join('\n') }],
    });
  }

  function stepSkillsGet(R, st) {
    const c = skillStep(R, st, 'skills-get');
    if (!c) return;
    const uri = skillEntry(R, c.name).uri;
    const r = refreshSkill(R, c.srv, c.wire, uri);
    if (r.error) { c.fail(r.error); return; }
    emit(R, { type: 'skills-get', ok: true, skill: c.name, uri, files: r.entry.resources === 'dynamic' ? 'dynamic' : r.entry.resources.length, revoked: r.revoked, wire: c.wire, reqs: R.def.skills[c.name].implements || [], parts: [] });
  }

  function stepSkillFile(R, st) {
    const c = skillStep(R, st, 'skill-file');
    if (!c) return;
    const retained = R.skillRetained[skillEntry(R, c.name).uri];
    if (!retained) { c.fail(`${c.name} is not retained: load it (or skills/get) before reading its files`); return; }
    const root = retained.uri.replace(/\/SKILL\.md$/, '');
    const uri = `${root}/${st.path}`;
    const base = { type: 'skill-file', skill: c.name, path: st.path, uri, wire: c.wire, reqs: R.def.skills[c.name].implements || [] };
    if (retained.resources !== 'dynamic' && !retained.resources.some((r) => r.uri === uri)) {
      emit(R, { ...base, ok: false, rejected: 'not-in-manifest', warn: `${st.path} is not in the retained manifest of ${c.name}; the host does not read it.`, parts: [] });
      return;
    }
    R.skillTamper = st.serverBytes !== undefined ? { [uri]: st.serverBytes } : null;
    const res = skillRpc(R, c.srv, c.wire, 'resources/read', { uri });
    R.skillTamper = null;
    if (res.error) { c.fail(`resources/read failed (${res.error.code}): ${res.error.message}`); return; }
    const text = res.result.contents[0].text;
    const v = verifySkillBytes(retained, uri, text);
    if (!v.ok) {
      const r = refreshSkill(R, c.srv, c.wire, retained.uri);
      emit(R, { ...base, ok: false, rejected: 'verification', refreshed: true, revoked: !!r.revoked, warn: `Verification failed (${v.reason}); the content is not used and the entry was refreshed${r.revoked ? '; the approval is revoked' : ''}.`, parts: [] });
      return;
    }
    emit(R, { ...base, ok: true, verified: !v.dynamic, ...(v.dynamic ? { warn: 'Dynamic skill: there is no manifest digest to verify this file against.' } : {}),
      parts: [{ role: `user · tool_result (skill /${R.def.server}:${c.name}, ${st.path})`, text }] });
  }

  function stepSkillDir(R, st) {
    const c = skillStep(R, st, 'skill-dir');
    if (!c) return;
    const declared = (((c.srv.capabilities.extensions || {})[SKILLS_EXT]) || {}).directoryRead === true;
    const root = skillEntry(R, c.name).uri.replace(/\/SKILL\.md$/, '');
    const uri = st.path ? `${root}/${st.path}` : root;
    const base = { type: 'skill-dir', skill: c.name, path: st.path || '', uri, reqs: R.def.skills[c.name].implements || [] };
    if (!declared) {
      emit(R, { ...base, ok: false, rejected: 'not-declared', warn: `${R.def.server} does not declare directoryRead; the client does not call resources/directory/read.`, parts: [] });
      return;
    }
    const res = skillRpc(R, c.srv, c.wire, 'resources/directory/read', { uri });
    if (res.error) { c.fail(`resources/directory/read failed (${res.error.code}): ${res.error.message}`); return; }
    emit(R, { ...base, ok: true, entries: res.result.resources.map((x) => x.name), wire: c.wire,
      warn: 'A live directory listing does not extend the retained manifest: files outside it stay unreadable until the entry is refreshed and approved again.',
      parts: [{ role: `user · tool_result (skill /${R.def.server}:${c.name}, directory)`, text: res.result.resources.map((x) => `${x.name}${x.mimeType === 'inode/directory' ? '/' : ''}`).join('\n') }] });
  }

  function stepSkillApprove(R, st) {
    const c = skillStep(R, st, 'skill-approval');
    if (!c) return;
    const sk = R.def.skills[c.name];
    const uri = skillEntry(R, c.name).uri;
    let entry = R.skillRetained[uri];
    if (!entry) { const r = refreshSkill(R, c.srv, c.wire, uri); if (r.error) { c.fail(r.error); return; } entry = r.entry; }
    const key = manifestKey(entry);
    if (key === null) {
      emit(R, { type: 'skill-approval', skill: c.name, uri, ok: true, bound: false, wire: c.wire, reqs: sk.implements || [],
        user: `Approve /${R.def.server}:${c.name}? Its files are generated (dynamic): the approval covers this load only.`,
        warn: 'A dynamic skill has no manifest, so the approval cannot be persisted; it does not cover future content.', parts: [] });
      return;
    }
    R.skillApproved[uri] = key;
    const root = entry.uri.replace(/\/SKILL\.md$/, '/');
    emit(R, { type: 'skill-approval', skill: c.name, uri, ok: true, bound: true, manifest: entry.resources.map((r) => ({ uri: r.uri, digest: r.digest, size: r.size })), wire: c.wire, reqs: sk.implements || [],
      user: `Approve /${R.def.server}:${c.name}? Bound to ${entry.resources.length} file${entry.resources.length === 1 ? '' : 's'}: ${entry.resources.map((r) => r.uri.replace(root, '')).join(', ')}`,
      parts: [] });
  }

  function stepSkillEdit(R, st) {
    const name = resolveSkill(R, st.skill);
    if (!name) { emit(R, { type: 'skill-edit', skill: st.skill, error: `unknown skill: ${st.skill}`, reqs: [], parts: [] }); return; }
    R.skillEdits[name] = { ...(R.skillEdits[name] || {}), [st.path]: st.text === undefined ? null : st.text };
    emit(R, { type: 'skill-edit', skill: name, path: st.path, removed: st.text == null, ok: true, reqs: [], parts: [] });
  }

  // loadSkill with a protocol: skills/get when the host holds no entry, the approval check, then
  // resources/read of SKILL.md, verified against the entry and its frontmatter, then injection.
  function loadSkillVerified(R, st, name, sup, warn) {
    const c = skillStep(R, st, 'skill');
    if (!c) return;
    const sk = R.def.skills[name];
    const uri = skillEntry(R, name).uri;
    const base = { type: 'skill', skill: name, summary: sk.summary || '', reqs: sk.implements || [], uri, wire: c.wire };
    const stop = (extra) => emit(R, caveat(R, { ...base, loaded: false, warn: joinWarn(warn, extra.warn), approval: extra.approval, parts: [] }, sup));
    let entry = R.skillRetained[uri];
    if (!entry) {
      const r = refreshSkill(R, c.srv, c.wire, uri);
      if (r.error) { c.fail(r.error); return; }
      entry = r.entry;
      if (r.revoked) { stop({ approval: 'revoked', warn: `The manifest of ${name} changed since it was approved; the approval is revoked and the skill is not loaded.` }); return; }
    }
    if (st.approval === 'required' && approvalMark(R, entry) !== 'bound') {
      stop({ approval: approvalMark(R, entry), warn: `${name} needs an approval bound to its manifest before it loads.` });
      return;
    }
    const res = skillRpc(R, c.srv, c.wire, 'resources/read', { uri });
    if (res.error) { c.fail(`resources/read failed (${res.error.code}): ${res.error.message}`); return; }
    const text = res.result.contents[0].text;
    const v = verifySkillBytes(entry, uri, text);
    if (!v.ok) {
      const r = refreshSkill(R, c.srv, c.wire, uri);
      stop({ approval: r.revoked ? 'revoked' : approvalMark(R, R.skillRetained[uri] || entry),
        warn: `Verification failed (${v.reason}); SKILL.md is not loaded and the entry was refreshed${r.revoked ? '; the approval is revoked until the new manifest is approved' : ''}.` });
      return;
    }
    if (skillStrict(sk)) {
      const fm = parseFrontmatter(text);
      const drift = fm ? Object.keys(fm).filter((k) => k in entry.frontmatter && String(entry.frontmatter[k]) !== fm[k]) : [];
      if (!fm) { stop({ approval: approvalMark(R, entry), warn: 'SKILL.md has no YAML frontmatter; the skill is not loaded.' }); return; }
      if (drift.length) { stop({ approval: approvalMark(R, entry), warn: `SKILL.md frontmatter disagrees with the entry (${drift.join(', ')}); the skill is not loaded.` }); return; }
    }
    emit(R, caveat(R, {
      ...base, loaded: true, verified: !v.dynamic, approval: approvalMark(R, entry),
      warn: joinWarn(warn, v.dynamic ? 'Dynamic skill: no manifest digest verified the content, and a persisted approval would not cover future content.' : null),
      parts: [{ role: `system · skill /${R.def.server}:${name}`, text }],
    }, sup));
  }

  const steps = {
    // env = the environment variables the harness is launched with
    // mcp = connect opts: the client connects to the server (server/discover or initialize) before
    // the tool definitions load; omitted, the sim does not model the protocol layer.
    start: (session, opts = {}) => ({ kind: 'start', session, agent: opts.agent || session, env: opts.env || {}, ...(opts.mcp ? { mcp: opts.mcp } : {}) }),
    // MCP stateless core: (re)connect mid-session, e.g. after /mcp reconnect or a server upgrade.
    connect: (opts = {}) => ({ kind: 'connect', opts }),
    // MCP tools/list: the client (re)lists the server's tools; opts = { transport: 'stdio' | 'http' }
    listTools: (opts = {}) => ({ kind: 'list-tools', opts }),
    // MCP prompts/list: the harness lists the server's prompts (the slash-command menu); opts = { cursor? }
    listPrompts: (opts = {}) => ({ kind: 'list-prompts', opts }),
    user: (text) => ({ kind: 'user', text }),
    call: (tool, args = {}) => ({ kind: 'call', tool, args }),
    // REST API call: rest('GET /api/articles', req) or rest('GET', '/api/articles', req)
    // An actor ({ actor: 'runner' } as the last argument) is a non-agent caller (a service): its call runs as the
    // principal that actor signed in with, and stays out of the agent's terminal and context.
    rest: (a, b, c, d) => (typeof b === 'string'
      ? { kind: 'rest', endpoint: `${String(a).toUpperCase()} ${b}`, req: c || {}, ...(d && d.actor ? { actor: d.actor } : {}) }
      : { kind: 'rest', endpoint: a, req: b || {}, ...(c && c.actor ? { actor: c.actor } : {}) }),
    say: (text) => ({ kind: 'say', text }),
    stop: () => ({ kind: 'stop' }),
    // meanwhile(label, (w) => ...): the outside world acts; w.call(tool, args, agent, { session? }) calls a tool as that agent, session defaulting to the agent
    meanwhile: (label, fn) => ({ kind: 'meanwhile', label, fn }),
    // A coordinator and its workers: the coordinator (this session's agent) starts workers, each with a context of its own. A worker's calls
    // go to the same server and stay out of the coordinator's context; only its report enters it. workerCall's args may be a
    // function (the worker's last result, state) => args. A worker that has reported is idle until messageWorker.
    startWorker: (worker, prompt) => ({ kind: 'worker', what: 'start', worker, text: prompt }),
    workerCall: (worker, tool, args = {}) => ({ kind: 'worker', what: 'call', worker, tool, args }),
    workerReport: (worker, text) => ({ kind: 'worker', what: 'report', worker, text }),
    messageWorker: (worker, text) => ({ kind: 'worker', what: 'message', worker, text }),
    // The worker is gone without a report. A new session (start) loses all of them too.
    loseWorker: (worker) => ({ kind: 'worker', what: 'lost', worker }),
    note: (text) => ({ kind: 'note', text }),
    // fn(state, lastResult, lastToolEvent, lastHookEvent, lastPushEvent, lastConnectEvent, last) -> true when the requirement holds here.
    // last = { listTools, listPrompts, subscription, resource, prompt, completion, transport, auth, task, skill,
    // removed }: the latest event of
    // each of those MCP step families (null until one runs); last.auth is the latest authorize step's auth
    // event, last.task the latest task step's event (taskProgress/taskInput/taskComplete/taskFail/taskCancel),
    // last.skill the latest skills event (loadSkill, skillsList, skillsGet, skillFile, skillDir, skillApprove, skillEdit),
    // last.worker the latest worker step (startWorker, workerCall, workerReport, messageWorker, loseWorker),
    // last.listPrompts the latest prompts/list, last.completion the latest complete step, last.removed the latest removed step.
    expect: (req, label, fn) => ({ kind: 'expect', req, label, fn }),
    // MCP Events / Channels (SEP-3415)
    subscribe: (event, filter = {}) => ({ kind: 'subscribe', event, filter }),
    // events/list and events/poll: every push() is also appended to the one event log; a poll reads it by cursor
    eventsList: () => ({ kind: 'events-list' }),
    eventsPoll: (event, opts = {}) => ({ kind: 'events-poll', event, opts }),
    // events/stream (push delivery): opens a stream on the listen registry; a later push() of that event is delivered
    // on it as notifications/events/event. opts: { cursor?, heartbeatMs?, heartbeat?: true, name? }; close it with endListen
    eventsStream: (event, opts = {}) => ({ kind: 'events-stream', event, opts }),
    // MCP core subscriptions (subscriptions/listen, 2026-07-28); distinct from the Events extension above
    listen: (filter = {}, opts = {}) => ({ kind: 'listen', filter, opts }),
    listChanged: (what, opts = {}) => ({ kind: 'list-changed', what, opts }),
    resourceUpdated: (uri, opts = {}) => ({ kind: 'resource-updated', uri, opts }),
    endListen: (key, how = 'cancel') => ({ kind: 'end-listen', key, how }),
    push: (event, payload = {}) => ({ kind: 'push', event, payload }),
    // The agent starts something in the background that hears a server event and wakes its idle session.
    // The default, via 'command', is the waiter: a command that blocks until the event, prints it and exits. The same
    // step plays under every harness (examples/wake). Others: 'monitor' | 'hook' (claude-code), 'run_command' | 'tool'
    // (antigravity). opts: { via?, command, filter?: (payload) => boolean, tool?, args?, endpoint?, name?, waitMs? }.
    // A later push() of the same event completes the watcher (one-shot; start another to keep watching).
    backgroundWatch: (event, opts = {}) => ({ kind: 'background-watch', event, opts }),
    // The watcher for an event dies without hearing anything (killed, its session closed, a harness limit). Nobody
    // tells the agent; the server can tell by the missing heartbeat (ctx.waiting(event) turns false).
    dropWaiter: (event) => ({ kind: 'drop-watcher', event }),
    // Skills over MCP (io.modelcontextprotocol/skills)
    loadSkill: (skill, opts = {}) => ({ kind: 'load-skill', skill, ...opts }),
    skillsList: () => ({ kind: 'skills-list' }),
    skillsGet: (skill) => ({ kind: 'skills-get', skill }),
    skillFile: (skill, path, opts = {}) => ({ kind: 'skill-file', skill, path, ...opts }),
    skillDir: (skill, path = '') => ({ kind: 'skill-dir', skill, path }),
    skillApprove: (skill) => ({ kind: 'skill-approve', skill }),
    skillEdit: (skill, path, text = null) => ({ kind: 'skill-edit', skill, path, text }),
    // MCP Tasks (SEP-2663)
    // The server finishes the task; the client learns it on its next tasks/get (result: value or (state, ctx) => value).
    taskComplete: (taskId, result) => ({ kind: 'task-complete', taskId, result }),
    // The task stays working with a new statusMessage (the progress a client may show).
    taskProgress: (taskId, statusMessage) => ({ kind: 'task-progress', taskId, statusMessage }),
    // The task moves to input_required with one elicitation (request as for elicit); the client
    // asks the user and answers with tasks/update { inputResponses: { [key]: answer } }.
    taskInput: (taskId, request, answer, key = 'input') => ({ kind: 'task-input', taskId, request, answer, key }),
    // The task fails with a JSON-RPC error { code, message, data? } (never for a tool's isError result).
    taskFail: (taskId, error) => ({ kind: 'task-failed', taskId, error }),
    // The client sends tasks/cancel. Cooperative: outcome is what the server does ('cancelled', or
    // 'working' when it carries on); by is who stopped it ('user' or 'agent').
    taskCancel: (taskId, opts = {}) => ({ kind: 'task-cancel', taskId, by: opts.by || 'user', outcome: opts.outcome || 'cancelled' }),
    // MCP elicitation (MRTR inputRequests): the tool call asks the user mid-call; answer is the user's reply
    elicit: (tool, args, request, answer) => ({ kind: 'elicit', tool, args: args || {}, request, answer }),
    // MCP resources: the user's picker (list), a read by the user or the agent, subscriptions/listen
    // for resource notifications, and the server's notification
    listResources: (opts = {}) => ({ kind: 'list-resources', templates: !!opts.templates, ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}) }),
    readResource: (uri, opts = {}) => ({ kind: 'read-resource', uri, by: opts.by || 'user', ...(opts.answer ? { answer: opts.answer } : {}) }),
    watchResources: (opts = {}) => ({ kind: 'watch-resources', uris: opts.uris || [], list: !!opts.list, ...(opts.name ? { name: opts.name } : {}) }),
    resourceNotify: (what, uri) => ({ kind: 'resource-notify', what, uri }),
    // MCP prompts: the USER invokes a server prompt (a slash command); prompts/get fills the
    // conversation. args = { name: 'string value' } or a function (last, state) => args.
    // A prompt whose get() answers ctx.inputRequired runs the MRTR rounds: answers scripts the
    // client's side exactly as in mrtr (one inputResponses map per round, or a function; a missing
    // round means the client stops), and opts.capabilities stands in for a connection's.
    prompt: (name, args, answers, opts) => ({ kind: 'prompt', prompt: name, args: args || {}, ...(answers !== undefined ? { answers } : {}), ...(opts ? { opts } : {}) }),
    // MCP completion: the user types in a prompt / resource-template argument and the harness asks
    // completion/complete. ref = { type: 'ref/prompt', name } | { type: 'ref/resource', uri } (a prompt
    // name string is shorthand); opts.context = { arguments } the already-filled arguments.
    complete: (ref, argument, value, opts = {}) => ({ kind: 'complete', ref, argument, value: value === undefined ? '' : value, ...(opts.context ? { context: opts.context } : {}) }),
    // MCP transports: one request over stdio, Streamable HTTP or the deprecated HTTP+SSE
    transport: (transport, opts = {}) => ({ kind: 'transport', transport, opts }),
    // Multi round-trip request (MRTR, 2026-07-28): the agent calls a tool whose server may answer
    // input_required (ctx.inputRequired) any number of times. answers scripts the CLIENT's side:
    // one inputResponses map per round, or (inputRequests, round, state, requestState) => map.
    // A null / missing round means the client stops retrying. opts.capabilities stands in for the
    // client's declared capabilities when the sim does not model a connection.
    mrtr: (tool, args, answers, opts = {}) => ({ kind: 'mrtr', tool, args: args || {}, answers: answers || [], opts }),
    // MCP progress and cancellation (2026-07-28): a call that opts in with _meta.progressToken, the tool
    // reports through ctx.progress(n, { total, message, afterMs }), and the user may interrupt it.
    //   opts = { token?: string|integer|null (null = client does not opt in), inFlight?: [tokens of other active requests],
    //            transport?: 'stdio'|'http', cancelAfter?: N (user interrupts as the Nth notification arrives),
    //            reason?: 'text', idleMs?, maxMs?, resetOnProgress?: true,
    //            minIntervalMs?: N (server throttles progress closer than N ms; the final one always goes), floodPerSecond?: N
    //            (flag a server that sends more than N per 1000 ms unthrottled), concurrent?: [{ token, tool?, args? }] (other
    //            requests in flight, each streaming under its own token), race?: 'result-first'|'cancel-first' (the response and
    //            notifications/cancelled cross) }
    progressCall: (tool, args, opts) => ({ kind: 'progress-call', tool, args: args || {}, opts: opts || {} }),
    // Deprecated logging (2026-07-28): a tools/call whose tool logs through ctx.log(level, data, logger?).
    // The server sends notifications/message only when the request carried _meta
    // io.modelcontextprotocol/logLevel; the user may see the lines, the agent sees only the result.
    //   opts = { logLevel?: 'debug'..'emergency' (omitted = the request does not opt in),
    //            setLevel?: 'level' (a logging/setLevel request first: it works on a legacy connection,
    //                       and is removed, -32601, on a modern one), implements?: [IDs] }
    logCall: (tool, args, opts) => ({ kind: 'log-call', tool, args: args || {}, opts: opts || {} }),
    // A request or notification 2026-07-28 REMOVED (ping, logging/setLevel, notifications/roots/list_changed,
    // initialize, resources/subscribe, resources/unsubscribe): a modern server rejects it with -32601
    // (initialize: -32022), a legacy one still serves it. opts = { params?, implements?: [IDs] that depend
    // on it, expectRejected?: true (a demonstration of the rejection, not a requirement relying on it) }.
    removed: (method, opts) => ({ kind: 'removed', method, opts: opts || {} }),
    // MCP authorization (HTTP transports only): the 401 / consent / token flow, or a 403 insufficient_scope step-up
    authorize: (opts) => ({ kind: 'authorize', opts: opts || {} }),
    // MCP Apps (io.modelcontextprotocol/ui): the tool's result renders as an app in the host.
    // interactions: what the app does over postMessage, in order:
    //   { call: 'tool', args? }  tools/call from the app   { context: 'text' }  ui/update-model-context
    //   { message: 'text' }      ui/message                  { openLink: 'https://...' }  ui/open-link
    //   { displayMode: 'inline'|'fullscreen'|'pip' }  ui/request-display-mode (tool.ui.displayModes = the app's
    //   availableDisplayModes, def.uiHost.availableDisplayModes = the host's)   { teardown: 'reason', fail?: 'msg' }  ui/resource-teardown
    //   { displayMode: 'inline'|'fullscreen'|'pip' }  ui/request-display-mode (tool.ui.displayModes = the app's
    //   availableDisplayModes, def.uiHost.availableDisplayModes = the host's)   { teardown: 'reason', fail?: 'msg' }  ui/resource-teardown
    app: (tool, args, interactions = []) => ({ kind: 'app', tool, args: args || {}, interactions }),
    // Reusable flow link / loop back to an existing scene (avoids copy-pasting already-approved flows)
    goto: (target, label) => ({ kind: 'goto', target, label: label || null }),
  };
  // opts.expectViolation: a requirement id (or an array of them) whose invariant this scene is meant
  // to break. The scene's own steps then pass only when that invariant goes red in them.
  // opts.needs: what must be in place around a real agent before it can be given this scene (files, a repository...),
  // { 'short-name': 'what it is, in plain words' }, or 'none'. Children inherit it. The replay does not read it.
  // opts.kind: 'negative' marks a negative test: something that must not happen is refused (not the owner, a taken id).
  // The replay proves it; a test ending there is never given to an agent, since a good one would not attempt it.
  const needsShape = (needs, where) => {
    if (needs === undefined || needs === 'none') return needs;
    const ok = needs && typeof needs === 'object' && !Array.isArray(needs) && Object.keys(needs).length && Object.values(needs).every((x) => typeof x === 'string' && x.trim());
    if (!ok) throw new Error(`${where}: needs is { 'short-name': 'what it is' }, or 'none'`);
    return needs;
  };
  const kindShape = (kind, where) => {
    if (kind !== 'positive' && kind !== 'negative') throw new Error(`${where}: kind is 'positive' or 'negative'`);
    return kind;
  };
  const scene = (title, own, children = [], opts = {}) => ({
    title, steps: own, children,
    ...(opts.expectViolation === undefined ? {} : { expectViolation: [].concat(opts.expectViolation) }),
    ...(opts.needs === undefined ? {} : { needs: needsShape(opts.needs, `scene "${title}"`) }),
    ...(opts.kind === undefined ? {} : { kind: kindShape(opts.kind, `scene "${title}"`) }),
  });

  // act(title, scenes): a heading for a run of root scenes inside a world (a persona, a kind of scenario).
  // The world is the setting and can repeat across acts; an act only groups, it changes no state:
  //   scenes: { 'Night': [...act('Worker', [scene(...), scene(...)]), ...act('Ops', [scene(...)])] }
  // act(title, scenes, { needs }) says what all of them need; so does `needs` on the sim, for every scene in it.
  const act = (title, scenes, opts = {}) => {
    const needs = needsShape(opts.needs, `act "${title}"`);
    for (const sc of scenes) { sc.act = String(title); if (needs !== undefined) sc.actNeeds = needs; }
    return scenes;
  };

  // Flattens the scene tree. A node's scenario is its chain of ancestors plus itself.
  function nodes(def) {
    const out = [];
    for (const [world, roots] of Object.entries(def.scenes)) {
      const walk = (sc, parent) => {
        const n = { id: `n${out.length}`, title: sc.title, world, depth: parent ? parent.depth + 1 : 0, parent, own: sc.steps, leaf: !sc.children.length, src: sc, act: parent ? parent.act : (sc.act || null) };
        n.chain = parent ? [...parent.chain, n] : [n];
        n.pathKey = `${world}::${n.chain.map((c) => c.title).join(' > ')}`;
        out.push(n);
        sc.children.forEach((c) => walk(c, n));
      };
      roots.flat().forEach((r) => walk(r, null));
    }
    return out;
  }

  // What a scene needs before an agent can be given it, outermost first. specified is false when nobody has said:
  // that is not the same as needing nothing, which is written as 'none'.
  function needsOf(def, node) {
    const levels = [
      { from: null, needs: needsShape(def.needs, 'the sim') },
      { from: node.act, needs: node.chain[0].src.actNeeds },
      ...node.chain.map((n) => ({ from: n.title, own: n === node, needs: n.src.needs })),
    ].filter((l) => l.needs !== undefined);
    const list = [];
    for (const { from, own, needs } of levels) {
      if (needs === 'none') continue;
      for (const [name, text] of Object.entries(needs)) {
        const same = list.find((x) => x.name === name);
        if (same && same.text !== text) throw new Error(`"${name}" means two things in ${node.pathKey}: "${same.text}" and "${text}"`);
        if (!same) list.push({ name, text, from, own: Boolean(own) });
      }
    }
    return { specified: levels.length > 0, list };
  }

  function emit(R, ev) {
    ev.parts = ev.parts || [];
    ev.tokens = ev.parts.reduce((n, p) => n + tok(p.text), 0);
    ev.step = R.step;
    ev.live = R.live;
    R.events.push(ev);
    if (/^skill/.test(ev.type)) R.lastSkill = ev;
    return ev;
  }

  function ctxOf(R, session, agent) {
    return { session, agent, principal: principalOf(R, session), env: (session === R.session && R.env) || {}, now: new Date(R.clock).toISOString(), inputRequired, log: () => false,
      // What a server learns from a waiter's heartbeat: is anything waiting for this event (or for any)?
      waiting: (event) => R.watchers.some((w) => w.open && (!event || w.event === event)) };
  }

  // ---- caller principal (#11269) --------------------------------------------------------------
  //
  // A granted authorize() binds its session to a principal { subject, issuer, scopes, claims }; server
  // elements read it as ctx.principal. The sim declares which identity the IdP returns on the step:
  // authorize({ ..., principal: { subject, scopes?, claims? }, session?: 'name' }) (scopes default to the granted
  // scope, issuer to the token's). A server declares auth with def.mcp.auth = { issuer?, server? }; with it
  // absent every caller is the default local principal (every scope). With it declared, a session holding no
  // token has ctx.principal null, and an element that requires auth (tool/rest auth: true, scopes: [...], or an
  // authorize(state, args, ctx) hook that returns a deny reason) is answered 401 (no token), or 403
  // insufficient_scope (scopes missing) or 403 with the deny reason, without a login tool in the sim.
  const LOCAL_PRINCIPAL = { subject: 'local', issuer: 'local', scopes: ['*'], claims: {} };
  const serverAuth = (def) => !!(def.mcp && def.mcp.auth);
  function principalOf(R, session) {
    const p = R.principals && R.principals[session];
    if (p) return p;
    return serverAuth(R.def) ? null : JSON.parse(JSON.stringify(LOCAL_PRINCIPAL));
  }
  function bindPrincipal(R, o, issuer, scope) {
    const given = o.principal || null;
    const granted = String(scope || '').split(/\s+/).filter(Boolean);
    const p = {
      subject: (given && given.subject) || 'unknown',
      issuer: (given && given.issuer) || issuer,
      scopes: given && Array.isArray(given.scopes) ? [...given.scopes] : granted,
      claims: given && given.claims ? JSON.parse(JSON.stringify(given.claims)) : {},
    };
    R.principals[o.session || o.actor || R.session] = p;
    return given ? p : null;
  }
  const requiresAuth = (el) => !!el && (el.auth === true || el.auth === 'required' || (Array.isArray(el.scopes) && el.scopes.length > 0) || typeof el.authorize === 'function');
  function authGuard(R, el, ctx, args, label) {
    if (!requiresAuth(el) || !serverAuth(R.def)) return null;
    const cfg = R.def.mcp.auth === true ? {} : R.def.mcp.auth;
    const origin = cfg.server || `https://${R.def.server}.example`;
    const prm = `resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
    const p = ctx.principal;
    const need = Array.isArray(el.scopes) ? el.scopes : [];
    if (!p) return { status: 401, error: `401 Unauthorized: ${label} needs a signed-in caller`, challenge: { status: 401, 'WWW-Authenticate': `Bearer ${prm}${need.length ? ` scope="${need.join(' ')}"` : ''}` } };
    const missing = need.filter((s) => !p.scopes.includes('*') && !p.scopes.includes(s));
    if (missing.length) return { status: 403, error: `403 Forbidden: insufficient_scope (${label} needs ${need.join(' ')}; ${p.subject} holds ${p.scopes.join(' ') || 'none'})`, challenge: { status: 403, 'WWW-Authenticate': `Bearer error="insufficient_scope" scope="${need.join(' ')}" ${prm}` } };
    if (typeof el.authorize === 'function') {
      const why = el.authorize(R.state, args, ctx);
      if (why) return { status: 403, error: `403 Forbidden: ${typeof why === 'string' ? why : 'denied'}`, challenge: { status: 403, 'WWW-Authenticate': `Bearer error="insufficient_scope" ${prm}` } };
    }
    return null;
  }
  const challengeWarn = (c) => (c.status === 401 ? 'The server answered 401: the caller has no token, so the client must sign in (an authorize step) and retry.' : 'The server answered 403: the token lacks what this element needs, so the client asks for more access (a step-up authorize) or the call is refused.');

  function parseRestEndpoint(key, ep = {}) {
    const m = String(key).match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i);
    const method = String(ep.method || (m ? m[1] : 'GET')).toUpperCase();
    const path = String(ep.path || (m ? m[2] : key));
    const endpoint = `${method} ${path}`;
    const auth = ep.auth === true ? 'required' : ep.auth === false ? 'none' : (ep.auth || null);
    let example = ep.example;
    if (example === undefined) {
      example = {};
      if (ep.params !== undefined) example.params = ep.params;
      if (ep.query !== undefined) example.query = ep.query;
      if (ep.body !== undefined) example.body = ep.body;
    }
    const status = typeof ep.status === 'number' ? ep.status : (method === 'POST' ? 201 : 200);
    return { key, method, path, endpoint, auth, example, status };
  }

  function findRestEndpoint(def, target) {
    const rest = def.rest || {};
    if (Object.prototype.hasOwnProperty.call(rest, target)) {
      return { ep: rest[target], parsed: parseRestEndpoint(target, rest[target]) };
    }
    const normTarget = String(target || '').trim().replace(/^(get|post|put|patch|delete|head|options)\s+/i, (m) => m.toUpperCase());
    for (const [k, ep] of Object.entries(rest)) {
      const parsed = parseRestEndpoint(k, ep);
      if (parsed.endpoint === normTarget) return { ep, parsed };
    }
    return null;
  }

  function callRest(R, target, req, ctx) {
    const found = findRestEndpoint(R.def, target);
    if (!found) return { error: `unknown REST endpoint: ${target}`, status: 404, parsed: parseRestEndpoint(target) };
    const { ep, parsed } = found;
    const denied = authGuard(R, ep, ctx || {}, req, parsed.endpoint);
    if (denied) return { error: denied.error, status: denied.status, challenge: denied.challenge, parsed };
    if (typeof ep.run !== 'function') {
      const res = ep.response !== undefined ? JSON.parse(JSON.stringify(ep.response)) : null;
      return { result: res, status: parsed.status, parsed };
    }
    try {
      const copy = req ? JSON.parse(JSON.stringify(req)) : {};
      return { result: ep.run(R.state, copy, ctx), status: parsed.status, parsed };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const m = msg.match(/^([45]\d\d)\b/);
      const code = (e && typeof e.status === 'number') ? e.status : (m ? Number(m[1]) : 500);
      return { error: msg, status: code, parsed };
    }
  }

  function callTool(R, tool, args, ctx) {
    const t = R.def.tools[tool];
    if (!t) return { error: `unknown tool: ${tool}` };
    const denied = authGuard(R, t, ctx || {}, args, `tool ${tool}`);
    if (denied) return { error: denied.error, challenge: denied.challenge };
    try {
      // Scene args are literals shared by every replay; hand the tool its own JSON copy (#11025).
      return { result: t.run(R.state, args ? JSON.parse(JSON.stringify(args)) : {}, ctx) };
    } catch (e) {
      return e && e.rpc ? { error: e.message, rpc: e.rpc } : { error: e.message };
    }
  }

  function fireHook(R, event) {
    const h = R.def.hooks && R.def.hooks[event];
    if (!h) return { continues: false };
    const out = (typeof h === 'function' ? h : h.run)(R.state, ctxOf(R, R.session, R.agent)) || {};
    const m = R.h.hook(event, out, { async: !!h.async, http: !!h.http, selection: R.sel });
    const sups = [];
    let extra = null;
    if (h.async) {
      const s = R.sup('hooks.async');
      sups.push(s);
      if (s.unmet.length && s.status === 'no') extra = `${R.h.label} async hooks are unavailable here: ${s.unmet.join('; ')}.`;
    }
    if (h.http) {
      const s = R.sup('hooks.http');
      sups.push(s);
      if (s.status === 'no') extra = joinWarn(extra, `${R.h.label} does not support HTTP hooks${s.unmet.length ? ` here: ${s.unmet.join('; ')}` : ''}.`);
    }
    // Stop additionalContext has a route only where an adapter declares one (claude-code).
    if (event === 'Stop' && out.additionalContext && !m.routed) {
      extra = joinWarn(extra, `${R.h.label} has no documented route for Stop-hook additionalContext; it reaches nobody.`);
    }
    R.lastHook = emit(R, caveat(R, {
      type: 'hook',
      event,
      async: !!h.async,
      user: m.user,
      warn: joinWarn(m.warn, extra),
      raw: out.context || out.block || out.additionalContext || out.show || null,
      reqs: h.implements || [],
      quiet: !m.agent && !m.user && !m.warn,
      parts: m.agent ? [{ role: m.role || (event === 'Stop' ? 'user · hook feedback' : 'system'), text: m.agent }] : [],
    }, ...sups));
    if (m.caveat) R.lastHook.caveats = [...(R.lastHook.caveats || []), m.caveat];
    return m;
  }

  // Elicitation (2026-07-28): form mode takes a flat schema of primitives; secrets belong in URL mode.
  const ELICIT_FORMATS = ['email', 'uri', 'date', 'date-time'];
  const ELICIT_ACTIONS = ['accept', 'decline', 'cancel'];
  const SECRET_NAME = /pass(word|phrase)?|secret|token|api[-_ ]?key|credential|\bpin\b|private[-_ ]?key/i;
  // The host a URL-mode elicitation shows the user; null when the url is not http(s). No URL global in the vm sandbox.
  const urlHost = (u) => { const m = /^https?:\/\/([^\/?#\s]+)/i.exec(String(u || '')); return m ? m[1] : null; };
  function checkElicitRequest(req) {
    const p = [];
    const mode = req.mode || 'form';
    if (mode !== 'form' && mode !== 'url') return [`unknown elicitation mode "${mode}"`];
    if (!req.message) p.push('elicitation has no message');
    if (mode === 'url') {
      if (!urlHost(req.url)) p.push('url mode needs a valid http(s) url');
      if (req.requestedSchema) p.push('url mode carries no requestedSchema');
      return p;
    }
    const sc = req.requestedSchema;
    if (!sc || sc.type !== 'object' || !sc.properties) return p.concat('form mode needs a requestedSchema of type object with properties');
    for (const [k, d] of Object.entries(sc.properties)) {
      if (SECRET_NAME.test(k) || d.format === 'password') p.push(`field "${k}" asks for a secret; form mode must not be used for secrets (use url mode)`);
      if (d.type === 'array') {
        if (!d.items || !(d.items.enum || d.items.anyOf)) p.push(`field "${k}": only multi-select enum arrays are allowed`);
      } else if (!['string', 'number', 'integer', 'boolean'].includes(d.type)) {
        p.push(`field "${k}": type "${d.type}" is not a flat primitive`);
      }
      if (d.format && !ELICIT_FORMATS.includes(d.format)) p.push(`field "${k}": format "${d.format}" is not one of ${ELICIT_FORMATS.join(', ')}`);
    }
    for (const k of sc.required || []) if (!sc.properties[k]) p.push(`required field "${k}" is not in properties`);
    return p;
  }
  function checkElicitAnswer(req, ans) {
    const p = [];
    if (!ans || !ELICIT_ACTIONS.includes(ans.action)) return [`answer action must be one of ${ELICIT_ACTIONS.join(', ')}`];
    if (ans.action !== 'accept') return ans.content ? [`${ans.action} carries no content`] : p;
    if ((req.mode || 'form') === 'url') return ans.content ? ['an accepted url-mode elicitation carries no content'] : p;
    const sc = req.requestedSchema || { properties: {} };
    const c = ans.content || {};
    for (const k of sc.required || []) if (c[k] === undefined) p.push(`accepted content is missing required "${k}"`);
    for (const [k, v] of Object.entries(c)) {
      const d = sc.properties[k];
      if (!d) { p.push(`content field "${k}" is not in the schema`); continue; }
      const ok = d.type === 'string' ? typeof v === 'string' && (!d.enum || d.enum.includes(v))
        : d.type === 'integer' ? Number.isInteger(v) : d.type === 'number' ? typeof v === 'number'
          : d.type === 'boolean' ? typeof v === 'boolean'
            : d.type === 'array' ? Array.isArray(v) && v.every((x) => !(d.items && d.items.enum) || d.items.enum.includes(x)) : true;
      if (!ok) p.push(`content field "${k}" does not fit its schema`);
    }
    return p;
  }

  // ---- MCP transports (2026-07-28): stdio and Streamable HTTP ------------------------------------
  //
  // The transport step plays one request through the wire of a transport and shows what each side
  // sees. The user sees the tool call (and stderr or an HTTP failure); the agent sees only the final
  // tool result; neither sees the framing, the headers or the retries, which are in the event's wire.
  //
  //   transport('http',  { call, args?, response?: 'json'|'sse', progress?: n, dropAfter?: n,
  //                        serverRanBeforeDrop?: bool, headers?: { Name: value|null }, origin?,
  //                        httpMethod?: 'POST', method?: 'rpc/method' })
  //   transport('sse',   {})                      the deprecated HTTP+SSE client's GET to the endpoint
  //   transport('stdio', { call, args?, listen?: bool, interleave?: bool, restart?: bool,
  //                        resubscribe?: false, eof?: bool, stderr?: 'text', pretty?: bool,
  //                        stdoutNoise?: 'text' })
  //
  //   def.mcp.transports = { stdio?: false, http?: false | { endpoint?: '/mcp', origins?: [...] } }
  //   tool.mcpHeaders = { argName: 'HeaderName' }      x-mcp-header: arg mirrored to Mcp-Param-HeaderName
  //
  // headers overrides replace the client's own headers (a null value drops one), so a scene can play
  // a non-conforming client against the server's validation. The default Origin list is loopback only.
  const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
  const HTTP_DEFAULT_ORIGINS = ['http://localhost', 'http://127.0.0.1'];
  const MCP_RPC_METHODS = ['server/discover', 'tools/list', 'tools/call', 'subscriptions/listen'];
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const utf8Bytes = (s) => { const b = unescape(encodeURIComponent(s)); const o = []; for (let i = 0; i < b.length; i++) o.push(b.charCodeAt(i)); return o; };
  function b64encode(s) {
    const b = utf8Bytes(s);
    let o = '';
    for (let i = 0; i < b.length; i += 3) {
      const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
      o += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < b.length ? B64[n & 63] : '=');
    }
    return o;
  }
  function b64decode(s) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4) return null;
    let bin = '';
    for (let i = 0; i < s.length; i += 4) {
      const n = [0, 1, 2, 3].reduce((a, k) => (a << 6) | (s[i + k] === '=' ? 0 : B64.indexOf(s[i + k])), 0);
      bin += String.fromCharCode((n >> 16) & 255);
      if (s[i + 2] !== '=') bin += String.fromCharCode((n >> 8) & 255);
      if (s[i + 3] !== '=') bin += String.fromCharCode(n & 255);
    }
    try { return decodeURIComponent(escape(bin)); } catch (e) { return null; }
  }
  const SENTINEL = /^=\?base64\?(.*)\?=$/;
  // Header value encoding: plain visible ASCII as is; anything else (non-ASCII, control characters,
  // edge whitespace, or a value that looks like the sentinel) as =?base64?...?=.
  function encodeHeaderValue(v) {
    const s = String(v);
    const plain = /^([\x21-\x7E]([\x20-\x7E\t]*[\x21-\x7E])?)?$/.test(s) && !SENTINEL.test(s);
    return plain ? s : `=?base64?${b64encode(s)}?=`;
  }
  // The decoded value of a header, or null when it is a malformed sentinel or has invalid characters.
  function decodeHeaderValue(h) {
    const m = SENTINEL.exec(h);
    if (m) return b64decode(m[1]);
    return /^[\x20-\x7E\t]*$/.test(h) ? h : null;
  }
  const lowerKeys = (h) => { const o = {}; for (const k of Object.keys(h || {})) o[k.toLowerCase()] = h[k]; return o; };
  // x-mcp-header name constraints: a non-empty HTTP token, unique case-insensitively.
  function checkMcpHeaderNames(tool, t) {
    const p = [];
    const seen = {};
    for (const [arg, name] of Object.entries((t && t.mcpHeaders) || {})) {
      if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) p.push(`${tool}: x-mcp-header "${name}" on "${arg}" is not a valid header token`);
      if (seen[String(name).toLowerCase()]) p.push(`${tool}: x-mcp-header "${name}" is not unique`);
      seen[String(name).toLowerCase()] = true;
    }
    return p;
  }
  const httpStatusOf = (code) => (code === MCP_ERRORS.methodNotFound ? 404 : 400);

  // The Streamable HTTP server's validation of one request. Returns { status, headers?, body } for a
  // rejection, or null when the request is accepted and the caller should serve it.
  function httpAdmit(srv, def, req, cfg) {
    const h = lowerKeys(req.headers);
    const bad = (code, message, data) => ({ status: httpStatusOf(code), body: rpcError(req.body && req.body.id, code, message, data) });
    if (req.path !== cfg.endpoint) return { status: 404, body: null, note: 'no MCP endpoint at this path' };
    if (h.origin !== undefined && !cfg.origins.includes(h.origin)) {
      return { status: 403, body: { jsonrpc: '2.0', error: { code: -32600, message: `Origin ${h.origin} is not allowed` } } };
    }
    if (req.httpMethod !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: null };
    const body = req.body;
    if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return { status: 400, body: rpcError(null, -32700, 'Parse error: the body is not a JSON-RPC request') };
    }
    const meta = (body.params || {})._meta || {};
    const pv = h['mcp-protocol-version'];
    if (pv === undefined) return bad(-32020, 'Header mismatch: MCP-Protocol-Version header is missing');
    if (meta[META.protocolVersion] !== undefined && pv !== meta[META.protocolVersion]) {
      return bad(-32020, `Header mismatch: MCP-Protocol-Version header value '${pv}' does not match body value '${meta[META.protocolVersion]}'`);
    }
    if (!srv.modern.includes(pv)) return bad(MCP_ERRORS.unsupportedVersion, 'Unsupported protocol version', { supported: srv.versions, requested: pv });
    if (h['mcp-method'] === undefined) return bad(-32020, 'Header mismatch: Mcp-Method header is missing');
    if (h['mcp-method'] !== body.method) return bad(-32020, `Header mismatch: Mcp-Method header value '${h['mcp-method']}' does not match body value '${body.method}'`);
    if (!MCP_RPC_METHODS.includes(body.method)) return bad(MCP_ERRORS.methodNotFound, `method not found: ${body.method}`);
    if (body.method === 'tools/call') {
      const p = body.params || {};
      if (h['mcp-name'] === undefined) return bad(-32020, 'Header mismatch: Mcp-Name header is missing');
      const name = decodeHeaderValue(h['mcp-name']);
      if (name === null) return bad(-32020, 'Header mismatch: Mcp-Name header has invalid characters');
      if (name !== p.name) return bad(-32020, `Header mismatch: Mcp-Name header value '${name}' does not match body value '${p.name}'`);
      const t = (def.tools || {})[p.name];
      for (const [arg, hn] of Object.entries((t && t.mcpHeaders) || {})) {
        const v = (p.arguments || {})[arg];
        const raw = h[`mcp-param-${hn.toLowerCase()}`];
        if (v === undefined || v === null) continue;
        if (raw === undefined) return bad(-32020, `Header mismatch: Mcp-Param-${hn} header is missing`);
        const got = decodeHeaderValue(raw);
        if (got === null) return bad(-32020, `Header mismatch: Mcp-Param-${hn} header has invalid characters`);
        if (got !== String(v)) return bad(-32020, `Header mismatch: Mcp-Param-${hn} header value '${got}' does not match body value '${v}'`);
      }
    }
    const res = answerRpc(srv, body);
    if (res) return { status: httpStatusOf(res.error.code), body: res };
    return null;
  }

  function transportCfg(R, kind) {
    const t = (R.def.mcp && R.def.mcp.transports) || {};
    if (kind === 'stdio') return t.stdio === false ? null : {};
    const h = t.http;
    if (h === false) return null;
    return { endpoint: (h && h.endpoint) || '/mcp', origins: (h && h.origins) || HTTP_DEFAULT_ORIGINS };
  }

  function runTransport(R, st) {
    R.idle = false;
    const o = st.opts || {};
    const kind = st.transport;
    const srv = (R.conn && R.conn.srv) || serverProtocol(R.def, R.state);
    const problems = [];
    const warns = [];
    const wire = [];
    const sup = R.sup(`TRANSPORT.${kind}`);
    const base = { type: 'transport', transport: kind, tool: o.call || null, args: null, reqs: srv.implements, parts: [], wire };
    const finish = (ev) => {
      if (sup.status === 'no') warns.push(`${R.h.label} does not support the ${kind} transport here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}.`);
      if (kind === 'sse') warns.push('HTTP+SSE is deprecated since 2025-03-26; a 2026-07-28 server exposes one POST endpoint and answers GET with 405.');
      const out = { ...base, ...ev, problems };
      out.warn = joinWarn(...warns, problems.length ? `Transport problems: ${problems.join('; ')}.` : null);
      if (!out.warn) delete out.warn;
      R.lastTool = R.lastTransport = emit(R, caveat(R, out, sup));
    };
    const cfg = transportCfg(R, kind === 'sse' ? 'http' : kind);
    if (!cfg) return finish({ outcome: 'refused', user: `1 MCP server failed to connect · ${R.def.server}: it does not offer ${kind}`, error: `server does not offer ${kind}` });
    if (!srv.modern.length || (R.conn && R.conn.era !== 'modern')) {
      return finish({ outcome: 'refused', user: `${R.def.server}: the transport step models the 2026-07-28 wire`, error: 'no modern (2026-07-28) connection to run the transport over' });
    }
    const cl = (R.conn && R.conn.cl) || clientOf(R, { client: 'modern' });
    const version = (R.conn && R.conn.protocol) || MCP_MODERN;
    if (!R.conn) warns.push('No connect before the transport step; assuming a modern client.');
    const mkReq = (method, params) => ({ jsonrpc: '2.0', id: ++R.rpcId, method, params: { ...params, _meta: { ...requestMeta(cl, version), ...(params._meta || {}) } } });

    // The deprecated HTTP+SSE client opens a GET stream; the single endpoint answers 405.
    if (kind === 'sse') {
      const rq = { httpMethod: 'GET', path: cfg.endpoint, headers: { Accept: 'text/event-stream' }, body: null };
      const rs = httpAdmit(srv, R.def, rq, cfg) || { status: 405 };
      wire.push({ dir: 'client → server', http: `GET ${cfg.endpoint}`, msg: null }, { dir: 'server → client', http: `${rs.status}`, msg: rs.body || null });
      return finish({ outcome: `http ${rs.status}`, user: `1 MCP server failed to connect · ${R.def.server}: an HTTP+SSE client got ${rs.status} (the endpoint takes POST only)`, error: `GET answered ${rs.status}` });
    }

    const tool = o.call;
    const tdef = tool && R.def.tools[tool];
    if (!tdef) return finish({ outcome: 'error', user: `unknown tool: ${tool}`, error: `unknown tool: ${tool}` });
    let args = o.args || {};
    if (typeof args === 'function') args = args(R.last, R.state);
    base.args = args;
    problems.push(...checkMcpHeaderNames(tool, tdef));
    const name = R.h.toolName(R.def.server, tool);
    const toolUse = { role: 'assistant · tool_use', text: JSON.stringify({ name, input: args }) };
    const userLine = (suffix) => `${R.def.server} - ${tool} (MCP)(${Object.entries(args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')})${suffix || ''}`;

    // Serves an admitted tools/call: runs the tool, returns the JSON-RPC response.
    const serve = (req) => {
      const need = tdef.requires || {};
      const lacking = Object.keys(need).filter((k) => !(cl.capabilities || {})[k]);
      if (lacking.length) {
        const requiredCapabilities = {};
        for (const k of lacking) requiredCapabilities[k] = need[k];
        const res = rpcError(req.id, MCP_ERRORS.missingCapability, `Server requires the ${lacking.join(', ')} capability for this request`, { requiredCapabilities });
        return { res, error: `MCP error ${res.error.code}: ${res.error.message}`, http: 400 };
      }
      const r = callTool(R, tool, args, ctxOf(R, R.session, R.agent));
      if (!r.error && tdef.resultKind === 'mcp') {
        // A resultKind 'mcp' tool returns its own CallToolResult; it goes on the wire as is.
        const norm = normalizeCallResult(tdef, r.result);
        for (const x of norm.problems) if (!problems.includes(x)) problems.push(x);
        R.last = norm.result;
        const result = { ...norm.result, resultType: 'complete', _meta: { [META.serverInfo]: srv.serverInfo } };
        return { res: { jsonrpc: '2.0', id: req.id, result }, error: null, result: norm.result, text: norm.text, http: 200 };
      }
      const text = r.error || pretty(r.result === undefined ? null : r.result);
      const result = { content: [{ type: 'text', text }], resultType: 'complete', _meta: { [META.serverInfo]: srv.serverInfo } };
      if (r.error) result.isError = true;
      else R.last = r.result;
      return { res: { jsonrpc: '2.0', id: req.id, result }, error: r.error || null, result: r.result, http: 200 };
    };
    const settle = (served, rpcErr, extra) => {
      const err = (served && served.error) || rpcErr || null;
      const resultText = err ? `Error: ${err}` : served.text !== undefined ? served.text : pretty(served.result === undefined ? null : served.result);
      finish({ ...extra, result: err ? undefined : served.result, error: err, resultText, parts: [toolUse, { role: 'user · tool_result', text: resultText }] });
    };

    if (kind === 'http') {
      const stream = o.response === 'sse' || o.progress > 0 || o.dropAfter !== undefined;
      const send = (attempt) => {
        const params = { name: tool, arguments: args };
        if (stream && o.progress > 0) params._meta = { progressToken: `p${attempt}` };
        const body = mkReq(o.method || 'tools/call', params);
        const headers = {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': version,
          'Mcp-Method': body.method,
        };
        if (body.method === 'tools/call') {
          headers['Mcp-Name'] = encodeHeaderValue(tool);
          for (const [arg, hn] of Object.entries(tdef.mcpHeaders || {})) {
            if (args[arg] !== undefined && args[arg] !== null) headers[`Mcp-Param-${hn}`] = encodeHeaderValue(args[arg]);
          }
        }
        if (o.origin !== undefined) headers.Origin = o.origin;
        for (const [k, v] of Object.entries(o.headers || {})) {
          for (const e of Object.keys(headers)) if (e.toLowerCase() === k.toLowerCase()) delete headers[e];
          if (v !== null) headers[k] = v;
        }
        const rq = { httpMethod: o.httpMethod || 'POST', path: cfg.endpoint, headers, body };
        wire.push({ dir: 'client → server', http: `${rq.httpMethod} ${cfg.endpoint}\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n')}`, msg: body });
        return { body, rejected: httpAdmit(srv, R.def, rq, cfg) };
      };
      let { body, rejected } = send(1);
      if (rejected) {
        wire.push({ dir: 'server → client', http: `${rejected.status}`, msg: rejected.body || null });
        const msg = rejected.body && rejected.body.error ? `MCP error ${rejected.body.error.code}: ${rejected.body.error.message}` : `HTTP ${rejected.status}`;
        return settle(null, msg, { outcome: `http ${rejected.status}`, user: `${userLine()} failed: ${msg}`, httpStatus: rejected.status });
      }
      const total = (stream ? (o.progress || 0) : 0) + 1;
      let retried = false;
      const events = (s) => {
        const evs = [];
        for (let i = 1; i <= (o.progress || 0); i++) evs.push({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: `p${retried ? 2 : 1}`, progress: i, total: o.progress } });
        evs.push(s.res);
        return evs;
      };
      if (stream && o.dropAfter !== undefined && o.dropAfter < total) {
        // The stream breaks before the final response; with no resumability the request is lost.
        const ran = o.serverRanBeforeDrop ? serve(body) : { res: { jsonrpc: '2.0', id: body.id, result: {} } };
        wire.push({ dir: 'server → client', http: `200 text/event-stream (connection drops after ${o.dropAfter} of ${total} event(s))`, msg: events(ran).slice(0, o.dropAfter) });
        wire.push({ dir: 'client', msg: null, note: `no Last-Event-ID resume in 2026-07-28: request id ${body.id} is lost and re-issued as a new request` });
        retried = true;
        ({ body, rejected } = send(2));
        if (o.serverRanBeforeDrop) problems.push(`the tool "${tool}" ran twice (once before the stream broke, once on the re-issued request); a non-idempotent tool repeats its effect`);
      } else if (o.dropAfter !== undefined) problems.push(`dropAfter ${o.dropAfter} is not before the final event (${total}); nothing is dropped`);
      const served = serve(body);
      if (stream) wire.push({ dir: 'server → client', http: '200 text/event-stream\nX-Accel-Buffering: no', msg: events(served) });
      else wire.push({ dir: 'server → client', http: `${served.http} application/json`, msg: served.res });
      return settle(served, null, { outcome: retried ? 'retried' : 'ok', httpStatus: served.http, stream, retried, user: userLine(retried ? ' (stream dropped, request re-issued)' : '') });
    }

    // stdio: one shared channel; lines are single-line JSON; notifications demultiplexed by subscriptionId.
    const line = (dir, msg) => {
      const text = o.pretty && dir === 'server → client' ? JSON.stringify(msg, null, 2) : JSON.stringify(msg);
      if (text.includes('\n') && !problems.some((p) => /newline/.test(p))) problems.push('the server wrote a message containing a newline; stdio frames are one line per message, so the client reads a truncated fragment');
      wire.push({ dir, msg });
    };
    let subId = null;
    const listen = () => {
      const lr = mkReq('subscriptions/listen', { notifications: { toolsListChanged: true } });
      line('client → server', lr);
      subId = lr.id;
      line('server → client', { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { [SUBSCRIPTION_ID]: subId }, notifications: { toolsListChanged: true } } });
    };
    if (o.listen) listen();
    let req = mkReq('tools/call', { name: tool, arguments: args });
    line('client → server', req);
    let restarted = false;
    if (o.restart) {
      wire.push({ dir: 'server', msg: null, note: `process exited unexpectedly; request id ${req.id} is lost (the protocol is stateless)` });
      wire.push({ dir: 'client', msg: null, note: 'restarted the server process' });
      restarted = true;
      // The restarted process holds none of the subscriptions opened by earlier listen steps either.
      const lost = openListens(R);
      lost.forEach((l) => { l.open = false; });
      if (lost.length) warns.push(`The restart ended ${lost.length} open subscription(s) (${lost.map((l) => l.name).join(', ')}); the client MUST re-send subscriptions/listen.`);
      if (o.listen) {
        if (o.resubscribe === false) problems.push('the client did not re-send subscriptions/listen after the restart; the server holds no subscription state, so list-changed notifications are silently lost');
        else listen();
      }
      req = mkReq('tools/call', { name: tool, arguments: args });
      line('client → server', req);
    }
    const res = answerRpc(srv, req);
    const served = res ? null : serve(req);
    if (o.interleave && subId !== null) {
      line('server → client', { jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { [SUBSCRIPTION_ID]: subId } } });
    }
    if (o.stderr) wire.push({ dir: 'server stderr', msg: null, note: o.stderr });
    if (o.stdoutNoise) {
      problems.push(`the server wrote non-MCP text to stdout ("${o.stdoutNoise}"); stdout carries only MCP messages, logs go to stderr`);
      wire.push({ dir: 'server → client', msg: null, note: `stdout: ${o.stdoutNoise}` });
    }
    line('server → client', res || served.res);
    if (o.eof) {
      wire.push({ dir: 'client', msg: null, note: 'closed the server\'s stdin' });
      wire.push({ dir: 'server', msg: null, note: 'read EOF on stdin; exited with status 0' });
    }
    const rpcErr = res ? `MCP error ${res.error.code}: ${res.error.message}` : null;
    return settle(served, rpcErr, { outcome: restarted ? 'restarted' : 'ok', stderr: o.stderr || null, subscriptionId: subId, restarted, user: userLine(restarted ? ' (server restarted, request retried)' : '') });
  }

  // MCP prompts (2026-07-28). def.prompts = { name: { implements, title?, description?,
  // arguments?: [{ name, description?, required? }], icons?, get(state, args, ctx) } } where get
  // returns { description?, messages: [{ role: 'user'|'assistant', content }] }, a plain string
  // (one user text message), an array of messages, or ctx.inputRequired({ inputRequests?,
  // requestState? }) to ask the client for input first (MRTR; ctx.round, ctx.inputResponses,
  // ctx.requestState and ctx.clientCapabilities as for a tool). content is one block: { type: 'text', text },
  // { type: 'image'|'audio', data, mimeType }, { type: 'resource_link', uri, name }, or
  // { type: 'resource', resource: { uri, text|blob, mimeType? } }.
  // Prompts are user-controlled: the user picks one (the `prompt` step), the harness calls
  // prompts/get and the messages enter the conversation. No agent tool call is involved.
  // Slash-command spellings are documented for a few harnesses only; the rest fall back to a
  // neutral label and a caveat.
  const PROMPT_COMMANDS = {
    'claude-code': (server, name) => `/mcp__${server}__${name}`,
    'gemini-cli': (server, name) => `/${name}`,
  };
  const PROMPT_BLOCKS = ['text', 'image', 'audio', 'resource_link', 'resource'];
  function promptList(def) {
    return Object.entries(def.prompts || {}).map(([name, p]) => {
      const o = { name };
      if (p.title) o.title = p.title;
      if (p.description) o.description = p.description;
      if (p.arguments && p.arguments.length) o.arguments = p.arguments.map((a) => ({ ...a }));
      if (p.icons) o.icons = p.icons;
      return o;
    });
  }
  function normalizePromptResult(raw) {
    if (typeof raw === 'string') return { messages: [{ role: 'user', content: { type: 'text', text: raw } }] };
    if (Array.isArray(raw)) return { messages: raw };
    return raw || { messages: [] };
  }
  function checkPromptResult(res) {
    const p = [];
    if (!res || !Array.isArray(res.messages)) return ['prompts/get result has no messages array'];
    res.messages.forEach((m, i) => {
      if (!m || !['user', 'assistant'].includes(m.role)) p.push(`message ${i} has role "${m && m.role}", not user or assistant`);
      const c = m && m.content;
      if (!c || !PROMPT_BLOCKS.includes(c.type)) p.push(`message ${i} content type "${c && c.type}" is not text, image, audio, resource_link or resource`);
      else if (c.type === 'text' && typeof c.text !== 'string') p.push(`message ${i} text content has no text`);
      else if ((c.type === 'image' || c.type === 'audio') && (!c.data || !c.mimeType)) p.push(`message ${i} ${c.type} content needs data and mimeType`);
      else if (c.type === 'resource_link' && (!c.uri || !c.name)) p.push(`message ${i} resource_link needs uri and name`);
      else if (c.type === 'resource' && !(c.resource && c.resource.uri && (c.resource.text !== undefined || c.resource.blob !== undefined))) p.push(`message ${i} embedded resource needs uri and text or blob`);
    });
    return p;
  }
  // What the model reads for one content block.
  function promptBlockText(c) {
    switch (c && c.type) {
      case 'text': return c.text;
      case 'image': case 'audio': return `[${c.type}: ${c.mimeType}, ${String(c.data).length} base64 chars]`;
      case 'resource_link': return `[resource_link: ${c.name} ${c.uri}]`;
      case 'resource': return c.resource.text !== undefined ? `[resource ${c.resource.uri}]\n${c.resource.text}` : `[resource ${c.resource.uri}: binary ${c.resource.mimeType || ''}]`;
      default: return '';
    }
  }

  // ---- Multi round-trip requests (MRTR, 2026-07-28) ------------------------------------------
  //
  // A tool (the server) asks for more input by returning ctx.inputRequired({ inputRequests?,
  // requestState? }) (also AgentSim.inputRequired). The client gathers the answers and retries the
  // original tools/call as a NEW request (new JSON-RPC id) carrying inputResponses (same keys) and
  // requestState echoed unchanged; the tool sees them as ctx.inputResponses, ctx.requestState and
  // ctx.round, and ctx.clientCapabilities tells it what it may ask for. mrtrLoop below is the one
  // implementation: the mrtr step (tools/call), resources/read (a resource with `ask`), the prompt
  // step (prompts/get, a prompt whose get() returns ctx.inputRequired) and the single-round elicit
  // step all run their rounds through it. (Tasks' taskInput is separate: it answers through
  // tasks/update, not by retrying the request.)
  // inputRequests values are limited to the three methods below, each needing its client capability.
  const MRTR_METHODS = { 'elicitation/create': 'elicitation', 'sampling/createMessage': 'sampling', 'roots/list': 'roots' };
  const MRTR_MAX_ROUNDS = 10;
  const INPUT_REQUIRED = '__rehearsalInputRequired';
  function inputRequired(o = {}) {
    const r = { [INPUT_REQUIRED]: true };
    if (o.inputRequests !== undefined) r.inputRequests = o.inputRequests;
    if (o.requestState !== undefined) r.requestState = o.requestState;
    return r;
  }
  const isInputRequired = (v) => !!v && typeof v === 'object' && v[INPUT_REQUIRED] === true;

  // Server-side rules for one InputRequiredResult. caps is the client's declared capabilities, or
  // null when the sim models none (then the capability rule cannot be checked). Each problem is
  // { where, key, text } (key null for the result as a whole); inputProblem words it the MRTR way.
  function checkInputRequired(ir, caps) {
    const p = [];
    const at = (key, text) => p.push({ where: 'inputRequests', key, text });
    const reqs = ir.inputRequests;
    if (reqs === undefined && ir.requestState === undefined) at(null, 'input_required carries neither inputRequests nor requestState (at least one is required)');
    if (ir.requestState !== undefined && typeof ir.requestState !== 'string') at(null, 'requestState must be an opaque string');
    if (reqs === undefined) return p;
    if (!reqs || typeof reqs !== 'object' || Array.isArray(reqs)) { at(null, 'inputRequests must be a map of key -> { method, params }'); return p; }
    for (const [k, r] of Object.entries(reqs)) {
      const method = r && r.method;
      const cap = MRTR_METHODS[method];
      if (!cap) { at(k, `method "${method}" is not one of ${Object.keys(MRTR_METHODS).join(', ')}`); continue; }
      if (caps && !caps[cap]) at(k, `the client did not declare the ${cap} capability, so the server must not send ${method}`);
      const params = r.params || {};
      if (cap === 'elicitation') {
        for (const x of checkElicitRequest(params)) at(k, x);
        const mode = params.mode || 'form';
        if (caps && caps.elicitation && Object.keys(caps.elicitation).length && !caps.elicitation[mode]) at(k, `the client declared elicitation without ${mode} mode`);
      }
      if (cap === 'sampling') {
        if (!Array.isArray(params.messages) || !params.messages.length) at(k, 'sampling/createMessage needs messages');
        if (typeof params.maxTokens !== 'number') at(k, 'sampling/createMessage needs maxTokens');
      }
    }
    return p;
  }

  // Client-side shape of each answer, against the request it answers.
  function checkInputResponse(key, req, ans) {
    const cap = MRTR_METHODS[req && req.method];
    const at = (text) => ({ where: 'inputResponses', key, text });
    if (cap === 'elicitation') return checkElicitAnswer(req.params || {}, ans).map(at);
    if (cap === 'sampling') {
      const ok = ans && ans.role === 'assistant' && ans.content && typeof ans.model === 'string';
      return ok ? [] : [at('a sampling result needs role "assistant", content and model')];
    }
    if (cap === 'roots') {
      const ok = ans && Array.isArray(ans.roots) && ans.roots.every((r) => r && /^file:\/\//.test(r.uri || ''));
      return ok ? [] : [at("a roots result needs roots: [{ uri: 'file://...' }]")];
    }
    return [];
  }

  // An MRTR problem as the mrtr step (and resources/read) words it: round 2: inputRequests "k": ...
  const inputProblem = (p) => `${p.round ? `round ${p.round}: ` : ''}${p.key ? `${p.where} "${p.key}": ` : ''}${p.text}`;

  // The one multi round-trip loop (MRTR). The mrtr step (tools/call), resources/read, prompts/get and
  // the elicit step all run on it; they differ only in how one request is sent. send(round, responses, state):
  //   -> { req, res, ir }             the server answered input_required (ir: { inputRequests?, requestState? })
  //   -> { req, res, out }            the server completed (out: { result } or { error })
  //   -> { req, res, out, rpc }       the server answered a JSON-RPC error (round recorded as 'error')
  //   -> { req, res, out, pre: true } refused before the server ran (no round recorded)
  // Every retry is a new request carrying inputResponses (the same keys) and requestState echoed
  // unchanged. answer(inputRequests, round, requestState, asked) is the client's inputResponses for
  // that round, or null / undefined when the client stops retrying. A requestState-only result is
  // retried at once with no inputResponses.
  function mrtrLoop({ send, answer, caps, maxRounds = MRTR_MAX_ROUNDS }) {
    const rounds = [];
    const exchanges = [];
    const problems = [];
    const notes = [];
    let responses;
    let state;
    let asked = 0;
    let missingBefore = false;
    let stopped = false;
    let final = null;
    for (let round = 1; ; round++) {
      const x = send(round, responses, state);
      exchanges.push(x);
      final = x;
      if (!x.ir) {
        if (!x.pre) {
          if (x.out && x.out.error && missingBefore) problems.push({ round, text: 'the server returned an error after the client left answers out; it SHOULD send input_required again for the missing input' });
          rounds.push({ round, id: x.req ? x.req.id : null, resultType: x.rpc ? 'error' : 'complete' });
        }
        break;
      }
      const ir = x.ir;
      for (const p of checkInputRequired(ir, caps)) problems.push({ round, ...p });
      const reqs = ir.inputRequests && typeof ir.inputRequests === 'object' ? ir.inputRequests : {};
      const rec = { round, id: x.req ? x.req.id : null, resultType: 'input_required', inputRequests: reqs, requestState: ir.requestState === undefined ? null : ir.requestState, answers: null, missing: [] };
      rounds.push(rec);
      if (round >= maxRounds) {
        problems.push({ text: `the server still asked for input after ${maxRounds} rounds` });
        stopped = true;
        break;
      }
      state = ir.requestState;
      if (!Object.keys(reqs).length) {
        responses = undefined;
        missingBefore = false;
        continue;
      }
      const a = answer(reqs, round, ir.requestState, asked);
      asked++;
      if (a === null || a === undefined) {
        stopped = true;
        break;
      }
      rec.answers = a;
      rec.missing = Object.keys(reqs).filter((k) => !(k in a));
      const extra = Object.keys(a).filter((k) => !(k in reqs));
      if (extra.length) notes.push(`round ${round}: ${extra.join(', ')} ${extra.length > 1 ? 'were' : 'was'} not asked for; the server ignores ${extra.length > 1 ? 'them' : 'it'}`);
      for (const k of Object.keys(reqs)) if (k in a) for (const p of checkInputResponse(k, reqs[k], a[k])) problems.push({ round, ...p });
      missingBefore = rec.missing.length > 0;
      responses = a;
    }
    return { rounds, exchanges, final, stopped, problems, notes };
  }

  // The checks the server applies to a tools/call before the tool runs (shared by call and mrtr):
  // a JSON-RPC error response, or null. answerRpc covers the protocol version and request _meta.
  function toolCallPreflight(R, tdef, tool, req) {
    let res = R.conn.era === 'modern' ? answerRpc(R.conn.srv, req) : null;
    const need = (tdef && tdef.requires) || {};
    const lacking = Object.keys(need).filter((k) => !(R.conn.cl.capabilities || {})[k]);
    if (!res && R.conn.era === 'modern' && lacking.length) {
      const requiredCapabilities = {};
      for (const k of lacking) requiredCapabilities[k] = need[k];
      res = rpcError(req.id, MCP_ERRORS.missingCapability, `Server requires the ${lacking.join(', ')} capability for this request`, { requiredCapabilities });
    }
    // An async tool can only be served as a task, and a task goes only to a client that
    // declared the extension on this request: anything else is -32021 naming the extension.
    if (!res && R.conn.era === 'modern' && tdef && tdef.async && !hasTasksExt(R.conn.cl.capabilities)) {
      res = rpcError(req.id, MCP_ERRORS.missingCapability, `Server requires the ${TASKS_EXT} extension for this tool`, { requiredCapabilities: { extensions: { [TASKS_EXT]: {} } } });
    }
    // An unknown tool, or one the server does not list now, is a protocol error (-32602).
    if (!res && (!tdef || !toolCallable(R, tdef))) res = rpcError(req.id, MCP_ERRORS.invalidParams, `Unknown tool: ${tool}`);
    return res;
  }

  // What the user sees of one input request: an elicitation reaches the user; a sampling request is
  // the client's model (the user may approve it); roots/list the client answers on its own.
  function inputSeenBy(method) {
    return method === 'elicitation/create' ? 'user' : method === 'sampling/createMessage' ? 'client model' : 'client';
  }

  // Progress and cancellation (2026-07-28). The server MAY send notifications/progress for a request
  // that carried _meta.progressToken; the progress value MUST increase; nothing is sent after the
  // response (the engine closes the tool's ctx.progress when the tool returns). The user sees the
  // progress lines; the agent sees only the final tool result, or that the call was cancelled. On
  // stdio the client MUST send notifications/cancelled {requestId, reason?}; on Streamable HTTP closing
  // the response stream is the cancellation and no message is sent. A cancelled request gets no response.
  function execProgressCall(R, st) {
    R.idle = false;
    const o = st.opts || {};
    const tdef = R.def.tools[st.tool];
    const name = R.h.toolName(R.def.server, st.tool);
    const transport = o.transport || 'stdio';
    const supP = R.sup('PROGRESS.progress');
    const supC = R.sup('PROGRESS.cancellation');
    const problems = [];
    let args = st.args;
    let err = null;
    try { if (typeof args === 'function') args = args(R.last, R.state); } catch (e) { err = `scenario could not build the arguments: ${e.message}`; args = {}; }
    const id = ++R.rpcId;
    let token = o.token === undefined ? `rh-${id}` : o.token;
    if (token !== null && typeof token !== 'string' && !Number.isInteger(token)) {
      problems.push('a progressToken MUST be a string or an integer');
      token = null;
    }
    if (token !== null && (o.inFlight || []).includes(token)) problems.push(`progressToken ${JSON.stringify(token)} is already used by an active request; tokens MUST be unique across active requests`);
    // A harness that does not send tokens never opts the request in, so the server must stay silent.
    const optedIn = token !== null && supP.status !== 'no';
    const P = { elapsed: 0, lastEvent: 0, last: -Infinity, notes: [], times: [], sentAt: null, throttled: 0, late: [], dropped: 0, cancelled: null, closed: false };
    const live = () => !P.cancelled && !P.closed;
    const tick = (ms) => {
      P.elapsed += ms || 0;
      const idle = o.resetOnProgress === false ? P.elapsed : P.elapsed - P.lastEvent;
      if (o.maxMs != null && P.elapsed > o.maxMs) P.cancelled = { by: 'client', reason: `timeout: maximum ${o.maxMs} ms exceeded` };
      else if (o.idleMs != null && idle > o.idleMs) P.cancelled = { by: 'client', reason: `timeout: no ${o.resetOnProgress === false ? 'response' : 'progress'} for ${o.idleMs} ms` };
    };
    const progress = (n, x = {}) => {
      if (P.closed) return false;
      if (P.cancelled) { P.late.push({ progress: n }); return false; }
      tick(x.afterMs);
      if (P.cancelled) { P.late.push({ progress: n }); return false; }
      if (!optedIn) {
        P.dropped++;
        if (o.token === null && P.dropped === 1) problems.push('the server sent progress for a request with no progressToken; it MUST NOT');
        return true;
      }
      if (typeof n !== 'number' || !(n > P.last)) problems.push(`progress ${JSON.stringify(n)} does not increase (after ${P.last}); it MUST`);
      if (x.total !== undefined && typeof x.total !== 'number') problems.push('total must be a number');
      if (x.message !== undefined && typeof x.message !== 'string') problems.push('message must be a string');
      if (typeof n === 'number' && n > P.last) P.last = n;
      P.lastEvent = P.elapsed;
      // Rate limiting (spec: both sides SHOULD rate-limit progress to prevent flooding). A throttled
      // server drops a notification closer than minIntervalMs to the last one it sent, except the
      // final one (progress reaching total), which always goes out. Progress still counts as activity.
      if (o.minIntervalMs > 0 && P.sentAt !== null && P.elapsed - P.sentAt < o.minIntervalMs && !(typeof x.total === 'number' && n >= x.total)) {
        P.throttled++;
        return live();
      }
      P.sentAt = P.elapsed;
      P.times.push(P.elapsed);
      P.notes.push({ progress: n, ...(x.total !== undefined ? { total: x.total } : {}), ...(x.message !== undefined ? { message: x.message } : {}) });
      if (o.cancelAfter && P.notes.length >= o.cancelAfter) P.cancelled = { by: 'user', reason: o.reason };
      return live();
    };
    const elapse = (ms) => { if (live()) tick(ms); return live(); };
    const meta = { ...(R.conn && R.conn.era === 'modern' ? requestMeta(R.conn.cl, R.conn.protocol) : {}), ...(optedIn ? { progressToken: token } : {}) };
    const req = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: st.tool, arguments: args || {} } };
    if (Object.keys(meta).length) req.params._meta = meta;
    let r = { error: err };
    // The same server-side checks as a call step (protocol _meta, capabilities, unknown tool -32602).
    const pre = !err && R.conn && R.conn.ok ? toolCallPreflight(R, tdef, st.tool, req) : null;
    if (!err && R.conn && !R.conn.ok) r = { error: `No such tool available: ${name}` };
    else if (pre) r = { error: `MCP error ${pre.error.code}: ${pre.error.message}` };
    else if (!err) {
      r = callTool(R, st.tool, args, { ...ctxOf(R, R.session, R.agent), progress, elapse, progressToken: optedIn ? token : null });
      if (r.rpc && R.conn && R.conn.era === 'modern') r = { error: `MCP error ${r.rpc.code}: ${r.rpc.message}`, rpc: r.rpc };
    }
    P.closed = true;
    const rpcErr = pre ? pre.error : r.rpc || null;
    const wire = [{ dir: 'client → server', msg: req }];
    // Overlap: other requests in flight on the same connection, each with its own progressToken. The
    // server routes every notification by its token, and each stream must increase on its own. A token
    // shared by two active requests makes the notifications ambiguous (the client cannot tell which
    // request they belong to), which the spec forbids.
    const streams = [{ id, token, notes: P.notes, primary: true }];
    const others = (!err && !pre) ? (o.concurrent || []) : [];
    const active = new Set(token !== null ? [token] : []);
    for (const c of others) {
      const cid = ++R.rpcId;
      const ct = c.token === undefined ? `rh-${cid}` : c.token;
      if (ct !== null && typeof ct !== 'string' && !Number.isInteger(ct)) problems.push('a progressToken MUST be a string or an integer');
      if (ct !== null && active.has(ct)) problems.push(`overlap: progressToken ${JSON.stringify(ct)} is shared by two active requests (ids ${streams.find((x) => x.token === ct).id} and ${cid}); its notifications are ambiguous`);
      if (ct !== null) active.add(ct);
      const cn = []; let cl = -Infinity; let closed = false;
      const cprog = (n, x = {}) => {
        if (closed) return false;
        if (ct === null || supP.status === 'no') return true;
        if (typeof n !== 'number' || !(n > cl)) problems.push(`overlap: progress ${JSON.stringify(n)} on token ${JSON.stringify(ct)} does not increase (after ${cl}); each request's progress MUST increase on its own`);
        if (typeof n === 'number' && n > cl) cl = n;
        cn.push({ progress: n, ...(x.total !== undefined ? { total: x.total } : {}), ...(x.message !== undefined ? { message: x.message } : {}) });
        return true;
      };
      const ctool = c.tool || st.tool;
      const cargs = c.args || {};
      const cr = callTool(R, ctool, cargs, { ...ctxOf(R, R.session, R.agent), progress: cprog, elapse: () => true, progressToken: ct });
      closed = true;
      const cm = { ...(R.conn && R.conn.era === 'modern' ? requestMeta(R.conn.cl, R.conn.protocol) : {}), ...(ct !== null && supP.status !== 'no' ? { progressToken: ct } : {}) };
      const creq = { jsonrpc: '2.0', id: cid, method: 'tools/call', params: { name: ctool, arguments: cargs } };
      if (Object.keys(cm).length) creq.params._meta = cm;
      wire.push({ dir: 'client → server', msg: creq });
      streams.push({ id: cid, token: ct, notes: cn, result: cr.error ? { error: cr.error } : cr.result, req: creq });
    }
    // Interleave the notifications round-robin, as concurrent streams arrive.
    for (let k = 0; streams.some((x) => k < x.notes.length); k++) {
      for (const sx of streams) if (k < sx.notes.length) wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: sx.token, ...sx.notes[k] } } });
    }
    // Flood check: a server with no minIntervalMs that sends more than floodPerSecond in any 1000 ms.
    if (o.floodPerSecond > 0 && !(o.minIntervalMs > 0)) {
      const ts = P.times;
      let worst = 0;
      for (let i = 0; i < ts.length; i++) { let j = i; while (j < ts.length && ts[j] - ts[i] < 1000) j++; worst = Math.max(worst, j - i); }
      if (worst > o.floodPerSecond) problems.push(`rate limit: ${worst} progress notifications within 1000 ms (limit ${o.floodPerSecond}); the server SHOULD rate-limit progress`);
    }
    let cancel = null;
    let race = null;
    let resultText;
    if (rpcErr && !P.cancelled) {
      resultText = `Error: ${r.error}`;
      wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id, error: rpcErr } });
    } else if (P.cancelled) {
      const reason = P.cancelled.reason || null;
      const notification = transport === 'stdio' ? { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, ...(reason ? { reason } : {}) } } : null;
      if (notification) wire.push({ dir: 'client → server', msg: notification });
      cancel = { by: P.cancelled.by, reason, transport, how: transport === 'stdio' ? 'notifications/cancelled' : 'the response stream is closed (no message)', notification, late: P.late };
      resultText = `Cancelled${reason ? `: ${reason}` : ''}. The server sent no response.`;
      r = { error: resultText };
    } else {
      if (!r.error) R.last = r.result;
      resultText = r.error ? `Error: ${r.error}` : pretty(r.result === undefined ? null : r.result);
      const result = { content: [{ type: 'text', text: resultText }] };
      if (r.error) result.isError = true;
      if (R.conn && R.conn.era === 'modern') { result.resultType = 'complete'; result._meta = { [META.serverInfo]: R.conn.srv.serverInfo }; }
      wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id, result } });
      // The cancel race: the response and notifications/cancelled cross on the wire. The server had
      // already finished, so it ignores the cancel (a receiver MAY ignore one for a completed request).
      // Whichever the client saw first decides what the agent sees: a result it already had is
      // delivered (the late cancel changes nothing), a cancel it sent first makes it ignore the
      // response that arrives after, while the server's side effects stand.
      if (o.race === 'result-first' || o.race === 'cancel-first') {
        const note = transport === 'stdio' ? { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: o.reason || 'user interrupted' } } : null;
        if (o.race === 'result-first') {
          if (note) wire.push({ dir: 'client → server', msg: note });
          race = { order: 'result-first', delivered: true, serverIgnoredCancel: true, notification: note };
        } else {
          const at = wire.findIndex((x) => x.msg.id === id && x.msg.result);
          if (note) wire.splice(at, 0, { dir: 'client → server', msg: note });
          race = { order: 'cancel-first', delivered: false, serverIgnoredCancel: true, sideEffectsStand: true, notification: note };
          resultText = `Cancelled${o.reason ? `: ${o.reason}` : ''}. The client ignored the response that crossed the cancel.`;
          r = { error: resultText };
        }
      }
    }
    for (const sx of streams) {
      if (sx.primary) continue;
      const text = sx.result && sx.result.error ? `Error: ${sx.result.error}` : pretty(sx.result === undefined ? null : sx.result);
      wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id: sx.id, result: { content: [{ type: 'text', text }], ...(R.conn && R.conn.era === 'modern' ? { resultType: 'complete' } : {}) } } });
    }
    let warn = null;
    if (supP.status === 'no' && token !== null) warn = `${R.h.label} does not send a progressToken here${supP.unmet.length ? ` (${supP.unmet.join('; ')})` : ''}; the server must not report progress.`;
    if (race && race.order === 'cancel-first') problems.push('cancel race: the server completed before it saw notifications/cancelled; its side effects stand although the agent was told the call was cancelled');
    if (cancel && cancel.late.length) problems.push(`${cancel.late.length} progress notification(s) arrived after the cancel; the client ignores them (the server SHOULD stop)`);
    const ev = {
      type: 'tool', tool: st.tool, args, result: r.error ? undefined : r.result, error: r.error || null, asyncTask: false, resultText,
      reqs: (tdef && tdef.implements) || [],
      progress: { token, optedIn, notifications: P.notes, dropped: P.dropped, throttled: P.throttled, elapsedMs: P.elapsed, cancelled: !!P.cancelled, ...(others.length ? { streams: streams.map((x) => ({ id: x.id, token: x.token, notifications: x.notes.length })) } : {}) },
      wire, problems,
      warn: joinWarn(warn, problems.length ? `Progress problems: ${problems.join('; ')}.` : null),
      parts: [
        { role: 'assistant · tool_use', text: JSON.stringify({ name, input: args }) },
        { role: 'user · tool_result', text: resultText },
      ],
    };
    if (cancel) ev.cancel = cancel;
    if (race) ev.race = race;
    if (rpcErr && !cancel) {
      ev.rpcError = rpcErr;
      ev.errorKind = 'protocol';
      ev.errorPolicy = errorPolicy(rpcErr.code);
      if (!ev.errorPolicy.ok) ev.warn = joinWarn(ev.warn, ev.errorPolicy.note);
    } else if (r.error && !cancel && R.conn && R.conn.ok) ev.errorKind = 'execution';
    if (!ev.warn) delete ev.warn;
    R.lastTool = emit(R, caveat(R, ev, supP, ...(cancel ? [supC] : [])));
  }


  // ---- Deprecated logging and removed requests (2026-07-28) -----------------------------------
  //
  // logCall: a tools/call whose tool logs through ctx.log(level, data, logger?). The server sends
  // notifications/message only on the response stream of a request whose _meta carried
  // io.modelcontextprotocol/logLevel, at or above that level, before the final response; it MUST
  // declare the logging capability. An unknown level is -32602. logging/setLevel is REMOVED: -32601
  // on a modern connection, still the way a legacy connection sets its level. The user may see the
  // lines (what each harness shows is its DEPRECATED.logging support); the agent sees only the result.
  function execLogCall(R, st) {
    R.idle = false;
    const o = st.opts || {};
    const tdef = R.def.tools[st.tool];
    const name = R.h.toolName(R.def.server, st.tool);
    const conn = R.conn;
    const era = conn ? conn.era : null;
    const supL = R.sup('DEPRECATED.logging');
    const problems = [];
    const wire = [];
    const deprecations = [deprecationFlag('notifications/message', era)];
    let args = st.args;
    let err = null;
    try { if (typeof args === 'function') args = args(R.last, R.state); } catch (e) { err = `scenario could not build the arguments: ${e.message}`; args = {}; }
    let threshold = null;
    let mode = 'none';
    let setLevelRejected = false;
    if (o.setLevel !== undefined) {
      const sreq = { jsonrpc: '2.0', id: ++R.rpcId, method: 'logging/setLevel', params: { level: o.setLevel } };
      deprecations.push(deprecationFlag('logging/setLevel', era));
      wire.push({ dir: 'client → server', msg: sreq });
      if (era === 'legacy' && LOG_LEVELS.includes(o.setLevel)) {
        threshold = o.setLevel;
        mode = 'setLevel';
        wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id: sreq.id, result: {} } });
      } else {
        setLevelRejected = true;
        const bad = era === 'legacy';
        wire.push({ dir: 'server → client', msg: rpcError(sreq.id, bad ? MCP_ERRORS.invalidParams : MCP_ERRORS.methodNotFound, bad ? `invalid log level: ${o.setLevel}` : 'method not found: logging/setLevel (removed in 2026-07-28)') });
      }
    }
    const requested = o.logLevel === undefined ? null : o.logLevel;
    const invalid = requested !== null && !LOG_LEVELS.includes(requested);
    if (requested !== null && era === 'legacy') problems.push('a legacy connection has no per-request _meta log level; the server ignores io.modelcontextprotocol/logLevel (set the level with logging/setLevel)');
    else if (requested !== null && !invalid) { threshold = requested; mode = 'meta'; }
    const declared = conn ? !!(conn.srv.capabilities && conn.srv.capabilities.logging) : !!((R.def.mcp && R.def.mcp.logging) || (tdef && tdef.logs));
    const id = ++R.rpcId;
    const meta = era === 'modern' ? { ...requestMeta(conn.cl, conn.protocol), ...(requested !== null ? { [META.logLevel]: requested } : {}) } : (conn ? {} : requested !== null ? { [META.logLevel]: requested } : {});
    const req = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: st.tool, arguments: args || {} } };
    if (Object.keys(meta).length) req.params._meta = meta;
    const logs = [];
    let closed = false;
    const log = (level, data, logger) => {
      if (closed) return false;
      const known = LOG_LEVELS.includes(level);
      if (!known) problems.push(`log level ${JSON.stringify(level)} is not an RFC 5424 level`);
      const delivered = known && threshold !== null && LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(threshold);
      logs.push({ level, ...(logger !== undefined ? { logger } : {}), data, delivered });
      return delivered;
    };
    let r = { error: err };
    let pre = !err && conn && conn.ok ? toolCallPreflight(R, tdef, st.tool, req) : null;
    if (!pre && !err && invalid && era !== 'legacy') pre = rpcError(id, MCP_ERRORS.invalidParams, `invalid log level: ${requested}`);
    if (!err && conn && !conn.ok) r = { error: `No such tool available: ${name}` };
    else if (pre) r = { error: `MCP error ${pre.error.code}: ${pre.error.message}` };
    else if (!err) {
      r = callTool(R, st.tool, args, { ...ctxOf(R, R.session, R.agent), log });
      if (r.rpc && era === 'modern') r = { error: `MCP error ${r.rpc.code}: ${r.rpc.message}`, rpc: r.rpc };
    }
    closed = true;
    const rpcErr = pre ? pre.error : r.rpc || null;
    wire.push({ dir: 'client → server', msg: req });
    const sent = pre ? [] : logs.filter((l) => l.delivered);
    for (const l of sent) wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', method: 'notifications/message', params: { level: l.level, ...(l.logger !== undefined ? { logger: l.logger } : {}), data: l.data } } });
    if (sent.length && !declared) problems.push('the server sent notifications/message without declaring the logging capability; it MUST (def.mcp.logging or tool.logs)');
    const dropped = logs.length - sent.length;
    let resultText;
    if (rpcErr) {
      resultText = `Error: ${r.error}`;
      wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id, error: rpcErr } });
    } else {
      if (!r.error) R.last = r.result;
      resultText = r.error ? `Error: ${r.error}` : pretty(r.result === undefined ? null : r.result);
      const result = { content: [{ type: 'text', text: resultText }] };
      if (r.error) result.isError = true;
      if (era === 'modern') { result.resultType = 'complete'; result._meta = { [META.serverInfo]: conn.srv.serverInfo }; }
      wire.push({ dir: 'server → client', msg: { jsonrpc: '2.0', id, result } });
    }
    const warns = deprecations.map(flagText);
    if (supL.status === 'no' && sent.length) warns.push(`${R.h.label} does not surface server log messages here${supL.unmet.length ? ` (${supL.unmet.join('; ')})` : ''}.`);
    if (dropped && mode === 'none') warns.push(`${dropped} log message(s) dropped: the request carried no ${META.logLevel}, so the server MUST NOT send notifications/message.`);
    const ev = {
      type: 'tool', tool: st.tool, args, result: r.error ? undefined : r.result, error: r.error || null, asyncTask: false, resultText,
      reqs: (tdef && tdef.implements) || [],
      logging: { mode, requested, threshold, setLevelRejected, declared, messages: logs, delivered: sent.length, dropped },
      deprecations, expectRejected: !!o.expectRejected, wire, problems,
      warn: joinWarn(...warns, problems.length ? `Logging problems: ${problems.join('; ')}.` : null),
      // The agent sees the tool call and its result; log notifications never enter its context.
      parts: [
        { role: 'assistant · tool_use', text: JSON.stringify({ name, input: args }) },
        { role: 'user · tool_result', text: resultText },
      ],
    };
    if (rpcErr) {
      ev.rpcError = rpcErr;
      ev.errorKind = 'protocol';
      ev.errorPolicy = errorPolicy(rpcErr.code);
    } else if (r.error && conn && conn.ok) ev.errorKind = 'execution';
    R.lastTool = emit(R, caveat(R, ev, supL));
  }

  // removed: one of the requests or notifications 2026-07-28 dropped. A modern server answers -32601
  // (initialize: -32022, it names the versions it speaks); a notification gets no answer. A legacy
  // connection still serves them. Nothing here reaches the agent; the user sees only the line.
  function execRemoved(R, st) {
    R.idle = false;
    const o = st.opts || {};
    const method = st.method;
    const conn = R.conn;
    const era = conn ? conn.era : null;
    const def = MCP_DEPRECATIONS[method];
    const known = !!def && def.status === 'removed';
    const problems = [];
    if (!known) problems.push(`${method} is not one of the requests removed in ${MCP_DEPRECATED_SINCE} (${Object.keys(MCP_DEPRECATIONS).filter((k) => MCP_DEPRECATIONS[k].status === 'removed').join(', ')})`);
    const flag = known ? deprecationFlag(method, era) : null;
    const notification = REMOVED_NOTIFICATIONS.includes(method);
    const params = { ...(o.params || {}) };
    if (era === 'modern' && !notification && method !== 'initialize') params._meta = requestMeta(conn.cl, conn.protocol);
    const msg = notification ? { jsonrpc: '2.0', method, ...(Object.keys(params).length ? { params } : {}) } : { jsonrpc: '2.0', id: ++R.rpcId, method, params };
    const wire = [{ dir: 'client → server', msg }];
    let outcome;
    let res = null;
    if (notification) outcome = era === 'legacy' ? 'accepted' : 'ignored';
    else if (era === 'legacy') {
      res = method === 'initialize' ? answerRpc(conn.srv, msg) : { jsonrpc: '2.0', id: msg.id, result: {} };
      outcome = res.error ? 'rejected' : 'served';
    } else {
      const srv = conn ? conn.srv : serverProtocol(R.def, R.state);
      res = (conn || method === 'initialize' ? answerRpc(srv, msg) : null) || rpcError(msg.id, MCP_ERRORS.methodNotFound, `method not found: ${method} (removed in ${MCP_DEPRECATED_SINCE})`);
      outcome = res.error ? 'rejected' : 'served';
    }
    if (res) wire.push({ dir: 'server → client', msg: res });
    const server = R.def.server;
    const user = outcome === 'rejected' ? `${server}: ${method} rejected (${res.error.code} ${res.error.message})`
      : outcome === 'ignored' ? `${server}: ${method} ignored (no such notification any more)`
        : `${server}: ${method} ${outcome} (legacy connection)`;
    const ev = {
      type: 'removed', method, kind: notification ? 'notification' : 'request', outcome,
      ...(res && res.error ? { rpcError: res.error } : {}),
      deprecations: flag ? [flag] : [],
      expectRejected: !!o.expectRejected,
      reqs: o.implements || [],
      problems, wire, user,
      warn: joinWarn(flag ? flagText(flag) : null, problems.length ? `Removed-request problems: ${problems.join('; ')}.` : null),
      parts: [],
    };
    if (!ev.warn) delete ev.warn;
    R.lastRemoved = emit(R, ev);
  }

  // ---- MCP authorization (2026-07-28) ---------------------------------------------------------
  //
  // Authorization is optional and applies to HTTP transports only; a stdio server takes its
  // credentials from the environment (start(session, { env })). The authorize step replays the
  // flow a client runs against a protected HTTP server:
  //   401 + WWW-Authenticate (resource_metadata, scope) -> RFC 9728 protected-resource metadata
  //   -> authorization-server metadata -> client registration -> OAuth 2.1 code flow with PKCE
  //   and the RFC 8707 resource parameter -> RFC 9207 iss check -> token, stored per issuer.
  // A 403 insufficient_scope challenge is a step-up: the client asks for the wider scope.
  // The user sees the browser consent; the agent sees nothing, tokens never enter its context.
  //
  //   authorize({ server: 'https://x.example/mcp', scope?: 'a b', challenge?: 'insufficient_scope',
  //     prm?: { resource?, authorization_servers: [issuer] },        // default: none listed (a problem)
  //     as?: { issuer, code_challenge_methods_supported?, client_id_metadata_document_supported?,
  //            registration_endpoint?, authorization_response_iss_parameter_supported? },
  //     preregistered?: 'client-id', registration?: 'preregistered'|'cimd'|'dcr'|'user',
  //     dcr?: { application_type? }, consent?: 'approve'|'deny', iss?: <issuer on the redirect>,
  //     granted?: 'scopes the AS issued', sendResource?: true, clientFrom?: <other issuer>,
  //     transport?: 'http'|'stdio' })
  // The two auth extensions are opt-in options (extension: 'client-credentials' | 'enterprise-managed',
  // see execAuthExtension). Token refresh: refreshToken: true marks a grant that came with a refresh
  // token; a later step with expired: true replays the 401 invalid_token, the refresh_token grant
  // (with resource) and the retried call, or, with refreshFails: true / no refresh token, the consent
  // flow again (refresh: 'ok' | 'failed' | 'none' on the event).
  const AUTH_REG_ORDER = ['preregistered', 'cimd', 'dcr', 'user'];
  function execAuthorize(R, o) {
    const problems = [];
    const transport = o.transport || 'http';
    const server = o.server || '';
    const sup = R.sup('AUTH');
    const stepUp = o.challenge === 'insufficient_scope';
    const wire = [];
    let warn = null;
    if (transport !== 'http') problems.push('authorization applies to HTTP transports only; a stdio server takes credentials from the environment');
    if (!/^https:\/\//i.test(server)) problems.push('the protected server must be an https URL');
    const host = urlHost(server);
    const prm = o.prm || { authorization_servers: [] };
    const origin = server.replace(/^(https?:\/\/[^\/]+).*$/, '$1');
    const prmUrl = `${origin}/.well-known/oauth-protected-resource`;
    const status = stepUp ? 403 : 401;
    const www = `Bearer${stepUp ? ' error="insufficient_scope"' : o.expired ? ' error="invalid_token"' : ''}${o.scope ? ` scope="${o.scope}"` : ''} resource_metadata="${prmUrl}"`;
    wire.push({ dir: 'client → server', msg: { http: `POST ${server}`, note: 'tools/call without a valid token' } });
    wire.push({ dir: 'server → client', msg: { http: String(status), 'WWW-Authenticate': www } });
    if (!prm.authorization_servers || !prm.authorization_servers.length) problems.push('protected-resource metadata (RFC 9728) lists no authorization_servers');
    const canonical = prm.resource || server;
    if (prm.resource && prm.resource !== server) problems.push(`protected-resource metadata names resource ${prm.resource}, not ${server}; the client must not continue`);
    wire.push({ dir: 'client → server', msg: { http: `GET ${prmUrl}` } });
    wire.push({ dir: 'server → client', msg: { http: '200', body: { resource: canonical, authorization_servers: prm.authorization_servers || [] } } });
    const as = o.as || {};
    const issuer = as.issuer || (prm.authorization_servers || [])[0] || null;
    if (!issuer) problems.push('no authorization server to talk to');
    else if (prm.authorization_servers && !prm.authorization_servers.includes(issuer)) problems.push(`authorization server ${issuer} is not listed in the protected-resource metadata`);
    wire.push({ dir: 'client → server', msg: { http: `GET ${issuer}/.well-known/oauth-authorization-server` } });
    wire.push({ dir: 'server → client', msg: { http: '200', body: { issuer, ...(as.registration_endpoint ? { registration_endpoint: as.registration_endpoint } : {}), code_challenge_methods_supported: as.code_challenge_methods_supported || ['S256'], ...(as.authorization_response_iss_parameter_supported ? { authorization_response_iss_parameter_supported: true } : {}) } } });
    if (o.extension) return execAuthExtension(R, o, { problems, wire, server, host, issuer, canonical, status, as, sup });
    // An expired token (401 invalid_token): refresh it with the refresh token, if the AS issued one;
    // when that fails or there is none, fall through to the consent flow below.
    let refresh;
    if (o.expired) {
      const heldTok = R.auth.tokens[issuer];
      if (!heldTok) problems.push('an expired token needs an earlier token from this issuer');
      else if (!heldTok.refreshToken) { refresh = 'none'; delete R.auth.tokens[issuer]; }
      else {
        wire.push({ dir: 'client → server', msg: { http: `POST ${issuer}/token`, body: { grant_type: 'refresh_token', refresh_token: '…', ...(o.sendResource !== false ? { resource: canonical } : {}) } } });
        if (o.refreshFails) {
          wire.push({ dir: 'server → client', msg: { http: '400', body: { error: 'invalid_grant' } } });
          refresh = 'failed';
          delete R.auth.tokens[issuer];
        } else {
          wire.push({ dir: 'server → client', msg: { http: '200', body: { token_type: 'Bearer', scope: heldTok.scope } } });
          wire.push({ dir: 'client → server', msg: { http: `POST ${server}`, note: 'tools/call retried with the new token' } });
          wire.push({ dir: 'server → client', msg: { http: '200' } });
          R.auth.tokens[issuer] = { ...heldTok };
          const known = R.auth.clients[issuer] || {};
          const evR = {
            type: 'auth', server, issuer, status, stepUp: false, registration: known.registration || null, clientId: known.clientId || null, scope: heldTok.scope, requested: heldTok.scope,
            consent: 'none', authorized: problems.length === 0, problems, host, wire, user: `${host || server} token refreshed through ${urlHost(issuer) || issuer} without a sign-in; the call went through.`, reqs: [], parts: [], refresh: 'ok',
            warn: problems.length ? `Authorization problems: ${problems.join('; ')}.` : null,
          };
          if (!evR.warn) delete evR.warn;
          R.lastAuth = emit(R, caveat(R, evR, sup));
          return;
        }
      }
    }
    if (!(as.code_challenge_methods_supported || ['S256']).includes('S256')) problems.push('the authorization server does not advertise PKCE S256; the client must refuse to continue');
    // Client registration order: pre-registration, then Client ID Metadata Documents, then Dynamic Client Registration, then the user.
    const available = [o.preregistered && 'preregistered', as.client_id_metadata_document_supported && 'cimd', as.registration_endpoint && 'dcr', 'user'].filter(Boolean);
    const registration = o.registration || available[0];
    if (!AUTH_REG_ORDER.includes(registration)) problems.push(`unknown registration method "${registration}"`);
    else if (registration !== available[0]) problems.push(`registration order is pre-registration, then CIMD, then DCR, then asking the user: ${available[0]} is available here, but ${registration} was used`);
    if (registration === 'dcr') {
      if (!(o.dcr || {}).application_type) problems.push('dynamic client registration needs application_type');
      warn = joinWarn(warn, 'Dynamic Client Registration is deprecated in 2026-07-28 and still usable.');
    }
    // Credentials are keyed by issuer and never reused with another authorization server.
    const clientId = registration === 'preregistered' ? o.preregistered : registration === 'cimd' ? 'https://client.example/client-id.json' : registration === 'dcr' ? `dcr-${fnv1a(`${issuer}|client`).slice(0, 6)}` : null;
    if (o.clientFrom && o.clientFrom !== issuer) problems.push(`client credentials issued by ${o.clientFrom} must not be reused with ${issuer}`);
    else if (clientId && issuer) R.auth.clients[issuer] = { clientId, registration };
    if (registration === 'dcr') {
      wire.push({ dir: 'client → server', msg: { http: `POST ${as.registration_endpoint}`, body: { client_name: 'rehearsal', redirect_uris: ['http://127.0.0.1/callback'], ...((o.dcr || {}).application_type ? { application_type: o.dcr.application_type } : {}) } } });
      wire.push({ dir: 'server → client', msg: { http: '201', body: { client_id: clientId } } });
    }
    // Scope: what the challenge asked for; a step-up widens the scope the issuer already granted.
    const held = ((R.auth.tokens[issuer] || {}).scope || '');
    if (stepUp && !R.auth.tokens[issuer]) problems.push('a 403 insufficient_scope step-up needs an earlier token from this issuer');
    const wanted = [...new Set(`${held} ${o.scope || ''}`.split(/\s+/).filter(Boolean))].join(' ');
    const sendResource = o.sendResource !== false;
    if (!sendResource) problems.push('the authorization and token requests must carry the RFC 8707 resource parameter');
    const authUrl = `${issuer}/authorize?response_type=code&client_id=${clientId || '?'}&code_challenge_method=S256&scope=${encodeURIComponent(wanted)}${sendResource ? `&resource=${encodeURIComponent(canonical)}` : ''}`;
    const approved = (o.consent || 'approve') === 'approve';
    wire.push({ dir: 'client → server', msg: { browser: `open ${authUrl}`, note: 'the PKCE verifier stays on the client' } });
    // RFC 9207: the redirect carries iss; the client must validate it when present.
    const issOnRedirect = 'iss' in o ? o.iss : (as.authorization_response_iss_parameter_supported ? issuer : undefined);
    let tokenOk = approved;
    if (approved && issOnRedirect !== undefined && issOnRedirect !== issuer) {
      problems.push(`the redirect iss ${issOnRedirect} does not match the issuer ${issuer}; the client must reject the response (RFC 9207)`);
      tokenOk = false;
    }
    wire.push({ dir: 'server → client', msg: { http: approved ? '302 redirect_uri?code=…' : '302 redirect_uri?error=access_denied', ...(issOnRedirect !== undefined ? { iss: issOnRedirect } : {}) } });
    const granted = o.granted !== undefined ? o.granted : wanted;
    let principal = null;
    if (tokenOk) {
      wire.push({ dir: 'client → server', msg: { http: `POST ${issuer}/token`, body: { grant_type: 'authorization_code', code_verifier: '…', ...(sendResource ? { resource: canonical } : {}) } } });
      wire.push({ dir: 'server → client', msg: { http: '200', body: { token_type: 'Bearer', scope: granted } } });
      R.auth.tokens[issuer] = { scope: granted, resource: canonical, ...(o.refreshToken ? { refreshToken: true } : {}) };
      principal = bindPrincipal(R, o, issuer, granted);
    }
    const short = tokenOk && (o.scope || '').split(/\s+/).filter(Boolean).some((x) => !granted.split(/\s+/).includes(x));
    if (short) warn = joinWarn(warn, 'The authorization server granted less scope than requested; the next call can be challenged again.');
    if (sup.status === 'no') warn = joinWarn(warn, `${R.h.label} does not offer MCP authorization here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}.`);
    const ok = tokenOk && problems.length === 0;
    const via = urlHost(issuer) || issuer;
    const user = !approved ? `Authorization for ${host || server} was denied; the server stays unavailable.`
      : tokenOk ? `${host || server} signed in through ${via}${principal ? ` as ${principal.subject}` : ''}${stepUp ? ' (more access)' : ''}: scope ${granted || '(none)'}.`
        : `Sign-in through ${via} was rejected by the client.`;
    const ev = {
      type: 'auth', server, issuer, status, stepUp, registration, clientId, scope: granted, requested: wanted,
      consent: approved ? 'approve' : 'deny', authorized: ok, problems, host, wire, user,
      reqs: [], parts: [], ...(refresh ? { refresh } : {}), ...(principal ? { principal } : {}),
      warn: joinWarn(warn, problems.length ? `Authorization problems: ${problems.join('; ')}.` : null),
    };
    if (!ev.warn) delete ev.warn;
    R.lastAuth = emit(R, caveat(R, ev, sup));
  }

  // The two MCP authorization extensions, opt-in on authorize({ extension }): neither runs the
  // browser code flow, so there is no PKCE and no consent screen.
  //   'client-credentials' (io.modelcontextprotocol/oauth-client-credentials): machine-to-machine.
  //      credentials: 'secret' | 'jwt' (default 'jwt'), clientId, aud? (JWT audience; MUST be the
  //      issuer alone), expectedIssuer? (the issuer that provisioned the credentials; the client
  //      refuses to send them to any other authorization server).
  //   'enterprise-managed' (io.modelcontextprotocol/enterprise-managed-authorization): the user's
  //      enterprise IdP decides. The client exchanges its stored identity assertion for an ID-JAG
  //      (RFC 8693 token exchange, audience = the MCP authorization server's issuer, resource
  //      optional) at idp (required), then presents it at the AS token endpoint with the jwt-bearer
  //      grant. The user is never sent to the MCP AS authorization endpoint. policy: 'deny' is the
  //      IdP refusing; audience? overrides the audience sent (a mistake to flag).
  // Both declare the extension in the per-request clientCapabilities and carry the RFC 8707 resource.
  function execAuthExtension(R, o, c) {
    const { problems, wire, server, host, issuer, canonical, status, as, sup } = c;
    const ext = o.extension;
    const cc = ext === 'client-credentials';
    if (!cc && ext !== 'enterprise-managed') problems.push(`unknown authorization extension "${ext}"`);
    if (ext === 'enterprise-managed') return execAuthEnterprise(R, o, c);
    const creds = o.credentials || 'jwt';
    if (!['jwt', 'secret'].includes(creds)) problems.push(`credentials must be "jwt" or "secret", not "${creds}"`);
    const sendResource = o.sendResource !== false;
    if (!sendResource) problems.push('the token request must carry the RFC 8707 resource parameter');
    let tokenOk = true;
    if (o.expectedIssuer && o.expectedIssuer !== issuer) {
      problems.push(`the client credentials were provisioned by ${o.expectedIssuer}; the client refuses to send them to ${issuer} (expected issuer mismatch)`);
      tokenOk = false;
    }
    const aud = o.aud || issuer;
    if (creds === 'jwt' && aud !== issuer) problems.push(`the JWT assertion aud must be the issuer ${issuer} alone, not ${aud}`);
    const clientId = o.clientId || null;
    if (!clientId) problems.push('client credentials need a clientId');
    if (tokenOk) {
      const body = { grant_type: 'client_credentials', client_id: clientId, ...(sendResource ? { resource: canonical } : {}) };
      if (creds === 'jwt') {
        body.client_assertion_type = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
        body.assertion_claims = { iss: clientId, sub: clientId, aud };
      } else body.client_secret = '…';
      wire.push({ dir: 'client → server', msg: { http: `POST ${issuer}/token`, body } });
      wire.push({ dir: 'server → client', msg: { http: '200', body: { token_type: 'Bearer', scope: o.scope || '' } } });
      R.auth.tokens[issuer] = { scope: o.scope || '', resource: canonical };
      bindPrincipal(R, o, issuer, o.scope || '');
    }
    if (clientId && tokenOk) R.auth.clients[issuer] = { clientId, registration: 'preregistered' };
    if (sup.status === 'no') problems.push(`${R.h.label} does not offer MCP authorization here`);
    const via = urlHost(issuer) || issuer;
    const ok = tokenOk && problems.length === 0;
    const user = tokenOk ? `${host || server} authenticated ${clientId || 'the service'} through ${via} with no sign-in: scope ${o.scope || '(none)'}.` : `Credentials for ${clientId || 'the service'} were not sent to ${via}.`;
    const ev = {
      type: 'auth', server, issuer, status, stepUp: false, registration: 'preregistered', clientId, scope: o.scope || '', requested: o.scope || '',
      consent: 'none', authorized: ok, problems, host, wire, user, reqs: [], parts: [],
      extension: ext, declares: 'io.modelcontextprotocol/oauth-client-credentials',
      warn: problems.length ? `Authorization problems: ${problems.join('; ')}.` : null,
    };
    if (!ev.warn) delete ev.warn;
    R.lastAuth = emit(R, caveat(R, ev, sup));
  }

  function execAuthEnterprise(R, o, c) {
    const { problems, wire, server, host, issuer, canonical, status, sup } = c;
    const idp = o.idp || null;
    if (!idp) problems.push('enterprise-managed authorization needs the enterprise IdP (idp) to exchange the identity assertion with');
    const audience = o.audience || issuer;
    if (audience !== issuer) problems.push(`the ID-JAG audience must be the MCP authorization server issuer ${issuer}, not ${audience}`);
    const sendResource = o.sendResource !== false;
    const refused = o.policy === 'deny';
    wire.push({ dir: 'client → server', msg: { http: `POST ${idp}/token`, body: { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', requested_token_type: 'urn:ietf:params:oauth:token-type:id-jag', subject_token: '…', subject_token_type: o.identity === 'saml' ? 'urn:ietf:params:oauth:token-type:saml2' : 'urn:ietf:params:oauth:token-type:id_token', audience, ...(sendResource ? { resource: canonical } : {}) } } });
    wire.push({ dir: 'server → client', msg: refused ? { http: '400', body: { error: 'access_denied', error_description: 'enterprise policy' } } : { http: '200', body: { issued_token_type: 'urn:ietf:params:oauth:token-type:id-jag', access_token: 'ID-JAG…' } } });
    if (!refused) {
      wire.push({ dir: 'client → server', msg: { http: `POST ${issuer}/token`, body: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: 'ID-JAG…', ...(sendResource ? { resource: canonical } : {}) } } });
      wire.push({ dir: 'server → client', msg: { http: '200', body: { token_type: 'Bearer', scope: o.scope || '' } } });
      R.auth.tokens[issuer] = { scope: o.scope || '', resource: canonical };
    }
    if (sup.status === 'no') problems.push(`${R.h.label} does not offer MCP authorization here`);
    const via = urlHost(issuer) || issuer;
    const user = refused ? `Your organization's policy at ${urlHost(idp) || idp} does not allow access to ${host || server}; the server stays unavailable.`
      : `${host || server} signed in through your organization (${urlHost(idp) || idp}) with no prompt from ${via}: scope ${o.scope || '(none)'}.`;
    const ev = {
      type: 'auth', server, issuer, status, stepUp: false, registration: 'enterprise-managed', clientId: null, scope: refused ? '' : o.scope || '', requested: o.scope || '',
      consent: 'none', authorized: !refused && problems.length === 0, problems, host, wire, user, reqs: [], parts: [],
      extension: 'enterprise-managed', declares: 'io.modelcontextprotocol/enterprise-managed-authorization', idp,
      warn: problems.length ? `Authorization problems: ${problems.join('; ')}.` : null,
    };
    if (!ev.warn) delete ev.warn;
    R.lastAuth = emit(R, caveat(R, ev, sup));
  }

  // One MCP Tasks step: the server-side transition, the client's view of it on the wire (its next
  // tasks/get, or the tasks/update / tasks/cancel it sends), what the user is shown and what
  // reaches the agent. The agent sees only a task's end (result, error or "stopped"); progress and
  // questions go to the user.
  function execTask(R, st) {
    const id = st.taskId;
    const task = R.tasks[id];
    const tdef = task && R.def.tools[task.tool];
    const s = R.sup('TASKS');
    const ht = R.h.tasks || null;
    const server = R.def.server;
    const ev = { type: st.kind, taskId: id, reqs: (tdef && tdef.implements) || [], parts: [] };
    const finish = (sups, ...warns) => {
      const unsupported = s.status !== 'no' ? null
        : st.kind === 'task-complete'
          ? (s.unmet.length ? `${R.h.label} does not offer MCP Tasks background completion here (${s.unmet.join('; ')}).` : `${R.h.label} does not yet support MCP Tasks background completion.`)
          : `${R.h.label} does not offer MCP Tasks here${s.unmet.length ? ` (${s.unmet.join('; ')})` : ''}.`;
      ev.warn = joinWarn(unsupported, ...warns);
      if (ev.wire === undefined) delete ev.wire;
      return (R.lastTask = emit(R, caveat(R, ev, s, ...sups)));
    };
    if (!task) {
      ev.refused = true;
      ev.error = `unknown task: ${id} (no async tool call started it)`;
      ev.wire = taskWire(R, [['tasks/get', { taskId: id }, null, { code: MCP_ERRORS.invalidParams, message: `Unknown task: ${id}` }]]);
      return finish([]);
    }
    ev.taskTool = task.tool;
    if (TASK_TERMINAL.includes(task.status)) {
      ev.refused = true;
      ev.error = `task ${id} is already ${task.status}; completed, failed and cancelled are terminal and never change`;
      ev.taskStatus = task.status;
      return finish([]);
    }
    const line = (status) => (ht ? ht.line(server, task.tool, id, status) : `Background task ${id} ${status === 'completed' ? 'finished' : status}`);
    const ctx = () => ({ ...ctxOf(R, R.session, R.agent), task: { taskId: id, tool: task.tool, inputs: { ...task.inputs } } });
    const touch = (status) => {
      task.status = status;
      task.lastUpdatedAt = new Date(R.clock).toISOString();
    };
    const wake = () => {
      if (ht && ht.wakesIdle && R.idle) {
        R.idle = false;
        ev.wakes = true;
      }
    };
    // A task the client stopped following (it sent tasks/cancel): the server may still move it,
    // but no poll sees it, so neither the user nor the agent learns anything.
    const unfollowed = !task.followed;
    const lost = (what) => `${R.h.label} stopped following task ${id} when it was cancelled, so ${what} reaches neither the user nor the agent; a second call may repeat the work.`;
    switch (st.kind) {
      case 'task-progress': {
        touch('working');
        task.statusMessage = st.statusMessage;
        ev.taskStatus = 'working';
        ev.statusMessage = st.statusMessage;
        if (unfollowed) return finish([], lost('this progress'));
        ev.wire = taskWire(R, [taskGet(R, task)]);
        ev.user = ht && ht.progress ? ht.progress(server, task.tool, id, st.statusMessage) : null;
        return finish([], ht ? null : `${R.h.label}: whether a task's statusMessage is shown to the user is undocumented.`);
      }
      case 'task-input': {
        const req = typeof st.request === 'function' ? st.request(R.last, R.state) : st.request;
        const ans = typeof st.answer === 'function' ? st.answer(R.last, R.state) : st.answer;
        const mode = (req && req.mode) || 'form';
        const problems = [...checkElicitRequest(req || {}), ...checkElicitAnswer(req || {}, ans)];
        if (task.keys.includes(st.key)) problems.push(`input key "${st.key}" was already used on task ${id}; inputRequests keys are unique over a task's lifetime`);
        const params = mode === 'url' ? { mode: 'url', url: req.url, message: req.message } : { mode: 'form', message: req.message, requestedSchema: req.requestedSchema };
        Object.assign(ev, { key: st.key, mode, host: mode === 'url' ? urlHost(req.url) : null, action: ans && ans.action, request: req, answer: ans, problems });
        touch('input_required');
        const asked = taskSnapshot(task);
        if (unfollowed) {
          ev.taskStatus = 'input_required';
          return finish([], lost('its question'));
        }
        const sup = R.sup(`ELICITATION.${mode === 'url' ? 'url' : 'form'}`);
        task.keys.push(st.key);
        task.inputs[st.key] = ans;
        if (tdef.task && typeof tdef.task.input === 'function') {
          try {
            tdef.task.input(R.state, st.key, ans, ctx());
          } catch (e) {
            problems.push(`the tool's task.input threw: ${e.message}`);
          }
        }
        // tasks/update is acknowledged; the server resumes the work.
        touch('working');
        ev.taskStatus = 'working';
        ev.wire = taskWire(R, [
          ['tasks/get', { taskId: id }, { ...asked, inputRequests: { [st.key]: { method: 'elicitation/create', params } } }],
          ['tasks/update', { taskId: id, inputResponses: { [st.key]: ans } }, {}],
          taskGet(R, task),
        ]);
        ev.user = `${server} asks (MCP task ${id})`;
        const declined = sup.status === 'no' ? `${R.h.label} does not declare ${mode}-mode elicitation here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}; the server must not send it.` : null;
        return finish([sup], declined, problems.length ? `Task input problems: ${problems.join('; ')}.` : null);
      }
      case 'task-complete': {
        let result = st.result;
        if (typeof result === 'function') result = result(R.state, ctx());
        touch('completed');
        ev.taskStatus = 'completed';
        ev.result = result;
        ev.resultText = pretty(result === undefined ? null : result);
        if (unfollowed) return finish([], lost('its result'));
        R.last = result;
        ev.wire = taskWire(R, [taskGet(R, task, { result: { content: [{ type: 'text', text: ev.resultText }] } })]);
        ev.user = line('completed');
        ev.parts = [{ role: `user · task_result (${id})`, text: ev.resultText }];
        wake();
        return finish([]);
      }
      case 'task-failed': {
        const err = st.error || {};
        const problems = [];
        if (!Number.isInteger(err.code) || !err.message) problems.push('failed carries a JSON-RPC error { code, message }; a tool\'s own error (isError) is a completed task, not a failed one');
        touch('failed');
        ev.taskStatus = 'failed';
        ev.error = `MCP error ${err.code}: ${err.message}`;
        if (unfollowed) return finish([], lost('the failure'));
        ev.wire = taskWire(R, [taskGet(R, task, { error: err })]);
        ev.user = line('failed');
        ev.parts = [{ role: `user · task_result (${id})`, text: `Error: ${ev.error}` }];
        wake();
        return finish([], problems.length ? `Task problems: ${problems.join('; ')}.` : null);
      }
      case 'task-cancel': {
        if (unfollowed) {
          ev.refused = true;
          ev.error = `task ${id} was already stopped`;
          return finish([]);
        }
        ev.by = st.by;
        ev.outcome = st.outcome;
        ev.wire = taskWire(R, [['tasks/cancel', { taskId: id }, {}]]);
        task.followed = false;
        if (st.outcome === 'cancelled') touch('cancelled');
        ev.taskStatus = task.status;
        // Assumed wording: the docs describe stopping in /tasks but quote no transcript line for it.
        ev.user = st.by === 'user' ? line('stopped') : null;
        ev.parts = [{ role: `user · task_result (${id})`, text: ht && ht.stopped ? ht.stopped(id) : `Task ${id} was cancelled; no result is coming.` }];
        return finish([], st.outcome === 'cancelled' ? null
          : `Cancellation is cooperative: the server acknowledged tasks/cancel but the task is still ${task.status} and may still finish; the client no longer follows it.`);
      }
      default:
        return null;
    }
  }


  // MCP argument completion (2026-07-28). def.completions = { name: { ref, argument, implements?,
  // complete(state, value, { context, ref }) } } where ref is { type: 'ref/prompt', name } or
  // { type: 'ref/resource', uri } (uri is a declared template's uriTemplate), argument names the
  // prompt argument or template variable it completes, and complete returns the ranked values
  // (an array of strings) or { values, total?, hasMore? }. The server declares completions:{}.
  // The USER sees the suggestions (a dropdown while typing); the agent sees nothing, because
  // completion is not part of the conversation. The step is complete(ref, argument, value, { context }).
  // A reference the server does not have is -32602; a server without the capability is -32601;
  // a valid reference with no completer returns no values (not an error).
  const COMPLETION_MAX = 100;
  const normRef = (ref) => (typeof ref === 'string' ? { type: 'ref/prompt', name: ref } : ref || {});
  const refLabel = (ref) => (ref.type === 'ref/resource' ? ref.uri : ref.name);
  const sameRef = (a, b) => a.type === b.type && refLabel(a) === refLabel(b);
  const templateVars = (tpl) => [...tpl.matchAll(/\{\+?([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
  function checkCompletionDefs(def) {
    const p = [];
    for (const [name, c] of Object.entries(def.completions || {})) {
      const who = `completion ${name}`;
      const ref = normRef(c.ref);
      if (typeof c.complete !== 'function') p.push(`${who}: has no complete(state, value, ctx) function`);
      if (!c.argument) p.push(`${who}: names no argument`);
      if (ref.type === 'ref/prompt') {
        const pr = (def.prompts || {})[ref.name];
        if (!pr) p.push(`${who}: completes prompt "${ref.name}", which the sim does not declare`);
        else if (c.argument && !(pr.arguments || []).some((a) => a.name === c.argument)) p.push(`${who}: prompt ${ref.name} has no argument "${c.argument}"`);
      } else if (ref.type === 'ref/resource') {
        const t = Object.values(def.resourceTemplates || {}).find((x) => x.uriTemplate === ref.uri);
        if (!t) p.push(`${who}: completes "${ref.uri}", which is not a declared resource template`);
        else if (c.argument && !templateVars(t.uriTemplate).includes(c.argument)) p.push(`${who}: template ${ref.uri} has no variable "${c.argument}"`);
      } else p.push(`${who}: ref.type must be ref/prompt or ref/resource`);
    }
    return p;
  }
  // One completion/complete request against the simulated server. Returns { req, res, completion, problems }.
  function completeRpc(R, st) {
    const def = R.def;
    const ref = normRef(st.ref);
    const modern = !(R.conn && R.conn.ok && R.conn.era === 'legacy');
    const connected = !R.conn || R.conn.ok;
    const params = { ref, argument: { name: st.argument, value: st.value } };
    if (st.context) params.context = st.context;
    const req = { jsonrpc: '2.0', id: ++R.rpcId, method: 'completion/complete', params };
    if (modern && connected) req.params._meta = requestMeta(R.conn ? R.conn.cl : clientOf(R, {}), R.conn ? R.conn.protocol : MCP_MODERN);
    const caps = R.conn && R.conn.ok ? R.conn.srv.capabilities : serverProtocol(def, R.state).capabilities;
    const problems = [];
    let res;
    let completion = null;
    const err = (code, msg) => { res = rpcError(req.id, code, msg); };
    if (!connected) err(MCP_ERRORS.methodNotFound, `${def.server} is not connected`);
    else if (!caps.completions) err(MCP_ERRORS.methodNotFound, 'method not found: completion/complete (the server declares no completions capability)');
    else {
      let known = null; // the argument names the reference accepts
      if (ref.type === 'ref/prompt') {
        const pr = (def.prompts || {})[ref.name];
        if (!pr) err(MCP_ERRORS.invalidParams, `Invalid prompt name: ${ref.name}`);
        else known = (pr.arguments || []).map((a) => a.name);
      } else if (ref.type === 'ref/resource') {
        const t = Object.values(def.resourceTemplates || {}).find((x) => x.uriTemplate === ref.uri);
        const r = !t && Object.values(def.resources || {}).find((x) => x.uri === ref.uri);
        if (t) known = templateVars(t.uriTemplate);
        else if (r) known = [];
        else err(MCP_ERRORS.invalidParams, `Invalid resource reference: ${ref.uri}`);
      } else err(MCP_ERRORS.invalidParams, `Invalid ref type: ${ref.type}`);
      if (!res && !st.argument) err(MCP_ERRORS.invalidParams, 'Missing required argument: argument.name');
      else if (!res && !known.includes(st.argument)) err(MCP_ERRORS.invalidParams, `Unknown argument "${st.argument}" for ${refLabel(ref)}`);
      if (!res) {
        const c = Object.values(def.completions || {}).find((x) => sameRef(normRef(x.ref), ref) && x.argument === st.argument);
        let raw = [];
        try {
          raw = c ? c.complete(R.state, st.value, { context: st.context || {}, ref }) : [];
        } catch (e) { err(MCP_ERRORS.internal, e.message); }
        if (!res) {
          const o = Array.isArray(raw) ? { values: raw } : { ...(raw || { values: [] }) };
          if (!Array.isArray(o.values)) { problems.push('complete() returned no values array'); o.values = []; }
          if (o.values.some((v) => typeof v !== 'string')) problems.push('completion values must be strings');
          if (o.values.length > COMPLETION_MAX) {
            problems.push(`completion returned ${o.values.length} values; the spec allows ${COMPLETION_MAX}, so the server truncates and sets hasMore`);
            o.total = o.total !== undefined ? o.total : o.values.length;
            o.values = o.values.slice(0, COMPLETION_MAX);
            o.hasMore = true;
          }
          completion = o;
          res = { jsonrpc: '2.0', id: req.id, result: { ...(modern ? { resultType: 'complete' } : {}), completion } };
          if (modern && R.conn && R.conn.srv) res.result._meta = { [META.serverInfo]: R.conn.srv.serverInfo };
        }
      }
    }
    return { req, res, completion, problems, modern };
  }

  // The 7th argument of an expect callback: the latest event of each MCP step family, and the latest
  // meanwhile (world) event, whose log entries carry each w.call's reply as `result`.
  const lastOf = (R) => ({ listTools: R.lastList, listPrompts: R.lastPromptList, subscription: R.lastSub, resource: R.lastResource, prompt: R.lastPrompt, completion: R.lastCompletion, transport: R.lastTransport, auth: R.lastAuth, task: R.lastTask, skill: R.lastSkill, removed: R.lastRemoved, world: R.lastWorld, rest: R.lastRest, watch: R.lastWatch, worker: R.lastWorker });

  // A background watcher finishing because its event arrived (the push step). The harness adapter says what a
  // completion does (R.h.watcher); a finished task wakes an idle session, and a mid-turn one is queued.
  // Claude Code channels are for local stdio servers only. A server that offers no stdio transport has its
  // push dropped; one that offers both (the default) is delivered only as a stdio channel, which the warning says.
  function channelTransport(R, event) {
    if (R.h.channels !== 'stdio') return { drop: false, warn: null };
    const t = transportsOf(R.def);
    if (t.stdio && !t.http) return { drop: false, warn: null };
    if (t.stdio) return { drop: false, warn: `Channels need ${R.def.server} started as a local stdio subprocess; over its Streamable HTTP endpoint (${t.http.endpoint}) ${event} is not delivered. Set mcp.transports.stdio: false to model the remote deployment.` };
    const why = `channels are for local stdio servers; ${R.def.server} is remote HTTP only`;
    return { drop: true, why, warn: `${R.h.label}: ${why}, so ${R.def.server}:${event} is dropped and the idle session stays asleep. Claude Code's MCP events (public beta, opt-in) can reach a remote HTTP server, but this replay does not model them; it models a background watcher (backgroundWatch, via 'command', 'monitor' or 'hook').` };
  }

  const passes = (w, payload) => !w.filter || !!w.filter(payload);

  // A waiter's command ended with the event (via 'command'). The harness's spec says whether that wakes an idle
  // session and what reaches the agent. A relay (codex) stays running, so it is not finished by one event.
  function waiterDone(R, w, text) {
    const spec = R.h.watcher.command;
    w.open = !!spec.relay;
    const line = spec.done(w.id);
    const missing = (spec.needs || []).filter((n) => !(R.sel.optIns || []).includes(n));
    const woke = !missing.length && R.idle;
    const warn = missing.length
      ? `${R.h.label} does not tell the agent the waiter ended without ${missing.join(' and ')} (opt-ins), so the idle session stays asleep.`
      : joinWarn(
        R.idle ? null : `The session is mid-turn, so nothing wakes: the result of waiter ${w.id} is queued for the agent.`,
        spec.relay
          ? `${R.h.label} does not wake when a command ends, so this models a relay: it queues a fixed message as the user with codex queue and keeps running. It needs approval to run outside the sandbox, and it outlives the session until stopped.`
          : `Waiter ${w.id} is finished; start another backgroundWatch to hear the next ${w.event}.`,
      );
    const agent = missing.length ? null : spec.relay ? line : `${line}\n${text}`;
    return { wakes: woke, user: missing.length ? null : line, agent, warn };
  }

  function watcherDone(R, w) {
    const wd = R.h.watcher;
    w.open = false;
    const line = wd.done(w.id, w.via);
    const wk = wd.wakesIdle && typeof wd.wakesIdle === 'object' ? wd.wakesIdle[w.via] : wd.wakesIdle;
    const woke = !!(wk && R.idle);
    const unverified = wd.unverifiedWake && wd.unverifiedWake[w.via];
    // An adapter that knows what follows a completion says so (notes); otherwise the payload is unknown.
    const notes = wd.notes ? wd.notes(w.via, w.id, `${R.def.server}:${w.event}`) : [
      `Watcher ${w.id} is finished; start another backgroundWatch to hear the next ${w.event}.`,
      `${R.h.label} documents no payload for the completion notice, so whether the ${R.def.server}:${w.event} event itself reaches the agent is unknown (${wd.unknown}).`,
    ];
    return {
      wakes: woke,
      user: line,
      agent: line,
      warn: joinWarn(
        unverified && R.idle ? `Unverified: ${unverified}, so the idle session is not shown waking; the line is queued for the agent.` : null,
        woke || (unverified && R.idle) ? null : `The session is mid-turn, so nothing wakes: the completion of background task ${w.id} is queued for the agent.`,
        ...notes,
      ),
    };
  }

  // One step of a coordinator and its workers. A step the harness could not do (a second message to a lost worker, say) changes nothing
  // and carries the reason as its error.
  function execWorker(R, st) {
    const team = R.h.workers;
    const name = st.worker;
    const w = R.workers[name];
    const base = { type: 'worker', what: st.what, worker: name, user: null, parts: [] };
    const refuse = (why) => emit(R, { ...base, error: why, warn: why });
    const unknown = team.unknown[st.what];
    const said = (extra) => emit(R, { ...base, ...extra, ...(unknown ? { caveats: [unknown] } : {}) });
    // What the coordinator did to reach a worker, as it stands in the coordinator's own context.
    const lead = (call) => ({ ...(call ? { call } : {}), parts: [{ role: call ? 'assistant · tool_use' : 'assistant · to a worker', text: call ? pretty({ name: call.tool, input: call.args }) : st.text }] });
    if (st.what === 'start') {
      if (w && w.status !== 'lost') return refuse(`${name} was started already; send it a message instead.`);
      if (w) return refuse(`${name} is gone; give the worker that takes its place a name of its own.`);
      R.idle = false;
      const started = (R.workers[name] = { name, id: `agent-${Object.keys(R.workers).length + 1}`, prompt: st.text, status: 'working', last: null });
      return said({ text: st.text, user: `Worker ${name} started`, ...lead(team.start && team.start(started)) });
    }
    if (!w) return refuse(`There is no worker ${name}; startWorker comes first.`);
    if (w.status === 'lost') return refuse(`${name} is gone; start a new worker.`);
    if (st.what === 'lost') {
      w.status = 'lost';
      return said({ user: `Worker ${name} is gone`, warn: 'It ended without a report. What it handed in is on the server; nothing else of it is left.' });
    }
    if (st.what === 'message') {
      R.idle = false;
      w.status = 'working';
      return said({ text: st.text, user: `Message to ${name}`, ...lead(team.message && team.message(w, st.text)) });
    }
    if (w.status === 'idle') return refuse(`${name} has reported and is idle; messageWorker comes first.`);
    if (st.what === 'report') {
      w.status = 'idle';
      const wakes = R.idle && team.wakes === true;
      if (wakes) R.idle = false;
      return said({ text: st.text, wakes, user: `Worker ${name} reported`, parts: [{ role: `user · worker ${name}`, text: st.text }] });
    }
    const args = typeof st.args === 'function' ? st.args(w.last, R.state) : st.args;
    const r = R.conn && !R.conn.ok ? { error: `No such tool available: ${R.h.toolName(R.def.server, st.tool)}` } : callTool(R, st.tool, args, ctxOf(R, R.session, name));
    if (!r.error) w.last = r.result;
    const tdef = R.def.tools[st.tool];
    return said({
      tool: st.tool, args, result: r.result, error: r.error || null, resultText: r.error || pretty(r.result === undefined ? null : r.result),
      reqs: (tdef && tdef.implements) || [],
    });
  }

  function exec(R, st) {
    R.clock += 60000;
    if (!R.session && ['user', 'call', 'say', 'worker', 'stop', 'subscribe', 'push', 'background-watch', 'drop-watcher', 'events-list', 'events-poll', 'events-stream', 'load-skill', 'skills-list', 'skills-get', 'skill-file', 'skill-dir', 'skill-approve', 'skill-edit', 'task-complete', 'elicit', 'connect', 'list-tools', 'list-prompts', 'list-resources', 'read-resource', 'watch-resources', 'resource-notify', 'prompt', 'complete', 'listen', 'list-changed', 'resource-updated', 'end-listen', 'transport', 'mrtr', 'task-progress', 'task-input', 'task-failed', 'task-cancel', 'authorize', 'progress-call', 'log-call', 'removed', 'app'].includes(st.kind)) {
      R.session = 'live';
      R.agent = 'live';
    }
    switch (st.kind) {
      case 'scene':
        R.expecting = st.node.src.expectViolation || null;
        R.sceneNode = st.node;
        emit(R, { type: 'scene', title: st.node.title, node: st.node.id });
        break;
      case 'start': {
        R.session = st.session;
        R.agent = st.agent;
        R.env = st.env || {};
        R.idle = false;
        for (const w of Object.values(R.workers)) w.status = 'lost'; // they belong to the session that started them
        emit(R, {
          type: 'session', session: st.session, agent: st.agent, env: R.env,
          harness: R.harnessId, selection: R.sel,
          launch: launchCommand(R.harnessId, R.sel, R.env), banner: R.h.banner,
        });
        // The tool definitions (and lightweight skill catalog, if any) enter context on load,
        // after the connection when the sim models one.
        if (st.mcp) emitConnect(R, st.mcp, true);
        else emitToolDefs(R);
        fireHook(R, 'SessionStart');
        break;
      }
      case 'connect':
        emitConnect(R, st.opts || {}, true);
        break;
      case 'list-tools': {
        const transport = (st.opts && st.opts.transport) || 'stdio';
        const srv = R.conn ? R.conn.srv : serverProtocol(R.def, R.state);
        const listed = listedTools(R, transport);
        const dropped = listed.dropped;
        const pl = pagedList(R, { method: 'tools/list', key: 'tools', kind: 'tools', all: listed.kept.map(({ headers, ...d }) => d), opts: { cursor: st.opts && st.opts.cursor } });
        // What the client received: every page it followed (one page when a cursor is pinned; none on an error).
        const got = new Set(pl.entries.map((t) => t.name));
        const kept = listed.kept.filter((t) => got.has(t.name));
        const prev = R.listedNames || null;
        const names = kept.map((t) => t.name);
        const pinned = !!(st.opts && st.opts.cursor !== undefined);
        const added = prev && !pinned && !pl.err ? names.filter((n) => !prev.includes(n)) : [];
        const removed = prev && !pinned && !pl.err ? prev.filter((n) => !names.includes(n)) : [];
        if (!pinned && !pl.err) R.listedNames = names;
        const warns = dropped.map((d) => `${R.h.label} drops tool ${d.name} (Streamable HTTP): ${d.reasons.join('; ')}.`);
        if (R.conn && !R.conn.ok) warns.push(`${R.def.server} is not connected: there is no tools/list to make.`);
        R.lastList = emit(R, caveat(R, {
          type: 'tools',
          list: true,
          transport,
          tools: names,
          dropped,
          added,
          removed,
          listChanged: !!(srv.capabilities.tools && srv.capabilities.tools.listChanged),
          headers: Object.fromEntries(kept.filter((t) => t.headers).map((t) => [t.name, t.headers])),
          wire: pl.wire,
          pages: pl.pages,
          pageCaches: pl.caches,
          cache: pl.caches.length ? pl.caches[pl.caches.length - 1] : null,
          error: pl.err ? `MCP error ${pl.err.code}: ${pl.err.message}` : null,
          rpcError: pl.err || undefined,
          user: `tools/list · ${names.length} tool${names.length === 1 ? '' : 's'}${added.length ? ` · new: ${added.join(', ')}` : ''}${removed.length ? ` · gone: ${removed.join(', ')}` : ''}`,
          warn: joinWarn(...warns),
          parts: kept.length ? [toolDefinitionsPart({ ...R.def, tools: Object.fromEntries(kept.map((t) => [t.name, R.def.tools[t.name]])) }, R.harnessId)] : [],
        }, R.sup('TOOLS')));
        break;
      }
      case 'list-prompts': {
        const pl = pagedList(R, { method: 'prompts/list', key: 'prompts', kind: 'prompts', capability: 'prompts', all: promptList(R.def), opts: { cursor: st.opts && st.opts.cursor } });
        const sup = R.sup('PROMPTS');
        const names = pl.entries.map((p) => p.name);
        // Prompts are user-controlled: listing fills the slash-command menu and puts nothing in the model's context.
        R.lastTool = R.lastPromptList = emit(R, caveat(R, {
          type: 'prompts-list', prompts: names, entries: pl.entries, pages: pl.pages, pageCaches: pl.caches,
          cache: pl.caches.length ? pl.caches[pl.caches.length - 1] : null,
          error: pl.err ? `MCP error ${pl.err.code}: ${pl.err.message}` : null, rpcError: pl.err || undefined,
          wire: pl.wire, reqs: [...new Set(Object.values(R.def.prompts || {}).flatMap((x) => x.implements || []))],
          warn: sup.status === 'no' ? `${R.h.label} does not offer MCP prompts here${sup.unmet.length ? `: ${sup.unmet.join('; ')}` : ''}.` : undefined,
          user: `prompts/list · ${names.length} prompt${names.length === 1 ? '' : 's'} · ${pl.pages} page${pl.pages === 1 ? '' : 's'}`,
          parts: [],
        }, sup));
        break;
      }
      case 'transport':
        runTransport(R, st);
        break;
      case 'user':
        R.idle = false;
        emit(R, { type: 'user', text: st.text, parts: [{ role: 'user', text: st.text }] });
        fireHook(R, 'UserPromptSubmit');
        break;
      case 'rest': {
        if (!st.actor) R.idle = false; // an actor's call is not the agent's turn
        let req = st.req;
        let r;
        try {
          if (typeof req === 'function') req = req(R.last, R.state);
          r = callRest(R, st.endpoint, req, st.actor ? { ...ctxOf(R, st.actor, st.actor), principal: principalOf(R, st.actor) } : ctxOf(R, R.session, R.agent));
        } catch (e) {
          r = { error: `scenario could not build the request: ${e.message}`, status: 400, parsed: parseRestEndpoint(st.endpoint) };
          req = {};
        }
        if (!r.error) R.last = r.result;
        const found = findRestEndpoint(R.def, st.endpoint);
        const ep = found ? found.ep : null;
        const reqText = `${r.parsed.endpoint}${req && Object.keys(req).length ? ` ${JSON.stringify(req)}` : ''}`;
        const resText = r.error ? `${r.status} Error: ${r.error}` : `${r.status} ${pretty(r.result === undefined ? null : r.result)}`;
        const restEv = {
          type: 'rest',
          endpoint: r.parsed.endpoint,
          method: r.parsed.method,
          path: r.parsed.path,
          req,
          status: r.status,
          result: r.result,
          error: r.error || null,
          reqs: (ep && ep.implements) || [],
          parts: [
            { role: 'rest · request', text: reqText },
            { role: 'rest · response', text: resText },
          ],
        };
        if (r.challenge) {
          restEv.challenge = r.challenge;
          restEv.warn = challengeWarn(r.challenge);
        }
        if (st.actor) {
          // The service's call: not the agent's, so none of it enters the agent's context.
          restEv.actor = st.actor;
          restEv.parts = [];
        }
        const who = R.principals[st.actor || R.session];
        if (serverAuth(R.def) && who) restEv.principal = who.subject;
        R.lastTool = R.lastRest = emit(R, restEv);
        break;
      }
      case 'call': {
        R.idle = false;
        let args = st.args;
        let r;
        const tdef = R.def.tools[st.tool];
        const name = R.h.toolName(R.def.server, st.tool);
        let wire;
        let rpcErr = null;
        let norm = null;
        const mcpResult = (x) => (tdef && tdef.resultKind === 'mcp' && !x.error ? (norm = normalizeCallResult(tdef, x.result)) : null);
        let taskTicket = null;
        try {
          if (typeof args === 'function') args = args(R.last, R.state);
          if (R.conn && !R.conn.ok) {
            // The server never connected, so the harness has no such tool to call.
            r = { error: `No such tool available: ${name}` };
          } else if (R.conn) {
            const req = { jsonrpc: '2.0', id: ++R.rpcId, method: 'tools/call', params: { name: st.tool, arguments: args || {} } };
            if (R.conn.era === 'modern') req.params._meta = requestMeta(R.conn.cl, R.conn.protocol);
            let res = toolCallPreflight(R, tdef, st.tool, req);
            if (res) {
              rpcErr = res.error;
              r = { error: `MCP error ${res.error.code}: ${res.error.message}` };
            } else {
              r = callTool(R, st.tool, args, ctxOf(R, R.session, R.agent));
              // A run() that throws rpcFail answers with a JSON-RPC error, not an isError result.
              if (r.rpc && R.conn.era === 'modern') {
                res = { jsonrpc: '2.0', id: req.id, error: r.rpc };
                rpcErr = r.rpc;
                r = { error: `MCP error ${r.rpc.code}: ${r.rpc.message}` };
              }
            }
            if (!res) {
              const n = mcpResult(r);
              const text = r.error || pretty(r.result === undefined ? null : r.result);
              let result = n ? { ...n.result } : { content: [{ type: 'text', text }] };
              if (r.error) result.isError = true;
              if (R.conn.era === 'modern' && tdef && tdef.async && !r.error) {
                // CreateTaskResult: the task is durably created before this response is sent.
                const h = r.result && typeof r.result === 'object' ? r.result : {};
                const spec = tdef.task || {};
                const now = new Date(R.clock).toISOString();
                taskTicket = {
                  taskId: h.taskId || `task-${R.step}`, status: 'working', statusMessage: h.statusMessage,
                  createdAt: now, lastUpdatedAt: now,
                  ttlMs: spec.ttlMs === undefined ? 3600000 : spec.ttlMs,
                  pollIntervalMs: spec.pollIntervalMs === undefined ? 5000 : spec.pollIntervalMs,
                };
                result = { resultType: 'task', ...taskSnapshot(taskTicket) };
              } else if (R.conn.era === 'modern') {
                result.resultType = 'complete';
              }
              if (R.conn.era === 'modern') result._meta = { [META.serverInfo]: R.conn.srv.serverInfo };
              res = { jsonrpc: '2.0', id: req.id, result };
            }
            wire = [{ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res }];
          } else {
            r = callTool(R, st.tool, args, ctxOf(R, R.session, R.agent));
            mcpResult(r);
          }
        } catch (e) {
          r = { error: `scenario could not build the arguments: ${e.message}` };
          args = {};
        }
        // A call step scripts no client answers, so an input_required result cannot be completed.
        if (!r.error && isInputRequired(r.result)) r = { error: `${R.def.server} answered input_required, which a call step cannot answer; script the client's answers with an mrtr step` };
        if (!r.error) R.last = norm ? norm.result : r.result;
        // A resultKind 'mcp' tool: the model reads the content blocks, not a pretty-printed value.
        const resultText = r.error ? `Error: ${r.error}` : norm ? norm.text : pretty(r.result === undefined ? null : r.result);
        const isAsyncTask = !r.error && tdef && tdef.async;
        if (isAsyncTask && (taskTicket || (r.result && r.result.taskId))) {
          const now = new Date(R.clock).toISOString();
          const spec = tdef.task || {};
          const t = taskTicket || {
            taskId: r.result.taskId, status: r.result.status || 'working', statusMessage: r.result.statusMessage,
            createdAt: now, lastUpdatedAt: now,
            ttlMs: spec.ttlMs === undefined ? 3600000 : spec.ttlMs,
            pollIntervalMs: spec.pollIntervalMs === undefined ? 5000 : spec.pollIntervalMs,
          };
          R.tasks[t.taskId] = { ...t, tool: st.tool, inputs: {}, keys: [], followed: true };
        }
        const supTools = R.sup('TOOLS');
        const sups = [supTools];
        if (tdef && tdef.async) sups.push(R.sup('TASKS'));
        const legacyTask = tdef && tdef.async && R.conn && R.conn.ok && R.conn.era === 'legacy';
        const toolEv = {
          type: 'tool',
          tool: st.tool,
          args,
          result: norm ? norm.result : r.result,
          error: r.error || null,
          asyncTask: !!isAsyncTask,
          resultText,
          reqs: (tdef && tdef.implements) || [],
          parts: [
            { role: 'assistant · tool_use', text: JSON.stringify({ name, input: args }) },
            { role: isAsyncTask ? 'user · task_handle (MCP Task)' : 'user · tool_result', text: resultText },
          ],
        };
        // Only set when the sim models the protocol layer, so tool events without one keep their shape.
        if (wire) toolEv.wire = wire;
        if (r.challenge) {
          toolEv.challenge = r.challenge;
          toolEv.warn = joinWarn(toolEv.warn, challengeWarn(r.challenge));
        }
        if (serverAuth(R.def) && R.principals[R.session]) toolEv.principal = R.principals[R.session].subject;
        if (rpcErr) {
          // A JSON-RPC error is a protocol failure; a tool that ran and failed is an isError result the model reads.
          toolEv.errorKind = 'protocol';
          const pol = errorPolicy(rpcErr.code);
          toolEv.rpcError = rpcErr;
          toolEv.errorPolicy = pol;
          if (!pol.ok) toolEv.warn = joinWarn(toolEv.warn, pol.note);
        } else if (r.error && R.conn && R.conn.ok) {
          toolEv.errorKind = 'execution';
          toolEv.isError = true;
        }
        if (norm) {
          // A resultKind 'mcp' tool may itself answer isError: that is an execution failure too.
          toolEv.isError = !!norm.result.isError;
          if (norm.result.isError && !rpcErr) toolEv.errorKind = 'execution';
          if ('structuredContent' in norm.result) toolEv.structuredContent = norm.result.structuredContent;
          toolEv.contentTypes = (norm.result.content || []).map((b) => b && b.type);
          if (norm.problems.length) toolEv.warn = joinWarn(toolEv.warn, `Tool result problems: ${norm.problems.join('; ')}.`);
        }
        // Only set when the harness cannot call tools, so ordinary tool events keep their shape.
        if (supTools.status === 'no') toolEv.warn = joinWarn(toolEv.warn, `${R.h.label} does not offer MCP tools here${supTools.unmet.length ? `: ${supTools.unmet.join('; ')}` : ''}.`);
        if (legacyTask) toolEv.warn = joinWarn(toolEv.warn, `${st.tool} is an MCP task, but the tasks extension is negotiated per request on a 2026-07-28 connection; over a legacy initialize connection the server cannot return a CreateTaskResult.`);
        R.lastTool = emit(R, caveat(R, toolEv, ...sups));
        break;
      }
      case 'elicit': {
        // A single-round MRTR call, run on mrtrLoop: the engine plays the server's first answer
        // (input_required asking for this one elicitation, key "ask") and the tool, written against
        // ctx.elicitation, runs on the retry that carries the user's answer.
        R.idle = false;
        const req = typeof st.request === 'function' ? st.request(R.last, R.state) : st.request;
        const ans = typeof st.answer === 'function' ? st.answer(R.last, R.state) : st.answer;
        const mode = req.mode || 'form';
        const sup = R.sup(`ELICITATION.${mode === 'url' ? 'url' : 'form'}`);
        let warn = null;
        if (sup.status === 'no') warn = `${R.h.label} does not declare ${mode}-mode elicitation here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}; the server must not send it.`;
        const rs = `rs-${R.step}`;
        const params = mode === 'url' ? { mode: 'url', url: req.url, message: req.message } : { message: req.message, requestedSchema: req.requestedSchema };
        const loop = mrtrLoop({
          // No connection is modelled here, so the client capability rule is not checked (caps null).
          caps: null,
          maxRounds: 2,
          // The checks run against the request as the sim wrote it (params is the wire projection).
          send: (round, responses, state) => (round === 1
            ? { ir: { inputRequests: { ask: { method: 'elicitation/create', params: req } }, requestState: rs } }
            : { out: callTool(R, st.tool, st.args, { ...ctxOf(R, R.session, R.agent), elicitation: ans, round, inputResponses: responses, requestState: state }) }),
          answer: () => ({ ask: ans }),
        });
        // The same checks as before, worded without the MRTR round/key prefix.
        const problems = loop.problems.map((p) => p.text);
        const r = loop.final.out;
        if (!r.error) R.last = r.result;
        const resultText = r.error ? `Error: ${r.error}` : pretty(r.result === undefined ? null : r.result);
        // The agent sees only the tool's final result. Flag a secret the user typed that the tool echoed back.
        const typed = ans && ans.content ? Object.entries(ans.content).filter(([k]) => SECRET_NAME.test(k)).map(([, v]) => String(v)) : [];
        if (typed.some((v) => v && resultText.includes(v))) problems.push('the tool result echoes a secret the user typed to the agent');
        let host = null;
        if (mode === 'url') host = urlHost(req.url);
        const tdef = R.def.tools[st.tool];
        const name = R.h.toolName(R.def.server, st.tool);
        const ev = {
          type: 'elicit', tool: st.tool, args: st.args, mode, host, action: ans && ans.action,
          request: req, answer: ans, problems, result: r.result, error: r.error || null, resultText,
          wire: {
            inputRequired: { resultType: 'input_required', inputRequests: { ask: { method: 'elicitation/create', params } }, requestState: rs },
            retry: { inputResponses: { ask: ans }, requestState: rs },
          },
          reqs: (tdef && tdef.implements) || [],
          warn: joinWarn(warn, problems.length ? `Elicitation problems: ${problems.join('; ')}.` : null),
          parts: [
            { role: 'assistant · tool_use', text: JSON.stringify({ name, input: st.args }) },
            { role: 'user · tool_result', text: resultText },
          ],
        };
        if (!ev.warn) delete ev.warn;
        R.lastTool = emit(R, caveat(R, ev, sup));
        break;
      }
      case 'list-resources': {
        const l = listResources(R, st);
        const sup = R.sup('RESOURCES');
        const shown = l.entries.filter((e) => !(e.annotations && Array.isArray(e.annotations.audience) && !e.annotations.audience.includes('user')));
        const label = (e) => (st.templates ? e.uriTemplate : e.uri);
        const ids = Object.values((st.templates ? R.def.resourceTemplates : R.def.resources) || {}).flatMap((x) => x.implements || []);
        const warn = sup.status === 'no' ? `${R.h.label} does not offer MCP resources here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}.` : undefined;
        R.lastTool = R.lastResource = emit(R, caveat(R, {
          type: 'resources-list', templates: !!st.templates, entries: l.entries, shown: shown.map(label), pages: l.pages,
          cache: l.cache, pageCaches: l.caches, error: l.err ? `MCP error ${l.err.code}: ${l.err.message}` : null, rpcError: l.err || undefined,
          wire: l.wire, reqs: [...new Set(ids)], warn,
          // Resources are application-driven: listing fills the user's picker and nothing enters the model's context.
          parts: [],
        }, sup));
        break;
      }
      case 'read-resource': {
        R.idle = false;
        const r = readResource(R, st);
        const sup = R.sup('RESOURCES');
        const ok = !!r.res.result;
        const contents = ok ? r.res.result.contents || [] : [];
        const problems = [];
        if (ok && !contents.length) problems.push('resources/read returned empty contents; a missing resource must be an error');
        const ann = (r.src && r.src.annotations) || {};
        const aud = Array.isArray(ann.audience) ? ann.audience : null;
        if (aud && st.by === 'user' && !aud.includes('user')) problems.push('annotated audience is assistant only; a host should not offer this resource to the user');
        if (aud && st.by === 'agent' && !aud.includes('assistant')) problems.push('annotated audience is user only; a host should not feed this resource to the model on its own');
        problems.push(...r.mrtr.problems.map(inputProblem));
        const deprecations = inputRequestDeprecations(r.mrtr.rounds, R.conn && R.conn.ok ? R.conn.era : null);
        const text = ok ? contentsText(contents) : `Error: MCP error ${r.res.error.code}: ${r.res.error.message}`;
        const agentParts = [{ role: 'assistant · resources/read', text: JSON.stringify({ uri: st.uri }) }, { role: 'user · tool_result', text }];
        const parts = st.by === 'agent' ? agentParts : ok ? [{ role: `user · attached resource ${st.uri}`, text }] : [];
        const ev = {
          type: 'resource', uri: st.uri, by: st.by, ok, contents, resultText: text, problems,
          error: ok ? null : `MCP error ${r.res.error.code}: ${r.res.error.message}`,
          rpcError: ok ? undefined : r.res.error, declined: r.declined || undefined,
          inputRequired: r.wire.length > 2 ? r.wire[1].msg.result : undefined, answer: r.answer,
          cache: ok && r.res.result.ttlMs !== undefined ? { ttlMs: r.res.result.ttlMs, cacheScope: r.res.result.cacheScope } : null,
          wire: r.wire, reqs: (r.src && r.src.implements) || [], parts,
          warn: joinWarn(sup.status === 'no' ? `${R.h.label} does not offer MCP resources here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}.` : null, problems.length ? `Resource problems: ${problems.join('; ')}.` : null, ...deprecations.map(flagText)) || undefined,
          ...(deprecations.length ? { deprecations } : {}),
        };
        R.lastTool = R.lastResource = emit(R, caveat(R, ev, sup));
        break;
      }
      case 'watch-resources': {
        const w = watchResources(R, st);
        const sup = R.sup('SUBSCRIPTIONS.listen_rpc');
        R.lastSub = R.lastResource = emit(R, caveat(R, {
          type: 'resource-watch', uris: st.uris, list: st.list, problems: w.problems, wire: w.wire, reqs: [], parts: [],
          id: w.listen.id, name: w.listen.name, ok: w.listen.ok, ack: w.listen.ack, dropped: w.listen.dropped,
          warn: joinWarn(sup.status === 'no' ? `${R.h.label} does not offer subscriptions/listen here.` : null, w.problems.length ? w.problems.join('; ') + '.' : null) || undefined,
        }, sup));
        break;
      }
      case 'resource-notify': {
        const n = resourceNotifyWire(R, st);
        R.lastTool = R.lastSub = R.lastResource = emit(R, {
          type: 'resource-notify', what: st.what, uri: st.uri, delivered: n.delivered, to: n.to, why: n.why, wire: n.wire, reqs: [], parts: [],
          warn: n.delivered ? undefined : `The notification is dropped: ${n.why}.`,
        });
        break;
      }
      case 'prompt': {
        // prompts/get, run on mrtrLoop (the one MRTR implementation): a prompt's get() may answer
        // ctx.inputRequired({ inputRequests?, requestState? }) and the client retries prompts/get as a
        // new request carrying inputResponses and the requestState echoed unchanged. st.answers
        // scripts the client's side exactly as the mrtr step does. A prompt that completes at once
        // is one round, and its event has the shape it always had.
        R.idle = false;
        const srv = R.def.server;
        const pdef = (R.def.prompts || {})[st.prompt];
        const cmdFn = PROMPT_COMMANDS[R.harnessId];
        let args = st.args;
        if (typeof args === 'function') args = args(R.last, R.state);
        args = args || {};
        const command = cmdFn ? cmdFn(srv, st.prompt) : null;
        const argText = Object.values(args).map(String).join(' ');
        const typed = `${command || `${srv}/${st.prompt}`}${argText ? ` ${argText}` : ''}`;
        const sup = R.sup('PROMPTS');
        const problems = [];
        for (const [k, v] of Object.entries(args)) if (typeof v !== 'string') problems.push(`argument "${k}" is not a string (prompt arguments are string values)`);
        const hasCap = !!(R.conn ? R.conn.srv.capabilities : serverProtocol(R.def, R.state).capabilities).prompts;
        const conn = R.conn;
        const caps = conn && conn.ok ? (conn.cl.capabilities || {}) : ((st.opts && st.opts.capabilities) || null);
        const answers = st.answers || [];
        // One prompts/get round: a new, independent request each time (a new JSON-RPC id).
        const send = (round, responses, state) => {
          const req = { jsonrpc: '2.0', id: R.conn ? ++R.rpcId : 0, method: 'prompts/get', params: { name: st.prompt, arguments: args } };
          let rpcErr = null;
          let result = null;
          let ir = null;
          let res = null;
          if (R.conn && !R.conn.ok) {
            rpcErr = { code: 0, message: `${srv} is not connected` };
          } else {
            if (R.conn && R.conn.era === 'modern') {
              req.params._meta = requestMeta(R.conn.cl, R.conn.protocol);
              res = answerRpc(R.conn.srv, req);
            }
            if (responses !== undefined) req.params.inputResponses = responses;
            if (state !== undefined) req.params.requestState = state;
            if (res) rpcErr = res.error;
            else if (!hasCap) rpcErr = { code: MCP_ERRORS.methodNotFound, message: 'method not found: prompts/get (the server declares no prompts capability)' };
            else if (!pdef) rpcErr = { code: MCP_ERRORS.invalidParams, message: `Invalid prompt name: ${st.prompt}` };
            else {
              const missing = (pdef.arguments || []).filter((a) => a.required && (args[a.name] === undefined || args[a.name] === '')).map((a) => a.name);
              if (missing.length) rpcErr = { code: MCP_ERRORS.invalidParams, message: `Missing required argument: ${missing.join(', ')}` };
              else {
                try {
                  const raw = pdef.get(R.state, args, { ...ctxOf(R, R.session, R.agent), round, inputResponses: responses || null, requestState: state, clientCapabilities: caps || {} });
                  if (isInputRequired(raw)) {
                    ir = {};
                    if (raw.inputRequests !== undefined) ir.inputRequests = raw.inputRequests;
                    if (raw.requestState !== undefined) ir.requestState = raw.requestState;
                  } else {
                    result = normalizePromptResult(raw);
                    problems.push(...checkPromptResult(result));
                  }
                } catch (e) {
                  rpcErr = e && e.rpc ? e.rpc : { code: MCP_ERRORS.internal, message: e.message };
                }
              }
            }
          }
          let body = null;
          if (R.conn && R.conn.ok) {
            body = rpcErr ? rpcError(req.id, rpcErr.code, rpcErr.message)
              : ir ? { jsonrpc: '2.0', id: req.id, result: { resultType: 'input_required', ...ir } }
                : { jsonrpc: '2.0', id: req.id, result: R.conn.era === 'modern' ? { resultType: 'complete', ...result, _meta: { [META.serverInfo]: R.conn.srv.serverInfo } } : result };
          }
          if (ir) return { req, res: body, ir };
          return { req, res: body, out: rpcErr ? { error: rpcErr.message, rpcErr } : { result }, ...(rpcErr && body ? { rpc: rpcErr } : {}) };
        };
        const loop = mrtrLoop({
          send, caps,
          answer: (reqs, round, requestState, asked) => (typeof answers === 'function' ? answers(reqs, round, R.state, requestState) : answers[asked]),
        });
        const { rounds, stopped } = loop;
        // Only a prompt that actually asked for input brings in the MRTR row and the rounds.
        const asked = rounds.some((rd) => rd.resultType === 'input_required');
        const sups = [sup];
        const warns = [];
        const notes = [...loop.notes];
        if (asked) {
          sups.push(R.sup('MRTR'));
          const supFor = { 'sampling/createMessage': 'DEPRECATED.sampling', 'roots/list': 'DEPRECATED.roots' };
          for (const rd of rounds) {
            for (const rq of Object.values(rd.inputRequests || {})) {
              const m = rq && rq.method;
              const key = m === 'elicitation/create' ? `ELICITATION.${(rq.params || {}).mode === 'url' ? 'url' : 'form'}` : supFor[m];
              if (!key) continue;
              const s = R.sup(key);
              if (!sups.includes(s)) sups.push(s);
              if (s.status === 'no') warns.push(`${R.h.label} does not answer ${m}${m === 'elicitation/create' ? ` (${(rq.params || {}).mode || 'form'} mode)` : ''} here${s.unmet.length ? ` (${s.unmet.join('; ')})` : ''}.`);
            }
          }
          if (conn && conn.ok && conn.era === 'legacy') warns.push(`The connection is legacy (${conn.protocol}): input_required does not exist before 2026-07-28, where a server sends roots/list, sampling/createMessage and elicitation/create as requests of its own.`);
          if (!caps) notes.push('No connection or opts.capabilities modelled, so the client\'s declared capabilities are unknown and the capability rule is not checked.');
        }
        problems.push(...loop.problems.map(inputProblem));
        const deprecations = asked ? inputRequestDeprecations(rounds, conn ? conn.era : null) : [];
        for (const f of deprecations) warns.push(flagText(f));
        let rpcErr = null;
        let result = null;
        if (stopped) {
          const last = rounds[rounds.length - 1];
          rpcErr = { code: 0, message: `${srv} needs input the client did not provide (input_required in round ${last.round}); the client stopped retrying` };
          warns.push(`What ${R.h.label} shows when it abandons an input_required prompts/get is undocumented; shown as an error and nothing enters the conversation.`);
        } else if (loop.final.out.error) rpcErr = loop.final.out.rpcErr;
        else result = loop.final.out.result;
        const wire = R.conn && R.conn.ok ? loop.exchanges.flatMap((x) => [{ dir: 'client → server', msg: x.req }, { dir: 'server → client', msg: x.res }]) : null;
        const parts = rpcErr ? [] : result.messages.map((m) => ({
          role: `${m.role} · mcp prompt ${srv}/${st.prompt}`,
          text: promptBlockText(m.content),
        }));
        if (sup.status === 'no') warns.unshift(`${R.h.label} does not offer MCP prompts here${sup.unmet.length ? `: ${sup.unmet.join('; ')}` : ''}.`);
        if (!command) warns.push(`${R.h.label}: how a user invokes an MCP prompt is undocumented; shown as a neutral command.`);
        if (problems.length) warns.push(`Prompt problems: ${problems.join('; ')}.`);
        const title = pdef && pdef.title ? ` (${pdef.title})` : '';
        const after = asked && !rpcErr ? ` after ${rounds.length} round${rounds.length === 1 ? '' : 's'}` : '';
        const ev = {
          type: 'prompt', prompt: st.prompt, args, command: typed,
          description: (result && result.description) || (pdef && pdef.description) || null,
          result, error: rpcErr ? (stopped ? rpcErr.message : `MCP error ${rpcErr.code}: ${rpcErr.message}`) : null,
          ...(rpcErr && !stopped ? { rpcError: rpcErr } : {}),
          problems,
          user: rpcErr ? `${typed}\n⎿ ${srv}: ${rpcErr.message}` : `${typed}\n⎿ ${result.messages.length} message${result.messages.length === 1 ? '' : 's'} from ${srv}${title}${after}`,
          warn: joinWarn(...warns),
          reqs: (pdef && pdef.implements) || [],
          parts,
        };
        // The rounds stay between client, user and server; the agent sees only the final messages.
        if (asked) Object.assign(ev, { rounds, stopped, completed: !rpcErr, notes, ...(deprecations.length ? { deprecations } : {}) });
        if (wire) ev.wire = wire;
        if (!ev.warn) delete ev.warn;
        R.lastPrompt = emit(R, caveat(R, ev, ...sups));
        break;
      }
      case 'mrtr': {
        R.idle = false;
        const tdef = R.def.tools[st.tool];
        const name = R.h.toolName(R.def.server, st.tool);
        const conn = R.conn;
        const caps = conn ? (conn.cl.capabilities || {}) : (st.opts.capabilities || null);
        const notes = [];
        const warns = [];
        const wire = [];
        const sups = [R.sup('TOOLS'), R.sup('MRTR')];
        const supFor = { 'sampling/createMessage': 'DEPRECATED.sampling', 'roots/list': 'DEPRECATED.roots' };
        let args = st.args;
        let r = null;
        let rpcErr = null;
        let norm = null;
        try {
          if (typeof args === 'function') args = args(R.last, R.state);
        } catch (e) {
          r = { error: `scenario could not build the arguments: ${e.message}` };
          args = {};
        }
        if (!r && conn && !conn.ok) r = { error: `No such tool available: ${name}` };
        if (!r && conn && conn.era === 'legacy') warns.push(`The connection is legacy (${conn.protocol}): input_required does not exist before 2026-07-28, where a server sends roots/list, sampling/createMessage and elicitation/create as requests of its own.`);
        if (!r && !caps) notes.push('No connection or opts.capabilities modelled, so the client\'s declared capabilities are unknown and the capability rule is not checked.');
        // One tools/call round: a new, independent request each time (a new JSON-RPC id, never cached).
        const send = (round, responses, state) => {
          const params = { name: st.tool, arguments: args || {} };
          if (conn && conn.era === 'modern') params._meta = requestMeta(conn.cl, conn.protocol);
          if (responses !== undefined) params.inputResponses = responses;
          if (state !== undefined) params.requestState = state;
          const req = { jsonrpc: '2.0', id: ++R.rpcId, method: 'tools/call', params };
          const pre = conn ? toolCallPreflight(R, tdef, st.tool, req) : null;
          if (pre) return { req, res: pre, pre: true, rpc: pre.error, out: { error: `MCP error ${pre.error.code}: ${pre.error.message}` } };
          const ctx = { ...ctxOf(R, R.session, R.agent), round, inputResponses: responses || null, requestState: state, clientCapabilities: caps || {} };
          const out = callTool(R, st.tool, args, ctx);
          // A run() that throws rpcFail answers with a JSON-RPC error, not an isError result.
          if (out.rpc && conn && conn.era === 'modern') return { req, res: { jsonrpc: '2.0', id: req.id, error: out.rpc }, rpc: out.rpc, out: { error: `MCP error ${out.rpc.code}: ${out.rpc.message}` } };
          if (out.error || !isInputRequired(out.result)) {
            norm = tdef && tdef.resultKind === 'mcp' && !out.error ? normalizeCallResult(tdef, out.result) : null;
            const result = norm ? { ...norm.result } : { content: [{ type: 'text', text: out.error || pretty(out.result === undefined ? null : out.result) }] };
            if (out.error) result.isError = true;
            if (conn && conn.era === 'modern') {
              result.resultType = 'complete';
              result._meta = { [META.serverInfo]: conn.srv.serverInfo };
            }
            return { req, res: { jsonrpc: '2.0', id: req.id, result }, out };
          }
          const ir = out.result;
          const result = { resultType: 'input_required' };
          if (ir.inputRequests !== undefined) result.inputRequests = ir.inputRequests;
          if (ir.requestState !== undefined) result.requestState = ir.requestState;
          return { req, res: { jsonrpc: '2.0', id: req.id, result }, ir };
        };
        const loop = r ? { rounds: [], exchanges: [], stopped: false, problems: [], notes: [] } : mrtrLoop({
          send, caps,
          answer: (reqs, round, requestState, asked) => (typeof st.answers === 'function' ? st.answers(reqs, round, R.state, requestState) : st.answers[asked]),
        });
        for (const x of loop.exchanges) wire.push({ dir: 'client → server', msg: x.req }, { dir: 'server → client', msg: x.res });
        const { rounds, stopped } = loop;
        notes.push(...loop.notes);
        const problems = loop.problems.map(inputProblem);
        for (const rd of rounds) {
          for (const rq of Object.values(rd.inputRequests || {})) {
            const m = rq && rq.method;
            const key = m === 'elicitation/create' ? `ELICITATION.${(rq.params || {}).mode === 'url' ? 'url' : 'form'}` : supFor[m];
            if (!key) continue;
            const s = R.sup(key);
            if (!sups.includes(s)) sups.push(s);
            if (s.status === 'no') warns.push(`${R.h.label} does not answer ${m}${m === 'elicitation/create' ? ` (${(rq.params || {}).mode || 'form'} mode)` : ''} here${s.unmet.length ? ` (${s.unmet.join('; ')})` : ''}.`);
          }
        }
        const deprecations = inputRequestDeprecations(rounds, conn ? conn.era : null);
        for (const f of deprecations) warns.push(flagText(f));
        if (!r && loop.final && loop.final.rpc) rpcErr = loop.final.rpc;
        if (stopped) {
          const last = rounds[rounds.length - 1];
          r = { error: `${R.def.server} needs input the client did not provide (input_required in round ${last.round}); the client stopped retrying` };
          warns.push(`What ${R.h.label} tells the model when it abandons an input_required call is undocumented; shown as a tool error.`);
        } else if (!r) r = loop.final.out;
        if (!r.error) R.last = norm ? norm.result : r.result;
        const resultText = r.error ? `Error: ${r.error}` : norm ? norm.text : pretty(r.result === undefined ? null : r.result);
        const ev = {
          type: 'mrtr', tool: st.tool, args, rounds,
          completed: !stopped && !r.error, stopped,
          result: norm ? norm.result : r.result, error: r.error || null, resultText, problems, notes, wire,
          reqs: (tdef && tdef.implements) || [],
          ...(deprecations.length ? { deprecations } : {}),
          warn: joinWarn(...warns, problems.length ? `MRTR problems: ${problems.join('; ')}.` : null),
          // The agent sees one tool call and its final result; the rounds stay between client and server.
          parts: [
            { role: 'assistant · tool_use', text: JSON.stringify({ name, input: args }) },
            { role: 'user · tool_result', text: resultText },
          ],
        };
        if (rpcErr) {
          ev.rpcError = rpcErr;
          ev.errorKind = 'protocol';
          ev.errorPolicy = errorPolicy(rpcErr.code);
          if (!ev.errorPolicy.ok) ev.warn = joinWarn(ev.warn, ev.errorPolicy.note);
        } else if (r.error && !stopped && conn && conn.ok) ev.errorKind = 'execution';
        if (!ev.warn) delete ev.warn;
        R.lastTool = emit(R, caveat(R, ev, ...sups));
        break;
      }
      case 'progress-call':
        execProgressCall(R, st);
        break;
      case 'log-call':
        execLogCall(R, st);
        break;
      case 'removed':
        execRemoved(R, st);
        break;
      case 'authorize':
        if (!(st.opts && st.opts.actor)) R.idle = false;
        execAuthorize(R, st.opts);
        // A service's sign-in is its own (opts.actor), not the agent session's.
        if (st.opts && st.opts.actor && R.lastAuth) R.lastAuth.actor = st.opts.actor;
        break;
      case 'app': {
        R.idle = false;
        const tdef = R.def.tools[st.tool];
        const name = R.h.toolName(R.def.server, st.tool);
        const ui = (tdef && tdef.ui) || null;
        const res = ui && ui.resourceUri && R.def.uiResources ? R.def.uiResources[ui.resourceUri] : null;
        const problems = [...checkAppDef(R.def, st.tool)];
        const sup = R.sup('APPS');
        // The client must advertise the extension when the sim models the connection.
        const ext = R.conn && R.conn.cl ? ((R.conn.cl.capabilities || {}).extensions || {})[UI_EXT] : null;
        const advertised = !R.conn || !!ext;
        const mimeOk = !R.conn || (ext && [].concat(ext.mimeTypes || []).includes(APP_MIME));
        const renders = sup.status !== 'no' && advertised && mimeOk && !!res;
        let warn = null;
        if (sup.status === 'no') warn = `${R.h.label} does not render MCP Apps here${sup.unmet.length ? ` (${sup.unmet.join('; ')})` : ''}; the user sees only the tool's text result.`;
        else if (!advertised) warn = `The client did not advertise ${UI_EXT}, so the host renders nothing and the server should not register UI tools; the user sees only the text result.`;
        else if (!mimeOk) warn = `The client's ${UI_EXT} capability does not list ${APP_MIME}; the host renders nothing.`;
        const r = R.conn && !R.conn.ok ? { error: `No such tool available: ${name}` } : callTool(R, st.tool, st.args, ctxOf(R, R.session, R.agent));
        if (!r.error) R.last = r.result;
        const resultText = r.error ? `Error: ${r.error}` : pretty(r.result === undefined ? null : r.result);
        const parts = [
          { role: 'assistant · tool_use', text: JSON.stringify({ name, input: st.args }) },
          { role: 'user · tool_result', text: resultText },
        ];
        const bridge = [];
        const log = [];
        let context = null;
        // Display modes and teardown are opt-in: nothing below shows up in a trace that uses neither
        // (ui.displayModes = the app's availableDisplayModes, def.uiHost.availableDisplayModes = the host's).
        const appModes = ui && Array.isArray(ui.displayModes) ? ui.displayModes : null;
        const hostModes = R.def.uiHost && Array.isArray(R.def.uiHost.availableDisplayModes) ? R.def.uiHost.availableDisplayModes : null;
        let mode = 'inline';
        const modeHistory = ['inline'];
        let modesUsed = !!(appModes || hostModes);
        let teardown = null;
        if (renders) {
          bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { appInfo: { name: ui.resourceUri }, ...(appModes ? { appCapabilities: { availableDisplayModes: appModes } } : {}), protocolVersion: UI_PROTOCOL } } });
          bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id: 1, result: { hostInfo: { name: R.h.label }, hostContext: { displayMode: 'inline', ...(hostModes ? { availableDisplayModes: hostModes } : {}) } } } });
          bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', method: 'ui/notifications/initialized' } });
          bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: st.args } } });
          bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: resultText }] } } });
        }
        let n = 1;
        for (const it of st.interactions || []) {
          const id = ++n;
          if (!renders) { problems.push('app interaction ignored: nothing is rendered'); break; }
          if (teardown) { problems.push('app interaction ignored: the app was torn down'); break; }
          if (it.displayMode !== undefined) {
            // ui/request-display-mode: the host answers with the mode actually set (the current one when it declines).
            const want = String(it.displayMode);
            modesUsed = true;
            bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id, method: 'ui/request-display-mode', params: { mode: want } } });
            let why = null;
            if (!UI_DISPLAY_MODES.includes(want)) why = `unknown display mode "${want}" (inline, fullscreen or pip)`;
            else if (appModes && !appModes.includes(want)) why = `the app did not declare "${want}" in appCapabilities.availableDisplayModes; the host declines`;
            else if (hostModes && !hostModes.includes(want)) why = `${R.h.label} does not offer display mode "${want}" (HostContext.availableDisplayModes); the host keeps "${mode}"`;
            if (why) problems.push(why);
            const changed = !why && want !== mode;
            if (changed) { mode = want; modeHistory.push(mode); }
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, result: { mode } } });
            if (changed) bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: mode } } });
          } else if (it.teardown !== undefined) {
            // ui/resource-teardown: the host asks, the app answers (result {} or an error), then the host removes the iframe.
            const reason = it.teardown === true ? 'host teardown' : String(it.teardown);
            const err = it.fail ? (it.fail === true ? 'Teardown error' : String(it.fail)) : null;
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, method: 'ui/resource-teardown', params: { reason } } });
            bridge.push({ dir: 'app → host', msg: err ? rpcError(id, -32000, err) : { jsonrpc: '2.0', id, result: {} } });
            teardown = { reason, ok: !err, error: err };
            if (err) problems.push(`the app failed ui/resource-teardown ("${err}"); the host tears it down anyway`);
          } else if (it.call) {
            const t2 = R.def.tools[it.call];
            if (!t2) { problems.push(`app calls unknown tool "${it.call}"`); continue; }
            bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: it.call, arguments: it.args || {} } } });
            if (!uiVisibility(t2).includes('app')) {
              log.push({ kind: 'call', tool: it.call, args: it.args || {}, rejected: true });
              bridge.push({ dir: 'host → app', msg: rpcError(id, -32601, `tool "${it.call}" is not visible to apps (_meta.ui.visibility: ${JSON.stringify(uiVisibility(t2))})`) });
              problems.push(`app calls "${it.call}", which is not visible to apps; the host rejects it`);
              continue;
            }
            const rr = callTool(R, it.call, it.args || {}, ctxOf(R, R.session, R.agent));
            const txt = rr.error ? `Error: ${rr.error}` : pretty(rr.result === undefined ? null : rr.result);
            log.push({ kind: 'call', tool: it.call, args: it.args || {}, result: rr.result, error: rr.error || null, resultText: txt });
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: txt }], ...(rr.error ? { isError: true } : {}) } } });
          } else if (it.context !== undefined) {
            context = String(it.context);
            log.push({ kind: 'context', text: context });
            bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id, method: 'ui/update-model-context', params: { content: [{ type: 'text', text: context }] } } });
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, result: {} } });
          } else if (it.message !== undefined) {
            log.push({ kind: 'message', text: String(it.message) });
            parts.push({ role: 'user · ui/message (the host may ask the user first)', text: String(it.message) });
            bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id, method: 'ui/message', params: { role: 'user', content: { type: 'text', text: String(it.message) } } } });
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, result: {} } });
          } else if (it.openLink) {
            log.push({ kind: 'open-link', url: String(it.openLink) });
            bridge.push({ dir: 'app → host', msg: { jsonrpc: '2.0', id, method: 'ui/open-link', params: { url: String(it.openLink) } } });
            bridge.push({ dir: 'host → app', msg: { jsonrpc: '2.0', id, result: {} } });
          } else problems.push('unknown app interaction');
        }
        // Each update replaces the previous one, so only the latest reaches the model, with the next user message.
        if (context !== null) parts.push({ role: 'system · ui/update-model-context (latest only, with the next user message)', text: context });
        const ev = {
          type: 'app', tool: st.tool, args: st.args, result: r.result, error: r.error || null, resultText,
          rendered: renders, resourceUri: ui ? ui.resourceUri : null, display: renders ? mode : 'text',
          ...(modesUsed && renders ? { displayModes: { history: modeHistory, host: hostModes, app: appModes } } : {}),
          ...(teardown ? { teardown } : {}),
          resource: res ? { mimeType: res.mimeType || APP_MIME, csp: res.csp || null, permissions: res.permissions || null, bytes: (res.html || '').length, title: res.title || null } : null,
          html: renders ? res.html : null, interactions: log, context, problems,
          visibility: tdef ? uiVisibility(tdef) : null,
          wire: {
            toolsListMeta: ui ? { ui: { resourceUri: ui.resourceUri, ...(ui.visibility ? { visibility: ui.visibility } : {}) } } : null,
            resourcesRead: res ? { uri: ui.resourceUri, contents: [{ uri: ui.resourceUri, mimeType: res.mimeType || APP_MIME, _meta: { ui: { ...(res.csp ? { csp: res.csp } : {}), ...(res.permissions ? { permissions: res.permissions } : {}) } } }] } : null,
            bridge,
          },
          reqs: (tdef && tdef.implements) || [],
          warn: joinWarn(warn, problems.length ? `MCP Apps problems: ${problems.join('; ')}.` : null),
          parts,
        };
        if (!ev.warn) delete ev.warn;
        R.lastTool = emit(R, caveat(R, ev, sup));
        break;
      }
      case 'complete': {
        R.idle = false;
        const srv = R.def.server;
        const ref = normRef(st.ref);
        const sup = R.sup('COMPLETION');
        const r = completeRpc(R, st);
        const err = r.res.error || null;
        const vals = r.completion ? r.completion.values : [];
        const what = `${ref.type === 'ref/resource' ? ref.uri : `${srv}/${ref.name}`} ${st.argument}`;
        const warns = [];
        if (sup.status === 'no') warns.push(`${R.h.label} does not offer MCP argument completion here${sup.unmet.length ? `: ${sup.unmet.join('; ')}` : ''}.`);
        if (r.problems.length) warns.push(`Completion problems: ${r.problems.join('; ')}.`);
        const more = r.completion && r.completion.hasMore ? ` (${vals.length} of ${r.completion.total === undefined ? 'more' : r.completion.total})` : '';
        const ev = {
          type: 'completion', ref, argument: st.argument, value: st.value, ...(st.context ? { context: st.context } : {}),
          values: vals, ...(r.completion && r.completion.total !== undefined ? { total: r.completion.total } : {}),
          ...(r.completion && r.completion.hasMore !== undefined ? { hasMore: r.completion.hasMore } : {}),
          error: err ? `MCP error ${err.code}: ${err.message}` : null,
          ...(err ? { rpcError: err } : {}),
          problems: r.problems,
          user: err ? `${what}: "${st.value}"\n⎿ ${srv}: ${err.message}`
            : `${what}: "${st.value}"\n⎿ ${vals.length ? `suggestions${more}: ${vals.join(', ')}` : 'no suggestions'}`,
          wire: [{ dir: 'client → server', msg: r.req }, { dir: 'server → client', msg: r.res }],
          warn: joinWarn(...warns),
          reqs: Object.values(R.def.completions || {}).filter((x) => sameRef(normRef(x.ref), ref) && x.argument === st.argument).flatMap((x) => x.implements || []),
          parts: [],
        };
        if (!ev.warn) delete ev.warn;
        R.lastCompletion = emit(R, caveat(R, ev, sup));
        break;
      }
      case 'load-skill': {
        const ref = R.def.skills && resolveSkill(R, st.skill);
        const sk = ref && R.def.skills[ref];
        if (!sk) {
          // A URI the sim does not serve is asked of the server (-32602); anything else is an authoring slip.
          if (/^[a-z][\w+.-]*:\/\//i.test(String(st.skill))) skillStep(R, st, 'skill');
          else emit(R, { type: 'skill', skill: st.skill, error: `unknown skill: ${st.skill}`, reqs: [], parts: [] });
          break;
        }
        if (isPluginSkill(sk)) {
          emit(R, {
            type: 'skill',
            skill: ref,
            summary: sk.summary || '',
            reqs: sk.implements || [],
            parts: [{ role: `system · plugin skill /${ref}`, text: sk.body }],
          });
          break;
        }
        const s = R.sup('SKILLS');
        const warn = s.status !== 'no' ? null
          : s.unmet.length ? `${R.h.label} does not offer Skills over MCP here (${s.unmet.join('; ')}); skill would need a local copy.`
            : `${R.h.label} does not yet confirm Skills over MCP; skill would need a local copy.`;
        // A sim that models the protocol layer (or a skill with a manifest) loads through skills/get,
        // the approval check and a verified resources/read; a plain skill injects its body.
        if (R.conn || skillStrict(sk) || R.skillApproved[skillEntry(R, ref).uri] !== undefined) {
          loadSkillVerified(R, st, ref, s, warn);
          break;
        }
        emit(R, caveat(R, {
          type: 'skill',
          skill: ref,
          summary: sk.summary || '',
          warn,
          reqs: sk.implements || [],
          parts: [{ role: `system · skill /${R.def.server}:${ref}`, text: sk.body }],
        }, s));
        break;
      }
      case 'skills-list': stepSkillsList(R, st); break;
      case 'skills-get': stepSkillsGet(R, st); break;
      case 'skill-file': stepSkillFile(R, st); break;
      case 'skill-dir': stepSkillDir(R, st); break;
      case 'skill-approve': stepSkillApprove(R, st); break;
      case 'skill-edit': stepSkillEdit(R, st); break;
      case 'subscribe': {
        const evDef = R.def.events && R.def.events[st.event];
        if (!evDef) {
          emit(R, { type: 'event-sub', event: st.event, error: `unknown event: ${st.event}`, reqs: [], parts: [] });
          break;
        }
        R.subscriptions[st.event] = st.filter || {};
        const s = R.sup('SUBSCRIPTIONS.listen');
        const subEv = {
          type: 'event-sub',
          event: st.event,
          filter: st.filter || {},
          reqs: evDef.implements || [],
          parts: [{ role: 'system · mcp/events subscribe', text: JSON.stringify({ event: st.event, filter: st.filter || {} }) }],
        };
        const tr = channelTransport(R, st.event);
        if (s.unmet.length && s.status === 'no') {
          subEv.warn = `${R.h.label} would not deliver ${R.def.server}:${st.event} here: ${s.unmet.join('; ')}.`;
          subEv.parts = [];
        } else if (tr.drop) {
          subEv.warn = `${R.h.label} would not deliver ${R.def.server}:${st.event} here: ${tr.why}.`;
          subEv.parts = [];
        }
        emit(R, caveat(R, subEv, s));
        break;
      }
      case 'events-list': {
        const defs = R.def.events || {};
        const events = Object.entries(defs).map(([name, e]) => ({ name, description: e.doc || '', delivery: ['push', 'poll'] }));
        const srv = !!Object.keys(defs).length;
        const req = { jsonrpc: '2.0', id: ++R.rpcId, method: 'events/list', params: {} };
        const res = srv ? { jsonrpc: '2.0', id: req.id, result: { events } } : rpcError(req.id, MCP_ERRORS.methodNotFound, 'method not found: events/list (server declares no events)');
        emit(R, {
          type: 'events-list', events, error: srv ? undefined : res.error.message,
          wire: [{ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res }],
          reqs: [...new Set(Object.values(defs).flatMap((e) => e.implements || []))], parts: [],
        });
        break;
      }
      case 'events-poll': {
        const o = st.opts || {};
        const evDef = R.def.events && R.def.events[st.event];
        const req = { jsonrpc: '2.0', id: ++R.rpcId, method: 'events/poll', params: { event: st.event, ...(o.cursor !== undefined ? { cursor: o.cursor } : {}), ...(o.limit ? { limit: o.limit } : {}) } };
        const log = R.eventLog.filter((e) => e.event === st.event);
        let error = null;
        let after = 0;
        if (!evDef) error = `unknown event: ${st.event}`;
        else if (o.cursor !== undefined && o.cursor !== null) {
          const m = /^c(\d+)$/.exec(String(o.cursor));
          if (!m || Number(m[1]) > R.eventLog.length) error = `invalid cursor: ${o.cursor}`;
          else after = Number(m[1]);
        }
        let events = [];
        let nextCursor;
        let hasMore = false;
        if (!error) {
          const unread = log.filter((e) => e.seq > after);
          const page = o.limit ? unread.slice(0, o.limit) : unread;
          hasMore = page.length < unread.length;
          events = page.map((e) => ({ cursor: `c${e.seq}`, event: e.event, payload: e.payload, timestamp: e.ts }));
          nextCursor = `c${page.length ? page[page.length - 1].seq : (hasMore ? after : R.eventLog.length)}`;
          if (!page.length) nextCursor = o.cursor ? String(o.cursor) : `c${R.eventLog.length}`;
        }
        const res = error ? rpcError(req.id, MCP_ERRORS.invalidParams, error) : { jsonrpc: '2.0', id: req.id, result: { events, nextCursor, hasMore } };
        R.lastSub = emit(R, {
          type: 'events-poll', event: st.event, events, nextCursor, hasMore, error: error || undefined,
          wire: [{ dir: 'client → server', msg: req }, { dir: 'server → client', msg: res }],
          reqs: (evDef && evDef.implements) || [], parts: [],
        });
        break;
      }
      case 'events-stream': {
        // events/stream (SEP-3415 push): a long-lived request kept on the listen registry, so endListen closes it,
        // a reconnect drops it and every push() of the event reaches it as notifications/events/event.
        const o = st.opts || {};
        const evDef = R.def.events && R.def.events[st.event];
        const id = ++R.rpcId;
        const req = { jsonrpc: '2.0', id, method: 'events/stream', params: { name: st.event, cursor: o.cursor === undefined ? null : o.cursor, ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}) } };
        const wire = [{ dir: 'client → server', msg: req }];
        let err = null;
        let from = R.eventLog.length;
        if (R.conn && !R.conn.ok) err = rpcError(id, MCP_ERRORS.internal, `${R.def.server} is not connected`);
        else if (!Object.keys(R.def.events || {}).length) err = rpcError(id, MCP_ERRORS.methodNotFound, 'method not found: events/stream (server declares no events)');
        else if (!evDef) err = rpcError(id, MCP_ERRORS.invalidParams, `NotFound: unknown event: ${st.event}`);
        else if (o.cursor !== undefined && o.cursor !== null) {
          const m = /^c(\d+)$/.exec(String(o.cursor));
          if (!m || Number(m[1]) > R.eventLog.length) err = rpcError(id, MCP_ERRORS.invalidParams, `invalid cursor: ${o.cursor}`);
          else from = Number(m[1]);
        }
        const base = { type: 'events-stream', event: st.event, user: null, reqs: (evDef && evDef.implements) || [], parts: [] };
        if (err) {
          wire.push({ dir: 'server → client', msg: err });
          R.lastSub = emit(R, { ...base, ok: false, error: err.error.message, wire });
          break;
        }
        // The grant is authoritative; the model's server bounds are 5 s to 60 s, 30 s by default.
        const heartbeatMs = Math.min(60000, Math.max(5000, o.heartbeatMs || 30000));
        const l = { id, name: o.name || String(id), filter: {}, ack: {}, open: true, events: st.event };
        R.listens.push(l);
        wire.push(listenNotice(l, 'notifications/events/active', { cursor: `c${R.eventLog.length}`, truncated: false, heartbeatMs }));
        const replay = R.eventLog.filter((e) => e.event === st.event && e.seq > from);
        for (const e of replay) wire.push(listenNotice(l, 'notifications/events/event', eventOccurrence(e)));
        if (o.heartbeat) wire.push(listenNotice(l, 'notifications/events/heartbeat', { cursor: `c${R.eventLog.length}` }));
        R.lastSub = emit(R, { ...base, ok: true, id, name: l.name, heartbeatMs, replayed: replay.length, wire });
        break;
      }
      case 'listen': {
        const filter = typeof st.filter === 'function' ? st.filter(R.last, R.state) : st.filter;
        const problems = checkListenFilter(filter);
        const s = R.sup('SUBSCRIPTIONS.listen_rpc');
        const o = openListen(R, problems.length ? {} : filter, st.opts || {});
        const warns = [];
        if (problems.length) warns.push(`Filter problems: ${problems.join('; ')}.`);
        if (o.error) warns.push(`subscriptions/listen failed: ${o.error}.`);
        if (o.dropped.length) warns.push(`The server did not honour ${o.dropped.join(', ')}; the acknowledgment omits it, so the client gets no such notification.`);
        if (o.ok && !Object.keys(o.ack).length) warns.push('The acknowledgment is empty: this subscription will deliver nothing.');
        const ev = { type: 'listen', ...o, problems, warn: joinWarn(...warns) };
        if (!ev.warn) delete ev.warn;
        if (!ev.rpcError) delete ev.rpcError;
        R.lastSub = emit(R, caveat(R, ev, s));
        break;
      }
      case 'list-changed': {
        const spec = LIST_KINDS[st.what];
        if (!spec) { emit(R, { type: 'list-changed', what: st.what, error: `unknown list: ${st.what} (tools, prompts or resources)`, reqs: [], parts: [] }); break; }
        const refetch = !!(st.opts && st.opts.refetch);
        const toolsBefore = refetch && st.what === 'tools' ? listedTools(R, 'stdio').kept.map((t) => t.name) : null;
        if (st.opts && typeof st.opts.change === 'function') st.opts.change(R.state, ctxOf(R, R.session, R.agent));
        const targets = openListens(R).filter((l) => l.ack[spec.flag]);
        const wire = targets.map((l) => listenNotice(l, spec.method, {}));
        const s = R.sup('SUBSCRIPTIONS.list_changed');
        const ev = { type: 'list-changed', what: st.what, method: spec.method, delivered: targets.map((l) => l.id), user: null, reqs: (R.def.mcp && R.def.mcp.implements) || [], parts: [] };
        if (wire.length) ev.wire = wire;
        const warns = [];
        if (!targets.length) {
          warns.push(`No open subscription asked for ${spec.flag}, so the server sends nothing (it MUST NOT send unrequested types); the client learns of the change only when it next lists.`);
        } else if (s.status === 'no') {
          warns.push(`${R.h.label} does not act on list-changed notifications here${s.unmet.length ? ` (${s.unmet.join('; ')})` : ''}; the agent keeps its stale ${st.what} list.`);
        } else if (st.what === 'tools') {
          const shown = refetch ? { ...R.def, tools: Object.fromEntries(Object.entries(R.def.tools || {}).filter(([, t]) => toolListed(R, t))) } : R.def;
          ev.parts.push(toolDefinitionsPart(shown, R.harnessId, 'system · tool definitions (re-listed after tools/list_changed)'));
        }
        // Opt-in agent effect: the client re-lists and the agent's set changes, unless the harness does not refresh that list.
        if (refetch && targets.length) {
          const stale = s.status === 'no' || (st.what !== 'tools' && s.status === 'partial');
          let pl;
          if (st.what === 'tools') pl = pagedList(R, { method: 'tools/list', key: 'tools', kind: 'tools', all: listedTools(R, 'stdio').kept.map(({ headers, ...d }) => d), opts: {} });
          else if (st.what === 'prompts') pl = pagedList(R, { method: 'prompts/list', key: 'prompts', kind: 'prompts', capability: 'prompts', all: promptList(R.def), opts: {} });
          else pl = listResources(R, {});
          const names = pl.entries.map((e) => e.name || e.uri);
          const rf = { method: `${st.what}/list`, wire: pl.wire, names, stale };
          if (toolsBefore) {
            Object.assign(rf, { before: toolsBefore, added: names.filter((n) => !toolsBefore.includes(n)), removed: toolsBefore.filter((n) => !names.includes(n)) });
            ev.agentTools = stale ? toolsBefore : names;
            if (!stale) R.listedNames = names;
          }
          ev.refetch = rf;
          if (stale && s.status === 'partial') warns.push(`${R.h.label} does not refresh the ${st.what} list on list_changed here${s.unmet.length ? ` (${s.unmet.join('; ')})` : ''}; the agent keeps its stale ${st.what} list.`);
        }
        ev.warn = joinWarn(...warns);
        if (!ev.warn) delete ev.warn;
        R.lastSub = emit(R, caveat(R, ev, s));
        break;
      }
      case 'resource-updated': {
        const targets = openListens(R).filter((l) => (l.ack.resourceSubscriptions || []).includes(st.uri));
        const wire = targets.map((l) => listenNotice(l, 'notifications/resources/updated', { uri: st.uri }));
        const ev = { type: 'list-changed', what: 'resource', method: 'notifications/resources/updated', uri: st.uri, delivered: targets.map((l) => l.id), user: null, reqs: (R.def.mcp && R.def.mcp.implements) || [], parts: [] };
        if (wire.length) ev.wire = wire;
        if (!targets.length) ev.warn = `No open subscription is subscribed to ${st.uri}, so the server sends nothing.`;
        R.lastSub = R.lastResource = emit(R, caveat(R, ev, R.sup('SUBSCRIPTIONS.list_changed')));
        break;
      }
      case 'end-listen': {
        const l = findListen(R, st.key);
        if (!l || !l.open) {
          emit(R, { type: 'listen-end', key: st.key, how: st.how, error: l ? `subscription ${l.id} is already closed` : `unknown subscription: ${st.key}`, reqs: [], parts: [] });
          break;
        }
        l.open = false;
        const how = st.how;
        let wire = [];
        let warn = null;
        if (how === 'cancel') wire = [{ dir: 'client → server', msg: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: l.id, reason: 'client closed the subscription' } } }];
        else if (how === 'server') wire = [{ dir: 'server → client', msg: { jsonrpc: '2.0', id: l.id, result: { resultType: 'complete', _meta: { [SUB_ID]: l.id } } } }];
        else if (how === 'drop') warn = 'The transport closed with no response: an unexpected disconnect. On stdio the client MUST re-send subscriptions/listen after reconnecting; the server keeps no subscription state.';
        else warn = `unknown way to end a subscription: ${how}`;
        R.lastSub = emit(R, { type: 'listen-end', id: l.id, name: l.name, how, user: null, wire: wire.length ? wire : undefined, reqs: (R.def.mcp && R.def.mcp.implements) || [], parts: [], ...(warn ? { warn } : {}) });
        break;
      }
      case 'drop-watcher': {
        const gone = R.watchers.filter((w) => w.open && w.event === st.event);
        for (const w of gone) w.open = false;
        emit(R, { type: 'watch-drop', event: st.event, ids: gone.map((w) => w.id), user: null, parts: [],
          warn: gone.length
            ? `Watcher ${gone.map((w) => w.id).join(', ')} stopped without an event. The agent is not told; a server sees only that the heartbeat stopped.`
            : `No watcher for ${st.event} was running.` });
        break;
      }
      case 'background-watch': {
        // The agent starts the watcher mid-turn, so the session is busy again.
        R.idle = false;
        const o = st.opts || {};
        const wd = R.h.watcher || null;
        const vias = (wd && wd.via) || ['run_command', 'tool'];
        const via = o.via || vias[0];
        const evDef = R.def.events && R.def.events[st.event];
        const found = o.endpoint ? findRestEndpoint(R.def, o.endpoint) : null;
        const id = o.name || `w${R.watchers.length + 1}`;
        const problems = [];
        if (!vias.includes(via)) problems.push(`unknown via "${via}" (${vias.join(' or ')})`);
        if ((via === 'command' || via === 'run_command' || via === 'monitor' || via === 'hook') && !o.command) problems.push(`a ${via} watcher needs a command`);
        if (via === 'tool' && !(R.def.tools || {})[o.tool]) problems.push(`unknown tool "${o.tool}"`);
        if (R.watchers.some((x) => x.id === id)) problems.push(`watcher "${id}" already exists`);
        const ev = { type: 'watch', id, via, event: st.event, endpoint: found ? found.parsed.endpoint : o.endpoint || null, user: null, problems, reqs: [...new Set([...((evDef && evDef.implements) || []), ...((found && found.ep.implements) || [])])], parts: [] };
        const spec = via === 'command' && wd ? wd.command : null;
        const relaying = spec && spec.relay ? R.watchers.find((x) => x.open && x.via === 'command' && x.event === st.event && x.command === o.command) : null;
        if (via === 'command') {
          ev.command = o.command || null;
          if (spec && o.command && !relaying) {
            ev.call = { tool: spec.tool, args: spec.args(o.command) };
            ev.parts = [{ role: `assistant · ${spec.tool} (background)`, text: JSON.stringify(ev.call.args) }];
          }
        } else if (via === 'run_command') {
          ev.command = o.command || null;
          if (wd && wd.runCommand && o.command) {
            const rc = wd.runCommand(o.command, o);
            ev.call = rc;
            ev.parts = [{ role: `assistant · ${rc.tool} (background)`, text: JSON.stringify(rc.args) }];
          }
        } else if (via === 'monitor' || via === 'hook') {
          ev.command = o.command || null;
          if (wd && o.command) {
            if (via === 'monitor') {
              ev.call = wd.monitor(o.command, o);
              ev.parts = [{ role: 'assistant · Monitor (background)', text: JSON.stringify(ev.call.args) }];
            } else {
              ev.config = wd.hook(o.command, o);
              ev.parts = [{ role: 'system · asyncRewake command hook (background)', text: JSON.stringify(ev.config) }];
            }
          }
        } else if (via === 'tool') {
          ev.tool = o.tool || null;
          if (wd && wd.toolConfig && o.tool) {
            ev.config = wd.toolConfig(o.tool);
            ev.parts = [{ role: `assistant · ${R.h.toolName(R.def.server, o.tool)} (background)`, text: JSON.stringify({ name: R.h.toolName(R.def.server, o.tool), input: o.args || {}, settings: ev.config }) }];
          }
        }
        if (!wd) ev.warn = `${R.h.label} has no reactive background watcher modelled, so ${R.def.server}:${st.event} is not heard by a watcher and nothing wakes an idle session.`;
        else if (problems.length) ev.warn = `The watcher did not start: ${problems.join('; ')}.`;
        else if (relaying) ev.warn = `Relay ${relaying.id} is already running for ${st.event}, so nothing new starts.`;
        else {
          const w = { id, via, event: st.event, command: o.command || null, filter: typeof o.filter === 'function' ? o.filter : null, open: true };
          R.watchers.push(w);
          if (via === 'command') {
            // The waiter keeps a cursor, so an event that arrived after the last waiter ended is not lost.
            const after = R.waited[st.event];
            const missed = after === undefined ? null : R.eventLog.find((e) => e.event === st.event && e.seq > after && passes(w, e.payload));
            R.waited[st.event] = missed ? missed.seq : R.eventLog.length;
            if (missed) {
              const m = waiterDone(R, w, missed.text);
              ev.caught = { seq: missed.seq, text: missed.text };
              if (m.agent) ev.parts.push({ role: spec.relay ? 'user · codex queue (relay)' : `user · background task (${id})`, text: m.agent });
              ev.warn = joinWarn(`${st.event} arrived while no waiter was running; the waiter's cursor finds it and it reports at once.`, m.warn);
            }
          }
        }
        R.lastWatch = emit(R, ev);
        break;
      }
      case 'push': {
        const evDef = R.def.events && R.def.events[st.event];
        let payload = st.payload;
        if (typeof payload === 'function') payload = payload(R.state, ctxOf(R, R.session, R.agent));
        const text = evDef && typeof evDef.format === 'function'
          ? evDef.format(payload, R.state, ctxOf(R, R.session, R.agent))
          : (typeof payload === 'string' ? payload : pretty(payload));
        let m = R.h.push(R.def.server, st.event, text);
        const s = R.sup('SUBSCRIPTIONS.listen');
        const tr = channelTransport(R, st.event);
        if (s.unmet.length && s.status === 'no') {
          // The adapter would deliver it, but not under the selected mode/surface/version/opt-in.
          m = { wakes: false, user: null, agent: null, warn: `${R.h.label} does not deliver inbound MCP events here (${s.unmet.join('; ')}); ${R.def.server}:${st.event} is dropped and the idle session stays asleep.` };
        } else if (tr.drop) {
          m = { wakes: false, user: null, agent: null, warn: tr.warn };
        } else if (tr.warn && m.wakes) {
          m = { ...m, warn: joinWarn(m.warn, tr.warn) };
        }
        // A running background watcher for this event is how an agy session hears of it: its completion is the wake.
        const open = R.h.watcher ? R.watchers.filter((x) => x.open && x.event === st.event) : [];
        const watcher = open.find((x) => passes(x, payload)) || null;
        if (watcher && watcher.via === 'command') {
          R.waited[st.event] = R.eventLog.length + 1;
          m = waiterDone(R, watcher, text);
        } else if (watcher) m = watcherDone(R, watcher);
        else if (open.length) m = { wakes: false, user: null, agent: null, warn: `${st.event} does not pass the filter of watcher ${open.map((x) => x.id).join(', ')}, which stays armed: the agent stays asleep.` };
        if (m.wakes) R.idle = false;
        // The one event log: poll reads what push delivered, by cursor (an opaque string; here "c<seq>").
        if (evDef) R.eventLog.push({ seq: R.eventLog.length + 1, event: st.event, payload, text, ts: new Date(R.clock).toISOString() });
        // Open events/stream requests for this event get the occurrence as a notification (none open: nothing added).
        const streams = evDef ? openListens(R).filter((l) => l.events === st.event) : [];
        const streamWire = streams.map((l) => listenNotice(l, 'notifications/events/event', eventOccurrence(R.eventLog[R.eventLog.length - 1])));
        R.lastPush = emit(R, caveat(R, {
          ...(streams.length ? { wire: streamWire, streamed: streams.map((l) => l.id) } : {}),
          type: 'push',
          event: st.event,
          payload,
          text,
          wakes: !!m.wakes,
          user: m.user,
          warn: m.warn,
          reqs: (evDef && evDef.implements) || [],
          parts: m.agent ? [{ role: !watcher ? 'user · mcp/event channel' : watcher.via === 'command' && R.h.watcher.command.relay ? 'user · codex queue (relay)' : `user · background task (${watcher.id})`, text: m.agent }] : [],
          ...(watcher ? { watcher: { id: watcher.id, via: watcher.via, ...(watcher.open ? { stays: true } : {}) } } : {}),
        }, open.length ? { caveats: [] } : s));
        break;
      }
      case 'task-complete':
      case 'task-progress':
      case 'task-input':
      case 'task-failed':
      case 'task-cancel':
        execTask(R, st);
        break;
      case 'say':
        emit(R, { type: 'say', text: st.text, parts: [{ role: 'assistant', text: st.text }] });
        break;
      case 'stop': {
        const m = fireHook(R, 'Stop');
        R.idle = !m.continues;
        emit(R, { type: 'turn-end', continues: !!m.continues });
        break;
      }
      case 'meanwhile': {
        const log = [];
        const w = {
          state: R.state,
          // opts.session: the session id the call carries; defaults to the agent. Two actors that
          // pass the same session share it.
          call(tool, args, agent, opts = {}) {
            const session = opts.session === undefined ? agent : opts.session;
            const r = callTool(R, tool, args, ctxOf(R, session, agent));
            log.push({ agent, ...(opts.session === undefined ? {} : { session }), tool, args, result: r.result, error: r.error || null });
            return r.result;
          },
        };
        let error = null;
        try {
          st.fn(w);
        } catch (e) {
          error = e.message;
        }
        R.lastWorld = emit(R, { type: 'world', label: st.label, log, error });
        break;
      }
      case 'worker':
        R.lastWorker = execWorker(R, st);
        break;
      case 'note':
        emit(R, { type: 'note', text: st.text });
        break;
      case 'goto': {
        const all = nodes(R.def);
        const t = all.find((n) => n.title === st.target || n.id === st.target || n.pathKey === st.target) || null;
        emit(R, {
          type: 'goto',
          target: t ? t.id : null,
          targetTitle: t ? t.title : st.target,
          targetPathKey: t ? t.pathKey : null,
          label: st.label || (t ? `Continues in "${t.title}"` : `Unknown target scene "${st.target}"`),
          missing: !t,
        });
        break;
      }
      case 'expect': {
        let pass = false;
        let error = null;
        try {
          pass = !!st.fn(R.state, R.last, R.lastTool, R.lastHook, R.lastPush, R.lastConnect, lastOf(R));
        } catch (e) {
          error = e.message;
        }
        R.checks.push({ req: st.req, label: st.label, pass, kind: 'expect', step: R.step });
        emit(R, { type: 'expect', req: st.req, label: st.label, pass, error });
        break;
      }
      default:
        emit(R, { type: 'note', text: `unknown step kind: ${st.kind}` });
    }
  }

  // Runs every invariant over the events one step produced.
  function checkInvariants(R, from) {
    const fresh = R.events.slice(from);
    for (const inv of R.def.invariants || []) {
      for (const ev of fresh) {
        let r;
        try {
          r = inv.check(ev, R.state);
        } catch (e) {
          r = false;
        }
        if (r === undefined) continue; // the invariant does not apply to this event
        if (r !== true && R.expecting && R.expecting.includes(inv.tests)) {
          // The scene is meant to break this invariant: the red side is the passing side.
          R.violated[`${R.sceneNode.id}|${inv.tests}`] = true;
          R.checks.push({ req: inv.tests, label: inv.label, pass: true, kind: 'invariant', expected: 'violation', step: R.step });
          emit(R, { type: 'expect', req: inv.tests, label: `Invariant broken, as expected: ${inv.label}`, pass: true, error: null });
          continue;
        }
        R.checks.push({ req: inv.tests, label: inv.label, pass: r === true, kind: 'invariant', step: R.step });
        if (r !== true) emit(R, { type: 'expect', req: inv.tests, label: `Invariant broken: ${inv.label}`, pass: false, error: null });
      }
    }
  }

  // Replays the first `upto` steps of a node's scenario on a fresh world, then any live steps.
  function run(def, nodeId, upto, extra, opts = {}) {
    const node = nodes(def).find((n) => n.id === nodeId);
    const sel = selectionOf(def, opts);
    const harnessId = sel.harness;
    const h = harnessOf(harnessId);
    const supCache = {};
    const R = {
      def, h, harnessId, sel,
      sup: (key) => supCache[key] || (supCache[key] = resolveSupport(harnessId, key, sel)),
      state: def.worlds[node.world](),
      session: null, agent: null, env: {}, clock: T0,
      last: null, lastTool: null, lastHook: null, lastPush: null, lastConnect: null, auth: { tokens: {}, clients: {} },
      lastList: null, lastPromptList: null, lastSub: null, lastResource: null, lastPrompt: null, lastCompletion: null, lastTransport: null, lastAuth: null, lastTask: null, lastSkill: null, lastRemoved: null, lastWorld: null, lastRest: null, lastWatch: null, lastWorker: null, workers: {}, expecting: null, sceneNode: null, violated: {},
      conn: null, rpcId: 0,
      skillRetained: {}, skillApproved: {}, skillEdits: {}, skillTamper: null,
      idle: false, subscriptions: {}, listens: [], eventLog: [], tasks: {}, watchers: [], waited: {}, principals: {},
      events: [], checks: [], step: 0, live: false,
    };
    const flat = [];
    for (const n of node.chain) flat.push({ kind: 'scene', node: n }, ...n.own);
    const base = flat.slice(0, upto === undefined ? flat.length : upto);
    const go = (st) => {
      const from = R.events.length;
      exec(R, st);
      checkInvariants(R, from);
    };
    base.forEach((st, i) => {
      R.step = i;
      go(st);
    });
    (extra || []).forEach((st, i) => {
      R.step = base.length + i;
      R.live = true;
      go(st);
    });
    // A scene that expected a violation and ran to its end without one has failed.
    let at = 0;
    for (const n of node.chain) {
      const from = at;
      at += n.own.length + 1;
      for (const req of n.src.expectViolation || []) {
        if (at > base.length || R.violated[`${n.id}|${req}`]) continue;
        const inv = (def.invariants || []).find((i) => i.tests === req);
        const label = `Expected the invariant to break, but it held: ${inv ? inv.label : req}`;
        R.step = at - 1;
        R.checks.push({ req, label, pass: false, kind: 'invariant', expected: 'violation', step: Math.max(at - 1, from + 1) });
        emit(R, { type: 'expect', req, label, pass: false, error: null });
      }
    }
    return {
      events: R.events, state: R.state, checks: R.checks, session: R.session,
      idle: R.idle, clock: new Date(R.clock).toISOString(), ...(serverAuth(def) ? { principals: R.principals } : {}), total: flat.length, ownFrom: flat.length - node.own.length,
    };
  }

  // Where a live branch taken at step `upto` of a scenario belongs in the scene tree. A scene
  // that has run all of its own steps gets the branch as its last child. One stopped part-way
  // gets it as the next sibling, which repeats the first `prefix` own steps that already ran.
  function branchPlacement(def, nodeId, upto) {
    const node = nodes(def).find((n) => n.id === nodeId);
    let at = 0;
    const rs = node.chain.map((n) => {
      const r = { n, from: at, to: at + n.own.length };
      at = r.to + 1;
      return r;
    });
    const p = upto === undefined ? at : Math.max(0, Math.min(at, upto));
    const r = rs.filter((x) => x.from < p).pop() || rs[0];
    const ran = Math.max(0, p - r.from - 1);
    if (p > r.from && ran >= r.n.own.length) return { kind: 'child', anchor: r.n, prefix: 0 };
    return { kind: 'sibling', anchor: r.n, prefix: ran };
  }

  // Stable fingerprint of a scenario run's observable behavior (excludes global tool catalog so
  // editing an unrelated tool description does not invalidate untouched approved paths).
  function traceHash(runResult) {
    const sig = runResult.events
      .filter((ev) => ev.type !== 'tools')
      .map((ev) => ({
      type: ev.type,
      title: ev.title,
      what: ev.type === 'worker' ? ev.what : undefined,
      worker: ev.worker,
      tool: ev.tool,
      args: ev.args,
      resultText: ev.resultText,
      error: ev.error,
      event: ev.event,
      skill: ev.skill,
      prompt: ev.prompt,
      taskId: ev.taskId,
      taskStatus: ev.taskStatus,
      action: ev.action,
      user: ev.user,
      warn: ev.warn,
      caveats: ev.caveats, // undefined (omitted) when there are none
      wakes: ev.wakes,
      continues: ev.continues,
      req: ev.req,
      label: ev.label,
      pass: ev.pass,
      parts: ev.parts,
      // Protocol layer: undefined (omitted) unless the sim connects, so older traces hash as before.
      ok: ev.ok,
      era: ev.era,
      protocol: ev.protocol,
      rpcError: ev.rpcError,
      wire: ev.wire,
      // Skills over MCP: undefined (omitted) unless a skills step ran.
      loaded: ev.loaded,
      approval: ev.approval,
      rejected: ev.rejected,
      path: ev.path,
      // Deprecated / removed features: undefined (omitted) unless a step exercised one.
      deprecations: ev.deprecations,
      logging: ev.logging,
    }));
    return fnv1a(JSON.stringify(sig));
  }

  function requirementEntries(def) {
    const r = def.requirements;
    if (Array.isArray(r)) return r.map((id) => [id, '']);
    return Object.entries(r || {}).map(([id, v]) => [id, v && typeof v === 'object' ? v.text || '' : v]);
  }
  // A requirement may be { text, owner: 'server' | 'client' } (a plain string means unowned). The owner says which
  // side's behaviour it is, so a scene cannot make a client behaviour look like a server feature.
  const OWNERS = ['server', 'client'];
  function requirementOwner(def, id) {
    const v = def.requirements && !Array.isArray(def.requirements) ? def.requirements[id] : null;
    return v && typeof v === 'object' && OWNERS.includes(v.owner) ? v.owner : undefined;
  }

  // The traceability check, the status of every node, and the gaps that make the sim incoherent.
  function analyze(def, opts = {}) {
    const ns = nodes(def);
    const rows = {};
    const problems = new Set();
    for (const [id, text] of requirementEntries(def)) {
      rows[id] = { id, text, implementedBy: [], tests: [], exercisedIn: [] };
      const owner = requirementOwner(def, id);
      if (owner) rows[id].owner = owner;
      const raw = def.requirements && !Array.isArray(def.requirements) ? def.requirements[id] : null;
      if (raw && typeof raw === 'object' && raw.owner !== undefined && !OWNERS.includes(raw.owner)) problems.add(`requirement ${id} has unknown owner "${raw.owner}" (server or client)`);
    }
    const cite = (id, who) => {
      if (!rows[id]) problems.add(`${who} cites unknown requirement ${id}`);
      return rows[id];
    };
    const claim = (kind, name, ids) => {
      if (!ids || !ids.length) return problems.add(`${kind} ${name} cites no requirement`);
      ids.forEach((id) => {
        const row = cite(id, `${kind} ${name}`);
        if (row) row.implementedBy.push(`${kind} ${name}`);
        if (row && row.owner === 'client') problems.add(`${kind} ${name} implements ${id}, which the client owns: a server cannot provide it (check it with expect, not implements)`);
      });
    };
    for (const [name, t] of Object.entries(def.tools || {})) claim('tool', name, t.implements);
    for (const [name, ep] of Object.entries(def.rest || {})) claim('rest', parseRestEndpoint(name, ep).endpoint, ep.implements);
    for (const [name, hk] of Object.entries(def.hooks || {})) claim('hook', name, hk.implements);
    for (const [name, sk] of Object.entries(def.skills || {})) claim('skill', name, sk.implements);
    for (const [name, ev] of Object.entries(def.events || {})) claim('event', name, ev.implements);
    for (const [name, pr] of Object.entries(def.prompts || {})) claim('prompt', name, pr.implements);
    if (def.mcp) claim('server', 'protocol (def.mcp)', def.mcp.implements);
    for (const [name, r] of Object.entries(def.resources || {})) if (r.implements) claim('resource', name, r.implements);
    for (const [name, t] of Object.entries(def.resourceTemplates || {})) if (t.implements) claim('resource template', name, t.implements);
    for (const [name, c] of Object.entries(def.completions || {})) if (c.implements) claim('completion', name, c.implements);
    for (const x of checkResourceDefs(def)) problems.add(x);
    for (const x of checkCompletionDefs(def)) problems.add(x);
    for (const x of checkListConfigs(def)) problems.add(x);
    const ins = def.mcp && def.mcp.instructions;
    if (def.mcp && ins !== undefined && typeof ins !== 'string') problems.add('mcp.instructions must be a string (markdown)');
    const advice = [];
    if (def.mcp && !(typeof ins === 'string' && ins.trim())) advice.push('mcp.instructions is empty: declare a short golden-path string so InitializeResult.instructions reaches the agent on connect (Claude Code: system instructions; Antigravity: instructions.md). Without it agents probe tool schemas to guess the workflow.');
    if (!serverAuth(def)) {
      for (const [name, t] of Object.entries(def.tools || {})) if (requiresAuth(t)) problems.add(`tool ${name} requires authorization but the server declares no mcp.auth`);
    }

    // A new session below the root is a scenario inside a scenario (#11271): a non-root scene must not
    // call start() in its own steps, and no scene may call it more than once. A goto is not a start.
    const sceneWarnings = {};
    for (const n of ns) {
      const starts = (Array.isArray(n.own) ? n.own : []).filter((s) => s && s.kind === 'start').length;
      const found = [];
      if (n.parent && starts) found.push(`scene "${n.pathKey}" calls start() in its own steps: a new session below the root is a scenario inside a scenario; make it its own root scene that starts from the world`);
      if (starts > 1) found.push(`scene "${n.pathKey}" calls start() ${starts} times in its own steps (${starts} start() calls): one scenario per scene`);
      if (found.length) { sceneWarnings[n.id] = found; found.forEach((x) => problems.add(x)); }
    }

    const status = {};
    const hashes = {};
    // The checks each scene's own steps make ({ req, label }, one per pair) and the stamp of the
    // text of every requirement they cite: what an approval of that scene records.
    const cites = {};
    const stamps = {};
    const byState = {};
    // Requirements resting on a deprecated (warning) or removed (error) feature, one entry per requirement x method.
    const deprecations = [];
    for (const n of ns) {
      const r = run(def, n.id, undefined, undefined, opts);
      hashes[n.id] = traceHash(r);
      const own = r.checks.filter((c) => c.step >= r.ownFrom);
      const gotoEvs = r.events.filter((e) => e.step >= r.ownFrom && e.type === 'goto');
      for (const g of gotoEvs) if (g.missing) problems.add(`scene "${n.title}" links to unknown target "${g.targetTitle}"`);
      const validGotoLeaf = n.leaf && gotoEvs.length > 0 && gotoEvs.every((g) => !g.missing);
      status[n.id] = (own.some((c) => !c.pass) || gotoEvs.some((g) => g.missing)) ? 'fail' : (own.length || validGotoLeaf) ? 'pass' : 'none';
      const seen = {};
      cites[n.id] = [];
      stamps[n.id] = {};
      for (const c of own) {
        if (!cites[n.id].some((x) => x.req === c.req && x.label === c.label)) cites[n.id].push({ req: c.req, label: c.label });
        if (rows[c.req]) stamps[n.id][c.req] = requirementStamp(rows[c.req].text);
        const row = cite(c.req, `a check in "${n.title}"`);
        if (!row) continue;
        const key = `${c.req}|${c.label}`;
        if (seen[key]) seen[key].pass = seen[key].pass && c.pass;
        else row.tests.push((seen[key] = { node: n.id, title: n.title, label: c.label, pass: c.pass, kind: c.kind }));
      }
      for (const ev of r.events) {
        if (ev.step < r.ownFrom) continue;
        for (const id of ev.reqs || []) if (rows[id] && !rows[id].exercisedIn.includes(n.id)) rows[id].exercisedIn.push(n.id);
        for (const f of ev.deprecations || []) {
          for (const id of ev.reqs || []) {
            if (!rows[id]) continue;
            let d = deprecations.find((x) => x.req === id && x.method === f.method && x.level === f.level);
            if (!d) deprecations.push((d = { req: id, method: f.method, feature: f.feature, status: f.status, level: f.level, scenes: [] }));
            if (!d.scenes.includes(n.id)) d.scenes.push(n.id);
            if (f.level === 'error' && !ev.expectRejected) problems.add(`requirement ${id} depends on ${f.method} (${f.feature}), removed in ${MCP_DEPRECATED_SINCE}; scene "${n.title}" gets it rejected (pass expectRejected: true to show the rejection on purpose)`);
          }
        }
      }
      const key = JSON.stringify(r.state);
      (byState[key] = byState[key] || []).push(n);
      if (n.leaf && !validGotoLeaf) {
        if (!n.own.some((s) => s.kind === 'expect')) problems.add(`leaf "${n.title}" checks no requirement`);
        // A worker's own calls go on beside an idle coordinator.
        const acts = n.own.filter((s) => !['expect', 'note'].includes(s.kind) && !(s.kind === 'worker' && ['call', 'lost'].includes(s.what)));
        if (!acts.length || acts[acts.length - 1].kind !== 'stop') problems.add(`leaf "${n.title}" does not end with the agent idle`);
      }
    }
    for (const row of Object.values(rows)) {
      row.state = row.tests.some((t) => !t.pass) ? 'broken' : !row.implementedBy.length && row.owner !== 'client' ? 'unimplemented' : !row.tests.length ? 'untested' : 'holds';
      if (row.state === 'unimplemented') problems.add(`requirement ${row.id}: no tool, hook, skill or event implements it`);
      if (!row.tests.length) problems.add(`requirement ${row.id}: no scenario tests it`);
    }
    const sig = (n) => JSON.stringify(n.own, (k, v) => (typeof v === 'function' ? String(v) : v));
    const sibs = {};
    for (const n of ns) {
      const key = `${n.parent ? n.parent.id : n.world}|${sig(n)}`;
      if (sibs[key]) problems.add(`"${n.title}" repeats the steps of its sibling "${sibs[key].title}"`);
      else sibs[key] = n;
    }
    // Paths that end in the same server state. Informational: the experiences still differ.
    const converges = Object.values(byState)
      .map((group) => group.filter((n) => !group.some((m) => m !== n && n.chain.includes(m))))
      .filter((group) => group.length > 1)
      .map((group) => group.map((n) => n.title));
    return { rows: Object.values(rows), status, hashes, cites, stamps, problems: [...problems], advice, converges, deprecations, sceneWarnings };
  }

  // Stamps. Approving a scene records, beside its traceHash, reqStamps: { ID: requirementStamp(text) }
  // for every requirement its own checks cite (analyze's stamps[node]). Rewording a requirement
  // leaves the trace unchanged, so the stamp is what notices. staleChecks lists every check of an
  // approved scene whose cited requirement's text no longer matches its stamp: it needs review.
  // A review record without reqStamps (older review files) reports nothing.
  function requirementStamp(text) {
    return fnv1a(String(text == null ? '' : text));
  }

  function staleChecks(def, review, a) {
    const an = a || analyze(def);
    const paths = (review && review.paths) || {};
    const text = {};
    for (const r of an.rows) text[r.id] = r.text;
    const out = [];
    for (const n of nodes(def)) {
      const rec = paths[n.pathKey];
      if (!rec || rec.status !== 'approved' || !rec.reqStamps || typeof rec.reqStamps !== 'object') continue;
      for (const c of (an.cites && an.cites[n.id]) || []) {
        const was = rec.reqStamps[c.req];
        if (typeof was !== 'string' || !(c.req in text)) continue;
        const now = requirementStamp(text[c.req]);
        if (was !== now) out.push({ node: n.id, pathKey: n.pathKey, title: n.title, req: c.req, label: c.label, text: text[c.req], stamp: was, current: now });
      }
    }
    return out;
  }

  // JSON-schema-ish shape of a sample value (used for tool input and result shapes).
  function shapeOf(v) {
    if (v === null || v === undefined) return { type: 'null' };
    if (Array.isArray(v)) return { type: 'array', items: v.length ? shapeOf(v[0]) : {} };
    if (typeof v === 'object') {
      const properties = {};
      for (const k of Object.keys(v)) properties[k] = shapeOf(v[k]);
      return { type: 'object', properties };
    }
    return { type: typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v };
  }

  // The sim's MCP server as generated API docs: ONE structure feeding the replay panel and the
  // JSON export. Every tool/hook/skill/event/resource/prompt lists the scenes that exercise it.
  // The transports the sim's server offers (def.mcp.transports), for the docs panel and the export.
  function transportsOf(def) {
    const t = (def.mcp && def.mcp.transports) || {};
    const http = t.http === false ? null : { endpoint: (t.http && t.http.endpoint) || '/mcp', origins: (t.http && t.http.origins) || HTTP_DEFAULT_ORIGINS };
    return { stdio: t.stdio !== false, http };
  }

  function apiSpec(def, opts = {}) {
    const ns = nodes(def);
    const sel = selectionOf(def, opts);
    const used = { tool: {}, rest: {}, hook: {}, skill: {}, event: {}, resource: {}, prompt: {}, completion: {}, subscription: {}, task: {}, deprecated: {} };
    const depFlags = {};
    const sample = {};
    const sampleScene = {};
    const sampleRest = {};
    const sampleRestScene = {};
    const inputMethods = {};
    const promptInputs = {};
    const authSeen = {};
    const add = (kind, key, n) => {
      const list = (used[kind][key] = used[kind][key] || []);
      if (!list.some((x) => x.id === n.id)) list.push({ id: n.id, title: n.title });
    };
    for (const n of ns) {
      const r = run(def, n.id, undefined, undefined, opts);
      for (const ev of r.events) {
        if (ev.step < r.ownFrom) continue;
        if (ev.type === 'tool' || ev.type === 'app' || (ev.type === 'worker' && ev.tool)) {
          add('tool', ev.tool, n);
          if (!ev.error && ev.result !== undefined && !(ev.tool in sample)) {
            sample[ev.tool] = ev.result;
            sampleScene[ev.tool] = { id: n.id, title: n.title };
          }
        } else if (ev.type === 'transport') { if (ev.tool) add('tool', ev.tool, n); } else if (ev.type === 'mrtr') {
          add('tool', ev.tool, n);
          if (!ev.error && ev.result !== undefined && !(ev.tool in sample)) {
            sample[ev.tool] = ev.result;
            sampleScene[ev.tool] = { id: n.id, title: n.title };
          }
          const ms = (inputMethods[ev.tool] = inputMethods[ev.tool] || []);
          for (const rd of ev.rounds) for (const rq of Object.values(rd.inputRequests || {})) if (rq && rq.method && !ms.includes(rq.method)) ms.push(rq.method);
          if (!ms.includes('requestState') && ev.rounds.some((rd) => rd.requestState !== null && rd.requestState !== undefined)) ms.push('requestState');
        } else if (ev.type === 'rest') {
          add('rest', ev.endpoint, n);
          if (!ev.error && ev.result !== undefined && !(ev.endpoint in sampleRest)) {
            sampleRest[ev.endpoint] = ev.result;
            sampleRestScene[ev.endpoint] = { id: n.id, title: n.title };
          }
        } else if (ev.type === 'hook') add('hook', ev.event, n);
        else if (/^skill(s-get|-file|-dir|-approval)?$/.test(ev.type) && !ev.error && ev.skill) add('skill', ev.skill, n);
        else if (ev.type === 'prompt') {
          if (!ev.error) add('prompt', ev.prompt, n);
          const ms = (promptInputs[ev.prompt] = promptInputs[ev.prompt] || []);
          for (const rd of ev.rounds || []) for (const rq of Object.values(rd.inputRequests || {})) if (rq && rq.method && !ms.includes(rq.method)) ms.push(rq.method);
          if (!ms.includes('requestState') && (ev.rounds || []).some((rd) => rd.requestState !== null && rd.requestState !== undefined)) ms.push('requestState');
        }
        else if (ev.type === 'auth') {
          const a = (authSeen[ev.issuer || ''] = authSeen[ev.issuer || ''] || { issuer: ev.issuer, servers: [], scopes: [], registration: ev.registration, stepUp: false, scenes: [] });
          if (!a.servers.includes(ev.server)) a.servers.push(ev.server);
          for (const x of (ev.scope || '').split(/\s+/).filter(Boolean)) if (!a.scopes.includes(x)) a.scopes.push(x);
          if (ev.stepUp) a.stepUp = true;
          if (!a.scenes.some((x) => x.id === n.id)) a.scenes.push({ id: n.id, title: n.title });
        }
        else if (ev.type === 'completion' && !ev.error) add('completion', `${refLabel(ev.ref)}#${ev.argument}`, n);
        else if ((ev.type === 'push' || ev.type === 'watch' || ev.type === 'event-sub' || ev.type === 'events-poll' || ev.type === 'events-stream') && !ev.error && ev.event) add('event', ev.event, n);
        else if (ev.type === 'resource' && ev.ok) add('resource', ev.uri, n);
        else if (ev.type === 'listen' && ev.ok) add('subscription', 'subscriptions/listen', n);
        else if (ev.type === 'list-changed' && !ev.error) add('subscription', ev.method, n);
        for (const f of ev.deprecations || []) { depFlags[f.method] = depFlags[f.method] || f; add('deprecated', f.method, n); }
        if (ev.type === 'tool' && ev.asyncTask) add('task', 'working', n);
        else if (TASK_STEP_STATUS[ev.type] && !ev.refused) add('task', TASK_STEP_STATUS[ev.type], n);
      }
    }
    const tools = Object.entries(def.tools || {}).map(([name, t]) => ({
      name,
      qualifiedName: harnessOf(sel.harness).toolName(def.server, name),
      doc: t.doc || '',
      example: t.example || {},
      inputSchema: t.inputSchema || shapeOf(t.example || {}),
      ...(t.title ? { title: t.title } : {}),
      ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
      ...(t.annotations ? { annotations: t.annotations } : {}),
      ...(t.icons ? { icons: t.icons } : {}),
      ...(t.resultKind === 'mcp' ? { resultKind: 'mcp' } : {}),
      ...(t.unlisted ? { unlisted: true } : {}),
      ...(serverAuth(def) ? { auth: requiresAuth(t), ...(Array.isArray(t.scopes) && t.scopes.length ? { scopes: t.scopes } : {}) } : {}),
      resultShape: name in sample ? shapeOf(sample[name]) : null,
      ...(name in sample ? { sampleResult: sample[name], sampleScene: sampleScene[name] } : {}),
      async: !!t.async,
      ...(t.mcpHeaders ? { mcpHeaders: t.mcpHeaders } : {}),
      // MRTR: the input this tool asked the client for in the replayed scenes (empty = never input_required).
      inputRequired: (inputMethods[name] || []).filter((m) => m !== 'requestState').sort(),
      requestState: (inputMethods[name] || []).includes('requestState'),
      reportsProgress: !!t.reportsProgress,
      ...(t.ui ? { ui: { resourceUri: t.ui.resourceUri || null, visibility: uiVisibility(t) } } : {}),
      ...(t.async ? { task: {
        ttlMs: t.task && t.task.ttlMs !== undefined ? t.task.ttlMs : 3600000,
        pollIntervalMs: t.task && t.task.pollIntervalMs !== undefined ? t.task.pollIntervalMs : 5000,
        takesInput: !!(t.task && typeof t.task.input === 'function'),
      } } : {}),
      implements: t.implements || [],
      scenes: used.tool[name] || [],
    }));
    const rest = Object.entries(def.rest || {}).map(([key, ep]) => {
      const p = parseRestEndpoint(key, ep);
      const hasSample = p.endpoint in sampleRest;
      const sampleVal = hasSample ? sampleRest[p.endpoint] : (ep.response !== undefined ? ep.response : undefined);
      return {
        key,
        method: p.method,
        path: p.path,
        endpoint: p.endpoint,
        doc: ep.doc || '',
        ...(ep.tool ? { tool: ep.tool } : {}),
        ...(p.auth ? { auth: p.auth } : {}),
        status: p.status,
        ...(ep.errors && ep.errors.length ? { errors: [...ep.errors] } : {}),
        ...(ep.stream ? { stream: ep.stream } : {}),
        ...(ep.events && ep.events.length ? { events: [...ep.events] } : {}),
        ...(ep.webhooks && ep.webhooks.length ? {
          webhooks: ep.webhooks.map((w) => ({
            event: w.event,
            method: String(w.method || 'POST').toUpperCase(),
            ...(w.param ? { param: w.param } : {}),
            doc: w.doc || '',
            ...(w.example !== undefined ? { example: w.example } : {}),
          })),
        } : {}),
        ...(ep.params !== undefined ? { params: ep.params } : {}),
        ...(ep.query !== undefined ? { query: ep.query } : {}),
        ...(ep.body !== undefined ? { body: ep.body } : {}),
        example: p.example,
        inputSchema: ep.inputSchema || shapeOf(p.example || {}),
        ...(ep.response !== undefined ? { response: ep.response } : {}),
        resultShape: sampleVal !== undefined ? shapeOf(sampleVal) : null,
        ...(hasSample ? { sampleResult: sampleRest[p.endpoint], sampleScene: sampleRestScene[p.endpoint] } : {}),
        executable: typeof ep.run === 'function',
        implements: ep.implements || [],
        scenes: used.rest[p.endpoint] || [],
      };
    });
    const taskHarness = harnessOf(sel.harness).tasks || null;
    const tasks = {
      extension: TASKS_EXT,
      declared: tools.some((t) => t.async),
      methods: ['tasks/get', 'tasks/update', 'tasks/cancel'],
      // How the selected harness learns a task's state: 'poll' (tasks/get), or 'unknown' when its docs are silent.
      delivery: taskHarness ? taskHarness.delivery : 'unknown',
      tools: tools.filter((t) => t.async).map((t) => t.name),
      statuses: Object.fromEntries(['working', 'input_required', 'completed', 'failed', 'cancelled'].map((k) => [k, used.task[k] || []])),
    };
    const hooks = Object.entries(def.hooks || {}).map(([event, h]) => ({
      event, async: !!h.async, implements: h.implements || [], scenes: used.hook[event] || [],
    }));
    // Skills over MCP is a harness-level feature. Each harness resolves its SKILLS support (the
    // selected one under the current selection, the rest under their defaults); any that resolves
    // to 'no' (supportsSkills false) warns that the skill would need a local copy. Unknown stays unknown.
    const skillSupport = Object.entries(harnesses).map(([id, h]) => {
      const r = resolveSupport(id, 'SKILLS', id === sel.harness ? sel : selectionOf({}, { harness: id }));
      return { harness: id, label: h.label, status: r.status, reason: r.unmet.join('; ') || r.note || '' };
    });
    const skillGaps = skillSupport.filter((x) => x.status === 'no');
    const skills = Object.entries(def.skills || {}).map(([name, s]) => ({
      name,
      slashName: `/${isPluginSkill(s) ? '' : `${def.server}:`}${name}`,
      delivery: isPluginSkill(s) ? 'plugin' : 'mcp',
      summary: s.summary || '',
      body: s.body || '',
      tokens: tok(s.body || ''),
      implements: s.implements || [],
      scenes: used.skill[name] || [],
      warnings: isPluginSkill(s) ? [] : skillGaps.map((x) => `${x.label} does not support Skills over MCP (${x.reason}); /${def.server}:${name} would need a local copy.`),
      unsupportedHarnesses: isPluginSkill(s) ? [] : skillGaps,
      harnessSupport: isPluginSkill(s) ? [] : skillSupport,
      uri: `${skillRoot(name, s)}/SKILL.md`,
      resources: s.dynamic ? 'dynamic' : [['SKILL.md', s.body || ''], ...Object.entries(s.files || {})].map(([p, t]) => ({ path: p, digest: `sha256:${sha256(t)}`, size: byteSize(t) })),
      ...(s.unlisted ? { unlisted: true } : {}),
    }));
    const events = Object.entries(def.events || {}).map(([name, e]) => ({
      name, doc: e.doc || '', implements: e.implements || [], scenes: used.event[name] || [],
    }));
    const srv = serverProtocol(def, (Object.values(def.worlds || {})[0] || (() => ({})))());
    const transports = transportsOf(def);
    const deprecatedUsed = Object.keys(used.deprecated).sort().map((m) => ({
      method: m, feature: depFlags[m].feature, status: depFlags[m].status, level: depFlags[m].level, note: depFlags[m].note, scenes: used.deprecated[m],
    }));
    const SPEC_BASE = `https://modelcontextprotocol.io/specification/${MCP_MODERN}`;
    const currentStandards = [];
    const legacyStandards = [];
    if (srv.declared && srv.modern.length) {
      currentStandards.push({
        name: 'Stateless core (server/discover + _meta)',
        standard: 'MCP Core / JSON-RPC 2.0',
        version: srv.modern.join(', '),
        url: `${SPEC_BASE}/basic`,
        detail: srv.era === 'dual' ? 'Dual-era (modern + legacy fallback)' : 'Stateless per-request _meta',
      });
    }
    if (srv.declared && srv.legacy.length) {
      legacyStandards.push({
        name: 'Stateful initialize handshake',
        standard: 'MCP Core (legacy) / JSON-RPC 2.0',
        version: srv.legacy.join(', '),
        url: `https://modelcontextprotocol.io/specification/${srv.legacy[0]}/basic/lifecycle`,
        status: 'legacy',
        detail: srv.era === 'dual' ? `Dual-era fallback alongside ${srv.modern.join(', ')}` : `Legacy-only (superseded by MCP ${MCP_MODERN})`,
      });
    }
    const txParts = [transports.stdio ? 'stdio' : null, transports.http ? `Streamable HTTP (${transports.http.endpoint})` : null].filter(Boolean);
    if (txParts.length) {
      currentStandards.push({
        name: 'Transports (stdio & Streamable HTTP)',
        standard: 'MCP Transports',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/basic/transports`,
        detail: txParts.join(', '),
      });
    }
    if (tools.length) {
      currentStandards.push({
        name: 'Tools & structured results',
        standard: 'MCP Tools / JSON-RPC 2.0',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/server/tools`,
        detail: `${tools.length} tool${tools.length === 1 ? '' : 's'}`,
      });
    }
    if (hasResources(def)) {
      const rCount = Object.keys(def.resources || {}).length + Object.keys(def.resourceTemplates || {}).length;
      currentStandards.push({
        name: 'Resources & templates',
        standard: 'MCP Resources',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/server/resources`,
        detail: rCount ? `${rCount} resource${rCount === 1 ? '' : 's'}/template${rCount === 1 ? '' : 's'}` : 'resources capability declared',
      });
    }
    if (Object.keys(def.prompts || {}).length) {
      const pCount = Object.keys(def.prompts || {}).length;
      currentStandards.push({
        name: 'Prompts',
        standard: 'MCP Prompts',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/server/prompts`,
        detail: `${pCount} prompt${pCount === 1 ? '' : 's'}`,
      });
    }
    if (Object.keys(def.completions || {}).length) {
      currentStandards.push({
        name: 'Argument completion',
        standard: 'MCP Completion',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/server/utilities/completion`,
        detail: `${Object.keys(def.completions || {}).length} completer${Object.keys(def.completions || {}).length === 1 ? '' : 's'}`,
      });
    }
    if (tools.some((t) => t.reportsProgress)) {
      currentStandards.push({
        name: 'Progress & cancellation',
        standard: 'MCP Utilities',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/basic/utilities/progress`,
        detail: `${tools.filter((t) => t.reportsProgress).length} progress-reporting tool(s)`,
      });
    }
    const subOffer = def.mcp ? serverSubscriptions(def) : null;
    if (subOffer && Object.values(subOffer).some((v) => v && (!Array.isArray(v) || v.length))) {
      currentStandards.push({
        name: 'Subscriptions (subscriptions/listen)',
        standard: 'MCP Subscriptions',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/basic/utilities/subscriptions`,
        detail: Object.entries(subOffer).filter(([, v]) => v && (!Array.isArray(v) || v.length)).map(([k]) => k).join(', '),
      });
    }
    if (tools.some((t) => t.inputRequired.length > 0 || t.requestState) || Object.values(promptInputs).some((ms) => ms.length > 0)) {
      currentStandards.push({
        name: 'Multi round-trip & Elicitation',
        standard: 'MCP MRTR / Elicitation',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/client/elicitation`,
        detail: 'input_required round-trips',
      });
    }
    if (tasks.declared) {
      currentStandards.push({
        name: 'Async Tasks',
        standard: 'io.modelcontextprotocol/tasks (SEP-2663)',
        version: MCP_MODERN,
        url: 'https://modelcontextprotocol.io/extensions/tasks/overview',
        detail: tasks.tools.join(', '),
      });
    }
    if (events.length) {
      currentStandards.push({
        name: 'Events',
        standard: 'io.modelcontextprotocol/events (SEP-3415)',
        version: MCP_MODERN,
        url: 'https://modelcontextprotocol.io/extensions/events/overview',
        detail: events.map((e) => e.name).join(', '),
      });
    }
    const mcpSkills = skills.filter((k) => k.delivery === 'mcp');
    const pluginSkills = skills.filter((k) => k.delivery === 'plugin');
    if (mcpSkills.length) {
      currentStandards.push({
        name: 'Skills over MCP',
        standard: 'io.modelcontextprotocol/skills',
        version: MCP_MODERN,
        url: 'https://modelcontextprotocol.io/extensions/skills/overview',
        detail: `${mcpSkills.length} skill${mcpSkills.length === 1 ? '' : 's'}`,
      });
    }
    if (pluginSkills.length) {
      currentStandards.push({
        name: 'Plugin-delivered skills',
        standard: 'Harness plugin skills',
        version: 'harness-native',
        url: 'https://code.claude.com/docs/en/skills',
        detail: `${pluginSkills.length} skill${pluginSkills.length === 1 ? '' : 's'}`,
      });
    }
    if (tools.some((t) => t.ui)) {
      currentStandards.push({
        name: 'MCP Apps',
        standard: 'io.modelcontextprotocol/ui',
        version: '2026-01-26',
        url: 'https://modelcontextprotocol.io/extensions/apps/overview',
        detail: `${tools.filter((t) => t.ui).length} UI tool(s)`,
      });
    }
    if (Object.keys(authSeen).length) {
      currentStandards.push({
        name: 'Authorization',
        standard: 'OAuth 2.1 / RFC 9728 / RFC 8707 / RFC 9207',
        version: MCP_MODERN,
        url: `${SPEC_BASE}/basic/authorization`,
        detail: `${Object.keys(authSeen).length} issuer(s)`,
      });
    }
    const DEP_STANDARD = {
      'registration/dcr': ['RFC 7591 (DCR)', 'deprecated', 'https://datatracker.ietf.org/doc/html/rfc7591'],
      'transport/sse': ['MCP HTTP+SSE', '2024-11-05', `${SPEC_BASE}/basic/transports`],
      ping: ['MCP Base (ping)', '2024-11-05', `${SPEC_BASE}/changelog`],
      'logging/setLevel': ['MCP Logging', '2024-11-05', `${SPEC_BASE}/server/utilities/logging`],
      'notifications/roots/list_changed': ['MCP Roots', '2024-11-05', `${SPEC_BASE}/client/roots`],
      'roots/list': ['MCP Roots', MCP_DEPRECATED_SINCE, `${SPEC_BASE}/client/roots`],
      'sampling/createMessage': ['MCP Sampling', MCP_DEPRECATED_SINCE, `${SPEC_BASE}/client/sampling`],
      'notifications/message': ['MCP Logging', MCP_DEPRECATED_SINCE, `${SPEC_BASE}/server/utilities/logging`],
    };
    for (const d of deprecatedUsed) {
      const [std, ver, url] = DEP_STANDARD[d.method] || [`MCP (${d.method})`, MCP_DEPRECATED_SINCE, `${SPEC_BASE}/changelog`];
      legacyStandards.push({
        name: `${d.feature} (${d.method})`,
        standard: std,
        version: ver,
        url,
        status: d.status,
        detail: `${d.note} (${d.scenes.length} scene${d.scenes.length === 1 ? '' : 's'})`,
      });
    }
    const unsupportedBySimulator = [
      { name: 'MCP Apps HTML execution & host chrome', standard: 'io.modelcontextprotocol/ui', version: '2026-01-26', url: 'https://modelcontextprotocol.io/extensions/apps/overview', detail: 'Display-mode negotiation and ui/* bridge messages are modelled; iframe HTML is not executed.' },
      { name: 'Events error/termination & webhooks', standard: 'io.modelcontextprotocol/events (SEP-3415)', version: MCP_MODERN, url: 'https://modelcontextprotocol.io/extensions/events/overview', detail: 'events/error, terminated, truncated and server-to-server webhooks are not modelled.' },
      { name: 'Task push notifications', standard: 'io.modelcontextprotocol/tasks (SEP-2663)', version: MCP_MODERN, url: 'https://modelcontextprotocol.io/extensions/tasks/overview', detail: 'Polling via tasks/get is modelled; notifications/tasks push is not modelled.' },
      { name: 'Dynamic Client Registration flow', standard: 'RFC 7591 (deprecated)', version: 'deprecated', url: 'https://datatracker.ietf.org/doc/html/rfc7591', detail: 'Flagged as deprecated only; DCR server registration round-trips are not simulated.' },
      { name: 'Per-authorization list caching & binary resource chunks', standard: 'MCP Core / Resources', version: MCP_MODERN, url: `${SPEC_BASE}/server/resources`, detail: 'Public/private list cache hints and text/JSON resources are modelled; per-auth cache and binary chunk streaming are not.' },
    ];
    const HARNESS_SIM_FEATURES = [
      { key: 'hooks.http', label: 'HTTP hooks' },
      { key: 'hooks.async', label: 'Async hooks' },
      { key: 'TASKS', label: 'Tasks' },
      { key: 'SKILLS', label: 'Skills (MCP)' },
      { key: 'APPS', label: 'MCP Apps' },
      { key: 'SUBSCRIPTIONS.listen', label: 'Channels' },
      { key: 'ELICITATION', label: 'Elicitation' },
    ];
    const harnessSummary = Object.entries(harnesses).map(([id, h]) => {
      const defSel = selectionOf({}, { harness: id });
      const features = HARNESS_SIM_FEATURES.map(({ key, label }) => {
        const r = resolveSupport(id, key, defSel);
        const note = [r.note, ...(r.unmet || [])].filter(Boolean).join('; ');
        return { key, label, status: r.status, url: r.source || null, note };
      });
      return {
        id,
        label: h.label,
        modes: h.modes || [],
        surfaces: h.surfaces || [],
        launch: h.launch || {},
        toolNameExample: h.toolName('server', 'tool'),
        features,
      };
    });
    return {
      server: { name: def.server, simName: def.name },
      harness: sel.harness,
      protocol: {
        target: MCP_MODERN,
        declared: srv.declared,
        versions: srv.versions,
        era: srv.era,
        allowLegacy: !!(def.mcp && def.mcp.allowLegacy),
        current: currentStandards,
        legacy: legacyStandards,
        harnesses: harnessSummary,
        harnessFeatureLabels: HARNESS_SIM_FEATURES.map((f) => f.label),
        unsupported: unsupportedBySimulator,
      },
      capabilities: {
        tools: tools.length > 0,
        tasks: tools.some((t) => t.async),
        inputRequired: tools.some((t) => t.inputRequired.length > 0 || t.requestState) || Object.values(promptInputs).some((ms) => ms.length > 0),
        skills: skills.length > 0,
        events: events.length > 0,
        apps: tools.some((t) => t.ui),
        hooks: hooks.length > 0,
        // As the server declares it: its own resources, or the resources capability the skills
        // extension requires (skill files are read with resources/read). resources.modelled below
        // still says whether the sim defines resources of its own.
        resources: hasResources(def) || skills.length > 0,
        prompts: Object.keys(def.prompts || {}).length > 0,
      },
      transports,
      pagination: Object.fromEntries(Object.entries(LIST_CONFIGS).map(([k, v]) => [k, { pageSize: (def[v] || {}).pageSize || 0, ttlMs: (def[v] || {}).ttlMs, cacheScope: (def[v] || {}).cacheScope }])),
      support: supportMatrix(sel.harness, sel).map((x) => ({ feature: x.feature, title: x.title, status: x.status })),
      tools,
      rest,
      tasks,
      hooks,
      skills,
      events,
      // Deprecated and removed features the replayed scenes exercise, with the scenes (warning = deprecated or
      // legacy-only, error = removed on a modern connection), plus what the server declares.
      deprecated: {
        since: MCP_DEPRECATED_SINCE,
        earliestRemoval: MCP_EARLIEST_REMOVAL,
        logging: !!(def.mcp && (def.mcp.logging || Object.values(def.tools || {}).some((t) => t.logs))),
        used: deprecatedUsed,
      },
      // The core subscriptions/listen offer (distinct from `events`, the Events extension).
      subscriptions: { modelled: true, offer: subOffer, scenes: used.subscription },
      resources: {
        modelled: hasResources(def),
        capability: resourcesCapability(def),
        entries: Object.entries(def.resources || {}).map(([name, r]) => ({
          name, ...resourceEntry(r, (Object.values(def.worlds || {})[0] || (() => ({})))()), implements: r.implements || [],
          scenes: used.resource[r.uri] || [],
        })),
        templates: Object.entries(def.resourceTemplates || {}).map(([name, t]) => ({
          name, uriTemplate: t.uriTemplate, title: t.title, description: t.description, mimeType: t.mimeType,
          annotations: t.annotations, implements: t.implements || [],
          scenes: Object.keys(used.resource).filter((u) => matchTemplate(t.uriTemplate, u)).flatMap((u) => used.resource[u]),
        })),
      },
      prompts: {
        modelled: Object.keys(def.prompts || {}).length > 0,
        entries: promptList(def).map((p) => ({
          ...p,
          command: PROMPT_COMMANDS[sel.harness] ? PROMPT_COMMANDS[sel.harness](def.server, p.name) : null,
          implements: def.prompts[p.name].implements || [],
          // MRTR: the input this prompt asked the client for in the replayed scenes (empty = never input_required).
          inputRequired: (promptInputs[p.name] || []).filter((m) => m !== 'requestState').sort(),
          requestState: (promptInputs[p.name] || []).includes('requestState'),
          scenes: used.prompt[p.name] || [],
        })),
      },
      // Error code policy (2026-07-28): the codes a server may use, classified by errorPolicy.
      errors: { codes: [-32020, -32021, -32022, -32601, -32602].map(errorPolicy), forbidden: [-32002, -32042] },
      auth: Object.values(authSeen),
      uiResources: Object.entries(def.uiResources || {}).map(([uri, r]) => ({
        uri, mimeType: r.mimeType || APP_MIME, title: r.title || '', csp: r.csp || null, permissions: r.permissions || null,
        tools: Object.keys(def.tools || {}).filter((n) => def.tools[n].ui && def.tools[n].ui.resourceUri === uri),
      })),
      completions: {
        modelled: Object.keys(def.completions || {}).length > 0,
        capability: Object.keys(def.completions || {}).length ? {} : null,
        entries: Object.entries(def.completions || {}).map(([name, c]) => ({
          name, ref: normRef(c.ref), argument: c.argument, implements: c.implements || [],
          scenes: used.completion[`${refLabel(normRef(c.ref))}#${c.argument}`] || [],
        })),
      },
    };
  }

  // Deterministic machine-readable export for downstream specification generators (e.g. Efficient MCP specify).
  function exportSpec(def, opts = {}) {
    const ns = nodes(def);
    const a = analyze(def, opts);
    const sel = selectionOf(def, opts);
    const harnessId = sel.harness;
    const leaves = ns.filter((n) => n.leaf).map((n) => {
      const r = run(def, n.id, undefined, undefined, opts);
      return {
        id: n.id,
        pathKey: n.pathKey,
        world: n.world,
        chain: n.chain.map((c) => c.title),
        title: n.title,
        status: a.status[n.id],
        traceHash: a.hashes[n.id],
        tokens: r.events.reduce((acc, e) => acc + (e.tokens || 0), 0),
        checks: r.checks,
        events: r.events.map((ev) => ({
          step: ev.step,
          type: ev.type,
          ...(ev.title ? { title: ev.title } : {}),
          ...(ev.tool ? { tool: ev.tool, args: ev.args, result: ev.result, error: ev.error, asyncTask: ev.asyncTask } : {}),
          ...(ev.type === 'rest' ? { endpoint: ev.endpoint, method: ev.method, path: ev.path, req: ev.req, status: ev.status, result: ev.result, error: ev.error } : {}),
          ...(ev.event ? { event: ev.event, async: ev.async, user: ev.user, raw: ev.raw, wakes: ev.wakes, payload: ev.payload, filter: ev.filter } : {}),
          ...(ev.skill ? { skill: ev.skill, summary: ev.summary } : {}),
          ...(ev.taskId ? { taskId: ev.taskId, result: ev.result } : {}),
          ...(ev.taskStatus ? { taskStatus: ev.taskStatus, taskTool: ev.taskTool, user: ev.user, error: ev.error } : {}),
          ...(ev.type === 'task-input' ? { key: ev.key, mode: ev.mode, action: ev.action, problems: ev.problems } : {}),
          ...(ev.text && !ev.tool ? { text: ev.text } : {}),
          ...(ev.req ? { req: ev.req, label: ev.label, pass: ev.pass, error: ev.error } : {}),
          ...(ev.type === 'connect' ? { ok: ev.ok, client: ev.client, era: ev.era, protocol: ev.protocol, serverEra: ev.serverEra, serverInfo: ev.serverInfo, user: ev.user, error: ev.error } : {}),
          ...(ev.type === 'transport' ? { transport: ev.transport, outcome: ev.outcome, httpStatus: ev.httpStatus, retried: ev.retried, restarted: ev.restarted, problems: ev.problems } : {}),
          ...(ev.deprecations && ev.deprecations.length ? { deprecations: ev.deprecations } : {}),
          ...(ev.logging ? { logging: ev.logging } : {}),
          ...(ev.type === 'removed' ? { method: ev.method, kind: ev.kind, outcome: ev.outcome, user: ev.user } : {}),
          ...(ev.type === 'mrtr' ? { rounds: ev.rounds, completed: ev.completed, stopped: ev.stopped, problems: ev.problems, notes: ev.notes } : {}),
          ...(ev.type === 'app' ? { rendered: ev.rendered, resourceUri: ev.resourceUri, interactions: ev.interactions, context: ev.context, problems: ev.problems } : {}),
          ...(ev.rpcError ? { rpcError: ev.rpcError } : {}),
          ...(ev.type === 'resource' ? { uri: ev.uri, by: ev.by, ok: ev.ok, contents: ev.contents, cache: ev.cache } : {}),
          ...(ev.type === 'prompts-list' ? { prompts: ev.prompts, pages: ev.pages, cache: ev.cache, pageCaches: ev.pageCaches } : {}),
          ...(ev.type === 'resources-list' ? { templates: ev.templates, entries: ev.entries, shown: ev.shown, pages: ev.pages, cache: ev.cache, pageCaches: ev.pageCaches } : {}),
          ...(ev.type === 'completion' ? { ref: ev.ref, argument: ev.argument, value: ev.value, values: ev.values, total: ev.total, hasMore: ev.hasMore, context: ev.context } : {}),
          ...(ev.type === 'resource-notify' ? { what: ev.what, uri: ev.uri, delivered: ev.delivered } : {}),
          ...(ev.wire ? { wire: ev.wire } : {}),
          ...(ev.warn ? { warn: ev.warn } : {}),
          ...(ev.caveats ? { caveats: ev.caveats } : {}),
          ...(ev.reqs && ev.reqs.length ? { reqs: ev.reqs } : {}),
          tokens: ev.tokens || 0,
        })),
        ...(opts.includeState ? { finalState: r.state } : {}),
      };
    });
    const broken = a.rows.filter((r) => r.state === 'broken').length;
    return {
      formatVersion: 1,
      name: def.name,
      server: def.server,
      harness: harnessId,
      harnessSelection: { mode: sel.mode, surface: sel.surface, version: sel.version, protocol: sel.protocol, optIns: sel.optIns, auth: sel.auth },
      harnessSupport: supportMatrix(harnessId, sel).map((s) => ({
        feature: s.feature, milestone: s.milestone, declared: s.declared, status: s.status,
        conditions: s.conditions, unmet: s.unmet, open: s.open, source: s.source,
        ...(s.parts ? { parts: s.parts.map((x) => ({ feature: x.feature, declared: x.declared, status: x.status, conditions: x.conditions, unmet: x.unmet, open: x.open, source: x.source })) } : {}),
      })),
      apiSpec: apiSpec(def, opts),
      intent: def.intent || null,
      // Traceable requirement IDs only (executable model, invariants, and traces below are the source of truth).
      requirements: requirementEntries(def).map(([id]) => ({ id, ...(requirementOwner(def, id) ? { owner: requirementOwner(def, id) } : {}) })),
      // The server's protocol declaration; null when the sim does not model the protocol layer.
      mcp: def.mcp ? (() => {
        const p = serverProtocol(def, null);
        return {
          versions: typeof def.mcp.versions === 'function' ? 'per-world' : p.versions,
          era: typeof def.mcp.versions === 'function' ? 'per-world' : p.era,
          serverInfo: p.serverInfo, instructions: p.instructions, capabilities: p.capabilities,
          ttlMs: p.ttlMs, cacheScope: p.cacheScope, implements: p.implements,
          errorCodes: [-32020, -32021, -32022, -32601, -32602].map(errorPolicy),
        };
      })() : null,
      tools: Object.entries(def.tools || {}).map(([name, t]) => ({
        name, doc: t.doc || '', example: t.example || {}, async: !!t.async, implements: t.implements || [],
        ...(t.requires ? { requires: t.requires } : {}),
        ...(t.async && t.task ? { task: { ttlMs: t.task.ttlMs, pollIntervalMs: t.task.pollIntervalMs } } : {}),
      })),
      hooks: Object.entries(def.hooks || {}).map(([event, h]) => ({
        event, async: !!h.async, implements: h.implements || [],
      })),
      skills: Object.entries(def.skills || {}).map(([name, s]) => ({
        name, summary: s.summary || '', body: s.body || '', tokens: tok(s.body || ''), implements: s.implements || [],
      })),
      events: Object.entries(def.events || {}).map(([name, e]) => ({
        name, doc: e.doc || '', implements: e.implements || [],
      })),
      ...(def.prompts ? { prompts: promptList(def).map((p) => ({ ...p, implements: def.prompts[p.name].implements || [] })) } : {}),
      ...(def.rest ? { rest: Object.entries(def.rest).map(([k, ep]) => {
        const p = parseRestEndpoint(k, ep);
        return {
          method: p.method, path: p.path, endpoint: p.endpoint, doc: ep.doc || '',
          ...(ep.tool ? { tool: ep.tool } : {}),
          ...(p.auth ? { auth: p.auth } : {}),
          status: p.status,
          ...(ep.errors && ep.errors.length ? { errors: [...ep.errors] } : {}),
          ...(ep.stream ? { stream: ep.stream } : {}),
          ...(ep.events && ep.events.length ? { events: [...ep.events] } : {}),
          ...(ep.webhooks && ep.webhooks.length ? { webhooks: ep.webhooks } : {}),
          example: p.example, implements: ep.implements || [],
        };
      }) } : {}),
      worlds: Object.keys(def.worlds || {}),
      invariants: (def.invariants || []).map((inv) => ({ tests: inv.tests, label: inv.label })),
      scenes: leaves,
      analysis: {
        passed: broken === 0 && a.problems.length === 0,
        broken,
        problems: a.problems,
        converges: a.converges,
        deprecations: a.deprecations,
        rows: a.rows,
      },
    };
  }

  // What the agent is given about each tool: its full name, its description and an example input.
  function toolDefinitionsPart(def, harnessId, role = 'system · tool definitions') {
    const h = harnessOf(harnessId || def.harness || 'claude-code');
    const definitions = Object.entries(def.tools || {})
      .filter(([, t]) => uiVisibility(t).includes('model'))
      .map(([name, t]) => ({
        name: h.toolName(def.server, name), ...(t.async ? { async: true } : {}),
        description: t.doc, example: t.example || {},
      }));
    const text = definitions.map(t => `${t.name}${t.async ? ' [async task]' : ''}\n  ${t.description}\n  input e.g. ${JSON.stringify(t.example)}`).join('\n');
    return { role, text, definitions };
  }
  function toolText(def, harnessId) {
    return toolDefinitionsPart(def, harnessId).text;
  }
  function skillCatalogText(def) {
    const entries = Object.entries(def.skills || {}).filter(([, s]) => !s.unlisted);
    if (!entries.length) return '';
    // A plugin skill's slash name is its own name; an MCP skill's is prefixed with the server.
    return entries.map(([name, s]) => `/${isPluginSkill(s) ? '' : `${def.server}:`}${name} — ${s.summary || ''}`).join('\n');
  }
  const toolCost = (def, harnessId) => tok(toolText(def, harnessId)) + tok(skillCatalogText(def));

  // ---- Markdown for an agent reply (say) -------------------------------------------------------
  // GitHub-flavoured subset the way a terminal agent shows it: paragraphs, #-headings, fenced code, bullet and
  // numbered lists, GFM tables, **bold**, *italic*, `code`. Escaped by construction: every character of the
  // source passes through escHtml before any markup is added, and markup is only ever built from fixed tags.
  function markdownHTML(src) {
    const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const inline = (text) => String(text).split(/(`[^`\n]+`)/).map((part, i) => {
      if (i % 2) return '<code>' + escHtml(part.slice(1, -1)) + '</code>';
      return escHtml(part)
        .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1<em>$2</em>');
    }).join('');
    const splitRow = (line) => {
      let s = line.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
      const cells = [];
      let cur = '';
      let code = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '`') code = !code;
        if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
        if (ch === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      cells.push(cur.trim());
      return cells;
    };
    const isDelim = (line) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes('-');
    const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    const blank = (l) => !l.trim();
    const special = (l, next) => /^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(l) || (l.includes('|') && next !== undefined && isDelim(next));
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) { i++; continue; }
      if (/^\s*```/.test(line)) {
        const body = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
        i++;
        out.push('<pre class="md-code">' + escHtml(body.join('\n')) + '</pre>');
        continue;
      }
      const h = /^\s*(#{1,6})\s+(.*)$/.exec(line);
      if (h) { out.push('<p class="md-h">' + inline(h[2].replace(/\s+#+\s*$/, '')) + '</p>'); i++; continue; }
      if (line.includes('|') && i + 1 < lines.length && isDelim(lines[i + 1])) {
        const head = splitRow(line);
        const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : /^:-/.test(c) ? 'left' : ''));
        if (head.length === align.length) {
          i += 2;
          const rows = [];
          while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
          const cell = (tag, c, k) => '<' + tag + (align[k] ? ' style="text-align:' + align[k] + '"' : '') + '>' + inline(c === undefined ? '' : c) + '</' + tag + '>';
          out.push('<table class="md-table"><thead><tr>' + head.map((c, k) => cell('th', c, k)).join('') + '</tr></thead><tbody>'
            + rows.map((r) => '<tr>' + head.map((_, k) => cell('td', r[k], k)).join('') + '</tr>').join('') + '</tbody></table>');
          continue;
        }
      }
      const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        const ordered = /\d/.test(li[2]);
        const items = [];
        while (i < lines.length) {
          const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (m && /\d/.test(m[2]) === ordered) { items.push(m[3]); i++; continue; }
          if (items.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && !special(lines[i].trim())) { items[items.length - 1] += ' ' + lines[i].trim(); i++; continue; }
          break;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + ' class="md-list">' + items.map((t) => '<li>' + inline(t) + '</li>').join('') + '</' + tag + '>');
        continue;
      }
      const para = [];
      while (i < lines.length && !blank(lines[i]) && (para.length === 0 || !special(lines[i], lines[i + 1]))) para.push(lines[i++]);
      out.push('<p class="md-p">' + para.map((l) => inline(l.trim())).join('<br>') + '</p>');
    }
    return out.join('');
  }

  g.AgentSim = {
    act,
    steps,
    scene,
    harnesses,
    MCP_FEATURES,
    HOOK_FEATURES,
    SUPPORT_STATUSES,
    CONDITION_KEYS,
    selectionOf,
    resolveSupport,
    supportMatrix,
    launchCommand,
    bannerOf,
    validateAdapter,
    MCP_MODERN,
    META,
    MCP_ERRORS,
    errorPolicy,
    rpcFail,
    TASKS_EXT,
    serverProtocol,
    answerRpc,
    // Streamable HTTP header values (plain ASCII or the =?base64?...?= sentinel); mcp.mjs's HTTP
    // endpoint decodes Mcp-Name and Mcp-Param-* with the same functions the transport step uses.
    encodeHeaderValue,
    decodeHeaderValue,
    sha256,
    nodes,
    needsOf,
    run,
    traceHash,
    branchPlacement,
    analyze,
    requirementStamp,
    staleChecks,
    exportSpec,
    apiSpec,
    inputRequired,
    toolCost,
    tok,
    pretty,
    markdownHTML,
    sim: null,
    define(def) {
      g.AgentSim.sim = def;
      return def;
    },
  };
})(globalThis);
