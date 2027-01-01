---
'@niscorp/strata': patch
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

Older code can start on a database that newer code migrated, where the app says which migrations that may be. `migrationsAhead` on moss's runtime (`ahead` in strata's `migrate`, `status` and `planMigrations`) names them, each as `<sequence>/<n>`. Without it nothing changes: such a database is refused, `TOO_NEW` or `UNKNOWN_SEQUENCE`, as before, and so is any migration that is not named.

Who is affected: nobody has to change anything. An app that wants a way back after a release with a migration reads the list from its environment and hands it over; see moss's DOCS.md, "Going back to older code".
