#!/usr/bin/env node
// Lets a real agent work through a sim: the sim's own tools as an MCP server, the prompts its scenes
// script, and a report of whether the agent took the scripted path.
//   node agent.mjs <file.sim.js> --prompts [--approved] [--scene S]     test cases as JSON
//   node agent.mjs <file.sim.js> --play --scene S --journal FILE        stdio MCP server
//   node agent.mjs <file.sim.js> --turn --scene S --journal FILE        start the next user turn, print its prompt
//   node agent.mjs <file.sim.js> --path --scene S --journal FILE [--format json]
// The journal is JSON lines: the turns started and the calls made. Every answer is the engine replaying that
// journal, so the agent gets what the sim returns, and a server restarted between turns carries on where it was.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, readReview } from './build.mjs';
import { summarizeReview } from './serve.mjs';

// What happens around the agent (others acting, sign-in, launch); replayed for it. The rest of what a scene may
// script (skills, elicitation, watchers...) is the harness's own doing, which a tools-only server cannot stand in for.
const isWorld = (st) => ['start', 'authorize', 'meanwhile', 'push'].includes(st.kind) || (st.kind === 'rest' && Boolean(st.actor));
// The script's own lines, turn ends and checks are replayed too: hooks and the clock run on them.
const PACE = new Set(['say', 'note', 'stop']);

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
  let before = [];
  let turn = null;
  let stopped = false;
  let at = 0;
  for (const n of node.chain) {
    at += 1; // the scene's own title step
    const title = { kind: 'world', step: { kind: 'scene', node: n } };
    if (turn && !stopped) turn.items.push(title);
    else before.push(title);
    for (const step of n.own) {
      const index = at++;
      if (step.kind === 'user') {
        turn = { prompt: step.text, user: step, before, items: [], after: [] };
        turns.push(turn);
        before = [];
        stopped = false;
        continue;
      }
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
      else { unplayed.push(step.kind); continue; }
      // Calls before any message belong to no turn: they are part of the starting state.
      if (!turn && item.kind === 'call') item = { kind: 'world', step };
      if (!turn || (stopped && item.kind !== 'call')) before.push(item);
      else { turn.items.push(...before.splice(0), item); stopped = false; }
    }
  }
  if (turn) turn.after = before; // after the last message is done
  return { turns, unplayed: [...new Set(unplayed)] };
}

export function promptCases(loaded, { scene, approved } = {}) {
  const { S, def } = loaded;
  const status = new Map(summarizeReview(loaded, loaded.review || { paths: {} }).items.map((x) => [x.id, x.reviewStatus]));
  const targets = scene ? [findScene(loaded, scene)] : S.nodes(def).filter((n) => n.leaf);
  return targets.map((n) => {
    const { turns, unplayed } = scriptOf(loaded, n);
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
function record(loaded, node, file, entry) {
  const entries = readJournal(file);
  const open = entries[0];
  if (open && (open.scene !== node.pathKey || open.sim_sha256 !== loaded.sha256)) {
    throw new Error(`${file} was recorded for ${open.scene === node.pathKey ? 'another version of the sim' : `the scene "${open.scene}"`}; use a new journal`);
  }
  if (!open) appendFileSync(file, `${JSON.stringify({ type: 'open', scene: node.pathKey, sim_sha256: loaded.sha256 })}\n`);
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
const startedTurns = (entries) => entries.filter((e) => e.type === 'turn').length;

// The turns that ran, each with the calls the agent made. A call before any turn was started opens the first.
function turnsRun(script, entries) {
  const ran = [];
  for (const e of entries) {
    if (e.type === 'turn' || (e.type === 'call' && !ran.length)) ran.push({ turn: script.turns[ran.length], calls: [] });
    if (e.type === 'call') ran[ran.length - 1].calls.push(e);
  }
  return ran;
}

// Pairs the calls made with the scripted ones by tool name, in order (longest common subsequence). Of several calls
// to one tool, the one whose arguments are closest to the script's is taken.
function pair(scripted, made) {
  const best = Array.from({ length: scripted.length + 1 }, () => new Array(made.length + 1).fill(0));
  const score = (i, j) => {
    if (scripted[i].tool !== made[j].tool) return 0;
    const keys = new Set([...Object.keys(scripted[i].args || {}), ...Object.keys(made[j].args || {})]).size;
    return 1 + (keys ? 1 - differs(scripted[i].args, made[j].args).length / keys : 1) / 1000; // never worth a pair less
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

// The engine steps for what has happened so far. World steps in the middle of a turn follow the scripted call they
// came after, once the agent has made it; the ones it never got to run when the turn is over.
function replaySteps(loaded, script, entries, { checks = false } = {}) {
  const steps = [];
  const marks = []; // what each step is: { call } or { check }
  const ran = turnsRun(script, entries);
  const put = (item) => {
    if (item.kind === 'call') return;
    steps.push(item.step);
    marks.push(item.kind === 'check' ? { check: item } : { retry: item.kind === 'retry' });
  };
  const notReached = [];
  ran.forEach(({ turn, calls }, t) => {
    const last = t === ran.length - 1;
    if (!turn) return;
    turn.before.forEach(put);
    steps.push(turn.user);
    marks.push({});
    const scripted = turn.items.filter((x) => x.kind === 'call');
    // Live, only the next scripted call counts as reached, so an answer never depends on a later call.
    let next = 0;
    const of = checks ? pair(scripted, calls) : calls.map((c) => (scripted[next] && scripted[next].tool === c.tool ? next++ : -1));
    const following = (i) => { // the items after scripted call i (-1: before the first), up to the next call
      const from = i < 0 ? 0 : turn.items.indexOf(scripted[i]) + 1;
      const to = turn.items.findIndex((x, k) => k >= from && x.kind === 'call');
      return turn.items.slice(from, to < 0 ? undefined : to);
    };
    following(-1).forEach(put);
    calls.forEach((c, j) => {
      steps.push(loaded.S.steps.call(c.tool, c.args));
      marks.push({ call: c, turn: t, scripted: of[j] < 0 ? null : scripted[of[j]] });
      if (of[j] >= 0) following(of[j]).forEach(put);
    });
    scripted.forEach((s, i) => {
      if (of.includes(i)) return;
      for (const item of following(i)) {
        if (item.kind === 'check') notReached.push(item);
        else if (!last || checks) put(item);
      }
    });
    if (last && checks && ran.length === script.turns.length) turn.after.forEach(put);
  });
  return { steps, marks, ran, notReached };
}

// Runs one tool call for the agent: the MCP result the sim returns for it, given everything before.
export function callTool(loaded, node, script, entries, tool, args) {
  const { S, def } = loaded;
  const { steps, marks } = replaySteps(loaded, script, [...entries, { type: 'call', tool, args }]);
  const called = marks.findLastIndex((m) => m.call);
  const index = Math.max(called, marks.findLastIndex((m) => m.retry));
  const run = S.run(def, node.id, 0, steps.slice(0, index + 1));
  // An async tool answers with a task: that event carries the tool result instead.
  const at = run.events.filter((e) => e.step === index);
  const ev = at.findLast((e) => e.type === 'tool') || at.findLast((e) => (e.parts || []).some((p) => /tool_result/.test(p.role)));
  if (!ev) throw new Error(`the sim gave no result for ${tool}`);
  const wired = ev.wire && ev.wire.findLast((w) => w.msg && w.msg.result && w.msg.result.content);
  if (wired) {
    const { content, isError, structuredContent } = wired.msg.result;
    return { content, ...(structuredContent !== undefined ? { structuredContent } : {}), ...(isError ? { isError } : {}) };
  }
  const text = ev.resultText !== undefined ? ev.resultText : ev.parts.findLast((p) => /tool_result/.test(p.role)).text;
  return { content: [{ type: 'text', text: ev.error ? text.replace(/^Error: /, '') : text }], ...(ev.error ? { isError: true } : {}) };
}

const differs = (a, b) => [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].filter((k) => JSON.stringify((a || {})[k]) !== JSON.stringify((b || {})[k]));

// What the agent did against what the path scripts. On the path: every scripted call was made, in order, failed only
// where the script has it fail, and every check on the way holds. Other calls are listed, not held against it.
export function pathReport(loaded, node, script, entries) {
  const { S, def } = loaded;
  const { steps, marks, ran, notReached } = replaySteps(loaded, script, entries, { checks: true });
  const run = S.run(def, node.id, 0, steps);
  const errorAt = (i) => (run.events.findLast((e) => e.step === i && e.type === 'tool') || {}).error || null;
  const checks = marks.map((m, i) => ({ m, i })).filter(({ m }) => m.check).map(({ m, i }) => {
    const c = run.checks.find((x) => x.step === i && x.label === m.check.label);
    return { req: m.check.req, label: m.check.label, status: c && c.pass ? 'pass' : 'fail' };
  });
  const broken = run.checks.filter((c) => c.kind === 'invariant' && !c.pass).map((c) => ({ req: c.req, label: c.label, status: 'fail' }));
  const made = marks.map((m, i) => ({ ...m, i })).filter((m) => m.call);
  const turns = script.turns.map((turn, t) => {
    const mine = made.filter((m) => m.turn === t);
    return {
      prompt: turn.prompt,
      ran: t < ran.length,
      calls: mine.map((m) => {
        const error = errorAt(m.i);
        return {
          tool: m.call.tool, args: m.call.args, scripted: Boolean(m.scripted),
          ...(m.scripted && differs(m.scripted.args, m.call.args).length ? { argsDiffer: differs(m.scripted.args, m.call.args) } : {}),
          ...(error ? { error, ...(m.scripted && m.scripted.error ? { errorScripted: true } : {}) } : {}),
        };
      }),
      missing: turn.items.filter((x) => x.kind === 'call' && !mine.some((m) => m.scripted === x)).map((x) => x.tool),
    };
  });
  const later = script.turns.slice(ran.length).flatMap((t) => [...t.before, ...t.items]).filter((x) => x.kind === 'check');
  const all = [...checks, ...broken, ...[...notReached, ...later].map((c) => ({ req: c.req, label: c.label, status: 'not reached' }))];
  const off = turns.findIndex((t) => !t.ran || t.missing.length || t.calls.some((c) => c.scripted && c.error && !c.errorScripted));
  const onPath = off < 0 && all.every((c) => c.status === 'pass');
  return { scene: node.pathKey, onPath, ...(off < 0 ? {} : { leftInTurn: off + 1 }), turns, checks: all, ...(script.unplayed.length ? { unplayed: script.unplayed } : {}) };
}

export function reportText(r) {
  const out = [r.onPath ? 'On the path.' : r.leftInTurn ? `Left the path in turn ${r.leftInTurn}.` : 'Every scripted call was made, but a check failed.', ''];
  r.turns.forEach((t, i) => {
    out.push(`Turn ${i + 1}${t.ran ? '' : ' (not run)'}: ${t.prompt}`);
    for (const c of t.calls) out.push(`  ${c.error && !c.errorScripted ? '✗' : c.scripted ? '✓' : '+'} ${c.tool}${c.argsDiffer ? `  (other ${c.argsDiffer.join(', ')})` : ''}${c.error ? `  ${c.error.split('\n')[0].slice(0, 160)}` : ''}`);
    for (const m of t.missing) out.push(`  - ${m}  (scripted, not called)`);
  });
  const n = (s) => r.checks.filter((c) => c.status === s).length;
  out.push('', `Checks: ${n('pass')} passed, ${n('fail')} failed, ${n('not reached')} not reached`);
  for (const c of r.checks) if (c.status !== 'pass') out.push(`  ${c.status}: ${c.req}: ${c.label}`);
  if (r.unplayed) out.push('', `Not played (the harness's own part of the script): ${r.unplayed.join(', ')}`);
  return out.join('\n');
}

// The sim's tools behind MCP: initialize, tools/list, tools/call.
export function createPlayer(loaded, node, journal) {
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
      const { name, arguments: args = {} } = msg.params || {};
      if (!Object.hasOwn(def.tools || {}, name)) {
        record(loaded, node, journal, { type: 'call', tool: name, args });
        return fail(-32602, `Unknown tool: ${name}`);
      }
      try {
        const result = callTool(loaded, node, script, readJournal(journal), name, args);
        record(loaded, node, journal, { type: 'call', tool: name, args });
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
    const r = pathReport(loaded, node, scriptOf(loaded, node), readJournal(journal));
    console.log(value('--format') === 'json' ? JSON.stringify(r, null, 2) : reportText(r));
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
