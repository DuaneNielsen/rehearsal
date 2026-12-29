# MCP standards support matrix

What `projects/rehearsal` supports today against MCP spec revision **2026-07-28**.

- **Spec read:** <https://modelcontextprotocol.io/specification/2026-07-28> (index, changelog,
  deprecated registry, base protocol, versioning, MRTR, subscriptions, progress, cancellation,
  transports overview, stdio, Streamable HTTP, authorization and its three sub-pages, discover,
  tools, resources, prompts, caching, completion, pagination, logging, roots, sampling, elicitation)
  and the extension pages (overview, client matrix, Tasks, Skills, MCP Apps, Auth extensions,
  Events). Fetched 2026-11-27 as the `.md` exports listed in `https://modelcontextprotocol.io/llms.txt`.
  The extension repositories (`ext-tasks`, `ext-skills`, `ext-auth`) were **not** read; the Apps
  row also rests on `ext-apps` 2026-01-26 `apps.mdx`, read by the Apps task.
- **Code audited:** `engine.js` (steps, the five harness adapters' support tables) and `mcp.mjs`
  (the MCP server), on `integ/rehearsal-final` after waves 1, 2a and 2b plus completion,
  pagination and deprecated were merged (merge head `f84796bcf`). The first audit was at
  `c7e6c6487`, before any standard task landed. Row 2 was re-audited after `mcp.mjs` gained the
  opt-in Streamable HTTP endpoint (`--http PORT`, task `REHEARSAL-T-MCP-HTTP`, from `b5b73a02f`).
- **Rows:** the standards named in the sibling milestones `REHEARSAL-M-MCP-*`, plus one extra row
  (Events) because the engine models that extension and the Subscriptions row has to be told
  apart from it.

## How to read it

- **Spec status** — `core` (in the base spec; most core utilities are optional to implement),
  `extension` (opt-in, negotiated through `capabilities.extensions`), `deprecated` (in the
  deprecated registry), `removed` (dropped in 2026-07-28).
- **Engine** — what a sim author can express in a `*.sim.js`: a scene step from `AgentSim.steps`,
  or a tool / hook / skill / event / server option.
- **mcp.mjs** — what Rehearsal's own MCP server speaks on the wire. It is **dual-era**: it answers
  `server/discover` and per-request `_meta` (2026-07-28, with `resultType`, `serverInfo` and cache
  hints) and still accepts the legacy `initialize` handshake (2024-11-05) for an older client;
  `--modern-only` drops the legacy era. Its capabilities are `tools` and `resources` only, so a
  standard it has nothing to offer for (no prompts, no long-running tools, no skills) is `n-a`.
- **Harness** — the engine's support entry for the row's `MCP_FEATURES` key, as five letters for
  `claude-code` / `codex` / `gemini-cli` / `antigravity` / `copilot`: `y` yes, `p` partial, `n`
  no, `u` unknown. A row split into parts gives each part (e.g. `form` / `url`). Conditions
  (interactive mode only, a minimum version, a surface, an opt-in) are in the row notes. `gemini-cli` entries were rechecked on 2026-12-26 against Google's docs and code (tag v0.74.1); those read from
  source say so in their note, and `u` there means no statement or implementation was found. `codex` entries were rechecked on 2026-12-26 against OpenAI's docs, changelog and source (tag rust-v0.180.0); those read from source say so in their note. `claude-code` entries were rechecked on 2026-12-26. An entry with no source is unverified elsewhere; most `u` values are "the vendor docs do not mention it".
- **Status** — `supported`: the engine models it and `mcp.mjs` conforms where it applies;
  `partial`: one of them covers some of it; `missing`: neither does; `n-a`: does not apply.

## Matrix

| # | Standard | Spec status | Methods / notifications | Engine | mcp.mjs | Harness (cc/cx/gm/ag/cp) | Status | Gap |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Stateless core, `server/discover`, per-request `_meta` | core | `server/discover`; `_meta` `io.modelcontextprotocol/*`; `resultType` | `def.mcp`, `connect()`: discover, `-32022` retry, dual-era fallback | dual-era discover + `_meta`; `initialize` fallback | `CORE` p/p/n/u/y | supported | client era unsourced except cc |
| 2 | Transports: stdio, Streamable HTTP | core (HTTP+SSE deprecated) | NDJSON stdio; HTTP POST + `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Mcp-Param-*` | `transport()`: stdio, HTTP headers + validation, SSE 405 | stdio; opt-in `--http` POST `/mcp`: headers + Origin validated, JSON replies, GET/DELETE 405 | stdio y/y/y/y/y; http y/y/y/y/y; sse y/u/y/n/p | supported | `mcp.mjs` replies JSON only (no SSE stream); engine lacks `Mcp-Name` on `resources/read` |
| 3 | Authorization | core, optional, HTTP only; DCR deprecated; 2 auth extensions | OAuth 2.1, RFC 9728 PRM, RFC 8707, RFC 9207 `iss`, CIMD | `authorize()`: 401, PRM, consent, scopes, step-up; opt-in `extension` (client-credentials, enterprise-managed); `expired` + `refreshToken` refresh | n-a (stdio; loopback HTTP, no auth) | `AUTH` y/y/y/y/y | supported | no vendor documents the extensions (client matrix empty); DCR only a flag |
| 4 | Tools | core | `tools/list`, `tools/call`, `notifications/tools/list_changed` | `call`, `listTools`: content types, `outputSchema`, annotations | list + call, `isError`, `-32602` | `TOOLS` y/y/y/y/y | supported | no `inputSchema` arg validation |
| 5 | Resources | core | `resources/list`, `resources/read`, `resources/templates/list`, `notifications/resources/{list_changed,updated}` | `listResources`, `readResource`, templates, `watchResources` | list + read of one URI, empty templates | `RESOURCES` y/y/y/y/p | supported | no `icons`/`size`, no `https://` |
| 6 | Prompts | core | `prompts/list`, `prompts/get`, `notifications/prompts/list_changed` | `prompts`, `prompt` (+ `input_required` on `mrtrLoop`), `listPrompts` (paged) | n-a (no prompts) | `PROMPTS` y/u/y/u/p | supported | list change has no agent effect (row 10) |
| 7 | Argument completion | core | `completion/complete` | `complete()`, `def.completions`, 100 cap | n-a (nothing to complete) | `COMPLETION` u/u/u/u/u | supported | no harness documents it |
| 8 | Pagination and list caching | core | `cursor`/`nextCursor`; `ttlMs`, `cacheScope` | `*Config` paging on tools/prompts/resources/skills | one page, `ttlMs` + `cacheScope` | `PAGINATION` y/y/p/u/p | supported | no per-authorization lists; cc and cx sourced |
| 9 | Progress and cancellation | core | `notifications/progress`, `notifications/cancelled` | `progressCall()`: progress, interrupt, rate limit, overlap, cancel race | n-a (no long calls) | progress y/u/y/y/y; cancel p/y/u/u/y | supported | server-sent `notifications/cancelled` ending a listen; cx progress (logged only) not modelled; ag progress CLI only |
| 10 | `subscriptions/listen` and list-changed | core | `subscriptions/listen`, `notifications/subscriptions/acknowledged` | `listen`, `listChanged` (opt-in `refetch`), `resourceUpdated`, `endListen` | none (static lists) | list_changed y/p/y/y/y; listen u/u/u/u/u | partial | `mcp.mjs` opens no stream; harness `listen` support unknown |
| 11 | Multi round-trip requests | core | `InputRequiredResult`, `inputRequests`, `inputResponses`, `requestState` | `mrtr`, `readResource`, `prompt` + `ctx.inputRequired` on `mrtrLoop` | n-a | `MRTR` u/y/n/u/p | supported | only cx, read from source |
| 12 | Elicitation (form, URL) | core client feature | `elicitation/create` inside `inputRequests` | `elicit` (form, URL), multi-round via `mrtr` | n-a | form y/y/n/u/y; url y/y/n/u/y | supported | ag names no mode; gm does not declare it, read from source; cx interactive only, read from source |
| 13 | Error codes | core | `-32020`, `-32021`, `-32022`, `-32602`, `-32601`, `isError` | `MCP_ERRORS`, `rpcFail`, `apiSpec().errors` | `-32601`/`-32602`/`-32022`/`-32700` | `ERRORS` p/u/u/u/u | supported | only cc documents `isError` results |
| 14 | Deprecated: roots, sampling, logging | deprecated (+ removed methods) | `roots/list`, `sampling/createMessage`, `notifications/message` | `mrtr`, `logCall`, `removed`; `analyze().deprecations` | removed `ping` refused on modern | roots y/n/y/u/u; sampling u/n/n/u/y; logging u/u/u/u/u | partial | none known in the sim; roots/sampling/logging harness support mostly unknown |
| 15 | Tasks extension | extension `io.modelcontextprotocol/tasks` | `tasks/get`, `tasks/update`, `tasks/cancel`, `notifications/tasks` | `async` tool + `task*` steps: poll, input, fail, cancel | n-a (no long tools) | `TASKS` y/y/n/u/u | supported | no `notifications/tasks`; cx in-turn polling not modelled |
| 16 | Skills over MCP | extension `io.modelcontextprotocol/skills` | `skills/list`, `skills/get`, `resources/read`, `resources/directory/read` | `skills*` steps: manifest, digest, approval | n-a (serves no skills) | `SKILLS` p/u/u/u/u | supported | no host prompting-mode model |
| 17 | MCP Apps | extension `io.modelcontextprotocol/ui` | `_meta.ui.resourceUri` → `ui://`; `ui/*` over postMessage | `app()`, `tool.ui`, `uiResources`, `ui/*` bridge | n-a (no `ui://`) | `APPS` n/u/n/y/p | partial | `size-changed`; HTML not run |
| 18 | Events (extra row) | extension `io.modelcontextprotocol/events` (Beta) | `events/list`, `events/poll`, `events/stream`, `events/subscribe` | `events` + `subscribe` + `push` + `eventsList` + `eventsPoll` + `eventsStream` | none | channels p/u/u/u/u | partial | cc MCP events (beta) not modelled; no `events/error`, `terminated`, `truncated`; no webhook (server-to-server, out of scope) |

**Supported (14):** 1 Stateless core, 2 Transports, 3 Authorization, 4 Tools, 5 Resources, 6 Prompts,
7 Completion, 8 Pagination and caching, 9 Progress and cancellation, 11 MRTR, 12 Elicitation,
13 Error codes, 15 Tasks, 16 Skills. **Partial (4):** 10 `subscriptions/listen`,
14 Deprecated features, 17 MCP Apps, 18 Events. **Missing:** none. **n-a:** none.
At the first audit (`c7e6c6487`) it was missing 11, partial 7, supported 0.

## Row notes

- **1 Stateless core** — Every request MUST carry `_meta["io.modelcontextprotocol/protocolVersion"]`
  and `["io.modelcontextprotocol/clientCapabilities"]`; `clientInfo` SHOULD, `logLevel` MAY. Missing
  required `_meta` is `-32602` (HTTP 400). Every result MUST carry `resultType`
  (`complete` | `input_required`; extensions add more, e.g. Tasks' `task`) and SHOULD carry
  `_meta["io.modelcontextprotocol/serverInfo"]`. `server/discover` is MUST for servers and returns
  `supportedVersions`, `capabilities` (incl. `extensions`), `instructions`, `ttlMs`, `cacheScope`.
  **Now:** `def.mcp` declares versions, serverInfo, instructions and cache hints; `connect()` plays
  the discover probe, the `-32022` retry and the dual-era fallback, and every modern request and
  result carries `_meta` and `resultType`. `mcp.mjs` is dual-era (see the legend). Claude Code's
  `CORE` entry is `partial` (sourced: the v2 client runtime negotiates 2026-07-28 where the server
  supports it); the other four are unknown, so a sim picks the client era with `connect({ client })`
  or a harness protocol. `logLevel` appears only on the `logCall` step (row 14).
- **2 Transports** — stdio: newline-delimited JSON-RPC, no embedded newlines, server never writes
  requests, logs to stderr, shuts down on stdin EOF; a dual-era client probes with
  `server/discover` first. Streamable HTTP: one POST per message, response is JSON or a
  request-scoped SSE stream, `MCP-Protocol-Version` on every POST (must match body, else 400
  `-32020`), `Mcp-Method` on every request, `Mcp-Name` only on `tools/call` / `resources/read` /
  `prompts/get`, `Mcp-Param-*` from `x-mcp-header`, unknown method 404 `-32601`, GET/DELETE 405,
  `Mcp-Session-Id` and `Last-Event-ID` ignored, broken stream loses the request (client re-issues
  with a new id). HTTP+SSE is in the deprecated registry. **Now:** the `transport(kind)` step models
  stdio framing, restart and listen demux, Streamable HTTP headers (base64 sentinel for non-ASCII),
  Origin / 405 / 400 / 404 validation, JSON or SSE replies and the lost-stream re-issue, and the
  deprecated HTTP+SSE client's 405. Per-part harness entries are as in the table (antigravity
  rejects SSE in config files; copilot SSE is partial). `mcp.mjs` speaks stdio by default and,
  with `--http PORT` (loopback `127.0.0.1` unless `--http-host`), Streamable HTTP instead: one POST
  endpoint `/mcp` whose `admitHttp()` checks path 404, Origin 403 (loopback origins and any
  `--http-origin` allowed, absent accepted), method 405 `Allow: POST` (so the HTTP+SSE client's GET
  is 405), `Content-Type` 415, `Accept` 406, a 4 MiB body cap 413, `-32700`/`-32600` framing,
  `MCP-Protocol-Version` (missing or not the body's `_meta` value `-32020`, unsupported `-32022`),
  `Mcp-Method`, `Mcp-Name` on `tools/call` / `resources/read` / `prompts/get` and `Mcp-Param-*` for
  `x-mcp-header` arguments (`-32020`), decoding the base64 sentinel with the engine's
  `decodeHeaderValue`; then it hands the body to the same `createHandler()` stdio uses. A
  notification is 202, `-32601` 404, any other error 400. The HTTP endpoint is modern-only
  (`initialize` is `-32022`); `Mcp-Session-Id` and `Last-Event-ID` are ignored. Gaps: replies are
  always `application/json`, never a request-scoped SSE stream (a server MAY choose JSON);
  `serve.mjs` is the review UI, not an MCP endpoint. Not modelled in the engine: `Mcp-Name` on `resources/read` / `prompts/get`, a
  DELETE-specific scene, an absent Origin (accepted).
- **3 Authorization** — Optional, and only for HTTP transports; stdio SHOULD take credentials from
  the environment. `mcp.mjs`'s HTTP endpoint is loopback-bound and has no authorization.
  **Now:** the `authorize()` step models 401 + `WWW-Authenticate`, RFC 9728
  protected-resource metadata, RFC 8707 `resource`, PKCE, the RFC 9207 `iss` check, the registration
  order (pre-registration, Client ID Metadata Documents, DCR flagged deprecated), credentials keyed
  by issuer and the 403 `insufficient_scope` step-up; `apiSpec().auth` lists issuers and scopes.
  All five harnesses document OAuth (gemini-cli interactive only). **Also now (opt-in):** the two
  auth extensions from the spec's "MCP Authorization Extensions" section
  (<https://modelcontextprotocol.io/extensions/auth/overview.md>; pages `oauth-client-credentials`
  and `enterprise-managed-authorization`, read 2026-11-29), as `authorize({ extension })`.
  `io.modelcontextprotocol/oauth-client-credentials`: no browser, no consent; `client_credentials`
  grant with a JWT assertion (aud is the issuer alone, RFC 10070) or a secret, `resource` on the
  token request, `expectedIssuer` pin. `io.modelcontextprotocol/enterprise-managed-authorization`:
  RFC 8693 exchange of the identity assertion for an ID-JAG at the enterprise IdP, then the
  `jwt-bearer` grant at the MCP authorization server, never its authorize endpoint; an IdP policy
  denial leaves no token. Both set `declares` (the extension id the client puts in
  `clientCapabilities.extensions`). **Token refresh** (the core "Refresh Tokens" section, 401
  for invalid or expired tokens): `refreshToken` marks a grant that came with one (the client MUST
  NOT assume it), `expired` replays the 401 `invalid_token`, the `refresh_token` grant with
  `resource` and the retried call; `refreshFails` (or no refresh token) sends the user back
  through consent. Vendor support: the spec's client matrix lists no client for either extension,
  so no harness entry claims them; the `AUTH` row stays as sourced (OAuth only). Not modelled:
  DCR beyond the deprecation flag, refresh-token rotation, `offline_access`, SAML subject-token
  details. `mcp.mjs` is stdio, so `n-a`.
- **4 Tools** — **Now:** content types (text, image, audio, `resource_link`, embedded `resource`),
  `structuredContent` vs `outputSchema`, `isError` (the model sees it) vs a JSON-RPC `-32602`,
  annotations, `title` / `icons`, `x-mcp-header`, `tools/list` with cache hints and cursor paging
  (row 8), and list changes over `subscriptions/listen` (row 10). `mcp.mjs` lists and calls its own
  tools, returns `content` + `structuredContent` + `isError`, `-32602` for an unknown tool, and
  carries `resultType` and cache hints. Every harness flags tools `yes`. Gap: arguments are not
  validated against `inputSchema`; `mcp.mjs`'s `tools/list` carries no `outputSchema` or annotations.
- **5 Resources** — **Now:** `def.resources` / `resourceTemplates`, `listResources` (paged, cache
  hints, templates), `readResource` (with `input_required` through `ask`, on `mrtrLoop`),
  `watchResources` / `resourceNotify`, annotations, and template-variable completion (row 7).
  `mcp.mjs` serves `resources/list` and `resources/read` for one URI (`rehearsal://spec/export.json`),
  an empty `resources/templates/list`, `-32602` for an unknown URI on modern connections and `-32002`
  for legacy ones. Claude Code's entry is `yes` in interactive mode only; copilot is `partial` (MCP Apps reads in the IDE, host RPCs in the CLI). Gap:
  `icons` / `size` pass through unmodelled; no `https://` direct-fetch scheme.
- **6 Prompts** — Prompts are user-controlled (slash commands). **Now:** `def.prompts`, the
  user-side `prompt()` step (`prompts/get`, `-32602` for an unknown prompt) and `listPrompts()`
  (paged, cache hints, `last.listPrompts`). A prompt's `get()` may return `ctx.inputRequired(...)`:
  `prompt(name, args, answers, { capabilities })` then completes it through `mrtrLoop` (row 11),
  each retry a new `prompts/get` with `inputResponses` and `requestState`, gated on the `MRTR` and
  per-method rows like the `mrtr` step; `apiSpec().prompts` lists each prompt's `inputRequired`
  methods. Claude Code is `yes` in interactive mode; copilot is SDK only (`partial`). Gap: a prompts list
  change has no agent-side effect (row 10). `mcp.mjs` has no prompts.
- **7 Completion** — **Now:** `def.completions` for `ref/prompt` and `ref/resource`, the user-side
  `complete(ref, argument, value, { context })` step, `capabilities.completions` when declared, the
  100-value cap with `total` / `hasMore`, `-32601` without the capability and `-32602` for an unknown
  reference or argument; the agent sees nothing. `apiSpec().completions` lists them. No harness
  documents completion (all `u`). Gap: no debounce, cache or rate-limit model. `mcp.mjs` has no
  prompts or templates to complete.
- **8 Pagination and caching** — Cursor pagination on `tools/list`, `prompts/list`,
  `resources/list`, `resources/templates/list` (and `skills/list`). `ttlMs` (>= 0) and `cacheScope`
  are MUST on complete results of `server/discover`, `tools/list`, `prompts/list`,
  `resources/list`, `resources/templates/list`, `resources/read`; `input_required` results carry
  none and MRTR retries must not be cached. Lists MUST NOT vary per connection. **Now:** one shared
  pager (`pageSlice` / `pagedList`) behind `toolsConfig` / `promptsConfig` / `resourcesConfig`
  (`pageSize`, `ttlMs`, `cacheScope`, `cursor`), per-page cache hints, `-32602` for a cursor the
  server never issued, and `apiSpec().pagination`. `skills/list` pages through the same
  `pageSlice` (cursors `page:N`), so an unknown skills cursor is now `-32602` as well. `mcp.mjs`
  returns each list on one page with cache hints, which the spec allows. Gap: list order is
  declaration order; per-authorization variation is not modelled; `x-mcp-header` filtering happens
  after paging.
- **9 Progress and cancellation** — `_meta.progressToken` opts a request in; server sends
  `notifications/progress` (`progress` increasing, optional `total`, `message`) on that request's
  own stream. Client cancels with `notifications/cancelled` on stdio or by closing the stream on
  HTTP. Servers send `notifications/cancelled` only to tear down a `subscriptions/listen`.
  **Now:** `progressCall()` shows a long call reporting progress and the user interrupting it.
  Claude Code's progress is `yes` in interactive mode (changelog; `claude -p` is `partial`) and
  cancellation is `partial` (documented only for tasks). Also modelled, as `progressCall` options: rate limiting
  (`minIntervalMs` makes the server drop notifications closer than the interval except the final
  one; `floodPerSecond` flags an unthrottled server that exceeds it, the spec's SHOULD);
  overlapping requests (`concurrent: [{ token }]` streams each under its own token, interleaved,
  each stream increasing on its own, and a token shared by two active requests is flagged as
  ambiguous); and the cancel race (`race: 'result-first'` delivers the result and the server
  ignores the late cancel; `'cancel-first'` has the client ignore the crossing response while the
  server's side effects stand, flagged). On HTTP the race sends no notification. Gap: the
  server-sent `notifications/cancelled` that ends a listen (`endListen` models the client side only).
- **10 `subscriptions/listen`** — Core replacement for the HTTP GET stream and
  `resources/subscribe`. Filter: `toolsListChanged`, `promptsListChanged`, `resourcesListChanged`,
  `resourceSubscriptions[]`. First message is `notifications/subscriptions/acknowledged` with the
  agreed subset; every notification carries `_meta["io.modelcontextprotocol/subscriptionId"]` = the
  listen request's JSON-RPC id. **Now:** `listen()`, `listChanged()`, `resourceUpdated()` and
  `endListen()` model the stream, the acknowledgement, the subscription id and the re-list on
  change; `def.mcp.subscriptions` declares what the server offers. Harness flags: the
  `list_changed` part is Claude Code `yes` (interactive); the `listen_rpc` part that gates these
  steps is declared only by Gemini CLI (`no`: its pinned SDK stops at 2025-11-25), so it is unknown elsewhere (the table's `listen` value is the event-push part). `listChanged(what, { refetch: true })` also shows the agent's side: the client re-lists
  (`tools/list`, `prompts/list` or `resources/list` on the wire in `ev.refetch`), `ev.agentTools` is the
  tool set the agent holds afterwards (tools with `enabled(state)` come and go), and `refetch.stale`
  is true where the harness does not refresh that list (`list_changed` `no`, or `partial` for prompts and
  resources, e.g. `claude -p` refreshes only tools); an unknown harness shows the refetch with a caveat.
  Gap: `mcp.mjs` opens no stream; harness `listen_rpc` support is unknown except Gemini CLI (`no`).
- **11 MRTR** — Only `tools/call`, `resources/read`, `prompts/get` may return `input_required`.
  `inputRequests` values are limited to `elicitation/create`, `sampling/createMessage`,
  `roots/list`, and only for capabilities the client declared. The retry carries `inputResponses`,
  echoes `requestState` unchanged, and uses a new JSON-RPC id. **Now:** `mrtrLoop` is the one
  implementation; the `mrtr` step (`tools/call`, many rounds), `readResource` with `ask`, the
  `prompt` step (`prompts/get`, a prompt whose `get()` returns `ctx.inputRequired`, many rounds)
  and the single-round `elicit` step run on it, with the capability and three-method rules, a
  re-ask on missing answers and a client that stops. Tasks' `taskInput` answers through
  `tasks/update` instead. Codex is `yes` and Gemini CLI `no` (both read from source); the others are `unknown` (Claude Code
  documents `input_required` only inside tasks). Gap: none in the engine for the three methods; no other harness documents it.
- **12 Elicitation** — Client declares `elicitation` with `form` and/or `url` (empty object = form
  only). Form: flat `requestedSchema` (string, number/integer, boolean, enum, multi-select enum;
  formats `email`, `uri`, `date`, `date-time`), never for secrets. URL: `url` + `message`, for
  sensitive or third-party flows. Actions `accept` / `decline` / `cancel`. **Now:** the `elicit`
  step shows the form or link to the user (not the agent) with schema and secret checks, and the
  `mrtr` step carries elicitation across several rounds. Claude Code is `yes` for both modes in
  interactive mode; copilot `yes` for form everywhere and URL in the IDE and SDK (SDK read from source); codex is `yes` for both in interactive mode (read from source); gemini-cli is `no` for both (read
  from source: it declares only the roots capability); antigravity's CLI changelog mentions MCP elicitation but
  names no mode, so both stay unknown.
- **13 Error codes** — `-32000..-32019` legacy (do not use), `-32020..-32099` MCP-reserved:
  `-32020` HeaderMismatch, `-32021` MissingRequiredClientCapability (`data.requiredCapabilities`),
  `-32022` UnsupportedProtocolVersion (`data.supported`, `data.requested`). Must not emit `-32002`
  or `-32042`. **Now:** the engine classifies codes with `errorPolicy`, lets a tool fail with
  `rpcFail`, models `-32020` on HTTP (row 2), `-32021` (tasks without the extension), `-32022`
  (connect), and `-32602` for unknown tools, resources, prompts, cursors, completions and tasks;
  `apiSpec().errors` lists allowed and forbidden codes. `mcp.mjs` emits `-32601`, `-32602`,
  `-32022` and `-32700` (parse failure with `id: null`), and `-32002` only to a legacy client. No
  harness documents its error handling.
- **14 Deprecated** — Deprecated in 2026-07-28 (earliest removal: first revision on or after
  2027-07-28): Roots, Sampling, Logging, Dynamic Client Registration; older entries reclassified:
  HTTP+SSE transport, `includeContext: "thisServer"|"allServers"`. Roots and sampling still work but
  only as MRTR `inputRequests`; logging survives as request-scoped `notifications/message`, sent only
  when the request carried `io.modelcontextprotocol/logLevel`. **Removed** outright: `ping`,
  `logging/setLevel`, `notifications/roots/list_changed`, `initialize` handshake,
  `resources/subscribe`/`unsubscribe`, `Mcp-Session-Id`, SSE resumability. **Now:** the
  `MCP_DEPRECATIONS` registry flags each use as a warning (deprecated, or removed on a legacy
  connection) or an error (removed on a modern one) in `ev.deprecations`, `analyze().deprecations`
  and `apiSpec().deprecated`; `logCall` models request-scoped logging (`ctx.log`) and `removed`
  plays a removed request or notification (`last.removed`). `mcp.mjs` answers `ping` and
  `initialize` only on the legacy era and refuses `ping` with `-32601` on a modern connection, which
  conforms; it sends no logging. `readResource` raises the same roots/sampling/includeContext flags when a
  resource's `ask` is `{ method: 'roots/list' | 'sampling/createMessage', params? }` (default is the
  elicitation form); the `elicit` step asks only `elicitation/create`, so it has nothing to flag. DCR
  and HTTP+SSE stay flagged in their own steps.
- **15 Tasks** — Extension. Server returns `resultType: "task"` (`taskId`, `status`, `ttlMs`,
  `pollIntervalMs`) only to clients that declared the extension; client polls `tasks/get`, answers
  `input_required` with `tasks/update {taskId, inputResponses}`, may `tasks/cancel`; optional
  `notifications/tasks` via `subscriptions/listen`. **Now:** an `async` tool returns the task
  handle; `taskProgress`, `taskInput`, `taskComplete`, `taskFail` and `taskCancel` play polling,
  input through `tasks/update`, failure, cooperative cancel and immutable terminal statuses, with
  `-32021` without the extension and `-32602` for an unknown task. Claude Code is `yes` from
  v2.1.304 on 2026-07-28 connections in interactive mode, and polls (matching its docs). Gap:
  `notifications/tasks` (optional; Claude Code does not use it).
- **16 Skills** — Extension, SEP-2640 Final. Server declares `resources` capability plus the
  extension (`directoryRead` optional); `skills/list` (paginated, cacheable) and `skills/get {uri}`
  return `{uri, frontmatter, resources}` where `resources` is a manifest of `{uri, digest (sha256),
  size}` or `"dynamic"`; content is read with `resources/read` from `skill://<name>/SKILL.md`.
  **Now:** `skillsList`, `skillsGet`, `skillFile`, `skillDir`, `skillApprove`, `skillEdit` and
  `loadSkill({ approval })` model the manifest (real sha256), verification before use, approval
  bound to the manifest and revoked on change, no prefetch, unlisted and dynamic skills. Claude Code
  is `partial` (public beta, v2.1.331+); the others are undocumented. Gap: Claude Code's prompting
  modes and 100-skill cap are not modelled. `mcp.mjs` serves no skills.
- **17 MCP Apps** — Extension `io.modelcontextprotocol/ui`; client advertises
  `mimeTypes: ["text/html;profile=mcp-app"]`. A tool's `_meta.ui.resourceUri` points to a `ui://`
  HTML resource the host renders in a sandboxed iframe (`_meta.ui.csp`, `_meta.ui.permissions`);
  the app talks to the host over postMessage JSON-RPC. **Now:** `tool.ui`, `uiResources` and the
  `app()` step model the iframe, the `ui/*` bridge (tool calls, model context, messages, open-link),
  visibility and the text fallback, plus (opt-in, from `ext-apps` 2026-01-26 `apps.mdx`) display modes
  (`inline`, `fullscreen`, `pip`: `ui/request-display-mode`, `appCapabilities.availableDisplayModes`,
  `HostContext.availableDisplayModes`, `host-context-changed`) and the `ui/resource-teardown`
  handshake. Which modes a given host offers is a sim option (`def.uiHost`), not a vendor claim. Flags: Claude Code `no` (matches the client matrix),
  antigravity `yes` on the app surface from 2.34.0, copilot `partial` in the IDE and SDK. Gap:
  `size-changed`; the app HTML is not executed.
- **18 Events** — Extension, SEP-3415 Final, Beta. Delivery modes poll (`events/poll`), push
  (`events/stream`), webhook (`events/subscribe`); discovery via `events/list`. The engine models
  push (`events`, `subscribe`, `push` and the `<channel>` delivery that wakes an idle session) and
  poll: every `push` is also appended to one per-run event log, `eventsList()` answers `events/list`
  (declared events and their delivery modes) and `eventsPoll(event, { cursor, limit })` answers
  `events/poll` with `{ events, nextCursor, hasMore }`. The cursor is an opaque string (`c<seq>`) over
  the one log; omitted means from the start, a malformed or ahead-of-log cursor or an unknown event is
  `-32602`. Poll is server-side, so it is independent of what a harness does with the push. The
  `listen` registry is unchanged: poll reads the event log, not `R.listens`.
  **Relation to row 10:** both rows live under the adapters' one `SUBSCRIPTIONS` feature, as
  different parts. Events uses the `listen` part (Claude Code channels: `partial`, research preview,
  opt-in with `--channels`, claude.ai or console auth, not on 2026-07-28 connections; also under
  `claude -p`). Claude Code also documents MCP events (public beta, v2.1.345+, opt-in by environment
  variable, 2026-07-28), which the engine does not model; core
  `subscriptions/listen` uses `listen_rpc`, which only Gemini CLI declares (`no`). The old `supportsEvents: true`
  claim for Claude Code that disagreed with the client matrix is gone: the channels entry is now
  sourced and `partial`. Webhook delivery (`events/subscribe`) has the server POST to a client-supplied
  URL, a server-to-server path with no agent session in it, so it stays out of scope. `eventsStream(event, opts)` models `events/stream` (SEP-3415 push): the request,
  `notifications/events/active` with the granted `heartbeatMs` (server bounds 5 s to 60 s are a sim
  choice), cursor replay from the log, `notifications/events/event` on each later `push`, an optional
  heartbeat frame, and closing through `endListen` (the stream lives on the listen registry).
  Not modelled: `notifications/events/error` and `terminated`, `truncated: true`, `maxAgeMs`, `inputSchema`
  arguments, and `events/subscribe` webhook delivery (server-to-server, out of scope).
  **Antigravity (#11179):** agy has no MCP event channel (`SUBSCRIPTIONS.listen` stays `unknown`); the documented route
  for an outside event stream such as `GET /api/v1/events` SSE is a background task (`run_command`, or an MCP tool with
  `tools.<name>.background: "always"`) whose completion wakes the agent. `backgroundWatch(event, { via: 'run_command' })` models it (the default, `via: 'command'`, is the waiter of `examples/wake`):
  a later `push` of that event completes the one-shot watcher, wakes an idle session and queues mid-turn. Sources:
  antigravity.google/docs hooks, mcp, changelog, schedule, and the CLI changelog. Not modelled: the
  `NotificationTimeoutSeconds` wake while the command is still running. Unknown and not modelled: the completion message text, whether
  it carries the task output (the payload is not injected), mid-turn read timing, `IsDaemon`/`WaitMsBeforeAsync` wake
  differences, and whether an MCP tool's background call wakes like `run_command`. No new support-matrix row.

## Corrections made to the sibling task prompts

Each `REHEARSAL-T-MCP-*` prompt's "Standard summary" was rewritten against the pages above. The
material corrections:

- **CORE** — `clientInfo` is SHOULD, not required; `serverInfo` goes in each result's `_meta`
  (SHOULD), not a top-level field; `resultType` can also be an extension value; added the
  `server/discover` result fields and dual-era rules.
- **TRANSPORT** — `Mcp-Name` is required only on `tools/call`, `resources/read`, `prompts/get`;
  added header-mismatch `-32020`/400, unknown method 404, GET/DELETE 405, Origin validation.
- **AUTH** — Authorization is optional and HTTP-only (stdio uses the environment); added the
  OAuth Client Credentials extension, RFC 9728/8707, PKCE, the registration priority order; DCR
  is deprecated, not removed.
- **DEPRECATED** — Wrong as written: `roots/list` and `sampling/createMessage` are still sent, as
  MRTR `inputRequests`; what is gone is server-initiated requests of every kind. Separated
  *removed* (`ping`, `logging/setLevel`, `notifications/roots/list_changed`) from *deprecated*, and
  added DCR, HTTP+SSE and `includeContext` from the registry.
- **PAGINATION** — "Lists must be deterministic per connection" is wrong: lists MUST NOT vary per
  connection (they may vary by authorization), and `tools/list` SHOULD be in a deterministic order.
- **PROGRESS** — Verified; added that servers send `notifications/cancelled` only to end a
  `subscriptions/listen`.
- **PROMPTS, COMPLETION** — Previously unverified; now verified with the method set and errors.
- **SUBSCRIPTIONS** — The sim's existing `subscribe`/`push` steps are the Events extension, not
  core `subscriptions/listen`; the prompt now says to keep them separate.
- **SKILLS** — Unverified before; now states the methods (`skills/list`, `skills/get`,
  `resources/read`, `resources/directory/read`) and the manifest/approval rules.
- **TASKS** — Added `resultType: "task"`, `tasks/cancel`, statuses, and that a task is returned
  only to a client that declared the extension.
- **TOOLS** — `x-mcp-header` applies to integer/string/boolean only (not number).
- **APPS** — Unread before; now names the identifier, `ui://` resource, and the client-matrix status.
- **ELICITATION, ERRORS, MRTR, RESOURCES** — Verified correct; added the missing rules noted in
  the row notes (forbidden `-32002`, MRTR-eligible methods, capability gating).
