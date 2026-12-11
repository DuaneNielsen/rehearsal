// Skills over MCP (io.modelcontextprotocol/skills): the engine's list/get/read/approve model,
// manifest verification and the examples/skills sim.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILLS_SIM = join(ROOT, 'examples/skills/skills.sim.js');
const EXT = 'io.modelcontextprotocol/skills';
const plain = (v) => JSON.parse(JSON.stringify(v));

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-skills-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const CHECKLIST = '# Review checklist\n\nCheck correctness, tests, and compatibility.\n';
const BODY = '---\nname: code-review\ndescription: Review code.\n---\n\nRead references/checklist.md.\n';

// A one-skill sim; `skill` and `mcp` are source text, `steps` the scene steps.
function sim({ skill, mcp = "{ implements: ['A'], versions: ['2026-07-28'] }", steps, noMcp = false }) {
  const src = `const { start, loadSkill, skillsList, skillsGet, skillFile, skillDir, skillApprove, skillEdit, expect, stop } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${noMcp ? '' : `mcp: ${mcp},`}
  worlds: { W: () => ({}) },
  skills: { 'code-review': ${skill || `{ implements: ['A'], summary: 'Review code.', body: ${JSON.stringify(BODY)}, files: { 'references/checklist.md': ${JSON.stringify(CHECKLIST)} } }`} },
  scenes: { W: [AgentSim.scene('leaf', [${steps}, expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  return { S, def, r, events: r.events, last: (type) => [...r.events].reverse().find((e) => e.type === type) };
}

test('sha256 matches node:crypto, including the spec example checklist', () => {
  const { S } = sim({ steps: "start('s', { mcp: { client: 'modern' } })" });
  for (const s of ['', 'abc', CHECKLIST, 'héllo ✓ 日本', 'x'.repeat(1000)]) {
    assert.equal(S.sha256(s), createHash('sha256').update(s, 'utf8').digest('hex'), JSON.stringify(s.slice(0, 12)));
  }
  assert.equal(S.sha256(CHECKLIST), 'dbab2de7bf7db9cc95cb6ce681c3690b26184db39f75b958a0287ca6d9e24e20');
});

test('examples/skills replays: every scene passes, no gaps, under every harness', () => {
  const { S, def } = loadSim(SKILLS_SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
    assert.ok(a.rows.every((r) => r.state === 'holds'), harness);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), SKILLS_SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('discover declares resources and the skills extension; directoryRead only when asked', () => {
  const a = sim({ steps: "start('s', { mcp: { client: 'modern' } })" });
  const caps = plain(a.def.mcp && a.S.serverProtocol(a.def, {}).capabilities);
  assert.deepEqual(caps.resources, {});
  assert.deepEqual(caps.extensions[EXT], {});
  const b = sim({ mcp: "{ implements: ['A'], skillsDirectoryRead: true }", steps: "start('s', { mcp: { client: 'modern' } })" });
  assert.deepEqual(plain(b.S.serverProtocol(b.def, {}).capabilities.extensions[EXT]), { directoryRead: true });
});

test('skills/list: entries carry uri, frontmatter and a manifest with sha256 digest and size; cache fields present', () => {
  const { last } = sim({ mcp: "{ implements: ['A'], ttlMs: 60000, cacheScope: 'private' }", steps: "start('s', { mcp: { client: 'modern' } }), skillsList()" });
  const ev = last('skills-list');
  assert.equal(ev.ok, true);
  assert.equal(ev.ttlMs, 60000);
  assert.equal(ev.cacheScope, 'private');
  const res = plain(ev.wire[1].msg.result);
  assert.equal(res.resultType, 'complete');
  const e = res.skills[0];
  assert.equal(e.uri, 'skill://code-review/SKILL.md');
  assert.deepEqual(e.frontmatter, { name: 'code-review', description: 'Review code.' });
  assert.deepEqual(e.resources.map((r) => r.uri), ['skill://code-review/SKILL.md', 'skill://code-review/references/checklist.md']);
  assert.equal(e.resources[1].digest, `sha256:${createHash('sha256').update(CHECKLIST).digest('hex')}`);
  assert.equal(e.resources[1].size, 65);
  // The request is stamped with the modern _meta.
  assert.equal(ev.wire[0].msg.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  // No file is read on listing.
  assert.ok(ev.wire.every((w) => w.msg.method === undefined || w.msg.method === 'skills/list'));
});

test('the client does not issue skills/* when the server did not declare the extension', () => {
  const { last } = sim({ mcp: "{ implements: ['A'], capabilities: { tools: {} } }", steps: "start('s', { mcp: { client: 'modern' } }), skillsList()" });
  const ev = last('skills-list');
  assert.match(ev.error, /did not declare io\.modelcontextprotocol\/skills/);
  assert.equal(ev.wire, undefined);
});

test('the extension without the resources capability cannot serve files', () => {
  const { last } = sim({ mcp: `{ implements: ['A'], capabilities: { extensions: { '${EXT}': {} } } }`, steps: "start('s', { mcp: { client: 'modern' } }), skillsList()" });
  assert.match(last('skills-list').error, /without the resources capability/);
});

test('loading is on demand: skills/get + resources/read of SKILL.md only; the supporting file is never fetched', () => {
  const { last } = sim({ steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review')" });
  const ev = last('skill');
  assert.equal(ev.loaded, true);
  assert.deepEqual(plain(ev.wire.filter((w) => w.msg.method).map((w) => w.msg.method)), ['skills/get', 'resources/read']);
  assert.ok(ev.wire.every((w) => !w.msg.params || w.msg.params.uri !== 'skill://code-review/references/checklist.md'));
  assert.equal(ev.parts[0].text, BODY);
  assert.equal(ev.parts[0].role, 'system · skill /x:code-review');
});

test('a server that serves different bytes than its manifest is refused', () => {
  const { last } = sim({ steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review'), skillFile('code-review', 'references/checklist.md', { serverBytes: 'tampered' })" });
  const ev = last('skill-file');
  assert.equal(ev.ok, false);
  assert.equal(ev.rejected, 'verification');
  assert.match(ev.warn, /size 8 does not match/);
  assert.deepEqual(plain(ev.parts), []);
  // Same size, different bytes: caught by the digest.
  const same = sim({ steps: `start('s', { mcp: { client: 'modern' } }), loadSkill('code-review'), skillFile('code-review', 'references/checklist.md', { serverBytes: ${JSON.stringify(CHECKLIST.replace('Check', 'Czech'))} })` });
  assert.match(same.last('skill-file').warn, /digest sha256:/);
});

test('approval binds to the manifest: a changed, added or removed file revokes it', () => {
  for (const edit of [
    "skillEdit('code-review', 'references/checklist.md', 'changed\\n')",
    "skillEdit('code-review', 'references/new.md', 'added\\n')",
    "skillEdit('code-review', 'references/checklist.md', null)",
  ]) {
    // The host notices when it refreshes the entry (skills/get, or a failed verification).
    const { last } = sim({ steps: `start('s', { mcp: { client: 'modern' } }), skillsList(), skillApprove('code-review'), ${edit}, skillsGet('code-review'), loadSkill('code-review', { approval: 'required' })` });
    assert.equal(last('skills-get').revoked, true, edit);
    const ev = last('skill');
    assert.equal(ev.loaded, false, edit);
    assert.deepEqual(plain(ev.parts), [], edit);
  }
});

test('an approval persists while the manifest is unchanged', () => {
  const { last } = sim({ steps: "start('s', { mcp: { client: 'modern' } }), skillsList(), skillApprove('code-review'), loadSkill('code-review', { approval: 'required' })" });
  const ev = last('skill');
  assert.equal(ev.loaded, true);
  assert.equal(ev.approval, 'bound');
});

test('approval: required refuses a skill nobody approved', () => {
  const { last } = sim({ steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review', { approval: 'required' })" });
  const ev = last('skill');
  assert.equal(ev.loaded, false);
  assert.match(ev.warn, /needs an approval bound to its manifest/);
});

test('a dynamic skill has no manifest: approval is not persisted and content is not digest-verified', () => {
  const dyn = `{ implements: ['A'], summary: 'Review code.', body: ${JSON.stringify(BODY)}, dynamic: true }`;
  const { last, events } = sim({ skill: dyn, steps: "start('s', { mcp: { client: 'modern' } }), skillsList(), skillApprove('code-review'), loadSkill('code-review')" });
  assert.equal(plain(last('skills-list').wire[1].msg.result.skills[0].resources), 'dynamic');
  const ap = events.find((e) => e.type === 'skill-approval');
  assert.equal(ap.bound, false);
  assert.match(ap.warn, /does not cover future content/);
  const ev = last('skill');
  assert.equal(ev.loaded, true);
  assert.equal(ev.verified, false);
  assert.match(ev.warn, /Dynamic skill/);
});

test('SKILL.md frontmatter that disagrees with the entry is refused', () => {
  const bad = `{ implements: ['A'], summary: 'Review code.', body: ${JSON.stringify('---\nname: code-review\ndescription: Something else.\n---\n\nbody\n')}, files: {} }`;
  const { last } = sim({ skill: bad, steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review')" });
  const ev = last('skill');
  assert.equal(ev.loaded, false);
  assert.match(ev.warn, /frontmatter disagrees with the entry \(description\)/);
  const none = sim({ skill: `{ implements: ['A'], summary: 's', body: 'no frontmatter', files: {} }`, steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review')" });
  assert.match(none.last('skill').warn, /no YAML frontmatter/);
});

test('resources/directory/read is not called unless directoryRead is declared', () => {
  const off = sim({ steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review'), skillDir('code-review', 'references')" });
  const ev = off.last('skill-dir');
  assert.equal(ev.rejected, 'not-declared');
  assert.equal(ev.wire, undefined);
  const on = sim({ mcp: "{ implements: ['A'], skillsDirectoryRead: true }", steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review'), skillDir('code-review'), skillDir('code-review', 'references')" });
  const dirs = on.events.filter((e) => e.type === 'skill-dir');
  assert.deepEqual(plain(dirs[0].entries).sort(), ['SKILL.md', 'references']);
  assert.deepEqual(plain(dirs[1].entries), ['checklist.md']);
});

test('pagination follows nextCursor; a manifest is never split across pages', () => {
  const skills = ['a', 'b', 'c'].map((n) => `'${n}': { implements: ['A'], summary: '${n}', body: ${JSON.stringify(`---\nname: ${n}\ndescription: ${n}\n---\n`)}, files: { 'x.md': 'x' } }`).join(', ');
  const src = `const { start, skillsList, expect, stop } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, mcp: { implements: ['A'], skillsPageSize: 2 },
  worlds: { W: () => ({}) }, skills: { ${skills} },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { mcp: { client: 'modern' } }), skillsList(), expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `pg${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const ev = S.run(def, S.nodes(def)[0].id).events.find((e) => e.type === 'skills-list');
  assert.equal(ev.pages, 2);
  assert.equal(ev.skills.length, 3);
  const results = ev.wire.filter((w) => w.msg.result).map((w) => plain(w.msg.result));
  assert.equal(results[0].nextCursor, 'page:2');
  assert.equal(results[1].nextCursor, undefined);
  assert.ok(results[0].skills.every((s) => s.resources.length === 2));
});

test('an unlisted skill loads by URI; an unknown URI is -32602 and loading stops', () => {
  const un = `{ implements: ['A'], summary: 's', unlisted: true, body: ${JSON.stringify(BODY)} }`;
  const a = sim({ skill: un, steps: "start('s', { mcp: { client: 'modern' } }), skillsList(), loadSkill('skill://code-review/SKILL.md')" });
  assert.equal(a.last('skills-list').skills.length, 0);
  assert.equal(a.last('skill').loaded, true);
  const b = sim({ steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('skill://nope/SKILL.md')" });
  const ev = b.last('skill');
  assert.match(ev.error, /-32602/);
  assert.equal(plain(ev.wire[1].msg.error.code), -32602);
  assert.deepEqual(plain(ev.parts), []);
});

test('a plain skill (no manifest fields, no protocol) still injects its body directly', () => {
  const plainSkill = "{ implements: ['A'], summary: 's', body: 'just a body' }";
  const { last } = sim({ noMcp: true, skill: plainSkill, steps: "start('s'), AgentSim.steps.loadSkill('code-review')" });
  const ev = last('skill');
  assert.equal(ev.parts[0].text, 'just a body');
  assert.equal(ev.wire, undefined);
});

test('apiSpec lists each skill with its uri and manifest; unlisted skills are marked and absent from the catalog', () => {
  const { S, def } = loadSim(SKILLS_SIM);
  const spec = S.apiSpec(def);
  const cr = spec.skills.find((k) => k.name === 'code-review');
  assert.equal(cr.uri, 'skill://code-review/SKILL.md');
  assert.deepEqual(plain(cr.resources.map((r) => r.path)), ['SKILL.md', 'references/checklist.md']);
  assert.ok(cr.scenes.length >= 4);
  assert.equal(spec.skills.find((k) => k.name === 'release-notes').unlisted, true);
  const tools = S.run(def, S.nodes(def)[0].id).events.find((e) => e.type === 'tools');
  const catalog = tools.parts.find((p) => p.role.includes('skill catalog')).text;
  assert.ok(!catalog.includes('release-notes'));
});

test('the Claude Code SKILLS flag stays partial and other harnesses stay unverified', () => {
  const { S } = sim({ steps: "start('s', { mcp: { client: 'modern' } })" });
  const status = (h) => S.supportMatrix(h, { mode: 'interactive', version: '2.1.400' }).find((r) => r.feature === 'SKILLS').status;
  assert.equal(status('claude-code'), 'partial');
  for (const h of ['codex', 'gemini-cli', 'antigravity', 'copilot']) assert.notEqual(status(h), 'yes', h);
});

// Wave 2b: skills need the resources capability, but a sim that also has resources keeps their
// listChanged/subscribe flags, and its own resources/read path still serves them.
test('skills next to wave 2a resources: one merged resources capability, both read paths work', () => {
  const src = `const { start, loadSkill, readResource, expect, stop } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' }, mcp: { versions: ['2026-07-28'] },
  resourcesConfig: { listChanged: true, subscribe: true },
  resources: { r: { implements: ['A'], uri: 'x://r', name: 'r', text: 'body' } },
  worlds: { W: () => ({}) },
  skills: { 'code-review': { implements: ['A'], summary: 'Review code.', body: ${JSON.stringify(BODY)} } },
  scenes: { W: [AgentSim.scene('leaf', [start('s', { mcp: { client: 'modern' } }), loadSkill('code-review'), readResource('x://r'), expect('A', 'ok', () => true), stop()])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  assert.deepEqual(plain(S.serverProtocol(def).capabilities.resources), { listChanged: true, subscribe: true });
  assert.ok(S.serverProtocol(def).capabilities.extensions[EXT]);
  const r = S.run(def, S.nodes(def)[0].id);
  assert.equal(r.events.find((e) => e.type === 'skill').loaded, true);
  assert.equal(r.events.find((e) => e.type === 'resource').ok, true);
  assert.equal(S.apiSpec(def).capabilities.resources, true);
});

// ---- delivery: 'plugin' (#11007): a skill the harness loads from plugin files ----------------

const PRINT = { harness: 'claude-code', mode: 'print', version: '2.1.331' };
const PLUGIN_SKILL = "{ implements: ['A'], delivery: 'plugin', summary: 'Drive.', body: 'Drive the plan.' }";
const replay = (p, opts) => p.S.run(p.def, p.S.nodes(p.def)[0].id, undefined, undefined, opts).events;

test("delivery 'plugin' loads without the MCP Skills support row, its warning or its wire", () => {
  const mcpSkill = sim({ steps: "start('s'), loadSkill('code-review')" });
  const mcpEv = replay(mcpSkill, PRINT).find((e) => e.type === 'skill');
  assert.match(mcpEv.warn, /Skills over MCP/, 'control: an MCP skill under claude -p warns');
  const p = sim({ skill: PLUGIN_SKILL, steps: "start('s'), loadSkill('code-review')" });
  const ev = replay(p, PRINT).find((e) => e.type === 'skill');
  assert.equal(ev.warn, undefined);
  assert.equal(ev.wire, undefined);
  assert.equal(ev.summary, 'Drive.');
  assert.equal(ev.parts[0].text, 'Drive the plan.');
  assert.deepEqual(plain(ev.reqs), ['A']);
});

test('a protocol sim with only plugin skills declares no skills extension, and skills/list does not serve them', () => {
  const p = sim({ skill: PLUGIN_SKILL, steps: "start('s', { mcp: { client: 'modern' } }), skillsList()" });
  const caps = plain(p.S.serverProtocol(p.def, {}).capabilities);
  assert.equal((caps.extensions || {})[EXT], undefined);
  assert.equal(p.last('skills-list').skills, undefined);
});

test('a protocol sim loads a plugin skill by injection, not through skills/get', () => {
  const p = sim({ skill: PLUGIN_SKILL, steps: "start('s', { mcp: { client: 'modern' } }), loadSkill('code-review')" });
  const ev = p.last('skill');
  assert.equal(ev.wire, undefined);
  assert.equal(ev.error, undefined);
  assert.equal(ev.parts[0].text, 'Drive the plan.');
});

test('the discovery catalog still lists a plugin skill; apiSpec has no MCP skills warning for it', () => {
  const p = sim({ skill: PLUGIN_SKILL, steps: "start('s')" });
  assert.match(p.last('tools').parts.map((x) => x.text).join('\n'), /code-review — Drive\./);
  const k = plain(p.S.apiSpec(p.def, PRINT)).skills[0];
  assert.deepEqual(k.warnings, []);
  assert.deepEqual(k.unsupportedHarnesses, []);
});
