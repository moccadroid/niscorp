---
"@niscorp/moss": patch
"@niscorp/charter": patch
"@niscorp/vex": patch
---

An app starts in about a third of the time: one of 334 actions, 58 pages and 20 roles went from 25 to 9 seconds, measured against a real Postgres. Its memory is the same. What is refused at a boot, a refresh and a publish is what was refused before, in the same words. No app has to change anything.

- What moss finds of an action (that nova reads it, the layouts and the components it names) is kept with it once nothing in it can change. It was found again at every check of what is in force. An action that holds something that can still change (a class instance, a function, a getter) is read each time as before.
- The components the actions name are put together once, and not once for every shell and page.
- The closure audit reads the steps of an action and not its layout, which opens nothing. The report's `perRole[].issues` are the same.
- Each role's actions and functions are resolved once for the check of function grants, and not once for each combination of roles.
- vex's `seedCache` compiles a mapping that several entries share once, and those entries share the result.
- charter reads a glob once for all the ids, and the namespaces of a long list in one pass.
- vex's DOCS say when to open the pool with `jit=off`: Postgres can spend seconds compiling a read that takes milliseconds.

Two things an app can notice:

- **The boot log has fewer lines.** Where a role reads a view over tables it is not granted, that is one line for the role and the view, which names every such table, and so where the view has none of the row rules the role reads its tables under. It was a line for each table. `verifyApp`'s `said` has the same lines. This concerns only somebody who reads those lines by their exact text.
- **One long computation does not by itself end the build of a shell**, where the limit is more than a second. The limit (`runtime.endpointTimeoutMs`, 30 seconds unless set) ran on while the process itself computed, so a slow start could end with "the shell of nobody was not built within 30000ms". One stretch of computing now counts as a second at most. A build that waits for something that never comes is given up after the same time as before in a process that is otherwise idle, and later in one that is kept busy.
