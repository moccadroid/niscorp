---
'@niscorp/vex': patch
---

A save through `createPgPool` (`@niscorp/vex/pg`) can no longer be lost after a database timeout. When a transaction failed and its `ROLLBACK` failed too (both do where the database stops answering and the pool has a `query_timeout`), the connection went back to the pool with its transaction still open. The next save ran inside it, was answered as saved, and never was. Such a connection is now closed, and the error told is the first one, not the rollback's.

A connection lost in the middle of a transaction fails that transaction. Before, it ended the process where the app did not listen for `error` on each client itself.

**What to change:** nothing.
