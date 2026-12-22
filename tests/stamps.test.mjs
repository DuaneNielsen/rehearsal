// Stamps: approving a scene records the text of every requirement its checks cite; a reworded
// requirement then marks those checks as needing review, until the scene is approved again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';
import { startServer, reviewFilePath, readReview, summarizeReview } from '../serve.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MINI = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');
const OLD_TEXT = 'Agents load the triage skill progressively via Skills over MCP instead of bloating tool definitions.';
const NEW_TEXT = 'Agents load the triage skill only when they need it, through Skills over MCP.';

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-stamps-'));
  const simPath = join(dir, 'mini-mail.sim.js');
  cpSync(MINI, simPath);
  return { dir, simPath };
}
const reword = (simPath) => writeFileSync(simPath, readFileSync(simPath, 'utf8').replace(OLD_TEXT, NEW_TEXT));

// Every scene approved as the page would: traceHash plus reqStamps (or without, as older files are).
function approveAll(simPath, { stamped = true } = {}) {
  const { S, def } = loadSim(simPath);
  const a = S.analyze(def);
  const paths = {};
  for (const n of S.nodes(def)) {
    paths[n.pathKey] = { status: 'approved', note: '', traceHash: a.hashes[n.id], stepRef: null, ...(stamped ? { reqStamps: a.stamps[n.id] } : {}) };
  }
  writeFileSync(reviewFilePath(simPath), JSON.stringify({ version: 1, paths }, null, 2));
}

// Values from the sim sandbox live in another realm; compare them as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));
const eq = (actual, expected, msg) => assert.deepEqual(plain(actual), plain(expected), msg);

const check = (simPath, ...flags) => spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'check', simPath, ...flags], { encoding: 'utf8' });

test('analyze stamps the text of each requirement a scene\'s own checks cite', () => {
  const { S, def } = loadSim(MINI);
  const a = S.analyze(def);
  const n = S.nodes(def).find((x) => (a.cites[x.id] || []).some((c) => c.req === 'SKILL-LOAD'));
  assert.ok(n, 'a scene checks SKILL-LOAD');
  eq(a.cites[n.id].find((c) => c.req === 'SKILL-LOAD'), { req: 'SKILL-LOAD', label: 'Triage skill loads on demand' });
  assert.equal(a.stamps[n.id]['SKILL-LOAD'], S.requirementStamp(OLD_TEXT));
  assert.match(a.stamps[n.id]['SKILL-LOAD'], /^[0-9a-f]{8}$/);
  // Only the requirements its own checks cite are stamped.
  eq(Object.keys(a.stamps[n.id]).sort(), [...new Set(a.cites[n.id].map((c) => c.req))].sort());
});

test('a reworded requirement leaves the trace unchanged but marks the cited check as needing review', () => {
  const { dir, simPath } = workdir();
  try {
    approveAll(simPath);
    const before = loadSim(simPath);
    eq(before.S.staleChecks(before.def, readReview(simPath)), [], 'fresh stamps: nothing to review');

    reword(simPath);
    const after = loadSim(simPath);
    const a = after.S.analyze(after.def);
    eq(a.hashes, before.S.analyze(before.def).hashes, 'the rewording does not change any traceHash');
    const stale = after.S.staleChecks(after.def, readReview(simPath), a);
    assert.equal(stale.length, 1);
    assert.equal(stale[0].req, 'SKILL-LOAD');
    assert.equal(stale[0].label, 'Triage skill loads on demand');
    assert.equal(stale[0].text, NEW_TEXT);
    assert.equal(stale[0].stamp, after.S.requirementStamp(OLD_TEXT));

    const rev = summarizeReview(after, readReview(simPath));
    assert.equal(rev.needsReview, 1);
    assert.equal(rev.changed, 0);
    const item = rev.items.find((x) => x.reviewStatus === 'needs_review');
    eq(item.needsReview, [{ req: 'SKILL-LOAD', label: 'Triage skill loads on demand', text: NEW_TEXT }]);
    assert.equal(rev.approved, rev.total - 1);

    // Re-approving refreshes the stamp.
    approveAll(simPath);
    const again = loadSim(simPath);
    eq(again.S.staleChecks(again.def, readReview(simPath)), []);
    assert.equal(summarizeReview(again, readReview(simPath)).needsReview, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a review file without stamps, or no review file, reports nothing new', () => {
  const { dir, simPath } = workdir();
  try {
    const bare = check(simPath);
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    assert.doesNotMatch(bare.stdout, /Needs review/);

    approveAll(simPath, { stamped: false });
    reword(simPath);
    const { S, def } = loadSim(simPath);
    eq(S.staleChecks(def, readReview(simPath)), []);
    assert.equal(summarizeReview(loadSim(simPath), readReview(simPath)).needsReview, 0);
    const legacy = check(simPath, '--fail-on-review');
    assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
    assert.doesNotMatch(legacy.stdout, /Needs review/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rehearsal check names the requirement and the check, and fails only with --fail-on-review', () => {
  const { dir, simPath } = workdir();
  try {
    approveAll(simPath);
    reword(simPath);
    const soft = check(simPath);
    assert.equal(soft.status, 0, soft.stdout + soft.stderr);
    assert.match(soft.stdout, /## Needs review \(1\)/);
    assert.match(soft.stdout, /needs review: requirement SKILL-LOAD was reworded since "[^"]+" was approved; check "Triage skill loads on demand"/);

    const strict = check(simPath, '--fail-on-review');
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /## Needs review \(1\)/);

    approveAll(simPath);
    const refreshed = check(simPath, '--fail-on-review');
    assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr);
    assert.doesNotMatch(refreshed.stdout, /Needs review/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the live server stamps an approval, and re-approving refreshes the stamp', async () => {
  const { dir, simPath } = workdir();
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  const post = (items) => fetch(`${srv.url}/api/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }) });
  try {
    const loaded = loadSim(simPath);
    const a = loaded.S.analyze(loaded.def);
    const n = loaded.S.nodes(loaded.def).find((x) => a.stamps[x.id]['SKILL-LOAD']);
    // No reqStamps in the request: the server stamps from the sim on disk.
    const res = await post([{ pathKey: n.pathKey, status: 'approved', traceHash: a.hashes[n.id] }]);
    assert.equal(res.status, 200);
    eq(readReview(simPath).paths[n.pathKey].reqStamps, a.stamps[n.id]);

    reword(simPath);
    const after = loadSim(simPath);
    const rev = summarizeReview(after, readReview(simPath));
    assert.equal(rev.items.find((x) => x.pathKey === n.pathKey).reviewStatus, 'needs_review');
    eq(rev.staleChecks.map((x) => [x.req, x.label]), [['SKILL-LOAD', 'Triage skill loads on demand']]);

    const a2 = after.S.analyze(after.def);
    const res2 = await post([{ pathKey: n.pathKey, status: 'approved', traceHash: a2.hashes[n.id], reqStamps: a2.stamps[n.id] }]);
    assert.equal(res2.status, 200);
    assert.equal(readReview(simPath).paths[n.pathKey].reqStamps['SKILL-LOAD'], after.S.requirementStamp(NEW_TEXT));
    assert.equal(summarizeReview(loadSim(simPath), readReview(simPath)).items.find((x) => x.pathKey === n.pathKey).reviewStatus, 'approved');

    // Any other status carries no stamps.
    await post([{ pathKey: n.pathKey, status: 'needs_change', note: 'x', traceHash: a2.hashes[n.id] }]);
    assert.equal(readReview(simPath).paths[n.pathKey].reqStamps, undefined);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the live server puts back what an approval replaced, and keeps history on an unreviewed scene', async () => {
  const { dir, simPath } = workdir();
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  const post = (items) => fetch(`${srv.url}/api/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }) });
  try {
    const { S, def } = loadSim(simPath);
    const n = S.nodes(def)[0];
    const traceHash = S.analyze(def).hashes[n.id];
    const flag = { pathKey: n.pathKey, status: 'needs_change', note: 'reword', traceHash, stepRef: { step: 1, type: 'user' } };
    const history = [{ at: null, kind: 'needs_change', note: 'reword', stepRef: flag.stepRef }];
    await post([flag]);
    await post([{ pathKey: n.pathKey, status: 'approved', note: '', traceHash, resolved: history }]);
    // The undo of an accept: the flag again, without the history the accept added.
    await post([{ ...flag, resolved: [] }]);
    const back = readReview(simPath).paths[n.pathKey];
    eq([back.status, back.note, back.stepRef, back.resolved, back.reqStamps], ['needs_change', 'reword', flag.stepRef, undefined, undefined]);
    // Unreviewed with accepted history keeps the history; with nothing to keep there is no record.
    await post([{ pathKey: n.pathKey, status: 'unreviewed', traceHash, resolved: history }]);
    assert.equal(readReview(simPath).paths[n.pathKey].status, 'unreviewed');
    eq(readReview(simPath).paths[n.pathKey].resolved, history);
    assert.equal(summarizeReview(loadSim(simPath), readReview(simPath)).items.find((x) => x.pathKey === n.pathKey).reviewStatus, 'unreviewed');
    await post([{ pathKey: n.pathKey, status: 'unreviewed', resolved: [] }]);
    assert.equal(readReview(simPath).paths[n.pathKey], undefined);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the live server keeps accepted feedback as resolved history through a later approval', async () => {
  const { dir, simPath } = workdir();
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  const post = async (items) => (await fetch(`${srv.url}/api/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }) })).json();
  try {
    const loaded = loadSim(simPath);
    const a = loaded.S.analyze(loaded.def);
    const n = loaded.S.nodes(loaded.def)[0];
    const resolved = [{ at: '2026-12-11T10:00:00.000Z', kind: 'question', note: 'why?', answer: 'because', stepRef: { step: 3, type: 'say' } }];
    const accepted = await post([{ pathKey: n.pathKey, status: 'approved', note: '', traceHash: a.hashes[n.id], resolved }]);
    assert.equal(accepted.paths[n.pathKey].status, 'approved');
    assert.equal(accepted.paths[n.pathKey].note, '');
    assert.deepEqual(JSON.parse(JSON.stringify(accepted.paths[n.pathKey].resolved)), resolved);
    // A later approve without `resolved` keeps what was accepted; junk entries are dropped.
    const again = await post([{ pathKey: n.pathKey, status: 'approved', note: '', traceHash: a.hashes[n.id] }]);
    assert.equal(again.paths[n.pathKey].resolved.length, 1);
    const junk = await post([{ pathKey: n.pathKey, status: 'approved', traceHash: a.hashes[n.id], resolved: ['x', null, { note: 5, kind: 'other' }] }]);
    assert.deepEqual(JSON.parse(JSON.stringify(junk.paths[n.pathKey].resolved)), [{ at: null, kind: 'needs_change', note: '', stepRef: null }]);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
