#!/usr/bin/env node
// Record a Rehearsal Demo playback to a Google Drive-compatible MP4 (H.264, yuv420p, +faststart).
// Zero npm dependencies: uses Node 24 built-in WebSocket + headless Chrome CDP + ffmpeg.
// Usage: node record.mjs <file.sim.js> [--scene n3] [--harness claude-code] [--out out/demo.mp4] [--fps 15]
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/snap/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('No Chromium/Chrome binary found (set CHROME_BIN to override)');
}

function findFfmpeg() {
  const r = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg not found on PATH');
  return r.stdout.trim();
}

async function openCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve: ok, reject: fail } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
      else ok(msg.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      pending.set(id, { resolve: ok, reject: fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => ws.close() };
}

export async function recordDemo({ simPath, scene = null, harness = 'claude-code', selection = {}, outPath = null, fps = 15, rate = 0.6, width = 1040, height = 640, maxSeconds = 120, onProgress = null }) {
  const report = (info) => { if (typeof onProgress === 'function') try { onProgress(info); } catch {} };
  report({ phase: 'launching', pct: 5, label: 'Launching headless Chrome…' });
  const chromeBin = findChrome();
  const ffmpegBin = findFfmpeg();
  const absSim = resolve(simPath);
  const srv = await startServer({ simPath: absSim, port: 0, host: '127.0.0.1' });
  const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  let appSlug = slug(basename(absSim).replace(/\.sim\.js$/, '')) || 'rehearsal';
  if (!outPath) {
    try {
      const snap = await (await fetch(`${srv.url}/api/sim`)).json();
      if (snap && snap.name) appSlug = slug(snap.name) || appSlug;
    } catch {}
  }
  const targetOut = resolve(outPath || join(process.cwd(), 'out', `${appSlug}-${scene || 'demo'}.mp4`));
  mkdirSync(dirname(targetOut), { recursive: true });
  const userDataDir = mkdtempSync(join(tmpdir(), 'rehearsal-chrome-'));
  let chrome = null;
  let cdp = null;

  try {
    chrome = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      `--window-size=${width},${height}`,
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const wsBrowserUrl = await new Promise((ok, fail) => {
      let errBuf = '';
      const timer = setTimeout(() => fail(new Error(`Chrome DevTools startup timeout: ${errBuf.slice(-400)}`)), 15000);
      chrome.stderr.setEncoding('utf8');
      chrome.stderr.on('data', (chunk) => {
        errBuf += chunk;
        const m = errBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          ok(m[1]);
        }
      });
      chrome.once('exit', (code) => {
        clearTimeout(timer);
        fail(new Error(`Chrome exited early (${code}): ${errBuf.slice(-400)}`));
      });
    });

    const devPort = new URL(wsBrowserUrl).port;
    const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget || !pageTarget.webSocketDebuggerUrl) throw new Error('No Chrome page target found');

    cdp = await openCdp(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });

    const qs = new URLSearchParams({ record: '1', harness });
    if (scene) qs.set('scene', scene);
    for (const k of ['mode', 'surface', 'version']) if (selection[k]) qs.set(k, selection[k]);
    const url = `${srv.url}/?${qs.toString()}#demo`;
    await cdp.send('Page.navigate', { url });

    // Wait for page readiness
    const readyDeadline = Date.now() + 10000;
    while (Date.now() < readyDeadline) {
      const ev = await cdp.send('Runtime.evaluate', { expression: 'Boolean(window.__REHEARSAL_DEMO_READY__)', returnByValue: true });
      if (ev.result && ev.result.value === true) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    // Start ffmpeg encoder (H.264 High, yuv420p, +faststart -> universal Google Drive / browser MP4)
    const ptsScale = (1 / Math.max(0.1, Number(rate) || 0.6)).toFixed(4);
    const ffmpeg = spawn(ffmpegBin, [
      '-y',
      '-loglevel', 'error',
      '-framerate', String(fps),
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-i', '-',
      '-vf', `setpts=${ptsScale}*PTS,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
      '-r', String(fps),
      '-c:v', 'libx264',
      '-profile:v', 'high',
      '-level', '4.1',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-crf', '18',
      '-preset', 'veryfast',
      targetOut,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });

    let ffErr = '';
    ffmpeg.stderr.setEncoding('utf8');
    ffmpeg.stderr.on('data', (c) => { ffErr += c; });

    const writeFrame = async (pngBuf) => {
      if (!ffmpeg.stdin.write(pngBuf)) {
        await new Promise((res) => ffmpeg.stdin.once('drain', res));
      }
    };

    // Trigger demo playback from step 0
    await cdp.send('Runtime.evaluate', { expression: 'window.__REHEARSAL_START_DEMO__()', returnByValue: true });

    const frameMs = Math.floor(1000 / fps);
    const deadline = Date.now() + maxSeconds * 1000;
    let frames = 0;
    let doneFrames = 0;

    while (Date.now() < deadline) {
      const t0 = Date.now();
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFrame(Buffer.from(shot.data, 'base64'));
      frames++;

      const doneEval = await cdp.send('Runtime.evaluate', { expression: '({ done: Boolean(window.__REHEARSAL_DEMO_DONE__), pos: Number(window.__REHEARSAL_DEMO_POS__ || 0), total: Number(window.__REHEARSAL_DEMO_TOTAL__ || 1) })', returnByValue: true });
      const st = (doneEval.result && doneEval.result.value) || {};
      if (frames % 3 === 1 || st.done) {
        const pct = Math.min(92, 10 + Math.round((Math.min(st.pos || 0, st.total || 1) / Math.max(1, st.total || 1)) * 80));
        report({ phase: 'capturing', frames, step: st.pos || 0, total: st.total || 1, pct, label: `Capturing step ${st.pos || 0}/${st.total || '?'} (${frames} frames)…` });
      }
      if (st.done) {
        doneFrames++;
        if (doneFrames >= Math.ceil(fps * 1.2)) break; // hold final frame ~1.2s
      }

      const elapsed = Date.now() - t0;
      if (elapsed < frameMs) await new Promise((r) => setTimeout(r, frameMs - elapsed));
    }

    report({ phase: 'encoding', frames, pct: 95, label: `Encoding MP4 (${frames} frames)…` });
    ffmpeg.stdin.end();
    const ffCode = await new Promise((res) => ffmpeg.once('close', res));
    if (ffCode !== 0) throw new Error(`ffmpeg exited ${ffCode}: ${ffErr}`);

    const durationSec = Number((frames / (fps * (Number(rate) || 0.6))).toFixed(2));
    report({ phase: 'done', frames, pct: 100, label: `Ready (${frames} frames, ${durationSec.toFixed(1)}s)` });
    return { outPath: targetOut, frames, fps, rate, durationSec };
  } finally {
    if (cdp) try { cdp.close(); } catch {}
    if (chrome) {
      try { chrome.kill('SIGKILL'); } catch {}
      await new Promise((res) => {
        if (chrome.exitCode !== null) return res();
        const t = setTimeout(res, 1500);
        chrome.once('exit', () => { clearTimeout(t); res(); });
      });
    }
    await srv.close();
    try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

function parseArgs(argv) {
  let simPath = null;
  let scene = null;
  let harness = 'claude-code';
  let outPath = null;
  let fps = 15;
  let rate = 0.6;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--scene' && argv[i + 1]) scene = argv[++i];
    else if (argv[i] === '--harness' && argv[i + 1]) harness = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) outPath = argv[++i];
    else if (argv[i] === '--fps' && argv[i + 1]) fps = Number(argv[++i]);
    else if (argv[i] === '--rate' && argv[i + 1]) rate = Number(argv[++i]);
    else if (!argv[i].startsWith('-') && !simPath) simPath = argv[i];
  }
  return { simPath, scene, harness, outPath, fps, rate };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.simPath) {
    console.error('usage: node record.mjs <file.sim.js> [--scene n3] [--harness claude-code] [--out out/demo.mp4] [--fps 15]');
    process.exit(2);
  }
  const res = await recordDemo(opts);
  console.log(JSON.stringify(res));
}
