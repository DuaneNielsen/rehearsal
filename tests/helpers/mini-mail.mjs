// The mini-mail example for tests of the runner itself: its scenes need nothing around the agent, unless needs replaces that.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SIM = fileURLToPath(new URL('../../examples/mini-mail/mini-mail.sim.js', import.meta.url));
function swap(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`mini-mail no longer says ${from} once`);
  return text.replace(from, () => to);
}
const [own] = /^ +\{ needs: \{ 'finished-work': .*\n/m.exec(readFileSync(SIM, 'utf8')) || [];
if (!own) throw new Error('mini-mail no longer needs finished-work');

// needs: the sim's own line, such as "  needs: { box: 'A box' }," or '' for none written.
export const miniMail = ({ needs } = {}) => {
  const text = swap(readFileSync(SIM, 'utf8'), own, '');
  return needs === undefined ? text : swap(text, "  needs: 'none',", needs);
};
