// Needs smolvm. Runs a stand-in agent in real machines; no model is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const machines = () => spawnSync('smolvm', ['machine', 'ls'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.startsWith('rehearsal-'));

test('a stand-in agent works through a scene in a real machine, sees nothing of the sim and cannot reach the internet', { timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-vm-'));
  const before = machines();
  try {
    const sim = join(dir, 'mini-mail.sim.js');
    copyFileSync(join(ROOT, 'examples/mini-mail/mini-mail.sim.js'), sim);
    const look = "(find / -xdev -name '*.sim.js' 2>/dev/null | head -1; id -un; node -e \"fetch('https://example.com').then(() => console.log('online'), () => console.log('offline'))\")";
    writeFileSync(join(dir, 'mini-mail.tests.mjs'), `import { standIn } from ${JSON.stringify(join(ROOT, 'tests/helpers/stand-in.mjs'))};
export default { agent: standIn({ 'Export my inbox to a file.': [['export_notes', {}]] }, { version: ['sh', '-c', ${JSON.stringify(look)}] }) };
`);
    const r = spawnSync(process.execPath, [join(ROOT, 'bin/rehearsal.mjs'), 'test', sim, '--scene', 'Export notes via async MCP Task', '--runs', '2', '--format', 'json'], { encoding: 'utf8', timeout: 590_000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const runs = JSON.parse(r.stdout);
    assert.deepEqual(runs.map((x) => [x.result, x.agentVersion]), Array(2).fill(['on script', 'agent\noffline']));
    assert.match(runs[0].messages[1].reply, /exp-viewer/);
    assert.deepEqual(machines(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
