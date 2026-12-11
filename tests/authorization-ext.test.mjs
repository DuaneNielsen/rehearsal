// MCP authorization extensions (client credentials, enterprise-managed) and token refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadSim } from '../build.mjs';

const SERVER = 'https://x.example/mcp';
const ISS = 'https://login.example';
const IDP = 'https://idp.corp.example';
const base = { server: SERVER, scope: 'a', prm: { authorization_servers: [ISS] }, as: { issuer: ISS, client_id_metadata_document_supported: true } };

function auth(opts) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-authx-'));
  try {
    const p = join(dir, 'a.sim.js');
    writeFileSync(p, `const { start, authorize, stop } = AgentSim.steps; const scene = AgentSim.scene;
AgentSim.define({ name: 'x', server: 'x', requirements: {}, worlds: { W: () => ({}) }, tools: {},
  scenes: { W: [scene('leaf', [start('s'), ...${JSON.stringify(opts)}.map(authorize), stop()])] } });`);
    const { S, def } = loadSim(p);
    return S.run(def, S.nodes(def)[0].id).events.filter((e) => e.type === 'auth');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const has = (e, re) => e.wire.some((w) => w.msg.browser && re.test(w.msg.browser));
const tokenBody = (e, grant) => (e.wire.find((w) => w.msg.body && w.msg.body.grant_type === grant) || { msg: {} }).msg.body;

test('client credentials: no browser, no consent, resource on the token request, extension declared', () => {
  const [e] = auth([{ ...base, extension: 'client-credentials', credentials: 'secret', clientId: 'svc' }]);
  assert.equal(e.authorized, true);
  assert.deepEqual([...e.problems], []);
  assert.equal(e.extension, 'client-credentials');
  assert.equal(e.declares, 'io.modelcontextprotocol/oauth-client-credentials');
  assert.equal(e.status, 401);
  assert.ok(!e.wire.some((w) => w.msg.browser), 'no browser step');
  const body = tokenBody(e, 'client_credentials');
  assert.equal(body.resource, SERVER);
  assert.equal(body.client_id, 'svc');
  assert.match(e.user, /no sign-in/i);
});

test('client credentials: JWT audience is the issuer only; wrong audience, issuer, resource, transport flagged', () => {
  const [ok] = auth([{ ...base, extension: 'client-credentials', credentials: 'jwt', clientId: 'svc' }]);
  const tok = tokenBody(ok, 'client_credentials');
  assert.equal(tok.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  assert.equal(tok.assertion_claims.aud, ISS);
  const p = (o) => auth([{ ...base, extension: 'client-credentials', clientId: 'svc', ...o }])[0];
  assert.match(p({ credentials: 'jwt', aud: `${ISS}/token` }).problems.join(), /aud/);
  const pinned = p({ credentials: 'secret', expectedIssuer: 'https://other.example' });
  assert.equal(pinned.authorized, false);
  assert.match(pinned.problems.join(), /expected issuer/);
  assert.match(p({ credentials: 'secret', sendResource: false }).problems.join(), /RFC 8707/);
  assert.match(p({ credentials: 'secret', transport: 'stdio' }).problems.join(), /HTTP transports only/);
  assert.match(p({ credentials: 'mtls' }).problems.join(), /credentials/);
});

test('enterprise-managed: ID-JAG token exchange at the IdP, jwt-bearer grant at the AS, no authorize redirect', () => {
  const [e] = auth([{ ...base, extension: 'enterprise-managed', idp: IDP }]);
  assert.equal(e.authorized, true);
  assert.deepEqual([...e.problems], []);
  assert.equal(e.extension, 'enterprise-managed');
  assert.equal(e.declares, 'io.modelcontextprotocol/enterprise-managed-authorization');
  const ex = e.wire.find((w) => w.msg.http === `POST ${IDP}/token`).msg.body;
  assert.equal(ex.grant_type, 'urn:ietf:params:oauth:grant-type:token-exchange');
  assert.equal(ex.requested_token_type, 'urn:ietf:params:oauth:token-type:id-jag');
  assert.equal(ex.audience, ISS);
  assert.equal(ex.resource, SERVER);
  const jb = tokenBody(e, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(jb.resource, SERVER);
  assert.ok(e.wire.some((w) => w.msg.http === `POST ${ISS}/token`));
  assert.ok(!e.wire.some((w) => w.msg.browser), 'the user is not sent to any authorization endpoint');
});

test('enterprise-managed: IdP policy denial yields no token; missing IdP and wrong audience are flagged', () => {
  const [d, miss, aud] = auth([
    { ...base, extension: 'enterprise-managed', idp: IDP, policy: 'deny' },
    { ...base, extension: 'enterprise-managed' },
    { ...base, extension: 'enterprise-managed', idp: IDP, audience: 'https://other.example' },
  ]);
  assert.equal(d.authorized, false);
  assert.deepEqual([...d.problems], []);
  assert.match(d.user, /policy/i);
  assert.ok(!d.wire.some((w) => w.msg.http === `POST ${ISS}/token`), 'no ID-JAG, no token request');
  assert.match(miss.problems.join(), /enterprise IdP/);
  assert.match(aud.problems.join(), /audience/);
});

test('refresh: expired token gets a 401, the client refreshes with resource, the retried call succeeds', () => {
  const [first, r] = auth([{ ...base, refreshToken: true }, { ...base, expired: true }]);
  assert.equal(first.authorized, true);
  assert.equal(r.authorized, true);
  assert.equal(r.refresh, 'ok');
  assert.equal(r.consent, 'none');
  assert.equal(r.status, 401);
  assert.deepEqual([...r.problems], []);
  assert.ok(!r.wire.some((w) => w.msg.browser), 'no consent on a good refresh');
  assert.match(r.wire[1].msg['WWW-Authenticate'], /error="invalid_token"/);
  assert.equal(tokenBody(r, 'refresh_token').resource, SERVER);
  assert.equal(r.wire[r.wire.length - 1].msg.http, '200');
  assert.match(r.wire[r.wire.length - 2].msg.http, /^POST https:\/\/x\.example\/mcp/);
});

test('refresh failure sends the user back through consent; no refresh token goes straight there', () => {
  const [, fail, , nort] = auth([
    { ...base, refreshToken: true }, { ...base, expired: true, refreshFails: true },
    { ...base, scope: 'b' }, { ...base, expired: true },
  ]);
  assert.equal(fail.refresh, 'failed');
  assert.equal(fail.authorized, true);
  assert.ok(has(fail, /authorize/), 'consent again');
  assert.ok(fail.wire.some((w) => w.msg.http === '400' && w.msg.body && w.msg.body.error === 'invalid_grant'));
  assert.equal(nort.refresh, 'none');
  assert.ok(has(nort, /authorize/));
  const [, denied, after] = auth([{ ...base, refreshToken: true }, { ...base, expired: true, refreshFails: true, consent: 'deny' }, { ...base, expired: true }]);
  assert.equal(denied.authorized, false);
  assert.match(after.problems.join(), /earlier token/);
});

test('refresh with no earlier token is a problem; ordinary flows carry no new fields', () => {
  const [lone] = auth([{ ...base, expired: true }]);
  assert.match(lone.problems.join(), /earlier token/);
  const [plain] = auth([base]);
  for (const k of ['extension', 'declares', 'refresh']) assert.ok(!(k in plain), k);
});
