---
'@niscorp/tide': patch
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

### tide: an idle engine writes nothing, and its janitor reads a little
- Before: every `advance` read each clock reflex's state, one query each, and wrote its watermark (`materialized_through`) to now, whether or not anything was due. The driver's janitor ran a full `advance` every five minutes. An app with 17 clocks spent 83 queries on each beat that found nothing, about 24,000 a day.
- Now: the states are read in one query, and a clock's watermark is written only when an occurrence is made or skipped, or when its clock or whether it is on changed. The janitor asks `nextDue` first and runs an `advance` only when something is due by then. A beat that finds nothing costs 7 reads and no write (6 with no clock; with `retention`, its sweep still deletes what is past it). `nextDue` now also counts a run that was settled but whose fact was not admitted yet, which the janitor's full advance used to pick up.
- The state row says what its watermark was written under: a new nullable column, `tide_reflex_state.materialized_under` (the clock and whether the reflex was on). A clock whose schedule changed, a clock taken out of a reflex and put back, or a reflex turned back on, starts from the `at` of its load, or the first `advance` after it, also across a restart. Without it, a schedule changed from weekly to daily on a Thursday would have run Tuesday, Wednesday and Thursday at once. A watermark written before the column is gone on from once and then recorded, as before.
- You are affected if: the app's database is migrated by `nisc migrate` (`runtime.migrations: 'verify'`, the default). The column is migration 4 of `nisc.moss.tide`.
- Also: two processes running different definitions of the same clock at once — a deploy that changes or pauses it, while the old process is still up — each start it again from their own `advance`, so an occurrence of that clock inside the overlap is not made. Before, each process made its own definition's occurrences in it. A clock the deploy leaves alone is not affected.
- What to do: run `npx nisc migrate` when upgrading, before the new code boots: a server on `migrations: 'verify'` refuses to boot while a migration is pending. An app on `migrations: 'apply'` (PGlite) applies it at boot. A `TideStore` of your own keeps the state row's new `materializedUnder` field to get the savings; one that does not works as before, writing the watermark on every advance.
