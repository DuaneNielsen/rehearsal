// UI smoke test: builds out/mail.html and loads it in headless Chrome over the DevTools protocol.
// Not part of `npm test` (slow); run with `npm run test:ui`. Node built-ins only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, globSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSim } from '../build.mjs';
import { reviewFilePath, startServer } from '../serve.mjs';
import { DEBRIEF } from '../runner.mjs';
import { addFinding, findingsFilePath, judgeFinding, readFindings, replaceFindings } from '../findings.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SIM = join(ROOT, 'examples/mail/mail.sim.js');
const PAGE = join(ROOT, 'out/mail.html');

const CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  .find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
const skip = CHROME ? false : 'skipped: no headless Chrome found (tried google-chrome, google-chrome-stable, chromium, chromium-browser)';

// The page must be self-contained: every network request goes to the local server (or is a local
// file/data/blob/about URL). Waits for fonts and settles, then names any remote request.
async function assertNoRemoteRequests(evaluate, requests, localOrigin) {
  await evaluate('document.fonts.ready.then(() => true)');
  await sleep(300);
  const remote = requests.filter((u) => {
    if (/^(file|data|blob|about|chrome):/.test(u)) return false;
    try { return !localOrigin || new URL(u).origin !== localOrigin; } catch { return true; }
  });
  assert.deepEqual(remote, [], `the page requested a remote origin: ${remote.join(', ')}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

// Starts headless Chrome and attaches to its page over the DevTools protocol.
async function openChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'rehearsal-ui-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-crash-reporter',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', detached: process.platform !== 'win32' });
  let ws;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { ws?.close(); } catch {}
    const alreadyExited = chrome.exitCode !== null || chrome.signalCode !== null;
    const exited = alreadyExited ? Promise.resolve() : new Promise((r) => chrome.once('exit', r));
    if (!alreadyExited) {
      // Kill the whole Chrome process group so child services (Network/Storage/crashpad)
      // cannot keep writing into profile/Default while rmSync cleans it up.
      if (process.platform !== 'win32' && chrome.pid) {
        try { process.kill(-chrome.pid, 'SIGKILL'); } catch {}
      }
      try { chrome.kill('SIGKILL'); } catch {}
    }
    await Promise.race([exited, sleep(5000)]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  try {
    const port = await waitFor(() => {
      try { return readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return null; }
    }, 'DevToolsActivePort', 30000); // a cold Chrome on a busy CI machine can need more than 10 s
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find((t) => t.type === 'page');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('devtools websocket failed')); });

    const errors = [];
    const requests = [];
    const pending = new Map();
    let id = 0;
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
      if (msg.method === 'Runtime.exceptionThrown') errors.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, (msg) => (msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Page.enable');
    return { send, evaluate, errors, requests, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test('ui.js renders the mail replay page in headless Chrome', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/mail/mail.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, `npm run build failed: ${built.stderr}`);
  assert.ok(existsSync(PAGE), 'out/mail.html was not written');
  const sim = loadSim(SIM);
  const sceneCount = sim.S.nodes(sim.def).length;
  assert.ok(sceneCount > 1);

  const { send, evaluate, errors, requests, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(PAGE).href });
    await waitFor(() => evaluate(`document.querySelectorAll('#tree .node').length > 0`), 'scenario tree');

    await assertNoRemoteRequests(evaluate, requests, null);

    // The tree renders every scene.
    assert.equal(await evaluate(`document.querySelectorAll('#tree .node').length`), sceneCount, 'tree node count should equal the scene count');

    // Selecting a scene renders rows.
    const pick = await evaluate(`(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; const n = ns[ns.length - 1]; n.click(); return n.dataset.node; })()`);
    await waitFor(() => evaluate(`document.querySelectorAll('#rows .row').length > 0`), 'rows after selecting a scene');
    assert.equal(await evaluate(`!!document.querySelector('#rows [data-scene="${pick}"]')`), true, 'rows should contain the selected scene band');

    // What is loaded at the start is a button each, and one opens that one alone; their count opens all of them.
    const loaded = await evaluate(`(() => { for (const n of document.querySelectorAll('#tree .node:not(.goto-stub)')) { n.click(); const box = document.querySelector('#rows .loaded[data-of="tool"]'); if (!box) continue; const part = box.closest('.part'); const names = JSON.parse(part.querySelector('pre').textContent).map((t) => t.name); const body = document.getElementById('resultBody'); const viewer = document.getElementById('resultViewer'); box.children[1].click(); const one = { title: document.getElementById('resultTitle').textContent, others: body.textContent.includes(names[0]) }; viewer.close(); part.querySelector('.count').click(); const all = names.every((x) => body.textContent.includes(x)); viewer.close(); return { names, buttons: box.children.length, count: part.querySelector('.count').textContent, hidden: part.querySelector('pre').offsetParent === null, one, all }; } return null; })()`);
    assert.equal(loaded.buttons, loaded.names.length);
    assert.match(loaded.count, new RegExp(`^${loaded.names.length} tools · ≈ \\d+ tok$`));
    assert.equal(loaded.hidden, true, 'the full JSON is not on the page');
    assert.deepEqual(loaded.one, { title: loaded.names[1], others: false });
    assert.equal(loaded.all, true, 'the count shows every definition');

    // A long payload is cut to 12 lines and says how many are left; they are in the viewer.
    const long = "[...document.querySelectorAll('#rows .part > .part-pre:not([data-io])')].find((p) => p.offsetParent)";
    await evaluate(`(() => { const pre = ${long}; pre.id = 'longOne'; pre.textContent = Array.from({ length: 40 }, (_, i) => 'line ' + (i + 1)).join('\\n'); })()`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor(() => evaluate("document.querySelector('#longOne + .more-lines')?.textContent === '28 more lines'"), 'the long payload cut');
    const cut = await evaluate(`(() => { const pre = document.getElementById('longOne'); document.querySelector('#longOne + .more-lines').click(); const viewer = document.getElementById('resultViewer'); const all = document.getElementById('resultBody').textContent.endsWith('line 40'); viewer.close(); return { scrolls: getComputedStyle(pre).overflowY, all }; })()`);
    assert.deepEqual(cut, { scrolls: 'hidden', all: true });

    // Pointing at the payload lights it up with its last line as one box, and a click opens all of it.
    const spot = await evaluate("(() => { const pre = document.getElementById('longOne'); pre.scrollIntoView({ block: 'center' }); const r = pre.getBoundingClientRect(); return { x: r.left + 60, y: r.top + 40 }; })()");
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...spot });
    const lit = await evaluate("(() => { const accent = getComputedStyle(document.querySelector('.brand')).color; return ['#longOne', '#longOne + .more-lines'].map((s) => getComputedStyle(document.querySelector(s)).borderLeftColor === accent); })()");
    assert.deepEqual(lit, [true, true]);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...spot, button: 'left', clickCount: 1 });
    assert.equal(await evaluate("document.getElementById('resultViewer').open && document.getElementById('resultBody').textContent.endsWith('line 40')"), true, 'a click on the payload opens all of it');
    await evaluate("document.getElementById('resultViewer').close()");

    // The header is one line, the path is one line, and nothing stands under the replay.
    const chrome = await evaluate(`(() => { const tops = [...document.querySelectorAll('.head > *')].filter((x) => x.offsetParent).map((x) => { const r = x.getBoundingClientRect(); return (r.top + r.bottom) / 2; }); return { line: Math.max(...tops) - Math.min(...tops) < 6, path: document.getElementById('path').offsetHeight < 24, inRail: !!document.querySelector('.rail #reviewSum'), last: document.querySelector('#viewReplay .main').getBoundingClientRect().bottom - document.getElementById('scroller').getBoundingClientRect().bottom < 2 }; })()`);
    assert.deepEqual(chrome, { line: true, path: true, inRail: true, last: true });

    // A click on either half of a call opens that half, and from there the other, the tool's description, and the owner's notes.
    const whole = await evaluate(`(() => { const out = {}; const body = document.getElementById('resultBody'); const viewer = document.getElementById('resultViewer'); const go = (s) => viewer.querySelector(s).click(); const call = document.querySelector('#rows .pair.slim'); out.tool = call.dataset.call; call.querySelector('[data-io=out]').click(); out.out = [viewer.open, body.className, body.textContent.length > 0, !!body.querySelector('[class^=json-]')]; go('[data-io=in]'); out.in = [body.className, JSON.parse(body.textContent).name.endsWith(out.tool)]; out.switch = !!viewer.querySelector('[data-from]'); go('[data-io=doc]'); out.doc = body.textContent; out.docColoured = !!body.querySelector('.json-key'); out.title = document.getElementById('resultTitle').textContent; go('.flag-btn'); const pop = document.getElementById('flagPopover'); out.flag = [viewer.contains(pop), pop.hidden, document.activeElement.id]; document.getElementById('flagPopCancel').click(); viewer.close(); return out; })()`);
    assert.deepEqual(whole.out, [true, 'console', true, true]);
    assert.deepEqual(whole.in, ['', true]);
    assert.equal(whole.switch, false, 'Replay has the one side: the script');
    const given = JSON.parse(whole.doc);
    assert.deepEqual([given.name.endsWith(whole.tool), given.description], [true, sim.def.tools[whole.tool].doc], 'it shows the definition the agent is given');
    assert.equal(whole.docColoured, true, 'coloured like any JSON');
    assert.ok(whole.title.endsWith(whole.tool));
    assert.deepEqual(whole.flag, [true, false, 'flagPopText'], 'the note is written over the dialog');

    // Replay shows a call beside its result; the terminal's copy of the call is Demo's job.
    await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
    const look = await evaluate(`(() => { const box = (e) => e.getBoundingClientRect(); const pair = document.querySelector('#rows .pair'); const [use, result] = pair ? [...pair.children].map(box) : []; return { tabs: [...document.querySelectorAll('.tabs .tab')].slice(0, 3).map((t) => t.textContent), beside: !!pair && Math.abs(use.top - result.top) < 2 && result.left >= use.right, copies: document.querySelectorAll('#rows .t-res').length }; })()`);
    assert.deepEqual(look.tabs, ['Intent', 'Demo', 'Replay']);
    assert.equal(look.beside, true, 'the result sits to the right of its call');
    assert.equal(look.copies, 0, 'no terminal copy of the result');
    const fit = await evaluate(`(() => { const box = (e) => e.getBoundingClientRect(); const [use, result] = [...document.querySelector('#rows .pair').children].map(box); const [ask, flag] = [...document.querySelectorAll('#rows .kind .row-actions')][0].children; return { slim: result.height < 30 && use.height < 30, oneLine: Math.abs(box(ask).top - box(flag).top) < 2 }; })()`);
    const con = await evaluate(`(() => { const [use, result] = [...document.querySelectorAll('#rows .pair')][0].querySelectorAll('.io-line'); const key = result.querySelector('.json-key'); return { result: result.classList.contains('console'), use: use.classList.contains('console'), elbow: getComputedStyle(result, '::before').content, coloured: !key || getComputedStyle(key).color !== getComputedStyle(result).color, text: result.textContent.includes('⎿') }; })()`);
    assert.deepEqual(con, { result: true, use: false, elbow: '"⎿ "', coloured: true, text: false }, 'the result looks like console output, and the elbow is not part of its text');
    const roles = await evaluate("[...document.querySelectorAll('#rows .role')].map((r) => r.textContent)");
    assert.ok(!roles.some((r) => /assistant/.test(r)), 'the API word assistant is not shown');
    assert.equal(fit.slim, true, 'a call is a line, and so is its result');
    assert.equal(await evaluate("document.querySelectorAll('.inspect-part').length"), 0);
    assert.equal(fit.oneLine, true, 'Question and Flag share a line, so short rows stay short');
    await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate("(() => { const [use, result] = [...document.querySelector('#rows .pair').children].map((e) => e.getBoundingClientRect()); return result.top >= use.bottom; })()"), true, 'in a narrow pane the result stacks under its call');
    await send('Emulation.clearDeviceMetricsOverride');

    // The ids beside a step say what they are, and each carries its requirement's text.
    const reqs = await evaluate(`(() => { const box = document.querySelector('#rows .kind .reqs'); const b = box.querySelector('[data-req]'); return { label: box.querySelector('.reqs-label').textContent, id: b.dataset.req, title: b.title }; })()`);
    assert.match(reqs.label, /^Requirements?$/, 'the ids are labelled as requirements');
    const declared = sim.def.requirements[reqs.id];
    assert.ok(reqs.title.includes(typeof declared === 'string' ? declared : declared.text), 'the tooltip shows the requirement text');

    // Stamps: approving a scene stamps the requirements its checks cite; a stamp that no longer
    // matches (a reworded requirement) marks the scene and its check as needing review.
    const stamped = await evaluate(`(() => { const a = AgentSim.analyze(AgentSim.sim); const n = AgentSim.nodes(AgentSim.sim).find((x) => (a.cites[x.id] || []).length); document.querySelector('#tree .node[data-node="' + n.id + '"]').click(); return { id: n.id, pathKey: n.pathKey }; })()`);
    const approveSel = `#rows [data-approve-node="${stamped.id}"]`;
    const treeBadge = (cls) => `!!document.querySelector('#tree .node[data-node="${stamped.id}"] .rbadge.${cls}')`;
    await waitFor(() => evaluate(`!!document.querySelector('${approveSel}')`), 'approve button of the stamped scene');
    await evaluate(`document.querySelector('${approveSel}').click()`);
    await waitFor(() => evaluate(treeBadge('approved')), 'approved badge');
    const saved = await evaluate(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('rehearsal-review:')); const r = JSON.parse(localStorage.getItem(k)); const rec = r.paths[${JSON.stringify(stamped.pathKey)}]; const had = Object.keys(rec.reqStamps || {}).length; for (const id of Object.keys(rec.reqStamps || {})) rec.reqStamps[id] = '00000000'; localStorage.setItem(k, JSON.stringify(r)); return had; })()`);
    assert.ok(saved > 0, 'the approval recorded reqStamps');
    await send('Page.reload');
    await waitFor(() => evaluate(treeBadge('needs_review')), 'needs_review badge after the stamp went stale');
    await evaluate(`document.querySelector('#tree .node[data-node="${stamped.id}"]').click()`);
    await waitFor(() => evaluate(`!!document.querySelector('#rows .expect .rbadge.needs_review')`), 'needs review tag on the check');
    assert.equal(await evaluate(`(() => { document.querySelector('#tree .node[data-node="${stamped.id}"] .rbadge').click(); return !!document.querySelector('#rows .expect.hit .rbadge.needs_review'); })()`), true, 'the ↻ lands on the check whose requirement was reworded');
    assert.equal(await evaluate(`document.querySelector('${approveSel}').textContent`), '↻ Re-approve');
    assert.match(await evaluate(`document.getElementById('reviewSum').textContent`), /1 with reworded requirements/);
    await evaluate(`document.querySelector('${approveSel}').click()`);
    await waitFor(() => evaluate(treeBadge('approved')), 'approved again after re-approval');

    // Switching the harness select re-renders.
    const before = await evaluate(`({ rows: document.getElementById('rows').innerHTML })`);
    const next = await evaluate(`(() => { const s = document.getElementById('harnessSelect'); const o = [...s.options].find((x) => x.value !== s.value); if (!o) return null; s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return o.value; })()`);
    assert.ok(next, 'harness select needs a second option');
    await waitFor(() => evaluate(`document.getElementById('rows').innerHTML !== ${JSON.stringify(before.rows)}`), 're-render after harness change');
    assert.ok(await evaluate(`document.querySelectorAll('#rows .row').length > 0`), 'rows should remain after harness switch');

    // Demo playback types the adapter's launch command, not a hardcoded `claude` (RV-CONTRACT-4),
    // and the busy line carries the adapter's glyph (RV-CONTRACT-5).
    await send('Page.navigate', { url: `${pathToFileURL(PAGE).href}?harness=codex#demo` });
    await waitFor(() => evaluate(`document.querySelectorAll('#tree .node').length > 0`), 'scenario tree (codex demo)');
    assert.equal(await evaluate(`window.__REHEARSAL_DEMO_POS__`), 0, 'Demo mode starts with playhead at step 0');
    await evaluate(`document.getElementById('play').click()`);
    // mail.sim.js pins Claude Code's --channels opt-in, and a sim's harnessOptions apply to every harness (a
    // known limit), so the codex launch line carries that flag; the point here is that it is codex, not claude.
    const CODEX_LINE = /\$ (\S+=\S+ )*codex( --channels)? ↵/;
    const typed = new Set();
    let busy = null;
    await waitFor(async () => {
      const snap = await evaluate(`({ prompt: [...document.querySelectorAll('.t-prompt')].map((e) => e.textContent).join('|'), busy: (document.querySelector('.p-busy') || {}).textContent || null, done: !!window.__REHEARSAL_DEMO_DONE__ })`);
      if (snap.prompt) typed.add(snap.prompt);
      if (snap.busy) busy = snap.busy;
      return [...typed].some((t) => CODEX_LINE.test(t)) && busy || snap.done;
    }, 'codex demo to type its launch command and go busy', 30000);
    const all = [...typed].join('\n');
    assert.match(all, CODEX_LINE, `typed shell lines:\n${all}`);
    assert.doesNotMatch(all, /claude/, `a codex demo typed claude:\n${all}`);
    assert.ok(busy && busy.startsWith('>_ Working'), `busy line: ${busy}`);

    // Selecting another scene in Demo mode resets the playhead to step 0.
    await evaluate(`(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()`);
    assert.equal(await evaluate(`window.__REHEARSAL_DEMO_POS__`), 0, 'Selecting a scene in Demo resets playhead to step 0');

    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    await close();
  }
});

test('a scene saved into the served sim file shows up on the open page', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-save-'));
  const simPath = join(dir, 'mini-mail.sim.js');
  cpSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), simPath);
  const before = readFileSync(simPath, 'utf8');
  const sceneCount = (() => { const s = loadSim(simPath); return s.S.nodes(s.def).length; })();
  const srv = await startServer({ simPath, port: 0, host: '127.0.0.1' });
  let close;
  try {
    const { send, evaluate, errors, requests, close: closeChrome } = await openChrome();
    close = closeChrome;
    await send('Page.navigate', { url: srv.url });
    await waitFor(() => evaluate(`document.querySelectorAll('#tree .node').length > 0`), 'scenario tree (live)');
    await assertNoRemoteRequests(evaluate, requests, new URL(srv.url).origin);
    assert.equal(await evaluate(`document.querySelectorAll('#tree .node').length`), sceneCount);

    // Pick a leaf; a scene saved under it from outside the page shows up in the tree, and the reader stays put.
    const leafTitle = await evaluate(`(() => { const n = [...document.querySelectorAll('#tree .node:not(.goto-stub)')].find((b) => b.textContent.includes('Read note, reply, and finish cleanly')); n.click(); return n.querySelector('.ntitle').textContent; })()`);
    assert.equal(leafTitle, 'Read note, reply, and finish cleanly');
    const at = loadSim(simPath);
    const leaf = at.S.nodes(at.def).find((n) => n.pathKey.endsWith(leafTitle));
    const res = await fetch(`${srv.url}/api/save-branch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ simSha256: createHash('sha256').update(before).digest('hex'), pathKey: leaf.pathKey, pos: at.S.run(at.def, leaf.id).total, title: 'Saved from outside', steps: [{ kind: 'user', text: 'Anything else?' }, { kind: 'stop' }] }) });
    assert.equal(res.status, 200, await res.clone().text());

    const after = readFileSync(simPath, 'utf8');
    assert.match(after, /scene\('Saved from outside', \[\n\s+user\('Anything else\?'\),\n\s+stop\(\),\n\s+\]\)/);
    const saved = loadSim(simPath);
    assert.ok(saved.S.nodes(saved.def).some((n) => n.pathKey.endsWith('Read note, reply, and finish cleanly > Saved from outside')));

    // The page reloaded the sim: one more scene in the tree.
    await waitFor(() => evaluate(`document.querySelectorAll('#tree .node').length === ${sceneCount + 1}`), 'tree with the saved scene');
    assert.equal(await evaluate(`document.querySelector('#tree .node.on .ntitle').textContent`), leafTitle);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');

    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    try { await close?.(); } finally {
      try { await srv.close(); } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  }
});

test('the scenario rail stays left of the main pane at a narrow viewport', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/mail/mail.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, `build failed: ${built.stderr}`);
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 600, height: 800, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: pathToFileURL(PAGE).href });
    await waitFor(() => evaluate(`document.querySelectorAll('#tree .node').length > 0`), 'scenario tree');
    const g = await evaluate(`(() => { const r = document.querySelector('.rail').getBoundingClientRect(); const m = document.querySelector('.main').getBoundingClientRect(); return { railLeft: r.left, railRight: r.right, railBottom: r.bottom, mainLeft: m.left, mainTop: m.top }; })()`);
    assert.ok(g.railLeft < g.mainLeft, `rail (left ${g.railLeft}) must be left of the main pane (left ${g.mainLeft})`);
    assert.ok(g.railRight <= g.mainLeft + 1, 'rail must not overlap the main pane');
    assert.ok(g.railBottom > g.mainTop, `rail must not be stacked above the main pane (rail bottom ${g.railBottom}, main top ${g.mainTop})`);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('the demo view renders a say reply as markdown: table, list, bold and code, with markup in the text kept as text', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-md-'));
  const simPath = join(dir, 'md.sim.js');
  const reply = ['Top **scores** for `<b>x</b>`:', '', '| name | score |', '| :--- | ---: |', '| ann | 3 |', '| bob | 5 |', '', '- first', '- second'].join('\n');
  writeFileSync(simPath, [
    'const { start, user, say, stop } = AgentSim.steps; const scene = AgentSim.scene;',
    'AgentSim.define({',
    "  name: 'md', server: 'md', worlds: { W: () => ({}) }, tools: { ping: { description: 'p', run: () => ({ ok: true }) } },",
    "  scenes: { 'W': [scene('Markdown reply', [start('s1', { agent: 'a' }), user('Show scores.'), say(" + JSON.stringify(reply) + '), stop()])] },',
    '});',
  ].join('\n'));
  const built = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'build', simPath], { cwd: dir, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const out = join(dir, 'out', readdirSync(join(dir, 'out')).find(f => f.endsWith('.html')));
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(out).href });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
    await evaluate("document.querySelector('#tree .node').click()");
    await waitFor(() => evaluate("!!document.querySelector('#rows .md-table')"), 'markdown table in the demo transcript');
    const got = await evaluate("(() => { const r = document.querySelector('#rows .md'); return { rows: r.querySelectorAll('tbody tr').length, th: [...r.querySelectorAll('th')].map(e => e.textContent), cells: [...r.querySelectorAll('td')].map(e => e.textContent), li: r.querySelectorAll('li').length, strong: r.querySelector('strong') && r.querySelector('strong').textContent, code: r.querySelector('code') && r.querySelector('code').textContent, injected: r.querySelectorAll('b').length, pipes: r.textContent.includes('|') }; })()");
    assert.deepEqual(got.th, ['name', 'score']);
    assert.equal(await evaluate("document.querySelector('#rows .cell > .screen > .t-prompt').textContent"), '> Show scores.', 'Replay shows the prompt as the user typed it');
    assert.deepEqual(got.cells, ['ann', '3', 'bob', '5']);
    assert.equal(got.rows, 2);
    assert.equal(got.li, 2);
    assert.equal(got.strong, 'scores');
    assert.equal(got.code, '<b>x</b>');
    assert.equal(got.injected, 0);
    assert.equal(got.pipes, false);
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
  }
});

test('a tick accepts feedback: the scene is approved at its trace, the note stays as resolved history, Approve full path unlocks (#11277)', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-accept-'));
  const simPath = join(dir, 'accept-fb.sim.js');
  writeFileSync(simPath, [
    'const { start, stop, say, expect } = AgentSim.steps;',
    'const scene = AgentSim.scene;',
    "AgentSim.define({ name: 'accept-fb', server: 'x', requirements: { A: 'a' }, mcp: { implements: ['A'] }, worlds: { W: () => ({}) },",
    "  scenes: { W: [scene('Root', [start('s'), say('hi'), stop()], [scene('Child', [say('more'), stop(), expect('A', 'ok', () => true)])])] } });",
  ].join('\n'), 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/accept-fb.html');
    const { send, evaluate, errors, close } = await openChrome();
    const KEY = 'rehearsal-review:accept-fb';
    const open = async (paths) => {
      await send('Page.navigate', { url: pathToFileURL(page).href });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate('localStorage.setItem(' + JSON.stringify(KEY) + ', JSON.stringify({ version: 1, paths: ' + JSON.stringify(paths) + ' }))');
      await send('Page.navigate', { url: pathToFileURL(page).href });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()");
      await waitFor(() => evaluate("!!document.getElementById('btnApproveFullPath')"), 'the approve button');
    };
    const saved = async () => JSON.parse(await evaluate('localStorage.getItem(' + JSON.stringify(KEY) + ')')).paths;
    try {
      // A step-level needs-change note on the Child scene: tick it on the step row.
      await open({});
      const ref = await evaluate("(() => { const r = [...document.querySelectorAll('#rows .row')].filter(x => x.querySelector('[data-flag-mode=needs_change]')).pop(); const b = r.querySelector('[data-flag-mode=needs_change]'); return { step: Number(r.dataset.step), type: b.dataset.flagType }; })()");
      await open({ 'W::Root > Child': { status: 'needs_change', note: 'reword this', traceHash: 'x', stepRef: ref } });
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), true);
      await waitFor(() => evaluate("!!document.querySelector('#rows [data-accept-flag]')"), 'the tick button on the feedback');
      await evaluate("document.querySelector('#rows [data-accept-flag]').click()");
      const after = (await waitFor(async () => { const p = await saved(); return p['W::Root > Child'] && p['W::Root > Child'].status === 'approved' ? p : null; }, 'the accepted scene'))['W::Root > Child'];
      assert.equal(after.note, '');
      assert.equal(after.resolved.length, 1);
      assert.equal(after.resolved[0].note, 'reword this');
      assert.equal(after.resolved[0].kind, 'needs_change');
      assert.ok(after.resolved[0].at);
      assert.match(await evaluate("document.querySelector('#rows .row-flag-note.is-resolved').textContent"), /reword this[\s\S]*accepted/);
      assert.equal(await evaluate("document.querySelectorAll('#rows .row-flag-note:not(.is-resolved)').length"), 0);
      // The accepted feedback no longer locks Approve full path (Root is still unreviewed, so it is ready to approve).
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), false);
      // A scene-level note (no step) is accepted from the footer, for every scene on the path with feedback.
      await open({ 'W::Root': { status: 'question', note: 'why?', traceHash: 'x' }, 'W::Root > Child': { status: 'unreviewed', note: 'check later' } });
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), true);
      await evaluate("document.getElementById('btnAcceptFeedback').click()");
      const both = await waitFor(async () => { const p = await saved(); return p['W::Root'] && p['W::Root'].status === 'approved' && p['W::Root > Child'] && p['W::Root > Child'].status === 'approved' ? p : null; }, 'both scenes accepted');
      assert.equal(both['W::Root'].resolved[0].note, 'why?');
      assert.equal(both['W::Root'].resolved[0].kind, 'question');
      assert.equal(both['W::Root > Child'].resolved[0].note, 'check later');
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), false);
      assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/accept-fb.html'), { force: true });
  }
});

test('reviewPaths group a happy scene with its error paths in the rail and the filter', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-paths-'));
  const simPath = join(dir, 'paths.sim.js');
  const src = readFileSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), 'utf8');
  assert.ok(src.includes('\n  scenes: {'));
  writeFileSync(simPath, src.replace('\n  scenes: {', `
  reviewPaths: [
    { title: 'Mail flow', happy: 'Read note, reply, and finish cleanly', errors: ['Export notes via async MCP Task'] },
  ],
  scenes: {`));
  const built = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'build', simPath], { cwd: dir, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const out = join(dir, 'out', readdirSync(join(dir, 'out')).find(f => f.endsWith('.html')));
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(out).href });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
    // Every scene is still in the rail, the error paths start closed, and the group is a filter option.
    assert.equal(await evaluate("document.querySelectorAll('#tree .node').length"), await evaluate('AgentSim.nodes(AgentSim.sim).length'));
    assert.equal(await evaluate("document.querySelectorAll('#tree .error-paths').length"), 1);
    assert.equal(await evaluate("document.querySelectorAll('#tree .error-paths[open]').length"), 0);
    assert.equal(await evaluate("[...document.querySelectorAll('#scenarioFilter option')].some(o => o.text === 'Mail flow')"), true);
    // The happy path opens first; filtering to the group lists only its scenes, the error scene under Error paths.
    assert.match(await evaluate("document.querySelector('#path').textContent"), /Read note, reply, and finish cleanly[^›]*$/);
    await evaluate(`(() => {
      const select = document.querySelector('#scenarioFilter');
      select.value = [...select.options].find(o => o.text === 'Mail flow').value;
      select.dispatchEvent(new Event('change'));
    })()`);
    assert.equal(await evaluate("document.querySelectorAll('#tree .node').length"), 2);
    await evaluate("document.querySelector('#tree summary').click()");
    await evaluate("document.querySelector('#tree details .node').click()");
    assert.match(await evaluate("document.querySelector('#path').textContent"), /Export notes via async MCP Task$/);
    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    await close();
  }
});

test('Tools & skills tab renders agent definitions, stacked canonical payloads, and skill frontmatter/body', { skip, timeout: 60000 }, async () => {
  const miniSim = join(ROOT, 'examples/mini-mail/mini-mail.sim.js');
  const miniPage = join(ROOT, 'out/mini-mail.html');
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/mini-mail/mini-mail.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const { S, def } = loadSim(miniSim);
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(miniPage).href });
    await waitFor(() => evaluate("!!document.querySelector('#tabTools')"), 'Tools & skills tab');

    await evaluate("document.querySelector('#tabTools').click()");
    await waitFor(() => evaluate("!document.querySelector('#viewTools').hidden && document.querySelectorAll('#viewTools .tools-entry').length > 0"), 'Tools & skills view');
    assert.equal(await evaluate("document.querySelector('#viewReplay').hidden"), true);
    assert.equal(await evaluate("document.querySelectorAll('#viewTools [data-catalog-kind=\"tool\"]').length"), Object.keys(def.tools).length);
    assert.equal(await evaluate("document.querySelectorAll('#viewTools [data-catalog-kind=\"skill\"]').length"), Object.keys(def.skills).length);

    // Select read_notes and verify stacked canonical input/output payloads.
    await evaluate("document.querySelector('#viewTools [data-catalog-name=\"read_notes\"]').click()");
    const toolView = await evaluate(`(() => {
      const inp = document.querySelector('[data-tools-input]').getBoundingClientRect();
      const out = document.querySelector('[data-tools-output]').getBoundingClientRect();
      return {
        name: document.querySelector('[data-tools-name]').textContent,
        kind: document.querySelector('[data-tools-kind]').textContent,
        exposure: document.querySelector('[data-tools-exposure]').textContent,
        inputText: document.querySelector('[data-tools-input]').textContent,
        outputText: document.querySelector('[data-tools-output]').textContent,
        outputSource: document.querySelector('[data-tools-output-source]').textContent,
        stacked: out.top >= inp.bottom,
        highlighted: !!document.querySelector('[data-tools-input] .json-key'),
      };
    })()`);
    assert.equal(toolView.name, 'read_notes');
    assert.equal(toolView.kind, 'Tool');
    assert.match(toolView.exposure, /mcp__mini_mail__read_notes/);
    assert.match(toolView.inputText, /"unread_only": true/);
    assert.ok(toolView.outputText.length > 2);
    assert.match(toolView.outputSource, /^from "/);
    assert.equal(toolView.stacked, true, 'Canonical output must stack below canonical input');
    assert.equal(toolView.highlighted, true, 'Canonical JSON should be syntax-highlighted');

    // Copy button next to tool name copies the tool name and shows copied state.
    const copied = await evaluate(`(async () => {
      const btn = document.querySelector('[data-copy-name]');
      btn.click();
      await new Promise(r => setTimeout(r, 30));
      return { name: btn.dataset.copyName, copied: btn.classList.contains('copied') };
    })()`);
    assert.equal(copied.name, 'read_notes');
    assert.equal(copied.copied, true);

    // Select export_notes (async tool).
    await evaluate("document.querySelector('#viewTools [data-catalog-name=\"export_notes\"]').click()");
    assert.equal(await evaluate("document.querySelector('[data-tools-kind]').textContent"), 'Async tool');

    // Select triage skill and verify catalog entry, frontmatter, and loaded body.
    await evaluate("document.querySelector('#viewTools [data-catalog-name=\"triage\"]').click()");
    const skillView = await evaluate(`({
      name: document.querySelector('[data-tools-name]').textContent,
      kind: document.querySelector('[data-tools-kind]').textContent,
      exposure: document.querySelector('[data-tools-exposure]').textContent,
      frontmatter: document.querySelector('[data-tools-frontmatter]').textContent,
      body: document.querySelector('[data-tools-body]').textContent,
    })`);
    assert.equal(skillView.name, 'triage');
    assert.equal(skillView.kind, 'Skill');
    assert.match(skillView.exposure, /^\/mini_mail:triage — /);
    assert.match(skillView.frontmatter, /name: triage/);
    assert.match(skillView.body, /# Triage Skill/);

    // Default order is A -> Z; clicking the sort icon toggles Z -> A and back.
    const alphaOrder = await evaluate(`[...document.querySelectorAll('#viewTools [data-catalog-kind="tool"]')].map(b => b.dataset.catalogName)`);
    assert.deepEqual(alphaOrder, [...Object.keys(def.tools)].sort((a, b) => a.localeCompare(b)));

    const descOrder = await evaluate(`(() => {
      document.querySelector('#toolsSort').click();
      return [...document.querySelectorAll('#viewTools [data-catalog-kind="tool"]')].map(b => b.dataset.catalogName);
    })()`);
    assert.deepEqual(descOrder, [...Object.keys(def.tools)].sort((a, b) => b.localeCompare(a)));

    const backToAlpha = await evaluate(`(() => {
      document.querySelector('#toolsSort').click();
      return [...document.querySelectorAll('#viewTools [data-catalog-kind="tool"]')].map(b => b.dataset.catalogName);
    })()`);
    assert.deepEqual(backToAlpha, [...Object.keys(def.tools)].sort((a, b) => a.localeCompare(b)));

    // Search filters tools and skills and updates section count.
    const filtered = await evaluate(`(() => {
      const inp = document.querySelector('#toolsSearch');
      inp.value = 'spill';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        tools: [...document.querySelectorAll('#viewTools [data-catalog-kind="tool"]')].map(b => b.dataset.catalogName),
        skills: [...document.querySelectorAll('#viewTools [data-catalog-kind="skill"]')].map(b => b.dataset.catalogName),
        headings: [...document.querySelectorAll('#viewTools .tools-lists h2')].map(h => h.textContent),
      };
    })()`);
    assert.deepEqual(filtered.tools, ['export_notes']);
    assert.deepEqual(filtered.skills, []);
    assert.equal(filtered.headings[0], `Tools (1/${Object.keys(def.tools).length})`);

    // Protocol tab renders current standards, legacy standards, and unsupported-by-simulator tables.
    await evaluate("document.querySelector('#tabProtocol').click()");
    await waitFor(() => evaluate("!document.querySelector('#viewProtocol').hidden && !!document.querySelector('[data-proto-era]')"), 'Protocol view');
    const proto = await evaluate(`({
      replayHidden: document.querySelector('#viewReplay').hidden,
      toolsHidden: document.querySelector('#viewTools').hidden,
      bodyClass: document.body.classList.contains('is-protocol'),
      currentRows: document.querySelectorAll('[data-proto-current] tbody tr').length,
      currentLinks: document.querySelectorAll('[data-proto-current] a[href^="https://"]').length,
      currentText: document.querySelector('[data-proto-current]').textContent,
      legacyText: document.querySelector('[data-proto-legacy]').textContent,
      harnessRows: document.querySelectorAll('[data-proto-harnesses] tbody tr').length,
      harnessText: document.querySelector('[data-proto-harnesses]').textContent,
      unsupportedRows: document.querySelectorAll('[data-proto-unsupported] tbody tr').length,
    })`);
    assert.equal(proto.replayHidden, true);
    assert.equal(proto.toolsHidden, true);
    assert.equal(proto.bodyClass, true);
    assert.ok(proto.currentRows >= 3);
    assert.equal(proto.currentLinks, proto.currentRows, 'every current standard row links to its spec URL');
    assert.match(proto.currentText, /SEP-2663/);
    assert.match(proto.currentText, /SEP-3415/);
    assert.match(proto.legacyText, /only current standards/);
    assert.equal(proto.harnessRows, Object.keys(S.harnesses).length, 'renders all harnesses without switching');
    assert.match(proto.harnessText, /Claude Code/);
    assert.match(proto.harnessText, /Antigravity/);
    assert.ok(proto.unsupportedRows >= 3);

    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('an antigravity backgroundWatch renders the background task and the wake it causes', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-agy-watch-'));
  const simPath = join(dir, 'agy-watch.sim.js');
  writeFileSync(simPath, `const { start, stop, push, say, backgroundWatch, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'agy-watch', server: 'watchy', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'] },
  events: { tick: { implements: ['A'], doc: 'a tick' } },
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('Watcher wakes the idle session', [start('s'), backgroundWatch('tick', { via: 'run_command', command: 'curl -N http://localhost/api/v1/events | head -n 1' }), stop(), push('tick', 'one'), say('woke'), expect('A', 'ok', () => true)])] } });`, 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/agy-watch.html');
    const { send, evaluate, errors, close } = await openChrome();
    try {
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?harness=antigravity` });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()");
      const rows = await waitFor(() => evaluate("(() => { const t = document.getElementById('rows').textContent; return t.includes('background task w1') ? t : null; })()"), 'the watcher row');
      assert.match(rows, /Ran command: curl -N http:\/\/localhost\/api\/v1\/events/);
      assert.match(rows, /Background task w1 finished/);
      assert.match(rows, /background watcher/);
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/agy-watch.html'), { force: true });
  }
});

test('the waiter is drawn as each harness runs it, and marks the moment it fires', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/wake/wake.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const page = join(ROOT, 'out/wake.html');
  const { send, evaluate, errors, close } = await openChrome();
  try {
    for (const [harness, call] of [['claude-code', /Bash\(node wait\.mjs /], ['codex', /exec_command\(\.\/codex-relay\.sh /]]) {
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?harness=${harness}` });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[0].click(); })()");
      const rows = await waitFor(() => evaluate("(() => { const t = document.getElementById('rows').textContent; return t.includes('Waiter w1 fired') ? t : null; })()"), 'the waiter rows');
      assert.match(rows, call);
    }
    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    await close();
    rmSync(page, { force: true });
  }
});

test('a Claude Code Monitor watcher is drawn as the Monitor tool call, and a service actor stays out of the terminal', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-cc-watch-'));
  const simPath = join(dir, 'cc-watch.sim.js');
  writeFileSync(simPath, `const { start, stop, push, say, rest, authorize, backgroundWatch, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'cc-watch', server: 'watchy', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], auth: { issuer: 'https://login.example' }, transports: { stdio: false } },
  events: { tick: { implements: ['A'], doc: 'a tick' } },
  worlds: { W: () => ({}) },
  rest: { 'POST /runs': { implements: ['A'], doc: 'start', auth: true, run(s, req, ctx) { return { by: ctx.principal.subject }; } } },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('Monitor and a service', [start('s'),
    backgroundWatch('tick', { via: 'monitor', command: 'curl -N http://localhost/api/v1/events', description: 'watch ledger events' }),
    backgroundWatch('tick', { via: 'hook', command: 'curl -N http://localhost/api/v1/events | head -n 1', name: 'h1' }),
    authorize({ server: 'https://x.example/mcp', scope: 'run', actor: 'runner', principal: { subject: 'svc-runner' }, prm: { authorization_servers: ['https://login.example'] }, as: { issuer: 'https://login.example', client_id_metadata_document_supported: true } }),
    rest('POST /runs', {}, { actor: 'runner' }),
    stop(), push('tick', 'one'), expect('A', 'ok', () => true)])] } });`, 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/cc-watch.html');
    const { send, evaluate, errors, close } = await openChrome();
    try {
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?harness=claude-code` });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()");
      const user = await waitFor(() => evaluate("(() => { const t = [...document.querySelectorAll('#rows .cell .screen')].map((c) => c.textContent).join('\\n'); return t.includes('Monitor') ? t : null; })()"), 'the monitor row');
      assert.match(user, /Monitor\(.*curl -N http:\/\/localhost\/api\/v1\/events/s);
      assert.match(user, /watch ledger events/);
      assert.match(user, /asyncRewake/);
      assert.doesNotMatch(user, /Ran command/);
      assert.doesNotMatch(user, /svc-runner|runner/, 'the service\'s sign-in and REST call are not in the agent terminal');
      const rows = await evaluate("document.getElementById('rows').textContent");
      assert.match(rows, /runner/, 'but they are shown, in the actor band');
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/cc-watch.html'), { force: true });
  }
});

test('a scene that calls start() below the root shows the warning on the scene', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-nested-start-'));
  const simPath = join(dir, 'nested-start.sim.js');
  writeFileSync(simPath, `const { start, stop, say } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'nested-start', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) },
  scenes: { W: [scene('Ana creates', [start('ana'), say('hi'), stop()], [scene('Kim claims', [start('kim'), say('hi'), stop()])])] } });`, 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/nested-start.html');
    const { send, evaluate, errors, close } = await openChrome();
    try {
      await send('Page.navigate', { url: pathToFileURL(page).href });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()");
      const warn = await waitFor(() => evaluate("(() => { const w = [...document.querySelectorAll('#rows [data-scene-warn]')].map((e) => e.textContent).join('\\n'); return w || null; })()"), 'the scene warning');
      assert.match(warn, /Ana creates > Kim claims/);
      assert.match(warn, /scenario inside a scenario/);
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/nested-start.html'), { force: true });
  }
});

test('the latest human prompt stays at the top of the replay, and the next one pushes it out', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-pin-'));
  const simPath = join(dir, 'mini-mail.sim.js');
  cpSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), simPath);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const pin = () => evaluate("(() => { const p = document.getElementById('pin'); const s = document.getElementById('scroller').getBoundingClientRect(); return p.hidden ? null : { kind: p.querySelector('.kind').textContent, text: p.querySelector('.cell').textContent, top: Math.round(p.firstElementChild.getBoundingClientRect().top - s.top), bottom: Math.round(p.firstElementChild.getBoundingClientRect().bottom - s.top) }; })()");
  const pick = (title) => evaluate(`[...document.querySelectorAll('#tree .node:not(.goto-stub)')].find((n) => n.textContent.includes('${title}')).click()`);
  // Scrolls until the row of a prompt starts this far below the top of the pane.
  const bring = async (text, px) => {
    await evaluate(`(() => { const s = document.getElementById('scroller'); const r = [...document.querySelectorAll('#rows > .row')].find((x) => (x.querySelector('.cell > .screen') || x).textContent.trim() === '> ${text}'); s.scrollTop += r.getBoundingClientRect().top - s.getBoundingClientRect().top - (${px}); })()`);
    await evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(1))))');
  };
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'the scenario tree');
    // The title of the selected scene is at the top, with no prompt from the scene before it over it.
    const settle = () => evaluate('new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(1))))');
    const scrollBy = async (px) => { await evaluate(`document.getElementById('scroller').scrollTop += ${px}`); await settle(); };
    const said = 'Check my work and finish up.';
    await pick('Read note, reply, and finish cleanly');
    await settle();
    assert.equal(await pin(), null);
    assert.equal(await evaluate("Math.abs(document.querySelector('#rows .band.scene.own').getBoundingClientRect().top - document.getElementById('scroller').getBoundingClientRect().top) <= 1"), true, 'the title starts at the top');
    // It has no prompt of its own, so the scene holds the place, with the prompt it carries on from.
    await scrollBy(200);
    const at = await pin();
    assert.deepEqual([at.kind, at.text, at.top], ['Selected scene', `Read note, reply, and finish cleanly> ${said}`, 0]);
    // Going back up, its title is pushing out the prompt before it.
    await scrollBy(-220);
    const out = await pin();
    assert.equal(out.text, `> ${said}`);
    // This one opens on a prompt: its title goes up with the prompt right under it, and the prompt takes the place.
    await pick('Export notes via async MCP Task');
    await bring('Export my inbox to a file.', 20);
    assert.equal(await pin(), null, 'nothing comes back over a prompt on its way to the top');
    await bring('Export my inbox to a file.', -10);
    const locked = await pin();
    assert.deepEqual([locked.text, locked.top], ['> Export my inbox to a file.', 0]);
    // Until the first prompt the start of the session holds the place, with its scene, and the prompt pushes it out too.
    await bring('Check my work and finish up.', 150);
    const start = await pin();
    assert.deepEqual([start.kind, start.text, start.top], ['Session start', 'Session starts from AGENT_MAIL_INBOX and receives a note', 0]);
    await bring('Check my work and finish up.', 20);
    const leaving = await pin();
    assert.ok(leaving.kind === 'Session start' && Math.abs(leaving.bottom - 20) <= 1, JSON.stringify(leaving));
    await bring('Check my work and finish up.', -10);
    assert.deepEqual([(await pin()).kind, (await pin()).text], ['Prompt', '> Check my work and finish up.']);
    // At the very top the scene's own title is there to read, and the demo pins nothing.
    await evaluate("document.getElementById('scroller').scrollTop = 0");
    await waitFor(async () => (await pin()) === null, 'nothing over the first title');
    await evaluate("location.hash = '#demo'");
    await waitFor(() => evaluate("document.querySelector('.main').classList.contains('is-demo')"), 'the demo');
    assert.equal(await pin(), null);
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scene that opens on a prompt leaves the top to the old prompt until its own one pushes it out', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-handover-'));
  const simPath = join(dir, 'h.sim.js');
  const pings = Array.from({ length: 8 }, () => "call('ping', {})").join(', ');
  writeFileSync(simPath, [
    'const { scene } = AgentSim; const { start, user, call, say, stop, expect } = AgentSim.steps;',
    "AgentSim.define({ name: 'h', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) } },",
    `  scenes: { W: [scene('Root', [start('s'), user('one'), ${pings}, say('hi'), stop()], [scene('Child', [user('two'), ${pings}, expect('A', 'it pings', () => true), say('more'), stop()])])] } });`,
  ].join('\n'));
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  // The pin with the title of Child, then its prompt, this far below the top of the pane.
  const at = (px) => evaluate(`(() => { const s = document.getElementById('scroller'); const rows = [...document.querySelectorAll('#rows > .row')]; const t = rows.findIndex((r) => r.dataset.scene && r.textContent.includes('Child')); const top = s.getBoundingClientRect().top; s.scrollTop += rows[t + 1].getBoundingClientRect().top - top - (${px}); s.dispatchEvent(new Event('scroll')); const p = document.getElementById('pin'); const r = p.firstElementChild.getBoundingClientRect(); return p.hidden ? null : [p.querySelector('.cell').textContent, Math.round(r.top - top), Math.round(r.bottom - top)]; })()`);
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 600, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'the scenario tree');
    await evaluate("[...document.querySelectorAll('#tree .node')].find((n) => n.textContent.includes('Child')).click()");
    // Taken to the title, the reader sees it with nothing over it, and it goes up until its prompt takes the place.
    assert.equal(await at(40), null);
    assert.equal(await at(5), null);
    assert.deepEqual((await at(-5)).slice(0, 2), ['> two', 0]);
    // Scrolling down to it, the old prompt stays whole until the new one touches it, whatever the title does.
    const whole = await at(300);
    assert.deepEqual(whole.slice(0, 2), ['> one', 0]);
    assert.deepEqual(await at(whole[2] + 2), whole);
    for (const px of [40, 25, 10]) {
      const [text, , bottom] = await at(px);
      assert.equal(text, '> one');
      assert.ok(Math.abs(bottom - px) <= 1, `the old prompt ends where the new one starts: ${bottom} at ${px}`);
    }
    assert.deepEqual((await at(-5)).slice(0, 2), ['> two', 0]);
    assert.match(await evaluate("document.querySelector('#rows .band.expect').textContent"), /^✓ check/);
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review next starts playing; Space pauses and resumes; arrows step; typing fields ignore the keys (#11273)', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', SIM], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const { send, evaluate, errors, close } = await openChrome();
  const key = (k, target = 'document') => evaluate(`${target}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`);
  const label = () => evaluate("document.getElementById('play').textContent");
  const pos = () => evaluate("Number(document.getElementById('slider').value)");
  try {
    await send('Page.navigate', { url: pathToFileURL(PAGE).href });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
    // Picking a scene from the menu keeps today's behaviour: it opens paused.
    await evaluate("document.querySelector('#tree .node:not(.goto-stub)').click()");
    await sleep(500);
    assert.equal(await label(), 'Play', 'a scene picked from the menu is paused');
    // Space plays and pauses.
    await key(' ');
    assert.equal(await label(), 'Pause', 'Space starts playback');
    await key(' ');
    assert.equal(await label(), 'Play', 'Space pauses it');
    // Arrows step one step and pause.
    await evaluate("document.getElementById('first').click()");
    const p0 = await pos();
    await key('ArrowRight');
    assert.equal(await pos(), p0 + 1);
    await key('ArrowLeft');
    assert.equal(await pos(), p0);
    // Keys typed into a note or answer field do nothing.
    await key(' ', "document.getElementById('flagPopText')");
    await key('ArrowRight', "document.getElementById('flagPopText')");
    assert.equal(await label(), 'Play', 'Space in a text field does not play');
    assert.equal(await pos(), p0, 'an arrow in a text field does not step');
    // Review next opens the next scene and plays at once.
    await evaluate("(() => { const s = document.getElementById('slider'); s.value = s.max; s.dispatchEvent(new Event('input', { bubbles: true })); })()");
    const hasNext = await waitFor(() => evaluate("!!document.getElementById('btnReviewNext')"), 'the Review next button');
    assert.ok(hasNext);
    await evaluate("document.getElementById('btnReviewNext').click()");
    assert.equal(await label(), 'Pause', 'Review next starts playing straight away');
    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    await close();
  }
});

test('the demo view keeps a running Monitor/hook watcher visible and marks the moment it fires (#11274)', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-watch-ind-'));
  const simPath = join(dir, 'watch-ind.sim.js');
  writeFileSync(simPath, `const { start, stop, push, say, backgroundWatch, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'watch-ind', server: 'watchy', requirements: { A: 'a' },
  mcp: { implements: ['A'], versions: ['2026-07-28'], transports: { stdio: false } },
  events: { tick: { implements: ['A'], doc: 'a tick' }, tock: { implements: ['A'], doc: 'a tock' } },
  worlds: { W: () => ({}) },
  tools: { t: { implements: ['A'], doc: 'd', run() { return 1; } } },
  scenes: { W: [scene('Watchers', [start('s'),
    backgroundWatch('tick', { via: 'monitor', command: 'curl -N http://localhost/api/v1/events', description: 'watch ledger events' }),
    backgroundWatch('tock', { via: 'hook', command: 'curl -N http://localhost/api/v1/events | head -n 1', name: 'h1' }),
    say('running a job'),
    push('tick', 'one'),
    say('still going'),
    push('tock', 'two'),
    say('done'), stop(), expect('A', 'ok', () => true)])] } });`, 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/watch-ind.html');
    const { send, evaluate, errors, close } = await openChrome();
    const ind = () => evaluate("[...document.querySelectorAll('#rows .demo-watchers .demo-watcher')].map((e) => e.textContent.trim() + '|' + e.className).join('\\n')");
    const goTo = async (n) => {
      await evaluate(`(() => { const s = document.getElementById('slider'); s.value = ${n}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor(() => evaluate(`window.__REHEARSAL_DEMO_POS__ === ${n}`), `position ${n}`);
    };
    try {
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?harness=claude-code#demo` });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("document.querySelector('#tree .node:not(.goto-stub)').click()");
      await waitFor(() => evaluate('window.__REHEARSAL_DEMO_TOTAL__ > 0'), 'total');
      await goTo(2);
      assert.equal(await ind(), '', 'no indicator before a watcher starts');
      await goTo(3);
      const one = await ind();
      assert.match(one, /Monitor w1 running: watch ledger events/);
      assert.ok(await evaluate("!!document.querySelector('#rows .demo-footer .demo-status .demo-watcher')"), 'the indicator sits in the footer status row, as in Claude Code (#11278)');
      await goTo(4);
      const two = await ind();
      assert.match(two, /Monitor w1 running/);
      assert.match(two, /asyncRewake hook h1 running/);
      await goTo(5); // a say step: both still running
      assert.match(await ind(), /Monitor w1 running[\s\S]*hook h1 running/);
      await goTo(6); // push tick: the Monitor fires
      const fired = await ind();
      assert.match(fired, /Monitor w1 fired/);
      assert.match(fired, /hook h1 running/);
      assert.ok(await evaluate("!!document.querySelector('#rows [data-watch-fired=\"w1\"]')"), 'a trigger mark in the transcript');
      await goTo(7);
      const after = await ind();
      assert.doesNotMatch(after, /Monitor w1/, 'the finished Monitor leaves the indicator');
      assert.match(after, /hook h1 running/);
      await goTo(8);
      assert.match(await ind(), /hook h1 fired/);
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/watch-ind.html'), { force: true });
  }
});

test('Approve full path is disabled while a scene on the path has feedback, and names the scenes (#11275)', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-approve-fb-'));
  const simPath = join(dir, 'approve-fb.sim.js');
  writeFileSync(simPath, `const { start, stop, say, expect } = AgentSim.steps;
const scene = AgentSim.scene;
AgentSim.define({ name: 'approve-fb', server: 'x', requirements: { A: 'a' },
  mcp: { implements: ['A'] }, worlds: { W: () => ({}) },
  scenes: { W: [scene('Root', [start('s'), say('hi'), stop()], [scene('Child', [say('more'), stop(), expect('A', 'ok', () => true)])])] } });`, 'utf8');
  try {
    const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', simPath], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const page = join(ROOT, 'out/approve-fb.html');
    const { send, evaluate, errors, close } = await openChrome();
    const KEY = 'rehearsal-review:approve-fb';
    const open = async (paths) => {
      await send('Page.navigate', { url: pathToFileURL(page).href });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate(`localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ version: 1, paths: ${JSON.stringify(paths)} }))`);
      await send('Page.navigate', { url: pathToFileURL(page).href });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const ns = [...document.querySelectorAll('#tree .node:not(.goto-stub)')]; ns[ns.length - 1].click(); })()");
      await waitFor(() => evaluate("!!document.getElementById('btnApproveFullPath')"), 'the approve button');
    };
    const stored = () => evaluate(`localStorage.getItem(${JSON.stringify(KEY)})`);
    try {
      const fb = { 'W::Root': { status: 'needs_change', note: 'fix the greeting', traceHash: 'x' }, 'W::Root > Child': { status: 'question', note: 'why two turns?', traceHash: 'x' } };
      await open(fb);
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), true, 'disabled with feedback on the path');
      const foot = await evaluate("document.getElementById('ledgerFoot').textContent");
      assert.match(foot, /2 scenes on this path have feedback to address/);
      assert.doesNotMatch(foot, /End of path/, 'the path is named at the top, not again at the foot');
      assert.match(foot, /Root/);
      assert.match(foot, /Child/);
      const before = await stored();
      await evaluate("document.getElementById('btnApproveFullPath').click()");
      assert.equal(await stored(), before, 'a click on the disabled button changes nothing');
      // A note alone (on an otherwise unreviewed scene) counts too.
      await open({ 'W::Root > Child': { status: 'unreviewed', note: 'check later' } });
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), true, 'a note disables it');
      assert.match(await evaluate("document.getElementById('ledgerFoot').textContent"), /1 scene on this path has feedback to address/);
      // A note on an approved scene says why it was approved: it blocks nothing, shows under the scene title and survives a batch approve.
      await open({ 'W::Root': { status: 'approved', note: 'carried forward', traceHash: 'x' } });
      assert.match(await evaluate("document.querySelector('#rows [data-scene-note]').textContent"), /carried forward/);
      // Open feedback on the whole scene, or on a step the path no longer has, shows there too.
      await open({ 'W::Root': { status: 'needs_change', note: 'fix it all', traceHash: 'x', stepRef: { step: 99, type: 'tool' } } });
      assert.match(await evaluate("document.querySelector('#rows [data-scene-note]').textContent"), /fix it all/);
      // The review badge in the menu opens the step the feedback was left on; the scene's name opens the scene.
      await open({});
      const ref = await evaluate("(() => { const r = [...document.querySelectorAll('#rows .row')].filter(x => x.querySelector('[data-flag-mode=needs_change]'))[0]; return { step: Number(r.dataset.step), type: r.querySelector('[data-flag-mode=needs_change]').dataset.flagType }; })()");
      await open({ 'W::Root': { status: 'needs_change', note: 'greet by name', traceHash: 'x', stepRef: ref } });
      const pick = (what) => evaluate(`(() => { document.querySelector('#tree .node:not(.goto-stub) ${what}').click(); const n = document.querySelector('#rows .hit .row-flag-note'); return n ? n.textContent.includes('greet by name') : false; })()`);
      assert.equal(await pick('.ntitle'), false, 'the name opens the scene, not the feedback');
      assert.equal(await pick('.rbadge'), true, 'the badge lands on the flagged step');
      // Addressed feedback keeps its ↻; a scene that was only approved and now plays differently shows none.
      const redo = () => evaluate("document.querySelectorAll('#tree .rbadge').length");
      await open({ 'W::Root': { status: 'needs_change', note: 'greet by name', traceHash: 'older', stepRef: ref } });
      assert.equal(await evaluate("document.querySelector('#tree .rbadge').textContent"), '↻');
      assert.equal(await pick('.rbadge'), true, 'the ↻ lands on the addressed feedback');
      await open({ 'W::Root': { status: 'approved', note: 'carried forward', traceHash: 'older', stepRef: null } });
      assert.equal(await redo(), 0, 'no badge without feedback to open');
      assert.ok(await evaluate("[...document.querySelectorAll('#rows [data-approve-node]')].some((b) => b.textContent.includes('Re-approve'))"), 'the scene itself still asks for a new approval');
      // Each scene is approved at its end; approving it folds it, and it stays folded on the paths that share it.
      await open({});
      const layout = () => evaluate(`[...document.querySelectorAll('#rows > .row')].map((r) => r.dataset.scene ? 'title' : r.querySelector('.tear') ? 'fold' : r.dataset.sceneEnd ? 'end:' + r.querySelector('button').textContent : 'step')`);
      assert.equal(await evaluate("document.querySelectorAll('#rows .band.scene [data-approve-node]').length"), 0, 'nothing to approve above what is to be read');
      const before2 = await layout();
      assert.deepEqual([before2[0], ...before2.filter((x) => x.startsWith('end:'))], ['title', 'end:✓ Approve', 'end:✓ Approve']);
      assert.equal(before2.at(-1), 'end:✓ Approve');
      await evaluate("document.querySelector('#rows .scene-end [data-approve-node]').click()");
      await waitFor(() => evaluate("!!document.querySelector('#rows [data-fold-node]')"), 'the approved scene folds');
      const folded = await layout();
      assert.deepEqual(folded.slice(0, 3), ['title', 'fold', 'title'], 'the approved scene is its title and a strip, the next follows it');
      assert.match(await evaluate("document.querySelector('#rows .tear').textContent"), /^✓ \d+ steps? you already approved.*Show/);
      const partly = JSON.parse(await stored()).paths;
      assert.equal(partly['W::Root'].status, 'approved');
      assert.equal(partly['W::Root > Child'], undefined, 'only the piece that was read is approved');
      await evaluate("document.querySelector('#rows [data-fold-node]').click()");
      assert.equal((await layout())[1], 'step', 'Show opens it again');
      await open(partly);
      assert.deepEqual((await layout()).slice(0, 3), ['title', 'fold', 'title'], 'an approved scene opens folded on a path that shares it');
      await evaluate("document.querySelector('#rows .scene-end [data-approve-node]').click()");
      await waitFor(() => evaluate("document.getElementById('btnApproveFullPath').textContent === '✓ Full path approved'"), 'approving every piece approves the path');
      // Accepting at the end keeps the feedback as history, like Accept on the step.
      await open({ 'W::Root': { status: 'needs_change', note: 'greet by name', traceHash: 'older', stepRef: ref } });
      assert.equal(await evaluate("document.querySelector('#rows .scene-end button').textContent"), '✓ Accept');
      await evaluate("document.querySelector('#rows .scene-end button').click()");
      await waitFor(async () => JSON.parse(await stored()).paths['W::Root'].status === 'approved', 'the accepted scene');
      assert.equal(JSON.parse(await stored()).paths['W::Root'].resolved[0].note, 'greet by name');
      // Undo puts back what the approval replaced, the feedback included, and then the change before it.
      const rootRec = async () => JSON.parse(await stored()).paths['W::Root'];
      const undoHidden = () => evaluate("document.getElementById('undoReview').hidden");
      await evaluate("document.getElementById('undoReview').click()");
      await waitFor(async () => (await rootRec()).status === 'needs_change', 'the feedback is back');
      const back = await rootRec();
      assert.deepEqual([back.note, back.traceHash, back.stepRef, back.resolved], ['greet by name', 'older', ref, undefined]);
      assert.equal(await undoHidden(), true, 'nothing left to undo');
      await open({});
      assert.equal(await undoHidden(), true, 'no undo before anything is approved');
      const approveRoot = "document.querySelector('#rows .scene-end [data-approve-node]').click()";
      await evaluate(approveRoot);
      await waitFor(() => evaluate("!!document.querySelector('#rows [data-undo-node]')"), 'Undo on the approved scene');
      await evaluate("document.querySelector('#rows [data-undo-node]').click()");
      await waitFor(async () => !(await rootRec()), 'the approval is gone');
      assert.equal((await layout())[1], 'step', 'the scene is open again');
      // Two approvals come back one at a time, with the keyboard too.
      await evaluate(approveRoot);
      await waitFor(rootRec, 'the first approval');
      await evaluate(approveRoot);
      const childRec = async () => JSON.parse(await stored()).paths['W::Root > Child'];
      await waitFor(childRec, 'the second approval');
      await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))");
      await waitFor(async () => !(await childRec()), 'the second approval is undone');
      assert.equal((await rootRec()).status, 'approved', 'the first one stands');
      await evaluate("document.getElementById('undoReview').click()");
      await waitFor(async () => !(await rootRec()), 'the first approval is undone');
      // Approve full path comes back in one go.
      await evaluate("document.getElementById('btnApproveFullPath').click()");
      await waitFor(childRec, 'the full path approved');
      await evaluate("document.getElementById('undoReview').click()");
      await waitFor(async () => !(await childRec()) && !(await rootRec()), 'the whole path is undone');
      // An approval from an earlier visit can be taken back as well; its accepted feedback stays as history.
      const visit = { 'W::Root': { status: 'approved', note: '', traceHash: null, resolved: [{ at: 'x', kind: 'question', note: 'why?', stepRef: null }] } };
      await open({});
      await evaluate(approveRoot);
      visit['W::Root'].traceHash = (await waitFor(rootRec, 'an approval to copy')).traceHash;
      await open(visit);
      assert.equal(await undoHidden(), true);
      await evaluate("document.querySelector('#rows [data-undo-node]').click()");
      await waitFor(async () => (await rootRec()).status === 'unreviewed', 'the earlier approval is taken back');
      assert.equal((await rootRec()).resolved[0].note, 'why?');
      // When that approval was an Accept, the feedback it closed is open again, on its step, for another look.
      const at = new Date().toISOString();
      await open({ 'W::Root': { ...visit['W::Root'], updatedAt: at, resolved: [...visit['W::Root'].resolved, { at, kind: 'needs_change', note: 'greet by name', stepRef: ref }] } });
      await evaluate("document.querySelector('#rows [data-undo-node]').click()");
      await waitFor(async () => (await rootRec()).status === 'needs_change', 'the accepted feedback is open again');
      const reopened = await rootRec();
      assert.deepEqual([reopened.note, reopened.stepRef, reopened.resolved.map((r) => r.note)], ['greet by name', ref, ['why?']]);
      assert.equal(await evaluate("document.querySelector('#rows .scene-end button').textContent"), '✓ Accept');
      // No feedback: the button works as before.
      await open({});
      assert.equal(await evaluate("document.getElementById('btnApproveFullPath').disabled"), false);
      await evaluate("document.getElementById('btnApproveFullPath').click()");
      const saved = JSON.parse(await waitFor(() => evaluate(`localStorage.getItem(${JSON.stringify(KEY)})`), 'the saved review'));
      assert.equal(saved.paths['W::Root'].status, 'approved');
      assert.equal(saved.paths['W::Root > Child'].status, 'approved');
      assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
    } finally {
      await close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(ROOT, 'out/approve-fb.html'), { force: true });
  }
});

test('Scenario Stories list each scene on its own row with the play button in one column', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-stories-'));
  const simPath = join(dir, 'stories.sim.js');
  writeFileSync(simPath, [
    'const { start, user, say, stop } = AgentSim.steps; const scene = AgentSim.scene;',
    'const mk = (t) => scene(t, [start(t, { agent: "a" }), user("hi"), say("ok"), stop()]);',
    'AgentSim.define({',
    "  name: 'st', server: 'st', worlds: { W: () => ({}) }, tools: { ping: { description: 'p', run: () => ({ ok: true }) } },",
    "  intent: { summary: 's', personas: [{ name: 'Ana', role: 'R' }], stories: [{ title: 'A story', persona: 'Ana', narrative: 'n', scenes: ['Short', 'A much longer scene title that would wrap across a narrow row of chips', 'Third'] }] },",
    "  scenes: { W: [mk('Short'), mk('A much longer scene title that would wrap across a narrow row of chips'), mk('Third')] },",
    '});',
  ].join('\n'));
  const built = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'build', simPath], { cwd: dir, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const out = join(dir, 'out', readdirSync(join(dir, 'out')).find(f => f.endsWith('.html')));
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(out).href + '#intent' });
    await waitFor(() => evaluate("document.querySelectorAll('.story-scene').length === 3"), 'three scene rows');
    const got = await evaluate("(() => { const rows = [...document.querySelectorAll('.story-scene')]; return { tops: rows.map(r => Math.round(r.getBoundingClientRect().top)), playRights: rows.map(r => Math.round(r.lastElementChild.getBoundingClientRect().right)), playLefts: rows.map(r => Math.round(r.lastElementChild.getBoundingClientRect().left)) }; })()");
    assert.equal(new Set(got.tops).size, 3, 'one scene per row');
    assert.equal(new Set(got.playRights).size, 1, 'play buttons share a right edge');
    assert.equal(new Set(got.playLefts).size, 1, 'play buttons line up in one column');
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
  }
});

test('an agent finding shows on the step it left the script at, apart from the owner note, and can be judged, cleared and brought back', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-finding-'));
  const simPath = join(dir, 'finding.sim.js');
  writeFileSync(simPath, [
    'const { start, stop, say, user, call } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 'finding', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) } },",
    "  scenes: { W: [scene('Root', [start('s'), user('one'), call('ping', {}), say('hi'), stop()], [scene('Child', [user('two'), call('ping', {}), say('more'), stop()])])] } });",
  ].join('\n'), 'utf8');
  const loaded = loadSim(simPath);
  const hashes = loaded.S.analyze(loaded.def).hashes;
  const root = loaded.S.nodes(loaded.def).find((n) => n.title === 'Root');
  const step = loaded.S.run(loaded.def, root.id).events.find((e) => e.type === 'tool').step;
  const base = { path: 'W::Root > Child', scene: 'W::Root', step, type: 'tool', traceHash: hashes[root.id], author: 'tester', model: 'm1', run: '2026-01-02T03:04:05.000Z', kind: 'missed', title: 'A scripted call was never made', message: 1, expected: 'Calls ping({})', actual: 'Ended its turn without it.', reply: 'All <b>done</b>', distance: { scripted: 2, made: 1, moved: 0, missed: 1, extra: 0, repeats: 0, unscripted: 0 } };
  addFinding(simPath, { ...base, id: 'f1' });
  addFinding(simPath, { ...base, id: 'f2', author: 'other', step: 999, expected: 'Calls gone({})' }); // its step is gone
  // The scene is approved, so it would be folded away, with the finding inside it.
  const review = { version: 1, paths: { 'W::Root': { status: 'approved', note: 'fine', traceHash: hashes[root.id], stepRef: null } } };
  writeFileSync(reviewFilePath(simPath), JSON.stringify(review));
  const before = readFileSync(reviewFilePath(simPath), 'utf8');
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await waitFor(() => has('#tree .fbadge'), 'the drift badge on the path that was run');
    assert.equal(await evaluate("document.querySelector('#tree .fbadge').textContent"), '2 drift');
    await click('#tree .fbadge');
    assert.equal(await evaluate(`Number(document.querySelector('[data-finding~=f1]').closest('[data-step]').dataset.step)`), step);
    assert.equal(await evaluate("(() => { const r = document.querySelector('[data-finding~=f1]').getBoundingClientRect(); const s = document.getElementById('scroller').getBoundingClientRect(); return r.top >= s.top && r.bottom <= s.bottom; })()"), true, 'the finding is in view');
    const text = await evaluate("document.querySelector('[data-finding~=f1]').textContent");
    for (const part of ['m1', '2026-01-02 03:04', 'by tester', 'Calls ping({})', 'Ended its turn without it.', '1 of 2 scripted calls made', 'All <b>done</b>']) assert.ok(text.includes(part), `${part} in ${text}`);
    assert.equal(await evaluate("document.querySelector('[data-finding~=f2]').closest('[data-step]') === null"), true, 'one without a step is under the scene title');
    // Judged, taken back, cleared, brought back.
    // It asks what is wrong; Cancel changes nothing.
    await click('[data-finding~=f1] [data-verdict=script]');
    assert.equal(await evaluate("document.getElementById('fixTitle').textContent"), 'What is wrong with the script?');
    await click('#fixCancel');
    assert.equal(readFindings(simPath).some((f) => f.verdict), false);
    await click('[data-finding~=f1] [data-verdict=script]');
    await evaluate("document.getElementById('fixText').value = 'Nobody <b>asked</b>'");
    await click('#fixBox [type=submit]');
    await waitFor(() => has('[data-finding~=f1].is-judged'), 'the verdict');
    assert.deepEqual(readFindings(simPath).filter((f) => f.verdict).map((f) => [f.id, f.verdict, f.verdictNote, f.verdictBy]), [['f1', 'script', 'Nobody <b>asked</b>', 'owner']]);
    assert.match(await evaluate("document.querySelector('[data-finding~=f1] .to-fix').textContent"), /Flagged, the script: Nobody <b>asked<\/b>/);
    await waitFor(() => evaluate("document.querySelector('#tree .fbadge').textContent === 'drift'"), 'one open finding left');
    await click('[data-finding~=f1] [data-verdict=""]');
    await waitFor(() => has('[data-finding~=f1]:not(.is-judged)'), 'the verdict taken back');
    await click('[data-finding~=f1] [data-verdict=cleared]');
    await waitFor(() => evaluate("document.querySelector('[data-finding~=f1]').textContent.includes('Cleared')"), 'cleared, with undo');
    await click('[data-finding~=f1] [data-verdict=""]');
    await waitFor(() => has('[data-finding~=f1] [data-verdict=script]'), 'the finding is back');
    // A save that fails keeps the words in the box; so does a test that runs again meanwhile, and they are then saved.
    await click('[data-finding~=f1] [data-verdict=design]');
    await evaluate("document.getElementById('fixText').value = 'my words'; window.realFetch = window.fetch; window.fetch = async () => new Response(JSON.stringify({ error: 'disk full' }), { status: 400 }); 1");
    await click('#fixBox [type=submit]');
    await waitFor(() => evaluate("document.getElementById('fixSays').textContent.includes('disk full')"), 'why it was not saved');
    assert.deepEqual(await evaluate("[document.getElementById('fixBox').open, document.getElementById('fixText').value]"), [true, 'my words']);
    await evaluate('window.fetch = window.realFetch; 1');
    replaceFindings(simPath, (f) => f.id === 'f1', 'next');
    await waitFor(() => evaluate("document.getElementById('fixSays').textContent.includes('has run again')"), 'word of the new run');
    assert.equal(await evaluate("document.getElementById('fixText').value"), 'my words');
    await click('#fixBox [type=submit]');
    await waitFor(() => evaluate("!document.getElementById('fixBox').open"), 'saved');
    assert.equal(readFindings(simPath).find((f) => f.id === 'f1').verdictNote, 'my words');
    // Its test's new run left at the same place.
    judgeFinding(simPath, 'f1', null, 'owner');
    writeFileSync(findingsFilePath(simPath), JSON.stringify({ version: 1, findings: readFindings(simPath).map(({ replaced, ...f }) => f) }));
    await waitFor(() => has('[data-finding~=f1] [data-verdict=script]'), 'the finding is back');
    // A finding written while the page is open appears without a reload.
    addFinding(simPath, { ...base, id: 'f3', author: 'third' });
    await waitFor(() => has('[data-finding~=f3]'), 'a new finding');
    // It left at the same place as f1, so they are one card, saying once what was expected, and are judged together.
    assert.equal(await evaluate("document.querySelector('[data-finding~=f3]').dataset.finding"), 'f1 f3');
    assert.equal(await evaluate("document.querySelector('[data-finding~=f1] dl').textContent"), 'ExpectedCalls ping({})What happenedEnded its turn without it.');
    await click('[data-finding~=f1] [data-verdict=fixtures]');
    await click('#fixBox [type=submit]'); // with nothing written
    await waitFor(() => has('[data-finding~=f1].is-judged'), 'the verdict on both');
    assert.deepEqual(readFindings(simPath).map((f) => [f.id, f.verdict]), [['f1', 'fixtures'], ['f2', undefined], ['f3', 'fixtures']]);
    // The owner's own note: a click elsewhere, another step's button or a failed save does not throw it away.
    const flags = "[...document.querySelectorAll('[data-flag-step]')].filter((b) => b.offsetParent)";
    await evaluate(`${flags}[0].click(); document.getElementById('flagPopText').value = 'my note'; document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); ${flags}.at(-1).click(); window.fetch = async () => { throw new Error('gone'); }; document.getElementById('flagPopSave').click(); 1`);
    await waitFor(() => evaluate("document.getElementById('reloadError').textContent.includes('Could not save review')"), 'the failed save');
    assert.deepEqual(await evaluate("[document.getElementById('flagPopover').hidden, document.getElementById('flagPopText').value]"), [false, 'my note']);
    await evaluate('window.fetch = window.realFetch; 1');
    assert.equal(readFileSync(reviewFilePath(simPath), 'utf8'), before, 'the owner review is untouched');
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a finding stays on the call or prompt it is about when the script changes around it', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-place-'));
  const simPath = join(dir, 'mini-mail.sim.js');
  cpSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), simPath);
  const scene = 'No notes yet::A build server leaves a note over HTTP';
  // The step numbers are from an older script, as the hash says.
  const base = { path: scene, scene, step: 7, type: 'tool', traceHash: 'older', author: 'tester', model: 'm1', run: '2026-01-02T03:04:05.000Z', kind: 'missed', title: 'A scripted call was never made', message: 1, actual: 'Ended its turn without it.' };
  addFinding(simPath, { ...base, id: 'f1', expected: 'Calls read_notes({"unread_only":true})' }); // from before findings said what the step is
  addFinding(simPath, { ...base, id: 'f2', type: 'user', step: 2, expected: 'Makes no more calls in this message', at: { what: 'Any new notes?', nth: 0 } });
  addFinding(simPath, { ...base, id: 'f3', expected: 'Calls send_note({})', at: { what: 'send_note({})', nth: 0 } }); // not in the script now
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const rowOf = (id) => evaluate(`(() => { const r = document.querySelector('[data-finding~=${id}]').closest('#rows > .row'); return r && r.textContent.replace(/\\s+/g, ' ').trim(); })()`);
  try {
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'the scenario tree');
    await evaluate("[...document.querySelectorAll('#tree .node:not(.goto-stub)')].find((n) => n.textContent.includes('A build server')).click()");
    await waitFor(() => evaluate("document.querySelectorAll('[data-finding]').length === 3"), 'the three findings');
    assert.match(await rowOf('f1'), /^tool call.*read_notes/i);
    assert.match(await rowOf('f2'), /^prompt.*Any new notes\?/i);
    assert.equal(await rowOf('f3'), null, 'one the script no longer has is under the scene title');
    // The owner's words about a run are feedback: flagged until the scene changes, then fixed.
    const said = () => evaluate("(() => { const el = document.querySelector('[data-finding~=f1] .to-fix'); return el && [el.classList.contains('is-fixed'), el.querySelector('.note-text').textContent]; })()");
    await evaluate("document.querySelector('[data-finding~=f1] [data-verdict=design]').click()");
    await evaluate("document.getElementById('fixText').value = 'add a hook'; document.querySelector('#fixBox [type=submit]').click()");
    await waitFor(said, 'the feedback');
    assert.deepEqual(await said(), [false, 'Flagged, the tool design: add a hook']);
    writeFileSync(simPath, readFileSync(simPath, 'utf8').replace("say('No new notes.')", "say('Nothing new.')"));
    await waitFor(async () => ((await said()) || [])[0] === true, 'fixed once the scene has changed');
    assert.deepEqual(await said(), [true, '✓ Fixed, the tool design: add a hook']);
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an open page follows its address to another sim, and to a sim changed while the server was away', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-swap-'));
  const sim = (name, title) => {
    const path = join(dir, `${name}.sim.js`);
    writeFileSync(path, `const { start } = AgentSim.steps; AgentSim.define({ name: '${name}', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: {}, scenes: { W: [AgentSim.scene('${title}', [start('s')])] } });`);
    return path;
  };
  let srv = await startServer({ simPath: sim('first', 'One'), port: 0 });
  const port = Number(new URL(srv.url).port);
  const { send, evaluate, close } = await openChrome();
  const again = async (path) => { await srv.close(); srv = await startServer({ simPath: path, port }); };
  try {
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await waitFor(() => evaluate("document.title.startsWith('first') && document.getElementById('tree')?.textContent.includes('One')"), 'the first sim');
    await again(sim('first', 'Two'));
    await waitFor(() => evaluate("document.getElementById('tree')?.textContent.includes('Two')"), 'the changed sim', 15000);
    await again(sim('second', 'Three'));
    await waitFor(() => evaluate("document.title.startsWith('second') && document.getElementById('tree')?.textContent.includes('Three')"), 'the other sim', 15000);
  } finally { await close(); await srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Load opens another sim in the page, and a link from another sim offers to open it', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-load-'));
  const sim = (name, title) => {
    const path = join(dir, `${name}.sim.js`);
    writeFileSync(path, `const { start } = AgentSim.steps; AgentSim.define({ name: '${name}', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: {}, scenes: { W: [AgentSim.scene('${title}', [start('s')])] } });`);
    return path;
  };
  const [first] = [sim('first', 'One'), sim('second', 'Two')];
  const before = process.env.REHEARSAL_STATE;
  process.env.REHEARSAL_STATE = join(dir, 'state');
  const srv = await startServer({ simPath: first, port: 0, record: true, loadable: true });
  const { send, evaluate, close } = await openChrome();
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const shows = (name) => waitFor(() => evaluate(`document.title.startsWith('${name}') && document.getElementById('loadSim')?.hidden === false && location.search.startsWith('?sim=${name}-')`), `the sim ${name}`, 15000);
  try {
    await send('Page.navigate', { url: `${srv.url}/#replay` });
    await shows('first');
    const link = await evaluate('location.href');
    await click('#loadSim');
    await waitFor(() => evaluate("!!document.querySelector('[data-load$=\\'second.sim.js\\']')"), 'the other sim in the dialog');
    await click("[data-load$='second.sim.js']");
    await shows('second');
    await send('Page.navigate', { url: link });
    await waitFor(() => evaluate("document.getElementById('linkBar')?.hidden === false && /another sim \\(first-/.test(document.getElementById('linkText').textContent)"), 'the note about the link', 15000);
    await click('#linkOpen');
    await shows('first');
  } finally {
    await close();
    await srv.close();
    if (before === undefined) delete process.env.REHEARSAL_STATE; else process.env.REHEARSAL_STATE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Test tab: what can run, a run beside the script at the place it left it, the same place on the scenario, and back', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-test-'));
  const simPath = join(dir, 't.sim.js');
  writeFileSync(simPath, [
    'const { start, stop, say, user, call } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 't', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) }, pong: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) } },",
    "  hooks: { Stop: { implements: ['A'], run: (s) => { if (s.told) return null; s.told = true; return { block: 'Go <b>on</b>' }; } } }, scenes: { W: [scene('Root', [start('s')], [",
    "    scene('Ready', [user('one'), stop(), call('ping', {}), call('pong', {}), say('hi'), stop()], [], { needs: { box: 'A <b>box</b>' } }),",
    "    scene('Waiting', [user('two'), call('ping', {}), stop()], [], { needs: { box: 'A box', lid: 'Its lid' } }),",
    "    scene('Unwritten', [user('three'), call('ping', {}), stop()]),",
    '  ])] } });',
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 't.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default { agent: standIn({ 'Go <b>on</b>': [['ping', {}]], [${JSON.stringify(DEBRIEF)}]: [['pong', {}]] }, { hooks: true }), fixtures: { box: async () => {} } };\n`);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache') };
  Object.assign(process.env, env);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  const text = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).textContent`);
  const rows = () => evaluate("[...document.querySelectorAll('#testRows tr.test')].map((r) => [r.querySelector('.name').textContent, r.children[1].textContent, r.children[2].textContent, r.querySelector('.run1').disabled])");
  const inView = (sel, box) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); const s = document.getElementById('${box}').getBoundingClientRect(); return r.height > 0 && r.top >= s.top && r.top < s.bottom; })()`);
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => has('#testRows tr.test'), 'the table');
    assert.deepEqual(await rows(), [
      ['Ready', 'ready to run', '', false],
      ['Waiting', 'not ready', 'No set-up code yet for lid', true],
      ['Unwritten', 'not ready', 'Nobody has written down what this scene needs', true],
    ]);
    // Every Run button stays inside its table, however narrow the window.
    for (const width of [1400, 1110, 850, 600]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      assert.equal(await evaluate("[...document.querySelectorAll('#testRows .run1, #testAll')].every((b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().right <= document.querySelector('.t-wrap').getBoundingClientRect().right)"), true, `at ${width}`);
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    // The header holds no playback setting: how a session is drawn is chosen on the playback bar.
    assert.equal(await evaluate("document.querySelectorAll('.head select').length + 2 - document.querySelectorAll('#bar #harnessSelect, #bar #modeSelect').length"), 0);
    // The header wraps before it cuts the sim's name or a tab off the window.
    const name = await evaluate("document.getElementById('simName').textContent");
    await evaluate("document.getElementById('simName').textContent = 'A long sim name that says what it covers (DB + MCP + REST API)'");
    for (const width of [1400, 1015]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
      assert.deepEqual(await evaluate("(() => { const n = document.getElementById('simName'); return [n.scrollWidth <= n.clientWidth, [...document.querySelectorAll('.head .tabs .tab')].every((t) => t.getBoundingClientRect().right <= innerWidth)]; })()"), [true, true], `header at ${width}`);
    }
    await evaluate(`document.getElementById('simName').textContent = ${JSON.stringify(name)}`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    // Run all says what it is about to start, and Cancel starts nothing.
    await click('#testAll');
    assert.match(await text('#testNote'), /starts 1 agent run \(1 test, 1 each\)/);
    await click('#testAllNo');
    assert.deepEqual(readdirSync(join(dir, 'fake/vms')), []);
    // What a scene needs, and what is still to build.
    await evaluate("[...document.querySelectorAll('#testRows .name')].find((b) => b.textContent === 'Waiting').click()");
    await waitFor(() => evaluate("document.getElementById('testNeeds').textContent.includes('Its lid')"), 'the fixture spec');
    assert.match(await text('#testNeeds'), /box ✓ built.*lid to build/);
    assert.equal(await evaluate("document.getElementById('testRun1').disabled"), true);
    // Never run, the page still shows what would be asked and the way to the scene.
    assert.equal(await evaluate("!document.getElementById('testToScene').hidden && document.querySelectorAll('#testLedger .msg .screen').length > 0"), true);
    await click('#testBack');
    await waitFor(() => evaluate("!document.getElementById('testTable').hidden"), 'the table again');
    await evaluate("document.getElementById('testRuns').value = '1'");
    await click('#testRows .run1');
    await waitFor(() => evaluate("document.querySelector('#testRows .t-st').textContent === '✕ diverged'"), 'the result', 30000);
    assert.match(await text('#testRows tr.test'), /Left the script in message 1: pong never called/);
    // The path: the call it made, the mark where it left the script, the one it never came back for, and an end not reached.
    const path = (sel) => evaluate(`[...document.querySelectorAll('${sel} .path > :not(title, .hit)')].map((x) => x.getAttribute('class').trim())`);
    assert.deepEqual(await path('#testRows'), ['from', 'made', 'mark', 'gone', 'skip', 'goal off', 'tick']);
    assert.equal(await text('#testRows .skip text'), '1', 'how many it skipped');
    assert.match(await text('#testRows .sums'), /1 of 2 on script1 never called/);
    await evaluate("[...document.querySelectorAll('#testTally button')].find((b) => b.textContent.startsWith('Not ready')).click()");
    assert.deepEqual((await rows()).map((r) => r[0]), ['Waiting', 'Unwritten']);
    // Opened again with one result in, the table still shows every test.
    await evaluate('window.stale = true; location.reload()');
    await waitFor(() => evaluate("!window.stale && !!document.querySelector('#testRows tr.test')"), 'the table after a reload');
    assert.deepEqual((await rows()).map((r) => r[0]), ['Ready', 'Waiting', 'Unwritten']);
    // One run, already at the place it left the script.
    await click('#testRows .name');
    await waitFor(() => has('#testLedger [data-place=left]'), 'the divergence');
    assert.equal(await inView('#testLedger [data-place=left]', 'testScroll'), true);
    assert.deepEqual(await path('#testPaths .lane.on'), ['from', 'made', 'mark', 'gone', 'skip', 'goal off', 'tick']);
    assert.match(await text('#testLedger .advice'), /Asked afterwards, the agent says/);
    assert.match(await text('#testLedger [data-place=left]'), /Left the script here.*Last call on script.*ping.*Expected.*pong.*What happened/s);
    // A line for each call, the same for every kind, drawn as Replay draws it, and a click opens the whole of it.
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#testLedger .line:not(.msg, .last-call)')].map((r) => [r.querySelector('.kind').textContent, r.querySelector('.io-line').textContent.trim(), r.querySelectorAll('.pair.slim [data-io]').length])"), [['Stop hook', 'Go <b>on</b>', 0], ['✓ on script', 'ping', 2], ['✕ never called', 'pong', 2]]);
    await click('#testLedger .k-made:not(.last-call) [data-io=in]');
    assert.match(await text('#resultBody'), /"name": ".*ping"/);
    assert.match(await text('#resultTitle'), /on script.*ping/);
    assert.equal(await has('#resultActs .flag-btn'), true, 'a call the script has can be flagged from here');
    await click('#resultActs [data-io=out]');
    assert.match(await text('#resultBody'), /ok/);
    await click('#closeResult');
    assert.match(await text('#testLedger .k-never'), /never called.*pong/);
    // The whole of the last call opens beside it, and red on the drawing goes to what it stands for.
    await click('#testLedger .place [data-io=out]');
    assert.match(await text('#resultBody'), /ok/);
    await click('#closeResult');
    const press = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await press('#testPaths .lane.on .hit[data-u="1"]');
    assert.equal((await text('#testLedger .hit-now .io-line')).trim(), 'pong');
    // Scrolled past its prompt, the prompt stays in view under the run's own path.
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 420, deviceScaleFactor: 1, mobile: false });
    // A run with no answer says so, and offers the run that would get one.
    const kept = globSync(join(dir, 't.runs/*/*/run.json'))[0];
    const whole = readFileSync(kept, 'utf8');
    const reopen = async () => {
      await evaluate('window.stale = true; location.reload()');
      await waitFor(() => evaluate("!window.stale && !!document.querySelector('#testLedger [data-place=left]')"), 'the run after a reload');
    };
    for (const [debrief, seen] of [[undefined, /Asked afterwards\s*This run was never asked why\.\s*Run again and ask/], [{ error: 'timed out' }, /Asked afterwards\s*It did not answer: timed out\s*Run again and ask/]]) {
      writeFileSync(kept, JSON.stringify({ ...JSON.parse(whole), debrief }));
      await reopen();
      assert.match(await text('#testLedger [data-place=left]'), seen);
      assert.equal(await evaluate("document.querySelector('#testLedger .unasked [data-run-test]').disabled"), false);
    }
    writeFileSync(kept, whole);
    await reopen();
    // A test opens at the top, every run of it in view, even when the place it left the script is further down (#11688).
    assert.equal(await evaluate("document.getElementById('testScroll').scrollTop"), 0);
    assert.equal(await evaluate("document.getElementById('testScroll').scrollHeight > document.getElementById('testScroll').clientHeight"), true, 'there is somewhere it could have scrolled to');
    // The call it never made goes to the top of where it left the script, right under the pinned prompt, as the mark does.
    const gap = (sel) => evaluate(`(() => { const el = document.querySelector('${sel}').closest('.row'); return Math.round(el.getBoundingClientRect().top - el.closest('section').querySelector('.msg').getBoundingClientRect().bottom); })()`);
    const stuck = () => evaluate("Math.abs(document.querySelector('#testLedger .msg').getBoundingClientRect().top - document.querySelector('.lane.on').getBoundingClientRect().bottom) <= 1");
    for (const sel of ['.hit[data-u="1"]', '[data-go^=at]']) {
      await evaluate("document.getElementById('testScroll').scrollTop = 0");
      await press(`#testPaths .lane.on ${sel}`);
      assert.equal(await text('#testLedger .msg .screen'), '> one');
      assert.ok(Math.abs(await gap('#testLedger [data-place=left]')) <= 1, sel);
      assert.equal(await stuck(), true);
    }
    // A call goes right under its prompt, however often it is pressed: the prompt is always there and never over it.
    for (let i = 0; i < 3; i += 1) {
      await press('#testPaths .lane.on .hit[data-u="0"]');
      assert.equal((await text('#testLedger .hit-now .io-line')).trim(), 'ping');
      assert.ok(Math.abs(await gap('#testLedger .hit-now')) <= 1, `press ${i + 1}: ${await gap('#testLedger .hit-now')}`);
      assert.equal(await stuck(), true);
    }
    await click('#testLedger .msg [data-see]');
    assert.equal(await text('#resultBody'), 'one');
    await click('#closeResult');
    // The wheel scrolls the page wherever the pointer is on a line of the run.
    await evaluate("document.getElementById('testScroll').scrollTop = 0");
    const at = await evaluate("(() => { const r = document.querySelector('#testLedger .k-made:not(.last-call) .cell').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 5 }; })()");
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: 120 });
    await waitFor(() => evaluate("document.getElementById('testScroll').scrollTop > 0"), 'the wheel to scroll');
    await click('#testToDiv');
    assert.equal(await text('#testLedger .msg .screen'), '> one');
    assert.equal(await stuck(), true);
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    assert.equal(await evaluate("document.querySelector('#testNeeds b b')"), null, 'markup in a spec stays text');
    // The same place on the scenario, and back. In a short window, where the step and its finding only just fit.
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 520, deviceScaleFactor: 1, mobile: false });
    await click('#testToScene');
    await waitFor(() => has('#rows [data-finding]'), 'the finding on the scenario');
    assert.equal(await evaluate('location.hash'), '#replay');
    assert.equal(await inView('#rows [data-finding]', 'scroller'), true);
    // It starts at the call, with nothing pinned over the top of it.
    assert.equal(await evaluate("(() => { const p = document.getElementById('pin'); const row = document.querySelector('#rows [data-finding]').closest('[data-step], .row').getBoundingClientRect().top; const end = p.hidden ? document.getElementById('scroller').getBoundingClientRect().top : p.firstElementChild.getBoundingClientRect().bottom; return Math.abs(row - end) <= 1 ? 'right under it' : `${row} against ${end}`; })()"), 'right under it');
    await click('#rows [data-needs]');
    assert.match(await text('#rows .fxspec'), /box ✓ built/);
    await click('#backToTest');
    await waitFor(() => evaluate("!document.getElementById('testFlow').hidden && !!document.querySelector('#testLedger [data-place=left]')"), 'the run again');
    // A verdict given here is the one the scenario shows.
    await click('#testLedger [data-judge-run=design]');
    await click('#fixBox [type=submit]');
    await waitFor(() => evaluate("document.querySelector('[data-place=left]').textContent.includes('Flagged, the tool design')"), 'the verdict');
    assert.deepEqual(readFindings(simPath).map((f) => f.verdict), ['design']);
    await click('#testLedger [data-judge-run=""]');
    await waitFor(() => has('#testLedger [data-judge-run=fixtures]'), 'the choice again');
    await click('#testLedger [data-judge-run=fixtures]');
    await click('#fixBox [type=submit]');
    await waitFor(() => evaluate("document.querySelector('[data-place=left]').textContent.includes('Flagged, the fixtures')"), 'the other verdict');
    assert.deepEqual(readFindings(simPath).map((f) => f.verdict), ['fixtures']);
    // A flag written over the call lands on the scene and step the call stands for, and shows in the dialog.
    await click('#testLedger .k-made:not(.last-call) [data-io=in]');
    await click('#resultActs .flag-btn');
    await evaluate("document.getElementById('flagPopText').value = 'say more'; document.getElementById('flagPopSave').click()");
    await waitFor(() => has('#resultNote .row-flag-note'), 'the note in the dialog');
    assert.match(await text('#resultNote'), /Flagged:.*say more/);
    const [saved] = Object.values(JSON.parse(readFileSync(reviewFilePath(simPath), 'utf8')).paths);
    assert.deepEqual([saved.status, saved.note, saved.stepRef.type], ['needs_change', 'say more', 'tool']);
    await click('#closeResult');
    await waitFor(() => evaluate("!document.getElementById('flagPopover').closest('dialog')"), 'the note box back on the page'); // a dialog says it closed a moment later
    // Copy, on the run and on the place it left, puts a reference to it on the clipboard.
    await evaluate('Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } })');
    await click('#testCopy');
    assert.match(await evaluate('window.__copied'), /^rehearsal show \S+#test\/[0-9a-f]{12}\/[\w-]+$/);
    await click('#testLedger [data-copy-place]');
    assert.match(await evaluate('window.__copied'), /^rehearsal show \S+#test\/[0-9a-f]{12}\/[\w-]+\/1$/);
    // A note posted by an agent waits in the bubble; its button goes to the place, and Dismiss removes it.
    const [, scene, run] = (await evaluate('window.__copied')).match(/#test\/([0-9a-f]+)\/([\w-]+)/);
    const posted = await fetch(`${srv.url}/api/point`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: 'Look <here>', scene, run, spot: '1' }) });
    assert.equal(posted.status, 200);
    await waitFor(() => evaluate("!document.getElementById('bubble').hidden"), 'the bubble');
    await evaluate("location.hash = '#test'");
    await click('#bubbleBtn');
    assert.equal(await evaluate("document.querySelector('.said-note p').textContent"), 'Look <here>');
    await click('[data-note-go]');
    await waitFor(() => has('#testLedger .place.flash'), 'the place it points at');
    assert.equal(await evaluate('location.hash'), `#test/${scene}/${run}/1`);
    await click('#bubbleBtn');
    await click('[data-note-done]');
    assert.equal(await evaluate("document.getElementById('bubble').hidden"), true);
    // Nothing on the page scrolls by itself inside the part that scrolls: no box is capped in height there.
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#testScroll *, #scroller *')].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && getComputedStyle(e).maxHeight !== 'none').map((e) => e.className)"), []);
    // The title of the test opens its whole scenario, with the scene it ends on marked.
    await click('#testTitle');
    assert.match(await text('#resultBody .scenario .here'), /Ready.*> one/s);
    await click('#closeResult');
    assert.deepEqual(errors, [], 'console errors: ' + errors.join('\n'));
  } finally {
    await close();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Configure Claude: a subscription token or an API key, set, refused and signed out from the page', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-key-'));
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: dir, REHEARSAL_CONFIG: join(dir, 'config'), REHEARSAL_CLAUDE: join(ROOT, 'tests/helpers/fake-claude.mjs') };
  const logins = Object.fromEntries(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'].map((k) => [k, process.env[k]]));
  for (const k of Object.keys(logins)) delete process.env[k];
  Object.assign(process.env, env);
  const srv = await startServer({ simPath: join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const visible = (id) => evaluate(`(document.getElementById('${id}')?.getClientRects().length ?? 0) > 0`);
  const text = (id) => evaluate(`document.getElementById('${id}').textContent`);
  const click = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const save = (box, value) => evaluate(`document.getElementById('${box}').value = '${value}'; document.querySelector('#claudeBox [type=submit]').click()`);
  const TOKEN = 'sk-ant-oat01-' + 't'.repeat(90);
  try {
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => visible('claudeOpen'), 'the button');
    assert.equal(await text('claudeOpen'), 'Configure Claude');
    // Without an account, Run opens the box too.
    await click('#testRows .run1');
    assert.deepEqual([await visible('claudeToken'), await visible('claudeKey')], [true, false], 'the subscription comes first, with its steps');
    assert.match(await text('claudeToken'), /claude setup-token/);
    await click('[name=claudeKind][value=key]');
    assert.deepEqual([await visible('claudeToken'), await visible('claudeKey')], [false, true]);
    await save('claudeKeyText', TOKEN);
    await waitFor(() => visible('claudeError'), 'the refusal');
    assert.match(await text('claudeError'), /choose Claude subscription above/);
    await click('[name=claudeKind][value=token]');
    assert.equal(await visible('claudeError'), false);
    await save('claudeTokenText', 'sk-ant-oat01-bad-' + 't'.repeat(60));
    await waitFor(() => visible('claudeError'), 'Claude refusing it');
    assert.match(await text('claudeError'), /401 OAuth access token is invalid/);
    assert.equal(await text('claudeOpen'), 'Configure Claude');
    await save('claudeTokenText', TOKEN);
    await waitFor(async () => (await text('claudeOpen')) === 'Claude: subscription connected', 'the account in use');
    assert.equal(await evaluate("document.getElementById('claudeOpen').className"), 'ok');
    assert.deepEqual([await visible('claudeBox'), await evaluate("document.getElementById('claudeTokenText').value + document.getElementById('claudeKeyText').value")], [false, '']);
    await click('#testAll');
    assert.match(await text('testNote'), /starts 4 agent runs/);
    await click('#testAllNo');
    await click('#claudeOpen');
    assert.match(await text('claudeNow'), /In use: your Claude subscription\. Working, checked just now\./);
    await click('#claudeCheck');
    await waitFor(() => evaluate("!document.getElementById('claudeCheck').disabled && document.getElementById('claudeOpen').className === 'ok'"), 'the check again');
    await click('#claudeOut');
    await waitFor(async () => (await text('claudeOpen')) === 'Configure Claude', 'signed out');
    assert.deepEqual(errors.filter((e) => !/400/.test(e)), []);
  } finally {
    await close();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    for (const [k, v] of Object.entries(logins)) if (v !== undefined) process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page built to a file has no Test tab', { skip, timeout: 60000 }, async () => {
  const { send, evaluate, errors, close } = await openChrome();
  try {
    await send('Page.navigate', { url: `${pathToFileURL(PAGE)}#test` });
    await waitFor(() => evaluate("!!document.querySelector('#rows .row')"), 'the replay');
    assert.equal(await evaluate("getComputedStyle(document.getElementById('tabTest')).display + document.getElementById('viewTest').hidden"), 'nonetrue');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a test under way says so where its Run button was, and can be watched as it goes', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-live-'));
  const simPath = join(dir, 't.sim.js');
  const go = join(dir, 'go');
  writeFileSync(simPath, [
    'const { start, stop, say, user, call } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 't', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) }, pong: { doc: 'p', implements: ['A'], run: () => ({ ok: true }) } },",
    "  scenes: { W: [scene('Ready', [start('s'), user('one'), call('ping', {}), call('pong', {}), say('hi'), stop()], [], { needs: 'none' })] } });",
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 't.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default { agent: standIn({ one: [['ping', {}], ['hold', { until: ${JSON.stringify(go)} }], ['pong', {}]] }) };\n`);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache') };
  Object.assign(process.env, env);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => has('#testRows .run1[data-run-test]'), 'the table');
    await evaluate("document.querySelector('#testRows .run1').click()");
    await waitFor(() => has('#testRows [data-watch]'), 'the running marker in place of Run');
    assert.equal(await has('#testRows [data-run-test]'), false);
    assert.equal(await evaluate("document.getElementById('testBusy').textContent"), '1 running');
    assert.equal(await has('#tabTest.busy'), true);
    await waitFor(() => has('#testRows .path .now'), 'the path being written');
    assert.equal(await has('#testRows .path .goal'), false, 'no tick or cross before it ends');
    await waitFor(() => has('#testRows .path path.made'), 'the line to grow with the first call');
    // A server older than the page says a test is under way without listing its runs (#79): the list still draws.
    await evaluate("window.real = fetch; window.fetch = async (u, o) => { const r = await real(u, o); if (u !== '/api/tests') return r; const b = await r.json(); for (const t of b.tests) if (t.active) delete t.active.live; return new Response(JSON.stringify(b)); }; rehearsalTests.load()");
    await waitFor(() => has('#testRows .queued'), 'the list from the older server');
    assert.equal(await evaluate("document.getElementById('testNote').textContent.includes('Could not list')"), false);
    await evaluate('window.fetch = real; rehearsalTests.load()');
    await waitFor(() => has('#testRows [data-watch]'), 'the running marker again');
    if (process.env.SHOT) writeFileSync(join(process.env.SHOT, 'live-table.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    await evaluate("document.querySelector('#testRows [data-watch]').click()");
    const kinds = () => evaluate("[...document.querySelectorAll('#testLedger .row.line:not(.msg) > .kind')].map((k) => k.textContent)");
    await waitFor(async () => (await kinds()).join() === '✓ on script,… to come', 'the call made so far, and the one still to come');
    assert.equal(await has('#testLedger .place'), false);
    writeFileSync(go, '');
    await waitFor(async () => (await kinds()).filter((k) => k === '✓ on script').length === 2, 'the finished run, without a reload');
    await waitFor(async () => !(await has('#tabTest.busy')), 'the dot to go');
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await srv.stopTests();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed check is shown under its call, and the red count on the board leads there', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-check-'));
  const simPath = join(dir, 't.sim.js');
  writeFileSync(simPath, [
    'const { start, stop, say, user, call, expect } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 't', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: (s, a) => ({ n: a.n || 9 }) } },",
    "  scenes: { W: [scene('Ready', [start('s'), user('one'), call('ping', { n: 2 }), expect('A', 'the page is short', (_s, last) => last.n < 5), say('hi'), stop()], [], { needs: 'none' })] } });",
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 't.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default { agent: standIn({ one: [['ping', {}]] }) };\n`);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache') };
  Object.assign(process.env, env);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 700, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => has('#testRows .run1[data-run-test]'), 'the table');
    await evaluate("document.querySelector('#testRows .run1').click()");
    await waitFor(() => has('#testRows button[data-checks]'), 'the failed check on the board', 30000);
    await evaluate("document.querySelector('#testRows button[data-checks]').click()");
    await waitFor(() => has('#testLedger [data-place=check]'), 'the check in the run');
    assert.match(await evaluate("document.querySelector('#testLedger [data-place=check]').textContent"), /Check failed.*the page is short.*other arguments/);
    assert.equal(await evaluate("document.querySelector('#testLedger [data-place=check]').previousElementSibling.textContent.includes('ping')"), true, 'under the call it follows');
    if (process.env.SHOT) writeFileSync(join(process.env.SHOT, 'check.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await srv.stopTests();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a card counts the checks that failed where the run left the script (#84)', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-checks-'));
  const simPath = join(dir, 't.sim.js');
  writeFileSync(simPath, [
    'const { start, stop, say, user, call, expect } = AgentSim.steps; const scene = AgentSim.scene;',
    "AgentSim.define({ name: 't', server: 'x', requirements: { A: 'a' }, worlds: { W: () => ({}) }, tools: { ping: { doc: 'p', implements: ['A'], run: (s, a) => ({ n: a.n || 9 }) } },",
    "  scenes: { W: [scene('Ready', [start('s'), user('one'), call('ping', { n: 2 }), expect('A', 'the page is short', (_s, last) => last.n < 5), expect('A', 'the page is small', (_s, last) => last.n < 6), say('hi'), stop()], [], { needs: 'none' })] } });",
  ].join('\n'), 'utf8');
  writeFileSync(join(dir, 't.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default { agent: standIn({ one: Array(10).fill(['ping', {}]) }) };\n`);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache') };
  Object.assign(process.env, env);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const has = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
  try {
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => has('#testRows .run1[data-run-test]'), 'the table');
    await evaluate("document.querySelector('#testRows .run1').click()");
    await waitFor(() => has('#testRows .where'), 'where it left', 30000);
    assert.match(await evaluate("document.querySelector('#testRows .where').textContent"), /in message 1: 2 checks failed/);
    await evaluate("document.querySelector('#testRows .name').click()");
    await waitFor(() => has('#testLedger [data-place=check]'), 'the check the place does not name');
    assert.equal(await evaluate("document.querySelectorAll('#testLedger [data-place=check]').length"), 1);
    assert.match(await evaluate("document.querySelector('#testLedger [data-place=check]').textContent"), /the page is small/);
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await srv.stopTests();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a team shows each worker beside the coordinator, and marks its calls as outside the context of the coordinator', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/coordinator/coordinator.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const page = join(ROOT, 'out/coordinator.html');
  const { send, evaluate, errors, close } = await openChrome();
  try {
    for (const [harness, call] of [['claude-code', /SendMessage/], ['codex', /followup_task/], ['antigravity', /send_message/]]) {
      await send('Page.navigate', { url: `${pathToFileURL(page).href}?harness=${harness}` });
      await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
      await evaluate("(() => { const n = [...document.querySelectorAll('#tree .node:not(.goto-stub)')].find((x) => x.textContent.includes('The answer goes to the worker that asked')); n.click(); })()");
      const rows = await waitFor(() => evaluate("(() => { const t = document.getElementById('rows').textContent; return t.includes('EX-1 is finished.') ? t : null; })()"), 'the worker rows');
      assert.match(rows, call, harness);
      assert.match(rows, /Only worker-EX-1 sees this/, harness);
    }
    assert.deepEqual(errors, [], `console errors:\n${errors.join('\n')}`);
  } finally {
    await close();
    rmSync(page, { force: true });
  }
});

test('the line beside the steps of a scene is unbroken, also where a cell has a background of its own', { skip, timeout: 60000 }, async () => {
  const built = spawnSync(process.execPath, ['bin/rehearsal.mjs', 'build', 'examples/coordinator/coordinator.sim.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const page = join(ROOT, 'out/coordinator.html');
  const { send, evaluate, close } = await openChrome();
  try {
    await send('Page.navigate', { url: pathToFileURL(page).href });
    await waitFor(() => evaluate("document.querySelectorAll('#tree .node').length > 0"), 'scenario tree');
    await evaluate("[...document.querySelectorAll('#tree .node:not(.goto-stub)')].find((x) => x.textContent.includes('The coordinator cannot leave without a waiter')).click()");
    await waitFor(() => evaluate("!!document.querySelector('.row.own.is-skill') && !!document.querySelector('.row.own.is-hook')"), 'a skill row and a hook row');
    // Leaves room for rounding in the screenshot; a covered line is off by a hundred or more.
    const near = (a, b) => a.split(',').every((v, i) => Math.abs(v - b.split(',')[i]) <= 10);
    const look = async (kind) => {
      // The lowest point of the row that is in view, once the scroll has been drawn: the pinned prompt lies over the
      // top of the rows and throws a shadow below itself.
      const at = await evaluate(`(async () => {
        const el = document.querySelector('.row.own.${kind}');
        el.scrollIntoView({ block: 'center' });
        for (let i = 0; i < 3; i += 1) await new Promise(requestAnimationFrame);
        const r = el.getBoundingClientRect();
        for (let y = Math.floor(r.bottom) - 4; y > r.top + 4; y -= 4) if (el.contains(document.elementFromPoint(r.left + 1, y)) && el.contains(document.elementFromPoint(r.right - 2, y))) return [r.left, r.right, y, innerWidth];
        return null;
      })()`);
      if (!at) return { left: 'no free point', right: 'no free point', accent: '' };
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      return evaluate(`(async () => {
        const img = new Image(); img.src = 'data:image/png;base64,${data}'; await img.decode();
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0);
        const k = img.width / ${at[3]};
        const px = (x) => [...g.getImageData(Math.floor(x * k), Math.floor(${at[2]} * k), 1, 1).data].slice(0, 3).join();
        const p = document.createElement('i'); p.style.color = 'var(--accent)'; document.body.append(p);
        const accent = getComputedStyle(p).color.match(/\\d+/g).slice(0, 3).join(); p.remove();
        return { left: px(${at[0]} + 1), right: px(${at[1]} - 2), accent };
      })()`);
    };
    for (const kind of ['is-skill', 'is-hook']) {
      let seen;
      for (let i = 0; i < 10; i += 1) {
        seen = await look(kind);
        if (near(seen.left, seen.accent) && near(seen.right, seen.accent)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(near(seen.left, seen.accent), `${kind}: left ${seen.left}, not ${seen.accent}`);
      assert.ok(near(seen.right, seen.accent), `${kind}: right ${seen.right}, not ${seen.accent}`);
    }
  } finally {
    await close();
    rmSync(page, { force: true });
  }
});

test('the Test tab lists every worker of a run with its own steps, and names one that never started', { skip, timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-ui-workers-'));
  const simPath = join(dir, 'coordinator.sim.js');
  cpSync(join(ROOT, 'examples/coordinator/coordinator.sim.js'), simPath);
  const event = (hook_event_name, more) => ['event', { hook_event_name, ...more }];
  const take = { exhibit_id: 'EX-1', worker: 'worker-EX-1-b', replace: true };
  const plan = { 'I closed the last session. Carry on with my exhibits.': [
    ['list_exhibits', {}],
    event('PreToolUse', { tool_name: 'Agent', tool_input: { prompt: 'You are worker-EX-1-b, on EX-1. The worker before you is gone: pass replace: true.' } }),
    event('SubagentStart', { agent_id: 'a1' }),
    event('PreToolUse', { agent_id: 'a1', tool_use_id: 'T1', tool_name: 'mcp__exhibits__take_exhibit' }),
    ['take_exhibit', take, 'T1'],
    event('SubagentStop', { agent_id: 'a1', last_assistant_message: 'EX-1 has <b>work</b> to do.' }),
  ] };
  writeFileSync(join(dir, 'coordinator.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};\nexport default { agent: standIn(${JSON.stringify(plan)}, { hooks: true }) };\n`);
  mkdirSync(join(dir, 'fake/vms'), { recursive: true });
  const env = { REHEARSAL_SMOLVM: join(ROOT, 'tests/helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: join(dir, 'fake'), REHEARSAL_CACHE: join(dir, 'cache') };
  Object.assign(process.env, env);
  const srv = await startServer({ simPath, port: 0 });
  const { send, evaluate, errors, close } = await openChrome();
  const row = "[...document.querySelectorAll('#testRows tr.test')].find((r) => r.textContent.includes('A new session carries on'))";
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${srv.url}/#test` });
    await waitFor(() => evaluate(`!!(${row})?.querySelector('.run1[data-run-test]')`), 'the table');
    await evaluate(`${row}.querySelector('.run1').click()`);
    await waitFor(() => evaluate(`/1 of 2 workers started/.test((${row}).textContent)`), 'the workers on the board', 30000);
    assert.match(await evaluate(`${row}.textContent`), /diverged.*a worker did not do its part/);
    await evaluate(`${row}.querySelector('.name').click()`);
    await waitFor(() => evaluate("document.querySelectorAll('#testLedger .team').length === 2"), 'a section for each worker');
    const [one, two] = await evaluate("[...document.querySelectorAll('#testLedger .team')].map((s) => s.textContent)");
    assert.match(one, /worker-EX-1-b.*✓ started.*✓ on script.*take_exhibit.*\+ reported.*EX-1 has <b>work<\/b> to do/s);
    assert.match(two, /worker-EX-2-b: never started.*✕ never started.*✕ never called.*take_exhibit/s);
    assert.match(await evaluate("document.querySelector('#testLedger .place').textContent"), /Starts worker-EX-2-b.*Never started it/s);
    await evaluate("document.querySelector('#testLedger .team [data-see]').click()");
    assert.match(await evaluate("document.querySelector('#resultViewer').textContent"), /You are worker-EX-1-b/);
    if (process.env.SHOT) {
      await evaluate("document.querySelector('#resultViewer').close(); document.querySelector('#testLedger .team').scrollIntoView()");
      writeFileSync(join(process.env.SHOT, 'workers.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    }
    assert.deepEqual(errors, []);
  } finally {
    await close();
    await srv.stopTests();
    await srv.close();
    for (const k of Object.keys(env)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});
