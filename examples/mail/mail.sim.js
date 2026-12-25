// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Agent mail. This file is the requirements, the model and the scenarios in one structure.
const { start, user, call, say, stop, meanwhile, note, expect, taskComplete, goto, subscribe: subEvent, push } = AgentSim.steps;
const scene = AgentSim.scene;

const DOWNLOAD_LIMIT = 1000; // characters of JSON
const LIST_KEYS = ['id', 'from', 'subject', 'date', 'state'];

// ---- model -------------------------------------------------------------------------------
const ADDR_RE = /^[A-Za-z0-9._+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?$/;
const normAddr = (v) => {
  const s = String(v || '').trim();
  if (!s || !ADDR_RE.test(s)) throw new Error(`invalid address "${v}": use a role name or name@domain with no spaces`);
  return s.toUpperCase();
};

const rolesOf = (s, ctx) => {
  const v = s.subs[ctx.agent];
  return Array.isArray(v) ? v : v ? [v] : [];
};
const roleOf = (s, ctx, explicit) => {
  const roles = rolesOf(s, ctx);
  if (!roles.length) throw new Error('not subscribed to a role. Call subscribe(role) first.');
  if (explicit) {
    const r = normAddr(explicit);
    if (!roles.includes(r)) throw new Error(`not subscribed to ${r}`);
    return r;
  }
  return roles[0];
};
const inboxOf = (s, role) => s.mail.filter((m) => m.box[role] === 'inbox');
const row = (m, role) => ({ id: m.id, from: m.from, subject: m.subject, date: m.date, state: m.state[role] });
const find = (s, id) => {
  const m = s.mail.find((x) => x.id === id);
  if (!m) throw new Error(`no message ${id}`);
  return m;
};
const findAtt = (s, id) => {
  const a = s.atts[id];
  if (!a) throw new Error(`no attachment ${id}`);
  return a;
};

const SCHEMA_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;
function validateJsonSchema(val, schema, path = '$') {
  if (!schema || typeof schema !== 'object') return;
  if (schema.type) {
    const actual = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
    if (actual !== schema.type) throw new Error(`schema violation at ${path}: expected ${schema.type}, got ${actual}`);
  }
  if (schema.type === 'object' && val && typeof val === 'object' && !Array.isArray(val)) {
    for (const req of schema.required || []) {
      if (!(req in val)) throw new Error(`schema violation at ${path}: missing required property "${req}"`);
    }
    for (const [k, propSchema] of Object.entries(schema.properties || {})) {
      if (k in val) validateJsonSchema(val[k], propSchema, `${path}.${k}`);
    }
  }
  if (schema.type === 'array' && Array.isArray(val) && schema.items) {
    val.forEach((item, i) => validateJsonSchema(item, schema.items, `${path}[${i}]`));
  }
}

function deliver(s, from, a, now) {
  if (!a.subject || a.subject.length > 120 || a.subject.includes('\n')) throw new Error('subject must be one line, 120 chars max');
  if ((a.body || '').length > 4096) throw new Error('body over 4 KB. Put it in an attachment.');
  for (const x of a.attachments || []) {
    if (x.schema) {
      const def = s.schemas && s.schemas[x.schema];
      if (!def) throw new Error(`unknown attachment schema "${x.schema}": call register_schema first`);
      validateJsonSchema(x.json, def);
    }
  }
  const id = `m${++s.seq}`;
  const attachments = (a.attachments || []).map((x) => {
    const aid = `a${++s.aseq}`;
    s.atts[aid] = { id: aid, name: x.name, schema: x.schema || null, size: JSON.stringify(x.json).length, json: x.json };
    return aid;
  });
  const parent = a.reply_to ? find(s, a.reply_to) : null;
  const m = { id, from, to: a.to, subject: a.subject, body: a.body || '', date: now, thread_id: parent ? parent.thread_id : id, attachments, state: {}, box: {}, told: {} };
  for (const r of a.to) {
    m.state[r] = 'new';
    m.box[r] = 'inbox';
  }
  m.box[from] = m.box[from] || 'sent';
  s.mail.push(m);
  return { id };
}

// Counts, and the one-line notice. Reporting moves `new` to `unread`.
function report(s, role) {
  const inbox = inboxOf(s, role);
  const out = { new: 0, unread: 0, total: inbox.length };
  for (const m of inbox) {
    if (m.state[role] === 'new') {
      out.new++;
      m.state[role] = 'unread';
      m.told[role] = (m.told[role] || 0) + 1;
    } else if (m.state[role] === 'unread') out.unread++;
  }
  return out;
}
const line = (role, c) => `${role}: ${c.new} new, ${c.unread} unread, ${c.total} in inbox`;
const START_HINT = 'Mail: no role yet. Call subscribe(role) to take an inbox.';
const startLine = (role, c) => `Mail ${line(role, c)}. read_box lists, read_mail opens.`;

function uniqueSpillPath(s, name) {
  const dir = '/tmp/mail-attachments';
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let path = `${dir}/${name}`;
  let n = 1;
  while (s.files.includes(path)) {
    n++;
    path = `${dir}/${stem}-${n}${ext}`;
  }
  s.files.push(path);
  return { path, renamed: n > 1 };
}

const DEFAULT_SCHEMAS = {
  'perf.trace-summary.v1': {
    title: 'Performance Trace Summary v1',
    type: 'object',
    required: ['summary', 'slowest'],
    properties: {
      summary: { type: 'object', properties: { p50_ms: { type: 'number' }, p95_ms: { type: 'number' }, baseline_p95_ms: { type: 'number' } } },
      slowest: { type: 'array', items: { type: 'object', properties: { fn: { type: 'string' }, ms: { type: 'number' } } } },
      samples: { type: 'array', items: { type: 'object', properties: { t: { type: 'number' }, ms: { type: 'number' } } } },
    },
  },
};

function world(count, extra) {
  const s = { seq: 0, aseq: 0, mail: [], atts: {}, files: [], schemas: JSON.parse(JSON.stringify(DEFAULT_SCHEMAS)), subs: { 'perf-agent': 'PERFORMANCE', 'sysadmin-agent': 'OPS-SYSADMIN' } };
  for (let i = 1; i <= count; i++) {
    deliver(s, 'OPS-SYSADMIN', { to: ['VIEWER'], subject: `Nightly backup report ${i}`, body: 'All volumes backed up.' }, new Date(Date.UTC(2018, 0, i, 3, 30)).toISOString());
  }
  for (const m of s.mail) m.state.VIEWER = 'read';
  if (extra) extra(s);
  return s;
}

const isList = (ev) => ev.type === 'tool' && !ev.error && (ev.tool === 'read_box' || ev.tool === 'search_box');

AgentSim.define({
  name: 'Agent mail',
  server: 'mail',
  harness: 'claude-code',
  // Claude Code delivers MCP events only as an opt-in channel on a connection that is not 2026-07-28, so
  // the replay pins that. Under it MCP Tasks are unavailable (they need 2026-07-28): select
  // protocol 2026-07-28 to see the opposite trade.
  harnessOptions: { version: '2.1.331', protocol: '2025-11-25', optIns: ['--channels'], auth: 'claude.ai' },

  intent: {
    summary: 'Let autonomous coding agents and their human operator coordinate asynchronously across separate workspaces and sessions — without copy-pasting between terminals or drowning an agent’s attention in noise.',
    personas: [
      {
        name: 'Human Operator',
        role: 'Engineering lead running multiple agents',
        description: 'Runs several long-lived coding agents in parallel across different components (UI, performance, infrastructure). Steps in to guide decisions, not to act as a human message relay.',
        goals: [
          'Let agents hand off findings, alerts, and tasks directly to each other across workspaces',
          'Start an agent workspace ready for its role without repeating boilerplate instructions every session',
          'Trust that important cross-team notices are not dropped when an agent restarts or sits idle',
        ],
        pains: [
          'Having to copy-paste reports and status updates manually between terminal windows',
          'Agents forgetting ongoing cross-team threads whenever a session restarts',
        ],
      },
      {
        name: 'Worker Coding Agent',
        role: 'Focused component owner',
        description: 'Spends most of its time deep in a single codebase task with a finite attention/context budget. Needs timely awareness of relevant updates without losing focus.',
        goals: [
          'Stay focused on the current task and only be nudged when something genuinely new arrives',
          'Keep its working context clean and small even when receiving large diagnostic reports',
          'Pick up right where the previous session left off after a restart or handover',
        ],
        pains: [
          'Getting distracted by repeated reminders about things it already knows',
          'Large dumps of raw data crowding out the code and task it is actually working on',
        ],
      },
      {
        name: 'Peer / Service Agent',
        role: 'Automated monitor or specialist teammate',
        description: 'Runs scheduled checks, benchmarks, or cluster operations and needs to notify the right component owner — even if that owner is busy or between sessions.',
        goals: [
          'Deliver structured findings reliably to a role rather than a specific ephemeral session',
          'Ensure recipients understand the structure of attached data without guesswork',
          'Keep follow-up replies tied to the original conversation',
        ],
        pains: [
          'Messages lost because the recipient session was offline or restarted',
          'Recipients misreading or failing to parse attached data because its format was undocumented or invalid',
        ],
      },
    ],
    stories: [
      {
        title: 'An overnight regression report reaches the component owner',
        persona: 'Worker Coding Agent',
        narrative: 'While a UI engineer agent is finishing a small polish task, the performance monitor discovers a 3x render regression and sends over a detailed trace report. Instead of interrupting mid-thought or dumping a huge file into the conversation, the agent gets a brief heads-up when it pauses, checks what shape the report has, pulls out just the culprit function, and replies that it is taking the fix.',
        scenes: ['Mail arrives while the agent works', 'The agent checks the attachment schema, queries the file, and replies'],
      },
      {
        title: 'Fresh session inherits the role seamlessly',
        persona: 'Human Operator',
        narrative: 'The operator spins up a new session for a component workspace. Without anyone reminding it who it is or asking it to check for messages, the agent immediately knows its role and sees the two infrastructure notices that arrived overnight.',
        scenes: ['The role comes from AGENT_MAIL_INBOX', 'Handover to a new session'],
      },
      {
        title: 'An idle agent wakes up for an urgent alert',
        persona: 'Worker Coding Agent',
        narrative: 'When nothing new has arrived, the agent finishes its work and rests quietly. Later, while it is sitting idle between tasks, an infrastructure alert arrives — waking it up right away so it can handle the notice without waiting for a human to poke it.',
        scenes: ['Mail arrives while the agent is idle (MCP Event)'],
      },
      {
        title: 'Wearing two hats during an incident',
        persona: 'Human Operator',
        narrative: 'An on-call agent needs to see which mailboxes exist, step into one role, and then monitor two roles at once during a maintenance window — without having to tear down its session or lose its place.',
        scenes: ['An agent lists inboxes and connects to one', 'Switch to two mailboxes in the same session', 'The agent searches the mailbox with filters'],
      },
      {
        title: 'Catching broken structured reports before they land',
        persona: 'Peer / Service Agent',
        narrative: 'Before broadcasting a new kind of structured release report, a service agent publishes the expected format so everyone agrees on it. When a draft report accidentally omits a required field, it is caught immediately on send rather than confusing downstream agents.',
        scenes: ['An agent registers a schema and sends a validated attachment'],
      },
    ],
  },

  requirements: {
    'ROLE-INBOX': 'An inbox belongs to a role. A new session that takes the role sees the mail the last session left.',
    'START-LINE': 'At session start an agent with a role gets one line: the role, the inbox counts and the two tools that read mail.',
    'START-HINT': 'With no role, session start tells the agent in one line how to take one.',
    'ENV-ROLE': 'When AGENT_MAIL_INBOX is set in the environment, session start subscribes the agent to that mailbox (or comma-separated mailboxes). No prompt is needed.',
    'QUIET-STOP': 'At stop the agent is told the inbox counts only when something is new.',
    'ONE-LINE': 'A notification is one line.',
    'NOTIFY-ONCE': 'An agent is told about a message once.',
    'LIST-LIGHT': 'A list returns id, from, subject, date and state. It never returns a body.',
    'PAGE-CAP': 'A list returns at most 50 rows.',
    'READ-MARKS': 'Opening a mail marks it read. Listing a box does not.',
    'BIG-SPILL': 'Downloading an attachment has no size limit: it runs as an async MCP Task and writes to a spill file, returning only the file path and byte size so chat stays compact.',
    'SPILL-COLLISION': 'When downloading an attachment whose filename already exists, the server picks a non-colliding filename (e.g. trace-summary-2.json) instead of overwriting.',
    'ATT-SCHEMA': 'The mail server hosts a JSON attachment schema registry (register_schema, get_schema); attachments tagged with a schema are validated on send_mail and carry their schema name in metadata.',
    'SEARCH-BOX': 'search_box filters a mailbox (inbox, sent, archive) by query/fields, sender (from), unread_only, has_attachments, and attachment schema.',
    THREAD: 'A reply stays in the thread of the mail it answers.',
    ARCHIVE: 'Archiving moves mail out of the inbox.',
    UNSUBSCRIBE: 'After unsubscribe, the hooks print nothing for that agent, even when mail arrives.',
    'ADDR-FORMAT': 'A mailbox address accepts either a short role name or an email-style name@domain address (normalized case-insensitively) and rejects blank or whitespace addresses.',
    'LIST-INBOXES': 'An agent can list available mailboxes with their counts and connect or switch to one in the same session.',
    'MULTI-SUB': 'An agent can subscribe to multiple mailboxes at once in the same session; hooks report new mail across all subscribed mailboxes on one line.',
    'EVENT-WAKE': 'When mail arrives while an agent is idle, the server pushes a mail.arrived MCP Event to wake the agent without needing a Stop hook.',
  },

  worlds: {
    'Quiet inbox': () => world(12),
    // The workspace already holds the VIEWER role, and two mails arrived overnight.
    'Full inbox': () =>
      world(3000, (s) => {
        s.subs.viewer = 'VIEWER';
        deliver(s, 'PERFORMANCE', { to: ['VIEWER'], subject: 'Weekly render numbers', body: 'All flat.' }, '2026-11-25T02:00:00.000Z');
        deliver(s, 'OPS-SYSADMIN', { to: ['VIEWER'], subject: 'the server reboots at 18:00 for a kernel update', body: 'Save your work.' }, '2026-11-25T06:00:00.000Z');
      }),
  },

  tools: {
    list_inboxes: {
      implements: ['LIST-INBOXES', 'ROLE-INBOX'],
      doc: 'List known mailboxes with unread/total counts and whether this session is connected.',
      example: {},
      run(s, _a, ctx) {
        const roles = new Set();
        for (const v of Object.values(s.subs)) for (const r of (Array.isArray(v) ? v : [v])) roles.add(r);
        for (const m of s.mail) for (const r of Object.keys(m.box)) roles.add(r);
        const mine = rolesOf(s, ctx);
        return [...roles].sort().map((role) => {
          const msgs = inboxOf(s, role);
          return {
            role,
            new: msgs.filter((m) => m.state[role] === 'new').length,
            unread: msgs.filter((m) => m.state[role] === 'unread').length,
            total: msgs.length,
            connected: mine.includes(role),
          };
        });
      },
    },
    subscribe: {
      implements: ['ROLE-INBOX', 'ADDR-FORMAT', 'MULTI-SUB'],
      doc: 'Bind this agent to one role/address (role) or multiple mailboxes at once (roles=[...]). Replaces any previous subscription.',
      example: { role: 'VIEWER' },
      run(s, a, ctx) {
        const raw = Array.isArray(a.roles) ? a.roles : a.role != null ? [a.role] : [];
        const list = [...new Set(raw.map(normAddr))];
        if (!list.length) throw new Error('subscribe requires role or non-empty roles');
        s.subs[ctx.agent] = list.length === 1 ? list[0] : list;
        return list.length === 1 ? { role: list[0] } : { roles: list };
      },
    },
    unsubscribe: {
      implements: ['UNSUBSCRIBE'],
      doc: 'Stop inbox reports for this agent.',
      example: {},
      run(s, a, ctx) {
        delete s.subs[ctx.agent];
        return { ok: true };
      },
    },
    inbox_status: {
      implements: ['NOTIFY-ONCE'],
      doc: 'Counts only: {new, unread, total}.',
      example: {},
      run: (s, a, ctx) => report(s, a.role || roleOf(s, ctx)),
    },
    read_box: {
      implements: ['LIST-LIGHT', 'PAGE-CAP', 'READ-MARKS'],
      doc: 'List a box. Returns id, from, subject, date, state. No bodies.',
      example: { unread_only: true },
      run(s, a, ctx) {
        const role = roleOf(s, ctx);
        const size = Math.min(a.page_size || 10, 50);
        const page = a.page || 1;
        let rows = s.mail.filter((m) => m.box[role] === (a.box || 'inbox'));
        if (a.unread_only) rows = rows.filter((m) => m.state[role] !== 'read');
        rows.sort((x, y) => (a.sort_order === 'ascending' ? 1 : -1) * x.date.localeCompare(y.date));
        return rows.slice((page - 1) * size, page * size).map((m) => row(m, role));
      },
    },
    search_box: {
      implements: ['LIST-LIGHT', 'PAGE-CAP', 'SEARCH-BOX'],
      doc: 'Search a mailbox (inbox|sent|archive) by query/fields (subject, body, from), sender (from), unread_only, has_attachments, and attachment schema.',
      example: { from: 'PERFORMANCE', has_attachments: true },
      run(s, a, ctx) {
        const role = roleOf(s, ctx, a.role);
        const box = a.box || 'inbox';
        const q = String(a.query || '').toLowerCase();
        const fields = a.fields || ['subject', 'body'];
        const fromFilter = a.from ? normAddr(a.from) : null;
        return s.mail
          .filter((m) => {
            if (m.box[role] !== box) return false;
            if (fromFilter && m.from !== fromFilter) return false;
            if (a.unread_only && m.state[role] === 'read') return false;
            if (a.has_attachments === true && m.attachments.length === 0) return false;
            if (a.has_attachments === false && m.attachments.length > 0) return false;
            if (a.schema && !m.attachments.some((id) => s.atts[id] && s.atts[id].schema === a.schema)) return false;
            if (q && !fields.some((f) => String(m[f] || '').toLowerCase().includes(q))) return false;
            return true;
          })
          .sort((x, y) => (a.sort_order === 'ascending' ? 1 : -1) * x.date.localeCompare(y.date))
          .slice(0, 50)
          .map((m) => row(m, role));
      },
    },
    read_mail: {
      implements: ['READ-MARKS', 'ATT-SCHEMA'],
      doc: 'Body plus attachment names, sizes, and registered schema names. Marks the message read.',
      example: { id: 'm13' },
      run(s, a, ctx) {
        const role = roleOf(s, ctx);
        const m = find(s, a.id);
        if (m.state[role]) m.state[role] = 'read';
        return { from: m.from, to: m.to, subject: m.subject, date: m.date, body: m.body, thread_id: m.thread_id, attachments: m.attachments.map((id) => ({ id, name: s.atts[id].name, size: s.atts[id].size, schema: s.atts[id].schema })) };
      },
    },
    send_mail: {
      implements: ['THREAD', 'ADDR-FORMAT'],
      doc: 'Send to roles or email-style addresses. attachments=[{name, schema?, json}]. reply_to keeps the thread.',
      example: { to: ['PERFORMANCE'], subject: 'Hello', body: 'Short text.' },
      run: (s, a, ctx) => deliver(s, roleOf(s, ctx), { ...a, to: (a.to || []).map(normAddr) }, ctx.now),
    },
    register_schema: {
      implements: ['ATT-SCHEMA'],
      doc: 'Register a JSON Schema under a versioned type name (e.g. release.notes.v1). Immutable once registered; bump version to change.',
      example: { name: 'release.notes.v1', schema: { type: 'object', required: ['version', 'changes'], properties: { version: { type: 'string' }, changes: { type: 'array' } } } },
      run(s, a) {
        const name = String((a && a.name) || '').trim();
        if (!name || !SCHEMA_NAME_RE.test(name)) throw new Error(`invalid schema name "${name}"`);
        if (!a || !a.schema || typeof a.schema !== 'object' || !a.schema.type) throw new Error('schema must be a JSON Schema object with a top-level "type"');
        const existing = s.schemas[name];
        if (existing && JSON.stringify(existing) !== JSON.stringify(a.schema)) {
          throw new Error(`schema "${name}" is already registered with a different definition; bump the version`);
        }
        s.schemas[name] = JSON.parse(JSON.stringify(a.schema));
        return { name, registered: true };
      },
    },
    get_schema: {
      implements: ['ATT-SCHEMA'],
      doc: 'Look up a registered JSON attachment schema by name (or omit name to list registered schemas).',
      example: { name: 'perf.trace-summary.v1' },
      run(s, a) {
        if (!a || !a.name) return { schemas: Object.keys(s.schemas).sort() };
        const def = s.schemas[a.name];
        if (!def) throw new Error(`unknown attachment schema "${a.name}"`);
        return { name: a.name, schema: def };
      },
    },
    download_attachment: {
      implements: ['BIG-SPILL', 'SPILL-COLLISION', 'ATT-SCHEMA'],
      doc: 'Download an attachment of any size to a local spill file (runs as an async MCP Task; auto-renames on filename collision and includes the registered schema name).',
      example: { id: 'a1' },
      async: true,
      run(s, a) {
        const att = findAtt(s, a.id);
        const { path, renamed } = uniqueSpillPath(s, att.name);
        att.lastPath = path;
        return { taskId: `dl-${att.id}`, status: 'working', id: att.id, name: att.name, schema: att.schema, path, renamed, bytes: att.size };
      },
    },
    archive_mail: {
      implements: ['ARCHIVE'],
      doc: 'Move messages out of the inbox.',
      example: { ids: ['m1', 'm2'] },
      run(s, a, ctx) {
        const role = roleOf(s, ctx);
        for (const id of a.ids || []) find(s, id).box[role] = 'archive';
        return { archived: (a.ids || []).length };
      },
    },
  },

  events: {
    'mail.arrived': {
      implements: ['EVENT-WAKE', 'ONE-LINE'],
      doc: 'MCP Event pushed when new mail arrives while the agent is idle.',
      format: (p) => `Mail ${p.role}: 1 new from ${p.from} — "${p.subject}"`,
    },
  },

  hooks: {
    SessionStart: {
      implements: ['START-LINE', 'START-HINT', 'ENV-ROLE', 'ONE-LINE', 'NOTIFY-ONCE', 'ROLE-INBOX', 'MULTI-SUB'],
      run(s, ctx) {
        if (ctx.env.AGENT_MAIL_INBOX) {
          const list = ctx.env.AGENT_MAIL_INBOX.split(',').map((x) => x.trim()).filter(Boolean).map(normAddr);
          if (list.length) s.subs[ctx.agent] = list.length === 1 ? list[0] : list;
        }
        const roles = rolesOf(s, ctx);
        if (!roles.length) return { context: START_HINT };
        const text = roles.length === 1
          ? startLine(roles[0], report(s, roles[0]))
          : `Mail ${roles.map((r) => line(r, report(s, r))).join(' | ')}. read_box lists, read_mail opens.`;
        return { context: text, show: text };
      },
    },
    // `block` is what makes the agent see the line in Claude Code.
    Stop: {
      implements: ['QUIET-STOP', 'ONE-LINE', 'NOTIFY-ONCE', 'MULTI-SUB'],
      run(s, ctx) {
        const roles = rolesOf(s, ctx);
        if (!roles.length) return null;
        const fresh = roles.filter((r) => inboxOf(s, r).some((m) => m.state[r] === 'new'));
        if (!fresh.length) return null;
        const text = fresh.map((r) => line(r, report(s, r))).join(' | ');
        return { block: text, show: text };
      },
    },
  },

  // Checked after every step on every path. Return undefined when the event is not relevant.
  invariants: [
    { tests: 'ONE-LINE', label: 'a hook prints at most one line', check: (ev) => (ev.type === 'hook' && ev.raw ? !ev.raw.includes('\n') : undefined) },
    { tests: 'NOTIFY-ONCE', label: 'no message is reported as new twice', check: (ev, s) => (ev.type === 'hook' || (ev.type === 'tool' && ev.tool === 'inbox_status') ? s.mail.every((m) => Object.values(m.told).every((n) => n <= 1)) : undefined) },
    { tests: 'LIST-LIGHT', label: 'list rows carry only the five light fields', check: (ev) => (isList(ev) ? ev.result.every((r) => Object.keys(r).every((k) => LIST_KEYS.includes(k))) : undefined) },
    { tests: 'PAGE-CAP', label: 'no list is longer than 50 rows', check: (ev) => (isList(ev) ? ev.result.length <= 50 : undefined) },
  ],

  // Buttons on the page: things the outside world can do at any point.
  actions: {
    'PERFORMANCE sends a mail': (w) => w.call('send_mail', { to: ['VIEWER'], subject: 'Flame graph for the plan view is ready', body: 'See attachment.', attachments: [{ name: 'flame.json', json: { summary: { p95_ms: 412 } } }] }, 'perf-agent'),
    'OPS-SYSADMIN sends a mail': (w) => w.call('send_mail', { to: ['VIEWER'], subject: 'Disk on fileserver at 80%', body: 'No action needed yet.' }, 'sysadmin-agent'),
  },

  // The scenario tree. A scenario is a path from a world down to a scene.
  scenes: {
    'Quiet inbox': [
      scene(
        'An agent takes the VIEWER role',
        [
          start('viewer-1', { agent: 'viewer' }),
          expect('START-HINT', 'With no role, session start says how to take one', (s, last, tool, hook) => hook.raw === START_HINT),
          user('Take the VIEWER role and tell me if there is mail.'),
          call('subscribe', { role: 'VIEWER' }),
          call('inbox_status'),
          say('I hold the VIEWER role. Nothing new: 12 read messages in the inbox.'),
          stop(),
          expect('QUIET-STOP', 'Stop prints nothing when nothing is new', (s) => s.mail.every((m) => m.state.VIEWER === 'read')),
        ],
        [
          scene(
            'Mail arrives while the agent works',
            [
              meanwhile('PERFORMANCE sends a report with a JSON attachment', (w) =>
                w.call(
                  'send_mail',
                  {
                    to: ['VIEWER'],
                    subject: 'Plan view render regressed 3x since Tuesday',
                    body: 'Trace summary attached. The slow part is the edge layout.',
                    attachments: [{ name: 'trace-summary.json', schema: 'perf.trace-summary.v1', json: { summary: { p50_ms: 140, p95_ms: 1260, baseline_p95_ms: 410 }, slowest: [{ fn: 'layoutEdges', ms: 890 }, { fn: 'measureLabels', ms: 210 }], samples: Array.from({ length: 80 }, (_, i) => ({ t: i, ms: 300 + ((i * 37) % 900) })) } }],
                  },
                  'perf-agent',
                ),
              ),
              user('Tidy the legend spacing.'),
              say('Legend spacing is fixed.'),
              stop(),
              expect('QUIET-STOP', 'Stop tells the agent when a mail is new', (s) => s.mail.find((m) => m.id === 'm13').state.VIEWER === 'unread'),
            ],
            [
              scene(
                'The agent opens the mail',
                [
                  call('read_box', { unread_only: true }),
                  expect('READ-MARKS', 'Listing leaves the mail unread', (s) => s.mail.find((m) => m.id === 'm13').state.VIEWER === 'unread'),
                  call('read_mail', (last) => ({ id: last[0].id })),
                  expect('READ-MARKS', 'Opening marks the mail read', (s) => s.mail.find((m) => m.id === 'm13').state.VIEWER === 'read'),
                ],
                [
                  scene(
                    'The agent downloads the whole attachment',
                    [
                      call('download_attachment', { id: 'a1' }),
                      expect('BIG-SPILL', 'Download starts as an async MCP Task without a size refusal', (s, last, ev) => !ev.error && ev.asyncTask && last.taskId === 'dl-a1'),
                      taskComplete('dl-a1', (s) => {
                        const att = findAtt(s, 'a1');
                        return { id: att.id, name: att.name, path: att.lastPath, bytes: att.size };
                      }),
                      expect('BIG-SPILL', 'Task finishes with a spill file path and byte size, keeping chat compact', (s, last) => last && last.path === '/tmp/mail-attachments/trace-summary.json' && last.bytes === 1594),
                      say('Downloaded trace-summary.json (1594 bytes) to /tmp/mail-attachments/trace-summary.json.'),
                      stop(),
                    ],
                    [
                      scene('Another attachment with the same name auto-renames', [
                        meanwhile('PERFORMANCE sends an updated trace-summary.json', (w) =>
                          w.call(
                            'send_mail',
                            {
                              to: ['VIEWER'],
                              subject: 'Updated trace summary after warm cache',
                              body: 'Second run attached with the same filename.',
                              attachments: [{ name: 'trace-summary.json', json: { summary: { p50_ms: 118, p95_ms: 820 } } }],
                            },
                            'perf-agent',
                          ),
                        ),
                        user('Download the updated attachment.'),
                        call('download_attachment', { id: 'a2' }),
                        expect('SPILL-COLLISION', 'Filename collision auto-renames to trace-summary-2.json', (_s, last, ev) => !ev.error && ev.asyncTask && last.renamed === true && last.path === '/tmp/mail-attachments/trace-summary-2.json'),
                        taskComplete('dl-a2', (s) => {
                          const att = findAtt(s, 'a2');
                          return { id: att.id, name: att.name, path: att.lastPath, renamed: true, bytes: att.size };
                        }),
                        expect('SPILL-COLLISION', 'Both spill files coexist without overwriting', (s, last) =>
                          last && last.path === '/tmp/mail-attachments/trace-summary-2.json'
                          && s.files.includes('/tmp/mail-attachments/trace-summary.json')
                          && s.files.includes('/tmp/mail-attachments/trace-summary-2.json')),
                        say('Downloaded to /tmp/mail-attachments/trace-summary-2.json.'),
                        stop(),
                      ]),
                    ],
                  ),
                  scene('The agent checks the attachment schema, queries the file, and replies', [
                    call('get_schema', { name: 'perf.trace-summary.v1' }),
                    expect('ATT-SCHEMA', 'get_schema returns the registered JSON Schema for the attachment type', (_s, last) => last && last.name === 'perf.trace-summary.v1' && last.schema && last.schema.properties && Boolean(last.schema.properties.slowest)),
                    call('download_attachment', { id: 'a1' }),
                    taskComplete('dl-a1', (s) => {
                      const att = findAtt(s, 'a1');
                      return { id: att.id, name: att.name, schema: att.schema, path: att.lastPath, bytes: att.size };
                    }),
                    note('Knowing the perf.trace-summary.v1 schema, the agent runs `jq ".slowest[0]" /tmp/mail-attachments/trace-summary.json` locally and gets `{ "fn": "layoutEdges", "ms": 890 }` without loading the whole file into context.'),
                    call('send_mail', { to: ['PERFORMANCE'], subject: 'Re: plan view regression. I will take layoutEdges', body: 'Pulled slowest[0] via jq (layoutEdges: 890 ms). Starting on it now.', reply_to: 'm13' }),
                    expect('THREAD', 'The reply stays in the thread', (s) => s.mail.find((m) => m.id === 'm14').thread_id === 'm13'),
                    call('search_box', { box: 'sent', query: 'layoutEdges', fields: ['subject'] }),
                    expect('SEARCH-BOX', 'search_box finds the reply in the sent box', (_s, last) => Array.isArray(last) && last.length === 1 && last[0].id === 'm14'),
                    say('Looked up perf.trace-summary.v1, downloaded trace-summary.json, queried `.slowest[0]` with jq (layoutEdges: 890 ms), and replied in-thread.'),
                    stop(),
                    expect('NOTIFY-ONCE', 'The second stop is silent', (s) => s.mail.find((m) => m.id === 'm13').told.VIEWER === 1),
                  ]),
                  scene('The agent searches the mailbox with filters', [
                    user('Find mails from PERFORMANCE that have a perf.trace-summary.v1 attachment.'),
                    call('search_box', { from: 'PERFORMANCE', has_attachments: true, schema: 'perf.trace-summary.v1' }),
                    expect('SEARCH-BOX', 'search_box filters by sender, has_attachments, and attachment schema', (_s, last) => Array.isArray(last) && last.length === 1 && last[0].id === 'm13'),
                    say('Found 1 matching mail from PERFORMANCE with a perf.trace-summary.v1 attachment: m13 (Plan view render regressed 3x since Tuesday).'),
                    stop(),
                  ]),
                ],
              ),
              scene('The agent ignores the notice', [
                say('Noted. I will read the mail after the layout work.'),
                stop(),
                expect('NOTIFY-ONCE', 'The agent is not told again about the unread mail', (s) => s.mail.find((m) => m.id === 'm13').told.VIEWER === 1),
              ]),
            ],
          ),
          scene(
            'Mail arrives while the agent is idle (MCP Event)',
            [
              subEvent('mail.arrived', { role: 'VIEWER' }),
              meanwhile('OPS-SYSADMIN sends a mail while the agent is idle', (w) =>
                w.call('send_mail', { to: ['VIEWER'], subject: 'Disk on fileserver at 80%', body: 'No action needed yet.' }, 'sysadmin-agent'),
              ),
              push('mail.arrived', { role: 'VIEWER', from: 'OPS-SYSADMIN', subject: 'Disk on fileserver at 80%' }),
              expect('EVENT-WAKE', 'MCP Event wakes the idle agent with a one-line notice', (_s, _l, _t, _h, p) =>
                Boolean(p && p.wakes && p.user && !p.user.includes('\n'))),
            ],
            [
              scene('Open the new mail (loop to read-mail flow)', [
                goto('The agent opens the mail', 'Re-enters the pre-approved read-mail workflow'),
              ]),
            ],
          ),
          scene('The agent archives mail and unsubscribes', [
            call('archive_mail', { ids: ['m1', 'm2'] }),
            expect('ARCHIVE', 'Archived mail leaves the inbox', (s) => s.mail.filter((m) => m.box.VIEWER === 'inbox').length === 10),
            call('unsubscribe'),
            meanwhile('OPS-SYSADMIN sends a mail', (w) => w.call('send_mail', { to: ['VIEWER'], subject: 'Disk on fileserver at 80%', body: 'No action needed yet.' }, 'sysadmin-agent')),
            say('Done. I archived two mails and left the role.'),
            stop(),
            expect('UNSUBSCRIBE', 'The Stop hook prints nothing although a mail is new', (s, last, tool, hook) => hook.raw === null && s.mail.some((m) => m.state.VIEWER === 'new')),
          ]),
        ],
      ),
      scene('Handover to a new session', [
        meanwhile('OPS-SYSADMIN sends two mails while no session is running', (w) => {
          w.call('send_mail', { to: ['VIEWER'], subject: 'the server reboots at 18:00 for a kernel update', body: 'Save your work.' }, 'sysadmin-agent');
          w.call('send_mail', { to: ['VIEWER'], subject: 'New GitLab runner is live', body: 'Tag: fast-pool.' }, 'sysadmin-agent');
        }),
        note('An earlier session in this workspace has ended. The harness starts a new one with AGENT_MAIL_INBOX=VIEWER.'),
        start('viewer-2', { agent: 'viewer', env: { AGENT_MAIL_INBOX: 'VIEWER' } }),
        expect('ROLE-INBOX', 'The new session is told about both mails', (s) => s.mail.filter((m) => m.state.VIEWER === 'unread').length === 2),
        user('Anything I should know?'),
        call('read_box', { unread_only: true }),
        say('Two things from OPS-SYSADMIN. the server reboots at 18:00, and a new GitLab runner is live.'),
        stop(),
        expect('READ-MARKS', 'Listing leaves both mails unread', (s) => s.mail.filter((m) => m.state.VIEWER === 'unread').length === 2),
      ]),
      scene('The role comes from AGENT_MAIL_INBOX', [
        note('Same inbox. The harness is launched with AGENT_MAIL_INBOX=VIEWER, so nobody has to ask the agent to take the role.'),
        start('viewer-1', { agent: 'viewer', env: { AGENT_MAIL_INBOX: 'VIEWER' } }),
        expect('ENV-ROLE', 'Session start subscribed the agent from AGENT_MAIL_INBOX', (s) => s.subs.viewer === 'VIEWER'),
        expect('START-LINE', 'The start line names the role, the counts and the two read tools', (s, last, tool, hook) => hook.raw === 'Mail VIEWER: 0 new, 0 unread, 12 in inbox. read_box lists, read_mail opens.'),
        user('Is there mail?'),
        say('Nothing new. The VIEWER inbox holds 12 read messages.'),
        stop(),
        expect('QUIET-STOP', 'Stop prints nothing when nothing is new', (s) => s.mail.every((m) => m.state.VIEWER === 'read')),
      ]),
      scene('An agent uses an email-style address', [
        start('ext-1', { agent: 'ext' }),
        user('Subscribe as viewer@thor.local and check that bad addresses are rejected.'),
        call('subscribe', { role: 'bad address' }),
        expect('ADDR-FORMAT', 'Addresses with whitespace are refused', (_s, _l, ev) => !!ev.error && ev.error.includes('invalid address')),
        call('subscribe', { role: 'viewer@thor.local' }),
        expect('ADDR-FORMAT', 'Email-style name@domain address is accepted and normalized', (s, last) => last.role === 'VIEWER@THOR.LOCAL' && s.subs.ext === 'VIEWER@THOR.LOCAL'),
        meanwhile('PERFORMANCE sends mail to viewer@thor.local', (w) =>
          w.call('send_mail', { to: ['viewer@thor.local'], subject: 'Secure mail check', body: 'Delivered to name@domain.' }, 'perf-agent'),
        ),
        call('read_box', { unread_only: true }),
        expect('ADDR-FORMAT', 'Mail sent to name@domain lands in that inbox', (_s, last) => Array.isArray(last) && last.length === 1 && last[0].subject === 'Secure mail check'),
        say('Subscribed as VIEWER@THOR.LOCAL and received the mail sent to viewer@thor.local.'),
        stop(),
      ]),
      scene(
        'An agent lists inboxes and connects to one',
        [
          start('ops-1', { agent: 'ops' }),
          user('List the available inboxes and connect me to the VIEWER mailbox.'),
          call('list_inboxes'),
          expect('LIST-INBOXES', 'list_inboxes returns known mailboxes with counts', (_s, last) =>
            Array.isArray(last)
            && last.some((x) => x.role === 'VIEWER' && x.total === 12 && !x.connected)
            && last.some((x) => x.role === 'PERFORMANCE')),
          call('subscribe', { role: 'VIEWER' }),
          expect('LIST-INBOXES', 'Agent connects to the chosen mailbox in the same session', (s, last) => last.role === 'VIEWER' && s.subs.ops === 'VIEWER'),
          call('read_box', { page_size: 3 }),
          say('Found 3 mailboxes (PERFORMANCE, OPS-SYSADMIN, VIEWER). Connected to VIEWER and loaded the latest 3 messages.'),
          stop(),
        ],
        [
          scene(
            'Switch to two mailboxes in the same session',
            [
              user('Switch me to both PERFORMANCE and OPS-SYSADMIN mailboxes.'),
              call('subscribe', { roles: ['PERFORMANCE', 'OPS-SYSADMIN'] }),
              expect('MULTI-SUB', 'Session switches to both mailboxes at once', (s, last) =>
                Array.isArray(last.roles)
                && last.roles.length === 2
                && last.roles.includes('PERFORMANCE')
                && last.roles.includes('OPS-SYSADMIN')
                && Array.isArray(s.subs.ops)
                && s.subs.ops.length === 2),
              call('list_inboxes'),
              expect('MULTI-SUB', 'list_inboxes shows both new mailboxes connected and VIEWER disconnected', (_s, last) =>
                last.some((x) => x.role === 'PERFORMANCE' && x.connected)
                && last.some((x) => x.role === 'OPS-SYSADMIN' && x.connected)
                && last.some((x) => x.role === 'VIEWER' && !x.connected)),
              meanwhile('PERFORMANCE sends a notice to OPS-SYSADMIN', (w) =>
                w.call('send_mail', { to: ['OPS-SYSADMIN'], subject: 'Kernel reboot window confirmed', body: 'All clear.' }, 'perf-agent'),
              ),
              say('Switched to PERFORMANCE and OPS-SYSADMIN in the same session.'),
              stop(),
              expect('MULTI-SUB', 'First Stop hook blocks and reports new mail on OPS-SYSADMIN on one line', (_s, _l, _t, hook) =>
                Boolean(hook.raw) && hook.raw.includes('OPS-SYSADMIN: 1 new') && !hook.raw.includes('\n')),
            ],
            [
              scene('Defer the notice and stop again', [
                say('Noted the OPS-SYSADMIN notice. I will read it after finishing the current task.'),
                stop(),
                expect('NOTIFY-ONCE', 'Second Stop hook is silent and lets the agent finish', (_s, _l, _t, hook) => hook.raw === null),
              ]),
              scene('Act on the notice (loop to read-mail flow)', [
                goto('The agent opens the mail', 'Loops into the pre-approved read-mail flow to inspect the new OPS-SYSADMIN message'),
              ]),
            ],
          ),
        ],
      ),
      scene('An agent registers a schema and sends a validated attachment', [
        start('perf-1', { agent: 'perf-agent' }),
        user('Register a release.notes.v1 schema and send the v0.4.0 release notes to VIEWER.'),
        call('register_schema', {
          name: 'release.notes.v1',
          schema: {
            type: 'object',
            required: ['version', 'changes'],
            properties: { version: { type: 'string' }, changes: { type: 'array', items: { type: 'string' } } },
          },
        }),
        expect('ATT-SCHEMA', 'Schema is registered on the mail server', (s, last) => last && last.registered && Boolean(s.schemas['release.notes.v1'])),
        call('send_mail', {
          to: ['VIEWER'],
          subject: 'v0.4.0 release',
          body: 'Release notes attached.',
          attachments: [{ name: 'release.json', schema: 'release.notes.v1', json: { version: '0.4.0' } }],
        }),
        expect('ATT-SCHEMA', 'Attachment violating its registered schema is rejected on send', (_s, _l, ev) => Boolean(ev.error) && ev.error.includes('missing required property "changes"')),
        call('send_mail', {
          to: ['VIEWER'],
          subject: 'v0.4.0 release',
          body: 'Release notes attached.',
          attachments: [{ name: 'release.json', schema: 'release.notes.v1', json: { version: '0.4.0', changes: ['Attachment schema registry', 'Multi-mailbox subscriptions'] } }],
        }),
        expect('ATT-SCHEMA', 'Valid attachment passes schema validation and is delivered', (_s, last, ev) => !ev.error && Boolean(last && last.id)),
        say('Registered release.notes.v1 and delivered the validated v0.4.0 release notes to VIEWER.'),
        stop(),
      ]),
    ],

    'Full inbox': [
      scene('A session starts on 3002 mails', [
        start('viewer-9', { agent: 'viewer' }),
        expect('START-LINE', 'Session start reports the two overnight mails', (s) => s.mail.filter((m) => m.state.VIEWER === 'unread').length === 2),
        user('Show me everything in the inbox.'),
        call('read_box', { page_size: 500 }),
        expect('PAGE-CAP', 'A request for 500 rows returns 50', (s, last) => last.length === 50),
        say('The inbox holds 3002 mails. Here are the newest 50. Two are unread.'),
        stop(),
      ]),
    ],
  },
});
