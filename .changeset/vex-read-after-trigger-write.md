---
'@niscorp/vex': patch
'@niscorp/moss': patch
---

A read straight after a write shows what the write's triggers wrote to other tables.

- Before: a table a trigger wrote (a count on `coupons` kept by a trigger on `coupon_uses`) was read again only when the database's word on the write arrived, a moment after the write answered. A read in the same process straight after the write could get the old row; an app worked around it with a no-op write to that table.
- Now: vex reads each trigger body when the engine reads the database and takes the table right after each `INSERT INTO`, `UPDATE`, `DELETE FROM`, `MERGE INTO` and `TRUNCATE`, with the write it makes there (an insert whose statement upserts may update too, a merge may do all three); in turn it takes what those tables' triggers for those writes write. A write has all of them read again before it answers, so an app's no-op writes after triggers vex can read can go. A table a body only looks at is not read again.
- A trigger vex cannot read (not plain plpgsql, or it runs text as SQL, opens a `DO` block, uses `COPY` or `CREATE`, or names a function, procedure or view outside `pg_catalog`) adds nothing: what it writes shows when the database tells of it, as before, so keep any no-op write after it. Where the adapter has a change feed, the engine names its table once with `console.warn`.
- moss hands the engine what a feature's own write wrote: the database's word on it reads nothing a second time, and a followed read the write's rows cannot touch is not read again, as for the app's own writes.
