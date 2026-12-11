// MCP Apps display modes and the ui/resource-teardown handshake, modelled in the app() bridge.
// The app HTML is never executed; only the host side of the postMessage JSON-RPC is.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-appdisp-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

function sim(interactions, { ui = "{ resourceUri: 'ui://x/a.html' }", extra = '' } = {}) {
  const src = `const { start, app, expect } = AgentSim.steps;
const scene = AgentSim.scene;
const UI = 'io.modelcontextprotocol/ui';
AgentSim.define({ name: 'x', server: 'x', harness: 'antigravity', harnessOptions: { surface: 'app', version: '2.34.0' },
  mcp: { implements: ['A'], versions: ['2026-07-28'] }, requirements: { A: 'a' },
  ${extra}
  worlds: { W: () => ({}) },
  uiResources: { 'ui://x/a.html': { html: '<html></html>' } },
  tools: { t: { implements: ['A'], doc: 'd', example: {}, ui: ${ui}, run() { return 1; } } },
  scenes: { W: [scene('leaf', [
    start('s', { mcp: { client: 'modern', capabilities: { extensions: { [UI]: { mimeTypes: ['text/html;profile=mcp-app'] } } } } }),
    app('t', {}, ${interactions}), expect('A', 'ok', () => true)])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id);
  const ev = r.events.find((e) => e.type === 'app');
  return { ev, bridge: ev.wire.bridge, methods: ev.wire.bridge.map((w) => w.msg.method).filter(Boolean) };
}

test('an app that requests no display mode keeps the old trace: no display fields appear', () => {
  const { ev } = sim('[]');
  assert.equal(ev.display, 'inline');
  assert.equal('displayModes' in ev, false);
  assert.equal('teardown' in ev, false);
});

test('ui/request-display-mode: granted mode is returned and host-context-changed follows', () => {
  const { ev, bridge } = sim("[{ displayMode: 'fullscreen' }]");
  const req = bridge.find((w) => w.msg.method === 'ui/request-display-mode');
  assert.deepEqual(plain(req.msg.params), { mode: 'fullscreen' });
  const res = bridge.find((w) => w.dir === 'host → app' && w.msg.id === req.msg.id);
  assert.deepEqual(plain(res.msg.result), { mode: 'fullscreen' });
  const note = bridge.find((w) => w.msg.method === 'ui/notifications/host-context-changed');
  assert.deepEqual(plain(note.msg.params), { displayMode: 'fullscreen' });
  assert.equal(ev.display, 'fullscreen');
  assert.deepEqual([...ev.displayModes.history], ['inline', 'fullscreen']);
});

test('a mode the host does not offer is declined: the response carries the current mode', () => {
  const { ev, bridge } = sim("[{ displayMode: 'pip' }]", { extra: "uiHost: { availableDisplayModes: ['inline', 'fullscreen'] }," });
  const req = bridge.find((w) => w.msg.method === 'ui/request-display-mode');
  const res = bridge.find((w) => w.dir === 'host → app' && w.msg.id === req.msg.id);
  assert.deepEqual(plain(res.msg.result), { mode: 'inline' });
  assert.equal(bridge.some((w) => w.msg.method === 'ui/notifications/host-context-changed'), false);
  assert.equal(ev.display, 'inline');
  assert.ok(ev.problems.some((p) => /pip/.test(p)));
});

test('a mode the app did not declare in availableDisplayModes is declined', () => {
  const { ev, bridge } = sim("[{ displayMode: 'fullscreen' }]", { ui: "{ resourceUri: 'ui://x/a.html', displayModes: ['inline'] }" });
  const init = bridge.find((w) => w.msg.method === 'ui/initialize');
  assert.deepEqual(plain(init.msg.params.appCapabilities), { availableDisplayModes: ['inline'] });
  assert.equal(ev.display, 'inline');
  assert.ok(ev.problems.some((p) => /did not declare/.test(p)));
});

test('an unknown display mode is a problem, and the host stays where it is', () => {
  const { ev } = sim("[{ displayMode: 'sidebar' }]");
  assert.equal(ev.display, 'inline');
  assert.ok(ev.problems.some((p) => /sidebar/.test(p)));
});

test('ui/resource-teardown: host sends the request, app answers, then the host tears down', () => {
  const { ev, bridge, methods } = sim("[{ teardown: 'user closed the panel' }]");
  const req = bridge.find((w) => w.msg.method === 'ui/resource-teardown');
  assert.equal(req.dir, 'host → app');
  assert.deepEqual(plain(req.msg.params), { reason: 'user closed the panel' });
  const res = bridge.find((w) => w.dir === 'app → host' && w.msg.id === req.msg.id && !w.msg.method);
  assert.deepEqual(plain(res.msg.result), {});
  assert.deepEqual({ ...ev.teardown }, { reason: 'user closed the panel', ok: true, error: null });
  assert.equal(methods.at(-1), 'ui/resource-teardown');
});

test('a failed teardown still tears down, and the app error is reported', () => {
  const { ev, bridge } = sim("[{ teardown: 'reallocated', fail: 'Teardown error' }]");
  const res = bridge.find((w) => w.dir === 'app → host' && w.msg.error);
  assert.equal(res.msg.error.code, -32000);
  assert.equal(res.msg.error.message, 'Teardown error');
  assert.equal(ev.teardown.ok, false);
  assert.equal(ev.teardown.error, 'Teardown error');
});

test('after teardown further app interactions are problems and send nothing', () => {
  const { ev, methods } = sim("[{ teardown: 'done' }, { context: 'late' }]");
  assert.equal(methods.includes('ui/update-model-context'), false);
  assert.equal(ev.context, null);
  assert.ok(ev.problems.some((p) => /torn down/.test(p)));
});
