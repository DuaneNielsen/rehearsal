// The sims this machine knows: the ones that have been served, and the servers up now. Kept in the user's state
// directory, never beside a sim.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const stateDir = () => process.env.REHEARSAL_STATE || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'rehearsal');
const readJson = (p, or) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return or; } };
const writeJson = (p, v) => { const tmp = `${p}.${process.pid}.tmp`; writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`); renameSync(tmp, p); };

// Short and the same every time, so a link can say which sim it is from without carrying a path.
export const simId = (path) => `${basename(path).replace(/\.sim\.js$|\.js$/, '')}-${createHash('sha256').update(resolve(path)).digest('hex').slice(0, 6)}`;

export function recent() {
  return readJson(join(stateDir(), 'recent.json'), []).filter((s) => s && typeof s.path === 'string' && existsSync(s.path));
}

export function remember(path, name) {
  const abs = resolve(path);
  mkdirSync(stateDir(), { recursive: true });
  writeJson(join(stateDir(), 'recent.json'), [{ id: simId(abs), path: abs, name: name || basename(abs), openedAt: new Date().toISOString() }, ...recent().filter((s) => s.path !== abs)].slice(0, 30));
}

export const simById = (id) => recent().find((s) => s.id === id) || null;

const serverFile = () => join(stateDir(), 'servers', `${process.pid}.json`);
export function announce(url, path) {
  mkdirSync(join(stateDir(), 'servers'), { recursive: true });
  writeJson(serverFile(), { pid: process.pid, url, path: resolve(path) });
}
export const retract = () => rmSync(serverFile(), { force: true });

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
export function running() {
  const dir = join(stateDir(), 'servers');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(join(dir, f), null)).filter((s) => s && alive(s.pid));
}
