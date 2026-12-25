// A Rehearsal simulation. Read it with "npx github:DuaneNielsen/rehearsal show <this file>"; every command: "... help".
// Pagination — MCP list pagination and list caching (spec 2026-07-28).
//   tools/list, prompts/list and resources/list return a page and an opaque nextCursor; the
//   client follows nextCursor until it is ABSENT. Every complete list result carries ttlMs and
//   cacheScope, per page. A cursor the server never issued is -32602.
const { start, stop, expect, listTools, listPrompts, listResources } = AgentSim.steps;
const scene = AgentSim.scene;

AgentSim.define({
  name: 'Pagination',
  server: 'catalog',
  harness: 'claude-code',
  mcp: { implements: ['PAG-CAP'], versions: ['2026-07-28'] },
  requirements: {
    'PAG-CAP': 'The server connects and lists its tools, prompts and resources.',
    'PAG-FOLLOW': 'The client follows nextCursor across pages and ends when nextCursor is absent.',
    'PAG-CACHE': 'Every complete list page carries ttlMs and cacheScope.',
    'PAG-CURSOR': 'A cursor the server never issued is -32602; an empty-string cursor still pages.',
  },
  worlds: { Catalog: () => ({}) },
  // Three tools over two pages; cached for a minute and not shareable across users.
  toolsConfig: { pageSize: 2, ttlMs: 60000, cacheScope: 'private' },
  promptsConfig: { pageSize: 1, ttlMs: 5000 },
  // The server spells the cursor for offset 2 as the empty string, which is a valid cursor.
  resourcesConfig: { pageSize: 2, ttlMs: 30000, cursor: (o) => (o === 2 ? '' : `r${o}`) },
  tools: {
    alpha: { implements: ['PAG-CAP', 'PAG-FOLLOW', 'PAG-CACHE', 'PAG-CURSOR'], doc: 'First tool.', example: {}, run: () => 1 },
    beta: { implements: ['PAG-CAP'], doc: 'Second tool.', example: {}, run: () => 2 },
    gamma: { implements: ['PAG-CAP'], doc: 'Third tool.', example: {}, run: () => 3 },
  },
  prompts: {
    one: { implements: ['PAG-CAP'], get: () => 'one' },
    two: { implements: ['PAG-CAP'], get: () => 'two' },
  },
  resources: {
    a: { uri: 'cat://a', name: 'A', text: 'a', implements: ['PAG-CAP'] },
    b: { uri: 'cat://b', name: 'B', text: 'b' },
    c: { uri: 'cat://c', name: 'C', text: 'c' },
  },
  scenes: {
    Catalog: [
      scene('Client follows the cursor through every list', [
        start('s1', { mcp: { client: 'modern' } }),
        listTools(),
        listPrompts(),
        listResources(),
        expect('PAG-FOLLOW', 'tools took two pages and all three tools arrived',
          (s, r, tool, hook, push, conn, last) => last.listTools.pages === 2 && last.listTools.tools.length === 3),
        expect('PAG-CACHE', 'tools are private for 60s',
          (s, r, tool, hook, push, conn, last) => last.listTools.cache.cacheScope === 'private' && last.listTools.cache.ttlMs === 60000),
        expect('PAG-CAP', 'the server answered', (s, r, tool, hook, push, conn) => !!conn && conn.ok),
        stop(),
      ]),
      scene('A cursor the server never issued', [
        start('s1', { mcp: { client: 'modern' } }),
        listTools({ cursor: 'not-a-cursor' }),
        expect('PAG-CURSOR', 'the list failed with -32602',
          (s, r, tool, hook, push, conn, last) => !!last.listTools.rpcError && last.listTools.rpcError.code === -32602),
        expect('PAG-CAP', 'the server answered', (s, r, tool, hook, push, conn) => !!conn && conn.ok),
        stop(),
      ]),
    ],
  },
});
