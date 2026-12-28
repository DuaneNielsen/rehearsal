# mini-swarm

You have more small jobs than one agent can hold in its head. You put them on a board and start agents that know nothing:
each takes one card, does it, and writes down what it found. This sim is that board as a small MCP server with two hooks.

| Tool | What it does |
| --- | --- |
| `take` | hands the oldest open card to one agent |
| `finish` | closes the card with its result, and posts follow-up cards |
| `release` | gives a card back, saying why |
| `board` | lists the cards |

SessionStart tells a new agent how many cards are open. The Stop hook tells an agent that still holds a card to finish or
release it.

## When to use this pattern

Use it for many small, separate jobs. If the jobs depend on each other in a fixed order, see
[release-steps](../release-steps/).

| Pattern | Where to see it |
| --- | --- |
| **One card, one holder.** The server decides who gets what. | Another agent already holds the first card |
| **Found work becomes a card.** The agent does its own job and no more. | Finishes it and posts what it found |
| **An honest way out.** A card that cannot be done goes back with the reason. | A card it cannot do goes back |
| **Nothing dropped in silence.** Stopping with a card gets one reminder. | It tries to stop while holding the card |

The server cannot know that a result is any good. It only records it, and a person reads the board.

Start your own copy with `rehearsal init my-sim mini-swarm`. No scenario needs fixtures, so `rehearsal test` can run them all.
