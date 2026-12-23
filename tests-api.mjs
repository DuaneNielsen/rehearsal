// The live page's Test tab: what can run, what the last runs did, and starting and stopping them.
import { findScene, promptCases } from './agent.mjs';
import { loadSim } from './build.mjs';
import { currentRuns, DEFAULT_MODEL, loadSettings, readiness, readRuns, runTests, sceneKey, worst } from './runner.mjs';
import { removeAll, vmVersion } from './vm.mjs';

const refuse = (status, message) => Object.assign(new Error(message), { status });
const brief = ({ id, model, agentVersion, started, ms, result, error, finding, messages, report }) => ({
  id, model, agentVersion, started, ms, result, error, finding,
  costUsd: messages.reduce((n, m) => n + (m.costUsd || 0), 0),
  distance: report && report.distance, firstDivergence: report && report.firstDivergence,
});

export function createTests({ simPath, onChange = () => {}, runner = runTests }) {
  const active = new Map(); // scene -> { done, of } while it waits or runs
  let control = {};
  let chain = Promise.resolve();
  let note = null; // what is happening before the first run starts
  let failure = null; // why the last start came to nothing

  // Why nothing can run here at all, or null.
  const problem = async (settings) => {
    try {
      await vmVersion();
      if (settings.agent.credentials) settings.agent.credentials();
      return null;
    } catch (err) { return err.message; }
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
      model: settings.model || DEFAULT_MODEL, problem: await problem(settings), note, failure,
      tests: cases.map((c) => {
        const runs = c.state === 'ready' ? currentRuns(kept[c.scene]) : [];
        return {
          key: sceneKey(c.scene), scene: c.scene, title: c.title, group: c.node.act || c.node.world,
          calls: c.turns.reduce((n, t) => n + t.calls.length, 0), needs: c.needs, missing: c.missing,
          state: c.state !== 'ready' ? c.state : runs.length ? worst(runs) : 'not run',
          runs: runs.map(brief), active: active.get(c.scene) || null,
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

  async function start({ scenes, runs = 3, model } = {}) {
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
    const why = await problem(settings);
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

  return { list, run, start, stop, busy: () => active.size > 0 };
}
