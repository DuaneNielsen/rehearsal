// MCP Apps (io.modelcontextprotocol/ui): the app step, tool ui metadata, host support, apiSpec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIM = join(ROOT, 'examples/apps/apps.sim.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

function leaf(S, def, title, opts = {}) {
  const n = S.nodes(def).find((x) => x.title === title);
  const r = S.run(def, n.id, undefined, undefined, opts);
  return { r, app: r.events.find((e) => e.type === 'app'), tools: r.events.find((e) => e.type === 'tools') };
}

test('examples/apps replays clean where the host renders Apps, and passes --check', () => {
  const { S, def } = loadSim(SIM);
  const a = S.analyze(def, { harness: 'antigravity' });
  assert.deepEqual([...a.problems], []);
  for (const nd of S.nodes(def)) assert.equal(a.status[nd.id], 'pass', nd.title);
  // Where the host renders no app (Claude Code), the scene that expects one fails: that is the finding.
  const cc = S.analyze(def, { harness: 'claude-code' });
  const drill = S.nodes(def).find((x) => x.title === 'The chart renders and the app drills down');
  assert.equal(cc.status[drill.id], 'fail');
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('rendered app: user sees the app, agent sees text result and only the latest context', () => {
  const { S, def } = loadSim(SIM);
  const { app } = leaf(S, def, 'The chart renders and the app drills down');
  assert.equal(app.rendered, true);
  assert.equal(app.resourceUri, 'ui://sales/chart.html');
  assert.equal(app.resource.mimeType, 'text/html;profile=mcp-app');
  assert.match(app.html, /<html>/);
  assert.equal(app.parts.some((p) => p.text.includes('<html')), false);
  const ctx = app.parts.filter((p) => /update-model-context/.test(p.role));
  assert.equal(ctx.length, 1);
  assert.match(ctx[0].text, /drilled/);
  const methods = app.wire.bridge.map((w) => w.msg.method).filter(Boolean);
  assert.deepEqual(plain(methods.slice(0, 3)), ['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/tool-input']);
  assert.ok(methods.includes('tools/call'));
  assert.deepEqual(plain(app.wire.toolsListMeta), { ui: { resourceUri: 'ui://sales/chart.html' } });
});

test('app-only tools stay out of the agent tool list; the agent-facing tool stays', () => {
  const { S, def } = loadSim(SIM);
  const { tools } = leaf(S, def, 'The chart renders and the app drills down');
  const text = tools.parts[0].text;
  assert.match(text, /show_chart/);
  assert.doesNotMatch(text, /drill_down/);
});

test('app calls: unknown tool flagged; a model-only tool is rejected with -32601', () => {
  const { S, def } = loadSim(SIM);
  const { app } = leaf(S, def, 'The app calls a tool that does not exist');
  assert.ok(app.problems.some((p) => /unknown tool "nope"/.test(p)));
  const d2 = plain({});
  void d2;
  // A tool whose visibility is ['model'] cannot be called by the app.
  const { S: S2, def: def2 } = loadSim(SIM);
  def2.tools.show_chart.ui.visibility = ['model'];
  def2.scenes.Q3[0].children = [];
  const n = S2.nodes(def2).find((x) => x.title === 'The app calls a tool that does not exist');
  def2.scenes.Q3[1].steps[2] = S2.steps.app('show_chart', { quarter: 'Q3' }, [{ call: 'show_chart' }]);
  const r = S2.run(def2, n.id);
  const ev = r.events.find((e) => e.type === 'app');
  assert.equal(ev.interactions[0].rejected, true);
  assert.equal(ev.wire.bridge.at(-1).msg.error.code, -32601);
});

test('no UI capability from the client: nothing renders, text result still reaches the agent', () => {
  const { S, def } = loadSim(SIM);
  const { app } = leaf(S, def, 'The client does not advertise the UI extension');
  assert.equal(app.rendered, false);
  assert.equal(app.display, 'text');
  assert.equal(app.html, null);
  assert.match(app.warn, /did not advertise io\.modelcontextprotocol\/ui/);
  assert.match(app.resultText, /1240/);
});

test('harness support is honest: claude-code no (spec client matrix), antigravity app yes, others unverified', () => {
  const { S, def } = loadSim(SIM);
  const cc = leaf(S, def, 'The chart renders and the app drills down', { harness: 'claude-code' });
  assert.equal(cc.app.rendered, false);
  assert.match(cc.app.warn, /does not render MCP Apps/);
  const sup = S.resolveSupport('claude-code', 'APPS', S.selectionOf(def, { harness: 'claude-code' }));
  assert.equal(sup.status, 'no');
  assert.match(sup.source, /client-matrix/);
  const agy = leaf(S, def, 'The chart renders and the app drills down', { harness: 'antigravity' });
  assert.equal(agy.app.rendered, true);
  const cli = leaf(S, def, 'The chart renders and the app drills down', { harness: 'antigravity', surface: 'cli' });
  assert.equal(cli.app.rendered, false);
  for (const h of ['codex', 'gemini-cli']) assert.notEqual(S.resolveSupport(h, 'APPS', S.selectionOf(def, { harness: h })).status, 'yes', h);
});

test('definition problems: bad uri, mime, csp key, permission', () => {
  const { S, def } = loadSim(SIM);
  def.tools.show_chart.ui.resourceUri = 'http://x/y';
  const n = S.nodes(def).find((x) => x.title === 'The chart renders and the app drills down');
  let ev = S.run(def, n.id).events.find((e) => e.type === 'app');
  assert.ok(ev.problems.some((p) => /not a ui:\/\/ URI/.test(p)));
  const { S: S2, def: d2 } = loadSim(SIM);
  const r = d2.uiResources['ui://sales/chart.html'];
  r.mimeType = 'text/html';
  r.csp = { connectDomains: 'x', bogus: [] };
  r.permissions = { teleport: {} };
  ev = S2.run(d2, S2.nodes(d2)[0].id).events.find((e) => e.type === 'app');
  const all = ev.problems.join(' | ');
  assert.match(all, /mimeType must be text\/html;profile=mcp-app/);
  assert.match(all, /csp\.connectDomains must be an array/);
  assert.match(all, /unknown csp key "bogus"/);
  assert.match(all, /unknown permission "teleport"/);
});

test('apiSpec lists ui tools, visibility, resources and the apps capability; scenes list the app step', () => {
  const { S, def } = loadSim(SIM);
  const spec = S.apiSpec(def);
  assert.equal(spec.capabilities.apps, true);
  const dd = spec.tools.find((t) => t.name === 'drill_down');
  assert.deepEqual(plain(dd.ui), { resourceUri: 'ui://sales/chart.html', visibility: ['app'] });
  const sc = spec.tools.find((t) => t.name === 'show_chart');
  assert.ok(sc.scenes.length >= 3);
  assert.deepEqual(plain(spec.uiResources[0].tools), ['show_chart', 'drill_down']);
  assert.equal(spec.support.find((s) => s.feature === 'APPS').status, 'yes');
});
