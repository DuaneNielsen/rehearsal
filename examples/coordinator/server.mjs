#!/usr/bin/env node
// A small MCP server to run a coordinator and its workers against: a museum plans exhibits, and each exhibit is one worker's topic.
//
//   node server.mjs --state exhibits.jsonl        (stdio)
//   node server.mjs --state exhibits.jsonl --under-way     is a worker expected to be at work? exit 0 yes, 1 no
//
// Beside the state it keeps exhibits.jsonl.events, one line for each thing the coordinator has to hear: a question for the
// owner, or a finished exhibit. A coordinator that nothing else wakes waits on that file; --under-way says when it has to.
//
// What makes the pattern work is here, not in the agents:
//   - the state is on the server, so a worker can be lost and another carry on from the same id;
//   - take_exhibit and finish_step answer with one task, so a worker needs only an id to start;
//   - an exhibit is held by one named worker, so two never work on the same one;
//   - one step is the owner's: the worker stops there, and the answer comes back through the coordinator.
//
// The state is a log of what happened, one JSON line each. Some harnesses start a server process for every worker, so
// every call reads the log again, under a lock.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const STEPS = [
  { key: 'theme', turn: 'worker', task: 'Decide what the exhibit is about. Result: one sentence.' },
  { key: 'objects', turn: 'worker', task: 'Choose three objects to show. Result: their names, separated by commas.' },
  { key: 'room', turn: 'owner', question: 'Which room should it be in: the Great Hall or the Attic?' },
  { key: 'label', turn: 'worker', task: 'Write the text for the wall. Result: two sentences that name the room and one of the objects.' },
];
const HELD_MS = 10 * 60_000; // a worker that has not called for this long no longer holds its exhibit

export function replay(lines) {
  const exhibits = new Map();
  for (const e of lines) {
    if (e.type === 'created') exhibits.set(e.id, { id: e.id, title: e.title, done: {}, worker: null, seen: 0 });
    const x = exhibits.get(e.id);
    if (!x) continue;
    x.last = Date.parse(e.at);
    if (e.worker) { x.worker = e.worker; x.seen = Date.parse(e.at); }
    if (e.type === 'finished') x.done[e.step] = e.result;
  }
  return exhibits;
}

export function createExhibits(path, { now = () => Date.now(), heldMs = HELD_MS } = {}) {
  const read = () => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const add = (e) => appendFileSync(path, `${JSON.stringify({ ...e, at: new Date(now()).toISOString(), pid: process.pid })}\n`);
  const stepOf = (x) => STEPS.find((s) => !(s.key in x.done)) || null;
  const held = (x) => !!x.worker && now() - x.seen < heldMs;
  const row = (x) => {
    const s = stepOf(x);
    return { exhibit_id: x.id, title: x.title, state: !s ? 'finished' : s.turn === 'owner' ? 'waiting for the owner' : 'work to do', worker: x.worker, ...(s && s.turn === 'owner' ? { question: s.question } : {}) };
  };
  const taskOf = (x) => {
    const s = stepOf(x);
    if (!s) return { ...row(x), next: 'Nothing: the exhibit is finished. Report that and stop.' };
    if (s.turn === 'owner') return { ...row(x), next: 'The owner has to answer the question. Report it, word for word, and stop.' };
    return { ...row(x), so_far: x.done, step: s.key, task: s.task, next: 'Do the task, then call finish_step.' };
  };
  const tell = (x) => {
    const s = stepOf(x);
    if (!s || s.turn === 'owner') appendFileSync(`${path}.events`, `${x.id} "${x.title}" ${s ? `has a question for the owner: ${s.question}` : 'is finished.'}\n`);
  };
  const refuse = (text) => { throw Object.assign(new Error(text), { refused: true }); };
  const find = (all, id) => all.get(id) || refuse(`There is no exhibit "${id}". list_exhibits shows them all.`);

  const tools = {
    list_exhibits: () => ({ exhibits: [...replay(read()).values()].map(row) }),
    create_exhibit: ({ title }) => {
      const all = replay(read());
      const same = [...all.values()].find((x) => x.title.toLowerCase() === title.trim().toLowerCase());
      if (same) return { ...row(same), note: 'It existed already; nothing was created.' };
      const id = `EX-${all.size + 1}`;
      add({ type: 'created', id, title: title.trim() });
      return row(replay(read()).get(id));
    },
    take_exhibit: ({ exhibit_id, worker, replace }) => {
      const x = find(replay(read()), exhibit_id);
      if (held(x) && x.worker !== worker && !replace) refuse(`${x.id} is held by ${x.worker}. If that worker is gone, call again with replace: true.`);
      add({ type: 'taken', id: x.id, worker });
      return taskOf(replay(read()).get(x.id));
    },
    finish_step: ({ exhibit_id, worker, result }) => {
      const x = find(replay(read()), exhibit_id);
      if (x.worker !== worker) refuse(x.worker ? `${x.id} is held by ${x.worker}, not ${worker}. Stop working on it.` : `Call take_exhibit first.`);
      const s = stepOf(x);
      if (!s) refuse(`${x.id} is finished already.`);
      if (s.turn === 'owner') refuse(`This step is the owner's: ${s.question} Report the question and stop.`);
      add({ type: 'finished', id: x.id, step: s.key, result, worker });
      tell(replay(read()).get(x.id));
      return taskOf(replay(read()).get(x.id));
    },
    answer_question: ({ exhibit_id, answer }) => {
      const x = find(replay(read()), exhibit_id);
      const s = stepOf(x);
      if (!s || s.turn !== 'owner') refuse(`${x.id} is not waiting for an answer.`);
      add({ type: 'finished', id: x.id, step: s.key, result: answer });
      return { ...row(replay(read()).get(x.id)), next: `Tell its worker to carry on${x.worker ? ` (${x.worker})` : ''}, or start a new one.` };
    },
  };
  const locked = (fn) => {
    const lock = `${path}.lock`;
    const until = Date.now() + 5000;
    for (;;) {
      try { mkdirSync(lock); break; } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try { if (Date.now() - statSync(lock).mtimeMs > 3000) rmdirSync(lock); } catch { /* the other one was quicker */ }
        if (Date.now() > until) throw new Error('the exhibits are locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try { return fn(); } finally { rmdirSync(lock); }
  };
  // There is work, and something happened to it lately. A worker that was only just started has not called yet.
  const underWay = () => [...replay(read()).values()].some((x) => (stepOf(x) || {}).turn === 'worker' && now() - x.last < heldMs);
  return Object.assign((name, args) => locked(() => tools[name](args || {})), { underWay });
}

const str = (description) => ({ type: 'string', description });
const id = str('The exhibit, such as EX-1.');
const worker = str('Your own name, the one you were started with. Use the same one every time.');
const tool = (name, description, properties, required = Object.keys(properties)) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
export const TOOLS = [
  tool('list_exhibits', 'Every exhibit, its state, and which worker holds it.', {}),
  tool('create_exhibit', 'Create an exhibit and get its id. A title that exists already answers with that exhibit.', { title: str('What the exhibit is about, in a few words.') }),
  tool('take_exhibit', 'For the worker: hold one exhibit and get the task to do now. Also how to carry on after a stop.', { exhibit_id: id, worker, replace: { type: 'boolean', description: 'Take it over from a worker that is gone.' } }, ['exhibit_id', 'worker']),
  tool('finish_step', 'For the worker: hand in the result of the task and get the next one.', { exhibit_id: id, worker, result: str('What the task asked for.') }),
  tool('answer_question', "Record the owner's answer to the question an exhibit is waiting on. Only with an answer the owner gave.", { exhibit_id: id, answer: str("The owner's answer.") }),
];
export const INSTRUCTIONS = 'Exhibits are planned one step at a time. For more than one exhibit, use the coordinator skill: one worker for each, so that they do not share a context.';

export function answer(call, msg) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.id === undefined) return null;
  if (msg.method === 'initialize') return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'exhibits', version: '1.0.0' }, instructions: INSTRUCTIONS });
  if (msg.method === 'ping') return reply({});
  if (msg.method === 'tools/list') return reply({ tools: TOOLS });
  if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params || {};
    const def = TOOLS.find((t) => t.name === name);
    const missing = def && def.inputSchema.required.filter((k) => typeof args[k] !== 'string' || !args[k].trim());
    const said = (text, isError) => reply({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
    if (!def) return said(`There is no tool "${name}".`, true);
    if (missing.length) return said(`Missing: ${missing.join(', ')}.`, true);
    try { return said(JSON.stringify(call(name, args))); } catch (err) { return said(err.message, true); }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const at = process.argv.indexOf('--state');
  const call = createExhibits(at > 0 ? process.argv[at + 1] : 'exhibits.jsonl');
  if (process.argv.includes('--under-way')) process.exit(call.underWay() ? 0 : 1);
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let out;
    try { out = answer(call, JSON.parse(line)); } catch (err) { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err.message) } }; }
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
}
