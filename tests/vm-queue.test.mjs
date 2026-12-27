// Waiting for room to start a machine is not starting it: the wait does not count against the command's limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMachine } from '../vm.mjs';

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
