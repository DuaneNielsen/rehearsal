// Replay page. Reads AgentSim.sim, replays a scenario, and lets the viewer review each scene.
// Supports live SSE reload, multi-harness switching, and per-path review state.
(function () {
  const S = AgentSim;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const isLive = !!window.__REHEARSAL_LIVE__;
  const urlParams = new URLSearchParams(location.search);
  const isRecordMode = urlParams.get('record') === '1';
  if (isRecordMode) document.body.classList.add('is-record');

  let def = S.sim;
  let harnessId = urlParams.get('harness') || def.harness || 'claude-code';
  // Harness selection (mode / surface / version) layered over the sim's def.harnessOptions.
  // Empty = take the sim's value, then the adapter default.
  const pageSel = { mode: urlParams.get('mode') || '', surface: urlParams.get('surface') || '', version: urlParams.get('version') || '' };
  const runOpts = () => ({ harness: harnessId, selection: pageSel });
  const selection = () => S.selectionOf(def, runOpts());
  const hLabel = () => (S.harnesses[harnessId] || S.harnesses['claude-code']).label;
  const bannerHTML = (b) => `<b>${esc(b.glyph)} ${esc(b.title)}</b>`;
  let ns = [];
  let scenarios = [];
  const expandedErrors = new Set();
  let A = null;
  let node = null;
  let leaf = null;
  let pos = 0;
  let timer = null;
  // Replay pacing: 'fresh' marks the row a step just added (it animates in and is scrolled to the reading line);
  // 'speed' scales how long each step is held, which grows with how much the step has to read.
  let fresh = false;
  let speed = 1;
  try { speed = Number(localStorage.getItem('rehearsal.speed')) || 1; } catch {}
  const READ_LINE = 0.22; // new rows start this far down the replay pane, whatever their height
  function dwellMs() {
    const last = $('rows').lastElementChild;
    const chars = last ? last.textContent.trim().length : 0;
    return Math.round(Math.min(9000, 900 + chars * 17) / speed);
  }
  let typeTimer = null;
  let typingState = null; // { kind: 'shell'|'prompt', text: string, shown: number, pressingEnter: boolean }
  let filter = null;
  let reviewState = { version: 1, paths: {} };
  // Hash of the sim file this page runs (live only).
  let simSha256 = window.__REHEARSAL_SIM_SHA256__ || null;

  // Applies a server snapshot ({ ok, simSource, simSha256, review, updatedAt }) of the sim file.
  function applySim(payload) {
    if (payload.review) reviewState = payload.review;
    if (!payload.ok) {
      $('reloadError').textContent = `Live reload paused — sim error: ${payload.error}`;
      $('reloadError').hidden = false;
      return;
    }
    try {
      new Function(payload.simSource)();
      def = S.sim;
      simSha256 = payload.simSha256 || null;
      $('reloadError').hidden = true;
      $('liveBadge').textContent = `updated ${new Date(payload.updatedAt).toLocaleTimeString()}`;
      initModel(true);
    } catch (err) {
      $('reloadError').textContent = `Live reload error: ${err.message}`;
      $('reloadError').hidden = false;
    }
  }

  const storageKey = () => `rehearsal-review:${def.name || 'sim'}`;
  const loadLocalReview = () => {
    try {
      const raw = localStorage.getItem(storageKey());
      return raw ? JSON.parse(raw) : { version: 1, paths: {} };
    } catch {
      return { version: 1, paths: {} };
    }
  };
  const saveLocalReview = () => {
    try { localStorage.setItem(storageKey(), JSON.stringify(reviewState)); } catch {}
  };

  const leafOf = (n) => {
    let l = n;
    while (!l.leaf) l = ns.find((x) => x.parent === l);
    return l;
  };

  const gotoTargetOf = (n) => {
    if (!n || !n.leaf || !n.own || n.own.length !== 1 || n.own[0].kind !== 'goto') return null;
    const tgt = n.own[0].target;
    return ns.find((x) => x.title === tgt || x.id === tgt || x.pathKey === tgt) || null;
  };

  // Stamps: checks of approved scenes whose cited requirement was reworded since the approval.
  let staleMemo = { review: null, A: null, list: [] };
  const staleList = () => {
    if (staleMemo.review !== reviewState || staleMemo.A !== A) staleMemo = { review: reviewState, A, list: A ? S.staleChecks(def, reviewState, A) : [] };
    return staleMemo.list;
  };
  const staleOf = (n) => staleList().filter((x) => x.node === n.id);

  const reviewStatusOf = (n) => {
    if (!n) return null;
    const rec = (reviewState.paths || {})[n.pathKey];
    if (!rec) {
      const target = gotoTargetOf(n);
      if (target && target !== n) return reviewStatusOf(target);
      return 'unreviewed';
    }
    if (rec.status === 'approved') return rec.traceHash !== A.hashes[n.id] ? 'changed' : staleOf(n).length ? 'needs_review' : 'approved';
    if (rec.status === 'needs_change') return rec.traceHash === A.hashes[n.id] ? 'needs_change' : 'updated';
    return rec.status || 'unreviewed';
  };

  // Feedback the reviewer accepted (#11277): the note (and answer) stay as dimmed history under the step.
  function resolvedBanner(ownerScene, ev) {
    const rec = ownerScene && (reviewState.paths || {})[ownerScene.pathKey];
    const list = rec && Array.isArray(rec.resolved) ? rec.resolved.filter((r) => r && r.stepRef && r.stepRef.step === ev.step && r.stepRef.type === ev.type) : [];
    return list.map((r) => `<div class="row-flag-note is-resolved" data-resolved="${esc(r.kind || '')}"><div class="qa-body"><div><strong>${r.kind === 'question' ? 'Question' : 'Flagged'}:</strong> <span>${esc(r.note || '')}</span></div>${r.answer ? `<div><strong>Answer:</strong> <span>${esc(r.answer)}</span></div>` : ''}</div><span class="note-actions">✓ accepted ${esc(String(r.at || '').slice(0, 16).replace('T', ' '))}</span></div>`).join('');
  }

  // Where runs by a real agent first left the script. They are the agent's, kept apart from the reviewer's own
  // feedback: they never change a scene's status and never stop an approval.
  let findings = [];
  const justCleared = new Set(); // cleared while this page is open: still shown, so it can be undone
  // What has to change. attr(verdict) makes a button's data attributes; '' takes a verdict back.
  const FIXES = {
    script: ['The script', 'It expects the wrong thing; what the agent did was reasonable'],
    design: ['The tool design', 'The script is right, but the tools, hooks or skill did not lead the agent there'],
    fixtures: ['The fixtures', 'The files or set-up around the agent did not match the script'],
  };
  // What the script expected beside what the agent did: the result of a run, in Replay and on the Test tab.
  function outcomeHTML(f) {
    return `<dl class="outcome"><div><dt>Expected</dt><dd>${esc(f.expected)}</dd></div><div class="got"><dt>What happened</dt><dd>${esc(f.actual)}</dd></div></dl>`;
  }
  // What the owner said to fix counts as fixed once the scene has changed since, as with a flag on a step.
  function isFixed(f) {
    const scene = findingScene(f);
    return Boolean(FIXES[f.verdict] && scene && (f.verdictHash || f.traceHash) !== A.hashes[scene.id]);
  }
  function verdictHTML(f, attr) {
    const button = (v, label, title) => `<button type="button" class="scene-btn" ${attr(v)} title="${title}">${label}</button>`;
    if (f.verdict === 'cleared') return `<span>Cleared</span>${button('', 'Undo', 'Bring it back')}`;
    if (f.verdict) {
      const fixed = isFixed(f);
      return `<div class="to-fix ${fixed ? 'is-fixed' : ''}"><span class="note-text"><strong${fixed ? ' title="The scene has changed since you said this. Run the test again to check it."' : ''}>${fixed ? '✓ Fixed' : 'Flagged'}, ${FIXES[f.verdict][0].toLowerCase()}${f.verdictNote ? ':' : ''}</strong> ${esc(f.verdictNote || '')}</span>${button(f.verdict, 'Edit', 'Change what is wrong')}${button('', 'Undo', 'Take this back')}${button('cleared', 'Clear', 'Take this off the page')}</div>`;
    }
    return `<span>What needs fixing?</span>${Object.entries(FIXES).map(([v, [label, title]]) => button(v, label, title)).join('')}${button('cleared', 'Clear', 'Nothing: take this off the page')}`;
  }
  // Choosing what to fix asks what is wrong with it; taking a verdict back or clearing does not.
  function chooseVerdict(ids, verdict) {
    if (!FIXES[verdict]) { judgeFinding(ids, verdict); return; }
    const f = findings.find((x) => ids.split(' ').includes(x.id));
    $('fixTitle').textContent = `What is wrong with ${FIXES[verdict][0].toLowerCase()}?`;
    $('fixText').value = (f && f.verdictNote) || '';
    $('fixBox').dataset.ids = ids;
    $('fixBox').dataset.verdict = verdict;
    fixSays('');
    $('fixBox').showModal();
  }
  function fixSays(text) {
    $('fixSays').textContent = text;
    $('fixSays').hidden = !text;
  }
  // The box closes only once the words are saved, so a save that fails never loses them.
  $('fixBox').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { ids, verdict } = $('fixBox').dataset;
    $('fixSave').disabled = true;
    const problem = await judgeFinding(ids, verdict, $('fixText').value);
    $('fixSave').disabled = false;
    if (problem) fixSays(`Not saved: ${problem}`);
    else $('fixBox').close();
  });
  function showFindings(list) {
    findings = list;
    if ($('fixBox').open && !$('fixBox').dataset.ids.split(' ').some((id) => list.some((f) => f.id === id))) fixSays('This test has run again. What you write here is kept, with the run you were looking at.');
  }
  $('fixCancel').addEventListener('click', () => $('fixBox').close());
  $('fixText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.target.form.requestSubmit(); } });
  const isOpenFinding = (f) => !f.verdict;
  const findingScene = (f) => ns.find((n) => n.pathKey === f.scene);
  const findingsOn = (n) => (n ? findings.filter((f) => f.scene === n.pathKey && (f.verdict !== 'cleared' || justCleared.has(f.id))) : []);
  const findingsOf = (n) => findings.filter((f) => f.path === n.pathKey && isOpenFinding(f)); // runs of this path

  // Runs that left the script at the same place in the same way are one card: what was expected, what happened instead,
  // and each run's own words inside. A verdict on the card is given to all of them.
  function findingsHTML(list) {
    const groups = new Map();
    for (const f of list) {
      const key = JSON.stringify([f.path, f.step, f.type, f.message, f.title, f.expected, f.actual, f.verdict || null, f.verdictNote || null]);
      groups.set(key, [...(groups.get(key) || []), f]);
    }
    return [...groups.values()].map(findingHTML).join('');
  }
  function findingHTML(runs) {
    const [f] = runs;
    const ids = esc(runs.map((x) => x.id).join(' '));
    const verdict = verdictHTML(f, (v) => `data-judge="${ids}" data-verdict="${v}"`);
    if (f.verdict === 'cleared') {
      return `<div class="row-flag-note is-finding is-judged" data-finding="${ids}"><span class="note-actions">Agent run: ${verdict}</span></div>`;
    }
    const owner = findingScene(f);
    const path = ns.find((n) => n.pathKey === f.path);
    const judged = Boolean(f.verdict);
    const open = (x, label) => (isLive && x.test ? `<button type="button" class="scene-btn" data-open-test="${esc(`${x.test.scene}/${x.test.run}`)}">${label}</button>` : '');
    const one = (x) => {
      const d = x.distance;
      const facts = [
        [x.model, String(x.run || '').slice(0, 16).replace('T', ' '), `message ${x.message} of “${path ? path.title : x.path}”`, `by ${x.author}`].filter(Boolean).join(' · '),
        d && `${d.made} of ${d.scripted} scripted calls made${d.moved ? ` (${d.moved} in another place)` : ''} · ${d.missed} missed · ${d.extra} extra${d.extra ? `: ${d.repeats} to tools the script uses, ${d.unscripted} to tools it never uses` : ''}`,
        x.argsDiffer && `Other values than the script up to here: ${x.argsDiffer.join('; ')}`,
        x.hooksNotRun && `This agent did not get what these hooks add: ${x.hooksNotRun.join(', ')}`,
      ].filter(Boolean);
      return `<div class="finding-run">${facts.map((t) => `<div class="finding-meta">${esc(t)}</div>`).join('')}
        ${x.reply ? `<div class="finding-reply">${esc(x.reply)}</div>` : ''}${x.debrief ? `<div class="finding-meta">Asked afterwards, it said:</div><div class="finding-reply">${esc(x.debrief)}</div>` : ''}${runs.length > 1 ? open(x, 'Open this run →') : ''}</div>`;
    };
    return `<div class="row-flag-note is-finding ${judged ? 'is-judged' : ''}" data-finding="${ids}"><div class="qa-body">
      <div><span class="pill">${runs.length > 1 ? `${runs.length} agent runs left the script here` : 'An agent run left the script here'}</span></div>
      ${outcomeHTML(f)}
      ${owner && !isFixed(f) && f.traceHash !== A.hashes[owner.id] ? '<div class="finding-meta">This scene changed since the run</div>' : ''}
      <details><summary>${runs.length > 1 ? 'What each run said' : 'What the agent said'}</summary>${runs.map(one).join('')}</details>
    </div><span class="note-actions">${open(f, 'Open the test →')}${verdict}</span></div>`;
  }
  // What a scene needs around a real agent, as the test page and the replay both show it. built: which of them have
  // set-up code; only the live server knows that.
  function needsHTML({ specified, list }) {
    if (!specified) return '<div class="sub">Nobody has written what this scene needs yet.</div>';
    if (!list.length) return '<div class="sub">The spec says this scene needs nothing beyond the simulated tools.</div>';
    const groups = new Map();
    for (const n of list) {
      const key = n.own ? 'Only this scene' : n.from === null ? 'Shared, from the whole sim' : `Shared, from “${n.from}”`;
      groups.set(key, [...(groups.get(key) || []), n]);
    }
    return [...groups].map(([title, ns]) => `<h4>${esc(title)}</h4><ul>${ns.map((n) => `<li><code>${esc(n.name)}</code>${n.built === undefined ? '' : n.built ? ' <span class="fx yes">✓ built</span>' : ' <span class="fx no">to build</span>'}<div>${esc(n.text)}</div></li>`).join('')}</ul>`).join('');
  }

  const findingBanners = (ownerScene, ev) => findingsHTML(findingsOn(ownerScene).filter((f) => f.type === ev.type && placeOf(f) === ev.step));

  // The step a finding belongs on now. Its number is from the script as it was when the run left it, so an edit around that
  // step moves it: look for the same call or prompt in the scene. null: the script does not have it any more.
  let places = new Map(); // for one drawing of the page
  let placeEvents = null;
  function placeOf(f) {
    if (places.has(f.id)) return places.get(f.id);
    placeEvents = placeEvents || S.run(def, leaf.id, total(), undefined, runOpts()).events;
    const range = ranges().find((r) => r.n.pathKey === f.scene);
    const all = placeEvents.filter((e) => e.type === f.type && !e.actor && range && e.step >= range.from && e.step <= range.to);
    const call = (e) => `${e.tool}(${JSON.stringify(e.args)})`;
    // Runs from before findings said what the step is: a missed call is named in what the script expected.
    const named = !f.at && f.type === 'tool' && /^Calls ([^(]+\(.*\))( here)?$/.exec(f.expected || '');
    const what = f.at ? f.at.what : named ? named[1] : null;
    const same = what === null ? [] : all.filter((e) => (f.type === 'tool' ? call(e) : f.type === 'worker' ? `${e.worker} ${e.what}${e.what === 'call' ? ` ${call(e)}` : ''}` : e.text) === what);
    const there = all.find((e) => e.step === f.step);
    const unchanged = range && f.traceHash === A.hashes[range.n.id];
    const hit = (unchanged || what === null) && there ? there : same[f.at ? Math.min(f.at.nth, same.length - 1) : 0];
    places.set(f.id, hit ? hit.step : null);
    return places.get(f.id);
  }

  // One whose step is no longer on the path shows under its scene's title, so none is ever invisible.
  function strayFindingsHTML(n) {
    const mine = findingsOn(n);
    if (!mine.length) return '';
    return findingsHTML(mine.filter((f) => placeOf(f) === null));
  }

  // ids: one run's finding, or several with a space between.
  async function judgeFinding(ids, verdict, note = '') {
    // Before the save: the server tells every page, this one included, before it answers.
    const all = ids.split(' ');
    for (const f of findings.filter((x) => all.includes(x.id))) foldChoice.set(f.scene, false); // stay open, so the verdict can be taken back
    if (verdict === 'cleared') all.forEach((id) => justCleared.add(id));
    try {
      const scene = findingScene(findings.find((x) => all.includes(x.id)) || {});
      const hash = scene ? A.hashes[scene.id] : undefined; // the script as it is now, to tell when it has been changed
      const res = await fetch('/api/findings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: all, verdict: verdict || null, note, hash }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      showFindings(body);
      $('reloadError').hidden = true;
      render(false);
      if (window.rehearsalTests) window.rehearsalTests.redraw();
      return '';
    } catch (err) {
      $('reloadError').textContent = `Could not save the verdict: ${err.message}`;
      $('reloadError').hidden = false;
      return err.message;
    }
  }

  function populateHeader() {
    $('simName').textContent = def.name;
    $('simName').title = def.name;
    const sel = $('harnessSelect');
    sel.innerHTML = Object.entries(S.harnesses)
      .map(([id, h]) => `<option value="${esc(id)}" ${id === harnessId ? 'selected' : ''}>${esc(h.label)}</option>`)
      .join('');
    const h = S.harnesses[harnessId];
    const cur = selection();
    $('modeSelect').innerHTML = (h.modes || ['interactive']).map((m) => `<option value="${esc(m)}" ${m === cur.mode ? 'selected' : ''}>${esc(m)}</option>`).join('');
    renderApi();
  }

  // The pages drawn from the sim's MCP server as data (AgentSim.apiSpec, engine.js).
  function renderApi() {
    const spec = S.apiSpec(def, runOpts());
    renderTools(spec);
    renderRestApi(spec);
    renderProtocol(spec);
  }

  function renderProtocol(spec) {
    const el = $('viewProtocol');
    const p = spec && spec.protocol;
    if (!el || !p) return;
    const hasLegacy = p.legacy.length > 0;
    const eraLabel = !p.declared
      ? 'No wire protocol declared'
      : p.era === 'modern'
        ? `Current · MCP ${p.versions.join(', ')}`
        : p.era === 'dual'
          ? `Dual-era · MCP ${p.versions.join(', ')}`
          : `Legacy · MCP ${p.versions.join(', ')}`;
    const eraCls = !p.declared ? 'muted' : hasLegacy ? 'legacy' : 'current';
    const policyLabel = p.allowLegacy ? 'allowLegacy: true' : `Target: MCP ${p.target}`;
    const summary = !p.declared
      ? `This simulation models tools and hooks without a wire protocol layer (def.mcp). Add def.mcp to model MCP ${p.target}.`
      : hasLegacy
        ? `Models ${p.current.length} current standard${p.current.length === 1 ? '' : 's'} alongside ${p.legacy.length} legacy or deprecated item${p.legacy.length === 1 ? '' : 's'}.`
        : `Targets MCP ${p.target} with ${p.current.length} current standard${p.current.length === 1 ? '' : 's'} and no legacy or deprecated items in use.`;
    const activeChips = Object.entries(spec.capabilities || {}).filter(([, v]) => v).map(([k]) => `<span class="chip">${esc(k)}</span>`).join('');
    const specLink = (x) => (x.url
      ? `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer"><code>${esc(x.standard)}</code></a>`
      : `<code>${esc(x.standard)}</code>`);
    const currentRows = p.current.length
      ? `<table class="proto-table"><thead><tr><th>Standard</th><th>Spec / ID</th><th>Version</th><th>Modelled in sim</th></tr></thead><tbody>${p.current.map((x) => `<tr><td><strong>${esc(x.name)}</strong></td><td>${specLink(x)}</td><td><span class="proto-badge current">${esc(x.version)}</span></td><td><code>${esc(x.detail)}</code></td></tr>`).join('')}</tbody></table>`
      : '<div class="proto-empty">No current standards declared in this sim.</div>';
    const legacyRows = p.legacy.length
      ? `<table class="proto-table"><thead><tr><th>Standard</th><th>Spec / ID</th><th>Version</th><th>Status</th></tr></thead><tbody>${p.legacy.map((x) => `<tr><td><strong>${esc(x.name)}</strong></td><td>${specLink(x)}</td><td><span class="proto-badge ${x.status === 'removed' ? 'removed' : 'legacy'}">${esc(x.version)}</span></td><td class="sub">${esc(x.detail)}</td></tr>`).join('')}</tbody></table>`
      : '<div class="proto-empty">None — this sim uses only current standards.</div>';
    const statusCls = (s) => (s === 'yes' ? 'current' : s === 'partial' ? 'legacy' : s === 'no' ? 'removed' : 'muted');
    const harnessHeaders = (p.harnessFeatureLabels || []).map((l) => `<th>${esc(l)}</th>`).join('');
    const harnessRows = (p.harnesses || []).length
      ? `<table class="proto-table"><thead><tr><th>Harness</th><th>Launch / surfaces</th><th>Tool naming</th>${harnessHeaders}</tr></thead><tbody>${p.harnesses.map((h) => {
          const launchTxt = [h.launch.interactive, h.launch.headless].filter(Boolean).join(' · ');
          const cells = h.features.map((f) => {
            const pill = `<span class="proto-badge ${statusCls(f.status)}"${f.note ? ` title="${esc(f.note)}"` : ''}>${esc(f.status)}</span>`;
            return `<td>${f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${pill}</a>` : pill}</td>`;
          }).join('');
          return `<tr><td><strong>${esc(h.label)}</strong></td><td><code>${esc(launchTxt)}</code><div class="sub">${esc((h.surfaces || []).join(', '))}</div></td><td><code>${esc(h.toolNameExample)}</code></td>${cells}</tr>`;
        }).join('')}</tbody></table>`
      : '<div class="proto-empty">No harnesses registered.</div>';
    const unsupportedRows = `<table class="proto-table"><thead><tr><th>Standard</th><th>Spec / ID</th><th>Version</th><th>Simulator status</th></tr></thead><tbody>${p.unsupported.map((x) => `<tr><td><strong>${esc(x.name)}</strong></td><td>${specLink(x)}</td><td><span class="proto-badge unsupported">${esc(x.version)}</span></td><td class="sub">${esc(x.detail)}</td></tr>`).join('')}</tbody></table>`;
    el.innerHTML = `<section class="proto-hero ${hasLegacy ? '' : 'good'}"><div class="proto-hero-top"><span class="proto-badge ${eraCls}" data-proto-era>${esc(eraLabel)}</span><span class="proto-badge muted">${esc(policyLabel)}</span><span class="sub">Simulator target: MCP ${esc(p.target)}</span></div><p>${esc(summary)}</p>${activeChips ? `<div class="proto-meta">${activeChips}</div>` : ''}</section>`
      + `<section class="proto-sec"><h2>Current standards in this sim (${p.current.length})</h2><div class="proto-card" data-proto-current>${currentRows}</div></section>`
      + `<section class="proto-sec"><h2>Legacy standards in this sim (${p.legacy.length})</h2><div class="proto-card" data-proto-legacy>${legacyRows}</div></section>`
      + `<section class="proto-sec"><h2>Simulated harness features (${(p.harnesses || []).length} harnesses)</h2><div class="proto-card" data-proto-harnesses>${harnessRows}</div></section>`
      + `<section class="proto-sec"><h2>Not supported by simulator (${p.unsupported.length})</h2><div class="proto-card" data-proto-unsupported>${unsupportedRows}</div></section>`;
  }

  let latestSpec = null;
  let selectedCatalog = null;
  let toolsQuery = '';
  let toolsSort = 'alpha';
  let selectedApi = null;
  let apiQuery = '';
  let apiSort = 'alpha';

  const sortIconSvg = (dir) => (dir === 'alpha-desc'
    ? '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h10M3 8h7M3 12h4"/><path d="M12 13V7m0 0-2 2m2-2 2 2"/></svg>'
    : '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h4M3 8h7M3 12h10"/><path d="M12 3v6m0 0-2-2m2 2 2-2"/></svg>');
  const copyIconSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1"/></svg>';
  const copiedIconSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';

  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return; } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
  }

  function updateToolsSortButton() {
    const btn = $('toolsSort');
    if (!btn) return;
    const desc = toolsSort === 'alpha-desc';
    btn.dataset.sort = toolsSort;
    btn.title = desc ? 'Sorted Z → A (click for A → Z)' : 'Sorted A → Z (click for Z → A)';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = sortIconSvg(toolsSort);
  }

  function sortCatalogItems(items) {
    if (toolsSort === 'alpha-desc') return [...items].sort((a, b) => b.name.localeCompare(a.name));
    return [...items].sort((a, b) => a.name.localeCompare(b.name));
  }

  function renderToolsList(spec) {
    const lists = $('viewTools').querySelector('.tools-lists');
    if (!lists) return;
    const q = toolsQuery.trim().toLowerCase();
    const allTools = spec.tools || [];
    const allSkills = spec.skills || [];
    const matchTool = (t) => !q || `${t.name} ${t.qualifiedName || ''} ${t.doc || ''}`.toLowerCase().includes(q);
    const matchSkill = (k) => !q || `${k.name} ${k.slashName || ''} ${k.summary || ''}`.toLowerCase().includes(q);
    const tools = sortCatalogItems(allTools.filter(matchTool));
    const skills = sortCatalogItems(allSkills.filter(matchSkill));
    const countLabel = (shown, total) => (q ? `${shown}/${total}` : `${total}`);
    const toolList = tools.length
      ? `<ul>${tools.map((t) => `<li><button type="button" class="tools-entry" data-catalog-kind="tool" data-catalog-name="${esc(t.name)}" aria-pressed="${String(!!selectedCatalog && selectedCatalog.kind === 'tool' && selectedCatalog.name === t.name)}"><code>${esc(t.name)}</code>${t.doc ? `<span class="tools-desc">${esc(t.doc)}</span>` : ''}</button></li>`).join('')}</ul>`
      : `<div class="tools-empty">${q ? 'No matching tools' : 'None'}</div>`;
    const skillList = skills.length
      ? `<ul>${skills.map((k) => `<li><button type="button" class="tools-entry" data-catalog-kind="skill" data-catalog-name="${esc(k.name)}" aria-pressed="${String(!!selectedCatalog && selectedCatalog.kind === 'skill' && selectedCatalog.name === k.name)}"><code>${esc(k.name)}</code>${k.summary ? `<span class="tools-desc">${esc(k.summary)}</span>` : ''}</button></li>`).join('')}</ul>`
      : `<div class="tools-empty">${q ? 'No matching skills' : 'None'}</div>`;
    lists.innerHTML = `<h2>Tools (${countLabel(tools.length, allTools.length)})</h2>${toolList}<h2>Skills (${countLabel(skills.length, allSkills.length)})</h2>${skillList}`;
  }

  function formatSamplePayload(val) {
    if (typeof val === 'string') return colorPayload(val);
    return colorPayload(JSON.stringify(val));
  }

  function renderToolsDetail(spec) {
    const detail = $('viewTools').querySelector('.tools-detail');
    if (!detail) return;
    const tools = spec.tools || [];
    const skills = spec.skills || [];
    let item = null;
    if (selectedCatalog) {
      item = selectedCatalog.kind === 'tool'
        ? tools.find((t) => t.name === selectedCatalog.name)
        : skills.find((k) => k.name === selectedCatalog.name);
    }
    if (!item) {
      if (tools.length) {
        selectedCatalog = { kind: 'tool', name: tools[0].name };
        item = tools[0];
      } else if (skills.length) {
        selectedCatalog = { kind: 'skill', name: skills[0].name };
        item = skills[0];
      }
    }
    for (const btn of $('viewTools').querySelectorAll('[data-catalog-kind]')) {
      const pressed = !!selectedCatalog && btn.dataset.catalogKind === selectedCatalog.kind && btn.dataset.catalogName === selectedCatalog.name;
      btn.setAttribute('aria-pressed', String(pressed));
    }
    if (!item) {
      detail.innerHTML = '<div class="tools-empty">No tools or skills defined in this simulation.</div>';
      return;
    }
    if (selectedCatalog.kind === 'tool') {
      const t = item;
      const defText = `${t.qualifiedName}${t.async ? ' [async task]' : ''}\n  ${t.doc}\n  input e.g. ${JSON.stringify(t.example)}`;
      const hasSample = Object.prototype.hasOwnProperty.call(t, 'sampleResult');
      const outputSource = hasSample && t.sampleScene ? `from "${t.sampleScene.title}"` : 'not exercised';
      detail.innerHTML = `<div class="tools-title"><span class="tools-name" data-tools-name>${esc(t.name)}</span><button type="button" class="tools-copy" data-copy-name="${esc(t.name)}" title="Copy ${esc(t.name)}" aria-label="Copy ${esc(t.name)}">${copyIconSvg}</button><span class="chip" data-tools-kind>${t.async ? 'Async tool' : 'Tool'}</span>${t.unlisted ? '<span class="chip">unlisted</span>' : ''}</div>`
        + `<h3>Agent definition</h3><pre data-tools-exposure>${esc(defText)}</pre>`
        + (t.unlisted ? '<div class="sub">Unlisted — callable via tools/call, omitted from tools/list.</div>' : '')
        + `<div class="tools-payloads">`
        + `<div class="tools-payload-col"><div class="tools-payload-head"><h3>Canonical input</h3><span class="tools-source">tool example</span></div><pre data-tools-input>${colorPayload(JSON.stringify(t.example || {}))}</pre></div>`
        + `<div class="tools-payload-col"><div class="tools-payload-head"><h3>Canonical output</h3><span class="tools-source" data-tools-output-source>${esc(outputSource)}</span></div>${hasSample ? `<pre data-tools-output>${formatSamplePayload(t.sampleResult)}</pre>` : '<div class="tools-empty" data-tools-output>Not exercised in any scene.</div>'}</div>`
        + `</div>`;
    } else {
      const k = item;
      const catalogEntry = k.unlisted
        ? '(unlisted — omitted from startup catalog)'
        : `${k.slashName} — ${k.summary}`;
      const frontmatter = `name: ${k.name}\ndescription: ${JSON.stringify(k.summary)}`;
      detail.innerHTML = `<div class="tools-title"><span class="tools-name" data-tools-name>${esc(k.name)}</span><button type="button" class="tools-copy" data-copy-name="${esc(k.name)}" title="Copy ${esc(k.name)}" aria-label="Copy ${esc(k.name)}">${copyIconSvg}</button><span class="chip" data-tools-kind>Skill</span>${k.unlisted ? '<span class="chip">unlisted</span>' : ''}</div>`
        + (k.unsupportedHarnesses.length ? `<div class="warn" data-skill-warn="${esc(k.name)}">Not supported on: ${k.unsupportedHarnesses.map((x) => esc(x.label)).join(', ')}</div>` : '')
        + `<h3>Agent catalog entry</h3><pre data-tools-exposure>${esc(catalogEntry)}</pre>`
        + `<h3>Frontmatter</h3><pre data-tools-frontmatter>${esc(frontmatter)}</pre>`
        + `<h3>Loaded body (SKILL.md)</h3><pre data-tools-body>${esc(k.body || '(empty)')}</pre>`;
    }
  }

  function renderTools(spec) {
    latestSpec = spec;
    const el = $('viewTools');
    if (!el) return;
    if (!el.querySelector('.tools-lists')) {
      el.innerHTML = `<aside class="tools-index" aria-label="Tool and skill index">`
        + `<div class="tools-controls">`
        + `<input id="toolsSearch" type="search" placeholder="Search tools and skills" aria-label="Search tools and skills" autocomplete="off">`
        + `<button type="button" id="toolsSort" data-sort="alpha"></button>`
        + `</div><div class="tools-lists"></div></aside>`
        + `<section class="tools-detail" aria-label="Selected tool or skill" aria-live="polite"></section>`;
    }
    const search = $('toolsSearch');
    if (search && search.value !== toolsQuery) search.value = toolsQuery;
    updateToolsSortButton();
    renderToolsList(spec);
    renderToolsDetail(spec);
  }

  function httpMethodClass(method) {
    const m = String(method || '').toLowerCase();
    if (m === 'get' || m === 'post' || m === 'put' || m === 'patch' || m === 'delete') return `http-${m}`;
    return 'http-other';
  }

  function updateApiSortButton() {
    const btn = $('apiSort');
    if (!btn) return;
    const desc = apiSort === 'alpha-desc';
    btn.dataset.sort = apiSort;
    btn.title = desc ? 'Sorted Z → A (click for A → Z)' : 'Sorted A → Z (click for Z → A)';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = sortIconSvg(apiSort);
  }

  function sortApiItems(items) {
    const key = (r) => `${r.path} ${r.method}`;
    if (apiSort === 'alpha-desc') return [...items].sort((a, b) => key(b).localeCompare(key(a)));
    return [...items].sort((a, b) => key(a).localeCompare(key(b)));
  }

  function renderRestApiList(spec) {
    const lists = $('viewApi').querySelector('.tools-lists');
    if (!lists) return;
    const q = apiQuery.trim().toLowerCase();
    const all = spec.rest || [];
    const match = (r) => !q || `${r.method} ${r.path} ${r.doc || ''} ${r.tool || ''} ${r.stream || ''} ${r.auth || ''} ${(r.events || []).join(' ')} ${(r.implements || []).join(' ')}`.toLowerCase().includes(q);
    const items = sortApiItems(all.filter(match));
    const countLabel = q ? `${items.length}/${all.length}` : `${all.length}`;
    const listHtml = items.length
      ? `<ul>${items.map((r) => `<li><button type="button" class="tools-entry" data-api-endpoint="${esc(r.endpoint)}" aria-pressed="${String(selectedApi === r.endpoint)}"><span class="http-method ${httpMethodClass(r.method)}">${esc(r.method)}</span><code>${esc(r.path)}</code>${r.doc ? `<span class="tools-desc">${esc(r.doc)}</span>` : ''}</button></li>`).join('')}</ul>`
      : `<div class="tools-empty">${q ? 'No matching endpoints' : 'None'}</div>`;
    lists.innerHTML = `<h2>REST Endpoints (${countLabel})</h2>${listHtml}`;
  }

  function renderRestApiDetail(spec) {
    const detail = $('viewApi').querySelector('.tools-detail');
    if (!detail) return;
    const items = spec.rest || [];
    let item = selectedApi ? items.find((r) => r.endpoint === selectedApi) : null;
    if (!item && items.length) {
      selectedApi = items[0].endpoint;
      item = items[0];
    }
    for (const btn of $('viewApi').querySelectorAll('[data-api-endpoint]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.apiEndpoint === selectedApi));
    }
    if (!item) {
      detail.innerHTML = '<div class="tools-empty">No REST API endpoints defined in this simulation.</div>';
      return;
    }
    const hasSample = Object.prototype.hasOwnProperty.call(item, 'sampleResult');
    const hasDeclResponse = Object.prototype.hasOwnProperty.call(item, 'response');
    const outVal = hasSample ? item.sampleResult : item.response;
    const outputSource = hasSample && item.sampleScene
      ? `from "${item.sampleScene.title}"`
      : hasDeclResponse ? 'declarative example' : 'not exercised';
    const reqChips = (item.implements || []).map((id) => `<span class="chip">${esc(id)}</span>`).join('');
    const parityChip = item.tool
      ? `<button type="button" class="chip" data-api-jump-tool="${esc(item.tool)}" title="Open MCP tool ${esc(item.tool)}">MCP: ${esc(item.tool)}</button>`
      : '';
    const streamChip = item.stream
      ? `<span class="proto-badge current" data-api-stream>${esc(item.stream)} stream</span>`
      : '';
    const errChips = (item.errors || []).length
      ? `<h3>Error responses</h3><div class="proto-meta" style="margin-top:6px">${item.errors.map((c) => `<span class="proto-badge removed">${esc(c)}</span>`).join('')}</div>`
      : '';
    const eventDocs = Object.fromEntries((spec.events || []).map((e) => [e.name, e.doc]));
    const streamEventsHtml = (item.events || []).length
      ? `<h3>Streamed events</h3><ul style="margin:6px 0 0;padding-left:18px">${item.events.map((evName) => `<li><code>${esc(evName)}</code>${eventDocs[evName] ? ` — <span class="sub">${esc(eventDocs[evName])}</span>` : ''}</li>`).join('')}</ul>`
      : '';
    const webhooksHtml = (item.webhooks || []).length
      ? `<h3>Webhooks / callbacks</h3>${item.webhooks.map((w) => `<div style="margin-top:8px"><span class="http-method ${httpMethodClass(w.method)}">${esc(w.method)}</span><code>${esc(w.event)}</code>${w.param ? ` <span class="chip">via ${esc(w.param)}</span>` : ''}${w.doc ? `<div class="sub" style="margin-top:3px">${esc(w.doc)}</div>` : ''}${w.example !== undefined ? `<pre>${colorPayload(JSON.stringify(w.example))}</pre>` : ''}</div>`).join('')}`
      : '';
    const sceneLinks = (item.scenes || []).length
      ? `<h3>Exercised in scenes</h3><div class="proto-meta" style="margin-top:6px">${item.scenes.map((sc) => `<button type="button" class="chip" data-api-jump-scene="${esc(sc.id)}">${esc(sc.title)}</button>`).join('')}</div>`
      : '';
    detail.innerHTML = `<div class="tools-title"><span class="http-method ${httpMethodClass(item.method)}">${esc(item.method)}</span><span class="tools-name" data-api-path>${esc(item.path)}</span><button type="button" class="tools-copy" data-copy-name="${esc(item.endpoint)}" title="Copy ${esc(item.endpoint)}" aria-label="Copy ${esc(item.endpoint)}">${copyIconSvg}</button><span class="chip" data-api-status>${esc(item.status)}</span>${streamChip}${item.auth ? `<span class="chip" data-api-auth>auth: ${esc(item.auth)}</span>` : ''}${parityChip}${reqChips}</div>`
      + (item.doc ? `<p style="margin:10px 0 0;color:var(--fg)">${esc(item.doc)}</p>` : '')
      + errChips
      + streamEventsHtml
      + webhooksHtml
      + `<div class="tools-payloads">`
      + `<div class="tools-payload-col"><div class="tools-payload-head"><h3>Canonical request</h3><span class="tools-source">endpoint example</span></div><pre data-api-input>${colorPayload(JSON.stringify(item.example || {}))}</pre></div>`
      + `<div class="tools-payload-col"><div class="tools-payload-head"><h3>Canonical response</h3><span class="tools-source" data-api-output-source>${esc(outputSource)}</span></div>${(hasSample || hasDeclResponse) ? `<pre data-api-output>${formatSamplePayload(outVal)}</pre>` : '<div class="tools-empty" data-api-output>Not exercised in any scene.</div>'}</div>`
      + `</div>`
      + sceneLinks;
  }

  function renderRestApi(spec) {
    const hasRest = Boolean(spec && spec.rest && spec.rest.length);
    const tab = $('tabApi');
    if (tab) tab.hidden = !hasRest;
    const el = $('viewApi');
    if (!el) return;
    if (!hasRest) {
      el.innerHTML = '';
      return;
    }
    if (!el.querySelector('.tools-lists')) {
      el.innerHTML = `<aside class="tools-index" aria-label="REST API endpoint index">`
        + `<div class="tools-controls">`
        + `<input id="apiSearch" type="search" placeholder="Search REST endpoints" aria-label="Search REST endpoints" autocomplete="off">`
        + `<button type="button" id="apiSort" data-sort="alpha"></button>`
        + `</div><div class="tools-lists"></div></aside>`
        + `<section class="tools-detail" aria-label="Selected REST endpoint" aria-live="polite"></section>`;
    }
    const search = $('apiSearch');
    if (search && search.value !== apiQuery) search.value = apiQuery;
    updateApiSortButton();
    renderRestApiList(spec);
    renderRestApiDetail(spec);
  }

  // Each MRTR round's input request as the user meets it (the mrtr step and an input_required
  // prompts/get): an elicitation form or link, a sampling approval; roots/list the client answers
  // on its own (shown dim).
  function mrtrRoundLines(ev, def) {
    const lines = [];
    for (const rd of ev.rounds) {
      if (rd.resultType !== 'input_required') continue;
      for (const [k, rq] of Object.entries(rd.inputRequests || {})) {
        const p = (rq && rq.params) || {};
        const a = rd.answers && rd.answers[k];
        const left = rd.answers && !(k in rd.answers);
        if (rq.method === 'elicitation/create') {
          const host = (/^https?:\/\/([^\/?#\s]+)/i.exec(p.url || '') || [])[1] || p.url;
          const fields = p.mode === 'url'
            ? `Open ${esc(host)}?`
            : Object.entries((p.requestedSchema || {}).properties || {}).map(([f, d]) => `  ${esc(d.title || f)}: ${a && a.content && a.content[f] !== undefined ? esc(String(a.content[f])) : '<span class="t-dim">(empty)</span>'}`).join('<br>');
          lines.push(`⎿ ${esc(def.server)} asks (${esc(p.mode || 'form')} elicitation): ${esc(p.message || '')}<br>${fields}<br>User: ${left ? '<span class="t-dim">(not answered)</span>' : esc(a ? a.action : '')}`);
        } else if (rq.method === 'sampling/createMessage') {
          lines.push(`⎿ ${esc(def.server)} asks to use your model (sampling)${left ? ' <span class="t-dim">(not answered)</span>' : a && a.model ? ` · answered by ${esc(a.model)}` : ''}`);
        } else if (rq.method === 'roots/list') {
          lines.push(`<span class="t-dim">⎿ client shares its roots with ${esc(def.server)}${left ? ' (not sent)' : ''}</span>`);
        }
      }
      if (!rd.answers && ev.stopped && rd === ev.rounds[ev.rounds.length - 1]) lines.push('<span class="t-dim">⎿ (no answer: the client stops)</span>');
    }
    return lines;
  }

  const inlineArgs = (a) => Object.entries(a || {}).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ');
  const reqText = (id) => { const r = (def.requirements || {})[id]; return (r && typeof r === 'object' ? r.text : r) || ''; };
  const chips = (ids) => (ids || []).map((id) => `<button type="button" class="req" data-req="${esc(id)}" title="${esc(`Requirement ${id}${reqText(id) ? `: ${reqText(id)}` : ''}\nClick to highlight the steps tied to it`)}">${esc(id)}</button>`).join('');
  const fmtNote = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

  function terminalPreview(text) {
    const source = String(text);
    const preview = source.slice(0, 200).split('\n').slice(0, 3).join('\n');
    return esc(preview) + (preview.length < source.length ? '…' : '');
  }

  const KIND = {
    tools: 'on load',
    session: 'launch',
    user: 'prompt',
    tool: 'tool call',
    removed: 'removed request',
    say: 'reply',
    'turn-end': 'turn ends',
    'event-sub': 'mcp event sub',
    push: 'mcp event',
    watch: 'background watcher',
    'events-list': 'events/list',
    'events-poll': 'events/poll',
    'events-stream': 'events/stream',
    skill: 'skill loaded',
    'task-complete': 'task done',
    'task-progress': 'task progress',
    'task-input': 'task asks',
    'task-failed': 'task failed',
    'task-cancel': 'task stopped',
    elicit: 'elicitation',
    mrtr: 'multi round-trip',
    app: 'mcp app',
    connect: 'mcp connect',
    'resources-list': 'resource picker',
    'prompts-list': 'prompt menu',
    resource: 'resource read',
    'resource-watch': 'mcp listen',
    'resource-notify': 'mcp notification',
    prompt: 'mcp prompt',
    completion: 'mcp completion',
    listen: 'mcp listen',
    'list-changed': 'mcp notification',
    'listen-end': 'mcp listen end',
    transport: 'mcp transport',
    auth: 'mcp authorization',
    'skills-list': 'skills/list',
    'skills-get': 'skills/get',
    'skill-file': 'skill file read',
    'skill-dir': 'skill directory read',
    'skill-approval': 'skill approval',
    'skill-edit': 'server change',
  };

  // extras: only what the terminal adds to the call and result the agent sees (progress, a question to the user, an app).
  function userCell(ev, extras = false) {
    switch (ev.type) {
      case 'session':
        return `<div class="t-prompt">$ ${esc(ev.launch || S.launchCommand(harnessId, selection(), ev.env))}</div><div class="t-banner">${bannerHTML(ev.banner || S.bannerOf(harnessId))}  session ${esc(ev.session)}</div>`;
      case 'hook':
        return ev.user ? `<div class="t-hook">⎿ ${esc(ev.event)}${ev.async ? ' (async)' : ''} hook: ${esc(ev.user)}</div>` : '';
      case 'user':
        return `<div class="t-prompt">&gt; ${esc(ev.text)}</div>`;
      case 'tool': {
        const pr = ev.progress;
        const logs = ev.logging ? ev.logging.messages.filter((l) => l.delivered).map((l) => `<div class="t-dim">⎿ [${esc(l.level)}${l.logger !== undefined ? ` ${esc(l.logger)}` : ''}] ${esc(typeof l.data === 'string' ? l.data : JSON.stringify(l.data))}</div>`).join('') : '';
        const lines = logs + (pr ? pr.notifications.map((n) => `<div class="t-dim">⎿ ${esc(n.message || 'progress')} ${esc(n.progress)}${n.total !== undefined ? `/${esc(n.total)}` : ''}</div>`).join('') : '');
        const cx = ev.cancel ? `<div class="t-hook">⎿ Interrupted${ev.cancel.by === 'user' ? ' by the user' : ' (client)'}${ev.cancel.reason ? `: ${esc(ev.cancel.reason)}` : ''}</div>` : '';
        if (extras) return lines + cx;
        return `<div><span class="t-dot">●</span> ${esc(def.server)} - ${esc(ev.tool)} (MCP)(${esc(inlineArgs(ev.args))})${ev.asyncTask ? ' <span class="t-dim">[background task]</span>' : ''}</div>${lines}${cx}<div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>`;
      }
      case 'skill':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>`
          : ev.loaded === false ? `<div class="t-err">⎿ Skill /${esc(def.server)}:${esc(ev.skill)} not loaded${ev.approval === 'revoked' ? ' (approval revoked)' : ''}</div>`
            : `<div class="t-hook">⎿ Loaded skill /${esc(def.server)}:${esc(ev.skill)}</div>`;
      case 'skills-list':
      case 'skill-approval':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ ${esc(ev.user)}</div>`;
      case 'skills-get':
      case 'skill-file':
      case 'skill-dir':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : '';
      case 'skill-edit':
        return `<div class="t-dim">${ev.error ? esc(ev.error) : `${esc(def.server)} ${ev.removed ? 'removed' : 'changed'} ${esc(ev.skill)}/${esc(ev.path)}`}</div>`;
      case 'event-sub':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-dim">Subscribed to ${esc(def.server)}:${esc(ev.event)}</div>`;
      case 'worker': {
        if (ev.error && ev.what !== 'call') return `<div class="t-err">⎿ ${esc(ev.error)}</div>`;
        if (ev.what === 'start') return `<div><span class="t-dot">●</span> ${esc(ev.call ? ev.call.tool : 'Worker')}(${esc(ev.worker)}) <span class="t-dim">[its own context]</span></div>`;
        if (ev.what === 'message') return `<div><span class="t-dot">●</span> ${esc(ev.call ? ev.call.tool : 'Message')}(${esc(ev.worker)}) <span class="t-dim">${esc(ev.text)}</span></div>`;
        if (ev.what === 'report') return `<div class="t-watch-fired">⚡ ${esc(ev.user)}${ev.wakes ? ': the coordinator wakes' : ''}</div>`;
        if (ev.what === 'lost') return `<div class="t-watch-fired">✖ ${esc(ev.user)}</div>`;
        return '';
      }
      case 'watch-drop':
        return `<div class="t-watch-fired">✖ ${ev.ids.length ? `Waiter ${esc(ev.ids.join(', '))} stopped without an event` : 'No waiter was running'}</div>`;
      case 'watch': {
        if (ev.problems && ev.problems.length) return `<div class="t-err">⎿ ${esc(ev.warn)}</div>`;
        const tail = `<span class="t-dim">[background task ${esc(ev.id)}]</span>`;
        if (ev.via === 'command') {
          if (!ev.call) return `<div class="t-dim">⎿ ${esc(ev.warn || '')}</div>`;
          const a = ev.call.args;
          const caught = ev.caught ? `<div class="t-watch-fired" data-watch-fired="${esc(ev.id)}">⚡ Waiter ${esc(ev.id)} found an event already waiting</div>` : '';
          return `<div><span class="t-dot">●</span> ${esc(ev.call.tool)}(${esc(a.command || a.cmd || a.CommandLine)}) ${tail}</div>${caught}`;
        }
        if (ev.via === 'monitor') {
          const a = (ev.call && ev.call.args) || {};
          return `<div><span class="t-dot">●</span> Monitor(${esc(a.description || 'watch')}) ${tail}</div><div class="t-dim">⎿ ${esc(a.command || ev.command)}</div>`;
        }
        if (ev.via === 'hook') {
          const hk = (ev.config && ev.config.hooks) || {};
          const hookEvent = Object.keys(hk)[0] || 'SessionStart';
          return `<div><span class="t-dot">●</span> asyncRewake hook (${esc(hookEvent)}) ${tail}</div><div class="t-dim">⎿ ${esc(ev.command)}</div>`;
        }
        const what = ev.via === 'tool' ? `${esc(def.server)} - ${esc(ev.tool)} (MCP)` : `Ran command: ${esc(ev.command)}`;
        return `<div><span class="t-dot">●</span> ${what} ${tail}</div>`;
      }
      case 'push': {
        // A watcher that hears this event fires here (#11274): mark the moment in the transcript.
        const fired = ev.watcher ? `<div class="t-watch-fired" data-watch-fired="${esc(ev.watcher.id)}">⚡ ${ev.watcher.via === 'hook' ? 'asyncRewake hook' : ev.watcher.via === 'monitor' ? 'Monitor' : ev.watcher.via === 'command' ? 'Waiter' : 'Background task'} ${esc(ev.watcher.id)} fired${ev.watcher.stays ? '' : ', finished'}</div>` : '';
        return fired + (ev.user ? `<div class="t-hook">${esc(ev.user)}</div>` : '');
      }
      case 'elicit': {
        const rq = ev.request || {};
        const val = (k) => (ev.answer && ev.answer.content && ev.answer.content[k] !== undefined ? esc(String(ev.answer.content[k])) : '<span class="t-dim">(empty)</span>');
        const body = ev.mode === 'url'
          ? `${esc(rq.message)}<br>Open ${esc(ev.host || rq.url)}? <span class="t-dim">(${esc(rq.url)})</span>`
          : `${esc(rq.message)}<br>${Object.entries((rq.requestedSchema || {}).properties || {}).map(([k, d]) => `  ${esc(d.title || k)}${(rq.requestedSchema.required || []).includes(k) ? ' *' : ''}: ${val(k)}`).join('<br>')}`;
        const asked = `<div class="t-hook">⎿ ${esc(def.server)} asks (${esc(ev.mode)} elicitation):<br>${body}<br>User: ${esc(ev.action)}</div>`;
        if (extras) return asked;
        return `<div><span class="t-dot">●</span> ${esc(def.server)} - ${esc(ev.tool)} (MCP)(${esc(inlineArgs(ev.args))})</div>${asked}<div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>`;
      }
      case 'resources-list':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ ${esc(def.server)} ${ev.templates ? 'resource templates' : 'resources'} (picker, ${ev.shown.length} of ${ev.entries.length} shown):<br>${ev.shown.map((u) => `  ${esc(u)}`).join('<br>') || '<span class="t-dim">(none)</span>'}</div>`;
      case 'prompts-list':
        return ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ ${esc(def.server)} prompts (menu, ${ev.prompts.length}, ${ev.pages} page${ev.pages === 1 ? '' : 's'}):<br>${ev.prompts.map((n) => `  ${esc(n)}`).join('<br>') || '<span class="t-dim">(none)</span>'}</div>`;
      case 'resource':
        if (extras && ev.by === 'agent') return '';
        return ev.by === 'agent'
          ? `<div><span class="t-dot">●</span> ${esc(def.server)} - read resource (MCP)(${esc(ev.uri)})</div><div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>`
          : `<div class="t-prompt">&gt; @${esc(def.server)}:${esc(ev.uri)}</div>${ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ Attached ${esc(ev.uri)}</div>`}`;
      case 'resource-watch':
        return `<div class="t-dim">Listening to ${esc(def.server)}: ${esc([...(ev.list ? ['list changes'] : []), ...ev.uris].join(', '))}</div>`;
      case 'resource-notify':
        return ev.delivered ? `<div class="t-hook">⎿ ${esc(def.server)}: ${ev.what === 'list_changed' ? 'resource list changed' : `${esc(ev.uri)} updated`}</div>` : '';
      case 'prompt': {
        // A prompts/get that answered input_required shows the user its rounds before the outcome.
        const asks = ev.rounds ? mrtrRoundLines(ev, def) : [];
        return `<div class="t-prompt">&gt; ${esc(ev.command)}</div>${asks.length ? `<div class="t-hook">${asks.join('<br>')}</div>` : ''}${ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ ${esc(ev.user.split('\n').pop().slice(2))}</div>`}`;
      }
      case 'mrtr': {
        const lines = mrtrRoundLines(ev, def);
        const n = ev.rounds.length;
        if (extras) return lines.length ? `<div class="t-hook">${lines.join('<br>')}</div>` : '';
        return `<div><span class="t-dot">●</span> ${esc(def.server)} - ${esc(ev.tool)} (MCP)(${esc(inlineArgs(ev.args))}) <span class="t-dim">[${n} round${n === 1 ? '' : 's'}]</span></div>${lines.length ? `<div class="t-hook">${lines.join('<br>')}</div>` : ''}<div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>`;
      }
      case 'removed':
        return `<div class="${ev.outcome === 'rejected' ? 't-err' : 't-dim'}">⎿ ${esc(ev.user)}</div>`;
      case 'auth':
        return `<div class="${ev.authorized ? 't-hook' : 't-err'}">⎿ ${esc(ev.user)}<br>Browser: ${esc(ev.host || ev.server)} · client ${esc(ev.registration)} · scope ${esc(ev.scope || '(none)')}</div>`;
      case 'app': {
        const head = extras ? '' : `<div><span class="t-dot">●</span> ${esc(def.server)} - ${esc(ev.tool)} (MCP)(${esc(inlineArgs(ev.args))})</div>`;
        if (!ev.rendered) return `${head}${extras ? '' : `<div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>`}<div class="t-dim">(no app rendered: text only)</div>`;
        const acts = (ev.interactions || []).map((a) => (a.kind === 'call' ? `app calls ${esc(a.tool)}${a.rejected ? ' (rejected by host)' : ''}` : a.kind === 'context' ? 'app updates model context' : a.kind === 'message' ? `app sends message: ${esc(a.text)}` : `app asks to open ${esc(a.url)}`)).join('<br>');
        return `${head}<div class="t-hook">⎿ MCP App (sandboxed iframe, inline) ${esc((ev.resource && ev.resource.title) || ev.resourceUri)}<br><span class="t-dim">${esc(ev.resourceUri)}</span>${acts ? `<br>${acts}` : ''}</div>`;
      }
      case 'completion':
        return `<div class="t-prompt">&gt; ${esc(ev.user.split('\n')[0])}</div>${ev.error ? `<div class="t-err">⎿ ${esc(ev.error)}</div>` : `<div class="t-hook">⎿ ${esc(ev.user.split('\n').pop().slice(2))}</div>`}`;
      case 'task-complete':
      case 'task-failed':
      case 'task-progress':
      case 'task-cancel':
        if (ev.refused) return `<div class="t-err">⎿ ${esc(ev.error)}</div>`;
        // The harness shows one line; the result goes to the agent, not the transcript.
        return ev.user ? `<div class="t-hook ${ev.type === 'task-failed' ? 't-err' : ''}">⎿ ${esc(ev.user)}</div>` : '';
      case 'task-input': {
        if (ev.refused) return `<div class="t-err">⎿ ${esc(ev.error)}</div>`;
        if (!ev.user) return '';
        const rq = ev.request || {};
        const val = (k) => (ev.answer && ev.answer.content && ev.answer.content[k] !== undefined ? esc(String(ev.answer.content[k])) : '<span class="t-dim">(empty)</span>');
        const body = ev.mode === 'url'
          ? `${esc(rq.message)}<br>Open ${esc(ev.host || rq.url)}? <span class="t-dim">(${esc(rq.url)})</span>`
          : `${esc(rq.message)}<br>${Object.entries((rq.requestedSchema || {}).properties || {}).map(([k, d]) => `  ${esc(d.title || k)}${(rq.requestedSchema.required || []).includes(k) ? ' *' : ''}: ${val(k)}`).join('<br>')}`;
        return `<div class="t-hook">⎿ ${esc(ev.user)} (${esc(ev.mode)} elicitation):<br>${body}<br>User: ${esc(ev.action)}</div>`;
      }
      case 'transport':
        return `<div><span class="t-dot">●</span> ${esc(ev.user)} <span class="t-dim">[${esc(ev.transport)}]</span></div>${ev.stderr ? `<div class="t-dim">⎿ stderr: ${esc(ev.stderr)}</div>` : ''}${ev.resultText ? `<div class="t-res terminal-preview ${ev.error ? 't-err' : ''}">⎿ ${terminalPreview(ev.resultText)}</div>` : ''}`;
      case 'connect':
        return ev.ok ? `<div class="t-dim">⎿ ${esc(ev.user)}</div>${ev.instructions ? `<details class="t-dim connect-instructions"><summary>server instructions the agent receives (${ev.instructions.length} chars)</summary><div class="md">${S.markdownHTML(ev.instructions)}</div></details>` : ''}` : `<div class="t-err">✗ ${esc(ev.user)}</div>`;
      case 'say':
        return `<div class="t-say-row"><span class="t-dot t-say">●</span><div class="md">${S.markdownHTML(ev.text)}</div></div>`;
      case 'turn-end':
        return ev.continues ? '<div class="t-dim">stop blocked — agent keeps going</div>' : '<div class="t-idle">&gt; <span class="caret"></span></div>';
      default:
        return '';
    }
  }

  // Format validated JSON tokens directly so large integers and escaped strings retain their spelling.
  function highlightedJson(source, marked = []) {
    JSON.parse(source);
    const tokens = source.match(/"(?:\\.|[^"\\])*"|[^\s{}\[\],:"]+|[{}\[\],:]/g);
    let depth = 0;
    const newline = () => '\n' + '  '.repeat(depth);
    return tokens.map((token, index) => {
      const next = tokens[index + 1], prev = tokens[index - 1];
      if (token === '{' || token === '[') {
        depth++;
        return token + (next === '}' || next === ']' ? '' : newline());
      }
      if (token === '}' || token === ']') {
        depth--;
        return (prev === '{' || prev === '[' ? '' : newline()) + token;
      }
      if (token === ',') return token + newline();
      if (token === ':') return ': ';
      let kind = 'literal';
      let other = '';
      if (token.startsWith('"')) {
        kind = next === ':' ? 'key' : 'string';
        if (kind === 'key' && depth === 2 && marked.includes(JSON.parse(token))) other = ' other';
      }
      else if (/^[-0-9]/.test(token)) kind = 'number';
      return `<span class="json-${kind}${other}">${esc(token)}</span>`;
    }).join('');
  }

  // JSON that was cut short is no longer JSON, and is coloured as far as it goes.
  const looseJson = (text) => text.replace(/("(?:\\.|[^"\\])*(?:"|$))(\s*:)?|\b(true|false|null|-?\d[\d.]*)\b|[^"]/g, (all, string, colon, literal) => (string ? `<span class="json-${colon ? 'key' : 'string'}">${esc(string)}</span>${colon || ''}` : literal ? `<span class="json-literal">${literal}</span>` : esc(all)));

  function colorPayload(text) {
    try { return highlightedJson(text); }
    catch {
      // Multipart tool results can contain compact JSON followed by plain-text content.
      let whole = false;
      const lines = text.split('\n').map(line => {
        try { const drawn = highlightedJson(line); whole ||= /^[[{]/.test(line); return drawn; } catch { return esc(line); }
      });
      return !whole && /^\s*[[{]\s*["[{]/.test(text) ? looseJson(text) : lines.join('\n');
    }
  }

  // The description and input the agent has to go on when it decides how to call a tool.
  // The definition as the agent is given it, at the start of the session: one object, coloured like any JSON.
  function toolDoc(name) {
    const t = def.tools[name];
    return highlightedJson(JSON.stringify({
      name: S.harnesses[harnessId].toolName(def.server, name),
      ...(t.async ? { async: true } : {}),
      description: t.doc || '',
      ...(t.inputSchema ? { input_schema: t.inputSchema } : { example: t.example || {} }),
    }));
  }
  const showToolDoc = (name) => openViewer(`${name} · Tool description`, nodesOf(toolDoc(name)));

  function openViewer(title, nodes) {
    if (timer || typeTimer) { halt(); $('play').textContent = 'Play'; }
    viewing = null;
    $('resultTitle').textContent = title;
    $('resultActs').innerHTML = '';
    $('resultNote').innerHTML = '';
    $('resultBody').className = '';
    $('resultBody').replaceChildren(...nodes);
    $('resultBody').scrollTop = 0;
    if (!$('resultViewer').open) $('resultViewer').showModal();
  }

  // A tool call, drawn the same in Replay and in Test: what went in and what came out, a line each, or a box each when it
  // is in full. Each opens in the dialog, which has everything else about the call. script is what the script has where
  // the agent sent other values.
  const useText = (name, input) => JSON.stringify({ name, input: input || {} });
  function callHTML({ tool, use, args, result, error, script, marked, chip, note, about = '', acts = '', at = '' }) {
    const part = (io, line, run, other) => {
      const console = io === 'out' ? ` console${error ? ' t-err' : ''}` : '';
      const kept = other === undefined ? '' : `<pre hidden data-side="script">${other}</pre>`;
      return `<div class="part"><button type="button" class="io-line${console}" data-io="${io}" aria-haspopup="dialog" title="${io === 'in' ? 'What went in' : 'What came out'}">${line}</button><pre hidden>${run}</pre>${kept}</div>`;
    };
    const sent = args === undefined ? colorPayload(use.slice(0, 400)) : `<b>${esc(tool)}</b>${note ? ` <i>${esc(note)}</i>` : ''} ${Object.keys(args || {}).length ? colorPayload(JSON.stringify(args).slice(0, 400)) : ''}`;
    const paint = (text) => { try { return highlightedJson(text, marked); } catch { return colorPayload(text); } };
    return `<div class="pair slim" data-call="${esc(tool || '')}"${at}>${part('in', sent, paint(use), script && paint(script.use))}${part('out', colorPayload(String(result || '').slice(0, 400)) || '<span class="nothing">nothing</span>', colorPayload(String(result || '')), script && colorPayload(String(script.result || '')))}<template><span class="chip">${esc(chip || '')}</span><span class="acts">${acts}</span><div class="about">${about}</div></template></div>`;
  }
  let viewing = null; // the call in the dialog: { call, io, script }
  function drawCall() {
    const { call, io, script } = viewing;
    const tool = call.dataset.call;
    const info = call.querySelector('template').content;
    const seg = (key, items, on) => `<span class="seg">${items.map(([v, label]) => `<button type="button" data-${key}="${v}"${v === on ? ' class="on" aria-pressed="true"' : ''}>${label}</button>`).join('')}</span>`;
    const sides = io !== 'doc' && call.querySelector('[data-side=script]');
    const tone = call.closest('.row');
    $('resultTitle').innerHTML = `<span class="chip"${tone ? ` style="color:${getComputedStyle(tone).getPropertyValue('--c')}"` : ''}>${info.querySelector('.chip').innerHTML}</span>${esc(tool || 'resource')}`;
    $('resultActs').innerHTML = `${seg('io', [['in', 'In'], ['out', 'Out'], ...((def.tools || {})[tool] ? [['doc', 'Description']] : [])], io)}${sides ? seg('from', [['run', 'This run'], ['script', 'Script']], script ? 'script' : 'run') : ''}${info.querySelector('.acts').innerHTML}`;
    const flag = $('resultActs').querySelector('[data-flag-step]');
    $('resultNote').innerHTML = (flag ? noteOn(flag) : '') + info.querySelector('.about').innerHTML;
    $('resultBody').className = io === 'out' ? 'console' : '';
    if (io === 'doc') { $('resultBody').innerHTML = toolDoc(tool); return; }
    $('resultBody').innerHTML = [...call.querySelector(`[data-io=${io}]`).parentElement.querySelectorAll('pre')].at(script ? -1 : 0).innerHTML;
  }
  function openCall(call, io) {
    if (timer || typeTimer) { halt(); $('play').textContent = 'Play'; }
    viewing = { call, io, script: false };
    drawCall();
    $('resultBody').scrollTop = 0;
    if (!$('resultViewer').open) $('resultViewer').showModal();
  }
  // What the owner already said about a step, for the dialog.
  function noteOn(button) {
    const step = Number(button.dataset.flagStep);
    const rec = (reviewState.paths || {})[flagTarget(step, button.dataset.flagScene).pathKey];
    if (!rec || !rec.note || !rec.stepRef || rec.stepRef.step !== step || !['needs_change', 'question', 'answered'].includes(rec.status)) return '';
    return `<div class="row-flag-note${rec.status === 'needs_change' ? '' : ' is-question'}"><strong>${rec.status === 'needs_change' ? 'Flagged:' : 'Question:'}</strong> <span class="note-text">${esc(rec.note)}</span>${rec.answer ? ` <strong>Answer:</strong> <span>${esc(rec.answer)}</span>` : ''}</div>`;
  }
  // The scene a step belongs to: on the path on screen, or on the path to the scene named.
  function flagTarget(step, scene) {
    const n = scene && ns.find((x) => x.pathKey === scene);
    if (!n) return sceneAt(step) || leaf;
    const own = S.run(def, n.id).events.findLast((e) => e.type === 'scene' && e.step <= step);
    return ns.find((x) => own && x.id === own.node) || n;
  }
  const flagButtons = ({ step, type, label, scene }, short) => [['question', 'ask-btn', 'Ask a question about this step', '?', 'Question'], ['needs_change', 'flag-btn', 'Flag this step as needing change', '⚑', 'Flag']]
    .map(([mode, cls, title, icon, word]) => `<button type="button" class="${cls}" data-flag-mode="${mode}" data-flag-step="${step}" data-flag-type="${esc(type)}" data-flag-label="${esc(label)}"${scene ? ` data-flag-scene="${esc(scene)}"` : ''} title="${title}">${icon}${short ? '' : ` ${word}`}</button>`).join('');
  // The whole of one part of a step, as the agent gets it.
  function openPart(part) {
    const { kind, name } = part.dataset;
    const role = part.querySelector('.role');
    openViewer(!kind ? (role ? role.textContent : 'In full') : LOADED[kind] ? kind : `${name} · ${kind}`, [...part.querySelector('pre').childNodes].map((child) => child.cloneNode(true)));
  }

  // Tools and skills in context from the start: a button each, with roughly what it costs in tokens. One that is
  // far over the rest of its kind is outlined.
  const LOADED = { 'Tool definitions': 'tool', 'Skill catalog': 'skill' };
  const BIG = 250;
  function loadedHTML(p, kind) {
    const items = p.definitions
      ? p.definitions.map((d) => ({ name: d.name.replace(/^mcp__.*?__/, ''), full: d.name, text: JSON.stringify(d) }))
      : p.text.split(/\n(?=\/)/).map((line) => { const full = line.split(' — ')[0]; return { name: full.replace(/^\/(.*:)?/, ''), full, text: line }; });
    return `<div class="loaded" data-of="${LOADED[kind]}">${items.map((x, i) => {
      const size = Math.ceil(x.text.length / 4);
      return `<button type="button" data-loaded="${i}" aria-haspopup="dialog" title="${esc(x.full)}, about ${size} tokens"${size > BIG ? ' class="big"' : ''}>${esc(x.name)}<small>${size}</small></button>`;
    }).join('')}</div>`;
  }
  function openLoaded(button) {
    const text = button.closest('.part').querySelector('pre').textContent;
    const i = Number(button.dataset.loaded);
    if (button.closest('.loaded').dataset.of === 'tool') {
      const { name } = JSON.parse(text)[i];
      openViewer(name, nodesOf(toolDoc(Object.keys(def.tools).find((k) => S.harnesses[harnessId].toolName(def.server, k) === name))));
      return;
    }
    const line = text.split(/\n(?=\/)/)[i];
    const full = line.split(' — ')[0];
    const skill = (def.skills || {})[full.replace(/^\/(.*:)?/, '')];
    openViewer(full, [document.createTextNode(`${line.slice(full.length + 3)}${skill && skill.body ? `\n\nSKILL.md, loaded only when the skill is used\n\n${skill.body}` : ''}`)]);
  }
  function nodesOf(html) {
    const box = document.createElement('div');
    box.innerHTML = html;
    return [...box.childNodes];
  }

  // Long payloads are cut to LINES in the replay. Every box is measured before any is changed, so it is one layout.
  const LINES = 12;
  function cutParts() {
    const pres = [...$('rows').querySelectorAll('.part-pre')].filter((p) => p.offsetParent);
    for (const pre of pres) {
      pre.classList.remove('cut');
      pre.style.maxHeight = '';
      if (pre.nextElementSibling && pre.nextElementSibling.matches('.more-lines')) pre.nextElementSibling.remove();
    }
    const sized = pres.map((pre) => {
      const cs = getComputedStyle(pre);
      const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
      const top = parseFloat(cs.paddingTop);
      return { pre, line, top, total: Math.round((pre.scrollHeight - top - parseFloat(cs.paddingBottom)) / line) };
    });
    for (const { pre, line, top, total } of sized) {
      if (total <= LINES + 2) continue; // one or two lines over is not worth a click
      pre.classList.add('cut');
      pre.style.maxHeight = `${Math.floor(LINES * line + top + 1)}px`;
      pre.insertAdjacentHTML('afterend', `<button type="button" class="more-lines" aria-haspopup="dialog">${total - LINES} more lines</button>`);
    }
  }
  let cutWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (width === cutWidth) return;
    cutWidth = width;
    if (width) cutParts();
  }).observe($('rows'));
  $('rows').addEventListener('toggle', (e) => { if (e.target.matches('.wire')) cutParts(); }, true);

  // The API calls the model's side "assistant"; on this page it is the agent.
  const roleName = (role) => esc(role.replace(/^assistant\b/, 'agent'));

  const isPair = (ev, i) => Boolean(ev.parts && ev.parts[i] && ev.parts[i + 1] && /tool_use|resources\/read/.test(ev.parts[i].role) && ev.parts[i + 1].role.includes('tool_result'));
  const isSlim = (ev) => (ev.parts || []).some((_, i) => isPair(ev, i));
  function agentCell(ev, call = {}) {
    if (ev.type === 'session') {
      const env = Object.entries(ev.env || {});
      return `<div class="part"><span class="role">launch environment</span><pre>${env.length ? esc(env.map(([k, v]) => `${k}=${v}`).join('\n')) : 'no variables set'}</pre></div><span class="nothing">Hooks and tools read the environment. Nothing enters context.</span>`;
    }
    const parts = ev.parts.map(p => {
      const kind = p.role.includes('tool_result') ? 'Tool result' : p.role.includes('tool_use') ? 'Tool use' : p.definitions ? 'Tool definitions' : p.role.includes('skill catalog') ? 'Skill catalog' : null;
      if (!kind) return `<div class="part"><span class="role">${roleName(p.role)}</span><pre class="part-pre">${esc(p.text)}</pre></div>`;
      const loaded = LOADED[kind] ? loadedHTML(p, kind) : '';
      const count = loaded ? (loaded.match(/data-loaded=/g) || []).length : 0;
      const described = kind === 'Tool use' && (def.tools || {})[ev.tool];
      const docBtn = described ? `<button class="tool-doc" data-tool-doc="${esc(ev.tool)}" type="button" aria-haspopup="dialog" title="What the agent is told about ${esc(ev.tool)}">Tool description</button>` : '';
      return `<div class="part" data-kind="${kind}" data-name="${esc(ev.tool || 'Tool')}"><div class="result-head"><span class="role">${roleName(p.role)}${loaded ? `<button type="button" class="count" aria-haspopup="dialog" title="All of them, as loaded">${count} ${LOADED[kind]}${count === 1 ? '' : 's'} · ≈ ${S.tok(p.text)} tok</button>` : ''}</span>${docBtn}</div>${loaded}<pre${loaded ? ' hidden' : ''} class="part-pre${kind === 'Tool result' ? ` console${ev.error ? ' t-err' : ''}` : ''}">${colorPayload(p.definitions ? JSON.stringify(p.definitions) : p.text)}</pre></div>`;
    });
    // A call and its result read across: use on the left, result on the right.
    let h = '';
    for (let i = 0; i < parts.length; i++) {
      if (!isPair(ev, i)) { h += parts[i]; continue; }
      const use = ev.parts[i].text;
      let args;
      try { args = ev.tool ? JSON.parse(use).input : undefined; } catch { /* shown as it came */ }
      i += 1;
      h += callHTML({ tool: ev.tool, use, args, result: ev.parts[i].text, error: ev.error, ...call });
    }
    if (ev.warn) h += `<div class="warn">${esc(ev.warn)}</div>`;
    for (const c of ev.caveats || []) h += `<div class="warn caveat">⚠ ${esc(c)}</div>`;
    // The MCP wire (only when the sim models the protocol layer): neither the user nor the agent sees it.
    if (ev.wire && ev.wire.length) h += `<details class="wire"><summary class="t-dimtext">MCP wire · ${ev.wire.length} message(s), seen by neither</summary><pre class="part-pre">${esc(ev.wire.map((w) => `${w.dir}${w.http ? `\n${w.http}` : ''}${w.note ? `\n# ${w.note}` : ''}${w.msg ? `\n${JSON.stringify(w.msg, null, 2)}` : ''}`).join('\n'))}</pre></details>`;
    if (ev.type === 'app' && ev.wire && ev.wire.bridge && ev.wire.bridge.length) h += `<details class="wire"><summary class="t-dimtext">MCP App bridge · ${ev.wire.bridge.length} message(s), seen by neither</summary><pre class="part-pre">${esc(ev.wire.bridge.map((w) => `${w.dir}\n${JSON.stringify(w.msg, null, 2)}`).join('\n'))}</pre></details>`;
    if (ev.tokens && !isSlim(ev)) h += `<span class="tok">≈ ${ev.tokens} tok</span>`;
    return h;
  }

  // One replay row: what the user typed or read as it looked on screen, then what entered the agent's context.
  // The terminal's own copy of a tool call is left to the Demo view.
  function stepCell(ev, quiet, call) {
    const nothing = `<span class="nothing">${quiet ? 'hook ran, added nothing' : 'nothing enters context'}</span>`;
    const plain = (role) => ev.parts && ev.parts.length === 1 && ev.parts[0].role === role && ev.parts[0].text === ev.text;
    if (ev.type === 'user' && plain('user')) return `<div class="screen">${userCell(ev)}</div>${agentCell({ ...ev, parts: [] })}`;
    const seen = ev.type === 'turn-end' && !ev.continues ? '' : userCell(ev, true);
    if (ev.type === 'say' && plain('assistant')) return `<div class="screen">${seen}</div>${agentCell({ ...ev, parts: [] })}`;
    const screen = !seen ? '' : `<div class="part"><span class="role">on screen</span><div class="screen">${seen}</div></div>`;
    return screen + (agentCell(ev, call) || nothing);
  }

  // An approved scene folds to its title, so a path shared by many scenes is read once. The selected scene stays
  // open, and so does one being played; the reader's own Show, Hide or approval wins until another scene is opened.
  const foldChoice = new Map();
  function isFolded(n) {
    if (reviewStatusOf(n) !== 'approved') return false;
    const range = ranges().find((r) => r.n === n);
    if (!range || pos <= range.to) return false;
    return foldChoice.has(n.pathKey) ? foldChoice.get(n.pathKey) : n !== node && !filter && !findingsOn(n).some(isOpenFinding);
  }

  // The foot of a scene: read it, then approve it here and move on to the next.
  function sceneEndHTML(n) {
    const st = reviewStatusOf(n);
    const waiting = st === 'needs_change' || st === 'question';
    const label = st === 'approved' ? '✓ Approved' : hasFeedback(n) ? '✓ Accept' : st === 'needs_review' || st === 'changed' ? '↻ Re-approve' : '✓ Approve';
    return `<div class="row band scene-end ${n === node ? 'own' : ''}" data-scene-end="${n.id}"><span class="sub">End of <strong>${esc(n.title)}</strong></span><span class="scene-actions">${waiting
      ? `<span class="sub">${st === 'question' ? 'Your question is open' : 'Your feedback is open'}</span>`
      : `<button type="button" class="scene-btn ${st === 'approved' ? 'done' : 'primary'}" data-approve-node="${n.id}" title="Approve this scene and go to the next one on the path">${label}</button>`}</span></div>`;
  }

  // What stands in for the steps of a folded scene: a torn strip saying how many there are and what happened in them.
  function foldTearHTML(n, events) {
    const clip = (t, max) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);
    const did = events.map((ev) => (ev.type === 'user' ? `<span class="tear-say">&gt; ${esc(clip(String(ev.text || ev.user || '').replace(/^>\s*/, '').replace(/\s+/g, ' ').trim(), 48))}</span>`
      : ev.type === 'tool' ? `<code>${esc(String(ev.name || ev.tool || 'tool call').replace(/^mcp__.*?__/, ''))}</code>`
        : ev.type === 'say' ? '<span>reply</span>' : '')).filter(Boolean);
    const count = n.own.length;
    return `<div class="row band fold-tear ${n === node ? 'own' : ''}"><button type="button" class="tear" data-fold-node="${n.id}" aria-expanded="false" title="Show the approved steps"><span class="tear-count">✓ ${count} step${count === 1 ? '' : 's'} you already approved</span><span class="tear-did">${did.join('<i>›</i>')}</span><span class="tear-open">Show ▾</span></button></div>`;
  }

  // Rows scene by scene: a folded scene keeps its title only, a finished one ends with its approve button.
  function replayHTML(r, one) {
    const groups = [];
    for (const ev of r.events) {
      if (!groups.length || ev.type === 'scene') groups.push({ n: ev.type === 'scene' ? ns.find((x) => x.id === ev.node) : null, own: [] });
      groups[groups.length - 1].own.push(ev);
    }
    const playing = Boolean(timer || typeTimer);
    return groups.map((g, i) => {
      if (!g.n) return g.own.map(one).join('');
      const range = ranges().find((x) => x.n === g.n);
      const done = range && pos > range.to && !(playing && i === groups.length - 1); // the newest row stays last while playing
      return isFolded(g.n) ? one(g.own[0]) + foldTearHTML(g.n, g.own.slice(1)) : g.own.map(one).join('') + (done ? sceneEndHTML(g.n) : '');
    }).join('');
  }
  const newestRow = () => [...$('rows').children].filter((el) => !el.matches('.scene-end, .fold-tear')).pop();

  async function approveScene(target) {
    if (reviewStatusOf(target) !== 'approved') {
      if (hasFeedback(target)) await acceptFeedback(target);
      else {
        const rec = (reviewState.paths || {})[target.pathKey];
        await setReview('approved', { target, note: rec && rec.status === 'approved' ? rec.note : '' });
      }
      if (reviewStatusOf(target) !== 'approved') return; // not saved: the error bar says why
    }
    foldChoice.set(target.pathKey, true);
    if (timer || typeTimer) return render(true);
    render(false);
    // Bring up the next scene on the path that still needs a look, or the end of the path when none does.
    const next = leaf.chain.slice(leaf.chain.indexOf(target) + 1).find((n) => reviewStatusOf(n) !== 'approved');
    const el = next && $('rows').querySelector(`[data-scene="${next.id}"]`);
    const sc = $('scroller');
    if (el) alignTop(el);
    else sc.scrollTop = sc.scrollHeight;
  }

  // On the selected scene only: what an agent given it would need.
  let needsOpen = false;
  function needsButton(n) {
    if (!n || n !== node) return '';
    const { specified, list } = S.needsOf(def, n);
    if (!specified || !list.length) return '';
    return `<button type="button" class="scene-btn" data-needs aria-expanded="${needsOpen}">${needsOpen ? 'Hide' : 'View'} fixture spec</button>`;
  }
  function needsPanel(n) {
    if (!needsOpen || !needsButton(n)) return '';
    const known = window.rehearsalTests && window.rehearsalTests.needsOf(n.pathKey);
    return `<div class="fxspec"><b>What this scene assumes is in place</b>${needsHTML(known ? { specified: true, list: known } : S.needsOf(def, n))}</div>`;
  }

  function rowHTML(ev) {
    if (ev.type === 'scene') {
      const n = ns.find((x) => x.id === ev.node);
      const sibs = n && n.parent ? ns.filter((x) => x.parent === n.parent) : [];
      const fork = sibs.length > 1 ? `<div class="row band fork"><span class="pill">The path forks here</span>${sibs.map((x) => `<button type="button" class="jump ${x === n ? 'on' : ''}" data-node="${x.id}">${esc(x.title)}</button>`).join(' ')}</div>` : '';
      const st = n ? reviewStatusOf(n) : null;
      // The scene is approved at its end, once it has been read (sceneEndHTML); up here is only where it stands.
      const folded = n && isFolded(n);
      const state = st === 'approved'
        ? `<span class="scene-actions"><span class="scene-ok">✓ Approved</span><button type="button" class="scene-btn" data-undo-node="${n.id}" title="Take back this approval">Undo</button>${folded ? '' : `<button type="button" class="scene-btn" data-fold-node="${n.id}" aria-expanded="true">Hide</button>`}</span>`
        : st === 'needs_review' || st === 'changed' ? '<span class="scene-actions"><span class="sub">changed since it was approved</span></span>' : '';
      const sceneWarn = ((A && A.sceneWarnings) || {})[ev.node] || [];
      return `${fork}<div class="row band scene" data-scene="${ev.node}"><span>${ev.node === node.id ? '<span class="pill">Selected scene</span>' : ''}${esc(ev.title)}</span>${state}${needsButton(n)}${sceneWarn.map((w) => `<div class="warn" data-scene-warn="${ev.node}">⚠ ${esc(w)}</div>`).join('')}${folded ? '' : sceneNoteHTML(n)}</div>${needsPanel(n)}${folded || !n ? '' : strayFindingsHTML(n)}`;
    }
    if (ev.type === 'note') return `<div class="row band note"><span class="pill">✦ note</span><span class="note-body">${fmtNote(ev.text)}</span></div>`;
    if (ev.type === 'goto') {
      const targetNode = ev.target ? ns.find((n) => n.id === ev.target) : null;
      const st = targetNode ? reviewStatusOf(targetNode) : null;
      const badge = st === 'approved'
        ? '<span class="rbadge approved" title="Target flow is already approved — no need to re-approve">✓ already approved</span>'
        : st
          ? `<span class="rbadge ${st}">${st === 'needs_change' ? 'needs change' : st}</span>`
          : '';
      const linkBtn = targetNode
        ? `<button type="button" class="jump on" data-node="${targetNode.id}">↻ ${esc(targetNode.title)} →</button>`
        : `<span class="t-err">${esc(ev.targetTitle)}</span>`;
      return `<div class="row band goto"><span class="pill">Flow link</span><span>${esc(ev.label)}</span> ${linkBtn} ${badge}</div>`;
    }
    if (ev.type === 'expect') {
      const checkScene = leaf ? sceneAt(ev.step) : null;
      const reworded = checkScene && staleOf(checkScene).some((x) => x.req === ev.req && x.label === ev.label);
      const reviewTag = reworded ? ` <span class="rbadge needs_review" title="${esc(ev.req)} was reworded since this scene was approved; re-approve to refresh the stamp">needs review</span>` : '';
      return `<div class="row band expect ${ev.pass ? 'pass' : 'fail'}"><span class="pill">${ev.pass ? '✓ check' : '✕ check failed'}</span> ${chips([ev.req])} ${esc(ev.label)}${ev.error ? ` <span class="t-dimtext">(${esc(ev.error)})</span>` : ''}${reviewTag}</div>`;
    }
    if (ev.type === 'world') {
      const errs = ev.log.filter((l) => l.error).map((l) => l.error).concat(ev.error ? [ev.error] : []);
      const calls = ev.log.map((l) => `${l.agent} → ${l.tool}`).join(', ');
      return `<div class="row band world"><span class="pill">meanwhile</span> ${esc(ev.label)} <span class="t-dimtext">${esc(calls)}</span>${errs.length ? `<div class="warn">${esc(errs.join('; '))}</div>` : ''}<div class="t-dimtext small">Neither the user nor the agent sees this happen.</div></div>`;
    }
    if (ev.type === 'worker' && ev.what === 'call') {
      // A worker's call: in the worker's own context, so neither the user's terminal nor the coordinator's context has it.
      return `<div class="row band world worker-call" data-step="${ev.step}"><span class="pill">${esc(ev.worker)}</span> ${esc(ev.tool || '')}${ev.args ? ` <span class="t-dimtext">${esc(JSON.stringify(ev.args))}</span>` : ''} ${chips(ev.reqs || [])}<div class="${ev.error ? 'warn' : 't-dimtext small'}">${esc(ev.error || ev.resultText)}</div><div class="t-dimtext small">Only ${esc(ev.worker)} sees this: it is not in the coordinator's context.</div></div>`;
    }
    if (ev.actor) {
      // A non-agent actor (a service): its own lane, outside both the user's terminal and the agent's context.
      const what = ev.type === 'auth' ? ev.user : `${ev.method || ''} ${ev.path || ''} ${ev.status} ${ev.error ? ev.error : JSON.stringify(ev.result)}`;
      return `<div class="row band world" data-step="${ev.step}"><span class="pill">${esc(ev.actor)}</span> ${esc(what)}${ev.warn ? `<div class="warn">${esc(ev.warn)}</div>` : ''}<div class="t-dimtext small">Not the agent: neither the user's terminal nor the agent's context shows this.</div></div>`;
    }
    const kind = ev.type === 'hook' ? `hook · ${ev.event}${ev.async ? ' (async)' : ''}`
      : ev.type === 'turn-end' ? (ev.continues ? 'turn continues' : 'turn ends')
      : ev.type === 'worker' ? `worker · ${ev.what}`
      : KIND[ev.type] || ev.type;
    const quiet = ev.type === 'hook' && ev.quiet;
    const cls = ev.type === 'hook' ? 'is-hook' : ev.type === 'push' ? 'is-push' : ev.type === 'skill' ? 'is-skill' : '';
    const ownerScene = leaf ? sceneAt(ev.step) : null;
    const rec = ownerScene && (reviewState.paths || {})[ownerScene.pathKey];
    const hasStepRec = rec && rec.stepRef && rec.stepRef.step === ev.step && rec.stepRef.type === ev.type;
    const isFlagged = hasStepRec && rec.status === 'needs_change';
    const isQuestion = hasStepRec && rec.status === 'question';
    const isAnswered = hasStepRec && rec.status === 'answered';
    const stepLabel = ev.tool ? `${kind}: ${ev.tool}` : ev.event ? `${kind}: ${ev.event}` : ev.skill ? `${kind}: ${ev.skill}` : ev.prompt ? `${kind}: ${ev.prompt}` : kind;
    const noteMode = isQuestion || isAnswered ? 'question' : 'needs_change';
    const noteBanner = isAnswered
      ? `<div class="row-flag-note is-answered"><div class="qa-body"><div><strong>Question:</strong> <span>${esc(rec.note)}</span></div><div class="qa-answer"><strong>Answer:</strong> <span>${esc(rec.answer)}</span></div></div><span class="note-actions"><button type="button" class="scene-btn tick" data-accept-flag="${ownerScene.id}" title="Accept: approve this scene at its current trace and keep the note as resolved history">✓ Accept</button><button type="button" class="scene-btn done" data-clear-flag="${ownerScene.id}">✓ Answers my question</button><button type="button" class="scene-btn" data-flag-mode="question" data-followup="1" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}">Ask follow-up</button></span></div>`
      : (isFlagged || isQuestion) && rec.note
        ? `<div class="row-flag-note ${isQuestion ? 'is-question' : ''}"><strong>${isQuestion ? 'Question:' : 'Flagged:'}</strong> <span class="note-text">${esc(rec.note)}</span><span class="note-actions"><button type="button" class="scene-btn" data-flag-mode="${noteMode}" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}">Edit</button><button type="button" class="scene-btn tick" data-accept-flag="${ownerScene.id}" title="Accept: approve this scene at its current trace and keep the note as resolved history">✓ Accept</button><button type="button" class="scene-btn" data-clear-flag="${ownerScene.id}">Clear</button></span></div>`
        : '';
    const slim = isSlim(ev);
    const flagRef = { step: ev.step, type: ev.type, label: stepLabel };
    const call = slim && { chip: kind, acts: flagButtons(flagRef), about: `${ev.reqs && ev.reqs.length ? `<span class="reqs-label">Requirement${ev.reqs.length === 1 ? '' : 's'}</span>${chips(ev.reqs)}` : ''}${ev.tokens ? `<span class="tok">≈ ${ev.tokens} tok</span>` : ''}` };
    return `<div class="row ${slim ? 'one-line ' : ''}${cls} ${isFlagged ? 'flagged' : ''} ${isQuestion ? 'questioned' : ''} ${isAnswered ? 'answered' : ''}" data-step="${ev.step}">
      <div class="kind">${esc(kind)}${!slim && ev.reqs && ev.reqs.length ? `<div class="reqs"><span class="reqs-label" title="The requirements this step helps meet">${ev.reqs.length > 1 ? 'Requirements' : 'Requirement'}</span>${chips(ev.reqs)}</div>` : ''}
        <span class="row-actions">${flagButtons(flagRef, slim)}</span>
      </div>
      <div class="cell agent">${stepCell(ev, quiet, call || undefined)}</div>
      ${noteBanner}${resolvedBanner(ownerScene, ev)}${findingBanners(ownerScene, ev)}
    </div>`;
  }

  function touches(n, id) {
    const row = A.rows.find((r) => r.id === id);
    return !!row && (row.tests.some((t) => t.node === n.id) || row.exercisedIn.includes(n.id));
  }

  function renderReviewSummary() {
    const statuses = ns.map(reviewStatusOf);
    const approved = statuses.filter((s) => s === 'approved').length;
    const changed = statuses.filter((s) => s === 'changed' || s === 'updated').length;
    const needs = statuses.filter((s) => s === 'needs_change').length;
    const reworded = statuses.filter((s) => s === 'needs_review').length;
    const bits = [`${approved}/${ns.length} scenes approved`];
    if (changed) bits.push(`${changed} to re-review`);
    if (reworded) bits.push(`${reworded} with reworded requirements`);
    if (needs) bits.push(`${needs} need change`);
    $('reviewSum').textContent = bits.join(' · ');
  }

  const ancestorsOf = (n) => { const out = []; for (let p = n.parent; p; p = p.parent) out.push(p); return out; };
  const statusMatches = (n, want) => {
    if (want === 'all') return true;
    if (want === 'drift') return findingsOf(n).length > 0;
    const st = reviewStatusOf(n);
    if (want === 'attention') return findingsOf(n).length > 0 || ['needs_change', 'changed', 'updated', 'question', 'needs_review'].includes(st);
    return st === want;
  };
  function sceneMatches(n, terms, want) {
    if (!statusMatches(n, want)) return false;
    if (!terms.length) return true;
    const reqIds = A.rows.filter((r) => touches(n, r.id)).map((r) => r.id);
    const hay = [n.title, n.world, n.act || '', ...ancestorsOf(n).map((a) => a.title), ...reqIds].join('\n').toLowerCase();
    return terms.every((t) => hay.includes(t));
  }

  function buildScenarios() {
    const groups = [];
    const available = new Set(ns);
    const resolve = ref => ns.find(n => n.pathKey === ref || n.title === ref);
    for (const spec of def.reviewPaths || []) {
      const happy = resolve(spec.happy);
      if (!available.delete(happy)) continue;
      const errors = (spec.errors || []).map(resolve).filter(n => available.delete(n));
      groups.push({ key: happy.pathKey, title: spec.title, happy, scenes: [happy, ...errors], errors });
    }
    for (const root of ns.filter(n => !n.parent)) {
      const scenes = [...available].filter(n => n.chain[0] === root);
      if (scenes.length) groups.push({ key: scenes[0].pathKey, title: root.title, scenes, errors: [] });
    }
    return groups;
  }

  function visibleScenarios() {
    const key = $('scenarioFilter').value;
    return scenarios.filter(group => !key || group.key === key);
  }

  function matchingScenes() {
    const terms = $('treeSearch').value.toLowerCase().split(/\s+/).filter(Boolean);
    const status = $('treeStatus').value;
    return new Set(visibleScenarios().flatMap(g => g.scenes).filter(n => sceneMatches(n, terms, status)));
  }

  // ↻ shows only where clicking it lands on something: addressed feedback, or a check whose requirement was
  // reworded. An approved scene that merely plays differently now has neither; its header offers Re-approve.
  const redoRef = (n) => ((((reviewState.paths || {})[n.pathKey] || {}).resolved || []).filter((r) => r && r.stepRef).pop() || {}).stepRef || null;
  const hasRedo = (n, st) => st === 'updated' || st === 'needs_review' || (st === 'changed' && Boolean(redoRef(n)));

  function renderTree() {
    const hits = matchingScenes();
    const filtering = Boolean($('treeSearch').value.trim() || $('treeStatus').value !== 'all');
    $('treeCount').textContent = filtering ? `${hits.size} scenes match` : '';
    const keep = new Set(hits);
    for (const n of hits) for (const ancestor of n.chain) keep.add(ancestor);
    const drift = (count) => (count ? ` <span class="fbadge" title="An agent run left the script on this path: click to go there">${count > 1 ? `${count} ` : ''}drift</span>` : '');
    function row(n, depth = n.depth) {
      const i = n.id.slice(1);
      const dim = filter && !touches(n, filter);
      const rs = reviewStatusOf(n);
      const target = gotoTargetOf(n);
      if (target) {
        const approved = rs === 'approved';
        const pill = approved
          ? '<span class="rbadge approved" title="Re-enters already-approved flow — click to jump there">↪ ✓</span>'
          : '<span class="rbadge partial" title="Re-enters flow — click to jump there">↪</span>';
        return `<button type="button" id="node-${i}" class="node goto-stub ${n.id === node.id ? 'on' : ''} ${leaf.chain.includes(n) ? 'path' : ''} ${dim ? 'dim' : ''} ${hits.has(n) ? '' : 'muted'}" data-node="${target.id}" title="Re-enters &quot;${esc(target.title)}&quot;${approved ? ' (already approved)' : ''}" style="padding-left:${8 + depth * 14}px"><span class="stub-icon">↪</span><span class="ntitle">${esc(target.title)}</span>${pill}</button>`;
      }
      const badgeText = rs === 'approved' ? '✓' : rs === 'needs_change' ? 'fix' : rs === 'question' ? '?' : rs === 'answered' ? '?✓' : hasRedo(n, rs) ? '↻' : '';
      const badgeTitle = rs === 'approved' ? 'Approved' : rs === 'needs_change' ? 'Needs change' : rs === 'question' ? 'Question open' : rs === 'answered' ? 'Question answered — click to read & acknowledge' : rs === 'changed' ? 'Changed — re-review' : rs === 'updated' ? 'Updated — re-review' : rs === 'needs_review' ? `Requirement reworded since approval — needs review: ${staleOf(n).map((x) => `${x.req} (${x.label})`).join(', ')}` : '';
      const badge = badgeText ? `<span class="rbadge ${rs}" title="${badgeTitle}">${badgeText}</span>` : '';
      return `<button type="button" id="node-${i}" class="node ${n.id === node.id ? 'on' : ''} ${leaf.chain.includes(n) ? 'path' : ''} ${dim ? 'dim' : ''} ${hits.has(n) ? '' : 'muted'}" data-node="${n.id}" style="padding-left:${8 + depth * 14}px"><span class="dot ${A.status[n.id]}"></span><span class="ntitle">${esc(n.title)}</span>${drift(findingsOf(n).length)}${badge}</button>`;
    }
    const sections = [];
    let previousWorld;
    for (const group of visibleScenarios()) {
      if (!group.scenes.some(n => hits.has(n))) continue;
      // Heading: the act on the left with its world (the setting) small on the right; no act, the world alone.
      const world = group.scenes[0].world;
      const actName = group.scenes[0].act;
      const headKey = `${actName || ''}|${world}`;
      let html = headKey === previousWorld ? '' : actName
        ? `<div class="world-name act-name"><span>${esc(actName)}</span><span class="world-of">(${esc(world)})</span></div>`
        : `<div class="world-name">${esc(world)}</div>`;
      previousWorld = headKey;
      if (group.happy) {
        html += row(group.happy, 0);
        const errors = group.errors.filter(n => hits.has(n));
        if (errors.length) {
          const open = filtering || expandedErrors.has(group.key);
          const errStatuses = errors.map(reviewStatusOf);
          const counts = [
            ['needs_change', 'fix', errStatuses.filter((s) => s === 'needs_change').length],
            ['question', '?', errStatuses.filter((s) => s === 'question').length],
            ['answered', '?✓', errStatuses.filter((s) => s === 'answered').length],
            ['needs_review', '↻', errors.filter((n, i) => hasRedo(n, errStatuses[i])).length],
          ].filter(([, , count]) => count > 0);
          const summaryBadges = counts.map(([cls, label, count]) => ` <span class="rbadge ${cls}">${count > 1 ? `${count} ` : ''}${label}</span>`).join('');
          html += `<details class="error-paths" data-errors="${esc(group.key)}" ${open ? 'open' : ''}><summary>Error paths (${errors.length})${drift(errors.reduce((k, n) => k + findingsOf(n).length, 0))}${summaryBadges}</summary>${errors.map(n => row(n, 1)).join('')}</details>`;
        }
      } else {
        html += group.scenes.filter(n => keep.has(n)).map(n => row(n)).join('');
      }
      sections.push(html);
    }
    $('tree').innerHTML = sections.join('') || '<div class="sub">No matching paths.</div>';
    renderReviewSummary();
  }

  function renderReq() {
    const row = filter && A.rows.find((r) => r.id === filter);
    $('reqPanel').hidden = !row;
    if (!row) return;
    const scenes = [...new Map(row.tests.map((t) => [t.node, t.title])).entries()];
    $('reqPanel').innerHTML = `<div><span class="pill">Tag in focus</span><b>${esc(row.id)}</b> <span class="state ${row.state}">${{ holds: 'checks pass', broken: 'check failed' }[row.state] || row.state}</span></div>
      <div class="sub">Tagged on ${esc(row.implementedBy.join(', ') || 'nothing')}.</div>
      <div class="sub">Asserted in ${scenes.length ? scenes.map(([id, t]) => `<button type="button" class="jump" data-node="${id}">${esc(t)}</button>`).join(' ') : 'no scene'}</div>
      <div><button type="button" id="clearReq" data-clear="1">Clear focus</button></div>`;
  }

  function ranges() {
    let at = 0;
    return leaf.chain.map((n) => {
      const r = { n, from: at, to: at + n.own.length };
      at = r.to + 1;
      return r;
    });
  }
  const sceneAt = (p) => (ranges().filter((r) => r.from < p).pop() || ranges()[0]).n;

  // What the steps on screen are for stays at the top of the replay while they scroll under it: the latest human prompt,
  // or the title of the scene until it has a prompt of its own. The next one pushes it out and takes its place.
  // A scene that opens on a prompt leaves that to its prompt: its title goes by underneath. Only when the reader is
  // taken to such a title (`cleared`) does it push the old prompt out itself, so that nothing covers it.
  let cleared = null;
  let pins = []; // { step, kind, text, said } in order: what is pinned from that step on; said is the prompt a scene carries on from
  let sceneStep = {}; // a scene's title row carries the scene, not its step
  function findPins(events) {
    pins = [];
    sceneStep = {};
    let scene = null;
    let said = '';
    const opensOnPrompt = (i) => (events.slice(i + 1).find((e) => e.type !== 'note') || {}).type === 'user';
    const pinScene = (step) => pins.push({ step, kind: said ? (scene.node === node.id ? 'Selected scene' : 'Scene') : 'Session start', text: scene.title, said });
    for (const [i, ev] of events.entries()) {
      if (ev.type === 'user') {
        said = ev.text;
        pins.push({ step: ev.step, kind: 'Prompt', text: ev.text });
      } else if (ev.type === 'scene') {
        scene = ev;
        sceneStep[ev.node] = ev.step;
        if (said && opensOnPrompt(i)) pins.push({ step: ev.step, opens: ev.node });
        else pinScene(ev.step);
      } else if (ev.type === 'session' && !ev.actor && said) {
        said = '';
        pinScene(ev.step);
      }
    }
  }
  const stepOf = (el) => (el.dataset.step !== undefined ? Number(el.dataset.step) : sceneStep[el.dataset.scene] ?? null);
  function setPin(p) {
    $('pin').hidden = !p || !!p.opens;
    if ($('pin').hidden) return 0;
    const human = p.kind === 'Prompt';
    $('pin').querySelector('.kind').textContent = p.kind;
    const box = $('pin').querySelector('.cell').firstElementChild;
    box.className = human ? 'screen' : 'pin-scene';
    box.textContent = human ? `> ${p.text}` : p.text;
    if (p.said) box.insertAdjacentHTML('beforeend', `<div class="pin-said">&gt; ${esc(p.said)}</div>`);
    return $('pin').firstElementChild.offsetHeight;
  }
  function drawPin() {
    if (isDemoMode()) { setPin(null); return; }
    const top = $('scroller').getBoundingClientRect().top;
    const rows = [...$('rows').children];
    if (cleared) {
      // Back to the usual way where both show the same: the old prompt whole again, or the new one in its place.
      const title = rows.findIndex((el) => el.dataset.scene === cleared);
      const own = rows.slice(title + 1).find((el) => pins.some((p) => p.kind && p.step === stepOf(el)));
      if (title < 0 || rows[title].getBoundingClientRect().top - top > 200 || (own && own.getBoundingClientRect().top < top - 1)) cleared = null;
    }
    const active = pins.filter((p) => !p.opens || p.opens === cleared);
    const at = rows.findIndex((el) => el.getBoundingClientRect().bottom > top + 1);
    if (at < 0 || (at === 0 && rows[0].getBoundingClientRect().top >= top)) { setPin(null); return; }
    // A title or prompt that is still whole at the top speaks for itself.
    if (rows[at].getBoundingClientRect().top >= top - 1 && active.some((p) => p.step === stepOf(rows[at]))) { setPin(null); return; }
    // A row that is no step of its own (a fold, the end of a scene) belongs to the steps before the next one.
    const next = rows.slice(at + 1).map(stepOf).find((x) => x !== null);
    const until = stepOf(rows[at]) !== null ? stepOf(rows[at]) + 1 : next ?? Infinity;
    const height = setPin(active.filter((p) => p.step < until).pop());
    const coming = rows.slice(at + 1).find((el) => active.some((p) => p.step === stepOf(el)));
    const room = coming ? coming.getBoundingClientRect().top - top - height : 0;
    $('pin').firstElementChild.style.transform = room < 0 ? `translateY(${room}px)` : '';
  }
  $('scroller').addEventListener('scroll', drawPin, { passive: true });
  window.addEventListener('resize', drawPin);
  function alignTop(el) {
    const sc = $('scroller');
    if (el.dataset.scene) cleared = el.dataset.scene;
    sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    drawPin();
  }

  // Puts the top of a row right under what is pinned there.
  function alignUnderPin(el) {
    alignTop(el);
    for (let i = 0; i < 2; i += 1) { // the second time for a pin of another height
      const pin = $('pin').hidden ? 0 : $('pin').firstElementChild.offsetHeight;
      $('scroller').scrollTop += el.getBoundingClientRect().top - $('scroller').getBoundingClientRect().top - pin;
      drawPin();
    }
  }

  function snap() {
    const sc = $('scroller');
    const el = sc.querySelector(`[data-scene="${node.id}"]`);
    if (!el) return;
    // Only as much room as it takes to lift this scene to the top, so it never adds to the room rows already have.
    const spacer = $('spacer');
    spacer.style.height = '0px';
    const below = sc.scrollHeight - sc.scrollTop - (el.getBoundingClientRect().top - sc.getBoundingClientRect().top);
    if (!sc.classList.contains('at-end')) spacer.style.height = `${Math.max(0, sc.clientHeight - below)}px`;
    alignTop(el);
  }

  function demoEntryHTML(ev) {
    if (ev.type === 'turn-end') return ''; // pinned bottom prompt shows idle/working state
    if (ev.type === 'note') {
      return `<div class="demo-entry demo-note-wrap" data-step="${ev.step}"><div class="demo-note"><span class="demo-note-badge">✦</span><span>${fmtNote(ev.text)}</span></div></div>`;
    }
    if (ev.type === 'goto') {
      const targetNode = ev.target ? ns.find((n) => n.id === ev.target) : null;
      const st = targetNode ? reviewStatusOf(targetNode) : null;
      const badge = st === 'approved' ? ' <span class="rbadge approved">✓ already approved</span>' : '';
      const btn = targetNode ? `<button type="button" class="jump on" data-node="${targetNode.id}">↻ ${esc(targetNode.title)} →</button>` : esc(ev.targetTitle);
      return `<div class="demo-entry" data-step="${ev.step}"><div class="demo-content"><div class="t-hook">↻ ${esc(ev.label)} ${btn}${badge}</div></div></div>`;
    }
    if (ev.actor) return '';
    const u = ev.type === 'session'
      ? `<div class="t-banner">${bannerHTML(ev.banner || S.bannerOf(harnessId))}  session ${esc(ev.session)}</div>`
      : userCell(ev);
    if (!u) return '';
    const kind = ev.type === 'hook' ? `hook · ${ev.event}` : KIND[ev.type] || ev.type;
    const ownerScene = leaf ? sceneAt(ev.step) : null;
    const rec = ownerScene && (reviewState.paths || {})[ownerScene.pathKey];
    const hasStepRec = rec && rec.stepRef && rec.stepRef.step === ev.step && rec.stepRef.type === ev.type;
    const isFlagged = hasStepRec && rec.status === 'needs_change';
    const isQuestion = hasStepRec && rec.status === 'question';
    const isAnswered = hasStepRec && rec.status === 'answered';
    const stepLabel = ev.tool ? `${kind}: ${ev.tool}` : ev.event ? `${kind}: ${ev.event}` : ev.skill ? `${kind}: ${ev.skill}` : ev.prompt ? `${kind}: ${ev.prompt}` : kind;
    const noteMode = isQuestion || isAnswered ? 'question' : 'needs_change';
    const noteBanner = isAnswered
      ? `<div class="row-flag-note is-answered"><div class="qa-body"><div><strong>Question:</strong> <span>${esc(rec.note)}</span></div><div class="qa-answer"><strong>Answer:</strong> <span>${esc(rec.answer)}</span></div></div><span class="note-actions"><button type="button" class="scene-btn tick" data-accept-flag="${ownerScene.id}" title="Accept: approve this scene at its current trace and keep the note as resolved history">✓ Accept</button><button type="button" class="scene-btn done" data-clear-flag="${ownerScene.id}">✓ Answers my question</button><button type="button" class="scene-btn" data-flag-mode="question" data-followup="1" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}">Ask follow-up</button></span></div>`
      : (isFlagged || isQuestion) && rec.note
        ? `<div class="row-flag-note ${isQuestion ? 'is-question' : ''}"><strong>${isQuestion ? 'Question:' : 'Flagged:'}</strong> <span class="note-text">${esc(rec.note)}</span><span class="note-actions"><button type="button" class="scene-btn" data-flag-mode="${noteMode}" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}">Edit</button><button type="button" class="scene-btn tick" data-accept-flag="${ownerScene.id}" title="Accept: approve this scene at its current trace and keep the note as resolved history">✓ Accept</button><button type="button" class="scene-btn" data-clear-flag="${ownerScene.id}">Clear</button></span></div>`
        : '';
    return `<div class="demo-entry ${isFlagged ? 'flagged' : ''} ${isQuestion ? 'questioned' : ''} ${isAnswered ? 'answered' : ''}" data-step="${ev.step}"><div class="demo-content">${u}</div><span class="row-actions"><button type="button" class="det-btn" data-detail-step="${ev.step}" title="Inspect this step in Replay (Details) mode">ⓘ Details</button><button type="button" class="ask-btn" data-flag-mode="question" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}" title="Ask a question about this step">? Question</button><button type="button" class="flag-btn" data-flag-mode="needs_change" data-flag-step="${ev.step}" data-flag-type="${esc(ev.type)}" data-flag-label="${esc(stepLabel)}" title="Flag this step as needing change">⚑ Flag</button></span>${noteBanner}${resolvedBanner(ownerScene, ev)}</div>`;
  }

  // The Monitor and hook watchers of the events replayed so far (#11274): running from the step that
  // starts one until the push that ends it; the step that fires it shows it once as "fired".
  function watcherIndicators(events) {
    const ws = new Map();
    events.forEach((ev, i) => {
      if (ev.type === 'watch' && !(ev.problems && ev.problems.length) && (ev.via === 'monitor' || ev.via === 'hook' || (ev.via === 'command' && ev.call && !ev.caught))) {
        const a = (ev.call && ev.call.args) || {};
        const hk = (ev.config && ev.config.hooks) || {};
        const label = ev.via === 'monitor' ? `Monitor ${ev.id}` : ev.via === 'command' ? `Waiter ${ev.id}` : `asyncRewake hook ${ev.id}`;
        ws.set(ev.id, { id: ev.id, via: ev.via, label, what: ev.via === 'monitor' ? (a.description || ev.event) : ev.via === 'command' ? ev.event : `${Object.keys(hk)[0] || 'SessionStart'}: ${ev.event}`, firedAt: null });
      }
      if (ev.type === 'worker' && !ev.error) {
        const id = `worker:${ev.worker}`;
        if (ev.what === 'start' || ev.what === 'message') ws.set(id, { id, label: ev.worker, what: 'at work', firedAt: null, done: 'reported' });
        else if (ev.what === 'report' && ws.has(id)) ws.get(id).firedAt = i;
        else if (ev.what === 'lost') ws.delete(id);
      }
      if (ev.type === 'session') for (const id of [...ws.keys()]) if (id.startsWith('worker:')) ws.delete(id);
      if (ev.type === 'watch-drop') for (const id of ev.ids) ws.delete(id);
      if (ev.type === 'push' && ev.watcher && ws.has(ev.watcher.id)) ws.get(ev.watcher.id).firedAt = i;
    });
    const last = events.length - 1;
    const shown = [...ws.values()].filter((w) => w.firedAt === null || w.firedAt === last);
    if (!shown.length) return '';
    return `<div class="demo-watchers">${shown.map((w) => w.firedAt === null
      ? `<div class="demo-watcher running" data-watcher="${esc(w.id)}"><span class="w-dot">●</span> ${esc(w.label)} running: ${esc(w.what)}</div>`
      : `<div class="demo-watcher fired" data-watcher="${esc(w.id)}"><span class="w-dot">⚡</span> ${esc(w.label)} ${w.done || 'fired, finished'}</div>`).join('')}</div>`;
  }

  function isDemoMode() {
    return location.hash === '#demo' || isRecordMode;
  }

  function render(scroll) {
    places = new Map();
    placeEvents = null;
    const r = S.run(def, leaf.id, pos, undefined, runOpts());
    const mine = ranges().find((x) => x.n === node);
    if (isDemoMode()) {
      // Alternate-screen TUI: only show events from the active session onward (no `$ claude` shell prompt).
      let lastSessIdx = -1;
      for (let i = r.events.length - 1; i >= 0; i--) {
        if (r.events[i].type === 'session') { lastSessIdx = i; break; }
      }
      const visible = lastSessIdx >= 0 ? r.events.slice(lastSessIdx) : r.events;
      const upcoming = nextStepObj(pos + 1);
      const isPlaying = Boolean(timer || typeTimer);
      const pendingLaunch = upcoming && upcoming.kind === 'start';
      const inShell = (typingState && typingState.kind === 'shell')
        || lastSessIdx < 0
        || pendingLaunch
        || (visible.length > 0 && visible.every((e) => e.type === 'session' || e.type === 'tools' || (e.type === 'hook' && !e.user)));
      const launchCmdOf = (env) => S.launchCommand(harnessId, selection(), env);
      const shellCmd = typingState && typingState.kind === 'shell'
        ? `${typingState.text.slice(0, typingState.shown)}${typingState.pressingEnter ? ' ↵' : ''}`
        : pendingLaunch
          ? (isPlaying ? '' : launchCmdOf(upcoming.env))
          : lastSessIdx < 0
            ? ''
            : launchCmdOf(visible[0] && visible[0].env);
      const entries = inShell
        ? `<div class="demo-entry"><div class="demo-content"><div class="t-prompt">$ ${esc(shellCmd)}<span class="p-cur" style="vertical-align:-2px;margin-left:2px"></span></div></div></div>`
        : visible.map(demoEntryHTML).filter(Boolean).join('');
      const lastEv = visible[visible.length - 1];
      const watchersHTML = watcherIndicators(r.events);
      const busy = !inShell && !typingState && !r.idle && lastEv && lastEv.type !== 'scene' && lastEv.type !== 'session';
      const inputContent = typingState && typingState.kind === 'prompt'
        ? `<span class="p-gt">&gt;</span><span>${esc(typingState.text.slice(0, typingState.shown))}</span><span class="p-cur"></span>${typingState.pressingEnter ? '<span class="t-dim" style="margin-left:auto">↵ Enter</span>' : ''}`
        : (busy ? `<span class="p-busy">${esc(S.bannerOf(harnessId).glyph)} Working…</span>` : '<span class="p-gt">&gt;</span><span class="p-cur"></span><span class="t-dim">Try asking anything…</span>');
      const shellStatus = typingState && typingState.kind === 'shell'
        ? (typingState.pressingEnter ? 'Enter ↵' : 'typing…')
        : pendingLaunch && !isPlaying
          ? `ready to launch ${esc(hLabel())} (next step)`
          : lastSessIdx < 0 && !isPlaying
            ? 'press Play or Step to start'
            : `launching ${esc(hLabel())}…`;
      const footerHTML = inShell
        ? `<div class="demo-footer"><div class="demo-status"><span>bash — ${shellStatus}</span><span>step ${pos}</span></div></div>`
        : `<div class="demo-footer"><div class="demo-input">${inputContent}</div><div class="demo-status"><span>${esc(hLabel())} · ${esc(def.name)}</span>${watchersHTML}<span>${r.session ? `session ${esc(r.session)}` : 'not started'} · ? for shortcuts</span></div></div>`;
      const envTag = lastSessIdx >= 0 && Object.keys(r.events[lastSessIdx].env || {}).length
        ? ` (${Object.entries(r.events[lastSessIdx].env).map(([k, v]) => `${k}=${v}`).join(' ')})`
        : '';
      $('rows').innerHTML = `<div class="demo-window">
        <div class="demo-chrome"><span class="demo-dot r"></span><span class="demo-dot y"></span><span class="demo-dot g"></span><span class="demo-title">${esc(inShell ? 'bash' : hLabel())} — ${esc(def.server)}${esc(envTag)}</span></div>
        <div class="demo-body" id="demoBody">${entries || '<div class="t-dim">Press Play or Step to start the session…</div>'}</div>
        ${footerHTML}
      </div>`;
      const body = $('demoBody');
      if (body) body.scrollTop = body.scrollHeight;
    } else {
      const one = (ev) => {
        const hit = filter && ((ev.reqs || []).includes(filter) || ev.req === filter);
        const own = mine && ev.step >= mine.from && ev.step <= mine.to;
        return rowHTML(ev).replace(/class="row(?! band fork)/, `class="row ${own ? 'own' : ''}${hit ? ' hit' : ''}`);
      };
      const html = replayHTML(r, one);
      $('rows').innerHTML = html || '<div class="row band note">Step 0. Press play.</div>';
      cutParts();
      if (fresh && newestRow()) newestRow().classList.add('fresh');
    }
    // One line: the scenario and the scene the path ends on; the tree and the tooltip have what is between.
    const route = [leaf.world, ...leaf.chain.map((n) => n.title)];
    $('path').textContent = (route.length > 3 ? [route[0], '…', route[route.length - 1]] : route).join(' › ');
    $('path').title = route.join(' › ');
    $('slider').max = r.total;
    $('slider').value = pos;
    $('counter').textContent = `step ${pos} of ${r.total}`;
    window.__REHEARSAL_DEMO_POS__ = pos;
    window.__REHEARSAL_DEMO_TOTAL__ = r.total;
    $('play').textContent = (timer || typeTimer) ? 'Pause' : 'Play';
    // Failure-only: silent while every check passes, names the count when any fails.
    const bad = r.checks.filter((c) => !c.pass).length;
    $('verdict').hidden = !bad;
    $('verdict').textContent = bad ? `${bad} check${bad === 1 ? '' : 's'} failed` : '';
    const atEnd = pos >= r.total;
    $('scroller').classList.toggle('at-end', atEnd);
    if (atEnd) $('spacer').style.height = '0px';
    renderLedgerFoot();
    renderTree();
    findPins(r.events);
    drawPin();
    if (scroll && !isDemoMode()) {
      const last = newestRow();
      if (last) {
        const sc = $('scroller');
        const box = sc.getBoundingClientRect();
        const row = last.getBoundingClientRect();
        // Put the top of the newest row on the reading line, so the eye stays in one place and each step
        // starts there however tall it is. The pane has room below the last row for this (page.html).
        const top = sc.scrollTop + (row.top - box.top) - box.height * READ_LINE;
        const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        sc.scrollTo({ top: Math.max(0, top), behavior: fresh && !calm ? 'smooth' : 'auto' });
      }
    }
  }

  const total = () => S.run(def, leaf.id, 0, undefined, runOpts()).total;
  function go(n) {
    const next = Math.max(0, Math.min(total(), n));
    fresh = next === pos + 1;
    pos = next;
    foldChoice.set(sceneAt(pos).pathKey, false); // a scene being stepped through stays open
    render(true);
    fresh = false;
  }
  function halt() {
    clearTimeout(timer);
    clearInterval(typeTimer);
    timer = null;
    typeTimer = null;
    typingState = null;
    $('rows').classList.remove('playing');
  }

  function nextStepObj(nextPos) {
    const flat = [];
    for (const n of leaf.chain) flat.push({ kind: 'scene', node: n }, ...n.own);
    return flat[nextPos - 1] || null;
  }

  function schedulePlay() {
    if (pos >= total()) {
      halt();
      window.__REHEARSAL_DEMO_DONE__ = true;
      return render(false);
    }
    const nextPos = pos + 1;
    const st = nextStepObj(nextPos);
    if (isDemoMode() && st && (st.kind === 'start' || st.kind === 'user')) {
      // The launch command is the adapter's, for the selected mode, with the step's environment.
      const text = st.kind === 'start' ? S.launchCommand(harnessId, selection(), st.env) : st.text;
      typingState = { kind: st.kind === 'start' ? 'shell' : 'prompt', text, shown: 0, pressingEnter: false };
      render(false);
      const stepMs = Math.max(14, Math.min(34, Math.floor(850 / Math.max(1, text.length))));
      typeTimer = setInterval(() => {
        if (!typingState) { clearInterval(typeTimer); typeTimer = null; return; }
        if (typingState.shown < typingState.text.length) {
          typingState.shown += 1;
          render(false);
        } else if (!typingState.pressingEnter) {
          typingState.pressingEnter = true;
          render(false);
          clearInterval(typeTimer);
          typeTimer = null;
          timer = setTimeout(() => {
            typingState = null;
            go(nextPos);
            if (pos < total()) timer = setTimeout(schedulePlay, 900);
            else { halt(); window.__REHEARSAL_DEMO_DONE__ = true; render(false); }
          }, 260);
        }
      }, stepMs);
      return;
    }
    go(nextPos);
    if (pos < total()) {
      // Recordings keep the fixed beat; a person watching gets time in proportion to what the step shows.
      const hold = isDemoMode() ? 1000 : dwellMs();
      $('rows').style.setProperty('--dwell', hold + 'ms');
      $('rows').classList.add('playing');
      timer = setTimeout(schedulePlay, hold);
    } else { halt(); window.__REHEARSAL_DEMO_DONE__ = true; render(false); }
  }
  function revealScene(n) {
    const group = scenarios.find(g => g.scenes.includes(n));
    if ($('scenarioFilter').value && group) $('scenarioFilter').value = group.key;
    if (group?.errors.includes(n)) expandedErrors.add(group.key);
  }

  const reviewTarget = n => def.reviewPaths?.length ? n : leafOf(n);

  function select(id, { toFeedback = false } = {}) {
    halt();
    foldChoice.clear();
    node = ns.find((n) => n.id === id) || ns[0];
    revealScene(node);
    leaf = reviewTarget(node);
    pos = isDemoMode() ? 0 : total();
    render(false);
    snap();
    if (toFeedback) showFeedback(node);
    simLinks.scene(node.pathKey);
  }

  // A scene's name in the menu opens the scene; its review badge (↻, fix, ?) opens the step the feedback was
  // left on. Returns false when there is no such step to show.
  function showFeedback(n) {
    const rec = n && (reviewState.paths || {})[n.pathKey];
    const st = reviewStatusOf(n);
    if (!rec || isDemoMode()) return false;
    const ref = ['needs_change', 'question', 'updated', 'answered'].includes(st) ? rec.stepRef
      : st === 'changed' ? redoRef(n) : null;
    const row = st === 'needs_review' ? $('rows').querySelector('.expect .rbadge.needs_review')
      : ref && $('rows').querySelector(`[data-step="${ref.step}"] .row-flag-note:not([data-scene-note])`);
    return row ? showNote(row) : false;
  }

  function showFinding(n) {
    const row = !isDemoMode() && findingsOf(n).map((f) => $('rows').querySelector(`[data-finding~="${f.id}"]`)).find(Boolean);
    return row ? showNote(row) : false;
  }

  function showNote(row) {
    const sc = $('scroller');
    const el = row.closest('[data-step]') || row.closest('.row');
    // The note sits at the foot of the step it is about: start at the step. When the two do not fit together, a
    // finding still starts at the step, where the agent left the script, and a person's note is brought in whole.
    alignUnderPin(el);
    const over = el.getBoundingClientRect().bottom - (sc.getBoundingClientRect().bottom - $('ledgerFoot').offsetHeight);
    if (over > 0 && !row.matches('[data-finding]')) sc.scrollTop += over;
    el.classList.add('hit');
    setTimeout(() => el.classList.remove('hit'), 2400);
    return true;
  }

  // Avatars: a person looks like a person, an agent like a robot, a service like a node graph.
  // The look is picked from the persona's name, so the same persona always gets the same face and two
  // personas get different ones. A persona can say what it is with avatar: 'human' | 'robot' | 'service'.
  const AV_HUMAN_WORDS = ['operator', 'human', 'lead', 'patron', 'librarian', 'member', 'user', 'owner', 'person', 'customer', 'developer', 'engineer', 'reviewer', 'admin', 'manager', 'student', 'teacher', 'analyst', 'researcher', 'reader', 'author', 'clerk', 'staff'];
  const AV_SERVICE_WORDS = ['service', 'peer', 'ops', 'monitor', 'system', 'server', 'database', 'registry'];
  function avatarHash(s) {
    let h = 2166136261;
    for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  // Pick one entry from a list using separate bits of the hash, so the choices vary independently.
  const avPick = (h, shift, list) => list[(((h >>> shift) ^ (h >>> (shift + 7))) >>> 0) % list.length];

  function personaKind(p) {
    const named = (def.intent?.personas || []).find((x) => p && x.name === p.name);
    const k = String((p && p.avatar) || (named && named.avatar) || (p && p.name) || '').toLowerCase();
    if (k === 'human' || k === 'robot' || k === 'service') return k;
    if (AV_HUMAN_WORDS.some((w) => k.includes(w))) return 'human';
    if (AV_SERVICE_WORDS.some((w) => k.includes(w))) return 'service';
    return 'robot';
  }

  function humanAvatar(h) {
    const bg = avPick(h, 0, [['#2b5a8a', '#172a42'], ['#8a4b2b', '#42241a'], ['#2b8a6a', '#173a2e'], ['#7a2b8a', '#341742'], ['#8a7a2b', '#423a17'], ['#8a2b4b', '#421725']]);
    const skin = avPick(h, 3, ['#f6d3b3', '#e8b48a', '#c98e62', '#a56b43', '#7a4a2e', '#fbe0c8']);
    const hair = avPick(h, 6, ['#2a1a12', '#5a3a22', '#c9a24a', '#8a8f96', '#a8431f', '#111418']);
    const top = avPick(h, 9, ['#6aa5e3', '#e38a6a', '#6ae3b0', '#c98ae3', '#e3d36a', '#e36a8a']);
    const style = (h >>> 12) % 6;
    const glasses = ((h >>> 17) & 3) === 0;
    const id = 'avH' + h.toString(36);
    const back = { // hair behind the head
      1: `<path d="M15 20c0-9 3.8-13 9-13s9 4 9 13v13h-5v-9H20v9h-5z" fill="${hair}"/>`, // long
      3: `<circle cx="24" cy="9" r="4.2" fill="${hair}"/>`, // bun
    }[style] || '';
    const front = [
      `<path d="M16 18c0-6 3.4-9 8-9s8 3 8 9c-2.4-3-5.2-4.4-8-4.4S18.4 15 16 18z" fill="${hair}"/>`, // short
      `<path d="M16 19c-.4-7 3.2-10.4 8-10.4s8.4 3.4 8 10.4c-1.4-4.6-4-6.4-8-6.4s-6.6 1.8-8 6.4z" fill="${hair}"/>`, // long
      `<g fill="${hair}"><circle cx="17.5" cy="14" r="3.6"/><circle cx="22" cy="11.2" r="3.8"/><circle cx="27" cy="11.4" r="3.8"/><circle cx="30.8" cy="14.6" r="3.4"/></g>`, // curly
      `<path d="M16 18c0-6 3.4-8.6 8-8.6s8 2.6 8 8.6c-3-1.6-5.4-3-8-3s-5 1.4-8 3z" fill="${hair}"/>`, // bun front
      '', // bald
      `<path d="M15.5 18.5c0-6.4 3.6-9.6 8.5-9.6s8.5 3.2 8.5 9.6l-2.2-3.2c-2 1.2-4 1.6-6.3 1.6s-4.3-.4-6.3-1.6z" fill="${hair}"/><rect x="14.6" y="17" width="18.8" height="2.6" rx="1.3" fill="#e8e8ea" opacity=".0"/>`, // swept
    ][style];
    const specs = glasses ? `<g fill="none" stroke="#1a1f26" stroke-width="1.2"><circle cx="20.6" cy="20.2" r="2.6"/><circle cx="27.4" cy="20.2" r="2.6"/><path d="M23.2 20.2h1.6"/></g>` : '';
    return `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg[0]}"/><stop offset="100%" stop-color="${bg[1]}"/></linearGradient></defs><rect width="48" height="48" fill="url(#${id})"/>${back}<path d="M9 48c1-10 7-14 15-14s14 4 15 14z" fill="${top}"/><rect x="21" y="27" width="6" height="8" rx="2.5" fill="${skin}"/><ellipse cx="24" cy="20" rx="7.8" ry="8.6" fill="${skin}"/>${front}<circle cx="20.8" cy="20.4" r="1" fill="#1a1f26"/><circle cx="27.2" cy="20.4" r="1" fill="#1a1f26"/><path d="M21.4 24.4c1.6 1.4 3.6 1.4 5.2 0" fill="none" stroke="#1a1f26" stroke-width="1.1" stroke-linecap="round"/>${specs}</svg>`;
  }

  function robotAvatar(h) {
    const bg = avPick(h, 0, [['#1d6b57', '#0f2f28'], ['#5b4fa8', '#1f1a3d'], ['#a8602b', '#3d2210'], ['#2b6aa8', '#10253d'], ['#a82b5b', '#3d1022'], ['#6a7a2b', '#272f10']]);
    const body = avPick(h, 3, ['#c9d3dc', '#9fb3c4', '#e0c28a', '#a7d4c4', '#d4a7c8', '#b7b7ee']);
    const glow = avPick(h, 6, ['#5af0c4', '#ffd25a', '#ff7a7a', '#6ac7ff', '#d58aff', '#9dff6a']);
    const antenna = (h >>> 9) % 4;
    const eyes = (h >>> 12) % 4;
    const mouth = (h >>> 15) % 3;
    const id = 'avR' + h.toString(36);
    const ant = [
      `<path d="M24 14V8" stroke="${body}" stroke-width="1.8"/><circle cx="24" cy="7" r="2.4" fill="${glow}"/>`,
      `<path d="M19 14l-3-6M29 14l3-6" stroke="${body}" stroke-width="1.8" stroke-linecap="round"/><circle cx="15.6" cy="7" r="1.7" fill="${glow}"/><circle cx="32.4" cy="7" r="1.7" fill="${glow}"/>`,
      `<path d="M24 14V9l4-2" stroke="${body}" stroke-width="1.8" stroke-linejoin="round" fill="none"/>`,
      '',
    ][antenna];
    const eye = [
      `<circle cx="19.2" cy="23" r="3" fill="#0d1218"/><circle cx="28.8" cy="23" r="3" fill="#0d1218"/><circle cx="19.2" cy="23" r="1.5" fill="${glow}"/><circle cx="28.8" cy="23" r="1.5" fill="${glow}"/>`,
      `<rect x="15.5" y="20.5" width="17" height="5" rx="2.5" fill="#0d1218"/><rect x="17.5" y="22" width="13" height="2" rx="1" fill="${glow}"/>`,
      `<rect x="16.5" y="20" width="5.6" height="5.6" rx="1" fill="${glow}"/><rect x="25.9" y="20" width="5.6" height="5.6" rx="1" fill="${glow}"/>`,
      `<circle cx="24" cy="23" r="4.6" fill="#0d1218"/><circle cx="24" cy="23" r="2.2" fill="${glow}"/>`,
    ][eyes];
    const mo = [
      `<path d="M19 30h10M19 32.4h10" stroke="#0d1218" stroke-width="1.3" stroke-linecap="round"/>`,
      `<path d="M19.5 30.2c1.6 2.2 7.4 2.2 9 0" fill="none" stroke="#0d1218" stroke-width="1.4" stroke-linecap="round"/>`,
      `<rect x="19" y="29.4" width="10" height="3.2" rx="1.2" fill="#0d1218"/><path d="M22 29.6v2.8M24 29.6v2.8M26 29.6v2.8" stroke="${body}" stroke-width=".8"/>`,
    ][mouth];
    return `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg[0]}"/><stop offset="100%" stop-color="${bg[1]}"/></linearGradient></defs><rect width="48" height="48" fill="url(#${id})"/>${ant}<rect x="10" y="20" width="3.4" height="9" rx="1.4" fill="${body}"/><rect x="34.6" y="20" width="3.4" height="9" rx="1.4" fill="${body}"/><rect x="12.5" y="14" width="23" height="21" rx="5.5" fill="${body}"/><rect x="21" y="35" width="6" height="3" fill="${body}"/><rect x="13" y="38" width="22" height="10" rx="4" fill="${body}" opacity=".85"/>${eye}${mo}</svg>`;
  }

  function personaAvatar(p) {
    const kind = personaKind(p);
    const h = avatarHash(String((p && p.name) || ''));
    if (kind === 'human') return humanAvatar(h);
    if (kind === 'service') return stockAvatar({ name: 'ops' });
    return robotAvatar(h);
  }

  // The original service avatar, kept for personas that are services.
  function stockAvatar(p) {
    const k = String((p && p.avatar) || (p && p.name) || '').toLowerCase();
    if (k.includes('operator') || k.includes('human') || k.includes('lead')) {
      return `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="avOp" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2b5a8a"/><stop offset="100%" stop-color="#172a42"/></linearGradient></defs><rect width="48" height="48" fill="url(#avOp)"/><circle cx="24" cy="18" r="7.5" fill="#9bc7f5"/><path d="M11 40c1.6-7.5 6.8-11 13-11s11.4 3.5 13 11" fill="#6aa5e3"/><path d="M15.5 17a8.5 8.5 0 0 1 17 0" fill="none" stroke="#dcecff" stroke-width="2" stroke-linecap="round"/><rect x="13" y="16" width="3" height="6" rx="1.5" fill="#dcecff"/><rect x="32" y="16" width="3" height="6" rx="1.5" fill="#dcecff"/></svg>`;
    }
    if (k.includes('service') || k.includes('peer') || k.includes('ops') || k.includes('monitor')) {
      return `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="avSvc" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#6b4b9e"/><stop offset="100%" stop-color="#251a3d"/></linearGradient></defs><rect width="48" height="48" fill="url(#avSvc)"/><circle cx="24" cy="24" r="13" fill="none" stroke="#b998f5" stroke-width="1.6" stroke-dasharray="3 3"/><circle cx="24" cy="24" r="7.5" fill="none" stroke="#d9c4ff" stroke-width="1.8"/><circle cx="24" cy="24" r="3" fill="#f0e6ff"/><path d="M24 24l8-8" stroke="#f0e6ff" stroke-width="2" stroke-linecap="round"/><circle cx="32" cy="16" r="2.2" fill="#e5c07b"/></svg>`;
    }
    return `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="avAg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1d6b57"/><stop offset="100%" stop-color="#0f2f28"/></linearGradient></defs><rect width="48" height="48" fill="url(#avAg)"/><rect x="12" y="14" width="24" height="19" rx="5" fill="#2c8a72" stroke="#8de8ce" stroke-width="1.8"/><circle cx="19.5" cy="23.5" r="2.3" fill="#d8fff3"/><circle cx="28.5" cy="23.5" r="2.3" fill="#d8fff3"/><path d="M24 9v5" stroke="#8de8ce" stroke-width="2" stroke-linecap="round"/><circle cx="24" cy="8.5" r="2" fill="#d8fff3"/><path d="M18 37h12" stroke="#8de8ce" stroke-width="2" stroke-linecap="round"/></svg>`;
  }

  function renderIntent() {
    const el = $('viewIntent');
    if (!el) return;
    const intent = def.intent;
    if (!intent) {
      el.innerHTML = `<div class="intent-hero"><h2>Application Intent</h2><p>No <code>intent</code> block defined in this simulation yet. Add <code>intent: { summary, personas, stories }</code> to describe who uses this application and the stories it exists to serve.</p></div>`;
      return;
    }
    const personasHTML = (intent.personas || []).map((p) => {
      const goals = (p.goals || []).length
        ? `<div class="persona-list-label">Goals</div><ul>${p.goals.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>`
        : '';
      const pains = (p.pains || []).length
        ? `<div class="persona-list-label">Frustrations / Constraints</div><ul>${p.pains.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
        : '';
      return `<article class="persona-card">
        <div class="persona-head"><span class="persona-avatar">${personaAvatar(p)}</span><div class="persona-meta"><h3>${esc(p.name)}</h3>${p.role ? `<span class="persona-role">${esc(p.role)}</span>` : ''}</div></div>
        ${p.description ? `<p class="persona-desc">${esc(p.description)}</p>` : ''}
        ${goals}${pains}
      </article>`;
    }).join('');
    const storiesHTML = (intent.stories || []).map((st) => {
      const links = (st.scenes || []).map((title) => {
        const match = ns.find((n) => n.title === title || n.id === title);
        return match
          ? `<div class="story-scene"><button type="button" class="jump" data-jump-scene="${match.id}" data-jump-mode="replay">→ ${esc(match.title)}</button><button type="button" class="jump" data-jump-scene="${match.id}" data-jump-mode="demo" title="Watch in Demo mode">▶</button></div>`
          : `<div class="story-scene"><span class="sub">${esc(title)}</span></div>`;
      }).join('');
      return `<article class="story-card">
        <div class="story-head">${st.persona ? `<span class="story-avatar" title="${esc(st.persona)}">${personaAvatar({ name: st.persona })}</span>` : ''}<h3>${esc(st.title)}</h3>${st.persona ? `<span class="persona-role">${esc(st.persona)}</span>` : ''}</div>
        <p class="story-narrative">${esc(st.narrative)}</p>
        ${links ? `<div class="story-scenes"><span class="sub">Simulated in:</span><div class="story-scene-list">${links}</div></div>` : ''}
      </article>`;
    }).join('');
    el.innerHTML = `${intent.summary ? `<section class="intent-hero"><h2>Application Intent</h2><p>${esc(intent.summary)}</p></section>` : ''}
      ${personasHTML ? `<section class="intent-sec"><h2>Personas</h2><div class="persona-grid">${personasHTML}</div></section>` : ''}
      ${storiesHTML ? `<section class="intent-sec"><h2>Scenario Stories</h2><div class="story-list">${storiesHTML}</div></section>` : ''}`;
  }

  function initModel(preserveSelection) {
    const prevKey = preserveSelection && node ? node.pathKey : null;
    const prevScroll = preserveSelection ? $('scroller').scrollTop : 0;
    const previousFilter = $('scenarioFilter').value;
    ns = S.nodes(def);
    scenarios = buildScenarios();
    $('scenarioFilter').replaceChildren(new Option('All scenarios', ''), ...scenarios.map(g => new Option(g.title, g.key)));
    if (scenarios.some(g => g.key === previousFilter)) $('scenarioFilter').value = previousFilter;
    A = S.analyze(def, runOpts());
    node = (prevKey && ns.find((n) => n.pathKey === prevKey)) || scenarios[0].scenes[0];
    leaf = reviewTarget(node);
    pos = isDemoMode() ? 0 : total();
    populateHeader();
    renderIntent();
    renderReq();
    render(false);
    if (preserveSelection) $('scroller').scrollTop = prevScroll;
  }

  // Every review change can be undone for as long as the page is open: what each scene's record was before.
  const undoStack = [];
  const recordOf = (pathKey) => (reviewState.paths || {})[pathKey] || null;
  const copyOf = (x) => (x ? JSON.parse(JSON.stringify(x)) : null);
  // A scene someone else has changed since is not ours to put back.
  const undoable = (entry) => entry.scenes.filter((s) => ((recordOf(s.pathKey) || {}).updatedAt || null) === s.savedAt && ns.some((n) => n.pathKey === s.pathKey));
  const lastUndo = () => {
    while (undoStack.length && !undoable(undoStack[undoStack.length - 1]).length) undoStack.pop();
    return undoStack[undoStack.length - 1] || null;
  };
  const undoLabel = (entry) => {
    const scenes = undoable(entry);
    const what = { approved: 'approval', needs_change: 'feedback', question: 'question', unreviewed: 'clearing' }[entry.status] || 'review';
    return scenes.length === 1 ? `${what} of "${ns.find((n) => n.pathKey === scenes[0].pathKey).title}"` : `${what} of ${scenes.length} scenes`;
  };

  async function undoReview(entry, scenes) {
    if (!scenes.length) return;
    halt();
    const back = scenes.map(({ pathKey, before }) => (before
      ? { pathKey, status: before.status, note: before.note || '', answer: before.answer || '', traceHash: before.traceHash, stepRef: before.stepRef || null, resolved: before.resolved || [], ...(before.status === 'approved' ? { reqStamps: before.reqStamps || {} } : {}) }
      : { pathKey, status: 'unreviewed', resolved: [] }));
    if (!await setReviewBatch(back, { undo: true })) return; // not saved: the error bar says why, and undo is still there
    if (entry) entry.scenes = entry.scenes.filter((s) => !scenes.includes(s));
    // The save gave the restored record a new time: carry it to the change before this one, so undo can go on.
    for (const s of scenes) {
      const was = (s.before && s.before.updatedAt) || null;
      const now = (recordOf(s.pathKey) || {}).updatedAt || null;
      for (const e of undoStack) for (const x of e.scenes) if (x.pathKey === s.pathKey && x.savedAt === was) x.savedAt = now;
    }
    renderLedgerFoot();
    for (const s of scenes) foldChoice.delete(s.pathKey);
    // Show what was put back, going to its path if another one is open.
    const first = ns.find((n) => n.pathKey === scenes[0].pathKey);
    if (!leaf.chain.includes(first)) return select(first.id);
    render(false);
    const el = $('rows').querySelector(`[data-scene="${first.id}"]`);
    if (el) alignTop(el);
  }
  function undoLast() {
    const entry = lastUndo();
    if (entry) undoReview(entry, undoable(entry));
  }
  // Undo on one approved scene. An approval from before this page was opened has no earlier record to go back to.
  // If it was an Accept, the feedback it closed (stamped at that moment) is reopened as addressed, to be looked at
  // again; if not, the scene becomes unreviewed. Older accepted history stays.
  function undoApproval(scene) {
    const n = recordOf(scene.pathKey) ? scene : gotoTargetOf(scene) || scene; // a link to a scene shows that scene's approval
    const entry = [...undoStack].reverse().find((e) => undoable(e).some((s) => s.pathKey === n.pathKey));
    if (entry) return undoReview(entry, undoable(entry).filter((s) => s.pathKey === n.pathKey));
    const rec = recordOf(n.pathKey);
    const resolved = (rec && rec.resolved) || [];
    const last = resolved[resolved.length - 1];
    if (last && last.note && Math.abs(Date.parse(rec.updatedAt) - Date.parse(last.at)) < 5000) {
      const status = last.answer ? 'answered' : last.kind === 'question' ? 'question' : 'needs_change';
      return undoReview(null, [{ pathKey: n.pathKey, before: { status, note: last.note, answer: last.answer || '', stepRef: last.stepRef, traceHash: '', resolved: resolved.slice(0, -1) } }]);
    }
    return undoReview(null, [{ pathKey: n.pathKey, before: resolved.length ? { status: 'unreviewed', traceHash: rec.traceHash, resolved } : null }]);
  }

  async function setReviewBatch(items, { undo = false } = {}) {
    const before = items.map((it) => ({ pathKey: it.pathKey, before: copyOf(recordOf(it.pathKey)) }));
    if (isLive) {
      try {
        const res = await fetch('/api/review', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ items }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        reviewState = await res.json();
        $('reloadError').hidden = true;
      } catch (err) {
        $('reloadError').textContent = `Could not save review: live server is not reachable (${err.message}). Restart rehearsal serve and reload.`;
        $('reloadError').hidden = false;
        return false;
      }
    } else {
      for (const it of items) {
        if (it.status === 'unreviewed' && !it.note && !(it.resolved || []).length) delete reviewState.paths[it.pathKey];
        else {
          const resolved = Array.isArray(it.resolved) ? it.resolved : ((reviewState.paths[it.pathKey] || {}).resolved);
          reviewState.paths[it.pathKey] = { status: it.status, note: it.note || '', ...(it.answer ? { answer: it.answer } : {}), traceHash: it.traceHash, stepRef: it.stepRef || null, updatedAt: new Date().toISOString(), ...(it.reqStamps ? { reqStamps: it.reqStamps } : {}), ...(resolved && resolved.length ? { resolved } : {}) };
        }
      }
      saveLocalReview();
      staleMemo.review = null; // the local review is changed in place, so the memo cannot see it
    }
    if (!undo) undoStack.push({ status: items[0].status, scenes: before.map((s) => ({ ...s, savedAt: (recordOf(s.pathKey) || {}).updatedAt || null })) });
    render(false);
    return true;
  }

  // Accept feedback (#11277): approve the scene at its current trace and keep what was asked (and answered)
  // as resolved history on the review record, so the note survives and "Approve full path" is no longer locked.
  async function acceptFeedback(targets) {
    const items = [];
    for (const target of [].concat(targets)) {
      const rec = (reviewState.paths || {})[target.pathKey];
      if (!rec || !hasFeedback(target)) continue;
      const kind = rec.status === 'question' || rec.status === 'answered' ? 'question' : 'needs_change';
      const entry = { at: new Date().toISOString(), kind, note: rec.note || '', ...(rec.answer ? { answer: rec.answer } : {}), stepRef: rec.stepRef || null };
      const resolved = [...(Array.isArray(rec.resolved) ? rec.resolved : []), entry];
      items.push({ pathKey: target.pathKey, status: 'approved', note: '', traceHash: A.hashes[target.id], stepRef: null, reqStamps: A.stamps[target.id], resolved });
    }
    if (items.length) await setReviewBatch(items);
  }

  async function setReview(status, opts = {}) {
    const target = opts.target || leaf;
    const note = opts.note !== undefined ? String(opts.note).trim() : '';
    const traceHash = A.hashes[target.id];
    const stepRef = opts.stepRef !== undefined ? opts.stepRef : null;
    const reqStamps = status === 'approved' ? A.stamps[target.id] : undefined;
    return setReviewBatch([{ pathKey: target.pathKey, status, note, traceHash, stepRef, ...(reqStamps ? { reqStamps } : {}) }]);
  }

  function nextUnreviewedScene() {
    const needs = (n) => {
      const st = reviewStatusOf(n);
      return st === 'unreviewed' || st === 'changed' || st === 'updated' || st === 'needs_review';
    };
    const groups = visibleScenarios();
    const matches = matchingScenes();
    const order = [...groups.flatMap(g => g.happy ? [g.happy] : []),
      ...groups.flatMap(g => g.happy ? [] : g.scenes), ...groups.flatMap(g => g.errors)];
    const index = order.indexOf(node);
    return [...order.slice(index + 1), ...order.slice(0, Math.max(index, 0))]
      .find(n => matches.has(n) && needs(n)) || null;
  }

  function reviewNext() {
    const target = nextUnreviewedScene();
    if (!target) return;
    halt();
    foldChoice.clear();
    const prevChain = leaf ? leaf.chain : [];
    node = target;
    revealScene(target);
    leaf = reviewTarget(target);
    // Find the lowest common ancestor (LCA) between prevChain and the new leaf.chain,
    // then start right at the child scene immediately following that LCA.
    let lcaIdx = -1;
    while (lcaIdx + 1 < prevChain.length && lcaIdx + 1 < leaf.chain.length && prevChain[lcaIdx + 1] === leaf.chain[lcaIdx + 1]) {
      lcaIdx++;
    }
    const branchStart = leaf.chain[Math.min(lcaIdx + 1, leaf.chain.length - 1)] || node;
    const range = ranges().find((r) => r.n === branchStart);
    // Land at the end of the parent (branch point) and play straight away: reviewing is a run of
    // "review next, watch, approve", so no press of Play per scene (#11273). A scene picked from
    // the menu still opens paused.
    pos = range ? range.from : 0;
    const st = reviewStatusOf(target);
    if (st === 'updated' || st === 'answered') {
      // Addressed feedback is read before anything is played: open on it.
      pos = total();
      render(false);
      snap();
      if (showFeedback(target)) return;
      pos = range ? range.from : 0;
    }
    render(true);
    togglePlay();
  }

  // Feedback a reviewer left on a scene (#11275): needs change (or updated since), an open or answered
  // question, or a note. A batch approve would overwrite it, so it is blocked while any exists.
  const hasFeedback = (n) => {
    const rec = (reviewState.paths || {})[n.pathKey];
    // A note on an approved scene records why it was approved; it is not feedback waiting on anyone.
    return !!rec && (['needs_change', 'question', 'answered'].includes(rec.status) || (rec.status !== 'approved' && !!(rec.note && String(rec.note).trim())));
  };

  // A record's note shows on its step. One with no step to show on (an approval note, a note on the whole scene,
  // or a step the path no longer has) shows under the scene's title, so no note is ever invisible.
  function sceneNoteHTML(n) {
    const rec = n && (reviewState.paths || {})[n.pathKey];
    if (!rec || !(rec.note && String(rec.note).trim())) return '';
    const open = ['needs_change', 'question', 'answered'].includes(rec.status);
    const ref = rec.stepRef;
    if (open && ref && S.run(def, leaf.id, total(), undefined, runOpts()).events.some((e) => e.step === ref.step && e.type === ref.type)) return '';
    const label = rec.status === 'approved' ? 'Approval note' : rec.status === 'question' || rec.status === 'answered' ? 'Question' : 'Note';
    return `<div class="row-flag-note ${rec.status === 'approved' ? 'is-resolved' : ''}" data-scene-note="${n.id}"><div class="qa-body"><div><strong>${label}:</strong> <span>${esc(rec.note)}</span></div>${rec.answer ? `<div><strong>Answer:</strong> <span>${esc(rec.answer)}</span></div>` : ''}</div></div>`;
  }

  function renderLedgerFoot() {
    if (!leaf) return;
    const undo = isDemoMode() ? null : lastUndo();
    $('undoReview').hidden = !undo;
    if (undo) $('undoReview').title = `Undo ${undoLabel(undo)} (Ctrl+Z)`;
    const allApproved = leaf.chain.every((n) => reviewStatusOf(n) === 'approved');
    const withFeedback = leaf.chain.filter(hasFeedback);
    const blocked = withFeedback.length > 0;
    const next = nextUnreviewedScene();
    const nextBtn = next
      ? `<button type="button" id="btnReviewNext" title="Jump to ${esc(next.title)} at its parent branch point and play it">Review next →</button>`
      : `<span class="sub">No other paths awaiting review</span>`;
    $('ledgerFoot').innerHTML = `<span class="scene-actions">
        <button type="button" class="${allApproved ? 'scene-btn done' : 'primary'}" id="btnApproveFullPath" ${blocked ? `disabled title="Resolve the feedback first"` : ''}>${allApproved ? '✓ Full path approved' : '✓ Approve full path'}</button>
        ${blocked ? `<span class="warn" id="approveBlocked" data-feedback-scenes>${withFeedback.length} scene${withFeedback.length === 1 ? '' : 's'} on this path ${withFeedback.length === 1 ? 'has' : 'have'} feedback to address: ${withFeedback.map((n) => esc(n.title)).join(', ')}</span>` : ''}
        ${blocked ? `<button type="button" class="scene-btn tick" id="btnAcceptFeedback" title="Approve these scenes at their current trace and keep the notes as resolved history">✓ Accept feedback on this path</button>` : ''}
        ${nextBtn}
      </span>`;
    const btn = $('btnApproveFullPath');
    const accept = $('btnAcceptFeedback');
    if (accept) accept.addEventListener('click', () => acceptFeedback(withFeedback));
    if (btn) {
      btn.addEventListener('click', () => {
        if (leaf.chain.some(hasFeedback)) return;
        const items = leaf.chain.map((n) => {
      const rec = (reviewState.paths || {})[n.pathKey];
      const note = rec && rec.status === 'approved' ? rec.note || '' : ''; // keep why an approved scene was approved
      return { pathKey: n.pathKey, status: 'approved', note, traceHash: A.hashes[n.id], stepRef: null, reqStamps: A.stamps[n.id] };
    });
        setReviewBatch(items);
      });
    }
    const nb = $('btnReviewNext');
    if (nb) nb.addEventListener('click', reviewNext);
  }

  let activeFlag = null;
  function openFlagPopover(btn) {
    if (activeFlag && $('flagPopText').value !== activeFlag.was) { $('flagPopText').focus(); return; } // finish or cancel the note being written first
    const step = Number(btn.dataset.flagStep);
    const mode = btn.dataset.flagMode || 'needs_change';
    const target = flagTarget(step, btn.dataset.flagScene);
    activeFlag = {
      mode,
      step,
      type: btn.dataset.flagType,
      label: btn.dataset.flagLabel,
      target,
    };
    const pop = $('flagPopover');
    // Over the dialog it has to be in it: nothing outside a modal can be used.
    (btn.closest('dialog') || document.body).append(pop);
    const isQ = mode === 'question';
    pop.classList.toggle('is-question', isQ);
    const rec = (reviewState.paths || {})[target.pathKey];
    const isFollowup = btn.dataset.followup === '1';
    $('flagPopTitle').textContent = `${isFollowup ? 'Follow-up question on' : isQ ? 'Question on' : 'Flag'} "${target.title}" · step ${activeFlag.step} (${activeFlag.label})`;
    $('flagPopText').placeholder = isFollowup ? 'Ask a follow-up question about this step…' : isQ ? 'What would you like to ask about this step?' : "What's wrong here and how should it behave?";
    $('flagPopSave').textContent = isQ ? 'Save question' : 'Save feedback';
    $('flagPopText').value = activeFlag.was = isFollowup ? '' : ((rec && rec.status === mode && rec.stepRef && rec.stepRef.step === activeFlag.step && rec.note) || '');
    pop.hidden = false;
    const r = btn.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 190, Math.max(12, r.bottom + 6));
    const left = Math.min(window.innerWidth - 440, Math.max(12, r.right - 420));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
    $('flagPopText').focus();
  }
  function closeFlagPopover() {
    $('flagPopover').hidden = true;
    activeFlag = null;
  }
  $('flagPopClose').addEventListener('click', closeFlagPopover);
  $('flagPopCancel').addEventListener('click', closeFlagPopover);
  $('flagPopSave').addEventListener('click', async () => {
    if (!activeFlag) return;
    const note = $('flagPopText').value.trim();
    const { target, mode } = activeFlag;
    const stepRef = { step: activeFlag.step, type: activeFlag.type, label: activeFlag.label };
    const flag = activeFlag;
    // Open until it is saved, as above; the banner says why it was not.
    if (await setReview(mode, { target, note, stepRef }) && activeFlag === flag) { closeFlagPopover(); if (viewing) drawCall(); }
  });
  $('flagPopText').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFlagPopover(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('flagPopSave').click(); }
  });
  document.addEventListener('mousedown', (e) => {
    const pop = $('flagPopover');
    if ($('flagPopText').value !== (activeFlag && activeFlag.was)) return; // a click elsewhere does not throw words away
    if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('[data-flag-step]')) closeFlagPopover();
  });

  $('harnessSelect').addEventListener('change', (e) => {
    harnessId = e.target.value;
    // A mode or surface the new adapter does not declare falls back to its default.
    const h = S.harnesses[harnessId];
    if (pageSel.mode && !(h.modes || []).includes(pageSel.mode)) pageSel.mode = '';
    if (pageSel.surface && !(h.surfaces || []).includes(pageSel.surface)) pageSel.surface = '';
    initModel(true);
  });
  $('modeSelect').addEventListener('change', (e) => { pageSel.mode = e.target.value; initModel(true); });

  $('tree').addEventListener('click', (e) => {
    const b = e.target.closest('[data-node]');
    if (!b) return;
    select(b.dataset.node, { toFeedback: !!e.target.closest('.rbadge') });
    if (e.target.closest('.fbadge')) showFinding(node);
  });
  $('rows').addEventListener('click', (e) => {
    // The payload itself opens too, unless the reader is selecting text in it.
    if (e.target.closest('[data-io]')) return; // a call, opened below
    const inspector = e.target.closest('.count, .more-lines, .part-pre');
    if (inspector && !(inspector.matches('.part-pre') && String(getSelection()))) {
      const part = inspector.closest('.part');
      if (part) openPart(part);
      else openViewer(inspector.closest('.wire').querySelector('summary').textContent, [document.createTextNode(inspector.closest('.wire').querySelector('.part-pre').textContent)]);
      return;
    }
    const loaded = e.target.closest('[data-loaded]');
    if (loaded) { openLoaded(loaded); return; }
    const doc = e.target.closest('[data-tool-doc]');
    if (doc) {
      showToolDoc(doc.dataset.toolDoc);
      return;
    }
    const app = e.target.closest('[data-approve-node]');
    if (app) {
      const target = ns.find((n) => n.id === app.dataset.approveNode);
      if (target) approveScene(target);
      return;
    }
    const undo = e.target.closest('[data-undo-node]');
    if (undo) {
      const target = ns.find((n) => n.id === undo.dataset.undoNode);
      if (target) undoApproval(target);
      return;
    }
    const fold = e.target.closest('[data-fold-node]');
    if (fold) {
      const target = ns.find((n) => n.id === fold.dataset.foldNode);
      if (target) { foldChoice.set(target.pathKey, !isFolded(target)); render(false); }
      return;
    }
    const det = e.target.closest('[data-detail-step]');
    if (det) {
      const targetStep = Number(det.dataset.detailStep);
      halt();
      foldChoice.set(sceneAt(targetStep).pathKey, false);
      location.hash = '#replay';
      view();
      requestAnimationFrame(() => {
        const el = $('rows').querySelector(`[data-step="${targetStep}"]`);
        if (el) {
          alignUnderPin(el);
          el.classList.add('hit');
          setTimeout(() => el.classList.remove('hit'), 1800);
        }
      });
      return;
    }
    if (e.target.closest('[data-needs]')) {
      needsOpen = !needsOpen;
      render(false);
      return;
    }
    const opens = e.target.closest('[data-open-test]');
    if (opens) {
      location.hash = `#test/${opens.dataset.openTest}`;
      return;
    }
    const verdict = e.target.closest('[data-judge]');
    if (verdict) {
      chooseVerdict(verdict.dataset.judge, verdict.dataset.verdict);
      return;
    }
    const fl = e.target.closest('[data-flag-step]');
    if (fl) {
      openFlagPopover(fl);
      return;
    }
    const acceptBtn = e.target.closest('[data-accept-flag]');
    if (acceptBtn) {
      acceptFeedback(ns.find((n) => n.id === acceptBtn.dataset.acceptFlag) || leaf);
      return;
    }
    const clr = e.target.closest('[data-clear-flag]');
    if (clr) {
      const target = ns.find((n) => n.id === clr.dataset.clearFlag) || leaf;
      setReview('unreviewed', { target });
      return;
    }
    const b = e.target.closest('[data-node]');
    if (b) select(b.dataset.node);
  });
  $('reqPanel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-node]');
    if (b) select(b.dataset.node);
    if (e.target.closest('[data-clear]')) focus(null);
  });
  function focus(id) {
    filter = id;
    renderReq();
    render(false);
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-req]');
    if (!b) return;
    focus(filter === b.dataset.req ? null : b.dataset.req);
  });
  $('viewIntent').addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump-scene]');
    if (!b) return;
    const mode = b.dataset.jumpMode === 'demo' ? '#demo' : '#replay';
    location.hash = mode;
    view();
    select(b.dataset.jumpScene);
  });
  $('viewTools').addEventListener('click', (e) => {
    const copyBtn = e.target.closest('[data-copy-name]');
    if (copyBtn) {
      const name = copyBtn.dataset.copyName;
      copyText(name).then(() => {
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = copiedIconSvg;
        copyBtn.title = `Copied ${name}`;
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = copyIconSvg;
          copyBtn.title = `Copy ${name}`;
        }, 1200);
      });
      return;
    }
    if (e.target.closest('#toolsSort')) {
      if (!latestSpec) return;
      toolsSort = toolsSort === 'alpha' ? 'alpha-desc' : 'alpha';
      updateToolsSortButton();
      renderToolsList(latestSpec);
      return;
    }
    const b = e.target.closest('[data-catalog-kind]');
    if (!b || !latestSpec) return;
    selectedCatalog = { kind: b.dataset.catalogKind, name: b.dataset.catalogName };
    renderToolsDetail(latestSpec);
  });
  $('viewTools').addEventListener('input', (e) => {
    if (e.target.id !== 'toolsSearch' || !latestSpec) return;
    toolsQuery = e.target.value;
    renderToolsList(latestSpec);
  });
  $('viewApi').addEventListener('click', (e) => {
    const copyBtn = e.target.closest('[data-copy-name]');
    if (copyBtn) {
      const name = copyBtn.dataset.copyName;
      copyText(name).then(() => {
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = copiedIconSvg;
        copyBtn.title = `Copied ${name}`;
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = copyIconSvg;
          copyBtn.title = `Copy ${name}`;
        }, 1200);
      });
      return;
    }
    if (e.target.closest('#apiSort')) {
      if (!latestSpec) return;
      apiSort = apiSort === 'alpha' ? 'alpha-desc' : 'alpha';
      updateApiSortButton();
      renderRestApiList(latestSpec);
      return;
    }
    const jumpTool = e.target.closest('[data-api-jump-tool]');
    if (jumpTool && latestSpec) {
      selectedCatalog = { kind: 'tool', name: jumpTool.dataset.apiJumpTool };
      location.hash = '#tools';
      view();
      renderToolsDetail(latestSpec);
      return;
    }
    const jump = e.target.closest('[data-api-jump-scene]');
    if (jump) {
      location.hash = '#replay';
      view();
      select(jump.dataset.apiJumpScene);
      return;
    }
    const b = e.target.closest('[data-api-endpoint]');
    if (!b || !latestSpec) return;
    selectedApi = b.dataset.apiEndpoint;
    renderRestApiDetail(latestSpec);
  });
  $('viewApi').addEventListener('input', (e) => {
    if (e.target.id !== 'apiSearch' || !latestSpec) return;
    apiQuery = e.target.value;
    renderRestApiList(latestSpec);
  });
  function view() {
    const hasApi = Boolean(latestSpec && latestSpec.rest && latestSpec.rest.length);
    const intent = !isRecordMode && location.hash === '#intent';
    const tools = !isRecordMode && location.hash === '#tools';
    const api = !isRecordMode && hasApi && location.hash === '#api';
    const protocol = !isRecordMode && location.hash === '#protocol';
    const test = isLive && !isRecordMode && /^#test\b/.test(location.hash);
    const demo = location.hash === '#demo' || isRecordMode;
    $('tabIntent').className = intent ? 'tab on' : 'tab';
    $('tabReplay').className = (!intent && !demo && !tools && !api && !protocol && !test) ? 'tab on' : 'tab';
    $('tabDemo').className = demo ? 'tab on' : 'tab';
    $('tabTools').className = tools ? 'tab on' : 'tab';
    if ($('tabApi')) {
      $('tabApi').hidden = !hasApi;
      $('tabApi').className = api ? 'tab on' : 'tab';
    }
    $('tabProtocol').className = protocol ? 'tab on' : 'tab';
    $('tabTest').hidden = !isLive;
    $('tabTest').classList.toggle('on', Boolean(test));
    $('viewTest').hidden = !test;
    $('viewIntent').hidden = !intent;
    $('viewTools').hidden = !tools;
    if ($('viewApi')) $('viewApi').hidden = !api;
    $('viewProtocol').hidden = !protocol;
    $('viewReplay').hidden = intent || tools || api || protocol || test;
    document.body.classList.toggle('is-intent', intent);
    document.body.classList.toggle('is-protocol', protocol);
    const main = document.querySelector('.main');
    const enteringDemo = demo && (!main || !main.classList.contains('is-demo'));
    if (main) main.classList.toggle('is-demo', demo);
    if (enteringDemo && leaf && pos >= total()) pos = 0;
    const recBtn = $('btnRecordMp4');
    if (recBtn) recBtn.hidden = !(demo && isLive && !isRecordMode);
    if (leaf && !intent && !tools && !api && !protocol && !test) render(false);
  }
  window.addEventListener('hashchange', view);
  // For the test page (tests-tab.js): one run's finding, judging it, and showing it on the scenario.
  window.rehearsalReplay = {
    esc,
    needsHTML,
    chooseVerdict,
    outcomeHTML,
    verdictHTML,
    finding: (id) => findings.find((f) => f.id === id),
    kind: (type) => KIND[type] || type,
    // The dialog a long result opens in.
    look(title, html) {
      const box = document.createElement('div');
      box.innerHTML = html;
      openViewer(title, [...box.childNodes]);
    },
    // Where a test is in its scenario: every scene on the way to it, with what the user says there.
    scenario(scene) {
      const n = ns.find((x) => x.pathKey === scene);
      if (!n) return null;
      const scenes = [];
      for (const e of S.run(def, n.id).events) {
        const own = e.type === 'scene' && ns.find((x) => x.id === e.node);
        if (own) scenes.push({ scene: own.pathKey, title: e.title, prompts: [] });
        else if (e.type === 'user' && !e.actor && scenes.length) scenes.at(-1).prompts.push(e.text);
      }
      return { group: n.pathKey.split('::')[0], scenes };
    },
    callHTML,
    // What the agent wrote, as it stands on the user's screen.
    said: (text) => `<div class="t-say-row"><span class="t-dot t-say">●</span><div class="md">${S.markdownHTML(text)}</div></div>`,
    useText,
    flagButtons,
    // The steps of the path to a scene, by number, and what the agent sees in front of a tool's name.
    steps(scene) {
      const n = ns.find((x) => x.pathKey === scene);
      const calls = n ? S.run(def, n.id).events.filter((e) => e.type === 'tool' && !e.actor) : [];
      const named = calls.map((e) => { try { return JSON.parse(e.parts[0].text).name.slice(0, -e.tool.length); } catch { return ''; } }).find(Boolean) || '';
      return { at: new Map(calls.map((e) => [e.step, e])), prefix: named };
    },
    show(scene, id, back) {
      const n = ns.find((x) => x.pathKey === scene);
      if (!n) return;
      const f = findings.find((x) => x.id === id);
      if (f) foldChoice.set(f.scene, false);
      const away = location.hash !== '#replay';
      if (away) history.pushState(null, '', '#replay');
      view();
      select(n.id);
      if (f) { foldChoice.set(f.scene, false); render(false); }
      $('backToTest').hidden = false;
      $('backToTest').dataset.to = back;
      const row = $('rows').querySelector(`[data-finding~="${id}"]`);
      if (row) showNote(row);
    },
  };
  $('backToTest').addEventListener('click', (e) => { location.hash = `#test/${e.currentTarget.dataset.to}`; e.currentTarget.hidden = true; });
  $('prev').addEventListener('click', () => { halt(); go(pos - 1); });
  $('next').addEventListener('click', () => { halt(); go(pos + 1); });
  $('first').addEventListener('click', () => { halt(); go(0); });
  $('slider').addEventListener('input', (e) => { halt(); go(Number(e.target.value)); });
  function togglePlay() {
    if (timer || typeTimer) {
      halt();
      return render(false);
    }
    if (pos >= total()) {
      go(ranges().find((x) => x.n === node).from + 1);
      snap();
    }
    timer = setTimeout(schedulePlay, 250);
    render(false);
  }
  $('play').addEventListener('click', togglePlay);
  $('undoReview').addEventListener('click', undoLast);
  $('speed').value = String(speed);
  $('speed').addEventListener('change', (e) => {
    speed = Number(e.target.value) || 1;
    try { localStorage.setItem('rehearsal.speed', String(speed)); } catch {}
  });
  $('closeResult').onclick = () => $('resultViewer').close();
  $('resultViewer').addEventListener('close', () => { viewing = null; document.body.append($('flagPopover')); });
  $('resultViewer').addEventListener('click', (e) => {
    const on = (sel) => e.target.closest(sel);
    let b;
    if ((b = on('[data-flag-step]'))) { openFlagPopover(b); return; }
    if (on('[data-req]')) { $('resultViewer').close(); return; } // the page's own handler then shows its steps
    if (!viewing) return;
    if ((b = on('[data-io]'))) viewing.io = b.dataset.io;
    else if ((b = on('[data-from]'))) viewing.script = b.dataset.from === 'script';
    else return;
    drawCall();
    $('resultBody').scrollTop = 0;
  });
  const callIn = (e) => { const x = e.target.closest('[data-io]'); return x && x.closest('[data-call]') ? x : null; };
  document.addEventListener('click', (e) => {
    const x = callIn(e);
    if (x) openCall(x.closest('[data-call]'), x.dataset.io);
  });
  document.addEventListener('keydown', (e) => {
    if ($('resultViewer').open) return;
    if ($('viewReplay').hidden) return;
    // Typing in a note, answer or search field never drives playback.
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.target.isContentEditable) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && !isDemoMode()) { e.preventDefault(); undoLast(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowRight') { halt(); go(pos + 1); }
    if (e.key === 'ArrowLeft') { halt(); go(pos - 1); }
    // Space on a focused button or link keeps that control's own action.
    if ((e.key === ' ' || e.key === 'Spacebar') && !/BUTTON|A|SUMMARY/.test(e.target.tagName || '')) { e.preventDefault(); togglePlay(); }
  });

  $('tree').addEventListener('toggle', e => {
    const detail = e.target;
    if (!detail.matches('details[data-errors]') || !$('tree').contains(detail)) return;
    if ($('treeSearch').value.trim() || $('treeStatus').value !== 'all') return;
    if (detail.open) expandedErrors.add(detail.dataset.errors);
    else expandedErrors.delete(detail.dataset.errors);
  }, true);
  $('scenarioFilter').addEventListener('change', () => {
    const group = visibleScenarios()[0];
    if ($('scenarioFilter').value && group) select(group.scenes[0].id);
    else { renderTree(); renderLedgerFoot(); }
  });
  function updateFilters() { renderTree(); renderLedgerFoot(); }
  $('treeSearch').addEventListener('input', updateFilters);
  $('treeStatus').addEventListener('change', updateFilters);
  $('treeSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); e.target.value = ''; updateFilters(); }
  });

  if (isLive) {
    $('liveBadge').hidden = false;
    fetch('/api/review').then((r) => r.json()).then((rev) => { reviewState = rev; if (timer || typeTimer) renderTree(); else render(false); }).catch(() => {});
    const redraw = () => { if (timer || typeTimer) renderTree(); else render(false); };
    fetch('/api/findings').then((r) => (r.ok ? r.json() : [])).then((list) => { findings = list; redraw(); }).catch(() => {});
    const es = new EventSource('/events');
    es.addEventListener('findings', (ev) => { showFindings(JSON.parse(ev.data)); redraw(); if (window.rehearsalTests) window.rehearsalTests.redraw(); });
    es.addEventListener('tests', () => window.rehearsalTests.load());
    es.addEventListener('points', (ev) => simLinks.notes(JSON.parse(ev.data)));
    es.addEventListener('reload', (ev) => {
      const payload = JSON.parse(ev.data);
      if (simLinks.moved(payload)) return; // another sim: nothing on the page is about it
      // A save already applied this version: replaying it would drop the new scene's selection.
      if (payload.ok && payload.simSha256 === simSha256) {
        if (payload.review) { reviewState = payload.review; renderTree(); }
        return;
      }
      applySim(payload);
    });
    es.addEventListener('review', (ev) => {
      reviewState = JSON.parse(ev.data);
      renderTree();
    });
    es.addEventListener('record-progress', (ev) => {
      const info = JSON.parse(ev.data);
      const box = $('recordStatus');
      if (!box) return;
      box.hidden = false;
      $('recordFill').style.width = `${Math.max(0, Math.min(100, info.pct || 0))}%`;
    });
  } else {
    reviewState = loadLocalReview();
  }

  // A served page's address names its sim (?sim=) and the scene chosen (?scene=), so a pasted link says what is on screen,
  // and the Load button opens another sim in the same page.
  const simLinks = (() => {
    let booted = null; // the sim this page was first told it shows
    const address = (change) => {
      const url = new URL(location.href);
      change(url.searchParams);
      history.replaceState(history.state, '', url);
    };
    const keyOf = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('');
    async function open(body, note) {
      const res = await fetch('/api/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) { note.textContent = out.error; note.hidden = false; return null; }
      return out.simId;
    }
    async function arrive(want = new URL(location.href).searchParams.get('scene')) {
      if (!want) return false;
      for (const n of ns) {
        if (await keyOf(n.pathKey) === want) { select(n.id); return true; }
      }
      return false;
    }
    // The agent's notes. Nothing moves until the owner presses the button.
    let notes = [];
    const done = new Set(JSON.parse(localStorage.getItem('rehearsal.notesDone') || '[]'));
    const open_ = () => notes.filter((n) => !done.has(n.id)).reverse();
    function drawNotes() {
      const list = open_();
      $('bubble').hidden = !list.length;
      $('bubbleCount').textContent = list.length || '';
      $('bubblePanel').innerHTML = list.map((n) => `<div class="said-note"><p>${esc(n.note)}</p><div>${n.scene ? `<button type="button" class="primary" data-note-go="${esc(n.id)}">Take me there</button>` : '<span></span>'}<button type="button" data-note-done="${esc(n.id)}">Dismiss</button></div></div>`).join('');
    }
    // A run is shown in Test, a scene without one in Replay.
    async function goThere(n) {
      if (n.run) {
        const hash = `#test/${[n.scene, n.run, n.spot].filter(Boolean).join('/')}`;
        if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = hash;
        return;
      }
      location.hash = '#replay';
      if (await arrive(n.scene) && n.step) { $('slider').value = n.step; $('slider').dispatchEvent(new Event('input', { bubbles: true })); }
    }
    $('bubbleBtn').addEventListener('click', () => {
      $('bubblePanel').hidden = !$('bubblePanel').hidden;
      $('bubbleBtn').setAttribute('aria-expanded', String(!$('bubblePanel').hidden));
    });
    $('bubblePanel').addEventListener('click', (e) => {
      const go = e.target.closest('[data-note-go]');
      const gone = e.target.closest('[data-note-done]');
      if (go) { $('bubblePanel').hidden = true; goThere(notes.find((n) => n.id === go.dataset.noteGo)); }
      if (gone) {
        done.add(gone.dataset.noteDone);
        localStorage.setItem('rehearsal.notesDone', JSON.stringify([...done].slice(-100)));
        drawNotes();
      }
    });
    async function list(dir) {
      const res = await fetch(`/api/files${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`);
      const out = await res.json();
      $('loadError').hidden = res.ok;
      if (!res.ok) { $('loadError').textContent = out.error; return; }
      const row = (attr, value, name, hint = '') => `<li><button type="button" ${attr}="${esc(value)}"><b>${esc(name)}</b>${hint ? `<span>${esc(hint)}</span>` : ''}</button></li>`;
      const others = out.recent.filter((s) => s.path !== out.current);
      $('loadRecent').innerHTML = others.map((s) => row('data-load', s.path, s.name, s.path)).join('');
      $('loadRecentHead').hidden = !others.length;
      $('loadDir').textContent = out.dir;
      const join = (name) => `${out.dir.replace(/\/$/, '')}/${name}`;
      $('loadFiles').innerHTML = (out.parent ? row('data-dir', out.parent, '../') : '')
        + out.sims.map((f) => row('data-load', join(f), f, join(f) === out.current ? 'open now' : '')).join('')
        + out.folders.map((f) => row('data-dir', join(f), `${f}/`)).join('');
    }
    $('loadSim').addEventListener('click', () => { list(); $('loadBox').showModal(); });
    $('loadClose').addEventListener('click', () => $('loadBox').close());
    $('loadBox').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-dir], [data-load]');
      if (!b) return;
      if (b.dataset.dir) { list(b.dataset.dir); return; }
      const id = await open({ path: b.dataset.load }, $('loadError'));
      if (id) location.replace(`${location.pathname}?sim=${encodeURIComponent(id)}`);
    });
    $('linkOpen').addEventListener('click', async () => {
      if (await open({ id: new URL(location.href).searchParams.get('sim') }, $('linkNote'))) location.reload();
    });
    return {
      notes(list) { notes = list; drawNotes(); },
      scene(pathKey) {
        if (booted && crypto.subtle) keyOf(pathKey).then((k) => address((q) => q.set('scene', k)));
      },
      // What the server says it serves. True when the page has to start again.
      moved(payload) {
        if (!payload.simId) return false;
        $('loadSim').hidden = !payload.loadable;
        if (booted === payload.simId) return false;
        if (booted) { location.replace(`${location.pathname}?sim=${encodeURIComponent(payload.simId)}`); return true; }
        booted = payload.simId;
        const asked = new URL(location.href).searchParams.get('sim');
        if (asked && asked !== payload.simId) {
          $('linkBar').hidden = false;
          $('linkText').textContent = `This link is from another sim (${asked}).`;
          $('linkOpen').hidden = !payload.loadable;
          return false;
        }
        address((q) => q.set('sim', payload.simId));
        if (crypto.subtle) arrive();
        return false;
      },
    };
  })();

  $('btnRecordMp4').addEventListener('click', async () => {
    const btn = $('btnRecordMp4');
    if (btn.disabled) return;
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = '⏺ Recording…';
    $('recordStatus').hidden = false;
    $('recordFill').style.width = '4%';
    try {
      const res = await fetch('/api/record', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scene: leaf.id, harness: harnessId, mode: pageSel.mode, surface: pageSel.surface, version: pageSel.version, fps: 15 }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const appSlug = slug(def.name || def.server || 'rehearsal') || 'rehearsal';
      const sceneSlug = slug(leaf.title);
      const fname = `${appSlug}-${leaf.id}${sceneSlug ? `-${sceneSlug}` : ''}.mp4`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      $('recordFill').style.width = '100%';
      setTimeout(() => { $('recordStatus').hidden = true; }, 1200);
    } catch (err) {
      $('recordStatus').hidden = true;
      $('reloadError').textContent = `MP4 export failed: ${err.message}`;
      $('reloadError').hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  view();
  initModel(false);
  if (isRecordMode) {
    const reqScene = urlParams.get('scene');
    if (reqScene) {
      const found = ns.find((n) => n.id === reqScene || n.title === reqScene || n.pathKey === reqScene);
      if (found) { node = found; leaf = leafOf(found); }
    }
    pos = 0;
    render(false);
    window.__REHEARSAL_DEMO_DONE__ = false;
    window.__REHEARSAL_START_DEMO__ = () => {
      halt();
      window.__REHEARSAL_DEMO_DONE__ = false;
      pos = 0;
      render(false);
      timer = setTimeout(schedulePlay, 200);
    };
    window.__REHEARSAL_DEMO_READY__ = true;
  }
})();
