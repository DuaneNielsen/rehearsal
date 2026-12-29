// An actor on authorize() and rest() (#11270): a service's sign-in and REST calls are its own, not the agent's.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-actor-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const plain = (x) => JSON.parse(JSON.stringify(x));
const ISS = 'https://login.example';
const oauth = { server: 'https://x.example/mcp', scope: 'run', prm: { authorization_servers: [ISS] }, as: { issuer: ISS, client_id_metadata_document_supported: true } };

function sim(steps) {
  const src = `const { start, call, rest, stop, authorize, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], auth: { issuer: '${ISS}' } },
  worlds: { W: () => ({}) },
  rest: { 'POST /runs': { implements: ['A'], doc: 'start', auth: true, run(s, req, ctx) { return { by: ctx.principal.subject }; } } },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('leaf', [start('s'), ${steps}, stop(), expect('A', 'ok', () => true)])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, {});
  return { S, def, r, auths: r.events.filter((e) => e.type === 'auth'), rests: r.events.filter((e) => e.type === 'rest') };
}

test('an authorize with an actor is the actor\'s own sign-in and binds the actor, not the agent\'s session', () => {
  const o = JSON.stringify({ ...oauth, actor: 'runner', principal: { subject: 'svc-runner' } });
  const { auths, r } = sim('authorize(' + o + ')');
  assert.equal(auths[0].actor, 'runner');
  assert.deepEqual(Object.keys(plain(r.principals)), ['runner']);
  assert.equal(r.principals.runner.subject, 'svc-runner');
});

test('a rest call with an actor runs as that actor, and its request and response stay out of the agent context', () => {
  const o = JSON.stringify({ ...oauth, actor: 'runner', principal: { subject: 'svc-runner' } });
  const { rests } = sim('authorize(' + o + "), rest('POST /runs', {}, { actor: 'runner' }), rest('POST', '/runs', {}, { actor: 'runner' })");
  for (const e of rests) {
    assert.equal(e.actor, 'runner');
    assert.equal(e.status, 201);
    assert.deepEqual(plain(e.result), { by: 'svc-runner' });
    assert.deepEqual(plain(e.parts), []);
  }
});

test('the actor has no token of its own until it signs in: its call is the 401, the agent\'s session is unaffected', () => {
  const { rests } = sim("rest('POST /runs', {}, { actor: 'runner' })");
  assert.equal(rests[0].status, 401);
  assert.equal(rests[0].actor, 'runner');
});

test('without an actor nothing changes: the call is the agent\'s and its parts reach the context', () => {
  const { rests, auths } = sim("authorize(" + JSON.stringify({ ...oauth, principal: { subject: 'ana' } }) + "), rest('POST /runs')");
  assert.equal('actor' in rests[0], false);
  assert.equal('actor' in auths[0], false);
  assert.equal(rests[0].parts.length, 2);
  assert.equal(rests[0].result.by, 'ana');
});

// The agent has stopped; what an actor does next is not the agent's turn, so a watched event still wakes it.
function wakesAfter(step) {
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, `const { start, rest, stop, push, authorize, backgroundWatch } = AgentSim.steps;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], auth: { issuer: '${ISS}' } },
  worlds: { W: () => ({}) },
  events: { done: { implements: ['A'], doc: 'd', format: () => 'done' } },
  rest: { 'POST /click': { implements: ['A'], doc: 'd', run: () => ({ ok: true }) } },
  tools: {},
  scenes: { W: [AgentSim.scene('leaf', [start('s'), backgroundWatch('done', { command: 'w' }), stop(), ${step}, push('done', {})])] } });`, 'utf8');
  const { S, def } = loadSim(p);
  return S.run(def, S.nodes(def)[0].id, undefined, undefined, { harness: 'claude-code' }).events.find((e) => e.type === 'push').wakes;
}

test('a rest call by an actor leaves an idle agent idle, so the next event wakes it', () => {
  assert.equal(wakesAfter("rest('POST /click', {}, { actor: 'owner' })"), true);
  assert.equal(wakesAfter("rest('POST /click')"), false, 'the agent\'s own call is a turn');
});

test('a sign-in by an actor leaves an idle agent idle', () => {
  const o = JSON.stringify({ ...oauth, actor: 'runner', principal: { subject: 'svc-runner' } });
  assert.equal(wakesAfter(`authorize(${o})`), true);
});
