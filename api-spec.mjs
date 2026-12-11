// Clean API spec & task-importable Definition-of-Done generator for Rehearsal sims.
// Strips verbose multi-harness compatibility matrices, URLs, and raw trace blobs while
// preserving the full API surface and deriving concrete, observable DoD tasks.

const cell = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-';

function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

// requires every task's definitionOfDone to be non-empty, >= 12 chars, and >= 3 words.
function ensureValidDod(text, reqId) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length >= 12 && wordCount(clean) >= 3) return clean;
  const fallback = clean
    ? `Verify ${reqId} satisfies: ${clean} with passing automated tests.`
    : `Verify ${reqId} implementation passes automated verification tests.`;
  return fallback;
}

function summarizeImplementers(implementedBy) {
  if (!implementedBy || !implementedBy.length) return '';
  const names = implementedBy.map((x) => x.replace(/^(tool|rest|hook|skill|event|prompt|resource template|resource|completion|server)\s+/, ''));
  if (names.length <= 4) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} (+${names.length - 3} more)`;
}

function punctuate(text) {
  const clean = String(text || '').trim();
  if (!clean) return 'no description.';
  return /[.!?]$/.test(clean) ? clean : `${clean}.`;
}

function buildSurfaceContext(reqId, surface) {
  const lines = [];
  const tools = surface.tools.filter((t) => t.implements.includes(reqId));
  for (const t of tools) {
    const flags = [t.async ? 'async task' : null, t.reportsProgress ? 'progress' : null].filter(Boolean);
    const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
    const params = Object.keys(t.example || {}).length ? ` Example: ${JSON.stringify(t.example)}` : '';
    lines.push(`- Tool \`${t.name}\`${suffix}: ${punctuate(t.doc)}${params}`);
  }
  const rest = (surface.rest || []).filter((r) => r.implements.includes(reqId));
  for (const r of rest) {
    const meta = [
      r.tool ? `MCP parity: ${r.tool}` : null,
      r.stream ? `${r.stream} stream` : null,
      r.auth ? `auth: ${r.auth}` : null,
      `status ${r.status}`,
    ].filter(Boolean).join(', ');
    const extras = [];
    if (Object.keys(r.example || {}).length) extras.push(`Example: ${JSON.stringify(r.example)}`);
    if (r.events && r.events.length) extras.push(`Events: ${r.events.join(', ')}`);
    if (r.webhooks && r.webhooks.length) extras.push(`Webhooks: ${r.webhooks.map((w) => `${w.method} ${w.event}${w.param ? ` (${w.param})` : ''}`).join(', ')}`);
    lines.push(`- REST \`${r.endpoint}\` [${meta}]: ${punctuate(r.doc)}${extras.length ? ` ${extras.join('. ')}` : ''}`);
  }
  const hooks = surface.hooks.filter((h) => h.implements.includes(reqId));
  for (const h of hooks) {
    lines.push(`- Hook \`${h.event}\`${h.async ? ' [async]' : ''}`);
  }
  const events = surface.events.filter((e) => e.implements.includes(reqId));
  for (const e of events) {
    lines.push(`- Event \`${e.name}\`: ${e.doc || 'no description'}`);
  }
  const skills = surface.skills.filter((s) => s.implements.includes(reqId));
  for (const s of skills) {
    lines.push(`- Skill \`${s.name}\` (\`${s.slashName}\`, \`${s.uri}\`): ${s.summary || 'no summary'}`);
  }
  const resources = surface.resources.filter((r) => r.implements.includes(reqId));
  for (const r of resources) {
    lines.push(`- Resource \`${r.uri}\`${r.mimeType ? ` (${r.mimeType})` : ''}`);
  }
  const templates = surface.resourceTemplates.filter((t) => t.implements.includes(reqId));
  for (const t of templates) {
    lines.push(`- Resource template \`${t.uriTemplate}\`${t.mimeType ? ` (${t.mimeType})` : ''}`);
  }
  const prompts = surface.prompts.filter((p) => p.implements.includes(reqId));
  for (const p of prompts) {
    const args = (p.arguments || []).map((a) => a.name).join(', ');
    lines.push(`- Prompt \`${p.name}\`${args ? ` (${args})` : ''}: ${p.description || 'no description'}`);
  }
  return lines;
}

function buildTasks(def, analysis, surface) {
  const invariantsByReq = new Map();
  for (const inv of surface.invariants) {
    if (!invariantsByReq.has(inv.tests)) invariantsByReq.set(inv.tests, []);
    invariantsByReq.get(inv.tests).push(inv.label);
  }

  return analysis.rows.map((row) => {
    const implSummary = summarizeImplementers(row.implementedBy);
    const title = implSummary
      ? `Implement ${row.id} (${implSummary})`
      : `Implement ${row.id}`;

    // Deduplicate scenario checks and invariants while collecting the scenes that exercise each.
    const criteriaMap = new Map();
    for (const t of row.tests || []) {
      const kind = t.kind === 'invariant' ? 'invariant' : 'check';
      const key = `${kind}:${t.label}`;
      if (!criteriaMap.has(key)) {
        criteriaMap.set(key, { kind, text: t.label, scenes: [] });
      }
      const entry = criteriaMap.get(key);
      if (t.title && !entry.scenes.includes(t.title)) entry.scenes.push(t.title);
    }

    // Ensure any declared invariant for this requirement is present even if no scene ran it.
    for (const invLabel of invariantsByReq.get(row.id) || []) {
      const key = `invariant:${invLabel}`;
      if (!criteriaMap.has(key)) {
        criteriaMap.set(key, { kind: 'invariant', text: invLabel, scenes: [] });
      }
    }

    const criteria = [...criteriaMap.values()];
    const checks = criteria.filter((c) => c.kind === 'check');
    const invariants = criteria.filter((c) => c.kind === 'invariant');

    const promptParts = [];
    if (row.text) promptParts.push(`Requirement ${row.id}: ${row.text}`);
    else promptParts.push(`Implement requirement ${row.id} for ${def.name || def.server || 'the server'}.`);

    const surfaceLines = buildSurfaceContext(row.id, surface);
    if (surfaceLines.length) {
      promptParts.push('API surface:\n' + surfaceLines.join('\n'));
    }
    if (invariants.length) {
      promptParts.push('Invariants:\n' + invariants.map((i) => `- ${i.text}`).join('\n'));
    }
    const prompt = promptParts.join('\n\n');

    const dodSegments = [
      ...checks.map((c) => c.text),
      ...invariants.map((i) => `invariant: ${i.text}`),
    ];
    let rawDod;
    if (dodSegments.length) {
      const prefix = implSummary ? `Verify ${row.id} (${implSummary}): ` : `Verify ${row.id}: `;
      rawDod = `${prefix}${dodSegments.join('; ')}.`;
    } else if (row.text) {
      rawDod = `Verify ${row.id}: ${row.text}`;
    } else {
      rawDod = '';
    }

    return {
      id: row.id,
      requirement: row.id,
      title,
      prompt,
      definitionOfDone: ensureValidDod(rawDod, row.id),
      state: row.state,
      implements: [...row.implementedBy],
      criteria,
    };
  });
}

export function cleanApiSpec(def, S, { simSha256 = null, harness } = {}) {
  const opts = harness ? { harness } : {};
  const raw = S.apiSpec(def, opts);
  const analysis = S.analyze(def, opts);

  const transports = [];
  if (raw.transports && raw.transports.stdio) transports.push('stdio');
  if (raw.transports && raw.transports.http) transports.push('http');

  const versions = Array.isArray(raw.protocol.versions) && raw.protocol.versions.length
    ? [...raw.protocol.versions]
    : [raw.protocol.target];
  const primaryVersion = versions[versions.length - 1] || raw.protocol.target;

  const tools = raw.tools.map((t) => ({
    name: t.name,
    doc: t.doc || '',
    example: t.example || {},
    inputSchema: t.inputSchema,
    ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
    ...(t.resultShape ? { resultShape: t.resultShape } : {}),
    async: !!t.async,
    ...(t.task ? { task: t.task } : {}),
    ...(t.reportsProgress ? { reportsProgress: true } : {}),
    ...(t.inputRequired && t.inputRequired.length ? { inputRequired: t.inputRequired } : {}),
    ...(t.ui ? { ui: t.ui } : {}),
    implements: [...(t.implements || [])],
  }));

  const hooks = raw.hooks.map((h) => ({
    event: h.event,
    async: !!h.async,
    implements: [...(h.implements || [])],
  }));

  const rest = (raw.rest || []).map((r) => ({
    method: r.method,
    path: r.path,
    endpoint: r.endpoint,
    doc: r.doc || '',
    ...(r.tool ? { tool: r.tool } : {}),
    ...(r.auth ? { auth: r.auth } : {}),
    status: r.status,
    ...(r.errors && r.errors.length ? { errors: [...r.errors] } : {}),
    ...(r.stream ? { stream: r.stream } : {}),
    ...(r.events && r.events.length ? { events: [...r.events] } : {}),
    ...(r.webhooks && r.webhooks.length ? { webhooks: r.webhooks } : {}),
    example: r.example || {},
    inputSchema: r.inputSchema,
    ...(r.response !== undefined ? { response: r.response } : {}),
    ...(r.resultShape ? { resultShape: r.resultShape } : {}),
    implements: [...(r.implements || [])],
  }));

  const events = raw.events.map((e) => ({
    name: e.name,
    doc: e.doc || '',
    implements: [...(e.implements || [])],
  }));

  const skills = raw.skills.map((s) => ({
    name: s.name,
    slashName: s.slashName,
    delivery: s.delivery,
    uri: s.uri,
    summary: s.summary || '',
    implements: [...(s.implements || [])],
  }));

  const resources = (raw.resources && raw.resources.entries ? raw.resources.entries : []).map((r) => ({
    name: r.name,
    uri: r.uri,
    ...(r.title ? { title: r.title } : {}),
    ...(r.description ? { description: r.description } : {}),
    ...(r.mimeType ? { mimeType: r.mimeType } : {}),
    implements: [...(r.implements || [])],
  }));

  const resourceTemplates = (raw.resources && raw.resources.templates ? raw.resources.templates : []).map((t) => ({
    name: t.name,
    uriTemplate: t.uriTemplate,
    ...(t.title ? { title: t.title } : {}),
    ...(t.description ? { description: t.description } : {}),
    ...(t.mimeType ? { mimeType: t.mimeType } : {}),
    implements: [...(t.implements || [])],
  }));

  const prompts = (raw.prompts && raw.prompts.entries ? raw.prompts.entries : []).map((p) => ({
    name: p.name,
    ...(p.title ? { title: p.title } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.arguments && p.arguments.length ? { arguments: p.arguments } : {}),
    implements: [...(p.implements || [])],
  }));

  const errorCodes = {
    allowed: (raw.errors && raw.errors.codes ? raw.errors.codes : []).map((c) => ({
      code: c.code,
      name: c.name,
      class: c.class,
    })),
    forbidden: [...((raw.errors && raw.errors.forbidden) || [])],
  };

  const invariants = (def.invariants || []).map((inv) => ({
    tests: inv.tests,
    label: inv.label,
  }));

  const surface = {
    tools,
    rest,
    hooks,
    events,
    skills,
    resources,
    resourceTemplates,
    prompts,
    errorCodes,
    invariants,
  };

  const tasks = buildTasks(def, analysis, surface);

  const capabilities = {
    tools: tools.length > 0,
    tasks: tools.some((t) => t.async),
    hooks: hooks.length > 0,
    events: events.length > 0,
    skills: skills.length > 0,
    resources: resources.length > 0 || resourceTemplates.length > 0,
    resourceSubscriptions: Boolean(raw.resources && raw.resources.capability && raw.resources.capability.subscribe),
    prompts: prompts.length > 0,
    apps: tools.some((t) => Boolean(t.ui)),
    rest: rest.length > 0,
  };

  return {
    formatVersion: 1,
    ...(simSha256 ? { sim_sha256: simSha256 } : {}),
    name: def.name || '',
    server: def.server || '',
    ...(def.intent && def.intent.summary ? { summary: def.intent.summary } : {}),
    protocol: {
      version: primaryVersion,
      versions,
      era: raw.protocol.era,
      transports,
      ...(raw.transports && raw.transports.http && raw.transports.http.endpoint
        ? { httpEndpoint: raw.transports.http.endpoint }
        : {}),
    },
    capabilities,
    ...surface,
    tasks,
  };
}

export function renderApiSpecMarkdown(spec) {
  const out = [];
  out.push(`# ${spec.name || spec.server || 'Server'} — API Spec & Definition of Done`, '');
  if (spec.summary) out.push(spec.summary, '');

  const enabledCaps = Object.entries(spec.capabilities || {})
    .filter(([, v]) => v)
    .map(([k]) => k);

  out.push(
    '| field | value |',
    '| --- | --- |',
    `| server | \`${cell(spec.server)}\` |`,
    `| protocol | \`${cell(spec.protocol.version)}\` (${cell(spec.protocol.era)}; supported: ${cell(spec.protocol.versions.join(', '))}) |`,
    `| transports | ${cell(spec.protocol.transports.join(', '))} |`,
    `| capabilities | ${cell(enabledCaps.join(', '))} |`,
  );

  if (spec.tools.length) {
    out.push('', '## Tools', '', '| tool | async | implements | doc | example |', '| --- | --- | --- | --- | --- |');
    for (const t of spec.tools) {
      out.push(`| \`${cell(t.name)}\` | ${t.async ? 'yes' : 'no'} | ${cell(t.implements.join(', '))} | ${cell(t.doc)} | \`${cell(JSON.stringify(t.example))}\` |`);
    }
  }

  if (spec.rest && spec.rest.length) {
    out.push('', '## REST API', '', '| method | path | status | auth | parity / push | implements | doc | example |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of spec.rest) {
      const notes = [
        r.tool ? `MCP: ${r.tool}` : null,
        r.stream ? `${r.stream}: ${(r.events || []).join(', ') || 'stream'}` : null,
        r.webhooks && r.webhooks.length ? `webhooks: ${r.webhooks.map((w) => w.event).join(', ')}` : null,
      ].filter(Boolean).join('; ');
      out.push(`| \`${cell(r.method)}\` | \`${cell(r.path)}\` | ${cell(r.status)} | ${cell(r.auth || '-')} | ${cell(notes)} | ${cell(r.implements.join(', '))} | ${cell(r.doc)} | \`${cell(JSON.stringify(r.example))}\` |`);
    }
  }

  if (spec.hooks.length) {
    out.push('', '## Hooks', '', '| event | async | implements |', '| --- | --- | --- |');
    for (const h of spec.hooks) {
      out.push(`| \`${cell(h.event)}\` | ${h.async ? 'yes' : 'no'} | ${cell(h.implements.join(', '))} |`);
    }
  }

  if (spec.events.length) {
    out.push('', '## Events', '', '| event | implements | doc |', '| --- | --- | --- |');
    for (const e of spec.events) {
      out.push(`| \`${cell(e.name)}\` | ${cell(e.implements.join(', '))} | ${cell(e.doc)} |`);
    }
  }

  if (spec.skills.length) {
    out.push('', '## Skills', '', '| skill | slash | delivery | uri | implements | summary |', '| --- | --- | --- | --- | --- | --- |');
    for (const s of spec.skills) {
      out.push(`| \`${cell(s.name)}\` | \`${cell(s.slashName)}\` | ${cell(s.delivery)} | \`${cell(s.uri)}\` | ${cell(s.implements.join(', '))} | ${cell(s.summary)} |`);
    }
  }

  if (spec.resources.length) {
    out.push('', '## Resources', '', '| name | uri | mimeType | implements |', '| --- | --- | --- | --- |');
    for (const r of spec.resources) {
      out.push(`| \`${cell(r.name)}\` | \`${cell(r.uri)}\` | ${cell(r.mimeType)} | ${cell(r.implements.join(', '))} |`);
    }
  }

  if (spec.resourceTemplates.length) {
    out.push('', '## Resource Templates', '', '| name | uriTemplate | mimeType | implements |', '| --- | --- | --- | --- |');
    for (const t of spec.resourceTemplates) {
      out.push(`| \`${cell(t.name)}\` | \`${cell(t.uriTemplate)}\` | ${cell(t.mimeType)} | ${cell(t.implements.join(', '))} |`);
    }
  }

  if (spec.prompts.length) {
    out.push('', '## Prompts', '', '| prompt | arguments | implements | description |', '| --- | --- | --- | --- |');
    for (const p of spec.prompts) {
      const args = (p.arguments || []).map((a) => `${a.name}${a.required ? '*' : ''}`).join(', ');
      out.push(`| \`${cell(p.name)}\` | ${cell(args)} | ${cell(p.implements.join(', '))} | ${cell(p.description)} |`);
    }
  }

  if (spec.errorCodes) {
    out.push('', '## Error Codes', '');
    const allowed = spec.errorCodes.allowed.map((c) => `\`${c.code}\` (${c.name})`).join(', ');
    const forbidden = spec.errorCodes.forbidden.map((c) => `\`${c}\``).join(', ');
    out.push(`- Allowed: ${allowed || 'none'}`);
    out.push(`- Forbidden: ${forbidden || 'none'}`);
  }

  if (spec.invariants.length) {
    out.push('', '## Invariants', '');
    for (const inv of spec.invariants) {
      out.push(`- **${inv.tests}**: ${inv.label}`);
    }
  }

  out.push('', `## Definition of Done Tasks (${spec.tasks.length})`);
  for (const task of spec.tasks) {
    out.push('', `### ${task.id} — ${task.title}`, '');
    out.push(`- **Implements:** ${task.implements.length ? task.implements.join(', ') : 'none'}`);
    out.push(`- **Status:** ${task.state}`);
    out.push(`- **Definition of Done:** ${task.definitionOfDone}`);
    if (task.criteria.length) {
      out.push('- **Observable Criteria:**');
      for (const c of task.criteria) {
        out.push(`  - [${c.kind}] ${c.text}`);
      }
    }
  }

  return `${out.join('\n')}\n`;
}
