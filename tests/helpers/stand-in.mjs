// A stand-in for a real agent: reads the MCP settings it is given, starts the server and makes the calls it was told to.
// With { hooks: true } it also runs the hooks in the settings, and does what the plan says for a message Stop sends back.
const SOURCE = `
const [config, planText, prompt, settings] = process.argv.slice(1);
const plan = JSON.parse(planText);
const hook = (event, input) => {
  if (!settings) return null;
  const [{ hooks: [{ command }] }] = JSON.parse(require('node:fs').readFileSync(settings, 'utf8')).hooks[event];
  const out = require('node:child_process').execSync(command, { encoding: 'utf8', ...(input ? { input: JSON.stringify(input) } : {}) });
  return out ? JSON.parse(out) : null;
};
const [server] = Object.values(JSON.parse(require('node:fs').readFileSync(config, 'utf8')).mcpServers);
const child = require('node:child_process').spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let id = 0;
const ask = async (method, params) => {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\\n');
  const { value, done } = await lines.next();
  if (done) throw new Error('the server closed');
  return JSON.parse(value);
};
(async () => {
  await ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stand-in', version: '0' } });
  const { result: { tools } } = await ask('tools/list', {});
  const said = [];
  const start = hook('SessionStart');
  if (start) said.push('told: ' + start.hookSpecificOutput.additionalContext);
  for (let message = prompt; message;) {
    for (const [name, args, id] of plan[message] || []) {
      if (name === 'event') { hook(args.hook_event_name, args); continue; } // not a call: the harness's hook with this input
      if (name === 'hold') { // not a call: waits until the test lets it go on
        while (!require('node:fs').existsSync(args.until)) await new Promise((r) => setTimeout(r, 30));
        continue;
      }
      const r = await ask('tools/call', { name, arguments: args, ...(id ? { _meta: { 'claudecode/toolUseId': id } } : {}) });
      said.push(r.error ? r.error.message : r.result.content.map((c) => c.text).join(''));
    }
    const stop = hook('Stop');
    message = stop && stop.decision === 'block' ? stop.reason : null;
    if (message) said.push('sent back: ' + message);
  }
  console.log(JSON.stringify({ tools: tools.map((t) => t.name), said }));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(3); });
`;

// plan: { 'the user message': [[tool, args], ...] }
export const standIn = (plan, { hooks = false, ...more } = {}) => ({
  name: 'stand-in', base: 'node:24-slim', setup: [], hosts: [], credentials: null, version: ['node', '--version'],
  command: ({ prompt, mcpConfig, settings }) => ['node', '-e', SOURCE, mcpConfig, JSON.stringify(plan), prompt, ...(hooks ? [settings] : [])],
  read: (out) => ({ reply: JSON.parse(out).said.join('\n') }),
  ...more,
});
