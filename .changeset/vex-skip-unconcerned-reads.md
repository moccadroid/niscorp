---
'@niscorp/vex': patch
---

A write no longer asks every followed read of its table again, only the ones it can have changed. A read with a condition `column = value`, its own or a row rule, is left alone by a write whose rows all have another value there, before it and after it. One person's save in a table that has everybody's rows used to ask everybody's open screens again.

Where a write may change other rows than its own, every read of the table is asked as before: a foreign key passes the write on, the table has partitions, children or rewrite rules, a trigger writes, names a function or view of yours or is not plain plpgsql, or the read goes through a view. The introspection now asks Postgres for this (`DatabaseSchema.effects`). An adapter of your own that does not answer it keeps today's behaviour.

`engine.invalidate` takes the writes as a second argument, and `WriteResult` has `before`: what is known of the rows as they stood before the write.

**What to change:** nothing. A row changed by something vex never sees still shows up at the once-a-minute check, but no longer earlier because somebody else wrote to the same table: if you write to the database by other means, call `engine.invalidate(tables)`. To save the most, give an update the person's column in its `where`, not only the row's `id`. If you wrap `engine.invalidate`, pass both arguments on.
