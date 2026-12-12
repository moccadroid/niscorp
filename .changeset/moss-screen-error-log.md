---
'@niscorp/moss': patch
---

### What a screen reports is written to the server log

- Before: what a shell reported to nova's `onError` was dropped. A value that failed to compute, or a `call` in a mount hook that failed, left no trace on the server.
- Now: live apps see new log lines, one for each failure in each shell, at most 100 for a shell:
  `[moss/shells] a screen reported RENDER_ERROR prism="E_BUDGET" prop="options" component="Select" actionId="signIn"`
  `[moss/shells] a screen reported LIFECYCLE_ERROR hook="mount" endpoint="load" status=409 actionId="signIn"`
  A line has codes and the names used in the app's definitions. It never has the text of an error, which can quote a row. What people see does not change.
- You are affected if: something watches the server log and reacts to any new line.
- What to do: nothing to keep the app working. To act on a line, search the app's definitions for the `actionId`. `RENDER_ERROR` with `prism`: the value in that `prop` is missing from the screen; fix the expression. `LIFECYCLE_ERROR` with `endpoint`: that call failed with that `status` in that hook (no `status`: the action names an endpoint or a function that does not exist); if it is an ordinary state, such as a visitor who is not signed in, give the `call` `onError` steps and it is no longer reported. `LIFECYCLE_ERROR` with `hook` and no `endpoint`: another step of that hook failed, such as one that opens an action this person is not granted. `LIFECYCLE_ERROR` alone: a step outside a hook failed, such as a `reconcile` whose reconciler threw. `COMPONENT_NOT_FOUND` and `LAYOUT_REF_NOT_FOUND`: the screen names something the app does not have; `name="Stack"` in an app whose shell has no `layout` comes from nova's default frame, so give the shell a `layout`. `UNKNOWN_ACTION` (logged without the id, which can come from a row): a step outside a hook opens an action that is gone or that this person is not granted.
