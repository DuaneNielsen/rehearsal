#!/usr/bin/env node
// node build.mjs examples/mail/mail.sim.js                -> out/mail.html (self-contained replay page)
// node build.mjs examples/mail/mail.sim.js --check        -> tree, traceability matrix and gaps; exit 1 on a broken check or a gap
// node build.mjs examples/mail/mail.sim.js --text         -> the same, plus every scenario as a plain transcript
// node build.mjs examples/mail/mail.sim.js --export-json  -> deterministic machine-readable JSON contract for downstream spec generators
// node build.mjs examples/mail/mail.sim.js --api-spec     -> clean API spec & task-importable Definition-of-Done tasks [--format json|md] [--out file]
// node build.mjs examples/mail/mail.sim.js --spec --out DIR [--check]  -> Markdown specs and JSON unit cases; --check compares instead of writing
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { cleanApiSpec, renderApiSpecMarkdown } from './api-spec.mjs';
import { specDrift, specFiles, writeSpec } from './spec.mjs';

export { cleanApiSpec, renderApiSpecMarkdown };

const here = dirname(fileURLToPath(import.meta.url));
const engineSource = () => readFileSync(join(here, 'engine.js'), 'utf8');

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Loads a .sim.js file into a fresh sandbox so repeated live reloads never leak state.
// The engine alone, with no sim defined: AgentSim with its harness adapters and helpers.
export function loadEngine() {
  const sandbox = {
    console, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, RangeError, Map, Set,
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(engineSource(), vm.createContext(sandbox), { filename: 'engine.js' });
  return sandbox.AgentSim;
}

export function loadSim(simPath) {
  const abs = resolve(simPath);
  return { path: abs, ...loadSimSource(readFileSync(abs, 'utf8'), { filename: basename(abs), label: abs }) };
}

// The same from source text. beforeSim(AgentSim) runs between the engine and the sim; ctx is
// the sandbox the sim ran in (its top-level bindings stay readable there).
export function loadSimSource(simSource, { filename = 'sim.js', label = filename, beforeSim } = {}) {
  const engine = engineSource();
  const sandbox = {
    console, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, RangeError, Map, Set,
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(engine, ctx, { filename: 'engine.js' });
  if (beforeSim) beforeSim(sandbox.AgentSim);
  vm.runInContext(simSource, ctx, { filename });
  const S = sandbox.AgentSim;
  if (!S || !S.sim) throw new Error(`${label} did not call AgentSim.define(...)`);
  return {
    source: simSource,
    sha256: sha256(simSource),
    S,
    def: S.sim,
    ctx,
  };
}

// The owner review of a sim lives beside it in <name>.review.json: { version, paths: { pathKey: rec } }.
// An approved rec carries traceHash and, since stamps, reqStamps.
export function reviewFilePath(simPath) {
  const abs = resolve(simPath);
  return abs.replace(/\.sim\.js$/, '') + '.review.json';
}

export function readReview(simPath) {
  const p = reviewFilePath(simPath);
  if (!existsSync(p)) return { version: 1, paths: {}, updatedAt: null };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return { version: 1, paths: parsed.paths || {}, updatedAt: parsed.updatedAt || null };
  } catch {
    return { version: 1, paths: {}, updatedAt: null };
  }
}

export function renderPage({ simSource, title = 'Rehearsal simulation', live = false, simSha256 = null }) {
  const read = (p) => readFileSync(p, 'utf8');
  // simSha256: the hash of the sim file as served, sent back on save so a stale page is refused.
  const liveScript = live ? `window.__REHEARSAL_LIVE__ = true;${simSha256 ? ` window.__REHEARSAL_SIM_SHA256__ = ${JSON.stringify(simSha256)};` : ''}` : '';
  return read(join(here, 'page.html'))
    .replace('/*ENGINE*/', () => `${liveScript}\n${engineSource()}`)
    .replace('/*SIM*/', () => simSource)
    .replace('/*UI*/', () => read(join(here, 'ui.js')) + (live ? `\n${read(join(here, 'tests-tab.js'))}` : ''))
    .replace('<!--TITLE-->', () => title);
}

// A GFM table cell: pipes escaped, line breaks flattened, empty shown as a dash.
const cell = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-';

// The requirements document: rendered from S.analyze(def), the same rows `--check` prints, nothing recomputed.
export function requirementsDoc(def, a) {
  const count = (state) => a.rows.filter((r) => r.state === state).length;
  const out = [`# ${def.name || 'Sim'} requirements`, '', `${a.rows.length} requirements: ${['holds', 'broken', 'untested', 'unimplemented'].map((s) => `${count(s)} ${s}`).join(', ')}.`, ''];
  out.push('| requirement | state | implemented by | tested in |', '| --- | --- | --- | --- |');
  for (const r of a.rows) out.push(`| ${cell(r.id)} | ${r.state} | ${r.implementedBy.length} | ${new Set(r.tests.map((t) => t.node)).size} scenes |`);
  for (const r of a.rows) {
    out.push('', `## ${r.id}`, '', r.text || '(no text)', '', `Status: **${r.state}**`, '', '### Implemented by', '');
    out.push(...(r.implementedBy.length ? r.implementedBy.map((x) => `- ${x}`) : ['- none']));
    out.push('', '### Tested by', '');
    if (r.tests.length) {
      out.push('| scene | check | result |', '| --- | --- | --- |');
      for (const t of r.tests) out.push(`| ${cell(t.title)} | ${cell(t.label)} | ${t.pass ? 'pass' : 'FAIL'} |`);
    } else out.push('- none');
  }
  out.push('', `## Gaps (${a.problems.length})`, '');
  out.push(...(a.problems.length ? a.problems.map((p) => `- ${p}`) : ['- none']));
  if (a.advice && a.advice.length) out.push('', `## Advice (${a.advice.length})`, '', ...a.advice.map((p) => `- ${p}`));
  return `${out.join('\n')}\n`;
}

function readFlag(args, name) {
  const i = args.findIndex((x) => x === name || x.startsWith(`${name}=`));
  if (i < 0) return { found: false, value: null };
  if (args[i].includes('=')) return { found: true, value: args[i].slice(name.length + 1) };
  return { found: true, value: args[i + 1] ?? null };
}

function cli() {
  // Gracefully exit when downstream pipe closes early (e.g. `rehearsal export ... | head`).
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  });

  const [simPath, flag] = process.argv.slice(2);
  const extraArgs = process.argv.slice(3);
  const failOnReview = extraArgs.includes('--fail-on-review');
  const strictAdvice = extraArgs.includes('--strict-advice');
  if (!simPath) {
    console.error('usage: node build.mjs <file.sim.js> [--check|--text|--export-json|--api-spec [--format json|md] [--out file]|--reqs [--out file.md]] [--fail-on-review]');
    process.exit(2);
  }
  const loaded = loadSim(simPath);
  const { S, def } = loaded;

  if (flag === '--export-json') {
    const payload = { sim_sha256: loaded.sha256, ...S.exportSpec(def) };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = payload.analysis.passed ? 0 : 1;
    return;
  }

  if (flag === '--api-spec') {
    const outFlag = readFlag(extraArgs, '--out');
    const fmtFlag = readFlag(extraArgs, '--format');
    if (outFlag.found && !outFlag.value) {
      console.error('--out requires a file path');
      process.exit(2);
    }
    const rawFmt = fmtFlag.found
      ? String(fmtFlag.value || '').toLowerCase()
      : (outFlag.value && outFlag.value.endsWith('.md') ? 'md' : 'json');
    if (rawFmt !== 'json' && rawFmt !== 'md' && rawFmt !== 'markdown') {
      console.error(`unknown --format ${JSON.stringify(fmtFlag.value)}; expected json or md`);
      process.exit(2);
    }
    const spec = cleanApiSpec(def, S, { simSha256: loaded.sha256 });
    const text = rawFmt === 'json'
      ? `${JSON.stringify(spec, null, 2)}\n`
      : renderApiSpecMarkdown(spec);
    if (outFlag.value) {
      const dest = resolve(outFlag.value);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, text);
    } else {
      process.stdout.write(text);
    }
    return;
  }

  if (flag === '--spec') {
    const outFlag = readFlag(extraArgs, '--out');
    if (!outFlag.value || outFlag.value.startsWith('--')) {
      console.error('usage: rehearsal spec <sim.js> --out DIR [--check]');
      process.exit(2);
    }
    const dir = resolve(outFlag.value);
    const files = specFiles(def, S, readReview(simPath));
    if (extraArgs.includes('--check')) {
      const drift = specDrift(dir, files);
      for (const d of drift) console.log(d);
      console.log(drift.length ? `\n${outFlag.value} is out of date: run rehearsal spec again without --check.` : `${outFlag.value} matches the sim.`);
      process.exitCode = drift.length ? 1 : 0;
      return;
    }
    try {
      writeSpec(dir, files);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    console.log(`wrote ${Object.keys(files).length} files to ${outFlag.value}`);
    return;
  }

  if (flag === '--reqs') {
    const outFlag = readFlag(extraArgs, '--out');
    const doc = requirementsDoc(def, S.analyze(def));
    if (outFlag.value) writeFileSync(outFlag.value, doc);
    else process.stdout.write(doc);
    return;
  }

  if (flag === '--check' || flag === '--text') {
    const ns = S.nodes(def);
    const a = S.analyze(def);
    // Time each leaf scene's replay; slow ones are a note, never a failure (#11051).
    const si = process.argv.findIndex((x) => x === '--slow-ms' || x.startsWith('--slow-ms='));
    const slowMs = si < 0 ? 2000 : Number(process.argv[si].includes('=') ? process.argv[si].split('=')[1] : process.argv[si + 1]);
    if (!Number.isFinite(slowMs) || slowMs < 0) { console.error('--slow-ms needs a number of milliseconds'); process.exit(2); }
    const timings = ns.filter((x) => x.leaf).map((n) => {
      const t0 = performance.now();
      S.run(def, n.id);
      return { title: n.chain.map((c) => c.title).join(' > '), ms: performance.now() - t0 };
    });
    if (flag === '--text') {
      for (const n of ns.filter((x) => x.leaf)) {
        console.log(`\n=== ${n.chain.map((c) => c.title).join(' > ')} ===`);
        for (const ev of S.run(def, n.id).events) {
          const agent = ev.parts.map((p) => `    [${p.role}] ${p.text.split('\n').slice(0, 12).join('\n      ')}`).join('\n');
          if (ev.type === 'expect') console.log(`  ${ev.pass ? 'PASS' : 'FAIL'} ${ev.req}: ${ev.label}${ev.error ? ` (${ev.error})` : ''}`);
          else if (ev.type === 'scene') console.log(`  -- ${ev.title}`);
          else if (ev.type === 'note') console.log(`  # ${ev.text}`);
          else if (ev.type === 'world') console.log(`  ~ ${ev.label}`);
          else if (ev.type === 'worker') console.log(`  worker ${ev.worker} ${ev.what}${ev.tool ? ` ${ev.tool}` : ''}${ev.error ? ` ERROR ${ev.error}` : ''}\n${agent}`);
          else if (ev.type === 'hook') console.log(`  hook ${ev.event}${ev.async ? ' (async)' : ''}: user sees ${JSON.stringify(ev.user)}\n${agent}`);
          else if (ev.type === 'push') console.log(`  event push ${ev.event} (${ev.wakes ? 'wakes' : 'ignored'}): ${ev.text}\n${agent}`);
          else if (ev.type === 'connect') console.log(`  mcp connect ${ev.ok ? 'ok' : 'FAILED'} (client ${ev.client}, ${ev.era || 'no era'}${ev.protocol ? ` ${ev.protocol}` : ''}): user sees ${JSON.stringify(ev.user)}${ev.wire.map((w) => `\n    ${w.dir} ${JSON.stringify(w.msg)}`).join('')}\n${agent}`);
          else if (ev.type === 'mrtr') console.log(`  mrtr ${ev.tool} ${ev.completed ? 'complete' : ev.stopped ? 'STOPPED' : 'ERROR'} after ${ev.rounds.length} round(s)${ev.rounds.filter((rd) => rd.resultType === 'input_required').map((rd) => `\n    round ${rd.round} (id ${rd.id}) input_required: ${Object.entries(rd.inputRequests).map(([k, q]) => `${k}=${q.method}`).join(', ') || 'requestState only'}${rd.answers ? ` -> answered ${Object.keys(rd.answers).join(', ') || 'nothing'}` : ' -> no answer'}`).join('')}\n${agent}`);
          else if (ev.type === 'skill') console.log(`  load skill ${ev.skill} (~${ev.tokens} tok)\n${agent}`);
          else if (ev.type === 'rest') console.log(`  rest ${ev.endpoint} -> ${ev.status}${ev.error ? ' ERROR' : ''}\n${agent}`);
          else console.log(`  ${ev.type}${ev.tool ? ` ${ev.tool}` : ''}${ev.error ? ' ERROR' : ''} (~${ev.tokens} tok)\n${agent}`);
        }
      }
    }
    console.log('\n## Scenario tree\n');
    let world = null;
    for (const n of ns) {
      const head = n.act ? `${n.act} (${n.world})` : n.world;
      if (head !== world) console.log(`${(world = head)}`);
      console.log(`${'  '.repeat(n.depth + 1)}[${a.status[n.id]}] ${n.title}`);
    }
    console.log('\n## Traceability\n\n| requirement | state | implemented by | tested in |\n| --- | --- | --- | --- |');
    for (const r of a.rows) console.log(`| ${r.id} | ${r.state} | ${r.implementedBy.length} | ${new Set(r.tests.map((t) => t.node)).size} scenes |`);
    console.log(`\n## Gaps (${a.problems.length})\n`);
    for (const p of a.problems) console.log(`- ${p}`);
    if (a.advice.length) console.log(`\n## Advice (${a.advice.length}, not a failure; pass --strict-advice to make it one)\n\n${a.advice.map((p) => `- ${p}`).join('\n')}`);
    if (a.converges.length) console.log(`\n## Same server state\n\n${a.converges.map((g) => `- ${g.join(' = ')}`).join('\n')}`);
    // Stamps: checks of approved scenes whose cited requirement was reworded since the approval.
    const stale = S.staleChecks(def, readReview(simPath), a);
    if (stale.length) {
      console.log(`\n## Needs review (${stale.length})\n`);
      for (const x of stale) console.log(`- needs review: requirement ${x.req} was reworded since "${x.title}" was approved; check "${x.label}"`);
      console.log(`\nRe-approve each scene to refresh its stamps.${failOnReview ? '' : ' (Not a failure; pass --fail-on-review to make it one.)'}`);
    }
    const slow = timings.filter((t) => t.ms > slowMs);
    if (slow.length) {
      console.log(`\n## Slow scenes (${slow.length})\n`);
      for (const t of slow.sort((x, y) => y.ms - x.ms)) console.log(`- note: "${t.title}" replayed in ${Math.round(t.ms)} ms (budget ${slowMs} ms)`);
      console.log('\n(Not a failure; raise the budget with --slow-ms N.)');
    }
    console.log(`\nReplayed ${timings.length} scene${timings.length === 1 ? '' : 's'} in ${Math.round(timings.reduce((n, t) => n + t.ms, 0))} ms total.`);
    const broken = a.rows.filter((r) => r.state === 'broken').length;
    process.exit(broken || a.problems.length || (strictAdvice && a.advice.length) || (failOnReview && stale.length) ? 1 : 0);
  }

  const out = join(process.cwd(), 'out', basename(simPath).replace(/\.sim\.js$/, '') + '.html');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderPage({ simSource: loaded.source, title: `${def.name} simulation`, live: false }));
  console.log(out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli();
}
