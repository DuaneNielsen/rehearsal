// MCP authorization: the authorize step, its MUST checks, and the apiSpec entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadSim } from '../build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIM = join(ROOT, 'examples/authorization/authorization.sim.js');
const SERVER = 'https://x.example/mcp';
const ISS = 'https://login.example';
const base = { server: SERVER, scope: 'a', prm: { authorization_servers: [ISS] }, as: { issuer: ISS, client_id_metadata_document_supported: true } };

// Run authorize steps (array of option objects) in a tiny sim; returns the auth events.
function auth(opts, harness, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-auth-'));
  try {
    const p = join(dir, 'a.sim.js');
    writeFileSync(p, `const { start, authorize, stop } = AgentSim.steps; const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: {}, worlds: { W: () => ({}) }, tools: {},
  scenes: { W: [scene('leaf', [start('s'), ...${JSON.stringify(opts)}.map(authorize), stop()])] } });`);
    const { S, def } = loadSim(p);
    const r = S.run(def, S.nodes(def)[0].id, undefined, undefined, harness ? { harness, ...extra } : {});
    return r.events.filter((e) => e.type === 'auth');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('example replays clean under every harness and passes --check', () => {
  const { S, def } = loadSim(SIM);
  for (const harness of Object.keys(S.harnesses)) {
    const a = S.analyze(def, { harness });
    assert.deepEqual([...a.problems], [], harness);
    for (const n of S.nodes(def)) assert.equal(a.status[n.id], 'pass', `${harness}: ${n.title}`);
  }
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
});

test('clean flow: 401, CIMD, resource parameter, token per issuer, agent sees nothing', () => {
  const [e] = auth([base]);
  assert.equal(e.authorized, true);
  assert.deepEqual([...e.problems], []);
  assert.equal(e.status, 401);
  assert.equal(e.registration, 'cimd');
  assert.equal(e.parts.length, 0);
  const www = e.wire[1].msg['WWW-Authenticate'];
  assert.match(www, /resource_metadata="https:\/\/x\.example\/\.well-known\/oauth-protected-resource"/);
  assert.match(www, /scope="a"/);
  assert.match(e.wire.find((w) => w.msg.browser).msg.browser, /resource=https%3A%2F%2Fx\.example%2Fmcp/);
  assert.equal(e.wire.length % 2, 0);
});

test('step-up widens scope from the same issuer; without a prior token it is a problem', () => {
  const [, up] = auth([base, { ...base, scope: 'b', challenge: 'insufficient_scope' }]);
  assert.equal(up.status, 403);
  assert.equal(up.scope, 'a b');
  assert.equal(up.authorized, true);
  const [lone] = auth([{ ...base, challenge: 'insufficient_scope' }]);
  assert.match(lone.problems.join(), /step-up needs an earlier token/);
});

test('MUST checks are flagged', () => {
  const p = (o) => auth([{ ...base, ...o }])[0].problems.join('; ');
  assert.match(p({ sendResource: false }), /RFC 8707 resource/);
  assert.match(p({ prm: { resource: 'https://other/mcp', authorization_servers: [ISS] } }), /names resource/);
  assert.match(p({ prm: { authorization_servers: [] }, as: {} }), /no authorization_servers/);
  assert.match(p({ as: { issuer: ISS, code_challenge_methods_supported: ['plain'] } }), /PKCE S256/);
  assert.match(p({ clientFrom: 'https://other-issuer' }), /must not be reused/);
  assert.match(p({ transport: 'stdio' }), /HTTP transports only/);
  assert.match(p({ server: 'http://x.example/mcp' }), /https URL/);
});

test('RFC 9207: iss is validated when present, and the AS advertises it', () => {
  const asIss = { ...base.as, authorization_response_iss_parameter_supported: true };
  const [bad] = auth([{ ...base, as: asIss, iss: 'https://evil' }]);
  assert.equal(bad.authorized, false);
  assert.match(bad.problems.join(), /RFC 9207/);
  const [ok] = auth([{ ...base, as: asIss }]);
  assert.equal(ok.authorized, true);
  assert.equal(ok.wire.find((w) => w.msg.http && w.msg.http.startsWith('302')).msg.iss, ISS);
});

test('registration order and DCR rules', () => {
  const dcrAs = { issuer: ISS, registration_endpoint: `${ISS}/register` };
  const [dcr] = auth([{ ...base, as: dcrAs, dcr: { application_type: 'native' } }]);
  assert.equal(dcr.registration, 'dcr');
  assert.equal(dcr.authorized, true);
  assert.match(dcr.warn, /deprecated/);
  const [noType] = auth([{ ...base, as: dcrAs }]);
  assert.match(noType.problems.join(), /application_type/);
  const [wrong] = auth([{ ...base, as: dcrAs, preregistered: 'cid', registration: 'dcr', dcr: { application_type: 'native' } }]);
  assert.match(wrong.problems.join(), /pre-registration, then CIMD, then DCR/);
  const [pre] = auth([{ ...base, as: dcrAs, preregistered: 'cid' }]);
  assert.equal(pre.registration, 'preregistered');
  assert.equal(pre.clientId, 'cid');
  const [ask] = auth([{ ...base, as: { issuer: ISS } }]);
  assert.equal(ask.registration, 'user');
});

test('denied consent stores no token; the next step-up then has none to widen', () => {
  const [d, up] = auth([{ ...base, consent: 'deny' }, { ...base, challenge: 'insufficient_scope' }]);
  assert.equal(d.authorized, false);
  assert.deepEqual([...d.problems], []);
  assert.match(up.problems.join(), /earlier token/);
});

test('harness support is read from the AUTH row and carried as caveats', () => {
  const gem = auth([base], 'gemini-cli', { mode: 'headless' })[0];
  assert.ok(gem.caveats && gem.caveats.some((c) => /authorization/i.test(c)), 'gemini headless carries an authorization caveat');
  assert.ok(auth([base], 'claude-code')[0].authorized);
});

test('apiSpec lists authorization servers, scopes and step-up', () => {
  const { S, def } = loadSim(SIM);
  const spec = S.apiSpec(def);
  assert.equal(spec.auth.length, 1);
  const a = spec.auth[0];
  assert.equal(a.issuer, 'https://login.example.com');
  assert.deepEqual([...a.scopes].sort(), ['ledger.read', 'ledger.write']);
  assert.equal(a.stepUp, true);
  assert.ok(a.scenes.length >= 2);
  assert.deepEqual([...S.apiSpec(loadSim(join(ROOT, 'examples/mail/mail.sim.js')).def).auth], []);
});
