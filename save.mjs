// Save a live branch (the steps a viewer added on the page) back into the sim file as a scene.
//
// The scene the branch hangs off is located in the source by its call site: the sim is loaded
// once with AgentSim.scene wrapped, so every scene object carries the offset of its own
// `scene(` call. A small JavaScript scanner (strings, templates, comments, regex literals,
// brackets) then finds that call's arguments and the new scene is spliced in as text. The
// candidate source is loaded again and replayed before anything is written: it must hold every
// old scene, plus the new one at the expected path, replaying exactly what the live branch did.
import { chmodSync, readFileSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import vm from 'node:vm';
import { loadSimSource, sha256 } from './build.mjs';

export class SaveError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // bad-request | stale | exists | unlocatable | unverified
  }
}

// ---- scanner -----------------------------------------------------------------------------

const OPEN = { '(': ')', '[': ']', '{': '}' };
const KEYWORDS_BEFORE_EXPR = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);
const isIdent = (c) => /[A-Za-z0-9_$]/.test(c);
const isSpace = (c) => /\s/.test(c);

// Skips whitespace and comments from i; returns the next significant index.
export function skipTrivia(src, i) {
  for (;;) {
    while (i < src.length && isSpace(src[i])) i++;
    if (src.startsWith('//', i)) {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl + 1;
    } else if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new SaveError('unlocatable', 'unterminated comment');
      i = end + 2;
    } else return i;
  }
}

function skipString(src, i) {
  const q = src[i];
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === q) return i + 1;
    if (src[i] === '\n') break;
  }
  throw new SaveError('unlocatable', 'unterminated string');
}

function skipTemplate(src, i) {
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === '`') return i + 1;
    if (src[i] === '$' && src[i + 1] === '{') i = scanBalanced(src, i + 1).close;
  }
  throw new SaveError('unlocatable', 'unterminated template literal');
}

function skipRegex(src, i) {
  let inClass = false;
  for (i++; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (c === '\n') break;
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') inClass = true;
    else if (c === '/') {
      i++;
      while (i < src.length && isIdent(src[i])) i++;
      return i;
    }
  }
  throw new SaveError('unlocatable', 'unterminated regular expression');
}

// A `/` starts a regex literal unless the previous token ends an expression.
function regexAllowed(prev) {
  if (!prev) return true;
  if (prev.type === 'punct') return !/[)\]}]/.test(prev.text);
  if (prev.type === 'word') return KEYWORDS_BEFORE_EXPR.has(prev.text);
  return false; // after a string, number or regex
}

// src[open] is ( [ or {. Returns { open, close, commas } with commas at depth 1, close the
// index of the matching bracket.
export function scanBalanced(src, open) {
  const want = OPEN[src[open]];
  if (!want) throw new SaveError('unlocatable', `expected a bracket at offset ${open}`);
  const stack = [want];
  const commas = [];
  let prev = { type: 'punct', text: src[open] };
  let i = open + 1;
  while (i < src.length) {
    i = skipTrivia(src, i);
    if (i >= src.length) break;
    const c = src[i];
    if (c === '"' || c === "'") { i = skipString(src, i); prev = { type: 'str' }; continue; }
    if (c === '`') { i = skipTemplate(src, i); prev = { type: 'str' }; continue; }
    if (c === '/' && regexAllowed(prev)) { i = skipRegex(src, i); prev = { type: 'regex' }; continue; }
    if (isIdent(c)) {
      const s = i;
      while (i < src.length && isIdent(src[i])) i++;
      prev = { type: /^[0-9]/.test(src[s]) ? 'num' : 'word', text: src.slice(s, i) };
      continue;
    }
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) throw new SaveError('unlocatable', `unbalanced "${c}" at offset ${i}`);
      if (!stack.length) return { open, close: i, commas };
    } else if (c === ',' && stack.length === 1) commas.push(i);
    prev = { type: 'punct', text: c };
    i++;
  }
  throw new SaveError('unlocatable', `no matching "${want}" for offset ${open}`);
}

// The items of a bracketed list: [{ start, end }] trimmed of trivia, plus a trailing comma flag.
export function listItems(src, open) {
  const b = scanBalanced(src, open);
  const bounds = [open, ...b.commas, b.close];
  const items = [];
  for (let k = 0; k < bounds.length - 1; k++) {
    const start = skipTrivia(src, bounds[k] + 1);
    let end = bounds[k + 1];
    while (end > start && isSpace(src[end - 1])) end--;
    if (start >= bounds[k + 1]) continue; // empty slot: [] or a trailing comma
    items.push({ start, end });
  }
  const last = b.commas[b.commas.length - 1];
  const trailingComma = last !== undefined && skipTrivia(src, last + 1) === b.close;
  return { ...b, items, trailingComma };
}

// at = offset of the callee name (where V8 reports the call). Returns the call's argument list.
export function scanCall(src, at) {
  let i = at;
  while (i < src.length && isIdent(src[i])) i++;
  i = skipTrivia(src, i);
  if (src[i] !== '(') throw new SaveError('unlocatable', `no call at offset ${at}`);
  return listItems(src, i);
}

const lineStart = (src, i) => src.lastIndexOf('\n', i - 1) + 1;
const indentOf = (src, i) => /^[ \t]*/.exec(src.slice(lineStart(src, i)))[0];
const startsLine = (src, i) => /^[ \t]*$/.test(src.slice(lineStart(src, i), i));

// ---- locating scenes ----------------------------------------------------------------------

const MARK = 'rehearsal-save-locate.sim.js';

// Loads the sim with AgentSim.scene wrapped to record each scene object's call-site offset.
export function locateScenes(source) {
  const lineOffsets = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineOffsets.push(i + 1);
  const locs = new Map();
  const counts = new Map();
  const loaded = loadSimSource(source, {
    filename: MARK,
    beforeSim(S) {
      const orig = S.scene;
      S.scene = function scene(...a) {
        const sc = orig(...a);
        const frame = String(new Error().stack).split('\n').find((l) => l.includes(MARK));
        const m = frame && /:(\d+):(\d+)\)?\s*$/.exec(frame);
        if (m) {
          const off = lineOffsets[Number(m[1]) - 1] + Number(m[2]) - 1;
          locs.set(sc, off);
          counts.set(off, (counts.get(off) || 0) + 1);
        }
        return sc;
      };
    },
  });
  // Names the sim binds at top level to the engine's own step and scene functions.
  const bound = (name, target) => {
    try { return vm.runInContext(`typeof ${name} !== 'undefined' && ${name} === ${target}`, loaded.ctx) === true; } catch { return false; }
  };
  const names = { scene: bound('scene', 'AgentSim.scene') ? 'scene' : 'AgentSim.scene' };
  for (const k of ['start', 'user', 'call', 'stop', 'meanwhile']) names[k] = bound(k, `AgentSim.steps.${k}`) ? k : `AgentSim.steps.${k}`;
  return { ...loaded, locs, counts, names };
}

// ---- the branch -----------------------------------------------------------------------------

const LIVE_KINDS = ['start', 'user', 'call', 'stop', 'meanwhile'];

// A single-quoted JavaScript string literal, the house style of the sim files.
const q = (s) => `'${JSON.stringify(String(s)).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;

// Validates the page's live steps and turns them into engine steps and their source text.
function liveSteps(S, def, raw, names) {
  if (!Array.isArray(raw) || !raw.length) throw new SaveError('bad-request', 'steps must be a non-empty array of live steps');
  return raw.map((st, i) => {
    const bad = (why) => new SaveError('bad-request', `step ${i + 1}: ${why}`);
    if (!st || typeof st !== 'object' || !LIVE_KINDS.includes(st.kind)) throw bad(`kind must be one of ${LIVE_KINDS.join(', ')}`);
    const str = (v, what) => { if (typeof v !== 'string' || !v) throw bad(`${what} must be a non-empty string`); return v; };
    if (st.kind === 'call') {
      const tool = str(st.tool, 'tool');
      if (!(def.tools || {})[tool]) throw bad(`unknown tool "${tool}"`);
      const args = st.args === undefined ? {} : st.args;
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw bad('args must be an object');
      return { step: S.steps.call(tool, args), text: `${names.call}(${q(tool)}, ${JSON.stringify(args)})` };
    }
    if (st.kind === 'user') {
      const text = str(st.text, 'text');
      return { step: S.steps.user(text), text: `${names.user}(${q(text)})` };
    }
    if (st.kind === 'start') {
      const session = str(st.session, 'session');
      const agent = st.agent === undefined ? session : str(st.agent, 'agent');
      const env = st.env && typeof st.env === 'object' && Object.keys(st.env).length ? st.env : null;
      const opts = env ? { agent, env } : { agent };
      return { step: S.steps.start(session, opts), text: `${names.start}(${q(session)}, { agent: ${q(agent)}${env ? `, env: ${JSON.stringify(env)}` : ''} })` };
    }
    if (st.kind === 'meanwhile') {
      const label = str(st.label, 'label');
      const fn = (def.actions || {})[label];
      if (typeof fn !== 'function') throw bad(`unknown action "${label}"`);
      return { step: S.steps.meanwhile(label, fn), text: `${names.meanwhile}(${q(label)}, ${String(fn)})` };
    }
    return { step: S.steps.stop(), text: `${names.stop}()` };
  });
}

// The literal value of a plain string token spanning [start, end), or null.
function stringLiteral(src, start, end) {
  const q = src[start];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  const stop = q === '`' ? skipTemplate(src, start) : skipString(src, start);
  if (stop !== end) return null;
  const text = src.slice(start, end);
  if (q === '`' && text.includes('${')) return null;
  return vm.runInNewContext(`(${text})`, Object.create(null));
}

// Behaviour of a run without its scene bands: what the live branch did must be what the new
// scene does when replayed from the file.
const behaviour = (S, r) => S.traceHash({ events: r.events.filter((e) => e.type !== 'scene') });

// Pure: returns the new source with the branch inserted. Throws SaveError on refusal.
// leafPathKey + pos: the scenario and step the page was at when it went live.
export function insertBranch({ source, leafPathKey, pos, title, steps, runOpts = {} }) {
  if (typeof title !== 'string' || !title.trim()) throw new SaveError('bad-request', 'title must be a non-empty string');
  title = title.trim();
  if (!Number.isInteger(pos) || pos < 0) throw new SaveError('bad-request', 'pos must be a non-negative integer');
  const L = locateScenes(source);
  const { S, def, locs, counts, names } = L;
  if (runOpts.harness && !S.harnesses[runOpts.harness]) throw new SaveError('bad-request', `unknown harness "${runOpts.harness}"`);
  const ns = S.nodes(def);
  const start = ns.find((n) => n.pathKey === leafPathKey);
  if (!start) throw new SaveError('bad-request', `no scene at ${JSON.stringify(leafPathKey)}`);
  const total = S.run(def, start.id, 0, undefined, runOpts).total;
  if (pos > total) throw new SaveError('bad-request', `pos ${pos} is past the end of the scenario (${total} steps)`);
  const live = liveSteps(S, def, steps, names);
  const place = S.branchPlacement(def, start.id, pos);
  const anchor = ns.find((n) => n.id === place.anchor.id); // nodes() builds new objects per call

  const siblings = place.kind === 'child' ? ns.filter((n) => n.parent === anchor) : ns.filter((n) => n.parent === anchor.parent && n.world === anchor.world);
  if (siblings.some((n) => n.title === title)) throw new SaveError('exists', `a scene titled ${JSON.stringify(title)} already exists there`);

  const at = locs.get(anchor.src);
  if (at === undefined || counts.get(at) !== 1) throw new SaveError('unlocatable', `cannot find the scene(...) call for "${anchor.title}" in the source (built by a helper?)`);
  const call = scanCall(source, at);
  const [titleArg, stepsArg, kidsArg] = call.items;
  if (!titleArg || stringLiteral(source, titleArg.start, titleArg.end) !== anchor.title) throw new SaveError('unlocatable', `the scene call at offset ${at} does not have the literal title "${anchor.title}" (built by a helper?)`);
  if (call.items.length > 3) throw new SaveError('unlocatable', `the scene call for "${anchor.title}" has more than three arguments`);

  let prefix = [];
  if (place.prefix) {
    if (!stepsArg || source[stepsArg.start] !== '[') throw new SaveError('unlocatable', `the steps of "${anchor.title}" are not an array literal`);
    const own = listItems(source, stepsArg.start).items;
    if (own.length !== anchor.own.length || own.some((it) => source.startsWith('...', it.start))) throw new SaveError('unlocatable', `the steps of "${anchor.title}" are not one literal per step`);
    prefix = own.slice(0, place.prefix).map((it) => source.slice(it.start, it.end));
  }

  const sceneText = (ind) => {
    const body = [...prefix, ...live.map((l) => l.text)].map((t) => `${ind}  ${t},`).join('\n');
    return `${names.scene}(${q(title)}, [\n${body}\n${ind}])`;
  };

  let out;
  if (place.kind === 'child') {
    if (kidsArg) {
      if (source[kidsArg.start] !== '[') throw new SaveError('unlocatable', `the children of "${anchor.title}" are not an array literal`);
      const kids = listItems(source, kidsArg.start);
      if (kids.items.length) {
        const lastKid = kids.items[kids.items.length - 1];
        const ind = startsLine(source, lastKid.start) ? indentOf(source, lastKid.start) : `${indentOf(source, kidsArg.start)}  `;
        const cut = kids.trailingComma ? kids.commas[kids.commas.length - 1] + 1 : lastKid.end;
        out = `${source.slice(0, cut)}${kids.trailingComma ? '' : ','}\n${ind}${sceneText(ind)},${source.slice(cut)}`;
      } else {
        const ai = indentOf(source, kidsArg.start);
        out = `${source.slice(0, kids.open + 1)}\n${ai}  ${sceneText(`${ai}  `)},\n${ai}${source.slice(kids.close)}`;
      }
    } else {
      if (!stepsArg) throw new SaveError('unlocatable', `the scene call for "${anchor.title}" has no steps argument`);
      const ai = startsLine(source, stepsArg.start) ? indentOf(source, stepsArg.start) : indentOf(source, at);
      out = `${source.slice(0, stepsArg.end)}, [\n${ai}  ${sceneText(`${ai}  `)},\n${ai}]${source.slice(stepsArg.end)}`;
    }
  } else {
    const ind = indentOf(source, at);
    const after = skipTrivia(source, call.close + 1);
    if (source[after] === ',') out = `${source.slice(0, after + 1)}\n${ind}${sceneText(ind)},${source.slice(after + 1)}`;
    else out = `${source.slice(0, call.close + 1)},\n${ind}${sceneText(ind)}${source.slice(call.close + 1)}`;
  }

  // Verify before anyone writes it: same tree plus the new scene, replaying the live branch.
  const parentKey = place.kind === 'child' ? anchor.pathKey : anchor.parent ? anchor.parent.pathKey : null;
  const pathKey = parentKey ? `${parentKey} > ${title}` : `${anchor.world}::${title}`;
  let cand;
  try {
    cand = loadSimSource(out, { filename: MARK });
  } catch (err) {
    throw new SaveError('unverified', `the edited sim does not load: ${err.message}`);
  }
  const cns = cand.S.nodes(cand.def);
  const made = cns.find((n) => n.pathKey === pathKey);
  const keys = new Set(cns.map((n) => n.pathKey));
  if (!made || cns.length !== ns.length + 1 || ns.some((n) => !keys.has(n.pathKey))) throw new SaveError('unverified', 'the edited sim does not hold the old scenario tree plus the new scene');
  const was = S.run(def, start.id, pos, live.map((l) => l.step), runOpts);
  const now = cand.S.run(cand.def, made.id, undefined, undefined, runOpts);
  if (behaviour(S, was) !== behaviour(cand.S, now)) throw new SaveError('unverified', 'the new scene does not replay what the live branch did');

  return {
    source: out,
    pathKey,
    placement: { kind: place.kind, anchor: anchor.pathKey, anchorTitle: anchor.title, prefix: place.prefix },
  };
}

// The check `rehearsal check` runs, as data.
export function checkSim(loaded, runOpts = {}, a = loaded.S.analyze(loaded.def, runOpts)) {
  const broken = a.rows.filter((r) => r.state === 'broken').map((r) => r.id);
  return { passed: !broken.length && !a.problems.length, broken: Array.from(broken), problems: Array.from(a.problems) };
}

// Writes path atomically: a temp file beside it, then rename over it.
function writeAtomic(path, text) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  const mode = statSync(path).mode & 0o7777;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', mode });
    chmodSync(tmp, mode); // the umask applied to the create
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Inserts the branch into simPath (the served sim, the only file this writes), refusing when the
// file is not the one the page loaded. Returns the placement, the new hash and the check.
export function saveBranch({ simPath, expectedSha256, ...branch }) {
  const abs = resolve(simPath);
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256)) throw new SaveError('bad-request', 'simSha256 (the hash of the sim the page loaded) is required');
  const before = readFileSync(abs, 'utf8');
  if (sha256(before) !== expectedSha256) throw new SaveError('stale', 'the sim file changed on disk since the page loaded it; reload the page and save again');
  const res = insertBranch({ source: before, ...branch });
  if (sha256(readFileSync(abs, 'utf8')) !== expectedSha256) throw new SaveError('stale', 'the sim file changed on disk while saving; reload the page and save again');
  writeAtomic(abs, res.source);
  const loaded = loadSimSource(readFileSync(abs, 'utf8'), { filename: basename(abs) });
  const node = loaded.S.nodes(loaded.def).find((n) => n.pathKey === res.pathKey);
  // The same check `rehearsal check` runs: the default harness selection, not the page's.
  const a = loaded.S.analyze(loaded.def);
  return {
    saved: true,
    pathKey: res.pathKey,
    nodeStatus: node ? a.status[node.id] : null,
    placement: res.placement,
    simSha256: loaded.sha256,
    check: checkSim(loaded, {}, a),
  };
}
