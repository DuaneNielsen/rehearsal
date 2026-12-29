# Rehearsal: for coding agents

A simulation is one `*.sim.js` file. Its review, findings and test runs sit beside it under the same name.
Work with it through the CLI; nothing needs installing or configuring.

- In this repository: `node bin/rehearsal.mjs help`
- Anywhere else: `npx github:DuaneNielsen/rehearsal help`
- Never a bare `npx rehearsal` where it is not installed: the npm package of that name is something else.

| To | Run |
| --- | --- |
| find a sim | `rehearsal ls`, or `rehearsal ls <folder>` |
| read a link pasted from the page | `rehearsal show "<link>"` |
| read one scene, its review and runs | `rehearsal show <sim.js> "<scene>"` |
| start a new one | `rehearsal init <dir> mini-mail`, then read `docs/reference.md#a-sim-file` |
| check it | `rehearsal check <sim.js>` |
| open the page | `rehearsal serve <sim.js>` |

**An agent that must wake on an event gets a waiter**: a command that blocks until the event, prints it and exits,
run in the background and started again afterwards. Model it with `backgroundWatch(event, { command })`; build it
from `examples/wake`, which has the scripts and what was observed in each harness. Do not rely on channels.

**Classify each scene as you write it: positive or negative test.** A positive (happy path) test is the user wanting
something done and the agent doing it. A negative test proves something that must not happen is refused (no permission, not
the owner, a taken id). Mark it `scene(title, steps, [], { kind: 'negative' })`: it is a deterministic test, proved by
`check`, and never given to an agent, which would rightly not try it and so "diverge" with nothing wrong. Never write a
prompt that pushes an agent to do the wrong thing. The question is whether the agent could know beforehand: if it can only
learn of the refusal by making the call, the scene stays positive, since a good agent will make it.

**Fix `diverged`; `wandered` is information.** Never change a scenario, tool or prompt just to make a run stop wandering.

`rehearsal test` runs a real agent in small VMs and spends model usage: run it only when the user asks.
- To show the owner a place, post a note on their open page: `npx github:DuaneNielsen/rehearsal point "<reference>" "<question>"`.
  Do this with any question about a run or scene. Never open a browser window for them.
