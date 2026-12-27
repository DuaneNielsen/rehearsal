#!/usr/bin/env node
// Plays smolvm with folders and local processes, so the runner is tested where no VM can start. It takes only the
// commands the runner uses and refuses the rest. tests/vm.slow.mjs runs the same things on the real one.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.FAKE_SMOLVM_DIR;
const argv = process.argv.slice(2);
appendFileSync(join(root, 'calls.jsonl'), JSON.stringify(argv) + '\n');
const cut = argv.indexOf('--');
const flags = cut < 0 ? argv : argv.slice(0, cut);
const command = cut < 0 ? [] : argv.slice(cut + 1);
const flag = (f) => { const i = flags.indexOf(f); return i < 0 ? undefined : flags[i + 1]; };
const die = (text, code = 1) => { console.error(text); process.exit(code); };
const home = (name) => {
  const dir = join(root, 'vms', name);
  if (!existsSync(dir)) die('Error: vm not found: ' + name);
  return dir;
};
const create = (name, settings) => { mkdirSync(join(root, 'vms', name, 'opt'), { recursive: true }); mkdirSync(join(root, 'vms', name, 'home')); writeFileSync(join(root, 'vms', name, 'vm.json'), JSON.stringify(settings)); };
const inside = (name, text) => {
  const { socket } = JSON.parse(readFileSync(join(home(name), 'vm.json'), 'utf8'));
  return text.replaceAll('/run/rehearsal.sock', socket || '/nowhere').replaceAll('/opt/rehearsal', join(home(name), 'opt')).replaceAll('/home/agent', join(home(name), 'home')).replace(/ && chown .*/, '');
};
const verb = argv[0] === 'machine' || argv[0] === 'pack' ? argv.slice(0, 2).join(' ') : argv[0];
if (verb === '--version') console.log('smolvm 0.0.0-fake');
else if (verb === 'machine run') create(flag('--name'), {});
else if (verb === 'machine create') {
  if (!existsSync(flag('--from'))) die('Error: no such image');
  // FAKE_SMOLVM_HANG: a helper of its own holds the output open and never finishes, as behind a wrapper script.
  if (process.env.FAKE_SMOLVM_HANG) {
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    writeFileSync(join(root, 'helper.pid'), String(helper.pid));
    await new Promise(() => setInterval(() => {}, 1000));
  }
  // FAKE_SMOLVM_QUEUE_MS: there is no room for this long, and it says so while it waits.
  const wait = Number(process.env.FAKE_SMOLVM_QUEUE_MS || 0);
  if (wait) { console.error('smolvm: queued, waiting for room'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait); }
  const [, env] = /=(\w+)@/.exec(flag('--credential') || '') || [];
  if (env) appendFileSync(join(root, 'given.txt'), `${env} ${process.env[env]}\n`); // what smolvm would put on requests
  create(flag('--name'), { socket: (flag('--mount-socket') || '').split(':')[0] });
} else if (verb === 'machine start' || verb === 'machine stop') home(flag('--name'));
else if (verb === 'machine delete') {
  // FAKE_SMOLVM_STUCK: how many times deleting a machine fails first.
  const tried = readFileSync(join(root, 'calls.jsonl'), 'utf8').split('\n').filter((l) => l === JSON.stringify(argv)).length;
  if (tried <= Number(process.env.FAKE_SMOLVM_STUCK || 0) && existsSync(join(root, 'vms', flag('--name')))) die('Error: database is locked');
  rmSync(home(flag('--name')), { recursive: true });
}
else if (verb === 'pack create') { home(flag('--from-vm')); writeFileSync(flag('--output'), ''); writeFileSync(flag('--output') + '.smolmachine', ''); } else if (verb === 'machine cp') {
  const [from, to] = argv.slice(-2);
  const name = to.slice(0, to.indexOf(':'));
  writeFileSync(inside(name, to.slice(name.length + 1)), inside(name, readFileSync(from, 'utf8')));
} else if (verb === 'machine exec') {
  const name = flag('--name');
  if (command[0] === 'chown' || command.join(' ').startsWith('sh -c id ')) process.exit(0); // no user is made on this machine
  const [bin, ...args] = command.map((x) => inside(name, x));
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: parseFloat(flag('--timeout')) * 1000, ...(flag('--workdir') ? { cwd: inside(name, flag('--workdir')) } : {}) });
  process.stdout.write(r.stdout || '');
  process.stderr.write(r.stderr || '');
  process.exit(r.error && r.error.code === 'ETIMEDOUT' ? 124 : r.status ?? 1);
} else die('fake smolvm does not know: ' + argv.join(' '), 2);
