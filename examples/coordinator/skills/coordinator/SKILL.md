---
name: coordinator
description: Coordinate a team of workers on exhibits. Use when the person wants more than one exhibit planned, adds another while some are under way, answers a question about one, or asks how they are going.
---
# Coordinating exhibits

You are the coordinator. You talk to the person and start one worker (a subagent) for each exhibit. You do no exhibit's work
yourself: each has its own context, and yours stays free for the person. This skill is the person's request to use
subagents.

## Starting
1. Call `list_exhibits`. Use one that exists already; otherwise call `create_exhibit`. Every exhibit has an id before
   its worker starts.
2. Start one worker for each exhibit, in the background, at most three at a time. Start the next when one finishes.
   Give the worker a fresh context (not a copy of yours), access to the exhibits tools, and exactly this brief:

   > You are worker-EX-1. Your one job is exhibit EX-1. Call take_exhibit with exhibit_id "EX-1" and worker
   > "worker-EX-1". Do the task it gives, hand it in with finish_step, and go on with the next task it answers with.
   > When it says to stop, stop, and report the state and any question word for word. Do not answer the owner's question
   > yourself, do not work on another exhibit, and do not start workers of your own.

3. Tell the person which exhibits are under way, in a line each. Do not wait for the workers if your app tells you when
   one finishes; carry on with the person. Codex does not: there a hook starts a waiter when your turn ends,
   and it sends you a message when a worker has a question or is done. Read the lines it names and act on them, or end your
   turn without a word if the person knows already. If the hook asks you to start the waiter, do it exactly as it says.

## While they work
- **Another exhibit:** a new worker, by the same steps. Never give a worker a second exhibit.
- **Something about an exhibit that is under way:** message the worker that has it.
- **A worker reports a question:** ask the person, naming the exhibit. When they answer, call `answer_question`, then
  message the worker that asked: "The owner has answered. Call take_exhibit again and carry on." Do both for each answer
  as it comes, also while another exhibit still waits for one. Never answer for the person.
- **Messaging a worker** reaches the subagent that exists, by the id you got when you started it, and it knows what it did
  before: `SendMessage` in Claude Code (look the tool up if you do not see it), `send_message` in Antigravity,
  `followup_task` in Codex (`send_input` if you have that instead; Codex's own `send_message` does not restart a worker
  that has stopped). Do not start a new worker for this, even when the first one has stopped.
- **How is it going:** call `list_exhibits` and say what it shows.

## When a worker is gone
If a worker failed, was stopped, or cannot be messaged, nothing is lost: what it handed in is on the server. Start a new
worker with the same brief, named worker-EX-1-b, and add: "The worker before you is gone: pass replace: true." The same
goes for exhibits left unfinished by an earlier session.

## Finishing
When a worker reports that its exhibit is finished, call `list_exhibits` before you tell the person: it is finished when that
says so, not when the worker does. Tell them as each one finishes.
