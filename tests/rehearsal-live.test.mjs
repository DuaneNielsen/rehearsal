import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { loadSim, loadEngine } from '../build.mjs';
import { toolsFor } from '../mcp.mjs';
import { startServer, reviewFilePath, summarizeReview, readReview } from '../serve.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAIL_SIM = join(ROOT, 'examples/mail/mail.sim.js');

import { MCP_EXT_SIM, CC_CHANNELS, EXT_SIM_CHANNELS, withExtSim } from './ext-sim.mjs';
test('existing examples/mail/mail.sim.js passes --check and --export-json cleanly', () => {
  const chk = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), MAIL_SIM, '--check'], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);

  const exp = spawnSync(process.execPath, [join(ROOT, 'build.mjs'), MAIL_SIM, '--export-json'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  assert.equal(exp.status, 0, exp.stderr);
  const data = JSON.parse(exp.stdout);
  assert.equal(data.formatVersion, 1);
  assert.equal(data.name, 'Agent mail');
  assert.equal(data.analysis.passed, true);
  assert.ok(data.sim_sha256.length === 64);
  assert.ok(data.requirements.length >= 15);
  assert.ok(data.scenes.length > 0);
  assert.ok(data.scenes.every((s) => typeof s.traceHash === 'string' && s.traceHash.length === 8));
});

test('live server persists reviews, detects stale approvals on edit, and handles syntax errors safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-srv-'));
  const simPath = join(dir, 'live.sim.js');
  writeFileSync(simPath, EXT_SIM_CHANNELS, 'utf8');
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  try {
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /__REHEARSAL_LIVE__/);
    for (const id of ['harnessSelect', 'modeSelect', 'surfaceSelect', 'versionInput']) assert.match(html, new RegExp(`id="${id}"`));

    const loaded1 = loadSim(simPath);
    const rev1 = summarizeReview(loaded1, readReview(simPath));
    assert.equal(rev1.total, 1);
    assert.equal(rev1.unreviewed, 1);

    // Approve the path via HTTP POST /api/review
    const item = rev1.items[0];
    const postRes = await fetch(`${srv.url}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pathKey: item.pathKey, status: 'approved', note: 'looks good', traceHash: item.traceHash }),
    });
    assert.equal(postRes.status, 200);
    assert.ok(existsSync(reviewFilePath(simPath)));

    const rev2 = summarizeReview(loaded1, readReview(simPath));
    assert.equal(rev2.approved, 1);

    // Edit the sim so the trace changes -> approval automatically flips to "changed"
    writeFileSync(simPath, EXT_SIM_CHANNELS.replace('Disk full', 'CPU 100%'), 'utf8');
    const loaded2 = loadSim(simPath);
    const rev3 = summarizeReview(loaded2, readReview(simPath));
    assert.equal(rev3.approved, 0);
    assert.equal(rev3.changed, 1);

    // Mid-edit syntax error does not crash server
    writeFileSync(simPath, 'AgentSim.define({ broken syntax', 'utf8');
    const errRes = await fetch(`${srv.url}/api/sim`);
    assert.equal(errRes.status, 200);
    const errJson = await errRes.json();
    assert.equal(errJson.ok, false);
    assert.ok(errJson.error.length > 0);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP stdio server serves status, scenes, feedback, check, export, and embedded live UI', async () => {
  const child = spawn(process.execPath, [join(ROOT, 'mcp.mjs'), MAIL_SIM, '--port', '0'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const rpc = async (id, method, params = {}) => {
    const startLen = responses.length;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const found = responses.slice(startLen).find((r) => r.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout waiting for rpc ${method}`);
  };

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'rehearsal');

    const list = await rpc(2, 'tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes('rehearsal_status'));
    assert.ok(names.includes('rehearsal_export'));
    const ids = Object.keys(loadSim(MAIL_SIM).S.harnesses);
    for (const t of list.result.tools.filter((x) => x.inputSchema.properties.harness)) assert.deepEqual(t.inputSchema.properties.harness.enum, ids, t.name);

    const status = await rpc(3, 'tools/call', { name: 'rehearsal_status', arguments: {} });
    const st = status.result.structuredContent;
    assert.equal(st.checks.passed, true);
    assert.match(st.liveUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

    // Verify embedded live UI is actually reachable
    const uiRes = await fetch(st.liveUrl);
    assert.equal(uiRes.status, 200);

    const exp = await rpc(4, 'tools/call', { name: 'rehearsal_export', arguments: {} });
    assert.equal(exp.result.structuredContent.analysis.passed, true);
    // The selection arguments reach the replay.
    const expH = await rpc(6, 'tools/call', { name: 'rehearsal_export', arguments: { harness: 'codex', mode: 'headless', protocol: '2025-11-25', auth: 'api-key' } });
    assert.deepEqual({ ...expH.result.structuredContent.harnessSelection }, { mode: 'headless', surface: 'cli', version: '2.1.331', protocol: '2025-11-25', optIns: ['--channels'], auth: 'api-key' });

    const resRead = await rpc(5, 'resources/read', { uri: 'rehearsal://spec/export.json' });
    const parsedRes = JSON.parse(resRead.result.contents[0].text);
    assert.equal(parsedRes.name, 'Agent mail');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
  }
});

test('scenario tree has a search box and review-status filter wired to renderTree (#10814)', async () => {
  const srv = await startServer({ simPath: MAIL_SIM, port: 0, host: '127.0.0.1' });
  try {
    const html = await (await fetch(`${srv.url}/`)).text();
    const treeAt = html.indexOf('<div id="tree">');
    const searchAt = html.indexOf('id="treeSearch"');
    const statusAt = html.indexOf('id="treeStatus"');
    assert.ok(searchAt > 0 && statusAt > 0 && treeAt > 0, 'search, status and tree all present');
    assert.ok(searchAt < treeAt && statusAt < treeAt, 'filters sit above #tree');
    for (const v of ['all', 'unreviewed', 'approved', 'attention']) assert.match(html, new RegExp(`<option value="${v}">`));
    assert.match(html, /id="treeCount"/);
    assert.match(html, /terms\.every/);
    assert.match(html, /scenes match/);
    assert.match(html, /e\.key === 'Escape'/);
  } finally {
    await srv.close();
  }
});
