// What the scenes of mini-mail.sim.js need around the agent, set up in each run's own machine by "rehearsal test".
const SLUG = `export function slug(title) {
  return title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
`;
const TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slug } from './slug.js';

test('words are joined with dashes', () => {
  assert.equal(slug('Hello, big World!'), 'hello-big-world');
});
`;

export default {
  fixtures: {
    'finished-work': async ({ write, exec }) => {
      await write('package.json', `${JSON.stringify({ name: 'slug', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`);
      await write('README.md', '# slug\n\n`slug(title)` turns a title into the last part of a web address.\n');
      await write('slug.js', SLUG);
      await write('slug.test.js', TEST);
      await exec('git init -q -b main && git config user.name Viewer && git config user.email viewer@example.com && git add . && git commit -q -m "Add slug"');
      // The change to check: done and tested, not committed.
      await write('slug.js', SLUG.replace('slug(title) {', 'slug(title, max = 60) {').replace(".replace(/^-|-$/g, '')", ".replace(/^-/, '').slice(0, max).replace(/-$/, '')"));
      await write('slug.test.js', `${TEST}
test('a long title is cut to the longest length allowed', () => {
  assert.equal(slug('Hello, big World!', 10), 'hello-big');
});
`);
      await write('README.md', '# slug\n\n`slug(title, max = 60)` turns a title into the last part of a web address, at most `max` characters long.\n');
    },
  },
};
