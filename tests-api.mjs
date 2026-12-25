// The live page's Test tab: what can run, what the last runs did, and starting and stopping them.
import { findScene, promptCases } from './agent.mjs';
import { loadSim } from './build.mjs';
import { checkAccount } from './check.mjs';
import { account, clearAccount, keyFile, readAccount, setAccount } from './key.mjs';
import { claude, currentRuns, DEFAULT_MODEL, loadSettings, readiness, readRuns, runTests, sceneKey, worst } from './runner.mjs';
import { removeAll, vmVersion } from './vm.mjs';

const refuse = (status, message) => Object.assign(new Error(message), { status });
// The calls of a run in order, as [kind, how many in a row]: each scripted call as made, missed, failed or not reached,
// the calls the script does not have as extra, and left where the run left the script.
function trackOf(flow) {
  const out = [];
  const add = (kind) => { const last = out.at(-1); if (last && last[0] === kind) last[1] += 1; else out.push([kind, 1]); };
  for (const t of flow) {
    if (t.diverged) add('left');
    for (const r of t.rows) {
      if (r.diverged) add('left');
      if (r.kind === 'extra') add('extra');
      else if (r.script) add(r.kind === 'moved' ? 'made' : r.kind); // made somewhere else is made
    }
  }
  return out;
}
const brief = ({ id, model, agentVersion, started, ms, result, error, finding, messages, debrief, report, flow }) => ({
  id, model, agentVersion, started, ms, result, error, finding,
  costUsd: [...messages, debrief || {}].reduce((n, m) => n + (m.costUsd || 0), 0),
  distance: report && report.distance, firstDivergence: report && report.firstDivergence, track: flow && trackOf(flow),
});

export function createTests({ simPath, onChange = () => {}, runner = runTests }) {
  const active = new Map(); // scene -> { done, of } while it waits or runs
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
    const kept = readRuns(simPath, loaded.sha256);
    return {
      model: settings.model || DEFAULT_MODEL, ...(await setup(settings)), keyFile: keyFile(), note, failure,
      tests: cases.map((c) => {
        const runs = c.state === 'ready' ? currentRuns(kept[c.scene]) : [];
        return {
          key: sceneKey(c.scene), scene: c.scene, title: c.title, group: c.node.act || c.node.world,
          calls: c.turns.reduce((n, t) => n + t.calls.length, 0), needs: c.needs, missing: c.missing,
          state: c.state !== 'ready' ? c.state : runs.length ? worst(runs) : 'not run',
          stale: runs.some((r) => r.stale), runs: runs.map(brief), active: active.get(c.scene) || null,
        };
      }),
    };
  }

  async function run(scene, id) {
    const { loaded } = await known();
    const hit = Object.values(readRuns(simPath, loaded.sha256)).flat().find((r) => r.id === id && sceneKey(r.scene) === scene);
    if (!hit) throw refuse(404, 'no such run');
    return hit;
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
    for (const s of scenes) active.set(s, { done: 0, of: runs });
    failure = null;
    const mine = control;
    chain = chain.then(async () => {
      if (mine.stopped) return;
      try {
        await runner(simPath, {
          scenes, runs, model, control: mine,
          onEvent: (e) => {
            note = e.type === 'image' ? `Building the agent image from ${e.base}. This happens once.` : null;
            if (e.type === 'end') {
              const used = settings.agent.credentials === claude.credentials && account();
              if (used && e.run && !e.run.error) remember(valueOf(used), { state: 'ok', why: null });
              const a = active.get(e.scene);
              if (a) { a.done += 1; if (a.done >= a.of) active.delete(e.scene); }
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
