---
'@niscorp/vex': patch
'@niscorp/moss': patch
---

A read straight after a write shows what the write's triggers wrote to other tables.

- Before: a table a trigger wrote (a count on `coupons` kept by a trigger on `coupon_uses`) was read again only when the database's word on the write arrived, a moment after the write answered. A read in the same process straight after the write could get the old row; an app worked around it with a no-op write to that table.
- Now: vex reads each trigger body when the engine reads the database and takes the table right after each `INSERT INTO`, `UPDATE`, `DELETE FROM`, `MERGE INTO` and `TRUNCATE`, with the write it makes there (an upsert may update too, a merge may do all three); in turn it takes what those tables' triggers for those writes write. A write has all of them read again before it answers. A table a body only looks at is not read again. Where the database is heard, a trigger vex cannot read (it runs text as SQL, opens a `DO` block, calls a function or view, or is not plain plpgsql) is named once with `console.warn`; what it writes shows when the database tells of it, as before. An app's no-op writes after such triggers can go.
- moss hands the engine what a feature's own write wrote: the database's word on it reads nothing a second time, and a followed read the write's rows cannot touch is not read again, as for the app's own writes.
