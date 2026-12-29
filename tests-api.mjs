// The live page's Test tab: what can run, what the last runs did, and starting and stopping them.
import { join } from 'node:path';
import { findScene, flowOf, placesOf, promptCases, pathReport, readJournal, scriptOf } from './agent.mjs';
import { loadSim } from './build.mjs';
import { checkAccount } from './check.mjs';
import { account, accountFile, clearAccount, readAccount, setAccount } from './key.mjs';
import { claude, currentRuns, DEFAULT_MODEL, loadSettings, readiness, readRuns, runsDir, runTests, sceneKey, worst } from './runner.mjs';
import { trackOf } from './results.mjs';
import { workersText } from './team.mjs';
import { removeAll, vmVersion } from './vm.mjs';

const refuse = (status, message) => Object.assign(new Error(message), { status });
const brief = ({ scene, id, model, agentVersion, started, ms, result, error, finding, messages, debrief, report, flow }, loaded) => ({
  id, model, agentVersion, started, ms, result, error, finding,
  costUsd: [...messages, debrief || {}, (debrief && debrief.then) || {}].reduce((n, m) => n + (m.costUsd || 0), 0),
  distance: report && report.distance, places: placesOf({ flow, report, result }).map(({ kind, cause, turn, expected }) => ({ kind, cause, turn, expected, ...(cause === 'check' ? { checks: failedAt(loaded, { scene, report }).filter((c) => c.turn === turn).length } : {}) })), track: flow && trackOf(flow),
  workers: workersText(report && report.workers), failedChecks: report && !report.unplayed ? (report.checks || []).filter((c) => c.status === 'fail').map((c) => c.label) : [],
});

// A run still under way, as far as its journal goes. A scripted call it has not come to yet is still to come, not missed,
// and nothing is judged.
function underWay(flow) {
  const rows = flow.flatMap((t) => t.rows);
  const far = rows.findLastIndex((r) => r.agent);
  rows.forEach((r, i) => {
    delete r.diverged;
    if (i > far && r.kind === 'missed') r.kind = 'not reached';
  });
  for (const t of flow) delete t.diverged;
  return flow;
}

// Its calls so far, as the drawing takes them.
const soFar = (flow) => trackOf(flow).filter(([kind]) => kind !== 'left');
const journalOf = (simPath, scene, id) => readJournal(join(runsDir(simPath), sceneKey(scene), id, 'journal.jsonl'));
// What its workers did so far: a step none has come to yet is still to come.
const liveWorkers = (loaded, node, entries) => (pathReport(loaded, node, scriptOf(loaded, node), entries, { results: true }).workers || []).map((w) => ({ ...w, rows: w.rows.map((r) => (r.kind === 'missed' ? { ...r, kind: 'not reached' } : r)) }));
const liveFlow = (simPath, loaded, node, scene, id) => underWay(flowOf(loaded, node, journalOf(simPath, scene, id)));

// Each check a run failed, with the message and the scripted call it follows in the script; with neither when the script has
// it nowhere (an invariant, or a sim changed since).
function failedAt(loaded, { scene, report }) {
  if (!report || report.unplayed) return [];
  let [turns, team] = [[], []];
  try { ({ turns, team } = scriptOf(loaded, findScene(loaded, scene))); } catch { /* the scene is gone */ }
  return (report.checks || []).filter((c) => c.status === 'fail').map(({ label }) => {
    for (const [turn, t] of turns.entries()) {
      const i = t.items.findIndex((x) => x.kind === 'check' && x.label === label);
      if (i >= 0) return { label, turn, step: t.items.slice(0, i).findLast((x) => x.kind === 'call')?.at ?? null };
    }
    const worker = team.find((x) => x.checks.some((c) => c.label === label));
    return { label, turn: worker ? worker.turn : 0, step: null };
  });
}

export function createTests({ simPath, onChange = () => {}, runner = runTests }) {
  const active = new Map(); // scene -> { done, of, live: the runs under way } while it waits or runs
  let control = {};
  let chain = Promise.resolve();
  let note = null; // what is happening before the first run starts
  let failure = null; // why the last start came to nothing

  // What the last check of the account in use said. Checking a subscription sends a message, so it is done when an account
  // is set, when asked for, and by an open page once EVERY passes. A run that worked counts as a check.
  const EVERY = 30 * 60_000;
  let last = null; // { of, state, why, at }
  let checking = null;
  const valueOf = (used) => used.value || process.env[used.env];
  const checked = (used) => (used && last && last.of === valueOf(used) ? last : null);
  const due = (used) => Boolean(used) && !checking && !(checked(used) && Date.now() - checked(used).at < EVERY);
  const remember = (of, result) => { last = { ...result, of, at: Date.now() }; };
  // beat: an open page's own check, skipped when the last one is recent or a run is under way.
  async function check({ beat = false } = {}) {
    const used = account();
    if (!used) throw refuse(409, 'no account is set');
    if (beat && (!due(used) || active.size)) return;
    checking ||= (async () => {
      onChange();
      const of = valueOf(used);
      remember(of, await checkAccount({ kind: used.kind, value: of }));
    })().finally(() => { checking = null; onChange(); });
    await checking;
  }

  // Why nothing can run here at all, or null; and the account Claude runs on, never the token or key itself.
  const setup = async (settings) => {
    const configurable = settings.agent.credentials === claude.credentials;
    const used = configurable ? account() : null;
    const shown = { claude: configurable ? { kind: used && used.kind, from: used && used.from, due: due(used), checking: Boolean(checking), check: checked(used) && { state: last.state, why: last.why, at: last.at } } : null };
    try {
      await vmVersion();
      if (settings.agent.credentials) settings.agent.credentials();
      return { problem: null, ...shown };
    } catch (err) { return { problem: err.message, ...shown }; }
  };
  const known = async () => {
    const loaded = loadSim(simPath);
    const settings = await loadSettings(simPath);
    return { loaded, settings, cases: promptCases(loaded).map((c) => ({ ...c, node: findScene(loaded, c.scene), ...readiness(loaded, findScene(loaded, c.scene), settings) })) };
  };

  async function list() {
    const { loaded, settings, cases } = await known();
    const kept = readRuns(simPath, loaded.sha256, loaded);
    return {
      model: settings.model || DEFAULT_MODEL, ...(await setup(settings)), keyFile: accountFile('key'), tokenFile: accountFile('token'), note, failure,
      tests: cases.map((c) => {
        const runs = c.state === 'ready' ? currentRuns(kept[c.scene]) : [];
        return {
          key: sceneKey(c.scene), scene: c.scene, title: c.title, group: c.node.act || c.node.world,
          calls: c.turns.reduce((n, t) => n + t.calls.length, 0), needs: c.needs, missing: c.missing,
          state: c.state !== 'ready' ? c.state : runs.length ? worst(runs) : 'not run',
          stale: runs.some((r) => r.stale), runs: runs.map((r) => brief(r, loaded)),
          active: active.has(c.scene) ? { ...active.get(c.scene), live: active.get(c.scene).live.map((r) => {
            try { return { ...r, track: soFar(liveFlow(simPath, loaded, c.node, c.scene, r.id)) }; } catch { return r; } // no journal yet
          }) } : null,
        };
      }),
    };
  }

  async function run(scene, id) {
    const { loaded, cases } = await known();
    const c = cases.find((x) => sceneKey(x.scene) === scene);
    const going = c && active.get(c.scene)?.live.find((r) => r.id === id);
    if (going) {
      const flow = liveFlow(simPath, loaded, c.node, c.scene, id);
      return { ...going, live: true, flow, track: soFar(flow), messages: [], places: [], workers: liveWorkers(loaded, c.node, journalOf(simPath, c.scene, id)) };
    }
    const hit = Object.values(readRuns(simPath, loaded.sha256, loaded)).flat().find((r) => r.id === id && sceneKey(r.scene) === scene);
    if (!hit) throw refuse(404, 'no such run');
    return { ...hit, places: placesOf(hit), failed: failedAt(loaded, hit), workers: (hit.report && hit.report.workers) || [], shell: (hit.report && hit.report.shell) || [] };
  }

  async function start({ scenes, runs = 1, model } = {}) {
    if (!Array.isArray(scenes) || !scenes.length || !scenes.every((s) => typeof s === 'string')) throw refuse(400, 'scenes lists the tests to run');
    if (!Number.isInteger(runs) || runs < 1 || runs > 20) throw refuse(400, 'runs is a whole number from 1 to 20');
    if (model !== undefined && !/^[A-Za-z0-9][\w.:/@[\]-]{0,99}$/.test(model)) throw refuse(400, 'that is not a model name');
    const { settings, cases } = await known();
    for (const s of scenes) {
      const c = cases.find((x) => x.scene === s);
      if (!c) throw refuse(404, `no test "${s}"`);
      if (c.state !== 'ready') throw refuse(409, `"${c.title}" ${c.state}, so it cannot run`);
      if (active.has(s)) throw refuse(409, `"${c.title}" is already running`);
    }
    const why = (await setup(settings)).problem;
    if (why) throw refuse(409, why);
    for (const s of scenes) active.set(s, { done: 0, of: runs, live: [] });
    failure = null;
    const mine = control;
    chain = chain.then(async () => {
      if (mine.stopped) return;
      try {
        await runner(simPath, {
          scenes, runs, model, control: mine,
          onEvent: (e) => {
            note = e.type === 'image' ? `Building the agent image from ${e.base}. This happens once.` : e.type === 'waiting' ? 'Waiting for a sandbox.' : null;
            if (e.type === 'run') active.get(e.scene)?.live.push({ id: e.id, started: new Date().toISOString() });
            if (e.type === 'end') {
              const used = settings.agent.credentials === claude.credentials && account();
              if (used && e.run && !e.run.error) remember(valueOf(used), { state: 'ok', why: null });
              const a = active.get(e.scene);
              if (a) { a.live = a.live.filter((r) => r.id !== e.run?.id); a.done += 1; if (a.done >= a.of) active.delete(e.scene); }
            }
            onChange();
          },
        });
      } catch (err) { if (!mine.stopped) failure = err.message; } finally {
        if (!mine.stopped) for (const s of scenes) active.delete(s);
        note = null;
        onChange();
      }
    });
    onChange();
  }

  async function stop() {
    control.stopped = true;
    control = {};
    active.clear();
    note = null;
    await removeAll();
    await chain;
    onChange();
  }

  // { kind: 'token' | 'key', value } sets the account; { kind: null } signs out.
  async function configure({ kind, value } = {}) {
    if (kind === null) clearAccount();
    else {
      if (!['token', 'key'].includes(kind) || typeof value !== 'string') throw refuse(400, 'kind is token or key, with its value');
      let good;
      try { good = readAccount(kind, value); } catch (err) { throw refuse(400, err.message); }
      const result = await checkAccount({ kind, value: good });
      if (result.state === 'refused') throw refuse(400, result.why);
      setAccount(kind, good);
      remember(good, result);
    }
    onChange();
  }

  return { list, run, start, stop, configure, check, busy: () => active.size > 0 };
}
