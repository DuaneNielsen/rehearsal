# Library demo

[Watch the demo on GitHub](../README.md#demo) · [Try Rehearsal](../README.md#quickstart)

## 0:00 · What Rehearsal simulates

> A library patron searches for Ursula K. Le Guin, then borrows *The Left Hand of Darkness*.

Rehearsal is an MCP and plugin simulation tool. So I can see what's going to work and what's not going to work before I even write a single line of code.

## 0:11 · Describe the library

Hey Claude, I'd like to design a library checkout and reservation system. Can you help me build an MCP tool in Rehearsal and show me what that might look like?

## 0:22 · Review the scenarios

> The Intent view shows the patron, librarian and catalog. The stories cover borrowing an available book and reserving one that is out.

Claude has designed the personas for me. And then he's designed a set of scenarios for each persona. Finding a book and borrowing it, trying to reserve a book that's out.

## 0:33 · Ask for a tool design

Hey Claude, these scenarios look good. Can you now build out the MCP tools to support these scenarios, please?

## 0:41 · Watch the checkout

> The terminal shows the question “Do you have anything by Ursula K. Le Guin?” followed by `search_catalog` and `checkout`.

So in Demo view, it just shows what the user will see in the harness.

And you can see we've called the search catalog in response to this query. And then when we borrow, he calls the checkout tool.

## 0:55 · Inspect the request and result

> Replay shows what the agent sees, with each tool call beside its result. The call sends `{"query": "Le Guin"}`. The result lists the books and how many copies are available.

Then if we want to inspect it in more detail, we can use the Replay view.

And in response to this question, here is the tool call. So I can see that it's a very simple call. It's just an input query.

This is the result. How many copies are there, how many are on the shelf, and how many are reserved?

## 1:14 · Flag the search

> The reviewer clicks **Flag** beside the tool call, describes the missing search options and saves the feedback.

So if we take this query and we think this is too simple, we can flag it and say, “Can we search for specific things such as the author, the genre?”

Once we save that feedback, this workflow is actually flagged.

## 1:31 · Ask for a revision

And then I can hand this back to my agent and say, “Hey Claude, can you take a look at the feedback and fix it up? Thanks.”

## 1:40 · Verify the fix

> The revised call sends `{"author": "Le Guin"}`. The reviewer clicks **Accept** and the scene gets a green check.

And so if we go and check our tool call, we can see that the author field is now available on this tool instead of just the simple search field.

So we can now look at our comment and accept it as fixed. And now this workflow is approved.

## 1:58 · Review the tools and harnesses

> The Tools & skills view shows seven catalog tools. The Protocol view compares five harnesses.

So we're going to build seven tools for our catalog application. Check in, check out, list overdue and so on.

One of the features of Rehearsal is that it's aware that different harnesses support different features.

## 2:13 · Ready to build

> The review count shows 15 of 15 scenes approved.

Okay, now all the reviews are complete, and we are ready to start to build.
