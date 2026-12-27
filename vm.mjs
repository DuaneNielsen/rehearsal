// Every call to smolvm lives here: building the image an agent runs from, and one throwaway machine per run.
// smolvm (https://github.com/smol-machines/smolvm) is an outside tool, needed only by "rehearsal test".
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BIN = () => process.env.REHEARSAL_SMOLVM || 'smolvm';
export const USER = 'agent';
export const HOME = '/home/agent';

// Real credentials that are not in this process's environment: only smolvm is given them.
const secrets = {};

// Runs a program without blocking: the simulated tools answer from this process while the machine works.
// A smolvm that has to wait for room says it is queued. That wait is not the command's, so it gets its own, longer limit.
const QUEUE_MS = 60 * 60_000;
const GRACE_MS = 3_000;
const running = new Map(); // child -> what ends it
// smolvm may be a wrapper with helpers of its own, so each command gets a process group, and the group is what is
// ended. A group of its own hears no Ctrl-C from the terminal: whoever is interrupted calls removeAll().
const signalGroup = (child, signal) => { try { process.kill(-child.pid, signal); } catch { /* all gone */ } };
process.on('exit', () => { for (const child of running.keys()) signalGroup(child, 'SIGKILL'); });

function run(argv, { timeoutMs = 600_000, onQueued } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(BIN(), argv, { env: { ...process.env, ...secrets }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    let timer;
    let queued = false;
    let grace;
    const end = () => {
      signalGroup(child, 'SIGTERM'); // a helper gets to give back what it holds
      grace ??= setTimeout(() => { signalGroup(child, 'SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, GRACE_MS);
    };
    running.set(child, end);
    const over = () => { clearTimeout(timer); clearTimeout(grace); running.delete(child); };
    const limit = (ms) => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; end(); }, ms); };
    limit(timeoutMs);
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d;
      if (!queued && /\bqueued\b/i.test(stderr)) { queued = true; limit(QUEUE_MS + timeoutMs); onQueued?.(); }
    });
    child.on('error', (err) => { over(); fail(err); });
    child.on('close', (code) => { over(); done({ code, stdout, stderr, timedOut }); });
  });
}
async function must(what, argv, opts) {
  const r = await run(argv, opts);
  if (r.code === 0) return r;
  const said = (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-6).join('\n');
  throw new Error(`${what} failed${r.timedOut ? ' (timed out)' : ''}:\n${said}`);
}

export async function vmVersion() {
  let r;
  try { r = await run(['--version'], { timeoutMs: 20_000 }); } catch { r = null; }
  if (!r || r.code !== 0) throw new Error('running tests needs smolvm, which is not installed: https://github.com/smol-machines/smolvm');
  return r.stdout.trim();
}

// Deleting can fail while another machine is being made or removed, so it is tried again. A machine that stays is named.
async function remove(name) {
  let said = '';
  for (let wait = 0; wait <= 4000; wait = wait * 2 || 500) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const r = await run(['machine', 'delete', '--name', name, '--force'], { timeoutMs: 60_000 }).catch((err) => ({ code: 1, stdout: '', stderr: String(err.message) }));
    if (r.code === 0 || /not found/.test(r.stderr + r.stdout)) return;
    said = (r.stderr.trim() || r.stdout.trim()).split('\n').at(-1);
  }
  console.error(`rehearsal: could not delete the machine ${name} (${said}); remove it with: smolvm machine delete --name ${name} --force`);
}
const exec = (name, argv, { user, cwd, timeoutMs = 600_000 } = {}) => run(
  ['machine', 'exec', '--name', name, ...(user ? ['--user', user] : []), ...(cwd ? ['--workdir', cwd] : []), '--timeout', `${Math.ceil(timeoutMs / 1000)}s`, '--', ...argv],
  { timeoutMs: timeoutMs + 15_000 }, // the machine ends the command itself; this is for a machine that hangs
);

// The image is built once, with the network open, and kept. Machines made from it need no network to start.
// The key covers everything that goes in, so changing the recipe builds another.
export async function ensureImage({ base, setup = [] }, { rebuild = false, onBuild = () => {} } = {}) {
  const dir = process.env.REHEARSAL_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'rehearsal');
  const key = createHash('sha256').update(JSON.stringify([1, base, setup])).digest('hex').slice(0, 16);
  const file = join(dir, `agent-${key}.smolmachine`);
  if (existsSync(file) && !rebuild) return file;
  mkdirSync(dir, { recursive: true });
  onBuild(base);
  const name = `rehearsal-build-${key}-${process.pid}`;
  const draft = join(dir, name);
  try {
    await must('starting the image build', ['machine', 'run', '--detach', '--name', name, '--image', base, '--net', '--', 'sleep', '3600']);
    for (const command of [...setup, `id ${USER} >/dev/null 2>&1 || useradd -m ${USER}`]) {
      const r = await exec(name, ['sh', '-c', command]);
      if (r.code !== 0) throw new Error(`building the agent image failed at: ${command}\n${(r.stderr.trim() || r.stdout.trim()).split('\n').slice(-8).join('\n')}`);
    }
    await must('stopping the image build', ['machine', 'stop', '--name', name]);
    await must('saving the agent image', ['pack', 'create', '--from-vm', name, '--output', draft]);
    renameSync(`${draft}.smolmachine`, file);
  } finally {
    await remove(name);
    for (const f of [draft, `${draft}.smolmachine`]) rmSync(f, { force: true });
  }
  return file;
}

const live = new Set();
export const removeAll = () => {
  for (const end of running.values()) end();
  return Promise.all([...live].map(remove));
};

// A fresh machine. It reaches the hosts named here and nothing else; a credential is { name, env, host, value? }: inside,
// env holds a placeholder, and smolvm puts the real value (from this process's environment unless given) on requests to
// that host only.
export async function startMachine({ name, image, cpus = 2, memMiB = 2048, hosts = [], credentials = [], sockets = [], onQueued, limitMs }) {
  live.add(name);
  for (const c of credentials) { if (c.value) secrets[c.env] = c.value; else delete secrets[c.env]; }
  const stop = async () => { await remove(name); live.delete(name); };
  try {
    await must('creating the machine', ['machine', 'create', '--name', name, '--from', image, '--cpus', String(cpus), '--mem', String(memMiB),
      // The image remembers it was built with the network open, so naming no host has to say so.
      ...(hosts.length ? hosts.flatMap((h) => ['--allow-host', h]) : ['--deny-cidr', '0.0.0.0/0', '--deny-cidr', '::/0']),
      ...credentials.flatMap((c) => ['--credential', `${c.name}=${c.env}@${c.host}`]),
      ...sockets.flatMap((s) => ['--mount-socket', `${s.host}:${s.guest}`])], { onQueued, timeoutMs: limitMs });
    await must('starting the machine', ['machine', 'start', '--name', name], { onQueued, timeoutMs: limitMs });
  } catch (err) { await stop(); throw err; }
  return {
    name,
    exec: (argv, opts) => exec(name, argv, opts),
    copyIn: (from, to) => must(`copying ${to} into the machine`, ['machine', 'cp', '--mode', '644', from, `${name}:${to}`]),
    stop,
  };
}
