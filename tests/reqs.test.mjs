import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, requirementsDoc } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin/rehearsal.mjs');
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');

// Every GFM table in a document: header, separator, rows; each row must have the header's cell count.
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

test('reqs --out writes a requirements document that matches the check traceability', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-reqs-'));
  try {
    const out = join(dir, 'reqs.md');
    const r = spawnSync(process.execPath, [BIN, 'reqs', MAIL_SIM, '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const md = readFileSync(out, 'utf8');
    const { S, def } = loadSim(MAIL_SIM);
    const a = S.analyze(def);
    assert.equal(md, requirementsDoc(def, a));
    for (const row of a.rows) {
      assert.match(md, new RegExp(`^## ${row.id}$`, 'm'));
      assert.ok(md.includes(row.text));
      assert.ok(md.includes(`Status: **${row.state}**`));
      for (const who of row.implementedBy) assert.ok(md.includes(`- ${who}`), who);
      for (const t of row.tests) assert.ok(md.includes(`| ${t.title} | ${t.label} |`), t.label);
    }
    const chk = spawnSync(process.execPath, [BIN, 'check', MAIL_SIM], { encoding: 'utf8' });
    const checkRows = chk.stdout.split('\n').filter((l) => /^\| [A-Z-]+ \| (holds|broken|untested|unimplemented) \|/.test(l));
    assert.equal(checkRows.length, a.rows.length);
    for (const l of checkRows) assert.ok(md.includes(l), l);
    const ts = tables(md);
    assert.ok(ts.length > a.rows.length);
    for (const t of ts) {
      assert.ok(t.rows.length > 0);
      assert.ok(t.widths.every((w) => w === t.cols));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reqs without --out prints to stdout; help and README reflect the command', () => {
  const r = spawnSync(process.execPath, [BIN, 'reqs', MAIL_SIM], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# Agent mail requirements/);
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /^  reqs /m);
  assert.match(spawnSync(process.execPath, [BIN, 'help', 'reqs'], { encoding: 'utf8' }).stdout, /usage: rehearsal reqs <sim\.js>/);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /A generated requirements document/);
  assert.match(readme, /\| `reqs` \|/);
});

const TINY_SIM = `const { start, user, call, say, stop, expect } = AgentSim.steps;
AgentSim.define({
  name: 'Tiny',
  requirements: { A: 'a | b', B: 'implemented, never tested', C: 'never built' },
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A', 'B'], doc: 'd', example: {}, run: () => ({ ok: true }) } },
  scenes: { W: [AgentSim.scene('Only A', [
    start('s1'),
    user('go'),
    call('t', {}),
    expect('A', 'A holds | with pipe', () => true),
    say('done'),
    stop(),
  ])] },
});
`;

test('reqs escapes pipes in cells and reports untested and unimplemented requirements', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-reqs-'));
  try {
    const sim = join(dir, 'tiny.sim.js');
    writeFileSync(sim, TINY_SIM);
    const { S, def } = loadSim(sim);
    const md = requirementsDoc(def, S.analyze(def));
    assert.match(md, /^## B$[\s\S]*?Status: \*\*untested\*\*/m);
    assert.match(md, /^## C$[\s\S]*?Status: \*\*unimplemented\*\*/m);
    assert.ok(md.includes('| Only A | A holds \\| with pipe | pass |'));
    for (const t of tables(md)) assert.ok(t.widths.every((w) => w === t.cols));
    const r = spawnSync(process.execPath, [BIN, 'reqs', sim], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, md);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
