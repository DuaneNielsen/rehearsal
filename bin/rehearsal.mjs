#!/usr/bin/env node
// rehearsal <command> <sim.js> [options]. Dispatches to the runtime scripts one directory up.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { menu, page } from '../help.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const examplesDir = join(root, 'examples');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// command -> [script, fixed flags]. What each does is in help.mjs.
const COMMANDS = {
  check: ['build.mjs', ['--check']],
  reqs: ['build.mjs', ['--reqs']],
  'api-spec': ['build.mjs', ['--api-spec']],
  spec: ['build.mjs', ['--spec']],
  build: ['build.mjs', []],
  text: ['build.mjs', ['--text']],
  export: ['build.mjs', ['--export-json']],
  serve: ['serve.mjs', []],
  mcp: ['mcp.mjs', []],
  prompts: ['agent.mjs', ['--prompts']],
  play: ['agent.mjs', ['--play']],
  turn: ['agent.mjs', ['--turn']],
  path: ['agent.mjs', ['--path']],
  test: ['runner.mjs', []],
  findings: ['findings.mjs', []],
  record: ['record.mjs', []],
};

const VALUE_FLAGS = new Set(['--slow-ms', '--out', '--format', '--port', '--host', '--http', '--scene', '--journal', '--fps', '--allow-extra', '--model', '--author', '--replies', '--id', '--verdict', '--note', '--runs', '--parallel', '--budget', '--timeout']);

// An example is any directory under examples/. Dropping one in is all it takes to add one.
function listExamples() {
  if (!existsSync(examplesDir)) return [];
  return readdirSync(examplesDir)
    .filter((n) => statSync(join(examplesDir, n)).isDirectory())
    .sort();
}

function init(args) {
  const [dir, name = listExamples()[0]] = args;
  if (!dir) {
    console.error('usage: rehearsal init <dir> [example]');
    return 2;
  }
  const src = join(examplesDir, name || '');
  if (!name || !existsSync(src)) {
    console.error(`unknown example ${JSON.stringify(name)}; available: ${listExamples().join(', ')}`);
    return 2;
  }
  const dest = resolve(dir);
  if (existsSync(dest) && readdirSync(dest).length) {
    console.error(`${dest} is not empty`);
    return 1;
  }
  mkdirSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true });
  const sim = readdirSync(dest).find((f) => f.endsWith('.sim.js'));
  console.log(`copied ${name} to ${dest}\nnext: rehearsal check ${join(dir, sim || '')}`);
  return 0;
}

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const [cmd, ...rest] = process.argv.slice(2);
const run = (script, args) => {
  const child = spawn(process.execPath, [join(root, script), ...args], { stdio: 'inherit' });
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
};
if (!cmd || cmd === '-h' || cmd === '--help' || (cmd === 'help' && !rest.length)) {
  console.log(menu(version));
  process.exitCode = cmd ? 0 : 2;
} else if (cmd === 'help' || (page(cmd) && (rest.includes('--help') || rest.includes('-h')))) {
  const name = cmd === 'help' ? rest[0] : cmd;
  if (page(name)) console.log(page(name));
  else { console.error(`unknown command ${name}\n\n${menu(version)}`); process.exitCode = 2; }
} else if (cmd === '-v' || cmd === '--version') {
  console.log(version);
} else if (cmd === 'examples') {
  for (const n of listExamples()) console.log(n);
} else if (cmd === 'init') {
  process.exit(init(rest));
} else if (cmd === 'ls' || cmd === 'show' || cmd === 'point') {
  run('local.mjs', [cmd, ...rest]);
} else if (COMMANDS[cmd]) {
  const [script, flags] = COMMANDS[cmd];
  const sim = rest.findIndex((a, i) => !a.startsWith('-') && !VALUE_FLAGS.has(rest[i - 1]));
  if (sim < 0) {
    console.error(page(cmd));
    process.exit(2);
  }
  // sim path first, then the fixed flag, then the user's own options
  run(script, [rest[sim], ...flags, ...rest.filter((_, i) => i !== sim)]);
} else {
  console.error(`unknown command ${cmd}\n\n${menu(version)}`);
  process.exitCode = 2;
}
