// rehearsal spec: writes a reviewed sim as a folder of Markdown and JSON that tests can be built from.
//
//   README.md                  requirements, invariants, counts and gaps
//   tools/<tool>.md, .json     the tool's contract and every call to it, as unit cases
//   scenarios/<world>.md       each scene: user turns, tool calls, checks and branches
//   fixtures/<world>.json      the starting state of each world
//   spec.json                  the list of generated files
//
// The sim stays the source: the folder is generated, never edited, and --check fails when it differs.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { cleanApiSpec } from './api-spec.mjs';

const MANIFEST = 'spec.json';
const cell = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-';
const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const pretty = (v) => JSON.stringify(v, null, 2);
const fence = (text) => {
  const ticks = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return [ticks + 'json', text, ticks];
};
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'unnamed';

// One file name per key, with a number added when two keys shorten to the same name.
function fileNames(keys) {
  const used = new Set();
  return new Map(keys.map((k) => {
    let name = slug(k);
    for (let i = 2; used.has(name); i++) name = slug(k) + '-' + i;
    used.add(name);
    return [k, name];
  }));
}

// The changes that turn one state into another, in JSON Patch form (RFC 6902 op, path and value),
// plus "was", the old value, for the reader. Array removals run from the end so the paths stay valid.
export function stateChanges(before, after, path = '') {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const both = before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after);
  if (!both) return [{ op: 'replace', path, value: after, was: before }];
  const at = (k) => path + '/' + String(k).replace(/~/g, '~0').replace(/\//g, '~1');
  const had = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const out = [];
  for (const k of Object.keys(before)) if (had(after, k)) out.push(...stateChanges(before[k], after[k], at(k)));
  for (const k of Object.keys(before).reverse()) if (!had(after, k)) out.push({ op: 'remove', path: at(k), was: before[k] });
  for (const k of Object.keys(after)) if (!had(before, k)) out.push({ op: 'add', path: at(k), value: after[k] });
  return out;
}

// approved: signed off as it plays now. changed: approved, but it plays differently since.
function reviewOf(rec, hash) {
  if (!rec || !rec.status) return 'not reviewed';
  if (rec.status !== 'approved') return rec.status.replace(/_/g, ' ');
  return rec.traceHash === hash ? 'approved' : 'changed since approval';
}

function collect(def, S, review) {
  const a = S.analyze(def);
  const paths = (review && review.paths) || {};
  const scenes = S.nodes(def).map((n) => {
    const full = S.run(def, n.id);
    const own = full.events.filter((e) => e.step >= full.ownFrom);
    const base = plain(S.run(def, n.id, 0).state);
    const seen = {};
    const cases = own.filter((e) => e.type === 'tool').map((e) => {
      const pre = S.run(def, n.id, e.step);
      const before = plain(pre.state);
      const after = plain(S.run(def, n.id, e.step + 1).state);
      seen[e.tool] = (seen[e.tool] || 0) + 1;
      const shared = own.filter((x) => x.type === 'tool' && x.step === e.step).length > 1;
      return {
        id: e.tool + '-' + createHash('sha256').update(n.pathKey).digest('hex').slice(0, 8) + '-' + seen[e.tool],
        scene: n.pathKey,
        tool: e.tool,
        session: plain(pre.session),
        ...(e.principal === undefined ? {} : { principal: plain(e.principal) }),
        now: pre.clock,
        setup: stateChanges(base, before),
        args: plain(e.args),
        ...(e.error ? { error: plain(e.error) } : { result: plain(e.result) }),
        ...(e.asyncTask ? { async: true } : {}),
        changes: stateChanges(before, after),
        ...(shared ? { changesShared: true } : {}),
        requirements: e.reqs || [],
      };
    });
    return { n, own, cases, base, review: reviewOf(paths[n.pathKey], a.hashes[n.id]) };
  });
  for (const s of scenes) for (const c of s.cases) c.review = s.review;
  return { a, scenes };
}

function toolDoc(name, tool, cases, fixture) {
  const out = ['# ' + name, '', oneLine(tool.doc) || 'No description.', ''];
  if ((tool.implements || []).length) out.push('Implements: ' + tool.implements.join(', '), '');
  out.push('## Input', '');
  if (tool.inputSchema) out.push(...fence(pretty(plain(tool.inputSchema))));
  else out.push('The sim declares no input schema for this tool.', ...(tool.example ? ['', 'Example:', '', ...fence(pretty(plain(tool.example)))] : []));
  out.push('', '## Cases (' + cases.length + ')', '');
  if (!cases.length) out.push('No scene calls this tool, so nothing here tests it.', '');
  for (const c of cases) {
    out.push('### ' + c.id, '', 'Scene: ' + oneLine(c.scene), '');
    out.push('- Review: ' + c.review);
    out.push('- Starts from: [' + c.world + '](../fixtures/' + fixture.get(c.world) + '.json)' + (c.setup.length ? ', then the changes below' : ''));
    const who = c.principal === undefined ? '' : c.principal === null ? ', not signed in' : ', signed in as ' + (typeof c.principal === 'string' ? c.principal : JSON.stringify(c.principal));
    out.push('- Caller: session ' + (c.session ?? 'none') + who);
    out.push('- Time: ' + c.now);
    if (c.requirements.length) out.push('- Covers: ' + c.requirements.join(', '));
    out.push('');
    if (c.setup.length) out.push('State before, as changes to the fixture:', '', ...fence(pretty(c.setup)), '');
    out.push('Call:', '', ...fence(pretty(c.args)), '');
    if (c.error !== undefined) out.push('Refused with:', '', ...fence(pretty(c.error)), '');
    else out.push(c.async ? 'Returns at once (the work finishes later):' : 'Returns:', '', ...fence(pretty(c.result)), '');
    if (c.changesShared) out.push('This step made more than one call; the changes below are for all of them.', '');
    if (c.changes.length) out.push('Changes:', '', ...fence(pretty(c.changes)), '');
    else out.push('Changes: none.', '');
  }
  return out.join('\n').trimEnd() + '\n';
}

function stepLines(s, toolFile) {
  let call = 0;
  const lines = [];
  for (const e of s.own) {
    if (e.type === 'user') lines.push('User: ' + oneLine(e.text));
    else if (e.type === 'tool') {
      const c = s.cases[call++];
      lines.push('Tool: [' + e.tool + '](../tools/' + toolFile.get(e.tool) + '.md) ' + (e.error ? 'is refused' : 'succeeds') + (c.changes.length ? ' and changes state' : '') + ' (case ' + c.id + ')');
    } else if (e.type === 'expect') lines.push('Check: ' + oneLine(e.label) + ' (' + e.req + ')' + (e.pass ? '' : ' FAILS'));
    else if (e.type === 'say') lines.push('Agent: ' + oneLine(e.text));
    else if (e.type === 'world') lines.push('Meanwhile: ' + oneLine(e.label));
    else if (e.type === 'worker') {
      const did = { start: 'starts', message: 'gets a message', report: 'reports: ' + oneLine(e.text || ''), lost: 'is gone', call: 'calls ' + e.tool + (e.error ? ', refused: ' + oneLine(e.error) : '') };
      lines.push('Worker ' + e.worker + ': ' + did[e.what]);
    }
    else if (e.type === 'rest') lines.push('REST: ' + e.endpoint + ' returns ' + e.status);
    else if (e.type === 'auth') lines.push('Sign-in: ' + (e.status || 'done'));
    else if (e.type === 'skill') lines.push('Skill: ' + e.skill);
    else if (e.type === 'push') lines.push('Event: ' + oneLine(e.event) + (e.wakes ? ' wakes the agent' : ' is ignored'));
  }
  return lines.map((l, i) => i + 1 + '. ' + l);
}

function worldDoc(world, scenes, role, fixture, toolFile) {
  const out = ['# ' + world, '', 'Starts from [the world\'s fixture](../fixtures/' + fixture.get(world) + '.json).', ''];
  out.push('Agent wording is an example. Test the calls, the final state and the checks, not the exact words.', '');
  for (const s of scenes) {
    out.push('#'.repeat(Math.min(6, s.n.depth + 2)) + ' ' + oneLine(s.n.title), '');
    out.push('- Review: ' + s.review);
    if (role.has(s.n.pathKey)) out.push('- Path: ' + role.get(s.n.pathKey));
    if (s.n.parent) out.push('- Continues from: ' + oneLine(s.n.parent.title));
    const kids = s.n.src.children.map((k) => oneLine(k.title));
    if (kids.length) out.push('- ' + (kids.length > 1 ? 'Branches into: ' : 'Continues with: ') + kids.join('; '));
    out.push('', ...stepLines(s, toolFile), '');
  }
  return out.join('\n').trimEnd() + '\n';
}

// Which scenes the sim declares as happy or error paths, by path key.
function pathRoles(def, scenes) {
  const find = (ref) => scenes.filter((s) => s.n.pathKey === ref || s.n.title === ref);
  const role = new Map();
  for (const p of def.reviewPaths || []) {
    for (const [ref, kind] of [[p.happy, 'happy'], ...(p.errors || []).map((e) => [e, 'error'])]) {
      const hit = find(ref);
      if (hit.length === 1) role.set(hit[0].n.pathKey, kind + ' path of "' + oneLine(p.title) + '"');
    }
  }
  return role;
}

// The whole folder as { relative path: text }. Same sim and review in, same text out.
export function specFiles(def, S, review) {
  const { a, scenes } = collect(def, S, review);
  const tools = Object.keys(def.tools || {});
  const worlds = [...new Set(scenes.map((s) => s.n.world))];
  const fixture = fileNames(worlds);
  const toolFile = fileNames(tools);
  const cases = scenes.flatMap((s) => s.cases.map((c) => ({ ...c, world: s.n.world })));
  const role = pathRoles(def, scenes);
  const files = {};
  for (const w of worlds) {
    const own = scenes.filter((s) => s.n.world === w);
    files['fixtures/' + fixture.get(w) + '.json'] = pretty(own[0].base) + '\n';
    files['scenarios/' + fixture.get(w) + '.md'] = worldDoc(w, own, role, fixture, toolFile);
  }
  for (const t of tools) {
    const mine = cases.filter((c) => c.tool === t);
    files['tools/' + toolFile.get(t) + '.md'] = toolDoc(t, def.tools[t], mine, fixture);
    files['tools/' + toolFile.get(t) + '.json'] = pretty({
      tool: t,
      cases: mine.map(({ tool, world, ...c }) => ({ ...c, world, fixture: 'fixtures/' + fixture.get(world) + '.json' })),
    }) + '\n';
  }

  const count = (list, r) => list.filter((x) => x.review === r).length;
  const states = ['approved', 'changed since approval', 'needs change', 'not reviewed'];
  for (const s of scenes) if (!states.includes(s.review)) states.push(s.review);
  const untested = tools.filter((t) => !cases.some((c) => c.tool === t));
  const pending = tools.filter((t) => !untested.includes(t) && !cases.some((c) => c.tool === t && c.review === 'approved'));
  const rest = scenes.reduce((n, s) => n + s.own.filter((e) => e.type === 'rest').length, 0);
  const gaps = [];
  if (untested.length) gaps.push('No scene calls these tools: ' + untested.join(', ') + '.');
  if (pending.length) gaps.push('These tools are only called in scenes that are not approved: ' + pending.join(', ') + '.');
  const loose = tools.filter((t) => !def.tools[t].inputSchema);
  if (loose.length) gaps.push('These tools declare no input schema: ' + loose.join(', ') + '.');
  if (!role.size) gaps.push('The sim declares no reviewPaths, so no scene is marked as a happy path.');
  if (rest) gaps.push(rest + ' REST call(s) appear in the scenarios but have no unit case.');
  gaps.push(...a.problems.map(oneLine));

  const readme = ['# ' + oneLine(def.name || 'Sim') + ' specification', '',
    'Generated by ' + '`rehearsal spec`' + ' from the sim. Do not edit it: change the sim and generate it again.', ''];
  if (def.intent) {
    const intent = typeof def.intent === 'string' ? def.intent : def.intent.summary;
    if (intent) readme.push(oneLine(intent), '');
  }
  readme.push('Only cases and scenes marked ' + '**approved**' + ' are agreed behaviour. Treat the rest as drafts.', '',
    '| review | scenes | unit cases |', '| --- | --- | --- |',
    ...states.map((r) => '| ' + r + ' | ' + count(scenes, r) + ' | ' + count(cases, r) + ' |'), '',
    '## How to run a unit case', '',
    'Each ' + '`tools/<tool>.json`' + ' lists the same cases as its Markdown file.', '',
    '1. Load the case\'s ' + '`fixture`' + ', then apply ' + '`setup`' + ' (JSON Patch; ignore ' + '`was`' + ').',
    '2. Set the clock to ' + '`now`' + ' and call the tool with ' + '`args`' + ' in session ' + '`session`' + ', signed in as ' + '`principal`' + ' when the case has one.',
    '3. Compare the reply with ' + '`result`' + ' or ' + '`error`' + ', and the state with ' + '`changes`' + '.', '',
    '## Scenarios', '', ...worlds.map((w) => '- [' + oneLine(w) + '](scenarios/' + fixture.get(w) + '.md)'), '',
    '## Tools', '', '| tool | cases | approved |', '| --- | --- | --- |',
    ...tools.map((t) => {
      const mine = cases.filter((c) => c.tool === t);
      return '| [' + cell(t) + '](tools/' + toolFile.get(t) + '.md) | ' + mine.length + ' | ' + count(mine, 'approved') + ' |';
    }), '',
    '## Requirements', '', ...a.rows.map((r) => '- **' + r.id + '** (' + r.state + '): ' + oneLine(r.text)), '',
    '## Invariants', '');
  const inv = cleanApiSpec(def, S).invariants || [];
  readme.push(...(inv.length ? inv.map((i) => '- **' + i.tests + '**: ' + oneLine(i.label)) : ['- none']), '',
    '## Gaps', '', ...(gaps.length ? gaps.map((g) => '- ' + g) : ['- none']));
  files['README.md'] = readme.join('\n') + '\n';
  const list = [...Object.keys(files), MANIFEST].sort();
  files[MANIFEST] = pretty({ formatVersion: 1, name: def.name, files: list }) + '\n';
  return files;
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'));
}

const generated = (dir) => {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
    return m.formatVersion === 1 && Array.isArray(m.files) ? m.files : null;
  } catch {
    return null;
  }
};

// Writes the folder and removes files an earlier run generated that no longer belong.
export function writeSpec(dir, files) {
  if (existsSync(dir) && readdirSync(dir).length && !generated(dir)) throw new Error(dir + ' has files that rehearsal spec did not write; choose an empty folder');
  for (const f of existsSync(dir) ? filesUnder(dir) : []) if (generated(dir).includes(f) && f !== MANIFEST && !(f in files)) rmSync(join(dir, f));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
}

// What differs between the folder and a fresh run: [] when they match.
export function specDrift(dir, files) {
  const have = existsSync(dir) ? filesUnder(dir) : [];
  const out = [];
  for (const f of Object.keys(files).sort()) {
    if (!have.includes(f)) out.push('missing: ' + f);
    else if (readFileSync(join(dir, f), 'utf8') !== files[f]) out.push('different: ' + f);
  }
  for (const f of have.sort()) if (!(f in files)) out.push('not generated: ' + f);
  return out;
}
