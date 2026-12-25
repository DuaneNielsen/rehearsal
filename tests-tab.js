// The Test tab of the live page: one test per scenario path, and a run beside the script. Talks to tests-api.mjs.
(function () {
  const $ = (id) => document.getElementById(id);
  const replay = window.rehearsalReplay;
  const { esc } = replay;
  const LABEL = { 'on script': '✓ on script', wandered: '! wandered', diverged: '✕ diverged', error: 'could not run', 'not run': 'ready to run', 'requires fixtures': 'not ready', 'needs a spec': 'not ready' };
  const CLASS = { 'on script': 'ok', wandered: 'wandered', diverged: 'diverged', error: 'error', 'not run': 'none', 'requires fixtures': 'notready', 'needs a spec': 'notready' };
  // What the words mean, on hover.
  const MEANS = { 'on script': 'Every scripted call was made, with at most 3 extra', wandered: 'Every scripted call was made, with more than 3 extra', diverged: 'A scripted call was missed or refused, or a check failed', error: 'The run could not finish, so it says nothing about the script' };
  const tip = (state) => (MEANS[state] ? ` title="${MEANS[state]}"` : '');
  const ORDER = ['error', 'diverged', 'wandered', 'on script'];
  const FILTERS = [['all', 'All'], ['results', 'Has results'], ['on script', 'On script'], ['wandered', 'Wandered'], ['diverged', 'Diverged'], ['error', 'Could not run'], ['not run', 'Ready to run'], ['not ready', 'Not ready']];
  let data = null;
  let filter = 'all'; // every test, so one that has not run is never hidden without anyone asking
  let shown = null; // the run on screen, in full
  let drawn = ''; // which run the ledger holds, so a refresh does not scroll it
  let asked = false; // Run all was pressed once: say what it starts
  let trouble = null; // a request that failed

  const canRun = (t) => ['on script', 'wandered', 'diverged', 'error', 'not run'].includes(t.state);
  const inFilter = (t, f) => (f === 'all' ? true : f === 'results' ? has(t) || Boolean(t.active) : f === 'not ready' ? !canRun(t) : t.state === f);
  const has = (t) => t.runs.length > 0;
  const rank = (r) => [ORDER.indexOf(r.result), -(r.distance ? r.distance.missed : 0), -(r.distance ? r.distance.extra : 0)];
  const worst = (t) => [...t.runs].sort((a, b) => { const [x, y] = [rank(a), rank(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; })[0];
  const OLD = 'The sim has changed since this ran';
  const badge = (state, active, old) => (active ? `<span class="t-st running">running, ${active.done} of ${active.of} done</span>` : `<span class="t-st ${CLASS[state]} ${old ? 'old' : ''}"${old ? ` title="${OLD}"` : tip(state)}>${LABEL[state]}</span>`);
  // Why a test cannot run yet, or nothing.
  const notReady = (t) => (t.state === 'needs a spec' ? 'Nobody has written down what this scene needs' : t.state === 'requires fixtures' ? `No set-up code yet for ${t.missing.join(', ')}` : '');
  const about = (r) => [LABEL[r.result], r.model, `${r.started.slice(0, 16).replace('T', ' ')} UTC`, r.costUsd && `$${r.costUsd.toFixed(2)}`, r.distance && `${r.distance.made} of ${r.distance.scripted} calls made, ${r.distance.missed} missed, ${r.distance.extra} extra`].filter(Boolean).join(' · ');

  function where(run) {
    if (run.error) return esc(run.error.split('\n')[0]);
    const d = run.firstDivergence;
    if (!d || run.result === 'on script') return '';
    const tool = (/^Calls ([^(]+)\(/.exec(d.expected) || [])[1];
    const name = tool ? `<code>${esc(tool)}</code> ` : 'a call ';
    const what = { missed: `${name}never called`, extra: 'too many extra calls', moved: `${name}called in another place`, failed: `${name}refused`, check: 'a check failed' }[d.kind];
    return `Left the script in message ${d.turn}: ${what}`;
  }

  // A run's path: on the line while it follows the script, down in the lane below for calls the script does not have, dashed
  // where it skipped scripted calls. As long as the run was, so a run with detours is longer than one without.
  function legsOf(track) {
    const legs = [];
    let quest = null;
    let firstExtra = 0; // how many extra calls came before this detour: finds its calls in the run
    let left = false;
    for (const [kind, n] of track) {
      if (kind === 'left') { if (quest) quest.left = true; else left = true; continue; }
      if (kind === 'extra' || kind === 'missed' || kind === 'not reached') {
        quest ||= { extra: 0, missed: 0, 'not reached': 0, first: firstExtra, left };
        left = false;
        quest[kind] += n;
        if (kind === 'extra') firstExtra += n;
        continue;
      }
      if (quest) legs.push({ ...quest, back: true });
      quest = null;
      for (let i = 0; i < n; i++) { legs.push({ on: kind, left }); left = false; }
    }
    if (quest) legs.push({ ...quest, back: !quest.missed && !quest['not reached'] });
    return legs;
  }
  const spanOf = (l) => (l.on ? 1 : l.back ? l.extra + 1 : l.extra + l.missed + l['not reached']);
  const lengthOf = (track) => legsOf(track).reduce((sum, l) => sum + spanOf(l), 0);
  function pathHTML(run, { width, length = lengthOf(run.track), label }) {
    const legs = legsOf(run.track);
    const r1 = (x) => Math.round(x * 10) / 10;
    const unit = Math.min(28, (width - 32) / Math.max(1, length)); // one call
    const [top, low] = [14, 32];
    let x = 8;
    let out = '';
    const line = (cls, a, b) => (b > a ? `<path class="${cls}" d="M${r1(a)} ${top}H${r1(b)}"/>` : '');
    const gone = (cx, cy) => `<circle class="gone" cx="${r1(cx)}" cy="${cy}" r="3.5"/>`;
    for (const l of legs) {
      if (l.left && run.result !== 'on script') out += `<path class="mark" d="M${r1(x)} ${top - 5}l-4 -7h8z"><title>Left the script here</title></path>`;
      const end = x + unit * spanOf(l);
      if (l.on) out += line(l.on, x, end);
      else {
        const down = x + (l.extra ? unit * (l.back ? l.extra + 1 : l.extra) : 0);
        if (l.extra) {
          const c = Math.min(6, (down - x) / 3);
          const dots = Array.from({ length: l.extra }, (_, i) => `<circle cx="${r1(x + ((i + (l.back ? 1 : 0.7)) * unit))}" cy="${low}" r="${r1(Math.min(2.4, unit * 0.32))}"/>`).join('');
          out += `<g class="quest" data-quest="${l.first}"><title>${l.extra} extra call${l.extra === 1 ? '' : 's'}</title><path d="M${r1(x)} ${top}C${r1(x + c)} ${top} ${r1(x)} ${low} ${r1(x + c)} ${low}H${r1(down - c)}${l.back ? `C${r1(down)} ${low} ${r1(down - c)} ${top} ${r1(down)} ${top}` : ''}"/>${dots}<text x="${r1((x + down) / 2)}" y="${low + 13}">${l.extra}</text></g>`;
        }
        if (l.back) out += l.missed || l['not reached'] ? line('skipped', x, end) : '';
        else {
          out += l.extra ? gone(down - 2, low) : gone(x + 4, top);
          const missed = down + unit * l.missed;
          out += line('skipped', l.extra ? down : x + 9, missed) + line('later', missed, end);
        }
      }
      x = end;
    }
    const there = !legs.length || Boolean(legs.at(-1).on || legs.at(-1).back);
    out += `<circle class="goal ${there ? 'on' : 'off'}" cx="${r1(x + 9)}" cy="${top}" r="6.5"><title>${there ? 'Got to the end' : 'Never got to the end'}</title></circle><path class="tick" d="M${there ? `${r1(x + 6)} ${top}l2.2 2.4 3.8 -4.8` : `${r1(x + 6.4)} ${top - 2.6}l5.2 5.2m0-5.2l-5.2 5.2`}"/>`;
    return `<svg class="path" viewBox="0 0 ${width} ${legs.some((l) => l.extra) ? low + 16 : top + 10}" style="max-width:${width}px" role="img" aria-label="${esc(label)}"><circle class="from" cx="8" cy="${top}" r="3.5"/>${out}</svg>`;
  }

  // How a run went: its path, where it left the script, and what it adds up to.
  function went(t) {
    if (!has(t)) return notReady(t) ? `<span class="sub">${esc(notReady(t))}</span>` : '';
    const w = worst(t);
    const parts = [];
    let path = '';
    if (where(w)) parts.push(`<span class="where">${where(w)}</span>`);
    if (w.track) {
      const n = (kind) => w.track.reduce((sum, [k, x]) => sum + (k === kind ? x : 0), 0);
      const calls = n('made') + n('missed') + n('failed') + n('not reached');
      const counts = [['made', `${n('made')} of ${calls} calls made`], ['missed', n('missed') && `${n('missed')} missed`], ['failed', n('failed') && `${n('failed')} refused`], ['later', n('not reached') && `${n('not reached')} not reached`], ['extra', n('extra') && `${n('extra')} extra`]].filter((x) => x[1]);
      path = `<div class="${t.stale ? 'old' : ''}">${pathHTML(w, { width: 560, label: counts.map((x) => x[1]).join(', ') })}</div>`;
      parts.push(...counts.map(([kind, text]) => `<span class="k ${kind}">${text}</span>`));
    }
    if (t.runs.length > 1) parts.push(`<span class="k">${t.runs.map((r) => `<i class="${CLASS[r.result]}" title="${esc(about(r))}"></i>`).join('')}${t.runs.filter((r) => r.result === 'on script').length} of ${t.runs.length} runs on script</span>`);
    return `${path}<div class="sums">${parts.join('')}</div>`;
  }

  function drawTable() {
    const count = (f) => data.tests.filter((t) => inFilter(t, f)).length;
    $('testTally').innerHTML = FILTERS.filter(([k]) => k === 'all' || k === filter || count(k)).map(([k, label]) => `<button type="button" data-filter="${k}"${tip(k)} class="${filter === k ? 'on' : ''}">${label} <b>${count(k)}</b></button>`).join('');
    let group = null;
    $('testRows').innerHTML = data.tests.filter((t) => inFilter(t, filter)).map((t) => {
      const head = t.group === group ? '' : `<tr class="grp"><td colspan="4">${esc(t.group)}</td></tr>`;
      group = t.group;
      const why = t.active ? 'Already running' : notReady(t) || (!needsClaude() && data.problem) || '';
      return `${head}<tr class="test has" data-test="${t.key}"><td><button type="button" class="name">${esc(t.title)}</button></td><td>${badge(t.state, t.active, t.stale)}</td><td class="went">${went(t)}</td><td><button type="button" class="run1" data-run-test="${t.key}" ${why ? `disabled title="${esc(why)}"` : ''}>Run</button></td></tr>`;
    }).join('') || '<tr><td colspan="4" class="sub">No tests here yet.</td></tr>';
    drawBar();
  }

  // No account yet: Run and Run all open the box instead of refusing.
  const refusedClaude = () => Boolean(data.claude && data.claude.check && data.claude.check.state === 'refused');
  const needsClaude = () => Boolean(data.problem && data.claude && !data.claude.kind) || (!data.problem && refusedClaude());
  function checkText(c) {
    if (c.checking) return 'Checking the connection…';
    if (!c.check) return 'Not checked yet.';
    const min = Math.round((Date.now() - c.check.at) / 60_000);
    const when = min < 1 ? 'just now' : `${min} minute${min === 1 ? '' : 's'} ago`;
    return c.check.state === 'ok' ? `Working, checked ${when}.` : c.check.state === 'refused' ? `Not working, checked ${when}: ${c.check.why}` : `Could not check ${when}: ${c.check.why}`;
  }
  function drawClaude() {
    const c = data.claude;
    const name = c && c.kind && (c.kind === 'token' ? 'subscription' : 'API key');
    $('claudeOpen').hidden = !c;
    const state = name && !c.checking && c.check ? c.check.state : '';
    $('claudeOpen').className = name ? state : 'unset';
    $('claudeOpen').textContent = !name ? 'Configure Claude' : `Claude: ${name}${{ ok: ' connected', refused: ' not working' }[state] || ''}${c.checking ? ', checking…' : ''}`;
    $('claudeOpen').title = name ? checkText(c) : '';
    $('claudeCheck').hidden = !name;
    if (c) $('claudeCheck').disabled = c.checking;
    $('claudeNow').textContent = !name ? 'Tests run Claude Code on your account. Choose which.' : c.from === 'environment' ? `In use: the ${name === 'subscription' ? 'subscription token' : name} this server was started with. Save another to use it instead.` : `In use: your ${name === 'subscription' ? 'Claude subscription' : name}.`;
    if (name) $('claudeNow').textContent += ` ${checkText(c)}`;
    $('claudeOut').hidden = !name || c.from === 'environment';
    $('claudeKeyFile').textContent = data.keyFile;
  }
  const claudeKind = () => document.querySelector('[name=claudeKind]:checked').value;
  function drawKind() {
    $('claudeToken').hidden = claudeKind() !== 'token';
    $('claudeKey').hidden = claudeKind() !== 'key';
    $('claudeError').hidden = true;
  }
  function openClaude() {
    if (data.claude.kind) document.querySelector(`[name=claudeKind][value=${data.claude.kind}]`).checked = true;
    drawKind();
    $('claudeBox').showModal();
  }
  function closeClaude() {
    $('claudeTokenText').value = '';
    $('claudeKeyText').value = '';
    $('claudeBox').close();
  }
  async function configure(body) {
    const save = $('claudeSave');
    save.disabled = true;
    save.textContent = body.kind ? 'Checking…' : 'Save';
    $('claudeError').hidden = true;
    try {
      const res = await fetch('/api/tests/configure', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error((await res.json()).error);
      trouble = null;
      closeClaude();
      await load();
    } catch (err) { $('claudeError').textContent = `Not saved: ${err.message}`; $('claudeError').hidden = false; } finally { save.disabled = false; save.textContent = 'Save'; }
  }
  // The page keeps an eye on the account while somebody can see it; the server says when a check is due.
  const beat = () => {
    if (data && data.claude && data.claude.kind && data.claude.due && !document.hidden) fetch('/api/tests/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"beat":true}' }).catch(() => {});
  };

  function drawBar() {
    const ready = data.tests.filter((t) => canRun(t) && !t.active);
    const busy = data.tests.some((t) => t.active);
    if (!$('testModel').value && document.activeElement !== $('testModel')) $('testModel').value = data.model;
    $('testAll').disabled = !ready.length || Boolean(data.problem && !needsClaude());
    $('testStop').hidden = !busy;
    const runs = Number($('testRuns').value);
    const note = trouble ? esc(trouble)
      : asked ? `<span>This starts ${ready.length * runs} agent run${ready.length * runs === 1 ? '' : 's'} (${ready.length} test${ready.length === 1 ? '' : 's'}, ${runs} each) with ${esc($('testModel').value)}, on your account. A run that leaves the script is then asked what got in its way, which is one more message.</span><button type="button" class="primary" id="testAllYes">Start them</button><button type="button" id="testAllNo">Cancel</button>`
        : data.note ? esc(data.note) : data.failure ? esc(`The last start failed: ${data.failure}`) : data.problem && !needsClaude() ? esc(`Tests cannot run here: ${data.problem}`) : refusedClaude() ? esc(`Claude is not accepting the account set here. ${data.claude.check.why}`) : '';
    $('testNote').innerHTML = note;
    $('testNote').hidden = !note;
  }

  const oneLine = (args) => { const s = JSON.stringify(args || {}); return s === '{}' ? '' : s.length > 70 ? `${s.slice(0, 70)}…` : s; };
  const call = (c) => `<button type="button" class="call" aria-expanded="false">${esc(c.tool)} <small>${esc(oneLine(c.args))}</small></button><div class="det" hidden><pre class="part-pre">${esc(JSON.stringify(c.args || {}, null, 2))}</pre><pre class="part-pre console ${c.error ? 't-err' : ''}">${esc(c.result)}</pre></div>`;
  const KIND = { made: '✓ match', missed: '✕ missed', failed: '✕ refused', extra: '+ extra', moved: '↔ other place', 'not reached': 'not reached' };
  const absent = { missed: 'never called', moved: 'called in another place', 'not reached': 'the run ended before this' };

  function mark() {
    const d = shown.report.firstDivergence;
    const f = shown.finding && replay.finding(shown.finding);
    return `<div class="divnote"><div class="b"><span class="pill">Diverged here</span> <span class="t-why">${esc(d.title)}</span>${replay.outcomeHTML(d)}${shown.debrief && shown.debrief.reply ? `<div class="t-debrief"><b>Asked afterwards, the agent said:</b><div class="finding-reply">${esc(shown.debrief.reply)}</div></div>` : ''}</div>${f ? `<div class="acts">${replay.verdictHTML(f, (v) => `data-judge-run="${v}"`)}</div>` : ''}</div>`;
  }
  const row = (r) => (r.kind === 'hook' ? `<div class="row msg k-hook"><div class="kind">${esc(r.event)} hook</div><div class="cell">${esc(r.text)}</div></div>` : `<div class="row k-${r.kind.replace(' ', '-')} ${r.diverged ? 'div' : ''}"><div class="kind">${KIND[r.kind]}</div><div class="cell">${r.script ? call(r.script) : '<span class="none-here">not here in the script</span>'}</div><div class="cell">${r.agent ? call(r.agent) + (r.argsDiffer ? `<div class="none-here">different ${esc(r.argsDiffer.join(', '))}</div>` : '') : `<span class="none-here">${absent[r.kind]}</span>`}</div>${r.diverged ? mark() : ''}</div>`);

  function drawLedger() {
    const said = (i) => (shown.messages[i] || {}).reply;
    const at = shown.report.firstDivergence;
    $('testLedger').innerHTML = shown.flow.map((t, i) => {
      let html = `<div class="row msg ${t.diverged ? 'div' : ''}"><div class="kind">Message ${i + 1}</div><div class="cell"><div class="screen">&gt; ${esc(t.prompt)}</div></div>${t.diverged ? mark() : ''}</div>`;
      let extras = [];
      const flush = () => {
        const rest = extras.length > 4 ? extras.splice(2) : [];
        html += extras.map(row).join('');
        if (rest.length) html += `<button type="button" class="foldx">+ ${rest.length} more extra calls: ${esc([...new Set(rest.map((x) => x.agent.tool))].slice(0, 6).join(', '))}</button><div hidden>${rest.map(row).join('')}</div>`;
        extras = [];
      };
      for (const r of t.rows) {
        if (r.kind === 'extra' && !r.diverged) extras.push(r);
        else { flush(); html += row(r); }
      }
      flush();
      if (said(i)) html += `<div class="row msg"><div class="kind">Reply</div><div class="reply"><details ${at && at.turn === i + 1 ? 'open' : ''}><summary>What the agent said</summary><div class="finding-reply">${esc(said(i))}</div></details></div></div>`;
      return html;
    }).join('');
  }
  const toDivergence = () => scrollTo($('testLedger').querySelector('.div'));
  // The nth extra call of the run on screen, opened if it is folded away.
  function toCall(n) {
    const el = $('testLedger').querySelectorAll('.k-extra')[n];
    if (!el) return;
    const fold = el.parentElement;
    if (fold.hidden) { fold.hidden = false; fold.previousElementSibling.remove(); }
    scrollTo(el);
  }
  function scrollTo(el) {
    const box = $('testScroll');
    box.scrollTop = el ? box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top - 90 : 0;
  }

  async function drawFlow(key, id) {
    const t = data.tests.find((x) => x.key === key);
    if (!t) { location.hash = '#test'; return; }
    const pick = t.runs.find((r) => r.id === id) || (has(t) ? worst(t) : null);
    const list = data.tests.filter((x) => has(x) || x.state === 'requires fixtures' || x === t);
    const order = (x) => (has(x) ? ORDER.indexOf(worst(x).result) : 9);
    const tag = (x) => {
      if (!has(x)) return [x.state === 'requires fixtures' ? 'nb' : '', LABEL[x.state]];
      const w = worst(x);
      if (w.result === 'error') return ['needs_change', 'could not run'];
      if (w.result === 'on script') return ['approved', '✓'];
      return w.result === 'wandered' ? ['changed', `${w.distance.extra} extra`] : ['needs_change', w.distance.missed ? `${w.distance.missed} missed` : 'diverged'];
    };
    $('testRail').innerHTML = [...list].sort((a, b) => order(a) - order(b)).map((x) => { const [cls, text] = tag(x); return `<button type="button" class="node ${x === t ? 'on' : ''}" data-test="${x.key}"><span class="ntitle">${esc(x.title)}</span><span class="rbadge ${cls} ${x.stale ? 'old' : ''}"${x.stale ? ` title="${OLD}"` : ''}>${esc(text)}</span></button>`; }).join('');
    $('testNeeds').innerHTML = `<b>What this scene assumes is in place</b> ${replay.needsHTML({ specified: t.state !== 'needs a spec', list: t.needs })}`;
    // Every run of the test, one under the other and to one scale.
    const length = Math.max(1, ...t.runs.filter((r) => r.track).map((r) => lengthOf(r.track)));
    $('testPaths').innerHTML = t.runs.map((r, i) => `<div class="lane ${r === pick ? 'on' : ''}" data-pick="${r.id}"><button type="button" title="${esc(about(r))}">Run ${i + 1}</button>${r.track ? pathHTML(r, { width: 1000, length, label: about(r) }) : `<span class="sub">${LABEL[r.result]}</span>`}</div>`).join('');
    $('testPaths').hidden = !t.runs.length;
    $('testState').innerHTML = t.active || (pick && pick.error) ? badge(pick ? pick.result : t.state, t.active) : '';
    $('testNeeds').hidden = t.state !== 'needs a spec' && !t.needs.length;
    $('testRun1').disabled = !canRun(t) || Boolean(t.active) || Boolean(data.problem && !needsClaude());
    $('testRun1').dataset.runTest = t.key;
    $('testToDiv').hidden = !(pick && pick.firstDivergence);
    $('testToScene').hidden = !pick;
    $('testError').hidden = !(pick && pick.error);
    $('testError').textContent = pick && pick.error ? `This run could not finish, so it says nothing about the script. ${pick.error}` : '';
    $('testCols').hidden = !pick || Boolean(pick.error && !pick.distance);
    $('testScroll').hidden = $('testCols').hidden;
    if (!pick) { shown = null; drawn = ''; $('testLedger').innerHTML = ''; return; }
    if (!shown || shown.id !== pick.id) {
      const res = await fetch(`/api/tests/runs/${t.key}/${pick.id}`);
      const full = await res.json();
      if (route()[1] !== key) return; // moved on while it loaded
      if (!res.ok) { $('testError').textContent = full.error; $('testError').hidden = false; return; }
      shown = full;
    }
    if (shown.flow) drawLedger(); else $('testLedger').innerHTML = '';
    if (drawn !== shown.id) { drawn = shown.id; toDivergence(); }
  }

  const route = () => location.hash.slice(1).split('/');
  function draw() {
    const [view, key, id] = route();
    if (data) drawClaude();
    if (view !== 'test' || !data) return;
    $('testTable').hidden = Boolean(key);
    $('testFlow').hidden = !key;
    if (key) drawFlow(key, id).catch((err) => { $('testError').textContent = `Could not load the run: ${err.message}`; $('testError').hidden = false; });
    else { drawn = ''; drawTable(); }
  }
  async function load() {
    try {
      const res = await fetch('/api/tests');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      data = body;
      draw();
    } catch (err) {
      $('testNote').textContent = `Could not list the tests: ${err.message}`;
      $('testNote').hidden = false;
    }
  }
  async function send(what, body) {
    asked = false;
    trouble = null;
    try {
      const res = await fetch(`/api/tests/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      if (!res.ok) throw new Error((await res.json()).error);
    } catch (err) { trouble = `Could not ${what}: ${err.message}`; }
    await load();
  }
  const start = (tests) => send('start', { scenes: tests.map((t) => t.scene), runs: Number($('testRuns').value), model: $('testModel').value.trim() || undefined });

  $('viewTest').addEventListener('click', (e) => {
    const on = (sel) => e.target.closest(sel);
    let x;
    if ((x = on('[data-filter]'))) { filter = x.dataset.filter; drawTable(); return; }
    if ((x = on('[data-run-test]'))) { if (needsClaude()) openClaude(); else if (!x.disabled) start([data.tests.find((t) => t.key === x.dataset.runTest)]); return; }
    if (on('#testAll')) { if (needsClaude()) { openClaude(); return; } asked = true; drawBar(); return; }
    if (on('#testAllYes')) { start(data.tests.filter((t) => canRun(t) && !t.active)); return; }
    if (on('#testAllNo')) { asked = false; drawBar(); return; }
    if (on('#testStop')) { send('stop'); return; }
    if (on('#testBack')) { location.hash = '#test'; return; }
    if (on('#testToDiv')) { toDivergence(); return; }
    if (on('#testToScene')) { if (shown) replay.show(shown.scene, shown.finding, `${route()[1]}/${shown.id}`); return; }
    if ((x = on('.lane.on [data-quest]'))) { toCall(Number(x.dataset.quest)); return; }
    if ((x = on('[data-pick]'))) { location.hash = `#test/${route()[1]}/${x.dataset.pick}`; return; }
    if ((x = on('[data-judge-run]'))) { replay.chooseVerdict(shown.finding, x.dataset.judgeRun); return; }
    if ((x = on('.call'))) { const d = x.nextElementSibling; d.hidden = !d.hidden; x.setAttribute('aria-expanded', String(!d.hidden)); return; }
    if ((x = on('.foldx'))) { x.nextElementSibling.hidden = false; x.remove(); return; }
    if ((x = on('[data-test]'))) location.hash = `#test/${x.dataset.test}`;
  });
  $('claudeOpen').addEventListener('click', openClaude);
  $('claudeCancel').addEventListener('click', closeClaude);
  $('claudeBox').addEventListener('close', closeClaude);
  $('claudeOut').addEventListener('click', () => configure({ kind: null }));
  $('claudeCheck').addEventListener('click', () => send('check'));
  setInterval(() => { load().then(beat); }, 5 * 60_000);
  document.addEventListener('visibilitychange', beat);
  $('claudeCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText('claude setup-token'); $('claudeCopy').textContent = 'Copied'; setTimeout(() => { $('claudeCopy').textContent = 'Copy'; }, 1500); } catch { /* the command is there to select */ }
  });
  for (const r of document.querySelectorAll('[name=claudeKind]')) r.addEventListener('change', drawKind);
  $('claudeBox').querySelector('form').addEventListener('submit', (e) => {
    e.preventDefault();
    const kind = claudeKind();
    configure({ kind, value: $(kind === 'token' ? 'claudeTokenText' : 'claudeKeyText').value });
  });
  $('testRuns').addEventListener('change', () => { if (data) drawBar(); });
  window.addEventListener('hashchange', draw);
  window.rehearsalTests = { load, redraw: () => { if (shown && drawn) draw(); }, needsOf: (scene) => { const t = data && data.tests.find((x) => x.scene === scene); return t && t.needs.length ? t.needs : null; } };
  load().then(beat);
})();
