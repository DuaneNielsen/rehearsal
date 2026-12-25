import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, cleanApiSpec, renderApiSpecMarkdown } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin/rehearsal.mjs');
const MINI_MAIL_SIM = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');

const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

function tables(md) {
  const lines = md.split('\n');
  const found = [];
  const cells = (l) => l.replace(/\\\|/g, '').split('|').length - 2;
  for (let i = 0; i < lines.length; i++) {
    if (/^\|/.test(lines[i]) && /^\| (--- \| )*---/.test(lines[i + 1] || '') && (i === 0 || lines[i - 1] === '')) {
      const rows = [];
      let j = i + 2;
      while (j < lines.length && /^\|/.test(lines[j])) rows.push(lines[j++]);
      found.push({ cols: cells(lines[i]), rows, widths: rows.map(cells) });
      i = j;
    }
  }
  return found;
}

test('api-spec outputs clean, concise, deterministic JSON with task-ready DoD tasks for mini-mail', () => {
  const r1 = spawnSync(process.execPath, [BIN, 'api-spec', MINI_MAIL_SIM], { encoding: 'utf8' });
  const r2 = spawnSync(process.execPath, [BIN, 'api-spec', MINI_MAIL_SIM], { encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, r2.stdout, 'api-spec JSON output must be deterministic');

  const exp = spawnSync(process.execPath, [BIN, 'export', MINI_MAIL_SIM], { encoding: 'utf8' });
  assert.equal(exp.status, 0, exp.stderr);
  assert.ok(r1.stdout.length < exp.stdout.length / 3, `expected api-spec (${r1.stdout.length} B) to be much smaller than export (${exp.stdout.length} B)`);

  // No multi-harness compatibility matrix prose or spec URLs.
  assert.doesNotMatch(r1.stdout, /harnessSupport|unsupportedHarnesses|modelcontextprotocol\.io/);

  const spec = JSON.parse(r1.stdout);
  assert.equal(spec.formatVersion, 1);
  assert.equal(spec.name, 'Mini Mail');
  assert.equal(spec.server, 'mini_mail');
  assert.match(spec.sim_sha256, /^[0-9a-f]{64}$/);
  assert.equal(spec.protocol.version, '2026-07-28');
  assert.deepEqual(spec.tools.map((t) => t.name), ['subscribe', 'send_note', 'read_notes', 'export_notes']);
  assert.equal(spec.tools.find((t) => t.name === 'export_notes').async, true);
  assert.deepEqual(spec.hooks.map((h) => h.event), ['SessionStart', 'Stop']);
  assert.deepEqual(spec.events.map((e) => e.name), ['note.arrived']);
  assert.deepEqual(spec.skills.map((s) => ({ name: s.name, slashName: s.slashName })), [
    { name: 'triage', slashName: '/mini_mail:triage' },
  ]);
  assert.ok(spec.errorCodes.allowed.some((e) => e.code === -32602));
  assert.ok(spec.errorCodes.forbidden.includes(-32002));
  assert.equal(spec.invariants.length, 2);

  assert.equal(spec.tasks.length, 7);
  for (const task of spec.tasks) {
    assert.ok(typeof task.id === 'string' && task.id.length > 0);
    assert.ok(typeof task.title === 'string' && task.title.length > 0);
    assert.ok(typeof task.prompt === 'string' && task.prompt.length > 0);
    assert.ok(typeof task.definitionOfDone === 'string' && task.definitionOfDone.length >= 12, `DoD too short for ${task.id}: ${task.definitionOfDone}`);
    assert.ok(wordCount(task.definitionOfDone) >= 3, `DoD needs >= 3 words for ${task.id}: ${task.definitionOfDone}`);
  }
});

test('api-spec supports --format md, --out (with .md inference), and flags before sim path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-apispec-'));
  try {
    const mdOut = join(dir, 'nested', 'spec.md');
    const jsonOut = join(dir, 'spec.json');

    // Flags before sim path, format inferred from .md extension.
    const rMd = spawnSync(process.execPath, [BIN, 'api-spec', '--out', mdOut, MINI_MAIL_SIM], { encoding: 'utf8' });
    assert.equal(rMd.status, 0, rMd.stderr);
    const md = readFileSync(mdOut, 'utf8');

    const rMdStdout = spawnSync(process.execPath, [BIN, 'api-spec', MINI_MAIL_SIM, '--format', 'md'], { encoding: 'utf8' });
    assert.equal(rMdStdout.status, 0, rMdStdout.stderr);
    assert.equal(md, rMdStdout.stdout);

    assert.match(md, /^# Mini Mail — API Spec & Definition of Done/m);
    assert.match(md, /^## Tools$/m);
    assert.match(md, /^## Hooks$/m);
    assert.match(md, /^## Events$/m);
    assert.match(md, /^## Skills$/m);
    assert.match(md, /^## Error Codes$/m);
    assert.match(md, /^## Definition of Done Tasks \(7\)$/m);
    const ts = tables(md);
    assert.ok(ts.length >= 5);
    for (const t of ts) {
      assert.ok(t.rows.length > 0);
      assert.ok(t.widths.every((w) => w === t.cols));
    }

    const rJson = spawnSync(process.execPath, [BIN, 'api-spec', MINI_MAIL_SIM, '--out', jsonOut], { encoding: 'utf8' });
    assert.equal(rJson.status, 0, rJson.stderr);
    const parsed = JSON.parse(readFileSync(jsonOut, 'utf8'));
    assert.equal(parsed.server, 'mini_mail');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const RICH_SIM = `const { start, user, call, say, stop, expect, readResource } = AgentSim.steps;
AgentSim.define({
  name: 'Rich | Demo',
  server: 'rich',
  mcp: { implements: ['RES'], versions: ['2025-11-25', '2026-07-28'] },
  requirements: {
    RES: 'Expose static resource and template',
    PRM: 'Provide greeting prompt',
    SHORT: 'x',
  },
  worlds: { W: () => ({}) },
  resources: {
    info: { implements: ['RES'], uri: 'rich://info', title: 'Info', mimeType: 'application/json', text: () => '{}' },
  },
  resourceTemplates: {
    item: { implements: ['RES'], uriTemplate: 'rich://items/{id}', mimeType: 'application/json', read: (_s, v) => JSON.stringify(v) },
  },
  prompts: {
    greet: {
      implements: ['PRM'],
      description: 'Greet a user | nicely',
      arguments: [{ name: 'who', required: true }],
      get: (_s, a) => [{ role: 'user', content: { type: 'text', text: 'hi ' + a.who } }],
    },
  },
  tools: {
    ping: { implements: ['SHORT'], doc: 'Ping', example: {}, run: () => ({ ok: true }) },
  },
  scenes: {
    W: [AgentSim.scene('Basic', [
      start('s1'),
      user('go'),
      readResource('rich://info'),
      expect('RES', 'reads info resource', (_s, last) => last && last.ok),
      call('ping', {}),
      say('done'),
      stop(),
    ])],
  },
});
`;

test('api-spec handles resources, resource templates, prompts, pipe escaping, and short DoD fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-apispec-rich-'));
  try {
    const sim = join(dir, 'rich.sim.js');
    writeFileSync(sim, RICH_SIM);
    const { S, def } = loadSim(sim);
    const spec = cleanApiSpec(def, S);

    assert.equal(spec.protocol.version, '2026-07-28');
    assert.deepEqual(spec.protocol.versions, ['2025-11-25', '2026-07-28']);
    assert.equal(spec.protocol.era, 'dual');
    assert.equal(spec.resources.length, 1);
    assert.equal(spec.resources[0].uri, 'rich://info');
    assert.equal(spec.resourceTemplates.length, 1);
    assert.equal(spec.resourceTemplates[0].uriTemplate, 'rich://items/{id}');
    assert.equal(spec.prompts.length, 1);
    assert.equal(spec.prompts[0].name, 'greet');

    // Even a 1-char untested requirement gets a valid DoD (>= 12 chars, >= 3 words).
    const shortTask = spec.tasks.find((t) => t.id === 'SHORT');
    assert.ok(shortTask);
    assert.ok(shortTask.definitionOfDone.length >= 12, shortTask.definitionOfDone);
    assert.ok(wordCount(shortTask.definitionOfDone) >= 3, shortTask.definitionOfDone);

    const md = renderApiSpecMarkdown(spec);
    assert.match(md, /^## Resources$/m);
    assert.match(md, /^## Resource Templates$/m);
    assert.match(md, /^## Prompts$/m);
    assert.ok(md.includes('Greet a user \\| nicely'));
    for (const t of tables(md)) assert.ok(t.widths.every((w) => w === t.cols));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('api-spec rejects invalid --format and help/README document the command', () => {
  const bad = spawnSync(process.execPath, [BIN, 'api-spec', MINI_MAIL_SIM, '--format', 'yaml'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown --format/);

  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /^  api-spec /m);
  assert.match(spawnSync(process.execPath, [BIN, 'help', 'api-spec'], { encoding: 'utf8' }).stdout, /usage: rehearsal api-spec <sim\.js>/);

  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /\| `api-spec` \|/);
});

test('stdout EPIPE is handled cleanly without an unhandled error stack trace', async () => {
  for (const args of [['export', MAIL_SIM], ['api-spec', MAIL_SIM]]) {
    const { code, stderr } = await new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
      // Close stdout immediately after receiving the first chunk to trigger EPIPE on large writes.
      child.stdout.once('data', () => { child.stdout.destroy(); });
      child.on('close', (c) => resolvePromise({ code: c, stderr: err }));
    });
    assert.equal(code, 0, `expected exit 0 on EPIPE for ${args.join(' ')}, got ${code}; stderr: ${stderr}`);
    assert.doesNotMatch(stderr, /EPIPE|Unhandled/);
  }
});
