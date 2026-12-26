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

`rehearsal test` runs a real agent in small VMs and spends model usage: run it only when the user asks.
- To show the owner a place, post a note on their open page: `npx github:DuaneNielsen/rehearsal point "<reference>" "<question>"`.
  Do this with any question about a run or scene. Never open a browser window for them.
