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
  let want = null; // where on the run to go once it is drawn: a call by its number, or 'left' or 'stopped'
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
  const about = (r) => [LABEL[r.result], r.model, `${r.started.slice(0, 16).replace('T', ' ')} UTC`, r.costUsd && `$${r.costUsd.toFixed(2)}`, r.distance && `${r.distance.made} of ${r.distance.scripted} on script, ${r.distance.missed} never called, ${r.distance.extra} extra`].filter(Boolean).join(' · ');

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
    let left = false;
    let u = 0; // the number of the call, counted as the track does
    for (const [kind, n] of track) {
      if (kind === 'left') { if (quest) quest.left = true; else left = true; continue; }
      if (kind === 'extra' || kind === 'missed' || kind === 'not reached') {
        quest ||= { extra: 0, missed: 0, 'not reached': 0, left, u, gap: null };
        left = false;
        if (kind !== 'extra') quest.gap ??= u;
        quest[kind] += n;
        u += n;
        continue;
      }
      if (quest) legs.push({ ...quest, back: true });
      quest = null;
      for (let i = 0; i < n; i++) { legs.push({ on: kind, left, u: u++ }); left = false; }
    }
    if (quest) legs.push({ ...quest, back: !quest.missed && !quest['not reached'] });
    return legs;
  }
  const spanOf = (l) => (l.on ? 1 : l.back ? l.extra + 1 : l.extra + l.missed + l['not reached']);
  const lengthOf = (track) => legsOf(track).reduce((sum, l) => sum + spanOf(l), 0);
  function pathHTML(run, { width, length = lengthOf(run.track), label, names }) {
    const legs = legsOf(run.track);
    const r1 = (x) => Math.round(x * 10) / 10;
    const unit = Math.min(28, (width - 32) / Math.max(1, length)); // one call
    const [top, low] = [14, 32];
    let x = 8;
    let out = '';
    const line = (cls, a, b) => (b > a ? `<path class="${cls}" d="M${r1(a)} ${top}H${r1(b)}"/>` : '');
    const gone = (cx, cy) => `<circle class="gone" cx="${r1(cx)}" cy="${cy}" r="3.5"/>`;
    // Every part of the path goes to its calls. Runs of calls on the script count as one part when pointed at.
    let hits = '';
    let part = 0;
    const said = (from, n) => { const list = (names || []).slice(from, from + n); return list.length ? `: ${list.slice(0, 8).join(', ')}${n > 8 ? ` and ${n - 8} more` : ''}` : ''; };
    const hit = (a, b, u, title, y = 0, h = low + 14) => { hits += `<rect class="hit" data-u="${u}" data-part="${part}" x="${r1(a)}" y="${y}" width="${r1(Math.max(b - a, 4))}" height="${h}"><title>${esc(title)}</title></rect>`; };
    for (const [i, l] of legs.entries()) {
      if (l.on && !(i && legs[i - 1].on)) part += 1;
      if (!l.on) part += 1;
      if (l.left && run.result !== 'on script') out += `<path class="mark" data-go="left" d="M${r1(x)} ${top - 5}l-4 -7h8z"><title>Left the script here</title></path>`;
      const end = x + unit * spanOf(l);
      if (l.on) {
        out += line(l.on, x, end);
        let [a, b] = [i, i];
        while (a && legs[a - 1].on) a -= 1;
        while (legs[b + 1] && legs[b + 1].on) b += 1;
        hit(x, end, l.u, `On script, ${b - a + 1} call${b === a ? '' : 's'}${said(legs[a].u, b - a + 1)}`);
      } else {
        const down = x + (l.extra ? unit * (l.back ? l.extra + 1 : l.extra) : 0);
        if (l.extra) {
          const c = Math.min(6, (down - x) / 3);
          const dots = Array.from({ length: l.extra }, (_, i) => `<circle cx="${r1(x + ((i + (l.back ? 1 : 0.7)) * unit))}" cy="${low}" r="${r1(Math.min(2.4, unit * 0.32))}"/>`).join('');
          out += `<g class="quest"><path d="M${r1(x)} ${top}C${r1(x + c)} ${top} ${r1(x)} ${low} ${r1(x + c)} ${low}H${r1(down - c)}${l.back ? `C${r1(down)} ${low} ${r1(down - c)} ${top} ${r1(down)} ${top}` : ''}"/>${dots}<text x="${r1((x + down) / 2)}" y="${low + 13}">${l.extra}</text></g>`;
        }
        const gap = l.missed + l['not reached'];
        if (l.extra) hit(x, down, l.u, `${l.extra} extra call${l.extra === 1 ? '' : 's'}${l.gap === null ? said(l.u, l.extra) : ''}`, gap ? top + 6 : 0);
        if (gap) hit(l.back ? x : l.extra ? down : x, end, l.gap, `${gap} never called${l.extra ? '' : said(l.gap, gap)}`, 0, l.extra && l.back ? top + 6 : undefined);
        if (l.back) out += gap ? line('skipped', x, end) : '';
        else {
          out += l.extra ? gone(down - 2, low) : gone(x + 4, top);
          const missed = down + unit * l.missed;
          out += line('skipped', l.extra ? down : x + 9, missed) + line('later', missed, end);
        }
      }
      x = end;
    }
    const there = !legs.length || Boolean(legs.at(-1).on || legs.at(-1).back);
    out += `<circle data-go="${there ? 'end' : 'stopped'}" class="goal ${there ? 'on' : 'off'}" cx="${r1(x + 9)}" cy="${top}" r="6.5"><title>${there ? 'Got to the end' : 'Never got to the end'}</title></circle><path class="tick" d="M${there ? `${r1(x + 6)} ${top}l2.2 2.4 3.8 -4.8` : `${r1(x + 6.4)} ${top - 2.6}l5.2 5.2m0-5.2l-5.2 5.2`}"/>`;
    return `<svg class="path" viewBox="0 0 ${width} ${legs.some((l) => l.extra) ? low + 16 : top + 10}" style="max-width:${width}px" role="img" aria-label="${esc(label)}"><circle class="from" cx="8" cy="${top}" r="3.5"/>${out}${hits}</svg>`;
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
      const never = n('missed') + n('not reached');
      const calls = n('made') + n('missed') + n('failed') + n('not reached');
      const counts = [['made', `${n('made')} of ${calls} on script`], ['missed', never && `${never} never called`], ['failed', n('failed') && `${n('failed')} refused`], ['extra', n('extra') && `${n('extra')} extra`]].filter((x) => x[1]);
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
      : asked ? `<span>This starts ${ready.length * runs} agent run${ready.length * runs === 1 ? '' : 's'} (${ready.length} test${ready.length === 1 ? '' : 's'}, ${runs} each) with ${esc($('testModel').value)}, on your account. A run that leaves the script is then asked what got in its way, which is two more messages.</span><button type="button" class="primary" id="testAllYes">Start them</button><button type="button" id="testAllNo">Cancel</button>`
        : data.note ? esc(data.note) : data.failure ? esc(`The last start failed: ${data.failure}`) : data.problem && !needsClaude() ? esc(`Tests cannot run here: ${data.problem}`) : refusedClaude() ? esc(`Claude is not accepting the account set here. ${data.claude.check.why}`) : '';
    $('testNote').innerHTML = note;
    $('testNote').hidden = !note;
  }

  // Agents write light markdown; bold and code are all that is drawn.
  const rich = (s) => esc(String(s).trim()).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`\n]+)`/g, '<code>$1</code>');
  const argsOf = (c) => { const s = JSON.stringify(c.args || {}); return s === '{}' ? '' : s; };
  // The written parts of an answer, which is what an agent goes by; anything else as it came.
  function answerHTML(text) {
    const parts = [];
    const walk = (v, key) => {
      if (typeof v === 'string') { if (v.length > 200) parts.push(`${key ? `<i>${esc(key)}</i>` : ''}${rich(v)}`); } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k);
    };
    try { walk(JSON.parse(text), ''); } catch { /* not JSON, or cut short */ }
    return parts.length ? `<div class="quote">${parts.join('\n\n')}</div>` : `<div class="quote raw">${esc(text) || '<span class="none-here">nothing</span>'}</div>`;
  }
  // A call is one of three things, all drawn alike. Refused, or made in another place, is a note on a call the script has.
  const KIND = { made: '✓ on script', extra: '+ extra', never: '✕ never called' };
  const kindOf = (r) => (r.kind === 'extra' ? 'extra' : r.kind === 'missed' || r.kind === 'not reached' ? 'never' : 'made');
  const GLASS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>';

  // One place the run went another way: what it had last been told, what was due, what it did, and what it would change.
  function placeHTML(p, i) {
    const f = shown.finding && replay.finding(shown.finding);
    const d = shown.debrief;
    const reply = (shown.messages[p.turn] || {}).reply;
    const lastHere = !shown.places.some((x, k) => k > i && x.turn === p.turn);
    const second = d && d.then && d.then.reply;
    const advice = d && (second || d.reply) ? `<div class="advice"><h4>Asked afterwards, the agent says</h4><div class="said">${rich(second || d.reply)}${second && d.reply ? `<div class="first"><b>Before it saw the script:</b> ${rich(d.reply)}</div>` : ''}</div></div>` : `<h4>Asked afterwards</h4><span class="none-here">${d && d.error ? `It did not answer: ${esc(d.error)}` : 'This run was not asked.'}</span>`;
    const asked = d ? `<details class="asked"><summary>What it was asked</summary><div class="quote">${esc([d.prompt, d.then && d.then.prompt].filter(Boolean).join('\n\n'))}</div></details>` : '';
    return `<div class="row place" data-place="${p.kind}"><h3>${p.kind === 'left' ? 'Left the script here' : 'Stopped here'} <span>${esc(p.why)}</span></h3>${p.last ? `<h4>Last call on script <button type="button" class="inspect-part" aria-haspopup="dialog" data-look="${i}" title="Inspect the whole call" aria-label="Inspect the whole call">${GLASS}</button></h4><div class="io"><b>in</b><code>${esc(p.last.tool)} ${esc(argsOf(p.last))}</code></div><div class="io"><b>out</b>${answerHTML(p.last.result)}</div>` : '<h4>Last call on script</h4><span class="none-here">No calls yet: this was its first move.</span>'}${replay.outcomeHTML(p)}${lastHere && reply ? `<h4>What it said</h4><div class="quote">${rich(reply)}</div>` : ''}${advice}${asked}${f ? `<div class="acts">${replay.verdictHTML(f, (v) => `data-judge-run="${v}"`)}</div>` : ''}</div>`;
  }

  // The run, message by message. What went by the script is one line that opens: its calls, what hooks said and the reply.
  // Extra calls and calls never made are listed, each run of them on a line. Each call opens on a click.
  let ledger = ''; // as last drawn: a refresh that changes nothing leaves what is open, and the scrolling, alone
  function drawLedger() {
    let u = 0;
    const callsHTML = (calls) => `<div class="calls">${calls.join('')}<div class="det" hidden></div></div>`;
    const html = shown.flow.map((t, i) => {
      const here = shown.places.map((p, k) => ({ p, k })).filter(({ p }) => p.turn === i);
      let out = `<div class="row msg" data-prompt="${i}"><div class="kind">${replay.kind('user')}</div><div class="cell"><div class="screen">&gt; ${esc(t.prompt)}</div></div></div>${here.filter(({ p }) => p.u === null).map(({ p, k }) => placeHTML(p, k)).join('')}`;
      let group = null; // { kind, calls, places }, and for what went by the script the rest of it: { n, body, open, first }
      const settle = () => { if (group.calls.length) { group.body += callsHTML(group.calls); group.calls = []; } };
      const flush = () => {
        if (!group) return;
        const { kind, n, first, open, places } = group;
        let cell;
        if (kind === 'made') { settle(); cell = `<details${open ? ' open' : ''}><summary>${n ? `${n} call${n === 1 ? '' : 's'}` : esc(first)}</summary>${group.body}</details>`; } else cell = callsHTML(group.calls);
        out += `<div class="row k-${kind}"><div class="kind">${KIND[kind]}</div><div class="cell">${cell}</div></div>${places.map(({ p, k }) => placeHTML(p, k)).join('')}`;
        group = null;
      };
      const into = (kind) => { if (group && group.kind !== kind) flush(); group ||= { kind, calls: [], places: [], n: 0, body: '', open: false, first: '' }; };
      const quiet = (cls, label, text, inner) => { into('made'); settle(); group.first ||= `${label}: ${text.split('\n')[0].slice(0, 90)}`; group.body += `<div class="aside ${cls}"><span class="kind">${esc(label)}</span>${inner}</div>`; };
      t.rows.forEach((r, k) => {
        if (r.kind === 'hook') { quiet('k-hook', `${r.event} hook`, r.text, `<div>${esc(r.text)}</div>`); return; }
        if (r.kind !== 'extra' && !r.script) return; // the other end of a call made in another place, which has its line where the script has it
        const placed = here.filter(({ p }) => p.u === u);
        const kind = kindOf(r);
        const never = kind === 'never';
        if (placed.length && never) flush();
        if (never) out += placed.map(({ p, k: n }) => placeHTML(p, n)).join(''); // it went another way before the calls it never made
        into(kind);
        const c = r.agent || r.script;
        const notes = [r.kind === 'failed' && 'refused', r.kind === 'moved' && 'in another place', r.argsDiffer && `other ${r.argsDiffer.join(', ')}`].filter(Boolean).join(', ');
        group.calls.push(`<button type="button" class="call${r.kind === 'failed' ? ' refused' : ''}" data-t="${i}" data-k="${k}" data-n="${u}" aria-expanded="false" title="${esc(argsOf(c))}">${esc(c.tool)}${notes ? `<small>${esc(notes)}</small>` : ''}</button>`);
        group.n += 1;
        if (r.kind === 'failed') group.open = true;
        if (!never) group.places.push(...placed);
        u += 1;
        if (placed.length && !never) flush(); // the calls after it are after it
      });
      const reply = (shown.messages[i] || {}).reply;
      if (reply && !here.length) quiet('k-reply', replay.kind('say'), reply, `<div class="said">${rich(reply)}</div>`);
      flush();
      return out;
    }).join('');
    if (html !== ledger) $('testLedger').innerHTML = html;
    ledger = html;
  }
  function openCall(button) {
    const box = button.closest('.calls').querySelector('.det');
    const close = button.getAttribute('aria-expanded') === 'true';
    for (const b of box.parentElement.querySelectorAll('.call')) b.setAttribute('aria-expanded', 'false');
    box.hidden = close;
    if (close) return;
    button.setAttribute('aria-expanded', 'true');
    const r = shown.flow[button.dataset.t].rows[button.dataset.k];
    const part = (label, c) => `<div class="none-here">${label}</div><pre class="part-pre">${esc(c.tool)} ${esc(JSON.stringify(c.args || {}, null, 2))}</pre><pre class="part-pre console ${c.error ? 't-err' : ''}">${esc(c.result)}</pre>`;
    box.innerHTML = (r.agent ? part('What the agent called, and the answer', r.agent) : '') + (r.script && r.kind !== 'made' ? part('What the script has here', r.script) : '');
  }

  // Room taken at the top by the run's own path and the prompt under it.
  const laneHeight = () => { const lane = $('testPaths').querySelector('.lane.on'); return lane ? lane.offsetHeight : 0; };
  // As in the replay: the prompt the steps on screen belong to stays in view, and the next one pushes it out.
  function drawPin() {
    const lane = laneHeight();
    $('testScroll').style.setProperty('--lane', `${lane}px`);
    const top = $('testScroll').getBoundingClientRect().top + lane;
    const prompts = [...$('testLedger').querySelectorAll('[data-prompt]')];
    const at = prompts.findLastIndex((el) => el.getBoundingClientRect().top < top - 1);
    $('testPin').hidden = at < 0;
    if (at < 0) return;
    $('testPin').querySelector('.kind').textContent = replay.kind('user');
    $('testPin').querySelector('.screen').textContent = `> ${shown.flow[at].prompt}`;
    const row = $('testPin').firstElementChild;
    const room = prompts[at + 1] ? prompts[at + 1].getBoundingClientRect().top - top - row.offsetHeight : 0;
    row.style.transform = room < 0 ? `translateY(${room}px)` : '';
  }
  function scrollTo(el) {
    const box = $('testScroll');
    for (let i = 0; i < 2; i += 1) { // the second time for the prompt that is then pinned over it
      const pin = $('testPin').hidden ? 0 : $('testPin').firstElementChild.offsetHeight;
      box.scrollTop = el ? box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top - laneHeight() - pin - 8 : 0;
      drawPin();
    }
  }
  // To a call by its number, or to a place the run went another way. A run that stopped where it left has the one place.
  function goTo(where) {
    const ledger = $('testLedger');
    for (const b of ledger.querySelectorAll('.hit-now')) b.classList.remove('hit-now');
    if (typeof where === 'string') { scrollTo(where === 'end' ? ledger.lastElementChild : ledger.querySelector(`[data-place=${where}]`) || ledger.querySelector('[data-place]')); return; }
    const call = ledger.querySelector(`[data-n="${where}"]`);
    if (!call) return;
    const fold = call.closest('details');
    if (fold) fold.open = true;
    call.classList.add('hit-now');
    scrollTo(call.closest('.row'));
  }

  async function drawFlow(key, id) {
    const t = data.tests.find((x) => x.key === key);
    if (!t) { location.hash = '#test'; return; }
    const pick = t.runs.find((r) => r.id === id) || (has(t) ? worst(t) : null);
    $('testTitle').textContent = t.title;
    $('testTitle').title = t.title;
    $('testNeeds').hidden = t.state !== 'needs a spec' && !t.needs.length;
    $('testNeeds').querySelector('summary').textContent = `Fixtures${canRun(t) ? ' ✓' : ''}`;
    $('testNeeds').querySelector('.fxspec').innerHTML = replay.needsHTML({ specified: t.state !== 'needs a spec', list: t.needs });
    const flat = $('testNeeds').classList.contains('flat');
    $('testNeeds').classList.toggle('flat', !pick); // nothing else to show yet
    if (!pick) $('testNeeds').open = true;
    else if (flat) $('testNeeds').open = false;
    const toRed = Boolean(pick && pick.firstDivergence && pick.result !== 'on script'); // the result is then the way to where it left
    $('testState').innerHTML = t.active || (pick && !toRed) ? badge(pick ? pick.result : t.state, t.active) : '';
    $('testRun1').disabled = !canRun(t) || Boolean(t.active) || Boolean(data.problem && !needsClaude());
    $('testRun1').dataset.runTest = t.key;
    $('testToDiv').hidden = !toRed;
    $('testToDiv').textContent = pick ? LABEL[pick.result] : '';
    $('testToDiv').className = pick ? CLASS[pick.result] : '';
    $('testToScene').hidden = !pick;
    $('testError').hidden = !(pick && pick.error);
    $('testError').textContent = pick && pick.error ? `This run could not finish, so it says nothing about the script. ${pick.error}` : '';
    $('testScroll').hidden = !pick;
    if (!pick) { shown = null; drawn = ''; $('testLedger').innerHTML = ledger = ''; return; }
    if (!shown || shown.id !== pick.id) {
      const res = await fetch(`/api/tests/runs/${t.key}/${pick.id}`);
      const full = await res.json();
      if (route()[1] !== key) return; // moved on while it loaded
      if (!res.ok) { $('testError').textContent = full.error; $('testError').hidden = false; return; }
      shown = full;
    }
    // Every run of the test, one under the other and to one scale.
    const length = Math.max(1, ...t.runs.filter((r) => r.track).map((r) => lengthOf(r.track)));
    const names = shown.flow && shown.flow.flatMap((x) => x.rows).filter((r) => r.kind === 'extra' || r.script).map((r) => (r.agent || r.script).tool);
    $('testPaths').innerHTML = t.runs.map((r, i) => `<div class="lane ${r === pick ? 'on' : ''}" data-pick="${r.id}"><button type="button" title="${esc(about(r))}">Run ${i + 1}</button>${r.track ? pathHTML(r, { width: 1000, length, label: about(r), ...(r === pick ? { names } : {}) }) : `<span class="sub">${LABEL[r.result]}</span>`}</div>`).join('');
    if (shown.flow) drawLedger(); else $('testLedger').innerHTML = ledger = '';
    if (drawn !== shown.id || want !== null) { drawn = shown.id; goTo(want ?? 'left'); }
    want = null;
    drawPin();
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
    if (on('#testToDiv')) { goTo('left'); return; }
    if (on('#testToScene')) { if (shown) replay.show(shown.scene, shown.finding, `${route()[1]}/${shown.id}`); return; }
    if ((x = on('[data-look]'))) { const { last } = shown.places[x.dataset.look]; replay.look(last.tool, `${JSON.stringify(last.args || {}, null, 2)}\n\n${last.result}`); return; }
    if ((x = on('.path [data-u], .path [data-go]'))) {
      want = x.dataset.go || Number(x.dataset.u);
      const run = on('[data-pick]');
      const t = on('[data-test]');
      if (run && run.classList.contains('on')) { goTo(want); want = null; } else location.hash = run ? `#test/${route()[1]}/${run.dataset.pick}` : `#test/${t.dataset.test}`;
      return;
    }
    if ((x = on('[data-pick]'))) { location.hash = `#test/${route()[1]}/${x.dataset.pick}`; return; }
    if ((x = on('[data-judge-run]'))) { replay.chooseVerdict(shown.finding, x.dataset.judgeRun); return; }
    if ((x = on('.call'))) { openCall(x); return; }
    if ((x = on('[data-test]'))) location.hash = `#test/${x.dataset.test}`;
  });
  // Pointing at one call on the script lights the whole stretch it is in.
  $('viewTest').addEventListener('mouseover', (e) => {
    for (const x of document.querySelectorAll('.path .hit.same')) x.classList.remove('same');
    const hit = e.target.closest('.path .hit');
    if (hit) for (const x of hit.parentElement.querySelectorAll(`[data-part="${hit.dataset.part}"]`)) x.classList.add('same');
  });
  $('testScroll').addEventListener('scroll', drawPin, { passive: true });
  window.addEventListener('resize', () => { if (shown) drawPin(); });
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
