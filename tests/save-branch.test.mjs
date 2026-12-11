// Saving a live branch back into the sim file: the scanner, the insertion, and the serve endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSimSource, sha256 } from '../build.mjs';
import { insertBranch, saveBranch, scanBalanced, scanCall, listItems, SaveError } from '../save.mjs';
import { startServer, isLoopback } from '../serve.mjs';

// The scanner has to step over everything a sim file holds between brackets.
const SIM = `// A sim with the awkward bits: comments, regex, templates and brackets inside strings.
const { start, user, call, say, stop, meanwhile, expect } = AgentSim.steps;
const scene = AgentSim.scene;
const RE = /[)\\]}]+,/g; // a regex full of closers
const ratio = 10 / 2 / 5;

AgentSim.define({
  name: 'Save fixture',
  server: 'demo',
  requirements: { 'NOTE-SAVE': 'A note can be saved.', 'NOTE-LIST': 'Saved notes are listed.' },
  worlds: { Empty: () => ({ notes: [] }), Other: () => ({ notes: ['x'] }) },
  tools: {
    save_note: { implements: ['NOTE-SAVE'], doc: 'Saves a note.', example: { text: 'hi' }, run(s, a) { s.notes.push(a.text); return { saved: s.notes.length }; } },
    list_notes: { implements: ['NOTE-LIST'], doc: 'Lists notes.', example: {}, run(s) { return { notes: s.notes.slice(), tag: \`\${s.notes.length} ) ]\` }; } },
  },
  actions: {
    'Someone adds a note': (w) => w.call('save_note', { text: 'from outside' }),
  },
  scenes: {
    Empty: [
      scene('Save one note', [
        start('s1', { agent: 'viewer' }),
        user('Save "a" (with brackets: ] ) })'),
        call('save_note', { text: 'a' }),
        stop(),
        expect('NOTE-SAVE', 'one note saved', (s) => s.notes.length === 1 && RE.source.length > 0 && ratio === 1),
      ], [
        scene('Then list them', [
          user('List them'),
          call('list_notes'),
          stop(),
          expect('NOTE-LIST', 'the note is listed', (s, last) => last.notes.length === 1),
        ]),
        /* a comment between children ] */
        scene('Then save another', [
          call('save_note', { text: 'b' }),
          stop(),
          expect('NOTE-SAVE', 'two notes', (s) => s.notes.length === 2),
        ], []),
      ]),
    ],
    Other: [
      AgentSim.scene(
        'Starts with a note',
        [
          start('o1'),
          call('list_notes'),
          stop(),
          expect('NOTE-LIST', 'the old note is listed', (s, last) => last.notes.length === 1),
        ],
      ),
    ],
  },
});
`;

const load = (src) => loadSimSource(src, { filename: 'fixture.sim.js' });
const nodeBy = (L, title) => L.S.nodes(L.def).find((n) => n.title === title);
const totalOf = (L, n) => L.S.run(L.def, n.id, 0).total;
const STEPS = [{ kind: 'user', text: 'Save "c"' }, { kind: 'call', tool: 'save_note', args: { text: 'c' } }, { kind: 'stop' }];

// The edit only adds text: removing the inserted run gives back the original byte for byte.
function assertPureInsertion(before, after) {
  assert.ok(after.length > before.length);
  let i = 0;
  while (before[i] === after[i]) i++;
  const added = after.length - before.length;
  assert.equal(after.slice(0, i) + after.slice(i + added), before, 'the save changed text it should have left alone');
  return after.slice(i, i + added);
}

test('scanner: brackets inside strings, templates, regex literals and comments do not count', () => {
  const src = "f(a, '])', `x ${g(1, [2])} )`, /[)\\]]/g, 1 / 2, /* ) */ [3, 4], // )\n {k: ')'})";
  const b = scanBalanced(src, 1);
  assert.equal(b.close, src.length - 1);
  assert.equal(b.commas.length, 6);
  const call = scanCall(src, 0);
  assert.deepEqual(call.items.map((it) => src.slice(it.start, it.end)), ['a', "'])'", '`x ${g(1, [2])} )`', '/[)\\]]/g', '1 / 2', '[3, 4]', "{k: ')'}"]);
  const arr = listItems('[1, 2, ]', 0);
  assert.equal(arr.items.length, 2);
  assert.equal(arr.trailingComma, true);
  assert.equal(listItems('[]', 0).items.length, 0);
  assert.throws(() => scanBalanced('f(1, 2', 1), (e) => e instanceof SaveError && e.code === 'unlocatable');
});

test('branchPlacement: end of a scene is a child, part-way is a sibling repeating what ran', () => {
  const L = load(SIM);
  const leaf = nodeBy(L, 'Then list them');
  const parent = nodeBy(L, 'Save one note');
  // chain: [scene Save one note, 5 own] [scene Then list them, 4 own] -> total 11
  assert.equal(totalOf(L, leaf), 11);
  const at = (p) => { const r = L.S.branchPlacement(L.def, leaf.id, p); return [r.kind, r.anchor.title, r.prefix]; };
  assert.deepEqual(at(0), ['sibling', 'Save one note', 0]);
  assert.deepEqual(at(1), ['sibling', 'Save one note', 0]);
  assert.deepEqual(at(3), ['sibling', 'Save one note', 2]);
  assert.deepEqual(at(6), ['child', 'Save one note', 0]);
  assert.deepEqual(at(7), ['sibling', 'Then list them', 0]);
  assert.deepEqual(at(9), ['sibling', 'Then list them', 2]);
  assert.deepEqual(at(11), ['child', 'Then list them', 0]);
  assert.equal(L.S.branchPlacement(L.def, leaf.id).kind, 'child');
  assert.equal(L.S.branchPlacement(L.def, parent.id, 6).anchor.id, parent.id);
});

test('insertBranch: a scene with children gets the branch as its last child', () => {
  const L = load(SIM);
  const leaf = nodeBy(L, 'Then list them');
  const r = insertBranch({ source: SIM, leafPathKey: leaf.pathKey, pos: 6, title: 'Then save "c"', steps: STEPS });
  assert.equal(r.placement.kind, 'child');
  assert.equal(r.pathKey, 'Empty::Save one note > Then save "c"');
  const added = assertPureInsertion(SIM, r.source);
  assert.match(added, /scene\('Then save "c"', \[\n\s+user\('Save "c"'\),\n\s+call\('save_note', \{"text":"c"\}\),\n\s+stop\(\),\n\s+\]\)/);
  const C = load(r.source);
  const kids = C.S.nodes(C.def).filter((n) => n.parent && n.parent.title === 'Save one note').map((n) => n.title);
  assert.deepEqual(Array.from(kids), ['Then list them', 'Then save another', 'Then save "c"']);
});

test('insertBranch: a leaf with no children argument, and one with an empty children array', () => {
  const L = load(SIM);
  const list = nodeBy(L, 'Then list them');
  const r1 = insertBranch({ source: SIM, leafPathKey: list.pathKey, pos: totalOf(L, list), title: 'And again', steps: STEPS });
  assert.equal(r1.placement.kind, 'child');
  assert.match(assertPureInsertion(SIM, r1.source), /^, \[\n/);
  assert.ok(nodeBy(load(r1.source), 'And again').parent.title === 'Then list them');

  const another = nodeBy(L, 'Then save another');
  const r2 = insertBranch({ source: SIM, leafPathKey: another.pathKey, pos: totalOf(L, another), title: 'Third', steps: STEPS });
  assertPureInsertion(SIM, r2.source);
  assert.equal(nodeBy(load(r2.source), 'Third').parent.title, 'Then save another');

  // A multi-line call spelled AgentSim.scene(...) with a trailing comma after its steps.
  const other = nodeBy(L, 'Starts with a note');
  const r3 = insertBranch({ source: SIM, leafPathKey: other.pathKey, pos: totalOf(L, other), title: 'List again', steps: [{ kind: 'call', tool: 'list_notes' }, { kind: 'stop' }] });
  assertPureInsertion(SIM, r3.source);
  assert.equal(r3.pathKey, 'Other::Starts with a note > List again');
});

test('insertBranch: part-way through a scene the branch is the next sibling and repeats the steps that ran', () => {
  const L = load(SIM);
  const leaf = nodeBy(L, 'Then list them');
  const r = insertBranch({ source: SIM, leafPathKey: leaf.pathKey, pos: 3, title: 'Save something else', steps: [{ kind: 'call', tool: 'save_note', args: { text: 'z' } }, { kind: 'stop' }] });
  assert.deepEqual(r.placement, { kind: 'sibling', anchor: 'Empty::Save one note', anchorTitle: 'Save one note', prefix: 2 });
  assert.equal(r.pathKey, 'Empty::Save something else');
  const added = assertPureInsertion(SIM, r.source);
  assert.match(added, /start\('s1', \{ agent: 'viewer' \}\),\n\s+user\('Save "a" \(with brackets: \] \) \}\)'\),\n\s+call\('save_note', \{"text":"z"\}\)/);
  const C = load(r.source);
  assert.deepEqual(Array.from(C.def.scenes.Empty, (s) => s.title), ['Save one note', 'Save something else']);

  // pos 0: before anything ran, a new root scene of the same world with only the live steps.
  const r0 = insertBranch({ source: SIM, leafPathKey: leaf.pathKey, pos: 0, title: 'From scratch', steps: STEPS });
  assert.equal(r0.pathKey, 'Empty::From scratch');
  assert.deepEqual(Array.from(load(r0.source).def.scenes.Empty, (s) => s.title), ['Save one note', 'From scratch']);
});

test('insertBranch: an action keeps its function source, and unbound step names fall back to AgentSim.steps', () => {
  const src = SIM.replace('const { start, user, call, say, stop, meanwhile, expect } = AgentSim.steps;', 'const { start, call, stop, expect } = AgentSim.steps;\nconst user = AgentSim.steps.user;');
  const L = load(src);
  const leaf = nodeBy(L, 'Then list them');
  const r = insertBranch({ source: src, leafPathKey: leaf.pathKey, pos: totalOf(L, leaf), title: 'Outside world', steps: [{ kind: 'meanwhile', label: 'Someone adds a note' }, { kind: 'call', tool: 'list_notes' }, { kind: 'stop' }] });
  const added = assertPureInsertion(src, r.source);
  assert.match(added, /AgentSim\.steps\.meanwhile\('Someone adds a note', \(w\) => w\.call\('save_note', \{ text: 'from outside' \}\)\)/);
  assert.match(added, /\bcall\('list_notes', \{\}\)/);
  const C = load(r.source);
  const made = nodeBy(C, 'Outside world');
  const ran = C.S.run(C.def, made.id);
  assert.deepEqual(Array.from(ran.state.notes), ['a', 'from outside']);
});

test('insertBranch refuses what it cannot place or verify', () => {
  const L = load(SIM);
  const leaf = nodeBy(L, 'Then list them');
  const refuse = (args, code, re) => assert.throws(() => insertBranch({ source: SIM, leafPathKey: leaf.pathKey, pos: 6, title: 'X', steps: STEPS, ...args }), (e) => e instanceof SaveError && e.code === code && re.test(e.message));
  refuse({ title: 'Then list them' }, 'exists', /already exists/);
  refuse({ title: '  ' }, 'bad-request', /title/);
  refuse({ steps: [] }, 'bad-request', /non-empty/);
  refuse({ steps: [{ kind: 'expect' }] }, 'bad-request', /kind must be one of/);
  refuse({ steps: [{ kind: 'call', tool: 'rm_rf' }] }, 'bad-request', /unknown tool "rm_rf"/);
  refuse({ steps: [{ kind: 'meanwhile', label: 'Nobody' }] }, 'bad-request', /unknown action "Nobody"/);
  refuse({ pos: 99 }, 'bad-request', /past the end/);
  refuse({ pos: -1 }, 'bad-request', /non-negative/);
  refuse({ leafPathKey: 'Empty::Nope' }, 'bad-request', /no scene/);
  refuse({ runOpts: { harness: 'nope' } }, 'bad-request', /unknown harness/);

  // A scene built by a helper has no call site of its own: refuse rather than guess.
  const helper = SIM.replace("scene('Then save another', [", "mk('Then save another', [").replace('const ratio', "const mk = (t, s, c) => scene(t, s, c);\nconst ratio");
  const H = load(helper);
  const n = nodeBy(H, 'Then save another');
  assert.throws(() => insertBranch({ source: helper, leafPathKey: n.pathKey, pos: totalOf(H, n), title: 'Y', steps: STEPS }), (e) => e.code === 'unlocatable' && /built by a helper/.test(e.message));
});

function fixtureDir(src = SIM) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-save-'));
  const simPath = join(dir, 'notes.sim.js');
  writeFileSync(simPath, src, 'utf8');
  return { dir, simPath };
}

test('saveBranch writes atomically, keeps the file mode and runs the check', () => {
  const { dir, simPath } = fixtureDir();
  try {
    chmodSync(simPath, 0o640);
    const ino = statSync(simPath).ino;
    const L = load(SIM);
    const leaf = nodeBy(L, 'Then list them');
    const out = saveBranch({ simPath, expectedSha256: sha256(SIM), leafPathKey: leaf.pathKey, pos: 6, title: 'Saved branch', steps: STEPS });
    const disk = readFileSync(simPath, 'utf8');
    assert.equal(out.saved, true);
    assert.equal(out.simSha256, sha256(disk));
    assert.equal(out.pathKey, 'Empty::Save one note > Saved branch');
    assert.notEqual(statSync(simPath).ino, ino, 'written through a rename, not in place');
    assert.equal(statSync(simPath).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(dir), ['notes.sim.js'], 'no temp file left behind');
    // The branch has no expect yet: the check says so, naming the new scene.
    assert.equal(out.check.passed, false);
    assert.deepEqual(out.check.broken, []);
    assert.deepEqual(out.check.problems, ['leaf "Saved branch" checks no requirement']);
    assert.equal(out.nodeStatus, 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveBranch refuses a stale page and leaves the file alone', () => {
  const { dir, simPath } = fixtureDir();
  try {
    const edited = SIM.replace("'Save one note'", "'Save a note'");
    writeFileSync(simPath, edited, 'utf8');
    const leaf = nodeBy(load(SIM), 'Then list them');
    assert.throws(() => saveBranch({ simPath, expectedSha256: sha256(SIM), leafPathKey: leaf.pathKey, pos: 6, title: 'Z', steps: STEPS }), (e) => e.code === 'stale' && /changed on disk/.test(e.message));
    assert.equal(readFileSync(simPath, 'utf8'), edited);
    assert.throws(() => saveBranch({ simPath, leafPathKey: leaf.pathKey, pos: 6, title: 'Z', steps: STEPS }), (e) => e.code === 'bad-request' && /simSha256/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isLoopback accepts only loopback peers', () => {
  for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopback(a), true, a);
  for (const a of ['192.168.1.20', '10.0.0.1', '::ffff:192.168.1.2', 'fe80::1', '', undefined]) assert.equal(isLoopback(a), false, String(a));
});

test('serve: POST /api/save-branch inserts the branch, reloads and checks; refuses stale, foreign and malformed saves', async () => {
  const { dir, simPath } = fixtureDir();
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  const post = (body, headers = {}) => fetch(`${srv.url}/api/save-branch`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try {
    const html = await (await fetch(`${srv.url}/`)).text();
    assert.ok(html.includes(`window.__REHEARSAL_SIM_SHA256__ = "${sha256(SIM)}"`), 'the live page carries the hash of the sim it runs');
    for (const id of ['saveBranchForm', 'branchTitle', 'saveBranch', 'saveStatus', 'copyBranch']) assert.match(html, new RegExp(`id="${id}"`));
    assert.equal((await fetch(`${srv.url}/favicon.ico`)).status, 204, 'no 404 in the page console for the icon');

    const leaf = nodeBy(load(SIM), 'Then list them');
    const body = { simSha256: sha256(SIM), pathKey: leaf.pathKey, pos: 6, title: 'From the page', steps: STEPS, harness: 'claude-code', selection: {} };

    // Not JSON-typed, cross-origin or without the loaded hash: refused, nothing written.
    let res = await post(JSON.stringify(body), { 'content-type': 'text/plain' });
    assert.equal(res.status, 415);
    res = await post(body, { origin: 'http://evil.example' });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /cross-origin/);
    res = await post({ ...body, simSha256: undefined });
    assert.equal(res.status, 400);
    res = await post('{not json');
    assert.equal(res.status, 400);
    assert.equal(readFileSync(simPath, 'utf8'), SIM);

    // A path in the body is ignored: the endpoint only ever writes the served sim.
    const elsewhere = join(dir, 'elsewhere.sim.js');
    res = await post({ ...body, simPath: elsewhere, path: elsewhere, file: elsewhere }, { origin: srv.url });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.saved, true);
    assert.equal(existsSync(elsewhere), false);
    const disk = readFileSync(simPath, 'utf8');
    assert.match(disk, /scene\('From the page', \[/);
    assert.equal(out.simSha256, sha256(disk));
    assert.equal(out.sim.ok, true);
    assert.equal(out.sim.simSha256, sha256(disk));
    assert.equal(out.sim.simSource, disk);
    assert.equal(out.pathKey, 'Empty::Save one note > From the page');
    assert.equal(out.placement.kind, 'child');
    assert.deepEqual(out.check.problems, ['leaf "From the page" checks no requirement']);
    assert.deepEqual(readdirSync(dir).sort(), ['notes.sim.js']);

    // The page still holds the old hash: a second save from it is stale.
    res = await post({ ...body, title: 'Again' });
    assert.equal(res.status, 409);
    const stale = await res.json();
    assert.equal(stale.code, 'stale');
    assert.equal(readFileSync(simPath, 'utf8'), disk);

    // With the new hash, a duplicate title is refused, a fresh one saved.
    res = await post({ ...body, simSha256: out.simSha256 });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'exists');
    res = await post({ ...body, simSha256: out.simSha256, title: 'Second' });
    assert.equal(res.status, 200);
    const sim = await (await fetch(`${srv.url}/api/sim`)).json();
    assert.match(sim.simSource, /scene\('Second', \[/);
    assert.equal(sim.simSha256, sha256(readFileSync(simPath, 'utf8')));
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the static page keeps the paste-the-source fallback, with the placement in it', () => {
  const page = readFileSync(new URL('../page.html', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../ui.js', import.meta.url), 'utf8');
  assert.match(page, /<form id="saveBranchForm" hidden>/);
  assert.match(page, /id="copyBranch"/);
  assert.match(ui, /\$\('saveBranchForm'\)\.hidden = !isLive/);
  assert.match(ui, /\/\/ add \$\{placementText\(p\)\}/);
});
