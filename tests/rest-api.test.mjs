import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim, cleanApiSpec, renderApiSpecMarkdown, renderPage } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin/rehearsal.mjs');
const MINI_MAIL_SIM = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');

const REST_SIM = `const { start, user, call, rest, say, stop, expect } = AgentSim.steps;
AgentSim.define({
  name: 'Notes REST + MCP',
  server: 'notes',
  requirements: {
    'LIST-NOTES': 'Clients can list notes via REST or MCP.',
    'CREATE-NOTE': 'Clients can create a note via POST /api/notes; empty text fails with 422.',
    'HEALTH': 'Server exposes declarative GET /api/health.',
  },
  worlds: { Empty: () => ({ notes: [] }) },
  tools: {
    list_notes: {
      implements: ['LIST-NOTES'],
      doc: 'List all notes.',
      example: {},
      run(s) { return { notes: s.notes }; },
    },
  },
  rest: {
    'GET /api/notes': {
      implements: ['LIST-NOTES'],
      tool: 'list_notes',
      doc: 'List notes over HTTP.',
      auth: 'optional',
      query: { limit: 20 },
      status: 200,
      run(s) { return { notes: s.notes, count: s.notes.length }; },
    },
    'POST /api/notes': {
      implements: ['CREATE-NOTE'],
      doc: 'Create a new note.',
      auth: 'required',
      body: { text: 'hello', callback_url: 'http://127.0.0.1:9000/cb' },
      status: 201,
      errors: [401, 422],
      webhooks: [
        { event: 'note.created', param: 'callback_url', method: 'POST', doc: 'Fired when note is persisted.', example: { event: 'note.created', id: 1 } },
      ],
      run(s, req) {
        const text = String((req.body && req.body.text) || '').trim();
        if (!text) throw new Error('422 text is required');
        const note = { id: s.notes.length + 1, text };
        s.notes.push(note);
        return { note };
      },
    },
    'GET /api/events': {
      implements: ['HEALTH'],
      doc: 'SSE stream of live note events.',
      stream: 'sse',
      events: ['note.created'],
    },
    healthCheck: {
      method: 'GET',
      path: '/api/health',
      implements: ['HEALTH'],
      doc: 'Declarative health endpoint without a run handler.',
      auth: false,
      response: { ok: true },
    },
  },
  scenes: {
    Empty: [
      AgentSim.scene('Create and list via REST and MCP', [
        start('s1'),
        user('Create a note over REST and list it.'),
        rest('POST', '/api/notes', { body: { text: 'ship it' } }),
        expect('CREATE-NOTE', 'POST /api/notes returns 201 and created note', (_s, last, _t, _h, _p, _c, all) => all.rest.status === 201 && last.note.text === 'ship it'),
        rest('POST /api/notes', { body: { text: '' } }),
        expect('CREATE-NOTE', 'Blank note fails with 422', (_s, _l, _t, _h, _p, _c, all) => all.rest.status === 422 && Boolean(all.rest.error)),
        rest('GET /api/notes', { query: { limit: 10 } }),
        expect('LIST-NOTES', 'GET /api/notes returns 1 note', (_s, last, _t, _h, _p, _c, all) => all.rest.status === 200 && last.count === 1),
        call('list_notes', {}),
        rest('GET /api/health'),
        expect('HEALTH', 'Declarative GET /api/health replays response example', (_s, last, _t, _h, _p, _c, all) => all.rest.status === 200 && last.ok === true),
        say('All done.'),
        stop(),
      ]),
    ],
  },
});
`;

test('def.rest supports declarative + executable endpoints, traceability, apiSpec, and clean api-spec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-rest-'));
  try {
    const simPath = join(dir, 'notes-rest.sim.js');
    writeFileSync(simPath, REST_SIM, 'utf8');
    const { S, def } = loadSim(simPath);

    // Check passes with 0 gaps.
    const chk = spawnSync(process.execPath, [BIN, 'check', simPath], { encoding: 'utf8' });
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);

    const a = S.analyze(def);
    assert.equal(a.problems.length, 0);
    assert.ok(a.rows.find((r) => r.id === 'LIST-NOTES').implementedBy.includes('rest GET /api/notes'));
    assert.ok(a.rows.find((r) => r.id === 'CREATE-NOTE').implementedBy.includes('rest POST /api/notes'));
    assert.ok(a.rows.find((r) => r.id === 'HEALTH').implementedBy.includes('rest GET /api/health'));

    const rawSpec = S.apiSpec(def);
    assert.equal(rawSpec.rest.length, 4);
    const getEp = rawSpec.rest.find((r) => r.endpoint === 'GET /api/notes');
    assert.equal(getEp.tool, 'list_notes');
    const postEp = rawSpec.rest.find((r) => r.endpoint === 'POST /api/notes');
    assert.equal(postEp.status, 201);
    assert.equal(postEp.auth, 'required');
    assert.deepEqual([...postEp.errors], [401, 422]);
    assert.equal(postEp.webhooks.length, 1);
    assert.equal(postEp.webhooks[0].event, 'note.created');
    assert.equal(postEp.webhooks[0].param, 'callback_url');
    assert.equal(postEp.executable, true);
    assert.deepEqual(JSON.parse(JSON.stringify(postEp.sampleResult)), { note: { id: 1, text: 'ship it' } });

    const sseEp = rawSpec.rest.find((r) => r.endpoint === 'GET /api/events');
    assert.equal(sseEp.stream, 'sse');
    assert.deepEqual([...sseEp.events], ['note.created']);

    const healthEp = rawSpec.rest.find((r) => r.endpoint === 'GET /api/health');
    assert.equal(healthEp.executable, false);
    assert.equal(healthEp.auth, 'none');
    assert.deepEqual(JSON.parse(JSON.stringify(healthEp.response)), { ok: true });

    // Clean api-spec JSON & Markdown include REST endpoints, parity, SSE, and webhooks.
    const clean = cleanApiSpec(def, S);
    assert.equal(clean.capabilities.rest, true);
    assert.equal(clean.rest.length, 4);
    const createTask = clean.tasks.find((t) => t.id === 'CREATE-NOTE');
    assert.match(createTask.prompt, /REST `POST \/api\/notes`/);
    assert.match(createTask.prompt, /Webhooks: POST note\.created \(callback_url\)/);
    assert.ok(createTask.definitionOfDone.includes('POST /api/notes returns 201'));

    const md = renderApiSpecMarkdown(clean);
    assert.match(md, /^## REST API$/m);
    assert.match(md, /\| `GET` \| `\/api\/notes` \| 200 \| optional \| MCP: list_notes \| LIST-NOTES \|/);
    assert.match(md, /\| `POST` \| `\/api\/notes` \| 201 \| required \| webhooks: note\.created \| CREATE-NOTE \|/);
    assert.match(md, /\| `GET` \| `\/api\/events` \| 200 \| - \| sse: note\.created \| HEALTH \|/);

    // Built HTML page includes the #tabApi and #viewApi elements.
    const html = renderPage({ simSource: REST_SIM, title: 'Notes REST' });
    assert.match(html, /id="tabApi"/);
    assert.match(html, /id="viewApi"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP-only sims have empty rest array and cleanApiSpec capabilities.rest === false', () => {
  const { S, def } = loadSim(MINI_MAIL_SIM);
  const rawSpec = S.apiSpec(def);
  assert.deepEqual([...rawSpec.rest], []);
  const clean = cleanApiSpec(def, S);
  assert.equal(clean.capabilities.rest, false);
  assert.deepEqual(clean.rest, []);
  const md = renderApiSpecMarkdown(clean);
  assert.doesNotMatch(md, /^## REST API$/m);
});
