// The skills summary panel: data comes from AgentSim.apiSpec().skills (engine.js), not the UI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const plain = (v) => JSON.parse(JSON.stringify(v));

test('apiSpec skills carry summary, requirement ids, body tokens, loading scenes and harness warnings', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'));
  const opts = { harness: 'claude-code', mode: 'print', version: '2.1.331' };
  const spec = plain(S.apiSpec(def, opts));
  assert.ok(spec.skills.length > 0);
  const gaps = ['claude-code'];
  assert.equal(S.resolveSupport('claude-code', 'SKILLS', S.selectionOf(def, opts)).status, 'no', 'claude -p has no Skills over MCP');
  const open = plain(S.apiSpec(def, { harness: 'claude-code', version: '2.1.331' }));
  assert.deepEqual(open.skills[0].unsupportedHarnesses, [], 'interactive: no harness is documented as unsupported');
  assert.equal(open.skills[0].harnessSupport.find((x) => x.harness === 'codex').status, 'unknown', 'undocumented stays unknown');
  for (const k of spec.skills) {
    const src = def.skills[k.name];
    assert.equal(k.summary, src.summary);
    assert.deepEqual(k.implements, plain(src.implements || []));
    assert.equal(k.tokens, S.tok(src.body));
    assert.ok(k.tokens > 0);
    assert.ok(Array.isArray(k.scenes));
    assert.deepEqual(k.unsupportedHarnesses.map((x) => x.harness), gaps);
    assert.equal(k.warnings.length, gaps.length);
    for (const w of k.warnings) assert.match(w, /does not support Skills over MCP/);
  }
  assert.ok(spec.skills.some((k) => k.scenes.length), 'at least one skill is loaded by a scene');
  // the export carries the same structure
  assert.deepEqual(plain(S.exportSpec(def, opts).apiSpec.skills), spec.skills);
});

test('ui.js renders the skills panel from the spec', () => {
  const ui = readFileSync(join(ROOT, 'ui.js'), 'utf8');
  assert.match(ui, /data-skill-warn/);
  assert.match(ui, /k\.unsupportedHarnesses/);
});

test('apiSpec exposes canonical tool payloads and skill catalog/body fields for the Tools & skills view', () => {
  const { S, def } = loadSim(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'));
  const spec = plain(S.apiSpec(def));
  const readNotes = spec.tools.find((t) => t.name === 'read_notes');
  assert.ok(readNotes);
  assert.deepEqual(readNotes.example, { unread_only: true });
  assert.ok(Array.isArray(readNotes.sampleResult), 'read_notes captures a canonical sample result');
  assert.ok(readNotes.sampleScene && readNotes.sampleScene.title, 'sampleScene identifies the source scene');

  const triage = spec.skills.find((k) => k.name === 'triage');
  assert.ok(triage);
  assert.equal(triage.delivery, 'mcp');
  assert.equal(triage.slashName, '/mini_mail:triage');
  assert.equal(triage.body, def.skills.triage.body);
});
