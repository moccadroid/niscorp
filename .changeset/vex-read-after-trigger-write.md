---
'@niscorp/vex': patch
'@niscorp/moss': patch
---

A read straight after a write shows what the write's triggers wrote to other tables.

- Before: a table a trigger wrote (a count on `coupons` kept by a trigger on `coupon_uses`) was read again only when the database's word on the write arrived, a moment after the write answered. A read in the same process straight after the write could get the old row; an app worked around it with a no-op write to that table.
- Now: vex reads each trigger body when the engine reads the database, and a write has every table a body that writes names read again before it answers. A trigger vex cannot read (it runs text as SQL, calls a function or view, or is not plain plpgsql) is named once with `console.warn`; what it writes shows when the database tells of it, as before. A table a trigger only looks at is not read again. The no-op writes can go.
- moss hands the engine what a feature's own write wrote, so the database's word on it reads nothing a second time.
