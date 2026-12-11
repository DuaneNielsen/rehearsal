// authorize() binds the granted token to a caller principal { subject, issuer, scopes, claims } that server
// elements read as ctx.principal (#11269). With auth off the principal is a default local user holding every
// scope; a tokenless session calling a protected element gets the modelled 401, a missing scope the 403
// insufficient_scope, with no login tool in the sim; the sign-in shows in the replay from the same step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSim } from '../build.mjs';

let dir;
let seq = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), 'rehearsal-principal-')); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const plain = (x) => JSON.parse(JSON.stringify(x));
const SERVER = 'https://x.example/mcp';
const ISS = 'https://login.example';
const oauth = { server: SERVER, scope: 'read', prm: { authorization_servers: [ISS] }, as: { issuer: ISS, client_id_metadata_document_supported: true } };
const ana = { subject: 'ana', claims: { email: 'ana@x.example' } };

function sim(steps, { auth = "mcp: { implements: ['A'], versions: ['2026-07-28'], auth: { issuer: '" + ISS + "' } }," } = {}) {
  const src = `const { start, call, rest, stop, say, authorize, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: { A: 'a' },
  ${auth}
  worlds: { W: () => ({ n: 0 }) },
  rest: { 'GET /me': { implements: ['A'], doc: 'me', auth: true, run(s, req, ctx) { return { who: ctx.principal.subject }; } },
          'GET /open': { implements: ['A'], doc: 'open', run(s, req, ctx) { return { who: ctx.principal ? ctx.principal.subject : null }; } } },
  tools: {
    whoami: { implements: ['A'], doc: 'who', auth: true, run(s, a, ctx) { return ctx.principal; } },
    open: { implements: ['A'], doc: 'no auth', run(s, a, ctx) { return { principal: ctx.principal }; } },
    admin: { implements: ['A'], doc: 'admin', scopes: ['admin'], run() { return 'ok'; } },
    onlyAna: { implements: ['A'], doc: 'authorizer', auth: true, authorize(s, a, ctx) { return ctx.principal.subject === 'ana' ? null : 'only ana may call this'; }, run() { return 'ana'; } },
  },
  scenes: { W: [scene('leaf', [start('s'), ${steps}, stop(), expect('A', 'ok', () => true)])] } });`;
  const p = join(dir, `s${seq++}.sim.js`);
  writeFileSync(p, src, 'utf8');
  const { S, def } = loadSim(p);
  const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, {});
  const of = (t) => r.events.filter((e) => e.type === t);
  return { S, def, r, tools: of('tool'), auths: of('auth'), rests: of('rest') };
}
const AUTH = `authorize(${JSON.stringify({ ...oauth, principal: ana })})`;

test('auth off: server elements see a default local principal holding every scope', () => {
  const { tools } = sim("call('open')", { auth: "mcp: { implements: ['A'], versions: ['2026-07-28'] }," });
  assert.deepEqual(plain(tools[0].result.principal), { subject: 'local', issuer: 'local', scopes: ['*'], claims: {} });
});

test('auth off: a protected element is not challenged', () => {
  const { tools } = sim("call('admin')", { auth: "mcp: { implements: ['A'], versions: ['2026-07-28'] }," });
  assert.equal(tools[0].error, null);
});

test('auth on, no token: a protected tool gets the 401 automatically, with the challenge', () => {
  const { tools } = sim("call('whoami')");
  assert.match(tools[0].error, /^401 Unauthorized/);
  assert.equal(tools[0].challenge.status, 401);
  assert.match(tools[0].challenge['WWW-Authenticate'], /^Bearer resource_metadata="/);
  assert.match(tools[0].warn, /sign in/i);
});

test('auth on, no token: an unprotected tool still runs and sees no principal', () => {
  const { tools } = sim("call('open')");
  assert.equal(tools[0].error, null);
  assert.equal(tools[0].result.principal, null);
});

test('a granted authorize binds the principal; the tool reads it as ctx.principal', () => {
  const { tools, auths } = sim(AUTH + ", call('whoami')");
  assert.deepEqual(plain(tools[0].result), { subject: 'ana', issuer: ISS, scopes: ['read'], claims: { email: 'ana@x.example' } });
  assert.equal(tools[0].error, null);
  assert.equal(auths[0].authorized, true);
  assert.deepEqual(plain(auths[0].principal), plain(tools[0].result));
  assert.match(auths[0].user, /signed in .* as ana/);
  assert.equal(tools[0].principal, 'ana', 'the call event names who it ran as');
});

test('a denied consent binds nothing: the next call is still 401', () => {
  const { tools } = sim(`authorize(${JSON.stringify({ ...oauth, principal: ana, consent: 'deny' })}), call('whoami')`);
  assert.equal(tools[0].challenge.status, 401);
});

test('rest endpoints read the principal and are guarded the same way', () => {
  const noTok = sim("rest('GET /me')");
  assert.equal(noTok.rests[0].status, 401);
  assert.equal(noTok.rests[0].challenge.status, 401);
  const signed = sim(AUTH + ", rest('GET /me'), rest('GET /open')");
  assert.deepEqual(plain(signed.rests[0].result), { who: 'ana' });
  assert.equal(signed.rests[0].status, 200);
});

test('required scopes: a token without them is the 403 insufficient_scope, naming the scope', () => {
  const { tools } = sim(AUTH + ", call('admin')");
  assert.match(tools[0].error, /^403 Forbidden: insufficient_scope/);
  assert.equal(tools[0].challenge.status, 403);
  assert.match(tools[0].challenge['WWW-Authenticate'], /error="insufficient_scope"/);
  assert.match(tools[0].challenge['WWW-Authenticate'], /scope="admin"/);
});

test('a step-up authorize widens the principal scopes and the call then passes', () => {
  const up = JSON.stringify({ ...oauth, scope: 'admin', challenge: 'insufficient_scope', principal: ana });
  const { tools } = sim(AUTH + ", call('admin'), authorize(" + up + "), call('admin')");
  assert.equal(tools[0].challenge.status, 403);
  assert.equal(tools[1].error, null);
  assert.deepEqual(plain(tools[1].principal), 'ana');
});

test('principal.scopes override the granted scope string; "*" satisfies any requirement', () => {
  const p = JSON.stringify({ ...oauth, principal: { subject: 'root', scopes: ['*'] } });
  const { tools } = sim("authorize(" + p + "), call('admin')");
  assert.equal(tools[0].error, null);
});

test('an authorizer-style deny is a 403 carrying its reason', () => {
  const bob = JSON.stringify({ ...oauth, principal: { subject: 'bob' } });
  const { tools } = sim("authorize(" + bob + "), call('onlyAna')");
  assert.match(tools[0].error, /^403 Forbidden: only ana may call this/);
  const ok = sim(AUTH + ", call('onlyAna')");
  assert.equal(ok.tools[0].error, null);
});

test('several sessions may carry one subject; a session with no token is still challenged', () => {
  const other = JSON.stringify({ ...oauth, principal: ana, session: 'phone' });
  const { tools, r } = sim(AUTH + ", authorize(" + other + "), call('whoami')");
  assert.equal(tools[0].error, null);
  assert.deepEqual(plain(r.principals), { s: plain(tools[0].result), phone: plain(tools[0].result) });
  const lone = sim("call('whoami')");
  assert.equal(lone.tools[0].challenge.status, 401);
});

test('a server element needing auth when the server declares none is a problem', () => {
  const { S, def } = sim('stop()', { auth: "mcp: { implements: ['A'], versions: ['2026-07-28'] }," });
  const problems = [...S.analyze(def).problems];
  assert.ok(problems.some((p) => /tool whoami requires authorization but the server declares no mcp\.auth/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /tool admin requires authorization/.test(p)));
});

test('apiSpec lists the scopes an element requires', () => {
  const { S, def } = sim('stop()');
  const spec = S.apiSpec(def);
  assert.deepEqual(plain(spec.tools.find((t) => t.name === 'admin').scopes), ['admin']);
  assert.equal(spec.tools.find((t) => t.name === 'whoami').auth, true);
  assert.equal(spec.tools.find((t) => t.name === 'open').auth, false);
});
