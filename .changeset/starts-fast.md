---
"@niscorp/moss": patch
"@niscorp/charter": patch
"@niscorp/vex": patch
---

An app starts in a fraction of the time and memory: one of 334 actions, 58 pages and 20 roles went from 31 to 9 seconds, and from about 800 to 450 MB. What is refused at a boot, a refresh and a publish is what was refused before, in the same words. No app has to change anything.

- moss reads an action by nova's schema once, when it takes it. It was read again at every check of what is in force, though it is frozen by then.
- The components the actions name are looked up once, and not once for every shell and page.
- The closure audit reads the steps of an action and not its layout, which opens nothing. The report's `perRole[].issues` are the same.
- Each role's actions and functions are resolved once for a check, and not once for each combination of roles.
- With nothing published for everybody, what is in force is not checked again as if there were.
- vex's `seedCache` compiles a mapping that several entries share once, and those entries share the result.
- charter reads a glob once for all the ids, and the namespaces of a long list in one pass.

Two things an app can notice:

- **The boot log has fewer lines.** Where a role reads a view over tables it is not granted, or reads under row rules the view has none of, that is one line for the role and the view, which names every such table. It was a line for each table. `verifyApp`'s `said` has the same lines. This concerns only somebody who reads those lines by their exact text.
- **A shell's build is not given up because the machine is busy.** The limit (`runtime.endpointTimeoutMs`, 30 seconds unless set) ran on while the process itself computed, so a start on a crowded machine ended with "the shell of nobody was not built within 30000ms". One stretch of computing now counts as a second at most. A build that waits for something that never comes is given up after the same time as before.
