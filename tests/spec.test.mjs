import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, loadSimSource } from '../build.mjs';
import { specFiles, stateChanges } from '../spec.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, 'bin/rehearsal.mjs');
const cli = (...args) => spawnSync(process.execPath, [BIN, 'spec', ...args], { encoding: 'utf8' });
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const SIM = `
const { scene } = AgentSim;
const { start, user, call, say, expect } = AgentSim.steps;
AgentSim.define({
  name: 'Desk', server: 'desk', intent: 'Lend books.',
  requirements: { LEND: 'A book on the shelf can be borrowed once.' },
  worlds: { 'Small desk': () => ({ shelf: ['b1', 'b2'], loans: {} }) },
  tools: {
    borrow: {
      implements: ['LEND'], doc: 'Borrow a book.', example: { id: 'b1' },
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: (state, { id }, ctx) => {
        const at = state.shelf.indexOf(id);
        if (at < 0) throw new Error('not on the shelf');
        state.shelf.splice(at, 1);
        state.loans[id] = ctx.session;
        return { id };
      },
    },
    lost: { implements: ['LEND'], doc: 'Report a lost book.', example: { id: 'b1' }, run: () => ({}) },
  },
  scenes: {
    'Small desk': [
      scene('Borrow a book', [
        start('ada'), user('Borrow b1.'), call('borrow', { id: 'b1' }),
        expect('LEND', 'b1 is lent', (state) => state.loans.b1 === 'ada'), say('Done.'),
      ], [
        scene('Borrow it again', [user('Again.'), call('borrow', { id: 'b1' }), say('It is out.')]),
        scene('Borrow another', [user('And b2.'), call('borrow', { id: 'b2' }), say('Done.')]),
      ]),
    ],
  },
  reviewPaths: [{ title: 'Borrowing', happy: 'Borrow another', errors: ['Borrow it again'] }],
});
`;
const load = (source = SIM) => loadSimSource(source, { filename: 'desk.sim.js' });
const casesOf = (files, tool) => JSON.parse(files['tools/' + tool + '.json']).cases;

// A minimal JSON Patch reader, as a consumer of the cases would have.
function apply(state, changes) {
  let doc = structuredClone(state);
  for (const { op, path, value } of changes) {
    const keys = path.split('/').slice(1).map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (!keys.length) { doc = structuredClone(value); continue; }
    const last = keys.pop();
    const at = keys.reduce((o, k) => o[k], doc);
    if (op === 'remove') Array.isArray(at) ? at.splice(Number(last), 1) : delete at[last];
    else if (op === 'add' && Array.isArray(at)) at.splice(Number(last), 0, structuredClone(value));
    else at[last] = structuredClone(value);
  }
  return doc;
}

test('stateChanges turns the first state into the second, arrays and awkward keys included', () => {
  const pairs = [
    [{ a: [1, 2, 3, 4] }, { a: [2] }],
    [{ a: [] }, { a: [{ x: 1 }, 2] }],
    [{ 'x/y~z': 1, gone: true }, { 'x/y~z': 2, added: null }],
    [{ a: { b: 1 } }, { a: [1] }],
    [{ a: null }, { a: {} }],
    [1, { a: 1 }],
  ];
  for (const [x, y] of pairs) assert.deepEqual(apply(x, stateChanges(x, y)), y);
  assert.deepEqual(stateChanges({ a: [1] }, { a: [1] }), []);
});

test('each tool call becomes one case with its state, caller, reply and changes', () => {
  const { S, def } = load();
  const files = specFiles(def, S, { paths: {} });
  const cases = casesOf(files, 'borrow');
  assert.equal(cases.length, 3, 'the shared first call is listed once, not once per branch');
  const [first, again, another] = cases;
  const world = JSON.parse(files[first.fixture]);
  assert.deepEqual(world, { shelf: ['b1', 'b2'], loans: {} });

  assert.deepEqual(first.setup, []);
  assert.deepEqual(first.args, { id: 'b1' });
  assert.deepEqual(first.result, { id: 'b1' });
  assert.equal(first.session, 'ada');
  assert.ok(!('principal' in first), 'a sim without sign-in names no principal');
  assert.match(first.now, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(apply(world, first.changes), { shelf: ['b2'], loans: { b1: 'ada' } });

  assert.match(JSON.stringify(again.error), /not on the shelf/);
  assert.ok(!('result' in again));
  assert.deepEqual(again.changes, []);
  assert.deepEqual(apply(world, again.setup), { shelf: ['b2'], loans: { b1: 'ada' } });
  assert.deepEqual(apply(apply(world, another.setup), another.changes), { shelf: [], loans: { b1: 'ada', b2: 'ada' } });
  assert.equal(new Set(cases.map((c) => c.id)).size, 3);
});

test('scenarios list turns, calls, checks, branches and the declared happy path; gaps are named', () => {
  const { S, def } = load();
  const files = specFiles(def, S, { paths: {} });
  const doc = files['scenarios/small-desk.md'];
  assert.match(doc, /Branches into: Borrow it again; Borrow another/);
  assert.match(doc, /User: Borrow b1\./);
  assert.match(doc, /\[borrow\]\(\.\.\/tools\/borrow\.md\) is refused/);
  assert.match(doc, /Check: b1 is lent \(LEND\)/);
  assert.match(doc, /Path: happy path of "Borrowing"/);
  assert.match(doc, /Path: error path of "Borrowing"/);
  assert.match(files['README.md'], /No scene calls these tools: lost\./);
  assert.match(files['README.md'], /declare no input schema: lost\./);
});

test('only a scene approved as it plays now counts as approved', () => {
  const { S, def } = load();
  const hashes = S.analyze(def).hashes;
  const [root, again, another] = S.nodes(def);
  const files = specFiles(def, S, { paths: {
    [root.pathKey]: { status: 'approved', traceHash: hashes[root.id] },
    [again.pathKey]: { status: 'approved', traceHash: 'older' },
    [another.pathKey]: { status: 'needs_change' },
  } });
  assert.deepEqual(casesOf(files, 'borrow').map((c) => c.review), ['approved', 'changed since approval', 'needs change']);
  assert.match(files['README.md'], /\| approved \| 1 \| 1 \|/);
});

test('every case of the bundled examples starts from a state its fixture and setup rebuild', () => {
  let cases = 0;
  for (const name of readdirSync(join(ROOT, 'examples'))) {
    const { S, def } = loadSim(join(ROOT, 'examples', name, name + '.sim.js'));
    const files = specFiles(def, S, { paths: {} });
    assert.deepEqual(specFiles(def, S, { paths: {} }), files, name + ' is deterministic');
    assert.deepEqual(JSON.parse(files['spec.json']).files, Object.keys(files).sort());
    const byKey = new Map(S.nodes(def).map((n) => [n.pathKey, n]));
    for (const tool of Object.keys(def.tools || {})) {
      for (const c of casesOf(files, tool)) {
        const n = byKey.get(c.scene);
        const full = S.run(def, n.id);
        const nth = Number(c.id.split('-').at(-1)) - 1;
        const ev = full.events.filter((e) => e.type === 'tool' && e.tool === tool && e.step >= full.ownFrom)[nth];
        const before = apply(JSON.parse(files[c.fixture]), c.setup);
        assert.deepEqual(before, JSON.parse(JSON.stringify(S.run(def, n.id, ev.step).state)), c.id);
        assert.deepEqual(apply(before, c.changes), JSON.parse(JSON.stringify(S.run(def, n.id, ev.step + 1).state)), c.id);
        cases++;
      }
    }
  }
  assert.ok(cases > 20, 'cases checked: ' + cases);
});

test('--check passes on a fresh folder and fails when the sim, the review or the folder changes', (t) => {
  const dir = tmp(t);
  const sim = join(dir, 'desk.sim.js');
  const out = join(dir, 'spec');
  writeFileSync(sim, SIM);
  assert.equal(cli(sim, '--out', out).status, 0);
  assert.equal(cli(sim, '--out', out, '--check').status, 0);

  writeFileSync(sim, SIM.replace('return { id };', 'return { id, due: 21 };'));
  const drift = cli(sim, '--out', out, '--check');
  assert.equal(drift.status, 1);
  assert.match(drift.stdout, /different: tools\/borrow\.json/);
  assert.doesNotMatch(readFileSync(join(out, 'tools/borrow.json'), 'utf8'), /due/, '--check writes nothing');

  writeFileSync(sim, SIM);
  writeFileSync(join(dir, 'desk.review.json'), JSON.stringify({ paths: { 'Small desk::Borrow a book': { status: 'needs_change' } } }));
  assert.equal(cli(sim, '--out', out, '--check').status, 1);
  rmSync(join(dir, 'desk.review.json'));

  writeFileSync(join(out, 'tools/extra.md'), 'by hand');
  assert.match(cli(sim, '--out', out, '--check').stdout, /not generated: tools\/extra\.md/);
});

test('writing again drops files of removed tools, and a folder of other files is refused', (t) => {
  const dir = tmp(t);
  const sim = join(dir, 'desk.sim.js');
  const out = join(dir, 'spec');
  writeFileSync(sim, SIM);
  cli(sim, '--out', out);
  assert.ok(existsSync(join(out, 'tools/lost.md')));
  writeFileSync(sim, SIM.replace(/\n    lost: .*\n/, '\n'));
  assert.equal(cli(sim, '--out', out).status, 0);
  assert.ok(!existsSync(join(out, 'tools/lost.md')));
  assert.equal(cli(sim, '--out', out, '--check').status, 0);

  const refused = cli(sim, '--out', dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /did not write/);
  assert.ok(existsSync(sim));
  assert.equal(cli(sim).status, 2);
});
