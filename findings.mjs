#!/usr/bin/env node
// Findings of agent runs: where a real agent first left a path's script. They live beside the sim in
// <name>.findings.json, apart from the owner's review file, which nothing here reads or writes.
//   node findings.mjs <file.sim.js> [--format json]                               list them
//   node findings.mjs <file.sim.js> --id ID --verdict script|design|fixtures|none [--note TEXT]    say what to fix
//   node findings.mjs <file.sim.js> --id ID --clear                               take one off the page
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// What has to change. script: it expects the wrong thing. design: the tools, hooks or skill did not lead the agent there. fixtures: what was set up around it did not match. cleared: nothing, off the page.
export const VERDICTS = ['script', 'design', 'fixtures', 'cleared'];

export function findingsFilePath(simPath) {
  return `${resolve(simPath).replace(/\.sim\.js$/, '')}.findings.json`;
}

// Throws on a file it cannot read, so a damaged one is never overwritten.
export function readFindings(simPath) {
  const p = findingsFilePath(simPath);
  if (!existsSync(p)) return [];
  let data;
  try { data = JSON.parse(readFileSync(p, 'utf8')); } catch (err) { throw new Error(`${p} is not JSON: ${err.message}`); }
  // Tool design was called instructions once.
  return (Array.isArray(data.findings) ? data.findings : []).map((f) => (f.verdict === 'instructions' ? { ...f, verdict: 'design' } : f));
}

function writeFindings(simPath, findings) {
  const p = findingsFilePath(simPath);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, findings }, null, 2)}\n`, 'utf8');
  renameSync(tmp, p);
  return findings;
}

// One finding per run: runs of one path differ, and the spread is worth seeing. The same run again keeps its verdict.
export function addFinding(simPath, finding) {
  const all = readFindings(simPath);
  const same = all.find((f) => f.id === finding.id);
  const rest = all.filter((f) => f.id !== finding.id);
  const saved = { ...finding, ...(same && same.verdict ? { verdict: same.verdict, verdictNote: same.verdictNote, verdictBy: same.verdictBy, verdictAt: same.verdictAt, ...(same.verdictHash ? { verdictHash: same.verdictHash } : {}) } : {}) };
  writeFindings(simPath, [...rest, saved]);
  return saved;
}

// A test that runs again replaces what its earlier runs left, judged or not: the page shows the new result alone. by names
// the new start. What the owner said to fix stays in the file until it is cleared, so a run never throws their words away.
// One nobody has judged stays until the start after, for an owner who is writing about it now.
export function replaceFindings(simPath, stale, by) {
  const all = readFindings(simPath);
  if (!all.some((f) => stale(f) && f.replaced !== by)) return all;
  const said = (f) => f.verdict && f.verdict !== 'cleared';
  return writeFindings(simPath, all.filter((f) => !stale(f) || !f.replaced || f.replaced === by || said(f)).map((f) => (stale(f) && !f.replaced ? { ...f, replaced: by } : f)));
}

// What the page shows: the results of each test's last start.
export const currentFindings = (all) => all.filter((f) => !f.replaced);

// ids: one finding or several, which get the same verdict. note: what exactly is wrong, in the words of whoever says so.
// hash: the scene's trace hash as the verdict is given; once it differs, the page shows the feedback as fixed.
export function judgeFinding(simPath, ids, verdict, by, note = '', hash = '') {
  if (verdict !== null && !VERDICTS.includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(', ')}, or null to take it back`);
  const all = readFindings(simPath);
  const wanted = [ids].flat();
  const missing = wanted.find((id) => !all.some((f) => f.id === id));
  if (missing !== undefined || !wanted.length) throw new Error(`no finding ${JSON.stringify(missing)}`);
  if (typeof note !== 'string' || note.length > 4000) throw new Error('a note is text of at most 4000 characters');
  return writeFindings(simPath, all.map((f) => {
    if (!wanted.includes(f.id)) return f;
    const { verdict: _v, verdictNote: _n, verdictBy: _b, verdictAt: _a, verdictHash: _h, ...bare } = f;
    return verdict === null ? bare : { ...bare, verdict, ...(note.trim() ? { verdictNote: note.trim() } : {}), verdictBy: by, verdictAt: new Date().toISOString(), ...(typeof hash === 'string' && hash ? { verdictHash: hash.slice(0, 64) } : {}) };
  }));
}

export const findingText = (f) => [
  `${f.id}  ${f.title}${f.verdict ? `  [to fix: ${f.verdict}, says the ${f.verdictBy}]` : ''}`,
  ...(f.verdictNote ? [`  WRONG:  ${f.verdictNote}`] : []),
  ...(f.replaced ? ['  The test has run again since.'] : []),
  `  path:   ${f.path}`,
  ...(f.scene === f.path ? [] : [`  scene:  ${f.scene}`]),
  `  run:    ${f.model || 'model not given'}, ${f.run || 'time not recorded'}, by ${f.author}`,
  `  script: ${f.expected}`,
  `  agent:  ${f.actual}`,
].join('\n');

function main(argv) {
  const value = (flag) => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1]; };
  const sim = argv[0];
  if (!sim || !existsSync(sim)) throw new Error(`no sim file ${sim || ''}`);
  const id = value('--id');
  const verdict = argv.includes('--clear') ? 'cleared' : value('--verdict');
  if (verdict !== undefined) {
    if (!id) throw new Error('--id says which finding');
    judgeFinding(sim, id, verdict === 'none' ? null : verdict, value('--author') || 'agent', value('--note'));
  }
  const shown = readFindings(sim).filter((f) => (f.replaced ? f.verdict && f.verdict !== 'cleared' : f.verdict !== 'cleared'));
  console.log(value('--format') === 'json' ? JSON.stringify(shown, null, 2) : shown.length ? shown.map(findingText).join('\n\n') : 'No findings.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`rehearsal: ${err.message}`); process.exit(2); }
}
