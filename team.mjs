// The workers of a coordinator and its workers in a run with a real agent: which real subagent is which scripted worker, what each did, and
// how that compares with the script. The runner's hooks say who started, messaged and stopped a worker and who made a call;
// they go in the journal as { type: 'worker', what: 'start' | 'prompt' | 'call' | 'message' | 'report', agent, ... }.

// The hooks a test runs to follow workers, and the tools the first of them is about.
export const TEAM_HOOKS = { PreToolUse: 'Agent|Task|SendMessage|Bash|mcp__.*', SubagentStart: '', SubagentStop: '' };
const STARTS = ['Agent', 'Task'];
// Another agent started as a program of its own, which no hook here can follow.
const SHELL = /(?:^|[\s;&|(/])(?:claude\b[^;&|\n]*\s(?:-p|--print)\b|codex\s+exec\b|(?:agy|gemini|copilot)\b[^;&|\n]*\s(?:-p|--prompt|--print)\b)/;

// Turns what the hooks report into journal entries. by(id): the worker that made a tool call, or undefined for the coordinator.
export function createTeam(put) {
  const callers = new Map(); // tool call id -> worker
  const briefs = new Map(); // worker -> the prompt it was started with, as far as known
  const starting = []; // prompts of Agent calls whose worker has not started yet
  const written = new Set(); // workers whose message is in the journal and who have not started again for it
  let sent = '';
  let tracked = false;
  const start = (agent, text) => { briefs.set(agent, text); put({ type: 'worker', what: 'start', agent, text }); };
  return {
    by: (id) => callers.get(id),
    hook({ event, agent, call, tool, input = {}, prompt, text }) {
      if (!tracked) { tracked = true; put({ type: 'tracked' }); }
      if (event === 'PreToolUse') {
        if (agent) {
          if (!briefs.has(agent)) start(agent, prompt || '');
          else if (prompt && prompt !== briefs.get(agent)) { briefs.set(agent, prompt); put({ type: 'worker', what: 'prompt', agent, text: prompt }); }
          if (call) callers.set(call, agent);
        }
        if (STARTS.includes(tool)) starting.push(String(input.prompt || ''));
        else if (tool === 'SendMessage' && !agent) {
          sent = String(input.message ?? '');
          if (briefs.has(input.to)) { written.add(input.to); put({ type: 'worker', what: 'message', agent: input.to, text: sent }); }
        } else if (tool === 'Bash' && SHELL.test(String(input.command))) put({ type: 'shell', command: String(input.command) });
      } else if (event === 'SubagentStart' && agent) {
        if (!briefs.has(agent)) start(agent, starting.shift() || '');
        // A worker that starts again was sent a message, by a name rather than its id when none is written yet.
        else if (!written.delete(agent)) put({ type: 'worker', what: 'message', agent, text: sent });
      } else if (event === 'SubagentStop' && briefs.has(agent)) {
        written.delete(agent);
        put({ type: 'worker', what: 'report', agent, text: String(text || '') });
      }
    },
  };
}

const words = (text) => new Set(String(text || '').toLowerCase().match(/[\w-]*\w/g) || []);

// Which scripted worker each real one is: the one whose prompt it shares most of the words with that tell the scripted
// prompts apart, among those the script has started by then. One that fits nobody, or fits a worker there already is
// better than any still to come, is extra.
export function nameWorkers(team, entries) {
  const starts = team.filter((x) => x.what === 'start');
  const said = starts.map((x) => words(x.text));
  const weight = (w) => 1 - said.filter((s) => s.has(w)).length / said.length;
  const total = said.map((s) => [...s].reduce((n, w) => n + weight(w), 0));
  const out = new Map(); // agent -> { name, extra, prompt }
  let turn = -1;
  for (const e of entries) {
    if (e.type === 'turn') turn += 1;
    if (e.type !== 'worker') continue;
    if (e.what === 'start') out.set(e.agent, { turn: Math.max(0, turn), prompt: e.text });
    else if (e.what === 'prompt' && out.has(e.agent)) out.get(e.agent).prompt = e.text;
  }
  const taken = new Set();
  let extras = 0;
  for (const w of out.values()) {
    const mine = words(w.prompt);
    const fits = starts.map((x, i) => ({ i, name: x.worker, turn: x.turn, score: total[i] ? [...said[i]].reduce((n, t) => n + (mine.has(t) ? weight(t) : 0), 0) / total[i] : 0 })).filter((x) => x.turn <= w.turn);
    const best = Math.max(0, ...fits.map((x) => x.score));
    const alike = total.every((n) => !n); // the prompts say nothing about which is which: go by order
    const hit = fits.filter((x) => !taken.has(x.name) && (alike || (x.score > 0 && x.score === best)))[0];
    if (hit) { taken.add(hit.name); w.name = hit.name; } else { extras += 1; w.name = `extra-${extras}`; w.extra = true; }
  }
  return out;
}

// The steps of one worker as calls, so they can be paired as calls are.
const asCall = (x) => ({ tool: x.what === 'call' ? x.tool : `(${x.what})`, args: x.what === 'call' ? x.args : {}, of: x });

// Each real worker with its scripted steps paired to what it did, in its own order. The order between workers is free, and
// so is the message a step falls in: real workers go on where a scene stops looking.
export function crewOf(team, entries, pair) {
  const crew = [...nameWorkers(team, entries)].map(([agent, w]) => {
    const did = entries.filter((e) => e.type === 'worker' && e.agent === agent && e.what !== 'prompt');
    const items = w.extra ? [] : team.filter((x) => x.worker === w.name);
    const of = pair(items.map(asCall), did.map(asCall));
    return { agent, ...w, did, items, of: new Map(did.map((e, j) => [e, of[j] < 0 ? null : items[of[j]]])) };
  });
  const idle = new Set();
  return {
    crew,
    // The engine's steps for one entry, each with what it stands for.
    play(S, e, checks) {
      const w = crew.find((x) => x.agent === e.agent);
      const out = [];
      if (e.what === 'start') out.push([S.steps.startWorker(w.name, w.prompt), { team: e }]);
      else if (e.what === 'message') { out.push([S.steps.messageWorker(w.name, e.text), { team: e }]); idle.delete(w); } else if (e.what === 'report') {
        if (idle.has(w)) return [];
        idle.add(w);
        out.push([S.steps.workerReport(w.name, e.text), { team: e }]);
      } else {
        if (idle.delete(w)) out.push([S.steps.messageWorker(w.name, ''), {}]);
        out.push([S.steps.workerCall(w.name, e.tool, e.args), { team: e }]);
      }
      const item = checks && w.of.get(e);
      if (item) for (const c of item.checks) out.push([c.step, { check: c }]);
      return out;
    },
  };
}

// Each worker's steps beside the script's. needed marks what the run cannot do without: that the worker is started, that it
// gets the message, and its calls that change something. eventOf(entry) is what the sim made of a step.
export function workerRows(team, crew, { ran, eventOf, changes, differs }) {
  const gone = (x) => ({ kind: x.turn < ran ? 'missed' : 'not reached', ...about(x) });
  const about = (x) => ({ what: x.what, turn: x.turn, scene: x.scene, step: x.at, script: x.what === 'call' ? { tool: x.tool, args: x.args, result: x.result, ...(x.error ? { error: true } : {}) } : { text: x.text }, ...(x.what === 'start' || x.what === 'message' || (x.what === 'call' && changes(x)) ? { needed: true } : {}) });
  const names = [...new Set(team.map((x) => x.worker))];
  const scripted = names.map((name) => crew.find((w) => w.name === name) || { name, did: [], items: team.filter((x) => x.worker === name), of: new Map() });
  return [...scripted, ...crew.filter((w) => w.extra)].map((w) => {
    const rows = [];
    let next = 0;
    const upTo = (end) => { for (; next < end; next++) rows.push(gone(w.items[next])); };
    for (const e of w.did) {
      const item = w.of.get(e);
      const ev = eventOf(e) || {};
      const agent = e.what === 'call' ? { tool: e.tool, args: e.args, result: String(ev.resultText ?? ev.error ?? ''), ...(ev.error ? { error: true } : {}) } : { text: e.text };
      if (!item) { rows.push({ kind: 'extra', what: e.what, agent }); continue; }
      upTo(w.items.indexOf(item));
      next += 1;
      const other = e.what === 'call' ? differs(item.args, e.args) : [];
      const failed = Boolean(ev.error && !item.error);
      const { needed, ...rest } = about(item);
      // A refusal it got past with the same tool costs nothing, as for the agent itself.
      const past = failed && w.did.slice(w.did.indexOf(e) + 1).some((x) => x.what === 'call' && x.tool === e.tool && !(eventOf(x) || {}).error);
      rows.push({ kind: failed ? 'failed' : 'made', ...rest, ...(needed && !past ? { needed } : {}), agent, ...(other.length ? { argsDiffer: other } : {}) });
    }
    upTo(w.items.length);
    return { name: w.name, agent: w.agent || null, ...(w.extra ? { extra: true } : {}), rows };
  });
}

const GONE = ['missed', 'not reached', 'failed'];
// The steps of the script no worker did and the run cannot do without.
export const lostSteps = (workers = []) => workers.flatMap((w) => w.rows.filter((r) => r.needed && GONE.includes(r.kind)).map((row) => ({ worker: w.name, row })));

// How the workers did in a few words, or nothing when the script has none.
export function workersText(workers) {
  if (!workers || !workers.length) return '';
  const rows = workers.flatMap((w) => w.rows).filter((r) => r.script);
  const extra = workers.filter((w) => w.extra).length;
  return `${workers.filter((w) => w.agent && !w.extra).length} of ${workers.filter((w) => !w.extra).length} workers started, ${rows.filter((r) => r.kind === 'made').length} of ${rows.length} of their scripted steps played${extra ? `, ${extra} worker${extra === 1 ? '' : 's'} the script does not have` : ''}`;
}

const MARK = { made: '✓', failed: '✗', missed: '-', 'not reached': '-', extra: '+' };
const short = (text) => { const t = String(text || '').trim().split('\n')[0]; return t.length > 100 ? `${t.slice(0, 99)}…` : t; };
// Every worker with a line for each step.
export function workersDetail(workers) {
  return (workers || []).flatMap((w) => [`${w.name}${w.extra ? ' (not in the script)' : w.agent ? '' : ' (never started)'}`, ...w.rows.map((r) => {
    const x = r.agent || r.script;
    return `  ${MARK[r.kind]} ${r.what === 'call' ? x.tool : `${r.what}: ${short(x.text)}`}${r.kind === 'failed' ? '  (refused)' : r.agent ? '' : `  (scripted, ${r.kind === 'missed' ? 'never done' : 'not reached'})`}${r.argsDiffer ? `  (other ${r.argsDiffer.join(', ')})` : ''}`;
  })]);
}
