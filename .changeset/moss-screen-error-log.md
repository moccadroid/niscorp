---
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

### What a screen reports is written to the server log

- Before: what a shell reported to nova's `onError` was dropped. A value that failed to compute, or a `call` in a mount hook that failed, left no trace on the server.
- Now: live apps see new log lines, each different line once in a shell, at most 100 for a shell:
  `[moss/shells] a screen reported RENDER_ERROR prism="E_BUDGET" prop="options" component="Select" actionId="signIn"`
  `[moss/shells] a screen reported LIFECYCLE_ERROR hook="mount" endpoint="load" status=409 actionId="signIn"`
  A line has codes and the names used in the app's definitions. It never has the text of an error, which can quote a row. What people see does not change.
- You are affected if: something watches the server log and reacts to any new line.
- What to do: nothing to keep the app working. To act on a line, search the app's definitions for the names in it, by its code:
  - `RENDER_ERROR` with `prism`: the value in that `prop` of that `actionId` is missing from the screen; fix the expression. With `prop` and no `prism`: the same, for data Prism cannot compute with, such as a BigInt. With `ref`: the layout of that name contains itself.
  - `LIFECYCLE_ERROR` with `endpoint`: that call failed with that `status` in that hook. `status=0`: there was no answer (a function that threw, a timeout, a server that was not reached). No `status`: the action has no such endpoint, or the shell has no function of the name it gives, such as one this person is not granted. If it is an ordinary state, such as a visitor who is not signed in, give the `call` `onError` steps and it is no longer reported.
  - `LIFECYCLE_ERROR` without `endpoint`: another step failed, in that `hook` or, with no `hook`, in a trigger. Examples are a hook that opens an action this person is not granted, and a `reconcile` whose reconciler threw.
  - `COMPONENT_NOT_FOUND`, `LAYOUT_REF_NOT_FOUND`, `UNKNOWN_FRAGMENT`: the screen names something the app does not have. `name="Stack"` in an app whose shell has no `layout` comes from nova's default frame: give the shell a `layout`.
  - `UNKNOWN_ACTION`: a trigger opens an action that is gone or that this person is not granted. Its id is not logged, since it can come from a row.
  - `DEFINITION_VALIDATION_ERROR` with `definition`: that definition has a GET endpoint with a request body, or is filed under a name that is not its `id`.
  - `MUTATION_ERROR` with `path`: a `removeAt` on that list got a negative index from its template, so it removed an element counted from the end of the list, if there was one.
  - `RUNAWAY_CHAIN`: actions set each other off without end, and nova stopped them. `channel` is the message it stopped at, if a message was next.
