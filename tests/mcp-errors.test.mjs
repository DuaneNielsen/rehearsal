// MCP 2026-07-28 error code policy: isError vs JSON-RPC errors, forbidden codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIM = join(ROOT, 'examples/mcp-errors/mcp-errors.sim.js');

test('errorPolicy classifies codes', () => {
  const { S } = loadSim(SIM);
  const c = (n) => S.errorPolicy(n).class;
  assert.equal(c(-32002), 'forbidden');
  assert.equal(c(-32042), 'forbidden');
  assert.equal(c(-32001), 'legacy');
  assert.equal(c(-32019), 'legacy');
  assert.equal(c(-32020), 'defined');
  assert.equal(c(-32021), 'defined');
  assert.equal(c(-32022), 'defined');
  assert.equal(c(-32023), 'reserved');
  assert.equal(c(-32099), 'reserved');
  assert.equal(c(-32602), 'standard');
  assert.equal(c(-32601), 'standard');
  assert.equal(c(5), 'application');
  assert.equal(S.errorPolicy(-32002).ok, false);
  assert.equal(S.errorPolicy(-32602).ok, true);
});

test('examples/mcp-errors replays under every harness with no gaps', () => {
  const { S, def } = loadSim(SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('events: execution failure vs protocol failure, ids unique and non-null', () => {
  const { S, def } = loadSim(SIM);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, {});
  const tools = r.events.filter((e) => e.type === 'tool');
  assert.equal(tools[0].errorKind, 'execution');
  assert.equal(tools[0].wire[1].msg.error, undefined);
  assert.equal(tools[1].errorKind, 'protocol');
  assert.equal(tools[1].rpcError.code, -32602);
  const ids = tools.map((t) => t.wire[0].msg.id);
  assert.ok(ids.every((i) => i !== null && i !== undefined));
  assert.equal(new Set(ids).size, ids.length);
});

test('apiSpec lists the defined error codes', () => {
  const { S, def } = loadSim(SIM);
  const codes = [...S.apiSpec(def).errors.codes.map((e) => e.code)];
  assert.deepEqual(codes, [-32020, -32021, -32022, -32601, -32602]);
});
