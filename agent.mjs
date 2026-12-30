#!/usr/bin/env node
// Lets a real agent work through a sim: the sim's own tools as an MCP server, the prompts its scenes
// script, and a report of whether the agent took the scripted path.
//   node agent.mjs <file.sim.js> --prompts [--approved] [--scene S]     test cases as JSON
//   node agent.mjs <file.sim.js> --play --scene S --journal FILE        stdio MCP server
//   node agent.mjs <file.sim.js> --turn --scene S --journal FILE        start the next user turn, print its prompt
//   node agent.mjs <file.sim.js> --path --scene S --journal FILE [--format json] [--allow-extra N]
//        [--findings [--model M] [--author A] [--replies FILE]]        also put the first divergence on the review page
// The journal is JSON lines: the turns started and the calls made. Every answer is the engine replaying that
// journal, so the agent gets what the sim returns, and a server restarted between turns carries on where it was.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, readReview } from './build.mjs';
import { addFinding, findingsFilePath, findingText } from './findings.mjs';
import { summarizeReview } from './serve.mjs';
import { crewOf, lostSteps, workerRows, workersDetail, workersText } from './team.mjs';

// What happens around the agent (others acting, sign-in, launch); replayed for it. The rest of what a scene may
// script (skills, elicitation, watchers...) is the harness's own doing, which a tools-only server cannot stand in for.
const isWorld = (st) => ['start', 'authorize', 'meanwhile', 'push'].includes(st.kind) || (st.kind === 'rest' && Boolean(st.actor));
// The script's own lines, turn ends and checks are replayed too: hooks and the clock run on them.
const PACE = new Set(['say', 'note', 'stop']);

// The hooks a test runs for the agent.
export const HOOKS = ['SessionStart', 'Stop'];

export function findScene(loaded, key) {
  const ns = loaded.S.nodes(loaded.def);
  const hits = ns.filter((n) => n.id === key || n.pathKey === key);
  const named = hits.length ? hits : ns.filter((n) => n.title === key);
  if (named.length === 1) return named[0];
  throw new Error(named.length ? `${named.length} scenes are called "${key}"; use the path from --prompts` : `no scene "${key}"; --prompts lists them`);
}

// The path to a scene as user turns: what is replayed before each message, the calls and the checks.
export function scriptOf(loaded, node) {
  const { S, def } = loaded;
  const events = S.run(def, node.id).events;
  const turns = [];
  const unplayed = [];
  const team = []; // what the workers do, and how the coordinator reaches them: beside its own calls, in no fixed order to them
  const skills = []; // the plugin skills it loads
  let before = [];
  let turn = null;
  let stopped = false;
  let worked = null; // the worker step just before, which the checks after it are about
  let at = 0;
  for (const n of node.chain) {
    at += 1; // the scene's own title step
    const title = { kind: 'world', step: { kind: 'scene', node: n } };
    worked = null;
    if (turn && !stopped) turn.items.push(title);
    else before.push(title);
    for (const step of n.own) {
      const index = at++;
      if (step.kind === 'user') {
        turn = { prompt: step.text, user: step, at: index, scene: n.pathKey, before, items: [], after: [] };
        turns.push(turn);
        before = [];
        stopped = false;
        continue;
      }
      if (step.kind === 'worker' && step.what !== 'lost') {
        const ev = events.find((e) => e.type === 'worker' && e.step === index) || {};
        worked = { ...step, args: ev.args, result: ev.resultText, error: ev.error || null, at: index, scene: n.pathKey, turn: Math.max(0, turns.length - 1), checks: [] };
        team.push(worked);
        continue;
      }
      if (worked && step.kind === 'expect') {
        worked.checks.push({ kind: 'check', step, req: step.req, label: step.label, at: index, scene: n.pathKey, worked });
        continue;
      }
      worked = null;
      if (step.kind === 'load-skill' && ((def.skills || {})[step.skill] || {}).delivery === 'plugin') { skills.push(step.skill); continue; }
      if (step.kind === 'stop') stopped = true;
      let item;
      if (step.kind === 'call') {
        const ev = events.find((e) => e.type === 'tool' && e.step === index) || {};
        item = { kind: 'call', step, tool: step.tool, args: ev.args || {}, error: ev.error || null };
        // Signing in and sending the call again is the client's doing: the agent makes one call and gets the second answer.
        const since = turn ? turn.items.slice(turn.items.findLastIndex((x) => x.kind === 'call' || x.kind === 'retry')) : [];
        if (since.length && since[0].step.tool === step.tool && since.some((x) => x.step.kind === 'authorize')) item = { kind: 'retry', step };
      } else if (step.kind === 'expect') item = { kind: 'check', step, req: step.req, label: step.label };
      else if (isWorld(step) || PACE.has(step.kind)) item = { kind: 'world', step };
      else { unplayed.push(step.kind === 'worker' ? 'losing a worker' : step.kind); continue; }
      Object.assign(item, { at: index, scene: n.pathKey });
      // Calls before any message belong to no turn: they are part of the starting state.
      if (!turn && item.kind === 'call') item = { kind: 'world', step };
      if (!turn || (stopped && item.kind !== 'call')) before.push(item);
      else { turn.items.push(...before.splice(0), item); stopped = false; }
    }
  }
  if (turn) turn.after = before; // after the last message is done
  // What these tell the agent reaches a played one only when its harness runs them (hookAnswer).
  const hooks = events.filter((e) => e.type === 'hook' && (e.parts || []).length).map((e) => e.event);
  return { turns, team, skills, unplayed: [...new Set(unplayed)], hooks: [...new Set(hooks)] };
}

// The kinds of step a run could not play: always some of them, and workers and plugin skills too unless the run followed the
// workers and gave the agent the skills, as "rehearsal test" does.
function notPlayed(script, entries = []) {
  const given = entries.filter((e) => e.type === 'skills').flatMap((e) => e.given);
  return [...script.unplayed, ...(script.skills.some((s) => !given.includes(s)) ? ['load-skill'] : []), ...(script.team.length && !entries.some((e) => e.type === 'tracked') ? ['worker'] : [])];
}

export function promptCases(loaded, { scene, approved } = {}) {
  const { S, def } = loaded;
  const status = new Map(summarizeReview(loaded, loaded.review || { paths: {} }).items.map((x) => [x.id, x.reviewStatus]));
  const targets = scene ? [findScene(loaded, scene)] : S.nodes(def).filter((n) => n.leaf);
  return targets.map((n) => {
    const script = scriptOf(loaded, n);
    const { turns } = script;
    const unplayed = notPlayed(script);
    return {
      scene: n.pathKey,
      title: n.title,
      approved: n.chain.every((x) => status.get(x.id) === 'approved'),
      turns: turns.map((t) => ({ prompt: t.prompt, calls: t.items.filter((x) => x.kind === 'call').map((x) => x.tool) })),
      ...(unplayed.length ? { unplayed } : {}),
    };
  }).filter((c) => c.turns.length && (!approved || c.approved));
}

export function readJournal(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
export function record(loaded, node, file, entry) {
  const entries = readJournal(file);
  const open = entries[0];
  if (open && (open.scene !== node.pathKey || open.sim_sha256 !== loaded.sha256)) {
    throw new Error(`${file} was recorded for ${open.scene === node.pathKey ? 'another version of the sim' : `the scene "${open.scene}"`}; use a new journal`);
  }
  if (!open) appendFileSync(file, `${JSON.stringify({ type: 'open', scene: node.pathKey, sim_sha256: loaded.sha256 })}\n`);
  appendFileSync(file, `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`);
}
const startedTurns = (entries) => entries.filter((e) => e.type === 'turn').length;

// The turns that ran, each with the calls the agent made, and those among what its workers did and the script's Stops it was told of (did). A call before any turn was started opens the first.
function turnsRun(script, entries) {
  const ran = [];
  for (const e of entries) {
    if (e.type === 'turn' || (e.type === 'call' && !ran.length)) ran.push({ turn: script.turns[ran.length], calls: [], did: [] });
    if (e.type === 'call') ran[ran.length - 1].calls.push(e);
    if (ran.length && (e.type === 'call' || (e.type === 'worker' && e.what !== 'prompt') || (e.type === 'hook' && e.event === 'Stop' && e.text))) ran[ran.length - 1].did.push(e);
  }
  return ran;
}

// Pairs the calls made with the scripted ones by tool name, in order (longest common subsequence). Of several calls
// to one tool, the one whose arguments are closest to the script's is taken, then the one that was answered most like it.
function pair(scripted, made, alike = () => 0) {
  const best = Array.from({ length: scripted.length + 1 }, () => new Array(made.length + 1).fill(0));
  const score = (i, j) => {
    if (scripted[i].tool !== made[j].tool) return 0;
    const keys = new Set([...Object.keys(scripted[i].args || {}), ...Object.keys(made[j].args || {})]).size;
    const args = keys ? 1 - differs(scripted[i].args, made[j].args).length / keys : 1;
    return 1 + args / 1000 + alike(scripted[i], made[j]) / 1e6; // never worth a pair less
  };
  for (let i = scripted.length - 1; i >= 0; i--) {
    for (let j = made.length - 1; j >= 0; j--) {
      const s = score(i, j);
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], s ? best[i + 1][j + 1] + s : 0);
    }
  }
  const of = new Array(made.length).fill(-1);
  for (let i = 0, j = 0; i < scripted.length && j < made.length;) {
    const s = score(i, j);
    if (s && best[i][j] === best[i + 1][j + 1] + s) of[j++] = i++;
    else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  return of;
}

const callsOf = (turn) => turn.items.filter((x) => x.kind === 'call');

// Scripted calls the agent made, but not where the script has them: in another message, or in another order. Each is
// matched with a call nothing else accounts for; one in the same message first, then the closest arguments. A call that
// changes nothing counts in its own message only: reading something earlier does not stand in for reading it later.
function movedCalls({ S, def }, node, ran, pairs) {
  const changes = (s) => JSON.stringify(S.run(def, node.id, s.at).state) !== JSON.stringify(S.run(def, node.id, s.at + 1).state);
  const moved = new Map(); // the call made -> the scripted one
  const spare = ran.flatMap(({ calls }, t) => calls.map((call, j) => ({ call, t, j })).filter(({ j }) => pairs[t][j] < 0));
  ran.forEach(({ turn }, t) => {
    if (!turn) return;
    callsOf(turn).forEach((s, i) => {
      if (pairs[t].includes(i)) return;
      const cost = (x) => [Math.abs(x.t - t), differs(s.args, x.call.args).length];
      const same = spare.filter((x) => x.call.tool === s.tool && !moved.has(x.call));
      const [hit] = same.filter((x) => x.t === t || changes(s))
        .sort((a, b) => cost(a)[0] - cost(b)[0] || cost(a)[1] - cost(b)[1]);
      if (hit) moved.set(hit.call, { item: s, turn: t });
    });
  });
  return moved;
}

// The engine steps for what has happened so far. World steps in the middle of a turn follow the scripted call they
// came after, once the agent has made it; the ones it never got to run when the turn is over.
function replaySteps(loaded, node, script, entries, { checks = false, alike } = {}) {
  const steps = [];
  const marks = []; // what each step is: { call }, { check } or { team }, a step of a worker
  const ran = turnsRun(script, entries);
  const team = crewOf(script.team, entries, pair);
  const early = new Set(); // put when the agent was told of a Stop, ahead of the message they stand before
  const put = (item) => {
    if (item.kind === 'call' || early.has(item)) return;
    steps.push(item.step);
    marks.push(item.kind === 'check' ? { check: item } : { retry: item.kind === 'retry' });
  };
  const notReached = [];
  // Live, only the next scripted call counts as reached, so an answer never depends on a later call.
  const pairs = ran.map(({ turn, calls }) => {
    if (!turn) return calls.map(() => -1);
    const scripted = callsOf(turn);
    let next = 0;
    return checks ? pair(scripted, calls, alike) : calls.map((c) => (scripted[next] && scripted[next].tool === c.tool ? next++ : -1));
  });
  const moved = checks ? movedCalls(loaded, node, ran, pairs) : new Map();
  const elsewhere = new Set([...moved.values()].map((x) => x.item));
  // The items after a scripted call (null: before the first), up to the next call.
  const after = (turn, item) => {
    const from = item ? turn.items.indexOf(item) + 1 : 0;
    const to = turn.items.findIndex((x, k) => k >= from && x.kind === 'call');
    return turn.items.slice(from, to < 0 ? undefined : to);
  };
  ran.forEach(({ turn, did }, t) => {
    const last = t === ran.length - 1;
    if (!turn) return;
    turn.before.forEach(put);
    steps.push(turn.user);
    marks.push({});
    const scripted = callsOf(turn);
    const of = pairs[t];
    after(turn, null).forEach(put);
    let j = -1;
    did.forEach((c) => {
      // A Stop that sent the agent back comes before what it did next, also where the script goes on with the next message.
      if (c.type === 'hook') {
        const next = script.turns[t + 1] ? script.turns[t + 1].before : turn.after;
        const stop = next.findIndex((x) => x.at === c.step);
        if (stop < 0) return;
        const end = next.findIndex((x, k) => k > stop && x.kind !== 'check');
        for (const item of next.slice(0, end < 0 ? undefined : end)) { put(item); early.add(item); }
        return;
      }
      if (c.type === 'worker') { for (const [step, mark] of team.play(loaded.S, c, checks)) { steps.push(step); marks.push(mark); } return; }
      j += 1;
      steps.push(loaded.S.steps.call(c.tool, c.args));
      const from = moved.get(c);
      marks.push({ call: c, turn: t, scripted: of[j] < 0 ? null : scripted[of[j]], moved: from || null });
      if (of[j] >= 0) after(turn, scripted[of[j]]).forEach(put);
      // What the script checks after a call holds wherever the agent made it.
      else if (from) after(ran[from.turn].turn, from.item).filter((x) => x.kind === 'check').forEach(put);
    });
    scripted.forEach((s, i) => {
      if (of.includes(i)) return;
      for (const item of after(turn, s)) {
        if (item.kind === 'check') { if (!elsewhere.has(s)) notReached.push(item); }
        else if (!last || checks) put(item);
      }
    });
    if (last && checks && ran.length === script.turns.length) turn.after.forEach(put);
  });
  if (checks) for (const x of script.team) if (!team.crew.some((w) => [...w.of.values()].includes(x))) notReached.push(...x.checks);
  return { steps, marks, ran, notReached, elsewhere, crew: team.crew };
}

// What the script's hook tells the agent when its harness runs the hook, or null. The words are the script's own, and
// each is said once: SessionStart's before the message it comes ahead of, and Stop's when the script sends the agent
// back to work. That one is left out while calls the script has before it are still to be made, and when the agent has
// already gone on to the calls after it. Every time a hook runs is put in the journal.
export function hookAnswer(loaded, node, file, event) {
  const entries = readJournal(file);
  const { turns } = scriptOf(loaded, node);
  const t = startedTurns(entries) - 1;
  const turn = turns[t];
  let step = null;
  let text = null;
  if (turn && HOOKS.includes(event)) {
    const mine = entries.slice(entries.findLastIndex((e) => e.type === 'turn') + 1);
    const told = mine.filter((e) => e.type === 'hook' && e.event === event && e.text).map((e) => e.step);
    const events = loaded.S.run(loaded.def, node.id).events;
    const said = events.filter((e) => e.type === 'hook' && e.event === event && !e.async && !e.actor && e.raw && (e.parts || []).length && !told.includes(e.step));
    if (event === 'SessionStart') {
      const from = t ? turns[t - 1].at : -1;
      const now = said.filter((e) => e.step > from && e.step < turn.at);
      if (now.length) { step = now[now.length - 1].step; text = now.map((e) => e.raw).join('\n'); }
      if (told.length) text = null; // a session can start again within a message, after a compaction say
    } else {
      const to = turns[t + 1] ? turns[t + 1].at : Infinity;
      const scripted = callsOf(turn);
      const calls = mine.filter((e) => e.type === 'call').map((e) => e.tool);
      const count = (list, tool) => list.filter((x) => x === tool).length;
      let next = 0;
      for (const tool of calls) if (scripted[next] && scripted[next].tool === tool) next += 1;
      const reached = Math.max(-1, next ? scripted[next - 1].at : -1, ...told);
      const hit = said.find((e) => e.step > turn.at && e.step < to && e.step > reached && events.some((x) => x.type === 'turn-end' && x.step === e.step && x.continues));
      const due = hit ? scripted.filter((c) => c.at < hit.step).map((c) => c.tool) : [];
      if (hit && due.every((tool) => count(calls, tool) >= count(due, tool))) { step = hit.step; text = hit.raw; }
    }
  }
  record(loaded, node, file, { type: 'hook', event, text, ...(text ? { step } : {}) });
  return text;
}

// Runs one tool call for the agent, or for its worker: the MCP result the sim returns for it, given everything before.
export function callTool(loaded, node, script, entries, tool, args, worker) {
  const { S, def } = loaded;
  const { steps, marks } = replaySteps(loaded, node, script, [...entries, callEntry(tool, args, worker)]);
  const called = marks.findLastIndex((m) => (worker ? m.team : m.call));
  const index = worker ? called : Math.max(called, marks.findLastIndex((m) => m.retry));
  const run = S.run(def, node.id, 0, steps.slice(0, index + 1));
  // An async tool answers with a task: that event carries the tool result instead.
  const at = run.events.filter((e) => e.step === index);
  const ev = at.findLast((e) => e.type === 'tool' || e.type === 'worker') || at.findLast((e) => (e.parts || []).some((p) => /tool_result/.test(p.role)));
  if (!ev) throw new Error(`the sim gave no result for ${tool}`);
  const wired = ev.wire && ev.wire.findLast((w) => w.msg && w.msg.result && w.msg.result.content);
  if (wired) {
    const { content, isError, structuredContent } = wired.msg.result;
    return { content, ...(structuredContent !== undefined ? { structuredContent } : {}), ...(isError ? { isError } : {}) };
  }
  const text = ev.resultText ?? (ev.type === 'worker' ? ev.error : ev.parts.findLast((p) => /tool_result/.test(p.role)).text);
  return { content: [{ type: 'text', text: ev.error ? text.replace(/^Error: /, '') : text }], ...(ev.error ? { isError: true } : {}) };
}

const callEntry = (tool, args, worker) => (worker ? { type: 'worker', what: 'call', agent: worker, tool, args } : { type: 'call', tool, args });

const differs = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((k) => JSON.stringify((a || {})[k]) !== JSON.stringify((b || {})[k]));

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const shown = (tool, args) => `${tool}(${clip(JSON.stringify(args || {}), 300)})`;
export const namedCalls = (calls) => {
  const out = [];
  for (const c of calls) { // the same tool several times running is said once, with the count
    const last = out[out.length - 1];
    if (last && last.tool === c.call.tool) last.n += 1;
    else out.push({ tool: c.call.tool, n: 1 });
  }
  const text = out.slice(0, 12).map((x) => (x.n > 1 ? `${x.tool} ×${x.n}` : x.tool)).join(', ');
  return out.length > 12 ? `${text} and ${out.length - 12} more` : text;
};

// How many calls the script does not have an agent may make in a row. Looking around is not wandering: only one long
// unbroken detour is, however many short ones there were.
export const ALLOW_EXTRA = 7;

const DIVERGED = {
  missed: 'A scripted call was never made',
  moved: 'A scripted call was made somewhere else',
  extra: 'More calls than the script needs',
  failed: 'A scripted call was refused',
  check: 'A check of the script failed',
  worker: 'A worker did not do its part',
};

// The first point where the run leaves the script, or null: the first scripted call missed or refused. Without one, the first
// call made elsewhere or the extra calls passing the allowance; a failed check comes before too many extra calls.
function firstDivergence({ ran, made, elsewhere, failedChecks, allowExtra }) {
  let mild = null; // it came back to the script from this one
  for (let t = 0; t < ran.length; t++) {
    const { turn } = ran[t];
    if (!turn) continue;
    const scripted = callsOf(turn);
    const mine = made.filter((m) => m.turn === t);
    const say = (kind, at, expected, actual) => ({ kind, title: DIVERGED[kind], turn: t + 1, scene: at.scene, step: at.at, type: at === turn ? 'user' : 'tool', expected, actual });
    let done = -1; // the last scripted call paired so far
    let gap = [];
    for (const m of [...mine, null]) {
      if (m && !m.scripted) { gap.push(m); continue; }
      const i = m ? scripted.indexOf(m.scripted) : scripted.length;
      const skipped = scripted.slice(done + 1, i);
      const here = scripted[i] || scripted[done] || turn;
      const then = m ? `went on to ${m.call.tool}` : 'ended its turn';
      const did = gap.length ? `Called ${namedCalls(gap)}, then ${then}` : `${then[0].toUpperCase()}${then.slice(1)}`;
      const missed = skipped.find((s) => !elsewhere.has(s));
      if (missed) return say('missed', missed, `Calls ${shown(missed.tool, missed.args)}`, `${did} without it.`);
      if (skipped.length) {
        const s = skipped[0];
        const at = made.find((x) => x.moved && x.moved.item === s);
        mild ||= say('moved', s, `Calls ${shown(s.tool, s.args)} here`, at.turn === t ? 'Called it in this message, in another order.' : `Called it in message ${at.turn + 1}.`);
      }
      const early = gap.find((x) => x.moved && x.moved.turn !== t);
      if (early) mild ||= say('moved', here, `Calls ${early.call.tool} in message ${early.moved.turn + 1}`, `Called it already in message ${t + 1}: ${shown(early.call.tool, early.call.args)}`);
      let detour = 0;
      let extras = 0; // the longest stretch of them in this gap
      for (const x of gap) { detour = x.moved ? 0 : detour + 1; extras = Math.max(extras, detour); }
      if (extras > allowExtra) mild ||= say('extra', here, scripted[i] ? `Calls ${shown(scripted[i].tool, scripted[i].args)}` : 'Makes no more calls in this message', `${did}. That is ${extras} calls the script does not have (${allowExtra} allowed).`);
      if (m && m.error && !m.scripted.error) return say('failed', m.scripted, `Calls ${shown(m.scripted.tool, m.scripted.args)}`, `${shown(m.call.tool, m.call.args)} was refused: ${clip(m.error.split('\n')[0], 300)}`);
      done = i;
      gap = [];
    }
  }
  const c = failedChecks[0];
  if (!c || (mild && mild.kind === 'moved')) return mild;
  const turn = (c.worked && ran[c.worked.turn] && ran[c.worked.turn].turn) || ran.map((x) => x.turn).find((x) => x && x.items.includes(c)) || ran.findLast((x) => x.turn).turn;
  const at = turn.items.slice(0, Math.max(0, turn.items.indexOf(c))).findLast((x) => x.kind === 'call') || turn;
  return { kind: 'check', title: DIVERGED.check, turn: ran.findIndex((x) => x.turn === turn) + 1, scene: at.scene, step: at.at, type: at === turn ? 'user' : 'tool', expected: `${c.req}: ${c.label}`, actual: 'Made the scripted calls, but this does not hold.' };
}

// The first step of the script the run cannot do without and no worker did, as a place the run left the script.
function lostWorker(workers, shell) {
  const [lost] = lostSteps(workers);
  if (!lost) return null;
  const { worker, row } = lost;
  const others = workers.filter((w) => w.extra).length;
  const instead = shell.length ? ` It started another agent in the shell: ${clip(shell[0], 200)}` : others ? ` It started ${others} worker${others === 1 ? '' : 's'} the script does not have.` : '';
  const [expected, actual] = {
    start: [`Starts ${worker}: ${clip(row.script.text || '', 200)}`, 'Never started it.'],
    message: [`Sends ${worker} a message: ${clip(row.script.text || '', 200)}`, 'Never sent it one.'],
    call: [`${worker} calls ${row.what === 'call' ? shown(row.script.tool, row.script.args) : ''}`, row.kind === 'failed' ? `It was refused: ${clip(row.agent.result.split('\n')[0], 300)}` : 'It never did.'],
  }[row.what];
  return { kind: 'worker', title: DIVERGED.worker, turn: row.turn + 1, scene: row.scene, step: row.step, type: 'worker', expected, actual: `${actual}${row.kind === 'failed' ? '' : instead}` };
}

export const distanceText = (d) => {
  const extra = [d.repeats && `${d.repeats} to tools the script uses`, d.unscripted && `${d.unscripted} to tools it never uses`].filter(Boolean).join(', ');
  return `${d.made} of ${d.scripted} scripted calls made${d.moved ? ` (${d.moved} in another place)` : ''}, ${d.missed} missed, ${d.extra} extra${extra ? ` (${extra})` : ''}`;
};

// A script that makes the same call again and again, to read where it stands, says which one a call stands for only by the
// answer. This gives how much of the answers' lines two calls share, 0 to 1, or nothing where no tool is scripted twice.
function answersAlike(loaded, node, script, entries) {
  const { S, def } = loaded;
  const twice = new Set(script.turns.flatMap((t) => { const tools = callsOf(t).map((c) => c.tool); return tools.filter((x, i) => tools.indexOf(x) !== i); }));
  if (!twice.size) return undefined;
  const { steps, marks } = replaySteps(loaded, node, script, entries, { checks: true });
  const lines = (events, step) => new Set(answerText(events.filter((e) => e.step === step)).split('\n'));
  const { events } = S.run(def, node.id, 0, steps);
  const got = new Map(marks.map((m, i) => [m.call, i]).filter(([call]) => call && twice.has(call.tool)).map(([call, i]) => [call, lines(events, i)]));
  const scripted = S.run(def, node.id).events;
  const said = new Map(script.turns.flatMap(callsOf).filter((c) => twice.has(c.tool)).map((c) => [c, lines(scripted, c.at)]));
  return (item, call) => {
    const [a, b] = [said.get(item), got.get(call)];
    if (!a || !b) return 0;
    const both = [...a].filter((x) => b.has(x)).length;
    return both / (a.size + b.size - both);
  };
}

// What the agent did against what the path scripts. On the path: every scripted call was made, failed only where the
// script has it fail, and every check on the way holds. A call made in another message or order is reported, and so
// are calls the script does not have; neither takes the agent off the path.
// results adds to each call what the sim answered and the scripted step it stands for.
export function pathReport(loaded, node, script, entries, { allowExtra = ALLOW_EXTRA, results = false } = {}) {
  const { S, def } = loaded;
  const { steps, marks, ran, notReached, elsewhere, crew } = replaySteps(loaded, node, script, entries, { checks: true, alike: answersAlike(loaded, node, script, entries) });
  const run = S.run(def, node.id, 0, steps);
  const unplayed = notPlayed(script, entries);
  const shell = entries.filter((e) => e.type === 'shell').map((e) => e.command);
  const at = new Map(marks.map((m, i) => [m.team, i]));
  const stateAt = (n) => JSON.stringify(S.run(def, node.id, n).state);
  const workers = unplayed.includes('worker') || !(script.team.length || crew.length) ? null : workerRows(script.team, crew, {
    ran: ran.length, differs, changes: (x) => stateAt(x.at) !== stateAt(x.at + 1),
    eventOf: (e) => run.events.find((x) => x.type === 'worker' && x.step === at.get(e)),
  });
  const notRun = script.hooks.filter((h) => !entries.some((e) => e.type === 'hook' && e.event === h));
  const errorAt = (i) => (run.events.findLast((e) => e.step === i && e.type === 'tool') || {}).error || null;
  const checks = marks.map((m, i) => ({ m, i })).filter(({ m }) => m.check).map(({ m, i }) => {
    const c = run.checks.find((x) => x.step === i && x.label === m.check.label);
    return { req: m.check.req, label: m.check.label, status: c && c.pass ? 'pass' : 'fail' };
  });
  const broken = run.checks.filter((c) => c.kind === 'invariant' && !c.pass).map((c) => ({ req: c.req, label: c.label, status: 'fail', kind: 'invariant' }));
  const made = marks.map((m, i) => ({ ...m, i })).filter((m) => m.call).map((m) => ({ ...m, error: errorAt(m.i) }));
  const turns = script.turns.map((turn, t) => {
    const mine = made.filter((m) => m.turn === t);
    return {
      prompt: turn.prompt,
      ran: t < ran.length,
      calls: mine.map((m) => {
        const { error } = m;
        const s = m.scripted || (m.moved && m.moved.item);
        return {
          tool: m.call.tool, args: m.call.args, scripted: Boolean(m.scripted),
          ...(results ? { step: s ? s.at : null, result: answerText(run.events.filter((e) => e.step === m.i)) } : {}),
          ...(m.moved ? { scriptedInTurn: m.moved.turn + 1 } : {}),
          ...(s && differs(s.args, m.call.args).length ? { argsDiffer: differs(s.args, m.call.args) } : {}),
          ...(error ? { error, ...(s && s.error ? { errorScripted: true } : {}) } : {}),
        };
      }),
      missing: turn.items.filter((x) => x.kind === 'call' && !elsewhere.has(x) && !mine.some((m) => m.scripted === x)).map((x) => x.tool),
    };
  });
  const later = script.turns.slice(ran.length).flatMap((t) => [...t.before, ...t.items]).filter((x) => x.kind === 'check');
  const all = [...checks, ...broken, ...[...notReached, ...later].map((c) => ({ req: c.req, label: c.label, status: 'not reached' }))];
  const off = turns.findIndex((t) => !t.ran || t.missing.length || t.calls.some((c) => (c.scripted || c.scriptedInTurn) && c.error && !c.errorScripted));
  const onPath = off < 0 && !lostSteps(workers || []).length && all.every((c) => c.status === 'pass');
  const known = new Set(script.turns.flatMap(callsOf).map((x) => x.tool));
  const extra = made.filter((m) => !m.scripted && !m.moved);
  const missed = turns.reduce((n, t) => n + (t.ran ? t.missing.length : 0), 0);
  const scripted = ran.reduce((n, r) => n + (r.turn ? callsOf(r.turn).length : 0), 0);
  const repeats = extra.filter((m) => known.has(m.call.tool)).length;
  const distance = { scripted, made: scripted - missed, moved: elsewhere.size, missed, extra: extra.length, repeats, unscripted: extra.length - repeats };
  // With steps nobody could play, a failed check says nothing about the agent.
  const failedChecks = unplayed.length ? [] : marks.filter((m, i) => m.check && !run.checks.some((x) => x.step === i && x.label === m.check.label && x.pass)).map((m) => m.check);
  let diverged = firstDivergence({ ran, made, elsewhere, failedChecks, allowExtra });
  const lost = lostWorker(workers || [], shell);
  if (lost && (!diverged || ['moved', 'extra', 'check'].includes(diverged.kind) || lost.step < diverged.step)) diverged = lost;
  return {
    scene: node.pathKey, onPath, ...(off < 0 ? {} : { leftInTurn: off + 1 }), distance, ...(diverged ? { firstDivergence: diverged } : {}), turns, checks: all,
    ...(workers ? { workers } : {}), ...(shell.length ? { shell } : {}), ...(unplayed.length ? { unplayed } : {}), ...(notRun.length ? { hooksNotRun: notRun } : {}),
  };
}

// A worker's step in words that tell it from the scene's others; ui.js says the same to find it again.
const workerStep = (e) => `${e.worker} ${e.what}${e.what === 'call' ? ` ${e.tool}(${JSON.stringify(e.args)})` : ''}`;

// The finding a run leaves on the review page: where it first left the script, on the scene and step that own it.
export function findingOf(loaded, report, entries, { model = null, author = 'agent', reply = null } = {}) {
  const d = report.firstDivergence;
  if (!d) return null;
  const { S, def } = loaded;
  const owner = S.nodes(def).find((n) => n.pathKey === d.scene);
  // What that step is, and which of the scene's equal ones, so the page still finds it when the script has changed around it.
  const { events } = S.run(def, S.nodes(def).find((n) => n.pathKey === report.scene).id);
  const what = (e) => (e.type === 'tool' ? `${e.tool}(${JSON.stringify(e.args)})` : e.type === 'worker' ? workerStep(e) : e.text);
  const here = events.find((e) => e.step === d.step && e.type === d.type && !e.actor);
  const from = here ? events.findLastIndex((e) => e.type === 'scene' && e.step <= d.step) : -1;
  const at = here && { what: what(here), nth: events.slice(from + 1, events.indexOf(here)).filter((e) => e.type === d.type && !e.actor && what(e) === what(here)).length };
  const first = entries.find((e) => e.at);
  // Values the agent chose for itself up to that point are often why it went another way.
  const differed = report.turns.slice(0, d.turn).flatMap((t) => t.calls).filter((c) => c.argsDiffer).map((c) => `${c.tool}: ${c.argsDiffer.join(', ')}`);
  return {
    id: createHash('sha256').update(JSON.stringify([report.scene, author, model, entries])).digest('hex').slice(0, 12),
    path: report.scene, scene: d.scene, step: d.step, type: d.type, ...(at ? { at } : {}), traceHash: S.analyze(def).hashes[owner.id],
    author, model, run: first ? first.at : null, // journals written before calls were timed
    kind: d.kind, title: d.title, message: d.turn, expected: d.expected, actual: d.actual,
    ...(differed.length ? { argsDiffer: [...new Set(differed)].slice(0, 12) } : {}),
    ...(reply ? { reply: clip(String(reply), 4000) } : {}),
    distance: report.distance, ...(report.hooksNotRun ? { hooksNotRun: report.hooksNotRun } : {}),
  };
}

// What a call's events say the agent was told.
const answerText = (events) => {
  const ev = events.findLast((e) => e.type === 'tool') || events.findLast((e) => (e.parts || []).some((p) => /tool_result/.test(p.role)));
  if (!ev) return '';
  return clip(ev.resultText !== undefined ? String(ev.resultText) : String((ev.parts.findLast((p) => /tool_result/.test(p.role)) || {}).text ?? ''), 6000);
};

// The run beside the script, message by message, for the test page. Rows are in the order things happened; a scripted
// call nobody made sits where the script has it. at: the row (or the message) where the run first left the script.
export function flowOf(loaded, node, entries, { allowExtra = ALLOW_EXTRA } = {}) {
  const script = scriptOf(loaded, node);
  const r = pathReport(loaded, node, script, entries, { allowExtra, results: true });
  const events = loaded.S.run(loaded.def, node.id).events;
  const said = (x) => ({ tool: x.tool, args: x.args, result: answerText(events.filter((e) => e.step === x.at)), ...(x.error ? { error: true } : {}) });
  const d = r.firstDivergence;
  let extras = 0;
  // What a hook told the agent sits where it was told, among the calls.
  const told = [];
  for (const e of entries) {
    if (e.type === 'turn' || (e.type === 'call' && !told.length)) told.push([]);
    if (e.type === 'call') told.at(-1).push(null);
    else if (e.type === 'hook' && e.text && told.length) told.at(-1).push({ kind: 'hook', event: e.event, text: e.text });
  }
  const elsewhere = new Set(r.turns.flatMap((t) => t.calls).filter((c) => c.scriptedInTurn).map((c) => c.step));
  const turns = script.turns.map((turn, t) => {
    const { ran, calls } = r.turns[t];
    const scripted = callsOf(turn);
    const rows = [];
    let next = 0;
    const upTo = (end) => {
      for (; next < end; next++) rows.push({ kind: !ran ? 'not reached' : elsewhere.has(scripted[next].at) ? 'moved' : 'missed', step: scripted[next].at, script: said(scripted[next]) });
    };
    const mine = told[t] || [];
    const hooks = () => { while (mine.length && mine[0]) rows.push(mine.shift()); };
    for (const c of calls) {
      hooks();
      mine.shift(); // this call
      const agent = { tool: c.tool, args: c.args, result: c.result, ...(c.error ? { error: true } : {}) };
      if (c.scripted) {
        const i = scripted.findIndex((x) => x.at === c.step);
        upTo(i);
        rows.push({ kind: c.error && !c.errorScripted ? 'failed' : 'made', step: c.step, script: said(scripted[i]), agent, ...(c.argsDiffer ? { argsDiffer: c.argsDiffer } : {}) });
        next = i + 1;
        extras = 0;
      } else {
        extras = c.scriptedInTurn ? 0 : extras + 1;
        const here = d && d.kind === 'extra' && !c.scriptedInTurn && extras === allowExtra + 1;
        rows.push({ kind: c.scriptedInTurn ? 'moved' : 'extra', agent, ...(here ? { diverged: true } : {}) });
      }
    }
    hooks();
    upTo(scripted.length);
    return { prompt: turn.prompt, ran, rows };
  });
  if (d && !turns.some((t) => t.rows.some((x) => x.diverged))) {
    const turn = turns[d.turn - 1];
    (turn.rows.find((x) => x.script && x.step === d.step) || turn).diverged = true;
  }
  return turns;
}

// The calls of a run in order, the script's and the agent's, as the drawing counts them: { t, row }.
const unitsOf = (flow) => flow.flatMap((turn, t) => turn.rows.filter((row) => row.kind === 'extra' || row.script).map((row) => ({ t, row })));

// Every place a run left the script, as { u, n, end }: n scripted calls in a row from u on that it never made, within one
// message, or one that was refused. end: it made no scripted call after them.
export function leftAt(flow) {
  const units = unitsOf(flow);
  const never = (x) => ['missed', 'not reached'].includes(x.row.kind);
  const on = units.findLastIndex((x) => x.row.script && !never(x));
  const out = [];
  units.forEach((x, u) => {
    if (x.row.kind === 'failed') { out.push({ u, n: 1, end: false }); return; }
    if (!never(x)) return;
    const last = out.at(-1);
    const end = u > on;
    if (last && last.end && end) last.n += 1;
    else if (last && last.end === end && last.u + last.n === u && units[u - 1].t === x.t && never(units[u - 1])) last.n += 1;
    else out.push({ u, n: 1, end });
  });
  return out;
}

// Those places in words, or the one place a run that missed nothing went another way. Each has the call it falls on (u, counted
// by unitsOf, or null for a message with none), its message, the last call before it that was on the script, what the script
// has next and what the agent did.
export function placesOf({ flow, report, result }) {
  const d = report && report.firstDivergence;
  if (!flow || !d || result === 'on script') return [];
  const units = unitsOf(flow);
  const place = (kind, u, t, more) => {
    const before = units.slice(0, u ?? units.findIndex((x) => x.t >= t)).findLast((x) => x.row.kind === 'made');
    return { kind, u, turn: t, last: before ? { ...before.row.agent, turn: before.t } : null, ...more };
  };
  const left = leftAt(flow);
  // What a worker did not do is about the message, not about one of the agent's own calls.
  const worker = d.kind === 'worker' ? [place('left', null, d.turn - 1, { cause: 'worker', why: d.title, expected: d.expected, actual: d.actual })] : [];
  if (!left.length && worker.length) return worker;
  if (!left.length) {
    const at = units.findIndex((x) => x.row.diverged);
    return [place(d.kind === 'extra' ? 'wandered' : 'left', at < 0 ? null : at, at < 0 ? d.turn - 1 : units[at].t, { cause: d.kind, why: d.title, expected: d.expected, actual: d.actual })];
  }
  const places = left.map(({ u, n, end }, i) => {
    const { t, row } = units[u];
    if (row.kind === 'failed') return place('left', u, t, { cause: 'failed', why: DIVERGED.failed, expected: `Calls ${shown(row.script.tool, row.script.args)}`, actual: `${shown(row.agent.tool, row.agent.args)} was refused: ${clip(String(row.agent.result).split('\n')[0], 300)}` });
    const { rows } = flow[t];
    const at = rows.indexOf(row);
    const from = rows.slice(0, at).findLastIndex((r) => r.script && r.agent) + 1;
    const other = rows.slice(from, at).filter((r) => r.agent).map((r) => ({ call: r.agent }));
    const next = rows.slice(at).find((r) => r.script && r.agent);
    const did = (then) => (other.length ? `Called ${namedCalls(other)}, then ${then}` : `${then[0].toUpperCase()}${then.slice(1)}`);
    const first = shown(row.script.tool, row.script.args);
    if (end && i) return place('stopped', u, t, { cause: 'missed', why: `${n} scripted call${n === 1 ? '' : 's'} still to go`, expected: `Calls ${first}${n > 1 ? `, and ${n - 1} more after it` : ''}`, actual: did('ended its turn.') });
    // The agent's own calls can sit between them: only the script's rows count.
    const more = units.slice(u + 1).filter((x) => x.row.script).slice(0, n - 1).map((x) => ({ call: x.row.script }));
    const them = n > 1 ? 'them' : 'it';
    return place('left', u, t, {
      cause: 'missed', why: n > 1 ? `${n} scripted calls were never made` : DIVERGED.missed,
      expected: `Calls ${first}${more.length ? `, then ${namedCalls(more)}` : ''}`,
      actual: did(next ? `went on to ${next.agent.tool} without ${them}.` : rows.some((r) => r.agent) ? `ended its turn without ${them}.` : 'called none of the server\'s tools and ended its turn.'),
    });
  });
  // A run that got there all the same only wandered at those places.
  return result === 'wandered' ? places.map((p) => ({ ...p, kind: 'wandered' })) : [...worker, ...places];
}

// What a run that left the script is shown when it is asked why: the script up to the last place it went another way, with
// what it did instead, and a little past it. Comes from the comparison alone; nobody judges anything here.
const PAST = 2;
export function whyText({ flow, report, result }) {
  const places = placesOf({ flow, report, result });
  if (!places.length) return null;
  const units = unitsOf(flow);
  const end = places.at(-1);
  const out = [];
  let [n, u, past, extra] = [0, 0, 0, []];
  const flush = () => { if (extra.length) out.push(`  + you called ${namedCalls(extra)}: not in the script`); extra = []; };
  const mark = (p) => { flush(); out.push(p.kind !== 'stopped' ? `  --> you left the script here. Expected: ${p.expected}. What happened: ${p.actual}` : `  --> you stopped here.${p.actual === 'Ended its turn.' ? '' : ` ${p.actual}`}`); };
  for (const [t, turn] of flow.entries()) {
    if (past >= PAST || t > end.turn + 1) break;
    out.push(`Prompt: "${turn.prompt}"`);
    for (const p of places) if (p.u === null && p.turn === t && p.cause !== 'worker') mark(p);
    for (const { row } of units.filter((x) => x.t === t)) {
      const here = places.filter((p) => p.u === u);
      const beyond = end.u !== null && u >= end.u;
      u += 1;
      if (row.kind === 'extra') { if (!beyond || here.length) extra.push({ call: row.agent }); here.forEach(mark); continue; }
      here.forEach(mark);
      flush();
      if (beyond && past++ >= PAST) break;
      const note = { made: '', missed: 'you did not call it', failed: 'it was refused', moved: 'you called it in another place', 'not reached': 'not reached' }[row.kind];
      n += 1;
      out.push(`  ${n}. ${row.script.tool}${beyond && row.kind !== 'made' ? '   (expected next)' : note ? `   (${note})` : ''}`);
    }
    for (const p of places) if (p.cause === 'worker' && p.turn === t) mark(p);
    flush();
  }
  return `This is the script you were tested against, up to where you went another way and a little past it. The test is still over: do not call any tools.

${out.join('\n')}

Answer in a few plain sentences each:
1. ${places.length > 1 ? 'For each place marked -->, what' : 'What'} in what you had read led you to do that instead? Quote it.
2. What should it have said, and where, for you to make the expected call${places.length > 1 ? 's' : ''}?
3. Is the script itself wrong here, or the files and set-up you were given? If so, how?`;
}

export function reportText(r) {
  const out = [r.onPath ? 'On the path.' : r.leftInTurn ? `Left the path in turn ${r.leftInTurn}.` : lostSteps(r.workers).length ? 'Left the path: a worker did not do its part.' : 'Every scripted call was made, but a check failed.', ''];
  r.turns.forEach((t, i) => {
    out.push(`Turn ${i + 1}${t.ran ? '' : ' (not run)'}: ${t.prompt}`);
    for (const c of t.calls) out.push(`  ${c.error && !c.errorScripted ? '✗' : c.scripted ? '✓' : c.scriptedInTurn ? '~' : '+'} ${c.tool}${c.scriptedInTurn ? `  (${c.scriptedInTurn === i + 1 ? 'in another order' : `scripted in message ${c.scriptedInTurn}`})` : ''}${c.argsDiffer ? `  (other ${c.argsDiffer.join(', ')})` : ''}${c.error ? `  ${c.error.split('\n')[0].slice(0, 160)}` : ''}`);
    for (const m of t.missing) out.push(`  - ${m}  (scripted, not called)`);
  });
  if (r.workers) out.push('', `Workers: ${workersText(r.workers)}`, ...workersDetail(r.workers).map((l) => `  ${l}`));
  if (r.shell) out.push('', `Agents started in the shell, which nothing here can follow: ${r.shell.map((c) => clip(c, 200)).join('; ')}`);
  const n = (s) => r.checks.filter((c) => c.status === s).length;
  out.push('', `Checks: ${n('pass')} passed, ${n('fail')} failed, ${n('not reached')} not reached`);
  for (const c of r.checks) if (c.status !== 'pass') out.push(`  ${c.status}: ${c.req}: ${c.label}`);
  out.push('', `Distance: ${distanceText(r.distance)}`);
  const d = r.firstDivergence;
  if (d) out.push('', `First leaves the script in message ${d.turn}, in "${d.scene}": ${d.title.toLowerCase()}.`, `  Script: ${d.expected}`, `  Agent:  ${d.actual}`);
  if (r.hooksNotRun) out.push('', `Hooks that add to the context in the script and that this agent did not get: ${r.hooksNotRun.join(', ')}`);
  if (r.unplayed) out.push('', `Not played (the harness's own part of the script): ${r.unplayed.join(', ')}`);
  return out.join('\n');
}

// The sim's tools behind MCP: initialize, tools/list, tools/call. by(id) names the worker that made a tool call, when the
// harness's hooks have told (createTeam); without it every call is the agent's own.
export function createPlayer(loaded, node, journal, { by = () => undefined } = {}) {
  const { S, def } = loaded;
  const script = scriptOf(loaded, node);
  const tools = S.apiSpec(def).tools.filter((t) => !t.unlisted).map((t) => ({
    name: t.name, description: t.doc, inputSchema: t.inputSchema,
    ...(t.title ? { title: t.title } : {}), ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}), ...(t.annotations ? { annotations: t.annotations } : {}),
  }));
  return (msg) => {
    if (msg.id === undefined) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: (msg.params || {}).protocolVersion || '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: def.server, version: '0.0.0-sim' }, ...(def.mcp && def.mcp.instructions ? { instructions: def.mcp.instructions } : {}) });
    }
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({ tools });
    if (msg.method === 'tools/call') {
      const { name, arguments: args = {}, _meta: meta = {} } = msg.params || {};
      const worker = by(meta['claudecode/toolUseId']);
      if (!Object.hasOwn(def.tools || {}, name)) {
        record(loaded, node, journal, callEntry(name, args, worker));
        return fail(-32602, `Unknown tool: ${name}`);
      }
      try {
        const result = callTool(loaded, node, script, readJournal(journal), name, args, worker);
        record(loaded, node, journal, callEntry(name, args, worker));
        return reply(result);
      } catch (err) {
        return fail(-32603, String((err && err.message) || err));
      }
    }
    return fail(-32601, `Method not found: ${msg.method}`);
  };
}

export function startTurn(loaded, node, journal) {
  const script = scriptOf(loaded, node);
  const n = startedTurns(readJournal(journal));
  if (n >= script.turns.length) return { done: true, turns: script.turns.length };
  record(loaded, node, journal, { type: 'turn' });
  return { done: false, turn: n + 1, turns: script.turns.length, prompt: script.turns[n].prompt };
}

function main(argv) {
  const value = (flag) => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1]; };
  const simPath = argv[0];
  const loaded = loadSim(simPath);
  loaded.review = readReview(resolve(simPath));
  if (argv.includes('--prompts')) {
    console.log(JSON.stringify({ sim: loaded.def.name, server: loaded.def.server, sim_sha256: loaded.sha256, cases: promptCases(loaded, { scene: value('--scene'), approved: argv.includes('--approved') }) }, null, 2));
    return;
  }
  if (!value('--scene') || !value('--journal')) throw new Error('--scene and --journal are needed');
  const node = findScene(loaded, value('--scene'));
  const journal = resolve(value('--journal'));
  if (argv.includes('--turn')) console.log(JSON.stringify(startTurn(loaded, node, journal)));
  else if (argv.includes('--path')) {
    const entries = readJournal(journal);
    const allowExtra = Number(value('--allow-extra') ?? ALLOW_EXTRA);
    if (!Number.isInteger(allowExtra) || allowExtra < 0) throw new Error('--allow-extra takes a whole number');
    const r = pathReport(loaded, node, scriptOf(loaded, node), entries, { allowExtra });
    let note = '';
    if (argv.includes('--findings')) {
      const open = entries.find((e) => e.type === 'open');
      if (!open) throw new Error(`${journal} has no run in it`);
      if (open.scene !== node.pathKey) throw new Error(`${journal} is a run of "${open.scene}"`);
      if (open.sim_sha256 !== loaded.sha256) throw new Error('the sim changed since this run, so its finding could land on the wrong step; run the agent again');
      let replies = [];
      if (value('--replies')) {
        replies = JSON.parse(readFileSync(resolve(value('--replies')), 'utf8'));
        if (!Array.isArray(replies)) throw new Error('--replies takes a JSON array: the agent\'s reply to each message, in order');
      }
      const found = findingOf(loaded, r, entries, { model: value('--model') || null, author: value('--author') || 'agent', reply: r.firstDivergence && replies[r.firstDivergence.turn - 1] });
      if (found) r.finding = addFinding(resolve(simPath), found);
      note = found ? `\n\nFinding written to ${findingsFilePath(simPath)}\n${findingText(r.finding)}` : '\n\nNo finding: the run did not leave the script. Findings of earlier runs are kept.';
    }
    console.log(value('--format') === 'json' ? JSON.stringify(r, null, 2) : reportText(r) + note);
    if (!r.onPath) process.exitCode = 1;
  } else if (argv.includes('--play')) {
    const handle = createPlayer(loaded, node, journal);
    createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
      if (!line.trim()) return;
      let out;
      try { out = handle(JSON.parse(line)); } catch (err) { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message || err) } }; }
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    });
  } else throw new Error('one of --prompts, --play, --turn or --path is needed');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`rehearsal: ${err.message}`); process.exit(2); }
}
