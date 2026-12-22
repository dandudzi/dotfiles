---
name: test-writing
description: Write, and run automated tests for requested behavior.
---

- Write tests before code.
- Use red → green loop.
- Obtain list of tests to be implemented.
- Updating previously added tests requires user approval.
- Tests verify behavior through public interfaces, not implementation details.
- Refactoring is not part of the loop. It belongs to the review stage.
- Code can change entirely; tests shouldn't. Only approved tests(existing one) list from implementation plan can be edited. And if you edit them always spawn subagent that will check if you didn't changed the behavior out of the scope of this change. Such agent should use `blast-radius` skill to asses the risk.

# Anti-patterns
- Implementation-coupled: mocks internal collaborators, tests private methods, or verifies through a side channel (querying the database instead of using the interface).


# How to work
- Work in vertical slices instead: one test → one implementation → repeat, each test a tracer bullet that responds to what the last cycle taught you
- One slice at a time. One seam, one test, one minimal implementation per cycle. A seam is the public boundary you test at: the interface where you observe behavior without reaching inside. Tests live at seams, never against internals.

# When to Mock
## Mock at system boundaries only:
- External APIs (payment, email, etc.)
- Databases (sometimes - prefer test DB)
- Time/randomness
- File system (sometimes)

## Don't mock:
- Your own classes/modules
- Internal collaborators
- Anything you control

