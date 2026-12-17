---
'@niscorp/vex': patch
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

### vex: an open read nobody wrote to costs no query
- Before: every open `refresh: 'reactive'` read was read from the database again once a minute, whatever was written, so that a write vex never saw would show up within a minute. A screen left open cost one query a minute for each read on it, all day: an idle app with a phone and a tablet open sent about 22 a minute, and not one of them changed a screen.
- Now: once a minute vex still asks who is following the read (the scope and the policy of now), and moves it to the new day or the new roles as before. It reads the rows again only when that gives another statement, or a write through vex moved one of its tables. Otherwise it sends no query.
- You are affected if: something writes rows an open screen reads without vex seeing it. Three kinds: raw SQL on the pool; a database trigger that writes another table than the one written (vex asks again the reads of the table the mutation wrote, not those of the table the trigger wrote); another process of the app writing to the same database (under moss with a `fabric`, moss sets `healMs` to a minute unless the app sets its own, so there each followed read is still read again every minute). Also a view whose answer moves with the database's clock (`now()`, `current_date`): it changes with no write at all. Each of these used to show up within a minute; now it shows up at the next write to the same table, or when the screen is opened again.
- What to do: a host of vex calls `engine.invalidate([table])` after such a write. Under moss, which has no door to the engine for it, make the write a vex mutation that writes the table itself (the trigger's work moved into the mutation). For a clock view, read the day from `$scope` (`{ $scope: 'today' }`) instead of `now()` or `current_date` in the view. Where none of that is possible, set `rows.healMs` (under moss `runtime.vexRows.healMs`): a followed read's rows are read again at the minute after which they would be older than that. `healMs: 60_000` is the old behaviour, every minute.

moss: `runtime.vexRows` hands vex's `rows` settings (`ttlMs`, `healMs`, `maxEntries`, `maxBytes`, `maxEntryBytes`, `debounceMs`) to the app's query engine. Before, they could not be set through moss. With a `fabric`, `healMs` is a minute unless `vexRows` sets it: the fabric does not carry other processes' writes.
