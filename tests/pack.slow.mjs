// Packaging test: npm pack, install the tarball into a temp dir, run the bin on every bundled example.
// Slow, so it is outside `npm test`: run `npm run test:pack` (through testq).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
// Async twin of run: lets the per-example checks and builds overlap instead of queueing behind each other.
const runAsync = (cmd, args, opts = {}) => new Promise((resolve) => {
  const child = spawn(cmd, args, opts);
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});

test('packed tarball installs and every bundled example checks and builds', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rehearsal-pack-'));
  try {
    const packed = run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', tmp], { cwd: ROOT });
    assert.equal(packed.status, 0, packed.stderr);
    const [info] = JSON.parse(packed.stdout);
    const paths = info.files.map((f) => f.path);
    assert.ok(paths.some((p) => p.startsWith('examples/')), 'tarball ships examples');
    assert.deepEqual(paths.filter((p) => /^(tests|out)\//.test(p)), [], 'tarball holds no tests or out');

    const proj = join(tmp, 'proj');
    mkdirSync(proj);
    writeFileSync(join(proj, 'package.json'), '{"name":"consumer","private":true}');
    const inst = run('npm', ['install', '--no-audit', '--no-fund', join(tmp, info.filename)], { cwd: proj });
    assert.equal(inst.status, 0, inst.stderr);
    const bin = join(proj, 'node_modules', '.bin', 'rehearsal');
    const pkg = join(proj, 'node_modules', 'rehearsal');

    const examples = readdirSync(join(pkg, 'examples'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    assert.ok(examples.length >= 2, `examples found: ${examples}`);
    await Promise.all(examples.map(async (name) => {
      const sim = join(pkg, 'examples', name, `${name}.sim.js`);
      assert.ok(existsSync(sim), `${name} has ${name}.sim.js`);
      assert.ok(existsSync(join(pkg, 'examples', name, 'README.md')), `${name} has a README`);
      const [check, build] = await Promise.all([
        runAsync(bin, ['check', sim], { cwd: proj }),
        runAsync(bin, ['build', sim], { cwd: proj }),
      ]);
      assert.equal(check.status, 0, `check ${name}: ${check.stdout}${check.stderr}`);
      assert.equal(build.status, 0, `build ${name}: ${build.stderr}`);
      assert.ok(existsSync(join(proj, 'out', `${name}.html`)), `${name} page written to ./out`);
    }));

    // init copies an example that then checks
    const dest = join(tmp, 'mine');
    const init = run(bin, ['init', dest, examples[0]], { cwd: proj });
    assert.equal(init.status, 0, init.stderr);
    assert.equal(run(bin, ['check', join(dest, `${examples[0]}.sim.js`)], { cwd: proj }).status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
