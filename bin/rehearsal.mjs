#!/usr/bin/env node
// rehearsal <command> <sim.js> [options]. Dispatches to the runtime scripts one directory up.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const examplesDir = join(root, 'examples');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// command -> [script, fixed flags, description]
const COMMANDS = {
  check: ['build.mjs', ['--check'], 'tree, traceability matrix, gaps, checks needing review; exit 1 on a broken check or a gap  [--fail-on-review] [--slow-ms N, default 2000: note scenes that replay slower]'],
  reqs: ['build.mjs', ['--reqs'], 'Markdown requirements document: tools, scenes, status  [--out file.md]'],
  'api-spec': ['build.mjs', ['--api-spec'], 'clean API spec & task-importable Definition-of-Done tasks  [--format json|md] [--out file]'],
  spec: ['build.mjs', ['--spec'], 'folder of Markdown specs and JSON unit cases, one per tool and world  --out DIR [--check: compare, do not write]'],
  build: ['build.mjs', [], 'write ./out/<name>.html, one self-contained replay page'],
  text: ['build.mjs', ['--text'], 'every scenario as a plain transcript, then the check'],
  export: ['build.mjs', ['--export-json'], 'deterministic JSON spec export on stdout'],
  serve: ['serve.mjs', [], 'live HTTP + SSE dev server  [--port 4173] [--host 127.0.0.1]'],
  mcp: ['mcp.mjs', [], 'MCP stdio server with embedded live UI  [--port n] [--no-ui] [--modern-only] [--http PORT]'],
  prompts: ['agent.mjs', ['--prompts'], 'the user turns of every path as test prompts for a real agent, JSON  [--approved] [--scene S]'],
  play: ['agent.mjs', ['--play'], "MCP stdio server with the sim's own tools, for a real agent  --scene S --journal FILE"],
  turn: ['agent.mjs', ['--turn'], 'start the next user turn of a played path and print its prompt  --scene S --journal FILE'],
  path: ['agent.mjs', ['--path'], 'did the agent stay on the scripted path; exit 1 when it left it  --scene S --journal FILE [--format json] [--allow-extra N] [--findings [--model M] [--author A] [--replies FILE]: put the first divergence on the review page]'],
  test: ['runner.mjs', [], 'run a real agent through the scenes, each run in a fresh small VM (needs smolvm)  --scene S | --all [--runs 1] [--model M] [--parallel 2] [--allow-extra 3] [--budget USD] [--timeout MINUTES] [--no-debrief] [--rebuild-image] [--format json]; without --scene or --all, list the tests and run nothing'],
  findings: ['findings.mjs', [], 'where agent runs first left the script, and what to fix  [--format json] [--id ID --verdict script|design|fixtures|none [--note TEXT] | --id ID --clear]'],
  record: ['record.mjs', [], 'record a demo MP4 (needs Chrome and ffmpeg)  [--scene id] [--out file] [--fps n]'],
};

const VALUE_FLAGS = new Set(['--slow-ms', '--out', '--format', '--port', '--host', '--http', '--scene', '--journal', '--fps', '--allow-extra', '--model', '--author', '--replies', '--id', '--verdict', '--note', '--runs', '--parallel', '--budget', '--timeout']);

// An example is any directory under examples/. Dropping one in is all it takes to add one.
function listExamples() {
  if (!existsSync(examplesDir)) return [];
  return readdirSync(examplesDir)
    .filter((n) => statSync(join(examplesDir, n)).isDirectory())
    .sort();
}

function usage() {
  const rows = Object.entries(COMMANDS).map(([c, [, , d]]) => `  rehearsal ${c.padEnd(10)} <sim.js>  ${d}`);
  return [
    `rehearsal ${version}`,
    '',
    ...rows,
    '  rehearsal examples                  list the bundled examples',
    '  rehearsal init <dir> [example]      copy an example into <dir> to start from (default: first example)',
  ].join('\n');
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
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  console.log(usage());
  process.exit(cmd ? 0 : 2);
} else if (cmd === '-v' || cmd === '--version') {
  console.log(version);
} else if (cmd === 'examples') {
  for (const n of listExamples()) console.log(n);
} else if (cmd === 'init') {
  process.exit(init(rest));
} else if (COMMANDS[cmd]) {
  const [script, flags] = COMMANDS[cmd];
  const sim = rest.findIndex((a, i) => !a.startsWith('-') && !VALUE_FLAGS.has(rest[i - 1]));
  if (sim < 0) {
    console.error(`usage: rehearsal ${cmd} <sim.js>`);
    process.exit(2);
  }
  // sim path first, then the fixed flag, then the user's own options
  const args = [rest[sim], ...flags, ...rest.filter((_, i) => i !== sim)];
  const child = spawn(process.execPath, [join(root, script), ...args], { stdio: 'inherit' });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
} else {
  console.error(`unknown command ${cmd}\n\n${usage()}`);
  process.exit(2);
}
