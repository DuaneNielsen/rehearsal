#!/usr/bin/env node
// rehearsal ls [dir] | rehearsal show <page link | sim.js> [scene]: find a sim, and read one scene of it.
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSim, readReview } from './build.mjs';
import { resultsText } from './results.mjs';
import { sceneKey } from './runner.mjs';
import { recent, running, simById } from './sims.mjs';

const fail = (message) => { console.error(message); process.exit(1); };
const short = (value, max = 160) => { const s = typeof value === 'string' ? value : JSON.stringify(value); return s && s.length > max ? `${s.slice(0, max - 1)}…` : s; };

function ls(dir) {
  if (dir) {
    const found = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sim.js')).sort() : fail(`no such folder: ${dir}`);
    console.log(found.length ? found.map((f) => join(resolve(dir), f)).join('\n') : `no *.sim.js in ${resolve(dir)}`);
    return;
  }
  const up = running();
  console.log(up.length ? `Being served:\n${up.map((s) => `  ${s.url}  ${s.path}`).join('\n')}` : 'No server is up.');
  const known = recent();
  console.log(known.length ? `\nRecently served:\n${known.map((s) => `  ${s.name}\n    ${s.path}`).join('\n')}` : '\nNo sim has been served yet. "rehearsal ls <folder>" lists the sims in a folder.');
}

// #test/<key>[/<run>[/<place>]] is a test, one run of it, or one place in that run where it left the script.
function atHash(hash, scene) {
  const [, tab, test, run, spot] = hash.match(/^#(\w+)(?:\/([0-9a-f]+))?(?:\/([\w-]+))?(?:\/(c?\d+))?/) || [];
  return tab === 'test' && test ? { scene: test, run, spot, place: /^\d+$/.test(spot) ? Number(spot) : undefined } : { scene: scene || null };
}

// What the page's copy button gives: the sim by name, then the place in it.
function fromRef(ref) {
  const [id, hash] = ref.split(/(?=#)/);
  const sim = simById(id);
  if (!sim) fail(`this machine does not know the sim "${id}"; "rehearsal ls" lists the ones it does`);
  return { path: sim.path, ...atHash(hash, null) };
}

// A page link names its sim in ?sim= and its place in ?scene= or #test/<key>. A link without ?sim= asks the server.
async function fromLink(link) {
  const url = new URL(link);
  let id = url.searchParams.get('sim');
  if (!id) {
    try { id = (await (await fetch(new URL('/api/sim', url))).json()).simId; } catch { fail(`nothing answers at ${url.origin}, and the link does not name its sim`); }
  }
  const sim = simById(id);
  if (!sim) fail(`this machine does not know the sim "${id}"; "rehearsal ls" lists the ones it does`);
  return { path: sim.path, ...atHash(url.hash, url.searchParams.get('scene')) };
}

const STATUS = { approved: 'approved', needs_change: 'needs a change', question: 'has a question', answered: 'question answered' };

function transcript(S, def, node) {
  const out = [];
  for (const ev of S.run(def, node.id).events) {
    if (ev.type === 'scene') out.push('', `-- ${ev.title}`);
    else if (ev.type === 'user') out.push(`> ${ev.text}`);
    else if (ev.type === 'say') out.push(`● ${ev.text}`);
    else if (ev.type === 'tool') out.push(`  ${ev.tool}(${short(ev.args || {})})${ev.error ? '  ERROR' : ''}`);
    else if (ev.type === 'expect') out.push(`  ${ev.pass ? 'PASS' : 'FAIL'} ${ev.req}: ${ev.label}`);
    else if (ev.type === 'note') out.push(`  # ${ev.text}`);
  }
  return out.join('\n').trim();
}

async function show(target, wanted) {
  if (!target) fail('usage: rehearsal show <page link | sim.js> [scene]');
  const at = /^https?:\/\//.test(target) ? await fromLink(target) : /^[\w.-]+-[0-9a-f]{6}#/.test(target) ? fromRef(target) : { path: resolve(target), scene: wanted };
  if (!existsSync(at.path)) fail(`no such sim: ${at.path}`);
  const loaded = loadSim(at.path);
  const { S, def } = loaded;
  const nodes = S.nodes(def);
  console.log(`${def.name}\n${at.path}`);
  if (!at.scene) {
    console.log(`\nScenes (give one to "rehearsal show"):\n${nodes.map((n) => `  ${sceneKey(n.pathKey)}  ${n.pathKey}`).join('\n')}`);
    return;
  }
  const node = nodes.find((n) => [sceneKey(n.pathKey), n.pathKey, n.id, n.title].includes(at.scene)) || fail(`no scene "${at.scene}" in this sim`);
  if (at.run) { console.log(`\n${await resultsText(at.path, loaded, { scene: node.pathKey, run: at.run, place: at.place })}`); return; }
  console.log(`\nScene ${sceneKey(node.pathKey)}: ${node.pathKey}\n\n## As scripted\n\n${transcript(S, def, node)}`);
  const review = (readReview(at.path).paths || {})[node.pathKey];
  console.log('\n## Review\n');
  console.log(review ? [STATUS[review.status] || review.status, review.note && `note: ${review.note}`, review.answer && `answer: ${review.answer}`].filter(Boolean).join('\n') : 'not reviewed');
  if (node.leaf) console.log(`\n## Test runs\n\n${await resultsText(at.path, loaded, { scene: node.pathKey })}`);
}

// A note on the owner's page, with a button there that goes to the place.
async function point(target, note) {
  if (!target || !note) fail('usage: rehearsal point <page link | reference> "<note>" [step]');
  const at = /^https?:\/\//.test(target) ? await fromLink(target) : /^[\w.-]+-[0-9a-f]{6}#/.test(target) ? fromRef(target) : fail('point needs a page link, or a reference like the copy button gives');
  const loaded = loadSim(at.path);
  const nodes = loaded.S.nodes(loaded.def);
  const node = at.scene && (nodes.find((n) => [sceneKey(n.pathKey), n.pathKey].includes(at.scene)) || fail(`no scene "${at.scene}" in this sim`));
  if (at.run) await resultsText(at.path, loaded, { scene: node.pathKey, run: at.run, place: at.place }); // refused here if there is no such run or place
  const server = running().find((s) => s.path === at.path) || fail(`no server is showing ${at.path}; "rehearsal serve" it first`);
  const step = process.argv[5];
  const res = await fetch(new URL('/api/point', server.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note, scene: node ? sceneKey(node.pathKey) : undefined, run: at.run, spot: at.spot, step }) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) fail(out.error || `the server answered ${res.status}; it may need restarting`);
  console.log(out.pages ? `Posted to ${server.url}.` : `Posted to ${server.url}; no page is open on it yet.`);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === 'ls') ls(args[0]);
  else if (command === 'point') await point(args[0], args[1]);
  else await show(args[0], args.slice(1).join(' ') || null);
} catch (err) { fail(err.message); }
