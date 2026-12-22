---
name: blast-radius
description: "Find what a change could break somewhere else before it ships, beyond the diff. Use for 'blast radius of X', 'what could this break', or reviewing a small diff you don't trust."
disable-model-invocation: true
---

## Don't trust your own writeup

A blast-radius writeup that sounds right is worthless. It reads as convincing whether or not it's true. So don't hand back the writeup. Find the one or two facts the whole thing depends on and prove them by running relevant test or if not exist design one. 

### How sure are you

This is not a proof:
1. You said so. Worthless on its own.
2. You pointed at the line. A real `file:line`, or the library's own source.
3. You showed the bad case can't happen. You walked the failure step by step and it doesn't reach.

This is the proof:
1. You ran it. A script or test that calls the real code and fails loud if you're wrong.
2. You reproduced it in the running app.

## Steps

1. Read the change. Pull the branch and its commits vs master/main branch.
2. Find the components being affected by the change.
3. Look where grep stops. Read the source of the library you call, and check its pinned version and any local patch. Follow what a symbol search misses: the JSON an API returns, a DB column, a wire format, another language reading the same bytes, a feature flag, code three hops downstream.
4. Be honest about each risk. Give it a real chance of happening and a real cost if it does. Keep the risks you confirmed. List the ones you checked and cleared separately. Cite a real `file:line`, a search that finds nothing is still an answer, and never make up a caller or an API.
5. Prove the one fact. Write a script or test that runs the real code, run it, and paste what happened.

## What to hand back

- **What it does.** What changed, including the part that isn't obvious.
- **The one fact it's safe because of.** State it, say which step you got it to, and show the proof. If you couldn't prove it, write unproven.
- **Cleared.** What you checked and why it's fine.

Write it through `wait-what`, cite real code.

**Reply:** the writeup above, with the one safety fact either proven or marked unproven.
