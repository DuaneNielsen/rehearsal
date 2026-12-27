# release-steps

You release the same app every few weeks, by the same steps. You want to say "make a new release" and be asked only what is
yours to decide. This sim is a small MCP server that holds the procedure, so the agent does not have to remember it.

The agent calls `start_release`, then `next_step` until it is done. Each reply is one step:

```json
{
  "release": "no version yet",
  "step": "1 of 5: Name the release",
  "goal": "The release has a version number that tells users how big it is.",
  "do": [
    "Call list_changes to see what has changed since 5.0.",
    "Tell the user what is in it, offer the suggested version, and wait for their answer."
  ],
  "tools": ["list_changes"],
  "answers": {
    "kind": { "ask": "user", "options": ["minor", "major"], "suggested": "minor", "why": "nothing breaks for users" },
    "version": { "ask": "user", "suggested": "5.1", "optional": "left out, it follows from kind" }
  },
  "then": "Call next_step with the answers."
}
```

The steps are: name it, write the notes, build and test it, get the go-ahead, publish it.

## When to use this pattern

Use it for a procedure that is the same every time: a release, setting up an experiment, onboarding a customer. If the steps
differ from one time to the next, a planner fits better.

| Pattern | Where to see it |
| --- | --- |
| **One step at a time.** The agent gets the goal, the instructions and the tools for this step only. | Name it and write the notes |
| **A form with suggestions.** The server works out what it can and says who decides each answer. | Start a release, A breaking change makes it 6.0 |
| **The server checks, the agent does not report.** A failed build keeps the release where it is, whatever the agent says. | The build fails and the release waits |
| **No way round.** A tool that changes something is refused outside its step, and the refusal says what to do. | The user asks to skip the build |
| **A person decides.** They can say publish, change the notes or cancel. | The user wants the notes changed, The user cancels |
| **The server keeps the place.** A new session asks once and carries on. | A new session picks it up |

## Make it yours

`WORKFLOW` at the top of `release-steps.sim.js` is the whole procedure, as a list. Each step has a `title`, a `goal`, what
`todo`, the `tools` it uses, the `answers` it needs, and `finish`, which looks at the state and says whether the step is over.
Add, remove or reorder steps there. The engine below it reads the list and stays as it is.

The server cannot know that a person really gave an answer marked `ask: user`. It relies on the agent to ask. Where that is not
enough, have the server ask them itself: see [elicitation](../elicitation/).

Start your own copy with `rehearsal init my-sim release-steps`. No scenario needs fixtures, so `rehearsal test` can run them all.
