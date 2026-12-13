---
'@niscorp/vex': patch
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

### vex, moss: a screen left open follows the clock
- Before: an open `refresh: 'reactive'` read kept the scope it was opened with. A list of today's lessons still showed yesterday's after midnight, and a role taken away went on answering, until the screen was opened again.
- Now: once a minute an open read is made again with the scope and the policy of that moment (under moss: what the app's `scope` seam answers, and the roles of who is reading). The screen gets an answer only if it is another one. It can be a minute late; a role that changed in a row without `invalidateIdentity` or `invalidateTag` can be `sessionRevalidateMs` (a minute) later still. A read that is now refused, or whose scope cannot be answered, delivers nothing more until a later minute answers; what is on the screen stays there.
- You are affected if: an entry with `refresh: 'reactive'` reads a value that follows the clock (`{ $scope: 'today' }` in its `dsl`, `$.scope.today` or `$.scope.time` in its `mapping`) or one that can change for a person (a tenant, a role). Two kinds of screen then need a change:
  1. **An empty day means today, beside something picked from that day.** The list moves to the new day at midnight, and what was picked is still of the day before, so a booking can pair the two. To find them: look at each action that calls such an entry for a day kept empty (`day: ''`) or sent only when somebody chose one, and for an id kept in the same data. To fix: have the read return its day, keep it with the pick (`picked: { id, day }`), and use that day from then on: send it as `$context`, show it, write with it.
  2. **Input kept where a live read writes.** An answer replaces everything at the endpoint's `target`, so what somebody was typing there is gone. A write by anybody could already do this; now the clock can too. To find them: for each endpoint that calls a reactive entry, search the action for a `model:`, or a step that writes (`set`, `toggle`, `push`, `pop`, `removeAt`, `move`, `increment`, `decrement`, `clear`, `reset`), whose path is its `target` or below it. To fix: keep the input beside the target, under a key of its own, and fill it once in the call's `onSuccess`, which a later answer does not run. Or make the entry `refresh: 'snapshot'` where the form should start from one answer.
- What it costs: an app with an `identity` seam is asked `identity.resolve` about once a minute for each signed-in person with an open reactive screen, where an idle screen asked nothing before. An entry that binds a time as fine as `now` costs one query a minute for each open screen; `today` is shared by everybody on it.
- Moss logs it when an open read could not be kept up to date, because its reader lost the role, `scope` or `identity.resolve` threw, the database did not answer or the mapping failed: `[moss/reads] an open read could not be kept up to date entry="…" code="…"`, the same line at most once an hour. The error's text is left out. Nothing to do, unless something watches the log and reacts to any new line.
- Also: a host that calls `engine.execute` with `onChange` itself passes `callerNow` to have this; without it, scope and policy stay as they were. `engine.rows.stop()` now ends every follow, where it only cleared the timers.

Three more repairs in how an open read is kept, with nothing for an app to change:

- Somebody who opened a read while a write landed could stay on the rows from before it until the next write. They are told at once.
- An answer whose delivery threw was never delivered again. It is delivered at the next refetch, at most a minute later.
- `engine.rows.stop()` while a re-check was on its way let it go on reading for ever.
