---
'@niscorp/vex': patch
---

Discovery no longer tells how many rows a table has to somebody who reads only some of them.

- Before: `GET` on an endpoint listed each table the caller may read with `rowCount`, the database's estimate of the whole table, also where the policy lets them read only their own rows.
- Now: `rowCount` is left out where the policy has a row rule on that table's reads. It was optional before. A table read whole, and an endpoint with no policy, answer it as before.
- Which setup sees a difference: a page or a script that shows `rowCount` from discovery to a caller with row rules. It asks for the count with an entry of its own, which counts the rows that caller may read.
