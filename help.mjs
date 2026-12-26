// What "rehearsal help" prints: the menu, and a page for each command.
const PAGES = {
  ls: ['Find a sim', 'the sims being served and the ones served before', 'rehearsal ls [folder]', ['With a folder, lists the *.sim.js files in it.']],
  point: ['Find a sim', "a note on the owner's open page, with a button to the place", 'rehearsal point <page link | reference> "<note>" [step]', ['The way to show the owner what you mean: they press it when they want to, and no window is opened.', 'A reference is <sim>#test/<key>[/<run>[/<place>|/c<call>]]; a link with ?scene= goes to a replay scene, at [step] if given.'], ['rehearsal point "mail-1a2b3c#test/bbd197051b0b" "Is the script right here?"']],
  show: ['Find a sim', 'one scene: script, review and test runs', 'rehearsal show <page link | sim.js> [scene]', ['A page link is the address bar of a served page; quote it.', 'What the copy button on a test run gives (<sim>#test/<key>/<run>, and /<n> for one place it left the script) shows just that.', 'A scene is its key, path, id or title. Without one, lists the scenes.'], ['rehearsal show "http://127.0.0.1:4180/?sim=mail-1a2b3c#test/bbd197051b0b"', 'rehearsal show mail.sim.js "Archive the invoice"']],
  text: ['Find a sim', 'every scenario as a plain transcript, then the check', 'rehearsal text <sim.js>'],
  serve: ['Open the page', 'the live page; Load in its header opens another sim', 'rehearsal serve <sim.js> [--port 4173] [--host 127.0.0.1]', ['The page reloads when the sim file changes.', 'Load is offered to this machine only.']],
  mcp: ['Open the page', 'MCP server for a coding agent, with the page', 'rehearsal mcp <sim.js> [--port n] [--no-ui] [--modern-only] [--http PORT]'],
  record: ['Open the page', 'record a demo MP4 (needs Chrome and ffmpeg)', 'rehearsal record <sim.js> [--scene id] [--out file] [--fps n]'],
  check: ['Check and export', 'scene tree, traceability, gaps; exit 1 on a broken check', 'rehearsal check <sim.js> [--fail-on-review] [--slow-ms N]', ['--slow-ms: note scenes that replay slower than N (default 2000).']],
  reqs: ['Check and export', 'Markdown requirements document', 'rehearsal reqs <sim.js> [--out file.md]'],
  'api-spec': ['Check and export', 'API spec and definition-of-done tasks', 'rehearsal api-spec <sim.js> [--format json|md] [--out file]'],
  spec: ['Check and export', 'a folder of specs and unit cases', 'rehearsal spec <sim.js> --out DIR [--check]', ['--check: compare with DIR, write nothing.']],
  build: ['Check and export', 'one self-contained replay page in ./out', 'rehearsal build <sim.js>'],
  export: ['Check and export', 'deterministic JSON export on stdout', 'rehearsal export <sim.js>'],
  test: ['Test a real agent', 'run an agent through the scenes, each in a fresh VM', 'rehearsal test <sim.js> --scene S | --all [options]', ['Needs smolvm. Costs model usage. Without --scene or --all, lists the tests and runs nothing.', 'Options: --runs 1  --model M  --parallel 2  --allow-extra 3  --budget USD  --timeout MINUTES', '         --no-debrief  --rebuild-image  --format json']],
  findings: ['Test a real agent', 'where runs left the script; record what to fix', 'rehearsal findings <sim.js> [--format json]', ['Judge one: --id ID --verdict script|design|fixtures|none [--note TEXT]   Undo: --id ID --clear']],
  prompts: ['Test a real agent', 'every path as test prompts, JSON', 'rehearsal prompts <sim.js> [--approved] [--scene S]'],
  play: ['Test a real agent', "the sim's own tools over MCP, for an agent you drive", 'rehearsal play <sim.js> --scene S --journal FILE'],
  turn: ['Test a real agent', 'start the next user turn and print its prompt', 'rehearsal turn <sim.js> --scene S --journal FILE'],
  path: ['Test a real agent', 'did the agent stay on the script; exit 1 if not', 'rehearsal path <sim.js> --scene S --journal FILE [--format json] [--allow-extra N]', ['--findings [--model M] [--author A] [--replies FILE]: put the first divergence on the review page.']],
  examples: ['Start a sim', 'list the bundled examples', 'rehearsal examples'],
  init: ['Start a sim', 'copy an example to start from', 'rehearsal init <dir> [example]', ['As you write a negative test (the agent can tell the server will refuse), mark the scene { kind: \'negative\' }: replay checks it and no agent runs it.']],
  help: ['Start a sim', 'this menu, or one command', 'rehearsal help [command]'],
};

export function menu(version) {
  const groups = [...new Set(Object.values(PAGES).map((p) => p[0]))];
  return [
    `rehearsal ${version}`, '',
    'usage: rehearsal <command> [options]',
    ...groups.flatMap((g) => ['', g, ...Object.entries(PAGES).filter(([, p]) => p[0] === g).map(([name, p]) => `  ${name.padEnd(10)}${p[1]}`)]),
    '', '"rehearsal help <command>" for its options.',
  ].join('\n');
}

export function page(name) {
  if (!Object.hasOwn(PAGES, name)) return null;
  const [, what, usage, notes = [], examples = []] = PAGES[name];
  return [`${name}: ${what}`, '', `usage: ${usage}`, ...(notes.length ? ['', ...notes] : []), ...(examples.length ? ['', 'examples:', ...examples.map((e) => `  ${e}`)] : [])].join('\n');
}
