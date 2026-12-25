#!/usr/bin/env node
// Zero-dependency MCP server for Rehearsal, with optional embedded live HTTP UI.
// Usage: node mcp.mjs <file.sim.js> [--port 4173] [--host 127.0.0.1] [--no-ui] [--modern-only]
//                                   [--http PORT [--http-host 127.0.0.1] [--http-origin URL]...]
// stdio (newline-delimited JSON-RPC) by default. --http PORT serves MCP 2026-07-28 Streamable
// HTTP instead: one POST endpoint at /mcp, loopback-bound, JSON replies, GET/DELETE 405 (no
// HTTP+SSE stream). Both transports frame messages their own way and hand each one to the same
// createHandler(); the HTTP side only adds its header and Origin validation (admitHttp()).
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, loadEngine } from './build.mjs';
import { resultsText } from './results.mjs';
import { readReview, writeReview, summarizeReview, startServer } from './serve.mjs';

const SERVER_INFO = { name: 'rehearsal', version: '0.2.0' };
// Dual-era (MCP 2026-07-28 versioning): a request carrying _meta protocolVersion is served
// statelessly as modern; an initialize request selects legacy 2024-11-05 for this process.
// --modern-only drops the legacy era and refuses initialize, naming the versions it speaks.
export const MODERN_VERSIONS = ['2026-07-28'];
export const LEGACY_VERSIONS = ['2024-11-05'];
const PROTOCOL_VERSION = LEGACY_VERSIONS[0];
const M = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
};
const CAPABILITIES = { tools: {}, resources: {} };
const INSTRUCTIONS = 'Rehearsal replays a *.sim.js simulation of an agentic CLI experience. Call rehearsal_open({ simPath }) first unless the server was started with a sim; then rehearsal_status, rehearsal_list_scenes and rehearsal_inspect_scene show what the user and the agent see, rehearsal_get_feedback returns the owner review, and rehearsal_test_results draws how real agents did on each scenario.';
// Cache hints are MUST on these complete results (2026-07-28 caching). The sim file can change
// at any time, so nothing is fresh for long; nothing in them is per-user.
const CACHEABLE = new Set(['server/discover', 'tools/list', 'resources/list', 'resources/templates/list', 'resources/read']);

// The harness arguments every replaying tool takes. The harness enum comes from the engine's
// adapters (AgentSim.harnesses), so adding an adapter in engine.js needs no edit here.
export function harnessProperties(harnessIds) {
  return {
    harness: { type: 'string', enum: [...harnessIds], description: 'Harness adapter to replay under' },
    mode: { type: 'string', description: 'Harness mode, e.g. interactive or headless' },
    surface: { type: 'string', description: 'Harness surface, e.g. cli or ide' },
    version: { type: 'string', description: 'Harness version, e.g. 2.1.331' },
    protocol: { type: 'string', description: 'MCP protocol version, e.g. 2025-11-25' },
    optIns: { type: 'array', items: { type: 'string' }, description: 'Opt-in flags, e.g. --channels' },
    auth: { type: 'string', description: 'Auth the harness runs under, e.g. claude.ai, console or api-key' },
  };
}

export function toolsFor(harnessIds) {
  const H = harnessProperties(harnessIds);
  return [
    {
      name: 'rehearsal_open',
      description: 'Bind a simulation file (*.sim.js) to this Rehearsal session and start/restart the live review UI server.',
      inputSchema: {
        type: 'object',
        required: ['simPath'],
        properties: {
          simPath: { type: 'string', description: 'Path to the simulation file (*.sim.js)' },
          port: { type: 'integer', description: 'Optional HTTP port for the live UI (default: ephemeral)' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_status',
      description: 'Return current simulation status: live UI URL, SHA-256, check summary (requirements holding/broken/gaps), and owner path-review progress.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'rehearsal_list_scenes',
      description: 'List every leaf scenario path with its world, title, check status, trace hash, and owner review status.',
      inputSchema: {
        type: 'object',
        properties: { ...H },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_inspect_scene',
      description: 'Replay one scene by node ID or title and return its step-by-step user view, agent view, token count, and check results.',
      inputSchema: {
        type: 'object',
        required: ['scene'],
        properties: {
          scene: { type: 'string', description: 'Node id (e.g. n0), pathKey, or scene title' },
          ...H,
        },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_get_feedback',
      description: 'Return owner review feedback from the live Rehearsal UI: paths marked needs_change (with notes), open questions, answered questions, changed paths needing re-review, and unreviewed paths.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'rehearsal_test_results',
      description: 'Show how real agents did on the scenarios: the trajectory of each run, drawn in text along its script, with the extra calls it made and where it left. Without scene, every test with its worst run; with scene, every run of that test, what its detours were, what the agent said about it and what the owner judged. Reads kept results; it starts no run.',
      inputSchema: {
        type: 'object',
        properties: { scene: { type: 'string', description: 'Node id, pathKey or title of the last scene of the test' } },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_answer_question',
      description: 'Post an answer to an open owner question on a scene. Marks the question as answered so the owner can read it live in the UI and either acknowledge it or ask a follow-up.',
      inputSchema: {
        type: 'object',
        required: ['pathKey', 'answer'],
        properties: {
          pathKey: { type: 'string', description: 'Exact pathKey of the scene with the question' },
          answer: { type: 'string', description: 'Clear, concise answer to the owner question' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_check',
      description: 'Run the full Rehearsal traceability matrix, broken-check audit, and gap analysis.',
      inputSchema: {
        type: 'object',
        properties: { ...H },
        additionalProperties: false,
      },
    },
    {
      name: 'rehearsal_export',
      description: 'Export the deterministic machine-readable simulation specification JSON (requirements, tools, hooks, skills, events, executed traces, analysis) for downstream code generation.',
      inputSchema: {
        type: 'object',
        properties: { ...H },
        additionalProperties: false,
      },
    },
  ];
}

const ENGINE = loadEngine();
const TOOLS = toolsFor(Object.keys(ENGINE.harnesses));

// era: 'dual' (default: modern per-request _meta and legacy initialize) or 'modern-only'.
export function createHandler({ simPath = null, getLiveUrl = () => null, onOpen = null, era = 'dual' }) {
  let absSim = simPath ? resolve(simPath) : null;

  const requireSim = () => {
    if (!absSim || !existsSync(absSim)) {
      throw new Error('No simulation loaded yet. Create a *.sim.js file and call rehearsal_open({ simPath }) first.');
    }
    return absSim;
  };

  const handleTool = async (name, args = {}) => {
    if (name === 'rehearsal_open') {
      const target = resolve(process.env.REHEARSAL_WORKSPACE || process.cwd(), String(args.simPath || ''));
      if (!existsSync(target)) throw new Error(`simulation file not found: ${target}`);
      absSim = target;
      const liveUrl = onOpen ? await onOpen(absSim, Number(args.port) || 0) : getLiveUrl();
      const loaded = loadSim(absSim);
      return { ok: true, simPath: absSim, simSha256: loaded.sha256, name: loaded.def.name, liveUrl };
    }
    const currentSim = requireSim();
    const loaded = loadSim(currentSim);
    const { S, def } = loaded;
    const opts = {};
    for (const k of ['harness', 'mode', 'surface', 'version', 'protocol', 'optIns', 'auth']) if (args[k] !== undefined) opts[k] = args[k];
    const review = readReview(currentSim);

    if (name === 'rehearsal_status') {
      const a = S.analyze(def, opts);
      const rev = summarizeReview(loaded, review);
      const broken = a.rows.filter((r) => r.state === 'broken').length;
      const holds = a.rows.filter((r) => r.state === 'holds').length;
      return {
        name: def.name,
        server: def.server,
        simPath: absSim,
        simSha256: loaded.sha256,
        liveUrl: getLiveUrl(),
        checks: { passed: broken === 0 && a.problems.length === 0, holds, total: a.rows.length, broken, gaps: a.problems.length },
        review: { total: rev.total, approved: rev.approved, changed: rev.changed, updated: rev.updated, needsChange: rev.needsChange, questions: rev.questions, answered: rev.answered, unreviewed: rev.unreviewed, needsReview: rev.needsReview },
      };
    }

    if (name === 'rehearsal_list_scenes') {
      const rev = summarizeReview(loaded, review);
      return { simSha256: loaded.sha256, scenes: rev.items };
    }

    if (name === 'rehearsal_inspect_scene') {
      const ns = S.nodes(def);
      const q = String(args.scene || '');
      const n = ns.find((x) => x.id === q || x.pathKey === q || x.title === q);
      if (!n) throw new Error(`scene not found: ${q}`);
      const r = S.run(def, n.id, undefined, undefined, opts);
      return {
        id: n.id,
        pathKey: n.pathKey,
        world: n.world,
        title: n.title,
        traceHash: S.traceHash(r),
        tokens: r.events.reduce((acc, e) => acc + (e.tokens || 0), 0),
        checks: r.checks,
        events: r.events,
      };
    }

    if (name === 'rehearsal_get_feedback') {
      const rev = summarizeReview(loaded, review);
      return {
        simSha256: loaded.sha256,
        needsChange: rev.items.filter((x) => x.reviewStatus === 'needs_change'),
        questions: rev.items.filter((x) => x.reviewStatus === 'question'),
        answered: rev.items.filter((x) => x.reviewStatus === 'answered'),
        updated: rev.items.filter((x) => x.reviewStatus === 'updated'),
        changed: rev.items.filter((x) => x.reviewStatus === 'changed'),
        // Approved scenes whose cited requirement text changed since the approval (stamps).
        needsReview: rev.items.filter((x) => x.reviewStatus === 'needs_review'),
        staleChecks: rev.staleChecks,
        unreviewed: rev.items.filter((x) => x.reviewStatus === 'unreviewed'),
        approvedCount: rev.approved,
        totalCount: rev.total,
      };
    }

    if (name === 'rehearsal_test_results') return resultsText(currentSim, loaded, { scene: args.scene });

    if (name === 'rehearsal_answer_question') {
      const pathKey = String(args.pathKey || '').trim();
      const answer = String(args.answer || '').trim();
      if (!pathKey || !answer) throw new Error('pathKey and answer are required');
      const prev = (review.paths || {})[pathKey] || {};
      review.paths = review.paths || {};
      review.paths[pathKey] = {
        status: 'answered',
        note: prev.note || '',
        answer,
        traceHash: prev.traceHash || null,
        stepRef: prev.stepRef || null,
        updatedAt: new Date().toISOString(),
      };
      writeReview(absSim, review);
      return { ok: true, pathKey, entry: review.paths[pathKey] };
    }

    if (name === 'rehearsal_check') {
      const a = S.analyze(def, opts);
      const broken = a.rows.filter((r) => r.state === 'broken').length;
      return {
        simSha256: loaded.sha256,
        passed: broken === 0 && a.problems.length === 0,
        broken,
        problems: a.problems,
        converges: a.converges,
        rows: a.rows,
      };
    }

    if (name === 'rehearsal_export') {
      return { sim_sha256: loaded.sha256, ...S.exportSpec(def, opts) };
    }

    throw Object.assign(new Error(`Unknown tool: ${name}`), { protocolError: true });
  };

  const supported = era === 'modern-only' ? [...MODERN_VERSIONS] : [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
  let legacySession = false;
  const err = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });

  const serve = async (msg, modern) => {
    const { id, method, params } = msg;
    if (method === 'server/discover') {
      return {
        jsonrpc: '2.0',
        id,
        result: { supportedVersions: supported, capabilities: CAPABILITIES, instructions: INSTRUCTIONS },
      };
    }
    // ping was removed in 2026-07-28; it survives only for a legacy (initialize) client.
    if (method === 'ping' && !modern) return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [{ uri: 'rehearsal://spec/export.json', name: 'Simulation Export JSON', mimeType: 'application/json' }],
        },
      };
    }
    // No templates: an empty list, so a client that asks gets an answer instead of -32601.
    if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    if (method === 'resources/read') {
      const uri = params && params.uri;
      if (uri !== 'rehearsal://spec/export.json') {
        // -32602 since 2026-07-28; earlier revisions used -32002, which a legacy client still expects.
        return { jsonrpc: '2.0', id, error: { code: modern ? -32602 : -32002, message: `unknown resource: ${uri}` } };
      }
      const data = await handleTool('rehearsal_export', {});
      return {
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] },
      };
    }
    if (method === 'tools/call') {
      try {
        const out = await handleTool(params.name, params.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          // A drawing goes out as it is; everything else as JSON.
          result: typeof out === 'string' ? { content: [{ type: 'text', text: out }] } : { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out },
        };
      } catch (err) {
        // An unknown tool is a protocol error (-32602); a failing tool is an isError result.
        if (err && err.protocolError) return { jsonrpc: '2.0', id, error: { code: -32602, message: err.message } };
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(err.message || err) }] },
        };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  };

  return async (msg) => {
    const { id, method } = msg;
    const params = msg.params || {};
    // Notifications get no response (notifications/initialized included).
    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) return null;
    if (method === 'initialize') {
      if (era === 'modern-only') {
        return err(id, -32022, `initialize is not supported: this server speaks MCP ${supported.join(', ')} with per-request _meta (no handshake)`,
          { supported, requested: params.protocolVersion || null });
      }
      legacySession = true;
      return {
        jsonrpc: '2.0',
        id,
        result: { protocolVersion: PROTOCOL_VERSION, serverInfo: SERVER_INFO, capabilities: CAPABILITIES, instructions: INSTRUCTIONS },
      };
    }
    const meta = params._meta || {};
    const modern = meta[M.protocolVersion] !== undefined;
    if (!modern && legacySession) return serve(msg, false);
    // Modern: everything the request needs is in its own _meta; nothing carries over.
    const missing = [M.protocolVersion, M.clientCapabilities].filter((k) => meta[k] === undefined);
    if (missing.length) {
      return err(id, -32602, `missing required _meta: ${missing.join(', ')} (MCP ${MODERN_VERSIONS.join(', ')}${era === 'modern-only' ? '' : `; or send initialize for ${LEGACY_VERSIONS.join(', ')}`})`);
    }
    if (!MODERN_VERSIONS.includes(meta[M.protocolVersion])) {
      return err(id, -32022, 'Unsupported protocol version', { supported, requested: meta[M.protocolVersion] });
    }
    const reply = await serve(msg, true);
    if (reply && reply.result) {
      reply.result = { resultType: 'complete', ...reply.result };
      reply.result._meta = { ...(reply.result._meta || {}), [M.serverInfo]: SERVER_INFO };
      if (CACHEABLE.has(method)) Object.assign(reply.result, { ttlMs: 0, cacheScope: 'public' });
    }
    return reply;
  };
}

// ---- Streamable HTTP (MCP 2026-07-28) -----------------------------------------------------------
//
// The HTTP endpoint is modern-only: 2024-11-05 predates Streamable HTTP, so there is no legacy era
// to fall back to and initialize is refused (-32022) by the shared handler. What HTTP adds on top
// of the handler is the transport's own validation, in the order of the engine's httpAdmit():
//   path is not the endpoint 404; Origin not allowed 403 (-32600; loopback origins and any
//   --http-origin are allowed, an absent Origin is accepted); not POST 405 with Allow: POST (so the
//   deprecated HTTP+SSE client's GET gets 405); Content-Type not JSON 415; Accept not admitting
//   application/json 406; body over the cap 413; unparseable 400 -32700; not one JSON-RPC
//   request or notification 400 -32600; MCP-Protocol-Version missing or not the body's _meta
//   value 400 -32020, unsupported 400 -32022; Mcp-Method missing or not the body's 400 -32020;
//   Mcp-Name on tools/call, resources/read and prompts/get missing or not the body's 400 -32020;
//   Mcp-Param-* for x-mcp-header arguments likewise. Header values may use the =?base64?...?=
//   sentinel (decoded by the engine's decodeHeaderValue).
// Mcp-Session-Id and Last-Event-ID are ignored (2026-07-28 has no sessions and no resumption).
// A notification is 202 with no body; an error reply is 404 for -32601, else 400; a result 200.
export const HTTP_ENDPOINT = '/mcp';
export const HTTP_MAX_BODY = 4 * 1024 * 1024;
const NAMED = { 'tools/call': 'name', 'resources/read': 'uri', 'prompts/get': 'name' };
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLoopbackOrigin = (o) => {
  try {
    const u = new URL(o);
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname);
  } catch { return false; }
};
const statusOfError = (code) => (code === -32601 ? 404 : 400);
const rpcErr = (id, code, message, data) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: data === undefined ? { code, message } : { code, message, data } });
const mediaTypes = (h) => String(h || '').split(',').map((x) => x.split(';')[0].trim().toLowerCase()).filter(Boolean);

// x-mcp-header: { toolName: { argName: HeaderName } }, from each tool's inputSchema properties.
export function mcpParamHeaders(tools) {
  const out = {};
  for (const t of tools || []) {
    for (const [arg, prop] of Object.entries((t.inputSchema && t.inputSchema.properties) || {})) {
      if (prop && typeof prop['x-mcp-header'] === 'string') (out[t.name] ||= {})[arg] = prop['x-mcp-header'];
    }
  }
  return out;
}

// One HTTP request's transport validation. req = { method, path, headers (any case), raw (string) }.
// Returns { reject: { status, headers?, body } }, or { msg } for the shared handler to serve.
export function admitHttp(req, { endpoint = HTTP_ENDPOINT, origins = [], tools = TOOLS, versions = MODERN_VERSIONS } = {}) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers || {})) h[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  const reject = (status, body, headers) => ({ reject: { status, body: body || null, ...(headers ? { headers } : {}) } });
  const bad = (id, code, message, data) => reject(statusOfError(code), rpcErr(id, code, message, data));
  if (String(req.path || '').split('?')[0] !== endpoint) return reject(404);
  if (h.origin !== undefined && !isLoopbackOrigin(h.origin) && !origins.includes(h.origin)) {
    return reject(403, rpcErr(null, -32600, `Origin ${h.origin} is not allowed`));
  }
  if (req.method !== 'POST') return reject(405, null, { Allow: 'POST' });
  if (!mediaTypes(h['content-type']).includes('application/json')) {
    return reject(415, rpcErr(null, -32600, 'Content-Type must be application/json'));
  }
  if (!mediaTypes(h.accept).some((t) => t === 'application/json' || t === 'application/*' || t === '*/*')) {
    return reject(406, rpcErr(null, -32600, 'Accept must list application/json and text/event-stream'));
  }
  let body;
  try { body = JSON.parse(req.raw); } catch (e) { return bad(null, -32700, `Parse error: ${e.message}`); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return bad(body && typeof body === 'object' && !Array.isArray(body) ? body.id : null, -32600, 'Invalid Request: the body must be one JSON-RPC request or notification');
  }
  const id = body.id;
  const params = body.params || {};
  const meta = params._meta || {};
  const pv = h['mcp-protocol-version'];
  if (pv === undefined) return bad(id, -32020, 'Header mismatch: MCP-Protocol-Version header is missing');
  if (meta[M.protocolVersion] !== undefined && pv !== meta[M.protocolVersion]) {
    return bad(id, -32020, `Header mismatch: MCP-Protocol-Version header value '${pv}' does not match body value '${meta[M.protocolVersion]}'`);
  }
  if (!versions.includes(pv)) return bad(id, -32022, 'Unsupported protocol version', { supported: [...versions], requested: pv });
  if (h['mcp-method'] === undefined) return bad(id, -32020, 'Header mismatch: Mcp-Method header is missing');
  if (h['mcp-method'] !== body.method) return bad(id, -32020, `Header mismatch: Mcp-Method header value '${h['mcp-method']}' does not match body value '${body.method}'`);
  const key = NAMED[body.method];
  if (key) {
    if (h['mcp-name'] === undefined) return bad(id, -32020, 'Header mismatch: Mcp-Name header is missing');
    const name = ENGINE.decodeHeaderValue(h['mcp-name']);
    if (name === null) return bad(id, -32020, 'Header mismatch: Mcp-Name header has invalid characters');
    if (name !== String(params[key])) return bad(id, -32020, `Header mismatch: Mcp-Name header value '${name}' does not match body value '${params[key]}'`);
  }
  if (body.method === 'tools/call') {
    for (const [arg, hn] of Object.entries(mcpParamHeaders(tools)[params.name] || {})) {
      const v = (params.arguments || {})[arg];
      if (v === undefined || v === null) continue;
      const raw = h[`mcp-param-${hn.toLowerCase()}`];
      if (raw === undefined) return bad(id, -32020, `Header mismatch: Mcp-Param-${hn} header is missing`);
      const got = ENGINE.decodeHeaderValue(raw);
      if (got === null) return bad(id, -32020, `Header mismatch: Mcp-Param-${hn} header has invalid characters`);
      if (got !== String(v)) return bad(id, -32020, `Header mismatch: Mcp-Param-${hn} header value '${got}' does not match body value '${v}'`);
    }
  }
  return { msg: body };
}

// A node:http server around one shared handler. Resolves to { url, port, close() } once listening.
export function startHttpServer({ handle, port = 0, host = '127.0.0.1', endpoint = HTTP_ENDPOINT, origins = [], maxBody = HTTP_MAX_BODY }) {
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers });
    res.end(body ? JSON.stringify(body) : '');
  };
  const server = createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= maxBody) chunks.push(c);
    });
    req.on('end', async () => {
      if (size > maxBody) return send(res, 413, rpcErr(null, -32600, `Request body exceeds ${maxBody} bytes`));
      const a = admitHttp({ method: req.method, path: req.url, headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') }, { endpoint, origins });
      if (a.reject) return send(res, a.reject.status, a.reject.body, a.reject.headers);
      try {
        const reply = await handle(a.msg);
        if (!reply) return send(res, 202, null);
        return send(res, reply.error ? statusOfError(reply.error.code) : 200, reply);
      } catch (err) {
        return send(res, 500, rpcErr(a.msg.id, -32603, String((err && err.message) || err)));
      }
    });
  });
  return new Promise((resolveP, rejectP) => {
    server.once('error', rejectP);
    server.listen(port, host, () => {
      const p = server.address().port;
      const hostPart = host.includes(':') ? `[${host}]` : host;
      resolveP({ url: `http://${hostPart}:${p}${endpoint}`, port: p, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

// stdio framing: one line in, at most one line out, through the same handler.
export async function handleLine(handle, line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const reply = await handle(JSON.parse(trimmed));
    return reply ? JSON.stringify(reply) : null;
  } catch (err) {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message || err) } });
  }
}

export function parseArgs(argv) {
  let simPath = null;
  let port = 0;
  let host = '127.0.0.1';
  let noUi = false;
  let modernOnly = false;
  let http = null;
  let httpHost = '127.0.0.1';
  const httpOrigins = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--host' && argv[i + 1]) host = argv[++i];
    else if (argv[i] === '--no-ui') noUi = true;
    else if (argv[i] === '--modern-only') modernOnly = true;
    else if (argv[i] === '--http' && argv[i + 1]) http = Number(argv[++i]);
    else if (argv[i] === '--http-host' && argv[i + 1]) httpHost = argv[++i];
    else if (argv[i] === '--http-origin' && argv[i + 1]) httpOrigins.push(argv[++i]);
    else if (!argv[i].startsWith('-') && !simPath) simPath = argv[i];
  }
  return { simPath, port, host, noUi, modernOnly, http, httpHost, httpOrigins };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.http !== null && !(Number.isInteger(opts.http) && opts.http >= 0 && opts.http <= 65535)) {
    console.error(`rehearsal mcp: --http needs a port number (0 for ephemeral), got ${process.argv[process.argv.indexOf('--http') + 1]}`);
    process.exit(2);
  }
  let liveSrv = opts.simPath && !opts.noUi ? await startServer({ simPath: opts.simPath, port: opts.port, host: opts.host }) : null;
  if (liveSrv) console.error(`rehearsal live UI: ${liveSrv.url}`);
  const onOpen = async (nextSim, nextPort) => {
    if (opts.noUi) return null;
    if (liveSrv) { await liveSrv.close(); liveSrv = null; }
    liveSrv = await startServer({ simPath: nextSim, port: nextPort || opts.port || 0, host: opts.host });
    console.error(`rehearsal live UI: ${liveSrv.url}`);
    return liveSrv.url;
  };
  // Streamable HTTP is modern-only: a 2024-11-05 client never spoke it.
  const era = opts.modernOnly || opts.http !== null ? 'modern-only' : 'dual';
  const handle = createHandler({ simPath: opts.simPath, getLiveUrl: () => (liveSrv ? liveSrv.url : null), onOpen, era });
  if (opts.http !== null) {
    const mcpSrv = await startHttpServer({ handle, port: opts.http, host: opts.httpHost, origins: opts.httpOrigins });
    console.error(`rehearsal MCP endpoint: ${mcpSrv.url}`);
    const stop = async () => {
      await mcpSrv.close();
      if (liveSrv) await liveSrv.close();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const out = await handleLine(handle, line);
      if (out) process.stdout.write(`${out}\n`);
    });
    rl.on('close', async () => {
      if (liveSrv) await liveSrv.close();
    });
  }
}
