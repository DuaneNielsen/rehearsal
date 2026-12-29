// How the runs of a test went, for the page's drawing and as text for an agent or a terminal.
import { findScene, leftAt, namedCalls, placesOf, promptCases } from './agent.mjs';
import { workersDetail } from './team.mjs';
import { readFindings } from './findings.mjs';
import { currentRuns, loadSettings, readiness, readRuns, runText, worst } from './runner.mjs';

// The calls of a run in order, as [kind, how many in a row]: each scripted call as made, missed, failed or not reached,
// the calls the script does not have as extra, and left at each place the run left the script.
export function trackOf(flow) {
  const out = [];
  const add = (kind) => { const last = out.at(-1); if (last && last[0] === kind) last[1] += 1; else out.push([kind, 1]); };
  const left = new Set(leftAt(flow).map((x) => x.u));
  let u = 0; // as leftAt counts
  for (const t of flow) {
    if (t.diverged && !left.size) add('left');
    for (const r of t.rows) {
      if (r.kind !== 'extra' && !r.script) continue;
      if (left.size ? left.has(u) : r.diverged) add('left');
      u += 1;
      add(r.kind === 'moved' ? 'made' : r.kind); // made somewhere else is made
    }
  }
  return out;
}

// The path in text, one column for each call: the script on the upper line, extra calls on the lower.
const MARK = { made: '=', failed: '!', missed: '.', 'not reached': '.' };
const indent = (text, by = '  ') => text.split('\n').map((l) => by + l).join('\n');
export const LEGEND = 'One column is one call. = made as scripted, ! made but refused, . in the script but never made, + extra (lower line), v each place the run left the script. The line ends in OK when the run made the last scripted call, X when it did not.';
export function pathText(track, { width = 96, left = true } = {}) {
  let [mark, line, extra] = ['', '', ''];
  let end = 'OK';
  for (const [kind, n] of track) {
    if (kind === 'left') { if (left) mark = `${mark.padEnd(line.length)}v`; continue; }
    line += (kind === 'extra' ? ' ' : MARK[kind]).repeat(n);
    if (kind === 'extra') extra = extra.padEnd(line.length - n) + '+'.repeat(n);
    else end = MARK[kind] === '.' ? 'X' : 'OK';
  }
  const out = [];
  for (let i = 0; i === 0 || i < line.length; i += width) {
    const last = i + width >= line.length;
    const rows = [[' ', mark], ['|', line], [' ', extra]].map(([edge, text]) => edge + text.slice(i, i + width));
    if (last) rows[1] += ` ${end}`;
    out.push(...rows.filter((r, k) => k === 1 || r.trim()));
  }
  return out.map((r) => r.trimEnd()).join('\n');
}

// Where the run did something else than the script, in order and by name.
function detours(flow) {
  const out = [];
  flow.forEach((t, i) => {
    const at = `message ${i + 1}`;
    if (!t.ran) { out.push(`${at}: never sent, the run ended before it`); return; }
    const rows = t.rows.filter((r) => r.kind !== 'hook' && r.kind !== 'moved');
    for (let k = 0; k < rows.length;) {
      const { kind } = rows[k];
      let to = k + 1;
      while (to < rows.length && rows[to].kind === kind) to += 1;
      const calls = rows.slice(k, to).map((r) => ({ call: { tool: (r.script || r.agent).tool } }));
      const next = rows.slice(to).find((r) => r.script);
      if (kind === 'extra') out.push(`${at}, ${next ? `before ${next.script.tool}` : 'at the end'}: ${calls.length} extra: ${namedCalls(calls)}`);
      if (kind === 'missed') out.push(`${at}: never called ${namedCalls(calls)}`);
      if (kind === 'failed') out.push(`${at}: refused: ${namedCalls(calls)}`);
      k = to;
    }
  });
  return out;
}

export const drawn = (run) => (run.flow ? indent(pathText(trackOf(run.flow), { left: run.result !== 'on script' })) : '');
const VERDICT = { script: 'the script is wrong', design: 'the tool design is wrong', fixtures: 'the fixtures are wrong' };

function runDetail(run, title, findings) {
  const out = [`${title}: ${runText(run)}`];
  if (run.flow) out.push('', drawn(run), '');
  for (const p of placesOf(run)) out.push(`  Message ${p.turn + 1}: ${p.why}`, `    Expected: ${p.expected}`, `    What happened: ${p.actual}`);
  if (run.flow) out.push(...detours(run.flow).map((x) => `  - ${x}`));
  if (run.report && run.report.workers) out.push('  Workers (✓ as scripted, + extra, - scripted and not done, ✗ refused):', ...workersDetail(run.report.workers).map((l) => `    ${l}`));
  if (run.report && run.report.shell) out.push(`  Agents it started in the shell, which nothing here can follow: ${run.report.shell.join('; ')}`);
  const asked = run.debrief || {};
  const answers = [asked.then && asked.then.reply, asked.reply].filter(Boolean); // the one given with the script in front of it first
  if (answers.length) out.push('  Asked afterwards, the agent said:', indent(answers[0].trim(), '    '));
  if (answers[1]) out.push('  Before it saw the script, it said:', indent(answers[1].trim(), '    '));
  const f = findings.find((x) => x.id === run.finding);
  if (f && VERDICT[f.verdict]) out.push(`  The owner says ${VERDICT[f.verdict]}${f.verdictNote ? `: ${f.verdictNote}` : ''}`);
  return out.join('\n');
}

// One run by its id, out of date or not, or one place in it where it left the script (counted from 1).
function oneRun(title, runs, id, place, findings) {
  const r = runs.find((x) => x.id === id);
  if (!r) throw new Error(`no run "${id}" of this test; its runs are: ${runs.map((x) => x.id).join(', ') || 'none'}`);
  const head = `${title}${r.stale ? ' (the sim has changed since)' : ''}`;
  if (!place) return [head, LEGEND, '', runDetail(r, `Run ${id}`, findings)].join('\n');
  const places = placesOf(r);
  const p = places[place - 1];
  if (!p) throw new Error(`run ${id} has ${places.length} place${places.length === 1 ? '' : 's'} where it left the script`);
  const t = r.flow[p.turn];
  const call = (c) => `${c.tool}(${JSON.stringify(c.args || {})})`;
  const said = ((r.messages || [])[p.turn] || {}).reply;
  return [head, `Run ${id}, place ${place} of ${places.length}, message ${p.turn + 1}: ${p.why}`, '', `> ${t.prompt}`,
    ...t.rows.filter((x) => x.agent).map((x) => `  ${call(x.agent)}`), '', `Expected: ${p.expected}`, `What happened: ${p.actual}`,
    ...(said ? ['It said:', indent(said.trim())] : [])].join('\n');
}

// Every test, or with a scene each run of that one. Reads what is kept beside the sim and starts nothing.
export async function resultsText(simPath, loaded, { scene, run, place } = {}) {
  const settings = await loadSettings(simPath);
  const kept = readRuns(simPath, loaded.sha256, loaded);
  const tests = promptCases(loaded).map((c) => {
    const { state, missing } = readiness(loaded, findScene(loaded, c.scene), settings);
    return { ...c, state, missing, runs: state === 'ready' ? currentRuns(kept[c.scene]) : [] };
  });
  const old = (runs) => (runs.some((r) => r.stale) ? ' (the sim has changed since)' : '');
  const why = (t) => (t.state === 'negative' ? 'a negative test, checked by replay' : t.state === 'needs a spec' ? 'nobody has written down what the scene needs' : `no set-up code for ${t.missing.join(', ')}`);
  if (scene) {
    let asked;
    try { asked = findScene(loaded, scene).pathKey; } catch { throw new Error(`No scene "${scene}". The tests are: ${tests.map((x) => x.title).join('; ')}`); }
    const t = tests.find((x) => x.scene === asked);
    if (!t && findScene(loaded, scene).leaf && !promptCases(loaded, { scene }).length) return `${asked}\nThis scene has no user message, so there is no test of it.`;
    if (!t) throw new Error(`"${scene}" is not a test. A test is a whole path, up to a scene with none after it: ${tests.map((x) => x.title).join('; ')}`);
    if (run) return oneRun(t.scene, kept[t.scene] || [], run, place, readFindings(simPath));
    if (!t.runs.length) return `${t.scene}\n${t.state === 'ready' ? 'Ready to run, and not run yet.' : t.state === 'negative' ? 'A negative test: checked by replay, never given to an agent.' : `Not ready: ${why(t)}.`}`;
    const findings = readFindings(simPath);
    return [`${t.scene}${old(t.runs)}`, LEGEND, '', ...t.runs.map((r, i) => `${runDetail(r, `Run ${i + 1} of ${t.runs.length}`, findings)}\n`)].join('\n').trimEnd();
  }
  const ran = tests.filter((t) => t.runs.length);
  const ready = tests.filter((t) => !t.runs.length && t.state === 'ready');
  const replayed = tests.filter((t) => t.state === 'negative');
  const not = tests.filter((t) => t.state !== 'ready' && t.state !== 'negative');
  const out = [`${tests.length} tests: ${ran.length} with results, ${ready.length} ready to run, ${not.length} not ready.${replayed.length ? ` ${replayed.length} negative, checked by replay.` : ''}`];
  if (ran.length) out.push(`${LEGEND} Give scene for every run of one test and what its detours were.`);
  for (const t of ran) {
    const result = worst(t.runs);
    const far = (r) => (r.report ? [r.report.distance.missed, r.report.distance.extra] : [0, 0]);
    const [run] = t.runs.filter((r) => r.result === result).sort((a, b) => far(b)[0] - far(a)[0] || far(b)[1] - far(a)[1]);
    const on = t.runs.filter((r) => r.result === 'on script').length;
    out.push('', `${t.scene}${old(t.runs)}`, `  ${runText(run)}${t.runs.length > 1 ? `; ${on} of ${t.runs.length} runs on script, this is the worst` : ''}`, ...(run.flow ? [drawn(run)] : []));
  }
  if (ready.length) out.push('', 'Ready to run:', ...ready.map((t) => `- ${t.title}`));
  if (not.length) out.push('', 'Not ready:', ...not.map((t) => `- ${t.title}: ${why(t)}`));
  if (replayed.length) out.push('', 'Negative tests, checked by replay:', ...replayed.map((t) => `- ${t.title}`));
  return out.join('\n');
}
