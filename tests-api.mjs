// The live page's Test tab: what can run, what the last runs did, and starting and stopping them.
import { findScene, promptCases } from './agent.mjs';
import { loadSim } from './build.mjs';
import { forgetKey, keyFile, saveKey } from './key.mjs';
import { claude, currentRuns, DEFAULT_MODEL, loadSettings, readiness, readRuns, runTests, sceneKey, worst } from './runner.mjs';
import { removeAll, vmVersion } from './vm.mjs';

const refuse = (status, message) => Object.assign(new Error(message), { status });
const brief = ({ id, model, agentVersion, started, ms, result, error, finding, messages, debrief, report }) => ({
  id, model, agentVersion, started, ms, result, error, finding,
  costUsd: [...messages, debrief || {}].reduce((n, m) => n + (m.costUsd || 0), 0),
  distance: report && report.distance, firstDivergence: report && report.firstDivergence,
});

export function createTests({ simPath, onChange = () => {}, runner = runTests }) {
  const active = new Map(); // scene -> { done, of } while it waits or runs
  let control = {};
  let chain = Promise.resolve();
  let note = null; // what is happening before the first run starts
  let failure = null; // why the last start came to nothing

  // Why nothing can run here at all, or null. key: 'needed' when an API key entered here would settle it, 'saved' when one is in use.
  const setup = async (settings) => {
    try {
      await vmVersion();
      const used = settings.agent.credentials ? settings.agent.credentials() : [];
      return { problem: null, key: settings.agent.credentials === claude.credentials && used[0].value ? 'saved' : null };
    } catch (err) { return { problem: err.message, key: err.login ? 'needed' : null }; }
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

  // An empty key forgets the saved one.
  async function setKey({ key } = {}) {
    if (typeof key !== 'string') throw refuse(400, 'key is the API key, or empty to forget the saved one');
    const value = key.trim();
    if (/^sk-ant-oat/.test(value)) throw refuse(400, 'that is a Claude subscription token, which this page does not take: start "rehearsal serve" with it in CLAUDE_CODE_OAUTH_TOKEN');
    if (value && !/^sk-ant-[\w-]{20,300}$/.test(value)) throw refuse(400, 'that does not look like an Anthropic API key (they start with sk-ant-)');
    if (value) saveKey(value); else forgetKey();
    onChange();
  }

  return { list, run, start, stop, setKey, busy: () => active.size > 0 };
}
