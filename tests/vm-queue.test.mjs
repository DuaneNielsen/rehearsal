// Waiting for room to start a machine is not starting it: the wait does not count against the command's limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeAll, startMachine } from '../vm.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('a machine that waits its turn says so and is not timed out while it waits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-queue-'));
  mkdirSync(join(dir, 'vms'));
  const image = join(dir, 'image');
  writeFileSync(image, '');
  Object.assign(process.env, { REHEARSAL_SMOLVM: join(HERE, 'helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: dir, FAKE_SMOLVM_QUEUE_MS: '1500' });
  t.after(() => { for (const k of ['REHEARSAL_SMOLVM', 'FAKE_SMOLVM_DIR', 'FAKE_SMOLVM_QUEUE_MS']) delete process.env[k]; rmSync(dir, { recursive: true, force: true }); });
  let waits = 0;
  const machine = await startMachine({ name: 'm', image, onQueued: () => { waits += 1; }, limitMs: 700 });
  assert.equal(waits, 1);
  await machine.stop();
});

const alive = (pid) => { try { process.kill(pid, 0); return !/ Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch (err) { return err.code === 'ENOENT' && process.platform !== 'linux'; } };

for (const [how, limitMs, cut] of [['times out', 500, false], ['is cut off', 60_000, true]]) {
  test(`a command that ${how} takes its helpers with it`, { skip: process.platform === 'win32' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'rehearsal-hang-'));
    mkdirSync(join(dir, 'vms'));
    const image = join(dir, 'image');
    writeFileSync(image, '');
    Object.assign(process.env, { REHEARSAL_SMOLVM: join(HERE, 'helpers/fake-smolvm.mjs'), FAKE_SMOLVM_DIR: dir, FAKE_SMOLVM_HANG: '1' });
    t.after(() => { for (const k of ['REHEARSAL_SMOLVM', 'FAKE_SMOLVM_DIR', 'FAKE_SMOLVM_HANG']) delete process.env[k]; rmSync(dir, { recursive: true, force: true }); });
    const failed = assert.rejects(startMachine({ name: 'm', image, limitMs }), /creating the machine failed/);
    const pid = join(dir, 'helper.pid');
    while (!existsSync(pid) || !readFileSync(pid, 'utf8')) await new Promise((r) => setTimeout(r, 20));
    if (cut) await removeAll().catch(() => {});
    await failed;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(Number(readFileSync(pid, 'utf8'))), false);
  });
}
