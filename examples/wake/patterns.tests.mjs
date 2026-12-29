// What "rehearsal test patterns.sim.js" sets up in each run's own machine: the real wait.mjs and check-waiter.mjs, and
// a feeder that writes the build events. It writes the next one only when a new waiter has started, so a run gets the
// second failure only if the agent is waiting again.
import { fileURLToPath } from 'node:url';
import { claude } from '../../runner.mjs';

const HOOKS = '/home/agent/hooks.json';
// settle: the seconds a new waiter gets to note where the file ends, and the agent to finish its turn.
export const feeder = (dir, settle = 5) => `cd '${dir}'
seen=
next() {
  while pid=$(cat .wake/default.pid 2>/dev/null); [ -z "$pid" ] || [ "$pid" = "$seen" ]; do sleep 0.2; done
  seen=$pid
  sleep ${settle}
}
next; echo 'build 43 failed' >> events.log
next; echo 'build 44 failed' >> events.log
next; touch .wake/stop; echo 'watch closed: do not start the waiter again' >> events.log
`;

const setUp = (hook) => async ({ copy, write, exec }) => {
  for (const file of ['wait.mjs', 'check-waiter.mjs']) await copy(fileURLToPath(new URL(file, import.meta.url)), file);
  await write('events.log', '');
  const command = 'node /home/agent/work/check-waiter.mjs --source events.log';
  await write(HOOKS, JSON.stringify(hook ? { hooks: { [hook]: [{ hooks: [{ type: 'command', command }] }] } } : {}));
  await write('/home/agent/feeder.sh', feeder('/home/agent/work'));
  await exec('setsid nohup sh /home/agent/feeder.sh >/dev/null 2>&1 &');
};

export default {
  // The real hook takes the place of the one "rehearsal test" plays from the script.
  agent: { command: (run) => claude.command({ ...run, settings: HOOKS }) },
  fixtures: {
    'pattern-prompt': setUp(null),
    'pattern-session-start': setUp('SessionStart'),
    'pattern-stop': setUp('Stop'),
  },
};
