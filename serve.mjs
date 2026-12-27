#!/usr/bin/env node
// Live HTTP + SSE dev server for Rehearsal.
// Usage: node serve.mjs <file.sim.js> [--port 4173] [--host 127.0.0.1]
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, writeFileSync, renameSync, watch, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, basename, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSim, renderPage, reviewFilePath, readReview } from './build.mjs';
import { saveBranch, SaveError } from './save.mjs';
import { currentFindings, findingsFilePath, judgeFinding, readFindings } from './findings.mjs';
import { settingsPath } from './runner.mjs';
import { createTests } from './tests-api.mjs';
import { announce, recent, remember, retract, simById, simId } from './sims.mjs';

// The review file helpers live in build.mjs (the check reads stamps from it); re-exported here.
export { reviewFilePath, readReview };

export function writeReview(simPath, review) {
  const p = reviewFilePath(simPath);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  const payload = { version: 1, paths: review.paths || {}, updatedAt: new Date().toISOString() };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, p);
  return payload;
}

export function summarizeReview(loaded, review) {
  const { S, def } = loaded;
  const ns = S.nodes(def);
  const a = S.analyze(def);
  const paths = review.paths || {};
  const stale = S.staleChecks(def, review, a);
  const items = ns.map((n) => {
    const hash = a.hashes[n.id];
    const rec = paths[n.pathKey] || null;
    const needsReview = stale.filter((x) => x.node === n.id).map(({ req, label, text }) => ({ req, label, text }));
    let status = 'unreviewed';
    if (rec && rec.status === 'approved') status = rec.traceHash !== hash ? 'changed' : needsReview.length ? 'needs_review' : 'approved';
    else if (rec && rec.status === 'needs_change') status = rec.traceHash === hash ? 'needs_change' : 'updated';
    else if (rec && rec.status === 'question') status = 'question';
    else if (rec && rec.status === 'answered') status = 'answered';
    return {
      id: n.id,
      leaf: n.leaf,
      pathKey: n.pathKey,
      world: n.world,
      title: n.title,
      checkStatus: a.status[n.id],
      traceHash: hash,
      reviewStatus: status,
      needsReview,
      note: (rec && rec.note) || '',
      answer: (rec && rec.answer) || '',
      stepRef: (rec && rec.stepRef) || null,
      updatedAt: (rec && rec.updatedAt) || null,
    };
  });
  return {
    total: items.length,
    approved: items.filter((x) => x.reviewStatus === 'approved').length,
    changed: items.filter((x) => x.reviewStatus === 'changed').length,
    updated: items.filter((x) => x.reviewStatus === 'updated').length,
    needsChange: items.filter((x) => x.reviewStatus === 'needs_change').length,
    questions: items.filter((x) => x.reviewStatus === 'question').length,
    answered: items.filter((x) => x.reviewStatus === 'answered').length,
    unreviewed: items.filter((x) => x.reviewStatus === 'unreviewed').length,
    needsReview: items.filter((x) => x.reviewStatus === 'needs_review').length,
    staleChecks: stale.map(({ node, pathKey, title, req, label }) => ({ node, pathKey, title, req, label })),
    items,
  };
}

const SAVE_STATUS = { 'bad-request': 400, stale: 409, exists: 409, unlocatable: 422, unverified: 422 };

export function isLoopback(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '::1' || /^127\./.test(a);
}

// The folders and sims under one folder, for the page's Load dialog.
function browse(dir) {
  const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules');
  const names = (keep) => entries.filter(keep).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  return { dir, parent: dirname(dir) === dir ? null : dirname(dir), folders: names((e) => e.isDirectory() && !/\.(runs|fixtures)$/.test(e.name)), sims: names((e) => !e.isDirectory() && e.name.endsWith('.sim.js')) };
}

// A name that resolves to this machine. A page elsewhere can point its own name here, and must not read files.
const localName = (hostHeader) => /^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(String(hostHeader || ''));

// record: keep this sim and server in the list "rehearsal ls" reads. loadable: the page may open another sim.
export async function startServer({ simPath, port = 4173, host = '127.0.0.1', record = false, loadable = false }) {
  let absSim = resolve(simPath);
  let served = null;
  const clients = new Set();
  const points = []; // what an agent has asked the owner to look at, newest last; gone when the server stops

  const snapshot = () => {
    const review = readReview(absSim);
    try {
      const loaded = loadSim(absSim);
      return {
        ok: true,
        simId: simId(absSim),
        loadable,
        simSource: loaded.source,
        simSha256: loaded.sha256,
        name: loaded.def.name,
        review,
        updatedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        ok: false,
        simId: simId(absSim),
        loadable,
        error: String(err && err.message ? err.message : err),
        review,
        updatedAt: new Date().toISOString(),
      };
    }
  };

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try { res.write(frame); } catch { clients.delete(res); }
    }
  };

  let debounce = null;
  // Fired often while tests run; the page reads the list again each time.
  let testsTimer = null;
  const testsChanged = () => { clearTimeout(testsTimer); testsTimer = setTimeout(() => broadcast('tests', {}), 60); };
  let watcher = null;
  let tests = null;

  // Everything that belongs to the one sim being served; called again to serve another.
  const serveSim = (path) => {
    absSim = path;
    clearTimeout(debounce);
    watcher?.close();
    const revName = basename(reviewFilePath(absSim));
    const findingsName = basename(findingsFilePath(absSim));
    const settingsName = basename(settingsPath(absSim));
    const simName = basename(absSim);
    watcher = watch(dirname(absSim), (_evt, filename) => {
      if (filename === revName) {
        broadcast('review', readReview(absSim));
        return;
      }
      if (filename === findingsName) {
        try { broadcast('findings', currentFindings(readFindings(absSim))); } catch {} // half-written or damaged: the page keeps what it shows
        return;
      }
      if (filename === settingsName) { testsChanged(); return; }
      if (filename && filename !== simName) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => broadcast('reload', snapshot()), 80);
    });
    tests = createTests({ simPath: absSim, onChange: testsChanged });
    if (record) {
      let name = null;
      try { name = loadSim(absSim).def.name; } catch {} // a sim with an error is still the one being served
      remember(absSim, name);
      if (served) announce(served, absSim);
    }
  };
  serveSim(absSim);

  // The Load dialog: lists folders and opens another sim. Opening one runs its code, so only this machine may,
  // only from the page this server served, and only where the server was started to allow it.
  // One way: an agent posts a note and a place, and the page offers to go there. It never moves the page itself.
  const point = (req, res) => {
    const answer = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const origin = req.headers.origin;
    if (!isLoopback(req.socket.remoteAddress) || !localName(req.headers.host)) return answer(403, { error: 'notes can only be posted from this machine' });
    if (origin && origin !== `http://${req.headers.host}`) return answer(403, { error: `cross-origin request refused (${origin})` });
    if (req.method !== 'POST') return answer(405, { error: 'post a note' });
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return answer(415, { error: 'content-type must be application/json' });
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 16384) req.destroy(); });
    req.on('end', () => {
      try {
        const { note, scene, run, spot, step } = JSON.parse(raw || '{}');
        const ok = (v, re) => v === undefined || v === null || re.test(String(v));
        if (typeof note !== 'string' || !note.trim() || !ok(scene, /^[0-9a-f]{12}$/) || !ok(run, /^[\w-]+$/) || !ok(spot, /^c?\d+$/) || !ok(step, /^\d+$/)) return answer(400, { error: 'a note needs text, and a place that is a scene, run and spot' });
        points.push({ id: `${Date.now().toString(36)}-${points.length}`, note: note.trim(), scene, run, spot, step });
        points.splice(0, points.length - 20);
        broadcast('points', points);
        answer(200, { pages: clients.size });
      } catch (err) { answer(400, { error: String(err.message || err) }); }
    });
  };

  const files = (req, res, at) => {
    const answer = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const origin = req.headers.origin;
    if (!loadable) return answer(404, { error: 'this server serves one sim' });
    if (!isLoopback(req.socket.remoteAddress) || !localName(req.headers.host)) return answer(403, { error: 'sims can only be opened from this machine' });
    if (origin && origin !== `http://${req.headers.host}`) return answer(403, { error: `cross-origin request refused (${origin})` });
    if (req.method === 'GET' && at.pathname === '/api/files') {
      try { return answer(200, { ...browse(resolve(at.searchParams.get('dir') || dirname(absSim))), current: absSim, recent: recent() }); } catch (err) { return answer(400, { error: err.message }); }
    }
    if (req.method !== 'POST' || at.pathname !== '/api/load') return answer(404, { error: 'not found' });
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return answer(415, { error: 'content-type must be application/json' });
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 16384) req.destroy(); });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        const path = body.id ? simById(body.id)?.path : typeof body.path === 'string' ? resolve(body.path) : null;
        if (!path || !path.endsWith('.sim.js') || !existsSync(path)) return answer(404, { error: 'that is not a sim this machine can open' });
        if (path !== absSim) {
          if (tests.busy()) return answer(409, { error: 'a test is running; stop it or wait before opening another sim' });
          loadSim(path); // a sim with an error is refused, and the one being served stays
          serveSim(path);
          broadcast('reload', snapshot());
        }
        answer(200, { simId: simId(absSim) });
      } catch (err) { answer(400, { error: String(err.message || err) }); }
    });
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      const snap = snapshot();
      const simSource = snap.ok ? snap.simSource : `AgentSim.define({ name: 'Load error', server: 'rehearsal', requirements: {}, worlds: { Error: () => ({}) }, tools: {}, scenes: { Error: [AgentSim.scene('Fix syntax error', [AgentSim.steps.note(${JSON.stringify(snap.error)})])] } });`;
      const html = renderPage({ simSource, title: `${snap.name || 'Rehearsal'} (live)`, live: true, simSha256: snap.ok ? snap.simSha256 : null });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }

    // The page has no icon; answer the browser's request instead of logging a 404 on every load.
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'max-age=86400' });
      res.end();
      return;
    }

    if (url.pathname === '/api/point') return void point(req, res);
    if (url.pathname === '/api/files' || url.pathname === '/api/load') return void files(req, res, url);

    if (req.method === 'GET' && url.pathname === '/api/sim') {
      const snap = snapshot();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(snap));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/review') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(readReview(absSim)));
      return;
    }

    // What agent runs left: listed, and judged one at a time. Never the owner's review.
    if (url.pathname === '/api/findings' && (req.method === 'GET' || req.method === 'POST')) {
      const answer = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET') {
        try { answer(200, currentFindings(readFindings(absSim))); } catch (err) { answer(500, { error: err.message }); }
        return;
      }
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; if (raw.length > 16384) req.destroy(); });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}');
          const saved = currentFindings(judgeFinding(absSim, body.ids ?? body.id, body.verdict ?? null, 'owner', body.note, body.hash));
          broadcast('findings', saved);
          answer(200, saved);
        } catch (err) { answer(400, { error: err.message }); }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/review') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1024 * 256) req.destroy();
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}');
          const batch = Array.isArray(body.items) ? body.items : [body];
          const current = readReview(absSim);
          // Stamps for an approval the page did not stamp itself, from the sim on disk now.
          let diskStamps = null;
          const stampsFor = (pathKey) => {
            if (!diskStamps) {
              try {
                const { S, def } = loadSim(absSim);
                const a = S.analyze(def);
                diskStamps = Object.fromEntries(S.nodes(def).map((n) => [n.pathKey, a.stamps[n.id]]));
              } catch { diskStamps = {}; }
            }
            return diskStamps[pathKey] || null;
          };
          for (const item of batch) {
            if (!item.pathKey || !['approved', 'needs_change', 'question', 'answered', 'unreviewed'].includes(item.status)) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'pathKey and valid status (approved|needs_change|question|answered|unreviewed) are required' }));
              return;
            }
            // Unreviewed with nothing to keep is no record; an undone approval keeps the scene's note and accepted history.
            const keeps = (typeof item.note === 'string' && item.note.trim()) || (Array.isArray(item.resolved) && item.resolved.length);
            if (item.status === 'unreviewed' && !keeps) {
              delete current.paths[item.pathKey];
            } else {
              const prev = current.paths[item.pathKey] || {};
              current.paths[item.pathKey] = {
                status: item.status,
                note: typeof item.note === 'string' ? item.note.trim() : (item.status === 'answered' ? (prev.note || '') : ''),
                answer: item.status === 'answered' ? (typeof item.answer === 'string' ? item.answer.trim() : (prev.answer || '')) : '',
                traceHash: typeof item.traceHash === 'string' ? item.traceHash : (prev.traceHash || null),
                stepRef: item.stepRef && typeof item.stepRef === 'object' ? item.stepRef : (item.status === 'answered' ? (prev.stepRef || null) : null),
                updatedAt: new Date().toISOString(),
              };
              // Accepted feedback is kept as resolved history; a later approve or flag keeps what was already accepted.
              const resolved = Array.isArray(item.resolved) ? item.resolved : prev.resolved;
              const clean = (Array.isArray(resolved) ? resolved : []).slice(-50).filter((r) => r && typeof r === 'object').map((r) => ({
                at: typeof r.at === 'string' ? r.at : null,
                kind: r.kind === 'question' ? 'question' : 'needs_change',
                note: typeof r.note === 'string' ? r.note.slice(0, 4000) : '',
                ...(typeof r.answer === 'string' && r.answer ? { answer: r.answer.slice(0, 4000) } : {}),
                stepRef: r.stepRef && typeof r.stepRef === 'object' ? r.stepRef : null,
              }));
              if (clean.length) current.paths[item.pathKey].resolved = clean;
              // Approving (or re-approving) stamps the text of every requirement the scene's checks cite.
              if (item.status === 'approved') {
                const stamps = item.reqStamps && typeof item.reqStamps === 'object' && !Array.isArray(item.reqStamps) ? item.reqStamps : stampsFor(item.pathKey);
                if (stamps) current.paths[item.pathKey].reqStamps = stamps;
              }
            }
          }
          const saved = writeReview(absSim, current);
          broadcast('review', saved);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(saved));
        } catch (err) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err.message || err) }));
        }
      });
      return;
    }

    if (url.pathname === '/api/tests' || url.pathname.startsWith('/api/tests/')) {
      const answer = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      const reply = (work) => work.then((body) => answer(200, body ?? { ok: true }), (err) => answer(err.status || 500, { error: String(err.message || err) }));
      const [, , , what, scene, id] = url.pathname.split('/');
      if (req.method === 'GET' && !what) return void reply(tests.list());
      if (req.method === 'GET' && what === 'runs') return void reply(tests.run(scene, id));
      if (req.method !== 'POST' || !['start', 'stop', 'configure', 'check'].includes(what)) return void answer(404, { error: 'not found' });
      // Starts machines, spends on a model and takes an account: only from this machine, and only from the page this server served.
      if (!isLoopback(req.socket.remoteAddress)) return void answer(403, { error: 'tests can only be started from this machine' });
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return void answer(403, { error: `cross-origin request refused (${origin})` });
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return void answer(415, { error: 'content-type must be application/json' });
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; if (raw.length > 1024 * 256) req.destroy(); });
      req.on('end', () => {
        let body;
        try { body = JSON.parse(raw || '{}'); } catch (err) { return answer(400, { error: `body is not JSON: ${err.message}` }); }
        reply(what === 'start' ? tests.start(body) : what === 'configure' ? tests.configure(body) : what === 'check' ? tests.check(body) : tests.stop());
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/save-branch') {
      const fail = (status, code, error) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ saved: false, code, error }));
      };
      // Writes the sim file: only from this machine, and only from the page this server served.
      if (!isLoopback(req.socket.remoteAddress)) return fail(403, 'forbidden', 'save-branch only answers loopback clients');
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return fail(403, 'forbidden', `cross-origin save refused (${origin})`);
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return fail(415, 'bad-request', 'content-type must be application/json');
      let raw = '';
      let tooBig = false;
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1024 * 256) { tooBig = true; req.destroy(); }
      });
      req.on('end', () => {
        if (tooBig) return;
        let body;
        try { body = JSON.parse(raw || '{}'); } catch (err) { return fail(400, 'bad-request', `body is not JSON: ${err.message}`); }
        try {
          // The path is always the served sim; nothing in the request names a file.
          const result = saveBranch({
            simPath: absSim,
            expectedSha256: body.simSha256,
            leafPathKey: body.pathKey,
            pos: body.pos,
            title: body.title,
            steps: body.steps,
            runOpts: body.harness ? { harness: body.harness, selection: body.selection || {} } : {},
          });
          const snap = snapshot();
          broadcast('reload', snap);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ...result, sim: snap }));
        } catch (err) {
          if (err instanceof SaveError) return fail(SAVE_STATUS[err.code] || 400, err.code, err.message);
          fail(500, 'error', String(err && err.message ? err.message : err));
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/record') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 16384) req.destroy();
      });
      req.on('end', async () => {
        const tmpMp4 = join(tmpdir(), `rehearsal-demo-${process.pid}-${Date.now()}.mp4`);
        try {
          const body = JSON.parse(raw || '{}');
          const { recordDemo } = await import('./record.mjs');
          await recordDemo({
            simPath: absSim,
            scene: body.scene || null,
            harness: body.harness || 'claude-code',
            selection: { mode: body.mode, surface: body.surface, version: body.version },
            outPath: tmpMp4,
            fps: Number(body.fps) || 15,
            onProgress: (info) => broadcast('record-progress', info),
          });
          const data = readFileSync(tmpMp4);
          const snap = snapshot();
          const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          const appSlug = slug(snap.name || basename(absSim).replace(/\.sim\.js$/, '')) || 'rehearsal';
          const safeName = `${appSlug}-${String(body.scene || 'demo').replace(/[^A-Za-z0-9_-]/g, '')}.mp4`;
          res.writeHead(200, {
            'content-type': 'video/mp4',
            'content-length': String(data.length),
            'content-disposition': `attachment; filename="${safeName}"`,
            'cache-control': 'no-store',
          });
          res.end(data);
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err.message || err) }));
        } finally {
          try { unlinkSync(tmpMp4); } catch {}
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      // A page that comes back may be of the sim this address served before, so say which one it is now.
      res.write(`event: reload\ndata: ${JSON.stringify(snapshot())}\n\n`);
      if (points.length) res.write(`event: points\ndata: ${JSON.stringify(points)}\n\n`);
      clients.add(res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(ping); clients.delete(res); }
      }, 20000);
      req.on('close', () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;
  served = baseUrl;
  if (record) announce(served, absSim);

  return {
    url: baseUrl,
    port: actualPort,
    host,
    get simPath() { return absSim; },
    stopTests: () => tests.stop(),
    close: () => new Promise((done) => {
      if (tests.busy()) tests.stop();
      clearTimeout(debounce);
      clearTimeout(testsTimer);
      watcher.close();
      if (record) retract();
      for (const res of clients) { try { res.end(); } catch {} }
      clients.clear();
      server.close(() => done());
      server.closeAllConnections(); // a browser keeps spare ones open, and close waits for them
    }),
  };
}

function parseArgs(argv) {
  let simPath = null;
  let port = 4173;
  let host = '127.0.0.1';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--host' && argv[i + 1]) host = argv[++i];
    else if (!argv[i].startsWith('-') && !simPath) simPath = argv[i];
  }
  return { simPath, port, host };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.simPath) {
    console.error('usage: node serve.mjs <file.sim.js> [--port 4173] [--host 127.0.0.1]');
    process.exit(2);
  }
  const srv = await startServer({ ...opts, record: true, loadable: true });
  // Do not leave machines behind.
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, async () => { await srv.stopTests(); retract(); process.exit(0); });
  console.log(`Rehearsal live server: ${srv.url} (watching ${srv.simPath})`);
}
