// Needs smolvm. Runs a stand-in agent in real machines; no model is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { miniMail } from './helpers/mini-mail.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const machines = () => spawnSync('smolvm', ['machine', 'ls'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.startsWith('rehearsal-'));

test('a stand-in agent works through a scene in a real machine with its fixtures, sees nothing of the sim and cannot reach the internet', { timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-vm-'));
  const before = machines();
  try {
    const sim = join(dir, 'mini-mail.sim.js');
    writeFileSync(sim, miniMail({ needs: "  needs: { 'team-file': 'A file with the team names.' }," }));
    const look = "(find / -xdev -name '*.sim.js' 2>/dev/null | head -1; id -un; node -e \"fetch('https://example.com').then(() => console.log('online'), () => console.log('offline'))\")";
    writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};
export default { fixtures: { 'team-file': async ({ write, exec }) => { await write('data/team.txt', 'ops'); await exec('test "$(cat data/team.txt)" = ops && echo more >> data/team.txt'); } }, agent: standIn({ 'Export my inbox to a file.': [['export_notes', {}]] }, { version: ['sh', '-c', ${JSON.stringify(look)}] }) };
`);
    const r = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'test', sim, '--scene', 'Export notes via async MCP Task', '--runs', '2', '--format', 'json'], { encoding: 'utf8', timeout: 590_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const runs = JSON.parse(r.stdout);
    assert.deepEqual(runs.map((x) => [x.result, x.agentVersion]), Array(2).fill(['on script', 'agent\noffline']));
    assert.deepEqual(runs.map((x) => x.fixtures), [['team-file'], ['team-file']]);
    assert.match(runs[0].messages[1].reply, /exp-viewer/);
    assert.deepEqual(machines(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Plays the model's API inside the machine: it answers from what Claude Code sends it, so a scripted reply shows what
// text would have reached a model.
const API = `
const out = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write('event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n'); res.end(); };
let n = 0;
require('node:http').createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    if (!body.messages) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
    const sent = JSON.stringify(body.messages);
    const used = (tool) => sent.includes('"name":"mcp__mini_mail__' + tool + '"');
    const call = (tool, input) => ({ type: 'tool_use', name: 'mcp__mini_mail__' + tool, input });
    const heard = (body.tools || []).length > 0 && [sent.includes('Notes VIEWER: 0 new, 0 unread, 0 total.') && 'start', sent.includes('VIEWER: 1 new, 0 unread, 1 total') && 'stop'].filter(Boolean).join('+');
    const say = !heard || !heard.includes('stop') || used('send_note') ? { type: 'text', text: 'heard ' + heard } : used('read_notes') ? call('send_note', { to: 'OPS', text: 'Thanks, noted.' }) : call('read_notes', { unread_only: true });
    const id = 'x' + ++n;
    const tool = say.type === 'tool_use';
    out(res, [
      { type: 'message_start', message: { id: 'msg_' + id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id: 'toolu_' + id, name: say.name, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(say.input) } : { type: 'text_delta', text: say.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  });
}).listen(8099, '127.0.0.1');
`;

test('Claude Code in the machine is told what the script\'s hooks say, and goes back to work; no model is used', { timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-vm-'));
  const before = machines();
  try {
    const sim = join(dir, 'mini-mail.sim.js');
    writeFileSync(sim, readFileSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), 'utf8'));
    writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { claude } from ${JSON.stringify(join(ROOT, 'runner.mjs'))};
import example from ${JSON.stringify(join(ROOT, 'examples/mini-mail/mini-mail.tests.mjs'))};
const start = ${JSON.stringify("node -e \"$0\" & sleep 1; export ANTHROPIC_BASE_URL=http://127.0.0.1:8099 ANTHROPIC_API_KEY=none; \"$@\"")};
export default { ...example, agent: { hosts: [], credentials: null, command: (o) => ['sh', '-c', start, ${JSON.stringify(API)}, ...claude.command(o)] } };
`);
    const r = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'test', sim, '--scene', 'Read note, reply, and finish cleanly', '--runs', '1', '--format', 'json'], { encoding: 'utf8', timeout: 590_000 });
    assert.ok(r.stdout.startsWith('['), r.stderr + r.stdout);
    const [run] = JSON.parse(r.stdout);
    assert.deepEqual([run.result, run.error, run.messages.map((m) => m.reply)], ['on script', undefined, ['heard start+stop']]);
    assert.deepEqual(run.fixtures, ['finished-work']);
    assert.deepEqual(run.flow[0].rows.map((x) => x.event || x.kind), ['SessionStart', 'Stop', 'made', 'made']);
    assert.match(run.agentVersion, /Claude Code/);
    assert.equal(run.debrief, undefined);
    // This model never exports, so that scene is left, and the same session is then asked about it.
    const other = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'test', sim, '--scene', 'Export notes via async MCP Task', '--runs', '1', '--format', 'json'], { encoding: 'utf8', timeout: 590_000 });
    assert.ok(other.stdout.startsWith('['), other.stderr + other.stdout);
    const [off] = JSON.parse(other.stdout);
    assert.deepEqual([off.result, off.error, off.messages.length], ['diverged', undefined, 2]);
    assert.match(off.debrief.reply, /^heard /);
    assert.match(off.debrief.then.reply, /^heard /);
    assert.deepEqual(machines(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
