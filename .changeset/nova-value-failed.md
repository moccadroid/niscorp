---
'@niscorp/nova': patch
---

### `onError` is told of a `$prism` value that fails to compute

- Before: a `{ $prism: … }` value that failed became `undefined`, and nobody was told. A selector whose `options` ran out of evaluation budget lost every option without a word.
- Now: the value is still `undefined` and the screen is the same, and the shell's `onError` is given a `RenderError` (`RENDER_ERROR`). Its `context` has Prism's code in `prism` (`E_BUDGET`, `E_TYPE`), `op` and `path` where Prism gives them, the `actionId`, the `component` and `prop` for a value in a prop, and the `value` as written. A shell reports a written value once for each Prism code, however often it is drawn. A layout rendered without a shell (`renderLayout`, `<Nova.Layout>`) reports none, as before. `E_MISSING_PATH` is not reported: a `$ref` to data that is not there yet. A `LifecycleError`'s `context` also has the `actionId`, and for a failed `call` the `endpoint`, with the `status` of the answer where the call was made.
- You are affected if: the app passes its own `onError` to `createShell` and counts, shows, sends on or alerts on what it is given. Search for `onError:` beside `createShell(`.
- What to do: nothing to keep it working. The report's `message` ends with Prism's, which can quote a piece of the data, so an `onError` that sends messages to a tracker should send `code` and the names in `context` instead where that data must not leave. Each new report is a value missing from a screen: open the `actionId`, find the `prop`, and fix the expression by its code. `E_BUDGET`: it does too much for the data it is given, so do that work in the query. `E_TYPE`: it was given something else than it expects, often `null` before a load answers; give the data a starting value, or guard it with `$if`. An `onError` that must not see these skips a `RENDER_ERROR` whose `context` has a `value`.
