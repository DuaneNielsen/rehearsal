// The Test tab of the live page: one test per scenario path, and a run beside the script. Talks to tests-api.mjs.
(function () {
  const $ = (id) => document.getElementById(id);
  const replay = window.rehearsalReplay;
  const { esc } = replay;
  const LABEL = { 'on script': '✓ on script', wandered: '! wandered', diverged: '✕ diverged', error: 'could not run', 'not run': 'ready to run', 'requires fixtures': 'not ready', 'needs a spec': 'not ready', negative: 'negative test' };
  const CLASS = { 'on script': 'ok', wandered: 'wandered', diverged: 'diverged', error: 'error', 'not run': 'none', 'requires fixtures': 'notready', 'needs a spec': 'notready', negative: 'none' };
  // What the words mean, on hover.
  const MEANS = { 'on script': 'It got there, with no long detour', wandered: 'It got there, after a long run of calls the script does not have', diverged: 'It did not get there, or it broke an invariant', error: 'The run could not finish, so it says nothing about the script', negative: 'A negative test: the replay checks the refusal, and no agent is asked to try it' };
  const tip = (state) => (MEANS[state] ? ` title="${MEANS[state]}"` : '');
  const ORDER = ['error', 'diverged', 'wandered', 'on script'];
  const FILTERS = [['all', 'All'], ['results', 'Has results'], ['on script', 'On script'], ['wandered', 'Wandered'], ['diverged', 'Diverged'], ['error', 'Could not run'], ['not run', 'Ready to run'], ['not ready', 'Not ready'], ['negative', 'Negative tests']];
  let data = null;
  let filter = 'all'; // every test, so one that has not run is never hidden without anyone asking
  let shown = null; // the run on screen, in full
  let drawn = ''; // which run the ledger holds, so a refresh does not scroll it
  // #test/<key>/<run>/<spot>: a place it left the script (2), or a call by its number (c12).
  const spot = () => { const s = location.hash.split('/')[3]; return !s ? null : s.startsWith('c') ? Number(s.slice(1)) - 1 : `spot ${s}`; };
  let want = spot(); // where on the run to go once it is drawn: a call by its number, or 'left' or 'stopped'
  let asked = false; // Run all was pressed once: say what it starts
  let trouble = null; // a request that failed

  const canRun = (t) => ['on script', 'wandered', 'diverged', 'error', 'not run'].includes(t.state);
  const inFilter = (t, f) => (f === 'all' ? true : f === 'results' ? has(t) || Boolean(t.active) : f === 'not ready' ? !canRun(t) && t.state !== 'negative' : t.state === f);
  const has = (t) => t.runs.length > 0;
  const rank = (r) => [ORDER.indexOf(r.result), -(r.distance ? r.distance.missed : 0), -(r.distance ? r.distance.extra : 0)];
  const worst = (t) => [...t.runs].sort((a, b) => { const [x, y] = [rank(a), rank(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; })[0];
  const OLD = 'The sim has changed since this ran';
  const badge = (state, active, old) => (active ? `<span class="t-st running">${active.live.length ? 'running' : 'queued'}${active.of > 1 ? `, ${active.done} of ${active.of} done` : ''}</span>` : `<span class="t-st ${CLASS[state]} ${old ? 'old' : ''}"${old ? ` title="${OLD}"` : tip(state)}>${LABEL[state]}</span>`);
  // Why a test cannot run yet, or nothing.
  const notReady = (t) => (t.state === 'negative' ? 'A negative test, checked by replay' : t.state === 'needs a spec' ? 'Nobody has written down what this scene needs' : t.state === 'requires fixtures' ? `No set-up code yet for ${t.missing.join(', ')}` : '');
  const about = (r) => [LABEL[r.result], r.model, `${r.started.slice(0, 16).replace('T', ' ')} UTC`, r.costUsd && `$${r.costUsd.toFixed(2)}`, r.distance && `${r.distance.made} of ${r.distance.scripted} on script, ${r.distance.missed} never called, ${r.distance.extra} extra`].filter(Boolean).join(' · ');

  function where(run) {
    if (run.error) return esc(run.error.split('\n')[0]);
    const [d, ...more] = run.places || [];
    if (!d) return '';
    const tool = (/^Calls ([^(]+)\(/.exec(d.expected) || [])[1];
    const name = tool ? `<code>${esc(tool)}</code> ` : 'a call ';
    const what = { missed: `${name}never called`, extra: 'too many extra calls', moved: `${name}called in another place`, failed: `${name}refused`, check: d.checks > 1 ? `${d.checks} checks failed` : 'a check failed', worker: 'a worker did not do its part' }[d.cause];
    const then = [...new Set(more.map((p) => p.turn).filter((t) => t !== d.turn))].map((t) => t + 1);
    return `${d.kind === 'wandered' ? 'Wandered' : 'Left the script'} in message ${d.turn + 1}: ${what}${then.length ? `, and again in message ${then.join(', ')}` : ''}`;
  }

  // A run's trajectory: on the line while it follows the script, down in the lane below for calls the script does not have, dashed
  // where it skipped scripted calls, with a dot for each call and how many under it. As long as the run was, so a run with detours is longer than one without.
  function legsOf(track) {
    const legs = [];
    let left = false;
    let u = 0; // the number of the call, counted as the track does
    for (const [kind, n] of track) {
      if (kind === 'left') { left = true; continue; }
      const last = legs.at(-1);
      const skip = kind === 'missed' || kind === 'not reached';
      if (kind === 'extra') { if (last && last.extra) { last.extra += n; last.left ||= left; } else legs.push({ extra: n, u, left }); } else if (skip) {
        if (last && last.skip && !left) last.skip += n; else legs.push({ skip: n, u, left });
      } else for (let i = 0; i < n; i++) legs.push({ on: kind, u: u + i, left: left && !i });
      left = false;
      u += n;
    }
    const on = legs.findLastIndex((l) => l.on);
    const short = legs.slice(on + 1).some((l) => l.skip); // calls it never got to
    legs.forEach((l, i) => { l.back = i < on || !short; });
    return legs;
  }
  // One for each call, and the way back from extra ones.
  const spanOf = (l) => (l.on ? 1 : l.extra ? l.extra + (l.back ? 1 : 0) : l.skip);
  const lengthOf = (track) => legsOf(track).reduce((sum, l) => sum + spanOf(l), 0);
  function pathHTML(run, { width, length = lengthOf(run.track), label, names }) {
    const legs = legsOf(run.live ? run.track.filter(([kind]) => kind !== 'not reached') : run.track); // what has happened so far
    if (run.live) legs.forEach((l, i) => { if (i > legs.findLastIndex((x) => x.on)) l.back = false; }); // it has not come back yet
    const r1 = (x) => Math.round(x * 10) / 10;
    const unit = Math.min(28, (width - 32) / Math.max(1, length)); // one call
    const [top, low] = [14, 32];
    let x = 8;
    let out = '';
    const line = (cls, a, b) => (b > a ? `<path class="${cls}" d="M${r1(a)} ${top}H${r1(b)}"/>` : '');
    const gone = (cx, cy) => `<circle class="gone" cx="${r1(cx)}" cy="${cy}" r="3.5"/>`;
    const dots = (n, from, cy) => Array.from({ length: n }, (_, i) => `<circle cx="${r1(from + i * unit)}" cy="${cy}" r="${r1(Math.min(2.4, unit * 0.32))}"/>`).join('');
    // Every part of the path goes to its calls. Runs of calls on the script count as one part when pointed at.
    let hits = '';
    let part = 0;
    const said = (from, n) => { const list = (names || []).slice(from, from + n); return list.length ? `: ${list.slice(0, 8).join(', ')}${n > 8 ? ` and ${n - 8} more` : ''}` : ''; };
    const hit = (a, b, u, title) => { hits += `<rect class="hit" data-u="${u}" data-part="${part}" x="${r1(a)}" y="0" width="${r1(Math.max(b - a, 4))}" height="${low + 14}"><title>${esc(title)}</title></rect>`; };
    for (const [i, l] of legs.entries()) {
      if (!l.on || !(i && legs[i - 1].on)) part += 1;
      const end = x + unit * spanOf(l);
      if (l.left && !run.live && run.result !== 'on script') out += `<path class="mark" data-go="at ${l.u}" d="M${r1(x + (l.skip ? unit / 2 : 0))} ${top - 5}l-4 -7h8z"><title>${l.extra ? 'More calls than the script needs' : 'Left the script here'}</title></path>`;
      if (l.on) {
        out += line(l.on, x, end);
        let [a, b] = [i, i];
        while (a && legs[a - 1].on) a -= 1;
        while (legs[b + 1] && legs[b + 1].on) b += 1;
        hit(x, end, l.u, `On script, ${b - a + 1} call${b === a ? '' : 's'}${said(legs[a].u, b - a + 1)}`);
      } else if (l.extra) {
        const c = Math.min(6, (end - x) / 3);
        out += `<g class="quest"><path d="M${r1(x)} ${top}C${r1(x + c)} ${top} ${r1(x)} ${low} ${r1(x + c)} ${low}H${r1(end - c)}${l.back ? `C${r1(end)} ${low} ${r1(end - c)} ${top} ${r1(end)} ${top}` : ''}"/>${dots(l.extra, x + unit * (l.back ? 1 : 0.7), low)}<text x="${r1((x + end) / 2)}" y="${low + 13}">${l.extra}</text></g>`;
        if (!l.back && !run.live) out += gone(end - 2, low);
        hit(x, end, l.u, `${l.extra} extra call${l.extra === 1 ? '' : 's'}${said(l.u, l.extra)}`);
      } else {
        if (!l.back && !(i && legs[i - 1].extra)) out += gone(x, top);
        out += `<g class="skip"><path d="M${r1(x)} ${top}H${r1(end)}"/>${dots(l.skip, x + unit / 2, top)}<text x="${r1((x + end) / 2)}" y="${top + 15}">${l.skip}</text></g>`;
        hit(x, end, l.u, `${l.skip} never called${said(l.u, l.skip)}`);
      }
      x = end;
    }
    const there = !legs.length || legs.at(-1).back;
    out += run.live ? `<circle class="now" cx="${r1(x + 6)}" cy="${legs.at(-1)?.extra ? low : top}" r="4"><title>Running now</title></circle>` : `<circle data-go="${there ? 'end' : 'stopped'}" class="goal ${there ? 'on' : 'off'}" cx="${r1(x + 9)}" cy="${top}" r="6.5"><title>${there ? 'Got to the end' : 'Never got to the end'}</title></circle><path class="tick" d="M${there ? `${r1(x + 6)} ${top}l2.2 2.4 3.8 -4.8` : `${r1(x + 6.4)} ${top - 2.6}l5.2 5.2m0-5.2l-5.2 5.2`}"/>`;
    return `<svg class="path" viewBox="0 0 ${width} ${legs.some((l) => l.extra) ? low + 16 : legs.some((l) => l.skip) ? top + 20 : top + 10}" style="max-width:${width}px" role="img" aria-label="${esc(label)}"><circle class="from" cx="8" cy="${top}" r="3.5"/>${out}${hits}</svg>`;
  }

  // How a run went: its path, where it left the script, and what it adds up to.
  function went(t) {
    if (t.active) { // the run being written, not the last one's: how it ended is not known until it does
      const live = t.active.live.find((r) => r.track);
      return live ? pathHTML({ ...live, live: true }, { width: 560, label: 'running' }) : '';
    }
    if (!has(t)) return notReady(t) ? `<span class="sub">${esc(notReady(t))}</span>` : '';
    const w = worst(t);
    const parts = [];
    let path = '';
    if (where(w)) parts.push(`<span class="where">${where(w)}</span>`);
    if (w.track) {
      const n = (kind) => w.track.reduce((sum, [k, x]) => sum + (k === kind ? x : 0), 0);
      const never = n('missed') + n('not reached');
      const calls = n('made') + n('missed') + n('failed') + n('not reached');
      const counts = [['made', `${n('made')} of ${calls} on script`], ['missed', never && `${never} never called`], ['failed', n('failed') && `${n('failed')} refused`], ['extra', n('extra') && `${n('extra')} extra`]].filter((x) => x[1]);
      path = `<div class="${t.stale ? 'old' : ''}">${pathHTML(w, { width: 560, label: counts.map((x) => x[1]).join(', ') })}</div>`;
      parts.push(...counts.map(([kind, text]) => `<span class="k ${kind}">${text}</span>`));
    }
    if (w.workers) parts.push(`<span class="k">${esc(w.workers)}</span>`);
    if (w.failedChecks && w.failedChecks.length) parts.push(`<button type="button" class="k failed" data-checks="${t.key}/${w.id}" title="${esc(w.failedChecks.join('; '))}">${w.failedChecks.length} check${w.failedChecks.length === 1 ? '' : 's'} failed</button>`);
    if (t.runs.length > 1) parts.push(`<span class="k">${t.runs.map((r) => `<i class="${CLASS[r.result]}" title="${esc(about(r))}"></i>`).join('')}${t.runs.filter((r) => r.result === 'on script').length} of ${t.runs.length} runs on script</span>`);
    return `${path}<div class="sums">${parts.join('')}</div>`;
  }

  // Where the Run button was, while the test runs or waits its turn. A running one opens to be watched.
  const going = (t) => t.active?.live[0];
  const marker = (t) => (going(t)
    ? `<button type="button" class="run1 going" data-watch="${t.key}/${going(t).id}" title="Watch this run"><i></i>Running</button>`
    : '<span class="run1 queued" title="Waiting for a machine">Queued</span>');

  function drawTable() {
    const count = (f) => data.tests.filter((t) => inFilter(t, f)).length;
    $('testTally').innerHTML = FILTERS.filter(([k]) => k === 'all' || k === filter || count(k)).map(([k, label]) => `<button type="button" data-filter="${k}"${tip(k)} class="${filter === k ? 'on' : ''}">${label} <b>${count(k)}</b></button>`).join('');
    let group = null;
    $('testRows').innerHTML = data.tests.filter((t) => inFilter(t, filter)).map((t) => {
      const head = t.group === group ? '' : `<tr class="grp"><td colspan="4">${esc(t.group)}</td></tr>`;
      group = t.group;
      const why = t.active ? 'Already running' : notReady(t) || (!needsClaude() && data.problem) || '';
      return `${head}<tr class="test has" data-test="${t.key}"><td><button type="button" class="name">${esc(t.title)}</button></td><td>${badge(t.state, t.active, t.stale)}</td><td class="went">${went(t)}</td><td>${t.active ? marker(t) : `<button type="button" class="run1" data-run-test="${t.key}" ${why ? `disabled title="${esc(why)}"` : ''}>Run</button>`}</td></tr>`;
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
    $('claudeTokenFile').textContent = data.tokenFile;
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
    const under = data.tests.reduce((n, t) => n + (t.active?.live.length || 0), 0);
    const waiting = data.tests.filter((t) => t.active && !t.active.live.length).length;
    $('testBusy').hidden = !busy;
    $('testBusy').textContent = [under && `${under} running`, waiting && `${waiting} queued`].filter(Boolean).join(', ') || 'starting…';
    const runs = Number($('testRuns').value);
    const note = trouble ? esc(trouble)
      : asked ? `<span>This starts ${ready.length * runs} agent run${ready.length * runs === 1 ? '' : 's'} (${ready.length} test${ready.length === 1 ? '' : 's'}, ${runs} each) with ${esc($('testModel').value)}, on your account. A run that leaves the script is then asked what got in its way, which is two more messages.</span><button type="button" class="primary" id="testAllYes">Start them</button><button type="button" id="testAllNo">Cancel</button>`
        : data.note ? esc(data.note) : data.failure ? esc(`The last start failed: ${data.failure}`) : data.problem && !needsClaude() ? esc(`Tests cannot run here: ${data.problem}`) : refusedClaude() ? esc(`Claude is not accepting the account set here. ${data.claude.check.why}`) : '';
    $('testNote').innerHTML = note;
    $('testNote').hidden = !note;
  }

  // Agents write light markdown; bold and code are all that is drawn.
  const rich = (s) => esc(String(s).trim()).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // A call is one of three things, all drawn alike. Refused, or made in another place, is a note on a call the script has.
  const KIND = { made: '✓ on script', extra: '+ extra', never: '✕ never called', pending: '… to come' };
  const kindOf = (r) => (r.kind === 'extra' ? 'extra' : r.kind === 'missed' || r.kind === 'not reached' ? 'never' : 'made');

  // Only a new run can be asked: the machine this one ran on is gone.
  function again() {
    const t = data.tests.find((x) => x.key === route()[1]);
    return t && canRun(t) ? `<button type="button" data-run-test="${t.key}" title="Runs this test again, and asks the agent if it leaves the script"${t.active ? ' disabled' : ''}>${t.active ? 'Running…' : 'Run again and ask'}</button>` : '';
  }

  const replyHTML = (text, turn) => `<div class="screen reply" data-see="${turn}" role="button" tabindex="0" aria-haspopup="dialog">${replay.said(text)}</div>`;
  // The scripted step a call of this run stands for, when the sim still has it.
  function stepOf(c) {
    const is = (r) => r.agent && r.script && steps.at.has(r.step) && r.agent.tool === c.tool && r.agent.result === c.result && JSON.stringify(r.agent.args) === JSON.stringify(c.args);
    const row = shown.flow.flatMap((t) => t.rows).find(is);
    return row ? row.step : null;
  }

  // One place the run went another way: what it had last been told, what was due, what it did, and what it would change.
  function placeHTML(p, i) {
    const f = shown.finding && replay.finding(shown.finding);
    const d = shown.debrief;
    const reply = (shown.messages[p.turn] || {}).reply;
    const lastHere = !shown.places.some((x, k) => k > i && x.turn === p.turn);
    const second = d && d.then && d.then.reply;
    const advice = d && (second || d.reply) ? `<div class="advice"><h4>Asked afterwards, the agent says</h4><div class="said">${rich(second || d.reply)}${second && d.reply ? `<div class="first"><b>Before it saw the script:</b> ${rich(d.reply)}</div>` : ''}</div></div>` : `<h4>Asked afterwards</h4><div class="unasked"><span class="none-here">${d && d.error ? `It did not answer: ${esc(d.error)}` : 'This run was never asked why.'}</span>${again()}</div>`;
    const asked = d ? `<details class="asked"><summary>What it was asked</summary><div class="quote">${esc([d.prompt, d.then && d.then.prompt].filter(Boolean).join('\n\n'))}</div></details>` : '';
    return `<div class="row place" data-place="${p.kind}" data-at="${p.u}"><h3>${{ left: 'Left the script here', wandered: 'Wandered here' }[p.kind] || 'Stopped here'} <span>${esc(p.why)}</span><button type="button" class="copy" data-copy-place="${i}" title="Copy a reference to this" aria-label="Copy a reference to this">${COPY}</button></h3>${p.last ? `<h4>Last call on script</h4><div class="row line k-made last-call"><div class="kind">${KIND.made}</div><div class="cell">${callOf(p.last, { chip: KIND.made, step: stepOf(p.last) })}</div></div>` : '<h4>Last call on script</h4><span class="none-here">No calls yet: this was its first move.</span>'}${replay.outcomeHTML(p)}${lastHere && reply ? `<h4>What it said</h4>${replyHTML(reply, p.turn)}` : ''}${advice}${asked}${f ? `<div class="acts">${replay.verdictHTML(f, (v) => `data-judge-run="${v}"`)}</div>` : ''}</div>`;
  }

  // What to paste to someone else so they can look this up: the run, or one place in it where it left the script.
  const COPY = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
  const reference = (place) => {
    const sim = new URLSearchParams(location.search).get('sim');
    return `rehearsal show ${sim ? `${sim}` : location.origin + '/'}#test/${route()[1]}/${shown.id}${place ? `/${place}` : ''}`;
  };
  async function copy(button, text) {
    let ok = true;
    try { await navigator.clipboard.writeText(text); } catch { ok = false; }
    button.innerHTML = ok ? '✓' : 'not copied';
    setTimeout(() => { button.innerHTML = COPY; }, 1500);
  }
  $('testCopy').innerHTML = COPY;
  $('testCopy').addEventListener('click', (e) => { if (shown && shown.flow) copy(e.currentTarget, reference()); });
  $('testLedger').addEventListener('click', (e) => {
    const b = e.target.closest('[data-copy-place]');
    if (b) copy(b, reference(Number(b.dataset.copyPlace) + 1));
  });

  // A call of the run as Replay draws one. Asking and flagging go to the script's step: its own, or the one an extra call came by.
  let steps = { at: new Map(), prefix: '' };
  function callOf(c, { step, label, extra, ...more }) {
    const ev = steps.at.get(step);
    const acts = ev ? replay.flagButtons({ step, type: ev.type, label: `${extra ? 'extra call' : replay.kind('tool')}: ${c.tool}`, scene: shown.scene }) : '';
    return replay.callHTML({ ...c, use: replay.useText(steps.prefix + c.tool, c.args), acts, ...more });
  }

  // The whole scenario the test is, with the scene it ends on marked; a click on a scene opens it in Replay.
  function showScenario() {
    const t = data.tests.find((x) => x.key === route()[1]);
    const s = t && replay.scenario(t.scene);
    if (!s) return;
    replay.look(s.group, `<ol class="scenario">${s.scenes.map((c, i) => `<li${i === s.scenes.length - 1 ? ' class="here" aria-current="step"' : ''}><button type="button" data-scene-go="${esc(c.scene)}">${esc(c.title)}</button>${c.prompts.map((p) => `<div class="screen">&gt; ${esc(p)}</div>`).join('')}</li>`).join('')}</ol>`);
  }

  $('resultViewer').addEventListener('click', (e) => {
    const go = e.target.closest('[data-scene-go]');
    if (!go) return;
    $('resultViewer').close();
    replay.show(go.dataset.sceneGo, null, `${route()[1]}/${shown ? shown.id : ''}`);
  });
  $('testTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') showScenario(); });

  // The run, message by message, a line each for every call, what a hook said and the reply. A click opens the whole of it, as in the replay.
  let ledger = ''; // as last drawn: a refresh that changes nothing leaves the scrolling alone
  function drawLedger() {
    let u = 0;
    const line = (cls, label, text) => `<div class="row line ${cls}"><div class="kind">${label}</div><div class="cell">${text}</div></div>`;
    const said = (cls, label, see, text) => line(cls, esc(label), `<button type="button" class="io-line text" data-see="${see}" aria-haspopup="dialog">${esc(text.trim().split('\n')[0].replace(/[*`]/g, ''))}</button>`);
    steps = replay.steps(shown.scene);
    // A failed check goes under the call it follows; one of no call, under its message. The one a place names is said there.
    const failed = (shown.failed || []).filter((c) => !shown.places.some((p) => p.cause === 'check' && p.expected.endsWith(`: ${c.label}`)));
    const checks = (turn, step, other) => failed.filter((c) => c.turn === turn && c.step === step).map((c) => `<div class="row place" data-place="check"><h3>Check failed <span>${esc(c.label)}</span></h3>${other ? '<p>The agent made this call with other arguments than the script does.</p>' : ''}</div>`).join('');
    const html = shown.flow.map((t, i) => {
      const here = shown.places.map((p, k) => ({ p, k })).filter(({ p }) => p.turn === i);
      const places = (list) => list.map(({ p, k }) => placeHTML(p, k)).join('');
      let out = `<section><div class="row line msg" data-prompt="${i}"><div class="kind">${replay.kind('user')}</div><div class="cell"><button type="button" class="screen" data-see="${i} prompt" aria-haspopup="dialog">&gt; ${esc(t.prompt)}</button></div></div>${places(here.filter(({ p }) => p.u === null))}${checks(i, null)}`;
      t.rows.forEach((r, k) => {
        if (r.kind === 'hook') { out += said('k-hook', `${r.event} hook`, `${i} ${k}`, r.text); return; }
        if (r.kind !== 'extra' && !r.script) return; // the other end of a call made in another place, which has its line where the script has it
        const placed = here.filter(({ p }) => p.u === u);
        const kind = shown.live && r.kind === 'not reached' ? 'pending' : kindOf(r);
        const c = r.agent || r.script;
        const notes = [r.kind === 'failed' && 'refused', r.kind === 'moved' && 'in another place', r.argsDiffer && `other ${r.argsDiffer.join(', ')}`].filter(Boolean).join(', ');
        const same = (x) => x.script && steps.at.has(x.step) && steps.at.get(x.step).tool === x.script.tool; // not when the sim has changed since
        const by = r.script ? (same(r) ? r : null) : t.rows.slice(0, k).findLast(same) || t.rows.slice(k).find(same);
        const one = line(`k-${kind}`, KIND[kind], callOf(c, {
          at: ` data-n="${u}"`, chip: KIND[kind], note: notes, step: by ? by.step : null, extra: !r.script, marked: r.argsDiffer,
          script: r.agent && r.script && (r.kind !== 'made' || r.argsDiffer) ? { use: replay.useText(steps.prefix + r.script.tool, r.script.args), result: r.script.result } : undefined,
        }));
        // It went another way before a call it never made, and after one it did make.
        out += kind === 'never' ? places(placed) + one : one + places(placed);
        if (r.script) out += checks(i, r.step, r.argsDiffer);
        u += 1;
      });
      const reply = (shown.messages[i] || {}).reply;
      return `${reply && !here.length ? out + line('k-reply', replay.kind('say'), replyHTML(reply, i)) : out}</section>`;
    }).join('');
    const all = html + workersHTML(line, said);
    if (all !== ledger) $('testLedger').innerHTML = all;
    ledger = all;
  }
  // Each worker of the run with its own steps, beside the script's. The order between workers is free, so each stands alone.
  function workersHTML(line, said) {
    const shell = (shown.shell || []).map((c) => line('k-never', '✕ in the shell', `<span>Started another agent as a program of its own, which cannot be followed: <code>${esc(c)}</code></span>`)).join('');
    const each = (shown.workers || []).map((w, i) => {
      const rows = w.rows.map((r, k) => {
        const kind = r.kind === 'not reached' ? (shown.live ? 'pending' : 'never') : kindOf(r);
        const x = r.agent || r.script;
        if (r.what !== 'call') return said(`k-${kind}`, `${KIND[kind].split(' ')[0]} ${(kind === 'never' ? { start: 'never started', message: 'never told', report: 'no report' } : { start: 'started', message: 'told', report: 'reported' })[r.what]}`, `worker ${i} ${k}`, x.text || '(nothing said)');
        const notes = [r.kind === 'failed' && 'refused', r.argsDiffer && `other ${r.argsDiffer.join(', ')}`].filter(Boolean).join(', ');
        return line(`k-${kind}`, KIND[kind], callOf(x, { chip: KIND[kind], note: notes, extra: !r.script, marked: r.argsDiffer,
          script: r.agent && r.script && (r.kind !== 'made' || r.argsDiffer) ? { use: replay.useText(steps.prefix + r.script.tool, r.script.args), result: r.script.result } : undefined }));
      }).join('');
      return `<section class="team"><div class="row line msg"><div class="kind">Worker</div><div class="cell"><div class="who">${esc(w.name)}${w.extra ? ': not in the script' : w.agent ? '' : shown.live ? ': not started yet' : ': never started'}</div></div></div>${rows}</section>`;
    }).join('');
    return shell || each ? `${shell ? `<section>${shell}</section>` : ''}${each}` : '';
  }
  // The whole of a prompt, a reply or what a hook said, in the dialog calls open in.
  function inspect(see) {
    const [t, k, step] = see.split(' ');
    if (t === 'worker') {
      const w = shown.workers[k];
      const r = w.rows[step];
      replay.look(w.name, `<div class="screen">${replay.said((r.agent || r.script).text || '')}</div>`);
      return;
    }
    if (k === undefined) { replay.look(replay.kind('say'), `<div class="screen">${replay.said(shown.messages[t].reply)}</div>`); return; }
    if (k === 'prompt') { replay.look(replay.kind('user'), esc(shown.flow[t].prompt)); return; }
    const r = shown.flow[t].rows[k];
    if (r.kind === 'hook') { replay.look(`${r.event} hook`, esc(r.text)); }
  }

  // Room taken at the top by the run's own path. The prompt sticks under it for as long as its message lasts (page.html).
  function setLane() {
    const lane = $('testPaths').querySelector('.lane.on');
    $('testScroll').style.setProperty('--lane', `${lane ? lane.offsetHeight : 0}px`);
    return lane ? lane.offsetHeight : 0;
  }
  // Puts the top of a row right under the prompt it belongs to, with as much room below the run as that takes.
  function scrollTo(el) {
    const box = $('testScroll');
    const ledger = $('testLedger');
    const lane = setLane();
    ledger.style.paddingBottom = '';
    if (!el) { box.scrollTop = 0; return; }
    const over = lane + el.parentElement.firstElementChild.offsetHeight;
    const { top } = el.getBoundingClientRect();
    ledger.style.paddingBottom = `${Math.max(0, box.clientHeight - over - (ledger.getBoundingClientRect().bottom - top))}px`;
    box.scrollTop += top - box.getBoundingClientRect().top - over;
  }
  // To a call by its number, or to a place the run went another way. A run that stopped where it left has the one place.
  function goTo(where) {
    const ledger = $('testLedger');
    for (const b of ledger.querySelectorAll('.hit-now')) b.classList.remove('hit-now');
    if (where === 'end') { scrollTo(null); $('testScroll').scrollTop = $('testScroll').scrollHeight; return; }
    if (typeof where === 'string' && where.startsWith('spot ')) {
      const el = ledger.querySelector(`[data-copy-place="${where.slice(5) - 1}"]`)?.closest('.place');
      if (el) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2000); scrollTo(el); }
      return;
    }
    if (where === 'check') { // with the call it follows in view above it
      const el = ledger.querySelector('[data-place=check]');
      if (el) scrollTo(el.previousElementSibling?.matches('.line:not(.msg)') ? el.previousElementSibling : el);
      return;
    }
    if (typeof where === 'string') { scrollTo(where.startsWith('at ') ? ledger.querySelector(`[data-at="${where.slice(3)}"]`) : ledger.querySelector(`[data-place=${where}]`) || [...ledger.querySelectorAll('[data-place]')].at(where === 'stopped' ? -1 : 0)); return; }
    const call = ledger.querySelector(`[data-n="${where}"]`);
    if (!call) return;
    call.classList.add('hit-now');
    const row = call.closest('.row');
    // Where it left before a call it never made, that is what happened here: the call is the line after it.
    let before = row.previousElementSibling; // the first of the calls it skipped there has it
    while (before && before.matches('.k-never')) before = before.previousElementSibling;
    scrollTo(row.matches('.k-never') && before && before.matches('.place') ? before : row);
  }

  async function drawFlow(key, id) {
    const t = data.tests.find((x) => x.key === key);
    if (!t) { location.hash = '#test'; return; }
    // One under way is watched: the one asked for, or with none asked for the first.
    const live = t.active?.live.find((r) => r.id === id) || (!id && going(t)) || null;
    const pick = live || t.runs.find((r) => r.id === id) || (has(t) ? worst(t) : null);
    $('testTitle').textContent = t.title;
    $('testTitle').title = 'Show the scenario';
    $('testNeeds').hidden = t.state !== 'needs a spec' && !t.needs.length;
    $('testNeeds').querySelector('summary').textContent = `Fixtures${canRun(t) ? ' ✓' : ''}`;
    $('testNeeds').querySelector('.fxspec').innerHTML = replay.needsHTML({ specified: t.state !== 'needs a spec', list: t.needs });
    const flat = $('testNeeds').classList.contains('flat');
    $('testNeeds').classList.toggle('flat', !pick); // nothing else to show yet
    if (!pick) $('testNeeds').open = true;
    else if (flat) $('testNeeds').open = false;
    const toRed = Boolean(pick && pick.places && pick.places.length); // the result is then the way to where it left
    $('testState').innerHTML = t.active || (pick && !toRed) || t.state === 'negative' ? badge(pick && !live ? pick.result : t.state, t.active) : '';
    $('testRun1').disabled = !canRun(t) || Boolean(t.active) || Boolean(data.problem && !needsClaude());
    $('testRun1').dataset.runTest = t.key;
    $('testToDiv').hidden = !toRed;
    $('testToDiv').textContent = pick ? LABEL[pick.result] : '';
    $('testToDiv').className = pick ? CLASS[pick.result] : '';
    $('testToScene').hidden = false;
    $('testCopy').hidden = !pick || Boolean(live);
    $('testError').hidden = !(pick && pick.error);
    $('testError').textContent = pick && pick.error ? `This run could not finish, so it says nothing about the script. ${pick.error}` : '';
    $('testScroll').hidden = false;
    if (!pick) { // never run: what it would be asked
      shown = null;
      drawn = '';
      $('testPaths').innerHTML = '';
      const prompts = replay.scenario(t.scene)?.scenes.flatMap((c) => c.prompts) || [];
      $('testLedger').innerHTML = ledger = prompts.map((p) => `<section><div class="row line msg"><div class="kind">${replay.kind('user')}</div><div class="cell"><div class="screen">&gt; ${esc(p)}</div></div></div></section>`).join('');
      return;
    }
    // A run under way, or one that was when last drawn, is read again every time.
    const box = $('testScroll');
    const atEnd = shown?.live && shown.id === pick.id && box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    if (!shown || shown.id !== pick.id || shown.live) {
      const res = await fetch(`/api/tests/runs/${t.key}/${pick.id}`);
      const full = await res.json();
      if (route()[1] !== key) return; // moved on while it loaded
      if (!res.ok) { $('testError').textContent = full.error; $('testError').hidden = false; return; }
      shown = full;
    }
    // Every run of the test, one under the other and to one scale.
    const lanes = [...t.runs, ...(t.active?.live || []).map((r) => (r.id === shown.id && shown.live ? shown : { ...r, live: true }))];
    const length = Math.max(1, ...lanes.filter((r) => r.track).map((r) => lengthOf(r.track)));
    const names = shown.flow && shown.flow.flatMap((x) => x.rows).filter((r) => r.kind === 'extra' || r.script).map((r) => (r.agent || r.script).tool);
    $('testPaths').innerHTML = lanes.map((r, i) => {
      const on = r.id === pick.id;
      const says = r.live ? 'Running now' : about(r);
      const path = r.track?.length ? pathHTML(r, { width: 1000, length, label: says, ...(on ? { names } : {}) }) : `<span class="sub">${r.live ? 'Waiting for its first call…' : LABEL[r.result]}</span>`;
      return `<div class="lane ${on ? 'on' : ''}" data-pick="${r.id}"><button type="button" title="${esc(says)}">${r.live ? '<i class="pulse"></i>Running' : `Run ${i + 1}`}</button>${path}</div>`;
    }).join('');
    if (shown.flow) drawLedger(); else $('testLedger').innerHTML = ledger = '';
    // A run being watched keeps to its latest line, unless the reader has scrolled back.
    // A finished run opens at the top, with every run of the test in view. Only a place that was asked for is scrolled to.
    if (shown.live) { if (atEnd || drawn !== shown.id) { drawn = shown.id; goTo('end'); } } else if (drawn !== shown.id || want !== null) { drawn = shown.id; if (want === null) scrollTo(null); else goTo(want); }
    want = null;
    setLane();
  }

  const route = () => location.hash.slice(1).split('/');
  function draw() {
    const [view, key, id] = route();
    if (data) drawClaude();
    if (data) $('tabTest').classList.toggle('busy', data.tests.some((t) => t.active));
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
      for (const t of body.tests) if (t.active) t.active.live ||= []; // a server older than this page sends none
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
    if ((x = on('[data-watch]'))) { location.hash = `#test/${x.dataset.watch}`; return; }
    if ((x = on('[data-run-test]'))) { if (needsClaude()) openClaude(); else if (!x.disabled) start([data.tests.find((t) => t.key === x.dataset.runTest)]); return; }
    if (on('#testAll')) { if (needsClaude()) { openClaude(); return; } asked = true; drawBar(); return; }
    if (on('#testAllYes')) { start(data.tests.filter((t) => canRun(t) && !t.active)); return; }
    if (on('#testAllNo')) { asked = false; drawBar(); return; }
    if (on('#testStop')) { send('stop'); return; }
    if (on('#testBack')) { location.hash = '#test'; return; }
    if (on('#testTitle')) { showScenario(); return; }
    if (on('#testToDiv')) { goTo('left'); return; }
    if (on('#testToScene')) {
      const t = data.tests.find((x) => x.key === route()[1]);
      if (shown) replay.show(shown.scene, shown.finding, `${route()[1]}/${shown.id}`); else if (t) replay.show(t.scene, null, t.key);
      return;
    }
    if ((x = on('.path [data-u], .path [data-go]'))) {
      want = x.dataset.go || Number(x.dataset.u);
      const run = on('[data-pick]');
      const t = on('[data-test]');
      if (run && run.classList.contains('on')) { goTo(want); want = null; } else location.hash = run ? `#test/${route()[1]}/${run.dataset.pick}` : `#test/${t.dataset.test}`;
      return;
    }
    if ((x = on('[data-checks]'))) { want = 'check'; location.hash = `#test/${x.dataset.checks}`; return; }
    if ((x = on('[data-pick]'))) { location.hash = `#test/${route()[1]}/${x.dataset.pick}`; return; }
    if ((x = on('[data-judge-run]'))) { replay.chooseVerdict(shown.finding, x.dataset.judgeRun); return; }
    if ((x = on('[data-see]'))) { inspect(x.dataset.see); return; }
    if ((x = on('[data-test]'))) location.hash = `#test/${x.dataset.test}`;
  });
  // Pointing at one call on the script lights the whole stretch it is in.
  $('viewTest').addEventListener('mouseover', (e) => {
    for (const x of document.querySelectorAll('.path .hit.same')) x.classList.remove('same');
    const hit = e.target.closest('.path .hit');
    if (hit) for (const x of hit.parentElement.querySelectorAll(`[data-part="${hit.dataset.part}"]`)) x.classList.add('same');
  });
  window.addEventListener('resize', () => { if (shown) setLane(); });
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
  window.addEventListener('hashchange', () => { want = spot() ?? want; draw(); });
  window.rehearsalTests = { load, redraw: () => { if (shown && drawn) draw(); }, needsOf: (scene) => { const t = data && data.tests.find((x) => x.scene === scene); return t && t.needs.length ? t.needs : null; } };
  load().then(beat);
})();
