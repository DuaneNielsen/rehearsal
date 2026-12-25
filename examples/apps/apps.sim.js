// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Apps — MCP Apps (extension io.modelcontextprotocol/ui), modelled as a tool whose result the host
//   renders as an interactive page. The user sees the sandboxed app; the agent sees only the tool's
//   text result plus whatever the app pushes with ui/update-model-context (latest only). A tool the
//   app calls for itself (visibility ["app"]) never enters the agent's tool list.
const { start, user, say, stop, app, expect } = AgentSim.steps;
const scene = AgentSim.scene;

const UI = 'io.modelcontextprotocol/ui';
const modern = { client: 'modern', capabilities: { extensions: { [UI]: { mimeTypes: ['text/html;profile=mcp-app'] } } } };
const noUi = { client: 'modern', capabilities: {} };

AgentSim.define({
  name: 'Apps',
  server: 'sales',
  harness: 'antigravity',
  harnessOptions: { surface: 'app', version: '2.34.0' },
  mcp: { implements: ['APP-NEG'], versions: ['2026-07-28'], instructions: 'show_chart renders an interactive chart in the host.' },
  requirements: {
    'APP-RENDER': 'The user sees the tool result as an app; the agent sees only the text result.',
    'APP-HIDDEN': 'A tool for the app alone (visibility ["app"]) never enters the agent\'s tool list.',
    'APP-CONTEXT': 'What the app pushes to the model is the latest update only.',
    'APP-NEG': 'Without the client\'s io.modelcontextprotocol/ui capability nothing is rendered and the text result still works.',
  },
  worlds: { Q3: () => ({ region: 'EMEA', picked: null }) },
  uiResources: {
    'ui://sales/chart.html': {
      title: 'Sales chart',
      html: '<!doctype html><html><body><div id="chart"></div><script type="module">/* ui/initialize, then render tool-result */</script></body></html>',
      csp: { connectDomains: ['https://api.sales.example.com'] },
      permissions: {},
    },
  },
  tools: {
    show_chart: {
      implements: ['APP-RENDER', 'APP-CONTEXT', 'APP-NEG'],
      doc: 'Shows quarterly sales as a chart.',
      example: { quarter: 'Q3' },
      ui: { resourceUri: 'ui://sales/chart.html' },
      run: (s, a) => ({ quarter: a.quarter, region: s.region, total: 1240 }),
    },
    drill_down: {
      implements: ['APP-HIDDEN'],
      doc: 'Rows behind one bar. Called by the app only.',
      example: { region: 'EMEA' },
      ui: { resourceUri: 'ui://sales/chart.html', visibility: ['app'] },
      run: (s, a) => { s.picked = a.region; return { region: a.region, rows: 42 }; },
    },
  },
  scenes: {
    Q3: [
      scene('The chart renders and the app drills down', [
        start('s1', { mcp: modern }),
        user('Show me Q3 sales.'),
        app('show_chart', { quarter: 'Q3' }, [
          { call: 'drill_down', args: { region: 'EMEA' } },
          { context: 'The user is looking at EMEA, 42 rows.' },
          { context: 'The user is looking at EMEA, drilled to 42 rows.' },
        ]),
        expect('APP-RENDER', 'the agent got the text result only, not the HTML',
          (s, r, ev) => ev.type === 'app' && !ev.parts.some((p) => p.text.includes('<html'))),
        expect('APP-HIDDEN', 'the app called its app-only tool without a problem',
          (s, r, ev) => s.picked === 'EMEA' && ev.problems.length === 0),
        expect('APP-CONTEXT', 'only the latest context update reaches the agent',
          (s, r, ev) => ev.parts.filter((p) => /update-model-context/.test(p.role)).length === 1 && ev.context.includes('drilled')),
        say('EMEA leads Q3 at 1240.'),
        stop(),
      ]),
      scene('The app calls a tool that does not exist', [
        start('s1', { mcp: modern }),
        user('Show me Q3 sales.'),
        app('show_chart', { quarter: 'Q3' }, [{ call: 'nope' }]),
        expect('APP-HIDDEN', 'the unknown tool is flagged', (s, r, ev) => ev.problems.some((p) => /unknown tool "nope"/.test(p))),
        stop(),
      ]),
      scene('The client does not advertise the UI extension', [
        start('s1', { mcp: noUi }),
        user('Show me Q3 sales.'),
        app('show_chart', { quarter: 'Q3' }),
        expect('APP-NEG', 'nothing rendered, the text result still reached the agent',
          (s, r, ev) => ev.rendered === false && ev.resultText.includes('1240')),
        say('Q3 EMEA total is 1240.'),
        stop(),
      ]),
    ],
  },
});
