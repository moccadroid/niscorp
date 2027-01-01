---
'@niscorp/strata': patch
'@niscorp/moss': patch
'@niscorp/vex': patch
'@niscorp/cli': patch
'@niscorp/nisc': patch
---

Older code can start on a database that newer code migrated, where the app says which migrations that may be. `migrationsAhead` on moss's runtime (`ahead` in strata's `migrate`, `status` and `planMigrations`) names them, each as `<sequence>/<n>`. Without it nothing changes: such a database is refused, `TOO_NEW` or `UNKNOWN_SEQUENCE`, as before, and so is any migration that is not named. Code that goes back applies nothing: with a migration of its own pending it is refused. A cache backend's `init` may be given the same list (`init({ ahead })`), so that the cache's table may be ahead too; a backend that ignores it works as before.

Who is affected: nobody has to change anything. An app that wants a way back after a release with a migration reads the list from its environment and hands it over. That serves the versions released from then on: one from before can't go back this way. See moss's DOCS.md, "Going back to older code".
