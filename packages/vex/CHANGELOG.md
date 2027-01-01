# @niscorp/vex

## 0.7.5

### Patch Changes

- e4a0926: Older code can start on a database that newer code migrated, where the app says which migrations that may be. `migrationsAhead` on moss's runtime (`ahead` in strata's `migrate`, `status` and `planMigrations`) names them, each as `<sequence>/<n>`. Without it nothing changes: such a database is refused, `TOO_NEW` or `UNKNOWN_SEQUENCE`, as before, and so is any migration that is not named. Code that goes back applies nothing: with a migration of its own pending it is refused. A cache backend's `init` may be given the same list (`init({ ahead })`), so that the cache's table may be ahead too; a backend that ignores it works as before.

  Who is affected: nobody has to change anything. An app that wants a way back after a release with a migration reads the list from its environment and hands it over. That serves the versions released from then on: one from before can't go back this way. See moss's DOCS.md, "Going back to older code".

## 0.7.4

### Patch Changes

- dff467d: An app starts in about a third of the time: one of 334 actions, 58 pages and 20 roles went from 25 to 9 seconds, measured against a real Postgres. Its memory is the same. What is refused at a boot, a refresh and a publish is what was refused before, in the same words. No app has to change anything.
  - What moss finds of an action (that nova reads it, the layouts and the components it names) is kept with it once nothing in it can change. It was found again at every check of what is in force. An action that holds something that can still change (a class instance, a function, a getter) is read each time as before.
  - The components the actions name are put together once, and not once for every shell and page.
  - The closure audit reads the steps of an action and not its layout, which opens nothing. The report's `perRole[].issues` are the same.
  - Each role's actions and functions are resolved once for the check of function grants, and not once for each combination of roles.
  - vex's `seedCache` compiles a mapping that several entries share once, and those entries share the result.
  - charter reads a glob once for all the ids, and the namespaces of a long list in one pass.
  - vex's DOCS say when to open the pool with `jit=off`: Postgres can spend seconds compiling a read that takes milliseconds.

  Two things an app can notice:
  - **The boot log has fewer lines.** Where a role reads a view over tables it is not granted, that is one line for the role and the view, which names every such table, and so where the view has none of the row rules the role reads its tables under. It was a line for each table. `verifyApp`'s `said` has the same lines. This concerns only somebody who reads those lines by their exact text.
  - **One long computation does not by itself end the build of a shell**, where the limit is more than a second. The limit (`runtime.endpointTimeoutMs`, 30 seconds unless set) ran on while the process itself computed, so a slow start could end with "the shell of nobody was not built within 30000ms". One stretch of computing now counts as a second at most. A build that waits for something that never comes is given up after the same time as before in a process that is otherwise idle, and later in one that is kept busy.

## 0.7.3

### Patch Changes

- 5e34ff0: Discovery no longer tells how many rows a table has to somebody who reads only some of them.
  - Before: `GET` on an endpoint listed each table the caller may read with `rowCount`, the database's estimate of the whole table, also where the policy lets them read only their own rows.
  - Now: `rowCount` is left out where the policy has a row rule on that table's reads. It was optional before. A table read whole, and an endpoint with no policy, answer it as before.
  - Which setup sees a difference: a page or a script that shows `rowCount` from discovery to a caller with row rules. It asks for the count with an entry of its own, which counts the rows that caller may read.

## 0.7.2

### Patch Changes

- daaa17b: A read that very many people follow no longer stops the process once a minute.
  - Before: everybody following a reactive read was asked again, once per `rows.ttlMs`, in one go. With 600 people on one process that was half a second in which nothing else was answered, each minute, and more with more people.
  - Now: of the followers due at one moment, of whichever reads, a hundred are asked at once, as before, and the others a few at a time, within half of `ttlMs`. So with very many followers, a list that moves with the day or the hour can reach some of them up to half a minute later than others.
  - The same goes for a role somebody lost: a read left open stops answering for it at the next time its follower is asked. That was within `ttlMs`, and is within one and a half where very many follow. A request made anew is refused at once, as before.

## 0.7.1

### Patch Changes

- 681a46d: A read straight after a write shows what the write's triggers wrote to other tables.
  - Before: a table a trigger wrote (a count on `coupons` kept by a trigger on `coupon_uses`) was read again only when the database's word on the write arrived, a moment after the write answered. A read in the same process straight after the write could get the old row; an app worked around it with a no-op write to that table.
  - Now: vex reads each trigger body when the engine reads the database and takes the table right after each `INSERT INTO`, `UPDATE`, `DELETE FROM`, `MERGE INTO` and `TRUNCATE`, with the write it makes there (an insert whose statement upserts may update too, a merge may do all three); in turn it takes what those tables' triggers for those writes write. A write has all of them read again before it answers, so an app's no-op writes after triggers vex can read can go. A table a body only looks at is not read again.
  - A trigger vex cannot read (not plain plpgsql, or it runs text as SQL, opens a `DO` block, uses `COPY` or `CREATE`, or names a function, procedure or view outside `pg_catalog`) adds nothing: what it writes shows when the database tells of it, as before, so keep any no-op write after it. Where the adapter has a change feed, the engine names its table once with `console.warn`.
  - moss hands the engine what a feature's own write wrote: the database's word on it reads nothing a second time, and a followed read the write's rows cannot touch is not read again, as for the app's own writes.

## 0.7.0

### Minor Changes

- c9e42a4: BREAKING — approved by moccadroid (owner), 2026-12-18: vex needs Postgres 13 or later; an app runs `installChangeTriggers` after its migrations (moss's `nisc migrate` does), awaits `engine.rows.stop()` before closing a PGlite, and a hand-built `QueryEngine` adds `tablesRead` and `changes`.

  ### vex: an open read is read again when the database says its table was written, not every minute
  - Before: every open `refresh: 'reactive'` read was read from the database again once a minute, whatever was written, so that a write vex never saw would show up within a minute. A screen left open cost one query a minute for each read on it, all day: an idle app with a phone and a tablet open sent about 22 a minute, and not one of them changed a screen.
  - Now: the database says which tables each committed transaction wrote, and only the open reads of those tables are read again. `installChangeTriggers(pool, schema?)` (new) puts statement triggers (`vex_changed_insert`, `_update`, `_delete`, `_truncate`) on every table of the schema; a statement that wrote rows, and any `TRUNCATE`, sends `pg_notify('vex_changes', …)` naming the table and the transaction, and one that matched no row sends nothing. Seeing the rows makes Postgres keep a copy of what each statement wrote. The engine listens on one connection of its pool from its first followed read on. Whatever wrote the rows shows at once: a vex mutation and what its triggers, cascades, rewrite rules and column defaults wrote, raw SQL, another process, an edit by hand. Each vex write answers its transaction's id (`WriteResult.transaction`, from `pg_current_xact_id()` in its `RETURNING`), so the engine's own writes are still weighed row by row, and a write that cannot change a read does not read it again. Once a minute vex still asks who is following a read (the scope and the policy of now) and moves it to the new day or the new roles as before; that costs a query only where it gives another statement. Where the database is not heard (a table without the triggers or with one turned off, a pool without `listen`, a pooler in transaction mode, which takes `LISTEN` and passes nothing on, or a lost link), vex reads Postgres's own write counts (`pg_stat_user_tables`) for the followed tables once a minute in one query, and reads again the reads of a table whose count moved: a change made outside the engine shows within about a minute, as before. It says so with `console.warn` once each time it stops being heard. Behind a pooler that takes LISTEN and passes nothing on, that costs a connection and up to 5 s of waiting each minute, as the link is tried again. A notification sent round the link shows it carries them: when it opens, and after 10 minutes with nothing heard (`rows.changes.probeMs`). When a lost link is back, every open read is read once. `createPgPool` and `createPglitePool` can listen (`PgPool.listen`, new). What it costs: a copy of the rows each statement wrote, and one notification per table per transaction that wrote rows. Commits that notify pass Postgres's notification queue one at a time: some 13,000–15,000 a second measured on a local disk, about one per disk flush on network storage. The engine keeps one connection of its pool from its first followed read until `engine.rows.stop()`. An idle server with screens open sends nothing but that 10-minute check: 144 statements a day. `engine.changes.watch(tables, { changed, hearing })` and `engine.changes.heard()` (new) hand the same word to a host's own state: `changed` names the watched tables each committed transaction wrote, whoever wrote them, this engine included, and `hearing` says whether the database tells this process of every one of them (moss's sessions, generation pointer and identities, and tide's driver, use it). `engine.tablesRead(query)` (new) names the tables a read's answer comes from, a view's own included. `rows.stats()` adds `recheckedUnread` (re-checks answered from kept rows, with no read) and `ruledOut` (followed reads a write could not have changed, not read again). While `hearing` is false, a watched table's write reaches `changed` only where a followed read reads it and its count of writes moved; a lost link opened again says so with `hearing(true)` alone. `ago(span)` (new) is a scope value, "now minus `span` milliseconds, at the moment the rows are read": `engine.execute(request, { scope: { scanFrom: ago(SCAN_MS) } })`, read as `{ gt: ['scans.scanned_at', { $scope: 'scanFrom' }] }`. `span` is a whole number of milliseconds above 0, or the read is refused with a `TypeError` that names the scope value. Where it bounds a `gt` or `gte` on a `timestamptz` column of one of the read's own `from` tables, in the filter's top-level `and` or as the whole filter, in a read with no `aggregate`, `groupBy` or `distinct`, a followed read is fetched again on a write or when its oldest row leaves the window (the smallest value of the column, plus `span`, plus 1 ms), and not at each minute; callers whose other scope values are the same share it, and vex fetches the column under `vex_window_<n>` and takes it off the rows. Anywhere else (an `or`, an `exists`, `lt` or `lte`, a join condition, a row rule, the key bound a second time, a column that is not `timestamptz`, an aggregate, `groupBy` or `distinct`) it is bound as the moment now − `span` when the scope is given, and the read is fetched again at each re-check, as with a time the app computes itself. A mapping and a write get the moment, an ISO string; `scopeAt(scope, at)` (new) turns each `ago` value of a scope into its moment. A phone screen that lists recent previews and scans this way costs one query when one of them leaves its window, where a moment the app computed cost two a minute.
  - You are affected if: a view's answer moves with the database's clock (`now()`, `current_date`): it changes with no write at all, and used to show up within a minute; now it shows when the screen is opened again. If you close a PGlite after `engine.rows.stop()`, which now returns a promise: await it first, since a PGlite closed while a query is still out blocks the process. Also: a column default, a row security policy, an operator or cast, or a trigger's `WHEN` that writes other rows of the same table a vex write wrote waits for the next write that reaches the read. A write made with triggers off (`session_replication_role = replica`: logical replication applying, `pg_restore --disable-triggers`) is not told. An object typed as a whole `QueryEngine` built by hand, a fake in a test for one: the type check says it is missing `tablesRead` and `changes`, and a `LiveRowsStats` of its own is missing `recheckedUnread` and `ruledOut`.
  - What to do: vex now needs Postgres 13 or later: each write asks `pg_current_xact_id()`. Run `installChangeTriggers(pool)` after your own migrations; under moss, `npx nisc migrate` does it. For a clock view, read the day from `$scope` (`{ $scope: 'today' }`) instead of `now()` or `current_date` in the view, and for a recent stretch of time pass `ago(span)` in place of a moment the app computes. A fake `QueryEngine` adds `tablesRead: () => []` and `changes: { watch: () => () => {}, heard: () => undefined }`, and its `rows.stats()` answers `recheckedUnread: 0, ruledOut: 0` beside the rest.

## 0.6.5

### Patch Changes

- af26270: A shell nobody is connected to sleeps. Within two minutes of the last connection its live reads stop asking. Before, each was asked again every minute, and after every write, until the shell was dropped after `shellIdleMs` (30 minutes by default). Whoever comes back waits until the reads have been asked again and sees what is true now in the first frame, with what they had typed and opened still there. Where a read is refused, as it is once the session they left with has ended, the shell is built anew. The same goes for a page drawn by the server, and for `shells.deliver`.

  vex: `onFollow` in `ExecuteOptions` and `VexLive` is called where a read will keep answering, before its first answer is returned.

  **What to change:** nothing, unless app code uses the session of somebody who has left: it finds `session.shell` as it was when the shell fell asleep, and a live read it opened over `session.wire` pauses with the others. `shells.deliver` wakes it. A test that plays somebody with the app open for longer than a minute has to connect them: `session.attach({ send: () => undefined, close: () => undefined })`.

- d4ebdf9: A save through `createPgPool` (`@niscorp/vex/pg`) can no longer be lost after a database timeout. When a transaction failed and its `ROLLBACK` failed too (both do where the database stops answering and the pool has a `query_timeout`), the connection went back to the pool with its transaction still open. The next save ran inside it, was answered as saved, and never was. Such a connection is now closed, and the error told is the first one, not the rollback's.

  A connection lost in the middle of a transaction fails that transaction. Before, it ended the process where the app did not listen for `error` on each client itself.

  **What to change:** nothing.

- 0b35eaa: A write no longer asks every followed read of its table again, only the ones it can have changed. A read with a condition `column = value`, its own or a row rule, is left alone by a write whose rows all have another value there, before it and after it. One person's save in a table that has everybody's rows used to ask everybody's open screens again.

  Where a write may change other rows than its own, every read of the table is asked as before: a foreign key passes the write on, the table has partitions, children or rewrite rules, a trigger writes, names a function or view of yours or is not plain plpgsql, or the read goes through a view. The introspection now asks Postgres for this (`DatabaseSchema.effects`). An adapter of your own that does not answer it keeps today's behaviour.

  `engine.invalidate` takes the writes as a second argument, and `WriteResult` has `before`: what is known of the rows as they stood before the write.

  **What to change:** nothing. A row changed by something vex never sees still shows up at the once-a-minute check, but no longer earlier because somebody else wrote to the same table: if you write to the database by other means, call `engine.invalidate(tables)`. To save the most, give an update the person's column in its `where`, not only the row's `id`. If you wrap `engine.invalidate`, pass both arguments on.

## 0.6.4

### Patch Changes

- a5cec09: A query can answer how near each row is to what a `semantic` filter asks for: `compute: { nearness: { similarity: 'photo.embedding' } }` is the cosine similarity to the text of the one `semantic` filter on that column. With it an app can show only the rows close to the best match, which a fixed `minScore` cannot say. It also works inside an aggregate (`max: { similarity: … }`), and Loom's query editor knows it.

  An aggregate without `groupBy` (`count`, `max`) now works with a `semantic` filter. Before, Postgres refused it, because vex added its nearest-first order.

  The default nearest-first order always uses the text of the query's own `semantic` filter. Before, where a `$context` and a `$scope` text had the same key name, and the `$scope` one stood in an `exists`, a `case` or a subquery, rows were ordered by that other text.

  **What to change:** nothing. An app that handles every case of the `ComputeExpression` type gets one more. The vex grammar goes from 0 to 1 with nothing to rewrite: a server still on an older version refuses documents saved by this one.

## 0.6.3

### Patch Changes

- 711d653: ### vex, moss: a screen left open follows the clock
  - Before: an open `refresh: 'reactive'` read kept the scope it was opened with. A list of today's lessons still showed yesterday's after midnight, and a role taken away went on answering, until the screen was opened again.
  - Now: once a minute an open read is made again with the scope and the policy of that moment (under moss: what the app's `scope` seam answers, and the roles of who is reading). The screen gets an answer only if it is another one. It can be a minute late; a role that changed in a row without `invalidateIdentity` or `invalidateTag` can be `sessionRevalidateMs` (a minute) later still. A read that is now refused, or whose scope cannot be answered, delivers nothing more until a later minute answers; what is on the screen stays there.
  - You are affected if: an entry with `refresh: 'reactive'` reads a value that follows the clock (`{ $scope: 'today' }` in its `dsl`, `$.scope.today` or `$.scope.time` in its `mapping`) or one that can change for a person (a tenant, a role). Two kinds of screen then need a change:
    1. **An empty day means today, beside something picked from that day.** The list moves to the new day at midnight, and what was picked is still of the day before, so a booking can pair the two. To find them: look at each action that calls such an entry for a day kept empty (`day: ''`) or sent only when somebody chose one, and for an id kept in the same data. To fix: have the read return its day, keep it with the pick (`picked: { id, day }`), and use that day from then on: send it as `$context`, show it, write with it.
    2. **Input kept where a live read writes.** An answer replaces everything at the endpoint's `target`, so what somebody was typing there is gone. A write by anybody could already do this; now the clock can too. To find them: for each endpoint that calls a reactive entry, search the action for a `model:`, or a step that writes (`set`, `toggle`, `push`, `pop`, `removeAt`, `move`, `increment`, `decrement`, `clear`, `reset`), whose path is its `target` or below it. To fix: keep the input beside the target, under a key of its own, and fill it once in the call's `onSuccess`, which a later answer does not run. Or make the entry `refresh: 'snapshot'` where the form should start from one answer.
  - What it costs: an app with an `identity` seam is asked `identity.resolve` about once a minute for each signed-in person with an open reactive screen, where an idle screen asked nothing before. An entry that binds a time as fine as `now` costs one query a minute for each open screen; `today` is shared by everybody on it.
  - Moss logs it when an open read could not be kept up to date, because its reader lost the role, `scope` or `identity.resolve` threw, the database did not answer or the mapping failed: `[moss/reads] an open read could not be kept up to date entry="…" code="…"`, the same line at most once an hour. The error's text is left out. Nothing to do, unless something watches the log and reacts to any new line.
  - Also: a host that calls `engine.execute` with `onChange` itself passes `callerNow` to have this; without it, scope and policy stay as they were. `engine.rows.stop()` now ends every follow, where it only cleared the timers.

  Three more repairs in how an open read is kept, with nothing for an app to change:
  - Somebody who opened a read while a write landed could stay on the rows from before it until the next write. They are told at once.
  - An answer whose delivery threw was never delivered again. It is delivered at the next refetch, at most a minute later.
  - `engine.rows.stop()` while a re-check was on its way let it go on reading for ever.

## 0.6.2

### Patch Changes

- 8db454e: Docs only. tide's `DOCS.md` has a recipe for a write that owes a notification: the write and an owed row in one vex batch, a signal after the commit and at every start, and a serial reflex that sends what is still owed. moss's "Reacting to writes" says which writes it does not hear: one made through `executeAs`, one that went around the app's entries, and one whose process stops right after the commit. vex's "The write observer" says whose writes `mutations.onWrite` hears: those of the handler it is given to, and no others. nisc's `REVIEW.md` counts three more things: a write through `executeAs` whose answer is not read, a status change whose `where` does not name the old status, and a job that reads a list with a fallback to an empty one.

## 0.6.1

### Patch Changes

- 48d3f78: A mutation's column value may no longer be a `$scope` value naming a key the policy binds (a key a `set` or `match` rule names, such as `userId` or a tenant's id): `owner_id: { $scope: 'userId' }` would stand in for the `set` rule that should write that column. vex refuses such a write with `invalid_dsl` before anything runs, and exports `identityValueMisfits(def, keys)` and `scopeKeysOf(behaviors)` to say which; moss refuses such an entry at boot, publish and refresh (the manifest check `'identity'`), counting `userId` whether or not a rule names it. A `where` may still compare with such a key, and any other `$scope` value (`now`) is written as before. vex DOCS now say plainly what the charter guarantees: who a row belongs to is the charter's in every column a rule names, whatever the entry wrote there, while a column no rule names is the entry's to write, from context too, so a column that records an owner or a tenant must be named by a `set` rule. moss DOCS list the check; nisc's AGENTS.md says both.

## 0.6.0

### Minor Changes

- 5dbcc9e: A mutation's column value may now be `{ $scope: "key" }`, as a filter's value already could: an entry stamps the server's moment with `archived_at: { $scope: 'now' }`, from a `now` the host puts in scope per request (under moss, the app's `scope` seam), instead of a time the client sends in context or a function written only to stamp it. Every statement of a batch binds the same value; a host that supplies none gets `missing_scope` and nothing is written. A `$scope` value gets past the policy no more than a `$context` value does: a `set` column is written by the engine over it, and a `match` column written on an update must be one the rule allows. A constant `$context` or `$scope` value written into a `json` column of an `insertEach` now binds as JSON text, as it does in an `insert`; before, node-postgres sent an array as a Postgres array literal, which the column refused, or, for an empty array, stored as an empty object. vex DOCS has a new "The server's time" section; nisc's AGENTS.md says to stamp a write's moment this way.

## 0.5.1

### Patch Changes

- 74f5f55: A Postgres view can now be read as an entity, read only, where it is listed by name: vex's `config.views` (and `adapter.introspect({ views })`), and moss's `defineApp({ views })`. A listed view has its columns and `view: { reads, outside? }`: the tables under it, and what else it uses that vex does not follow; every write to it is refused; a reactive read of it is answered again when a table under it is written; and in moss it is `<view>.read` in the charter's `data` universe and nothing else. The boot refuses a listed name that is not a view, and a listed view that uses anything but the tables vex reads and Postgres's own functions (a table of another schema or of Postgres's catalog, a materialized view, a sequence, a function the app wrote or an extension's); `viewExtensions` (vex config, `defineApp`) lists the extensions whose functions a view may use; it says where a role is granted a view over a table it is not granted, or over a table it reads under row rules the view has none of. `nisc migrate` reads the listed views, so dropping one is a removal, and refuses a run that leaves one the boot could not read; vex exports that check as `viewMisfits(views, schema)`. With no views listed, introspection, the universe and the schema fingerprint are exactly what they were.

## 0.5.0

### Minor Changes

- 4c6300e: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless an app's discovery endpoint has an engine created with `scope` and a handler with no policy of its own (Express without `getPolicy`, Hono without `getPolicy`, or `handleDiscovery` called directly) and relied on that endpoint listing tables and entries the engine's policy refuses to run.

  Discovery now lists each table and entry under the policy it runs under. Tables and read entries go by the handler's (or the request's) policy when there is one, otherwise the engine's. A write entry goes by `mutations.policy`, the policy its write runs under, when the handler has `mutations`. `QueryEngine` gains an optional read-only `scopePolicy`, the policy given to `createQueryEngine`.

- b1e314e: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless an app relied on `session.answerIntent` replaying an entry that declares a `reach` with more rows than `/api/vex` answers the same person; such a replay now answers fewer rows or `scope_denied`.

  `engine.execute` can serve a replayed entry at the `reach` it declares: pass `policyForReach`, as the handler takes it. Without it the run is as before, with one warning per entry. moss's `session.answerIntent` passes it, so a replay of an entry that declares a reach answers what `/api/vex` answers the same person: fewer rows, or `scope_denied` for roles with no such reach.

- b2b2d8d: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless an app merges hand-written policies with `mergeScopePolicies` and relied on a `public` entity being refused, or on `{ write: [...], update: [] }` merging to an `update` with no rule.

  `mergeScopePolicies` now reads each entity as the phases it grants. A `public` entity grants all four phases with no rule, where it was dropped and so refused. A `write` list is added to insert, update and delete, where it was dropped: `{ write: [tenant], update: [] }` merges to `update: [tenant]` (narrower than before, and as narrow as the policy itself), and a `write`-only entity gains its three write phases. Policies made by `createScopePolicy` merge exactly as before.

- f995714: BREAKING — approved by moccadroid (owner), 2026-11-22: an app whose update writes a column a `match` rule pins (handing a row over, e.g. setting `owner_id` under an `owner_id = me` rule) sets `mutations: { …, checkMovedRows: false }` to keep today's behaviour.

  An update can no longer move a row out of the caller's own update rules: when it writes a column a `match` rule pins (say `project_id` under `match: 'project_id', in: 'projectIds'`) to a value that rule does not allow, it is refused with 400 `scope_denied` naming the rule and the column, and nothing is written. An insert's `onConflict … set` that would move the existing row out does not move it and answers `[]` for it, not 400. A setup that hands rows over this way (setting `owner_id` under an `owner_id = me` rule) keeps today's behaviour with `mutations: { …, checkMovedRows: false }`.

- a002748: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless an app relied on a table joined to itself being filtered on one copy only, or on a semantic `$scope` text sent by the client; the server supplies that value, or the request is refused with `missing_scope`.

  A table joined to itself now gets its row rules on both copies, a semantic `$scope` text comes from the server, and discovery leaves out entries whose `exists` reads a table the caller cannot read. Tables, subqueries and columns with capitals or reserved names can be read and written, and the query agent's tools accept `null` for an argument the model leaves out.

- 2233113: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless a host wraps a built-in cache by spreading it and overriding `set` to watch writes: the "last used" stamps go through the `touch` the wrapper inherits and do not reach that `set`.

  The "last used" stamp a replay writes now writes `lastUsedAt` alone, through a new optional `CacheBackend.touch(key, lastUsedAt)`, wherever the cache the engine is given has `touch`. There, a `PATCH` (unprotect) or a reseed that lands between a replay's read and its stamp is kept, and a tiered cache stamps L1 and L2 without copying L1's entry over L2. The memory, Postgres and tiered caches implement `touch`; a backend without it is stamped through `set` with the whole entry, as before, and keeps the race. moss's entry cache has no `touch`, so every moss app keeps stamping through `set`.

- 04f5821: BREAKING — approved by moccadroid (owner), 2026-11-22: nothing unless an app sends `null` as an `upsert` key on a table whose key column the database fills (a default or an identity column) and relied on that writing nothing and answering 200 `[]`. Such a request now inserts a row, or, for a caller whose policy grants update but not insert, answers 400 `scope_denied` as an absent key does.

  An `upsert` whose key is `null` now inserts a row where the database makes the key: the introspected key column has a default (such as `gen_random_uuid()` or a sequence) or is an identity column, and the entry does not write the key itself in `columns` or `insert`. Before, it ran an update of no row and answered 200 `[]`. Anywhere else a `null` key answers as before. Introspection now gives an identity column a `defaultValue` (`GENERATED ALWAYS AS IDENTITY` or `GENERATED BY DEFAULT AS IDENTITY`), where it had none.

### Patch Changes

- 8b4d6cd: A write can now be told to answer only the rows the caller's read rules show: `mutations: { …, answerReadableRows: true }` on the handler and on the Hono and Express adapters, and `answerReadableRows: true` in moss's runtime for its `/api/vex` surfaces. It is off by default, and with it off a write runs and answers exactly as before.
- be6e7af: The handler's log line for an unexpected error no longer prints the error object, which under PGlite carries the statement's bound values (the caller's scope among them). It prints the error's code, message and stack, and the SQL text where the driver's error carries it.
- d8dc7d9: An unlocked endpoint can now refuse fingerprint management: `manageFingerprints: false` on the handler and the Hono and Express adapters answers `PATCH` and `DELETE` with 403 `locked`. It stays on by default, as before, and an adapter mounting an unlocked endpoint with it on logs one warning as it starts.
- df44b8e: DESIGN.md's first design decision states the rule without the history of the defect it replaced.

  An `exists` inside a `case` inside an aggregate (`sum`, `avg`, `min`, `max`) compiles, with the caller's row rules inside it, as it already did inside `compute`. Before, the query was refused with "An `exists` filter was not resolved".

  The Express adapter takes `getPolicy(req)`, `getPolicyForReach(req, reach)` and `onExecute`, as the Hono adapter does. An entry that declares a reach is served there; before, it answered 500 on Express. Without these options the adapter behaves as before.

  A request whose `intent` or `fingerprint` is `null` is read as one without that key, by `engine.execute` and by the adapters; before, it was refused as `invalid_request`. The exported schemas are unchanged.

  `createPostgresAdapter` takes `qualifyTables: true`: with it, reads and mutations name every table with the adapter's `schema` (`FROM "app".tasks`), so an app need not set `search_path`. `introspect()` then reports that name as `namespace` on the `DatabaseSchema`, a new optional field left out of the schema fingerprint. Without the option nothing changes.

- Updated dependencies [48138de]
- Updated dependencies [da3037e]
- Updated dependencies [e957628]
- Updated dependencies [c30562a]
- Updated dependencies [efd2368]
- Updated dependencies [ca26810]
- Updated dependencies [800a541]
- Updated dependencies [9c5367b]
- Updated dependencies [322f241]
- Updated dependencies [a41edf9]
- Updated dependencies [eb4ffb9]
- Updated dependencies [ae647e8]
- Updated dependencies [2effb54]
- Updated dependencies [bd996ea]
- Updated dependencies [180787b]
- Updated dependencies [d53910e]
- Updated dependencies [276f457]
- Updated dependencies [413afbd]
- Updated dependencies [1f6d37d]
- Updated dependencies [d77baf9]
- Updated dependencies [3f92c52]
- Updated dependencies [841c010]
- Updated dependencies [d93170b]
- Updated dependencies [61b15e4]
- Updated dependencies [7e8f6d4]
- Updated dependencies [5c52ef5]
- Updated dependencies [66eb934]
  - @niscorp/cortex@0.2.0
  - @niscorp/prism@0.4.0
  - @niscorp/strata@0.2.0

## 0.4.5

### Patch Changes

- 637d412: **A vex read returns stamped JSON columns upgraded.** A JSON column whose values carry the grammar stamp they were written at in another JSON column of the row can now be named once on the engine, with a strata upgrader beside it: `createQueryEngine({ upgrader: await createUpgrader(grammars, { transform: evaluate }), upgradedColumns: { answers: { plan: { stamp: 'grammar', kind: 'acme.answers/plan' } } } })`. A kind can also be read from the row: `kind: { grammar: 'acme.notes', column: 'kind' }`. Every read that returns the column (a replay, a generated read, a reactive read's every answer, `engine.test`) hands its mapping and its caller the value upgraded, with the stamp set to the stamp the upgrade gives back. A read returns the column only as one of its own fields, with its stamp (and kind) column beside it; vex refuses any other read of it when the read is compiled. A row that does not upgrade refuses the read, or, where the column says `unreadable: 'omit'` or `'null'`, is left out or has that value set to null, with a line in `meta.warnings`. New exports: `UpgradedColumnsSchema`, `UNREADABLE_MODES`, and the types `UpgradedColumn`, `UpgradedColumns`, `ColumnUpgrader`.

  **Moss takes them on the manifest.** `defineApp({ upgradedColumns })` hands them to the app's engine and to the one that answers intents, with the upgrader moss builds from nova's, Prism's and vex's grammars and the app's `grammars`. Only the app's own tables can be named. The boot is refused where a table named is a feature's, the artifactory's or the generation pointer's (their owners read them as stored), where a kind is in none of those grammars, where a column or its stamp is not a json column of the database, or where a seeded read does not compile: an app that names `upgradedColumns` has every seeded read compiled at boot and on a refresh, so a read of an upgraded column that vex refuses stops the boot rather than its first replay.

  **The rulebook** says so under "Using Vex" and in rule 19.

  **What to change:** nothing. An app or engine that names no `upgradedColumns` reads every column as stored, as before. No grammar, table, entry or cache format changes.

## 0.4.4

### Patch Changes

- d70f22c: The docs say entries are keyed by fingerprint (a minted one is replaced like a named one when the request differs), `MapToShape` takes `intent`, the mapping agent retries up to three times, and list `exists`, `optional`, `countDistinct`, `invalidate`, `rows` and the `./migrations` entry.

  **What to change:** nothing. Documentation only.

## 0.4.3

### Patch Changes

- c5f8e64: `insertEach` converts each `{ $item }` value by its column's own type, as Postgres converts an `insert`'s value. It cast through a fixed list of five types before, so Postgres refused every other column type (`column is of type … but expression is of type text`).
  - **Columns it now writes:** `time`, enums, `inet`, `interval`, arrays (an item is a JSON array) and pgvector `vector`, also when the extension lives in another schema. A vector item is a JSON array of numbers (`[0.1, 0.2]`) or the pgvector text form (`"[0.1,0.2]"`), so a list of embeddings goes in one statement.
  - **A `timestamp` (without time zone) is stored as `insert` stores it.** It was read as `timestamptz`, so with the session's time zone at Europe/Vienna, `2026-10-26T09:30:00Z` landed as 10:30; it now lands as 09:30.
  - **A fraction for an integer column is refused, as `insert` refuses it.** It was rounded: 7.5 stored 8.

  **What to change:** an app that sends fractions to an integer column through `insertEach` rounds them itself. An app whose database sessions are not on UTC and that wrote a zoned value into a `timestamp` column through `insertEach` has shifted rows from before; new rows are not shifted.

## 0.4.2

### Patch Changes

- 2a6f8d6: An insert's `onConflict.set` is held to every `match` rule of the update phase, one on a column of the conflict target included: each becomes a WHERE on the DO UPDATE half, so a conflict with a row the caller may not update writes nothing and returns no row.

  Before, a `match` on a conflict-target column was left out, on the reasoning that the insert pins that column from scope. Where the policy's insert phase does not pin it — no insert rule for that column, or two merged roles of which one may insert anywhere — an entry that takes that column's value from the caller let them overwrite, and read back, a row their update rule excludes.

- 915efe6: `@niscorp/vex/pg` exports `createPgPool(pool, parsers?)`, which shapes a node-postgres `pg.Pool` as the `PgPool` the Postgres adapter and cache take, with a `transaction` that checks one client out of the pool and runs `BEGIN`/`COMMIT` (`ROLLBACK` when the callback throws) on it — what the cache's `init()`, batch mutations and per-read statement timeouts need. It also exports `RAW_DATE_PARSERS`, the same constant as `@niscorp/vex/pglite`'s. `pg` is now listed as an optional peer.

## 0.4.1

### Patch Changes

- 6680ad6: `createQueryDsl` hands the query agent the schema and the DSL spec as compact text instead of JSON: an entity per line with its relations and indexes, and the DSL as types that keep every description, property and allowed value. On a 15-entity CRM schema the fixed part of each call drops from about 36,000 characters to about 13,000. On 19 queries a screen builder asked for, the agent answered all 19, with the same row counts as before, at 44% of the cost and a median of 3.5 s per query instead of 5.1 s. The query it writes is still validated against the full DSL schema.
- 6680ad6: A shape can declare a field as a Prism expression over the row's stored fields, and `createShapeMapper` computes it with no model call.

  `[{ close_date: '', close_date_display: { $date: { value: { $ref: '$.close_date' }, format: 'MMM D' } } }]`: `createQueryDsl` asks the query for the stored fields a declared field reads, and `createShapeMapper` computes the declared field with Prism, so the stored value beside it is never overwritten; a mapping a model wrote overwrote it about a quarter of the time. `normalizeShape` keeps a declared field whole, so two formats are two cache entries.

  A flat shape whose fields the first row carries, each plain one of the kind its example shows, is mapped with no model call, as rows that fit the shape exactly were; rows with more columns than the shape names are now mapped the same way rather than by the agent. Any other shape — nested, a field the rows lack, a value of another kind — goes to the mapping agent, whose mapping is run on the rows before it is used: one that fails there is written again, the agent told why, up to three attempts in all. The agent is told the rows already answer the request (filtered, sorted, limited) and keeps every row, in order.

- 1c78d6d: The engine hands `mapToShape` the request's intent, and `createShapeMapper` gives it to the mapping agent.

  `MapToShape` is `(rows, shape, intent?)`: the engine passes the intent a query was asked in, so the mapping can give a value the form the request named (money as `$1.2M`, a date as `Apr 6`). Before, the mapper saw the rows and the shape alone, whose placeholders say nothing of a form. `createShapeMapper` passes it to prism's `mappingAgent` as its `notes`. A mapper that takes two arguments keeps working.

## 0.4.0

### Minor Changes

- 4068f98: Vex keeps what an entry it writes was written from, and says who asks when it looks one up. **Breaking.**

  BREAKING — approved by moccadroid, 2026-10-14: a `mapToShape` an app writes answers `config`, the Prism config its `ir` was compiled from, beside `ir` and `transformed`. `createShapeMapper` does.
  - **A query vex writes keeps its mapping's Prism config** (`mapping`, on the entry), beside the compiled form. A compiled form can neither be read back as a config nor upgraded when Prism changes.
  - **The Postgres cache's table gets a `mapping` column**, in a new migration, `nisc.vex.cache/2`. A deployment that runs its migrations before it boots runs that one first.
  - **`CacheBackend.get(key, scope?)`**: the two lookups that replay an entry hand the cache the scope of whoever asks, so a cache can answer an entry to some callers and not to others. A backend that takes no scope works as before.
  - **`@niscorp/vex/migrations`** exports `VEX_SEQUENCE`, one stored kind, `nisc.vex/entry` (an entry as written, its `mapping` a `nisc.prism/config`), and `VEX_SCHEMAS`.

## 0.3.1

### Patch Changes

- f62ee50: `applyScope` is marked deprecated, and DESIGN.md describes the scope functions as they are.

  The engine checks access with `checkScope` and places row rules with `scopeResolved`, after resolution. `applyScope` stayed as an exported function that runs the access check and returns the query as it came, while DESIGN.md still described it as merging the row filters into the query. It now carries `@deprecated` with that sentence, and the Scope section of DESIGN.md describes `checkScope` and `scopeResolved`.

  No behaviour changed.

  **What to change:** nothing has to. A caller of `applyScope` gets the same check from `checkScope(entities, policy)`. A caller that relied on `applyScope` to filter rows was not being filtered: it goes through the engine, or calls `scopeResolved` on the resolved query.

- b4d24e9: DOCS.md and DESIGN.md state twenty facts about the API that were written only in source comments.

  Among them: the adapter's `exclude` option and `statementTimeouts: false` on a pool; what `scopeBindings` returns; that a composite foreign key is one relation joined on every pair; that a behavior's `write` rules apply to every write verb; when an `upsert` inserts; that nothing in vex calls `sweepCache`; what the Postgres and tiered caches hand `onError`; that `signal` and `onChange` only work together; what the hono adapter does when `getPolicy` returns `undefined` and when no policy covers a write; and what an adapter's `limitReads` and `validateEntry` return.

  No behaviour changed.

  **What to change:** nothing.

- bf6496f: A read with more than one parameterised subquery compiles, and each subquery binds its own values.

  A subquery was compiled apart from its parent, so its parameters were numbered from `$1` again while its values were appended to the parent's list. One parameterised subquery in first place worked. Two of them, or a parameter of the parent ahead of one, produced a statement Postgres refuses (`bind message supplies 2 parameters, but prepared statement requires 1`). A scope rule on a table inside a subquery is such a parameter, so two subqueries over scoped tables were refused as well.

  A subquery now compiles into its parent's parameter list, as an `exists` already did. A read that compiled before compiles to the same SQL.

  **What to change:** nothing. A read that was rewritten to avoid two parameterised subqueries (conditional sums over one source, say) can be written with the subqueries again; it does not have to be.

## 0.3.0

### Minor Changes

- f834f3f: `evaluate` checks a config object once and only evaluates it after that; `prismTransform` is gone. **Breaking.**

  BREAKING — approved by moccadroid, 2026-10-09: replace `prismTransform` with `evaluate` (`transform: evaluate`), and pass limits as `{ limits: … }`.

  Prism had three ways to run a config, and the one a host was told to hand to its seam (`prismTransform`) was the one that reported worst, while the hosts on a hot path each wrapped `evaluate`, which checked the config on every call. There are two now, with one job each.

  **`evaluate(config, source, options?)`** — for a config a program holds.
  - The first time it is handed a config object it checks it and keeps its tree; the second time it prepares the tree as `compile` would; from then on a call only evaluates. Four fields picked and renamed, the same config object again: 3.5 µs before, 0.4 µs now. A nested choice on two fields: 18 µs before, 0.7 µs now. A config that is a new object on every call costs what it did.
  - It is kept **by the object**: a config changed in place after its first call is not read again. Hand over a new object.
  - Both arguments are `unknown`, so it is what a host's transform seam takes: `createTide({ transform: evaluate })`, `createUpgrader(grammars, { transform: evaluate })`.
  - The third argument is `{ limits?, check? }`. Limits were the third argument themselves: `evaluate(config, source, { maxSteps: 100 })` is now `evaluate(config, source, { limits: { maxSteps: 100 } })`.
  - `check: 'always'` is for writing a config, for tests and for tools: nothing is kept, the config is checked on every call, and the source must be plain JSON (a source holding `undefined`, a function, a `Date` or a non-finite number is refused with `E_TYPE`).
  - An invalid config is a `PrismError` (`E_SCHEMA`) naming the part that is wrong, however deep the config. `prismTransform` threw zod's own error, and a `RangeError` for a config nested far past the limit.

  `evaluateSafe` takes the same arguments.

  **`compile` and `execute`** — for a config that is stored. Unchanged.

  **`prismTransform` is removed**, from `@niscorp/prism` and from `@niscorp/prism/migrations`. What it added over `evaluate` was a check that the source is plain JSON; that check is now `check: 'always'`, and a seam's source is taken as it is.

  **moss, nova, vex, loom, nisc, create-nisc and the cli move with it.** Each has Prism as a peer or a dependency, or has one of those that do, and a Prism at 0.3 is outside the range their last versions accept: an app takes them together. Nothing in vex, loom or the cli changed beyond that range.

  moss's shell and nova's `$prism` binding called `evaluate` on every use and so paid the check each time: an endpoint's request and response under moss, and a `$prism` value on each draw and for each row of a list, are 8 to 45 times faster for the configs measured. tide's and strata's documentation name `evaluate` where they named `prismTransform`.

  **What to change**
  - `import { prismTransform } from '@niscorp/prism'` or `'@niscorp/prism/migrations'` → `import { evaluate } from '@niscorp/prism'`, and `transform: prismTransform` → `transform: evaluate`. Every app made by `create-nisc` has this in `src/dev/strata.ts`; the app's typecheck and `npm run strata` both stop on that line until it is changed.
  - A third argument of limits becomes `{ limits: … }`.
  - A wrapper that parsed the config before calling `evaluate` (`evaluate(ConfigSchema.parse(config), …)`) makes a new object on every call and so is checked on every call: hand `evaluate` the config itself.
  - Code that changes a config object in place and evaluates it again must hand over a new object, or pass `{ check: 'always' }`.
  - A host that relied on `prismTransform` refusing a source that is not plain JSON checks it itself, or passes `{ check: 'always' }`.

### Patch Changes

- Updated dependencies [023bcf9]
- Updated dependencies [1db6df4]
- Updated dependencies [6d098e4]
- Updated dependencies [8b4d97e]
- Updated dependencies [f834f3f]
- Updated dependencies [b084e30]
- Updated dependencies [663d724]
- Updated dependencies [6512d91]
- Updated dependencies [7d682b9]
- Updated dependencies [d2e9d22]
- Updated dependencies [e0e8abc]
- Updated dependencies [7fe1135]
  - @niscorp/prism@0.3.0

## 0.2.3

### Patch Changes

- 1e5ad2d: An insert requires every key its `values` bind, whatever `onConflict.set` puts in the same column.

  An `insert` or `insertEach` may set the same column in `values` and in `onConflict.set`. Vex read the two by column name, so where they put different things in a column it saw only what `onConflict.set` put there. A `$context` key that `values` used for that column, and that nothing else in the statement used, was not in the entry's derived signature and was not required. A call that left it out was not refused. The statement ran with that parameter unbound, and a new row was written with NULL in the column — or, where the column is NOT NULL, the database's own error came back in place of vex's. DOCS.md says a write never executes with holes; now this one does not.

  ```ts
  { op: 'insert', table: 'people',
    values: { email: { $context: 'email' }, name: { $context: 'name' } },
    onConflict: { target: ['email'], set: { name: { $context: 'newName' } } } }
  ```

  - A call without `name` is refused before any SQL runs: 400 `missing_context`, `Mutation is missing context: name.` (was 200, and a row with `name` NULL).
  - Discovery, `collectMutationContext` and the refusal's `details.expected` list both `name` and `newName` (listed `newName` only). `requiredContextKeys` returns both.
  - The same where `onConflict.set` puts a literal or a `$lookup` in the column rather than another key, and for the keys a `$lookup` in `values` binds.

  An entry that puts different things in one column in the two places has its signature read `values` first, then `onConflict.set`. Its keys can come in another order than before, and a key used in both is listed with the column and type of its place in `values`.

  Nothing else moves. An entry whose `values` and `onConflict.set` share no column, or put the same thing in every column they share (the create-or-fetch touch, `set: { email: { $context: 'email' } }`), lists and requires what it did, in the same order. `update`, `delete` and `mutationEffect` are unchanged.

  **What to change:** nothing, unless an entry sets a column in `values` from a `$context` key, sets the same column in `onConflict.set` from anything else, and some caller leaves that key out. That call wrote a NULL and is now answered 400. Send the key — `null` to write NULL on purpose; only an absent key is refused — or, if the column was never meant to be set on insert, take it out of `values`.

- 2011951: A mutation batch can use what an earlier statement wrote: `{ $returned: 'table.column' }`.

  A batch ran in one transaction but no statement could see another's result. A row whose id the database generates could not be referenced by the rows written after it in the same batch.

  A later statement of a batch can now read a column of the one row an earlier statement wrote:

  ```ts
  [
    { op: 'insert', table: 'orders', values: { note: { $context: 'note' } } },
    {
      op: 'insertEach',
      table: 'order_lines',
      items: { $context: 'lines' },
      values: { order_id: { $returned: 'orders.id' }, sku: { $item: 'sku' } },
    },
  ];
  ```

  The reference names the earlier statement — an insert, update, upsert or delete — by the table it writes. It goes in any value position (`values`, `set`, `onConflict.set`, an `upsert`'s `columns` and `insert`), and not in a `where`, a `$lookup`, or an `insertEach`'s `items`. It is for keys: the value passes through the driver, and a timestamp read back that way keeps milliseconds only.

  The statement it names must write exactly one row. When it wrote none (its WHERE matched nothing, or the scope boundary kept the row back) or several, the batch fails with `execution_error` and nothing is written. `lintMutation` — so `seedCache` — refuses a reference that no earlier statement can answer, that two earlier statements could answer, that names an `insertEach`, or that names an `insert` whose `onConflict` has no `set`. Scope is unchanged: each statement is scoped on its own, as before.

  Every existing entry, request and reply behaves as it did. `MutationValue` gains one union member, `ReturnedRef`.

  **What to change:** nothing. To use it, upgrade every process that reads the cache first: a vex older than this one deletes a stored entry whose grammar it does not know, as it does for any form added since it was built.

- 2c57a38: Under `require`, an engine error on a read keeps its HTTP status.

  The CommonJS build gives each entry point its own copy of `VexError`, and the HTTP handler recognised an engine's error by `instanceof`. With the engine from `require('@niscorp/vex')` and the endpoint from `require('@niscorp/vex/hono')` or `require('@niscorp/vex/express')`, every error the engine threw on a read was therefore answered as an unexpected one: 500, without its `details`, and with a `[vex] unhandled error` line in the log. The ESM build has one copy of the class and answered as DOCS.md says. Now both do:
  - an unknown fingerprint is 404 `cache_miss` (was 500);
  - a protected entry asked to change is 409 `fingerprint_protected` (was 500);
  - `locked`, `agent_failed`, `unsatisfiable`, `scope_denied`, `invalid_dsl` and an `execution_error` thrown by the engine are 400, with `details` where the error has them (were 500, without);
  - `missing_scope` is still 500, and its reply no longer names the scope keys the host left out — they go to the log, as they always did under ESM.

  The same was true of an app that loads vex in both formats at once, and of moss loaded with `require` (its `/api/…/vex` endpoints). Writes were never affected: the handler runs them itself.

  The engine has the same check for a generation hook's `unsatisfiable`. With the hook from `require('@niscorp/vex/agent')` it never matched, so nothing was negative-cached and the model was asked again on every repeat of a request it had already called impossible. The refusal is cached now, for `unsatisfiableTtlMs` (five minutes unless set), as it is under ESM.

  Vex now recognises its own errors by a mark every copy of the class carries. Nothing is added to the exports, and nothing an error prints or serializes changes. An app's own `err instanceof VexError` is as it was: it holds for an error the engine throws, and under `require` it still does not hold for one made in `@niscorp/vex/agent` — read `err.code` there (DOCS.md, "Error handling").

  **What to change:** nothing in an ESM app, and nothing in a CommonJS app that calls `handleQuery` from `@niscorp/vex` itself. A CommonJS app that had come to depend on those 500s now sees the documented status: a client that reads 500 as "unknown fingerprint", a retry or an alert on 5xx, a log search for `[vex] unhandled error`.

- 2d20daf: The Hono adapter answers a body that is not JSON with 400 `invalid_request`, not 500.

  `POST`, `PATCH` and `DELETE` parsed the body unguarded, so a parse failure threw out of the route: text, a multipart or urlencoded form, truncated JSON, or no body at all was answered `500 Internal Server Error` in plain text, with the `SyntaxError` on the server's log — a server fault for what is the request's mistake, and the one failure on this surface without the `{ error, message }` shape. It is now `400 { "error": "invalid_request", "message": "Body must be JSON" }`, on a locked endpoint as well. A moss app's vex surfaces (`/api/vex`, `/api/<resource>/vex`) are this adapter, so they answer the same.

  Nothing else moves. Every request that was answered before is answered the same, byte for byte: JSON of the wrong shape keeps its own 400; JSON sent as `text/plain` or with no content type is still read (the content type is never looked at); `getScope` still runs before the body is read; `onExecute` hears nothing for a body that was never a request, as before. The body is still read through hono's own `c.req.json()`, so a middleware that read it first shares hono's cache with the adapter exactly as before, on every hono 4. Only the parse failing is caught — a body that cannot be read at all, or a stream that broke, still throws. The Express adapter was not affected: it is handed `req.body` and already answered 400.

  **What to change:** nothing, unless something of yours was built on the 500. A host's own `onError` (or a middleware reading `c.error`) no longer sees a `SyntaxError` for these requests — the response is the 400 above, not the one the handler made. A client that retried on 5xx stops retrying them. A nova endpoint aimed at a vex url with no `request` declared now fails with `@error.status` 400 and the message `Body must be JSON`, where it had 500 and `HTTP 500`.

- b711c38: The reply says when the engine's own limit may have cut a list.

  A list query that states no `limit` is given `defaultLimit` (100), and a generated one asking for more than `maxLimit` is clamped. Either way the reply carried the rows and nothing else: a list of 100 looked like a list that had 100 things in it.

  When the `LIMIT` a query ran with was the engine's number — the default, or the maximum — and exactly that many rows came back for a list, `meta.warnings` now carries one line saying the list may have been cut and which number did it. For a request that named a fingerprint the same line is written once per fingerprint with `console.warn`, because a host that hands callers `result` without `meta` would show it to no one.

  It says "may": no extra row is fetched to find out, so a list of exactly that many rows gets the line too. A list that ended on a `limit` its author stated gets none, and neither does a single-row answer. No `result` changes, and no query reads a different number of rows.

  **What to change:** nothing. If the line appears for one of your entries, state the `limit` that list should have.

- 3d8518c: `mutationMisfits(def, schema)`: why a stored write does not fit a schema, without running it.

  Every write passes two column gates before it runs: its table, the columns it writes, its WHERE, its `$lookup`s and its conflict target must be the schema's, and so must a column it reads from an earlier statement (`$returned`). Those gates could only be met by running the write.

  `mutationMisfits` asks them and runs nothing: one sentence for each refusal, none when the write fits. An upsert is asked as both statements it can become. Scope is not applied — what a policy stamps or bounds is checked where the principal is known.

  **What to change:** nothing.

- b711c38: A seeded entry runs with the `limit` its author wrote, past `maxLimit`.

  `maxLimit` (1000 by default) clamped every query, including one a developer wrote and seeded: a seeded entry that stated a larger `limit` ran with `maxLimit` in its place, and the reply did not say so.

  `maxLimit` now clamps only a query nobody reviewed — one generated for a request. An entry seeded with `seedCache` runs with the `limit` it states. Which kind an entry is comes from the stored row and not from the request: protected, with no request hash. That is what `seedCache` writes, and what a host writes when it stores an entry through the cache backend itself; no request can produce it. A generated entry stays clamped when it is replayed, when it is stored under a name the caller chose, and when it is protected afterwards. `engine.compile` takes a bare query and clamps as before; `engine.test` still runs with a limit of 5.

  One edge: a generated entry that was protected and is then seeded with the identical definition keeps its request hash, because `seedCache` leaves a row that already matches alone. It stays clamped, and its reply says so, until it is unprotected or deleted and seeded again.

  **This changes what an existing app receives in one setup:** a read entry the host stored itself — seeded, or written protected through the cache backend — whose `limit` is above the engine's `maxLimit` returned `maxLimit` rows and now returns up to its stated `limit`. Nothing changes for an entry that states no limit, one that states `maxLimit` or less, a generated query, or a mutation.

  **What to change:** nothing, if the larger answer is what the entry was written for. To keep the clamp on seeded entries, set `config.capAuthored: true` on the engine (under moss: `runtime.vexConfig: { capAuthored: true }`).

- 1903342: An upsert's signature lists the key its `columns` bind, also for a column its `insert` sets too.

  An `upsert` may set the same column in `columns` and in `insert`: the first is written when it updates, the second when it creates. Its derived signature read the two merged by column name, so where they used different `$context` keys only the one in `insert` was listed. The key the update binds was missing from discovery and from `collectMutationContext` — and from `details.expected` of the very `missing_context` refusal that named it. What an upsert requires was right all along, on both branches; only the listing was short.

  ```ts
  { op: 'upsert', table: 'people', key: 'id',
    columns: { name: { $context: 'name' } },
    insert: { name: { $context: 'firstName' } } }
  ```

  - The signature lists `name` beside `firstName` (listed `firstName` only). `firstName` is still marked `insert only`.
  - Where both halves use the same key for the column, that key is no longer marked `insert only`: the update binds it too.

  Nothing else moves. An upsert whose `columns` and `insert` share no column is listed as it was, and no write runs, is refused or lands differently. Inside, the signature, the required keys and the `$returned` check now read what a statement sets through one function.

  **What to change:** nothing.

## 0.2.2

### Patch Changes

- 008b5e8: README and DOCS corrections. The exported `Query` type requires `dir` on a `sort` entry; in hand-written JSON it may be left out and reads as `asc`. `compile` and `test` work with no model, not with no database: both need the introspected schema, and `test` runs the query. The "N counts in one row" example compiles but throws at execute (`08P01`) under a policy that row-scopes two of its tables, because each such subquery binds its own `$scope` param; under such a policy, read each count on its own. No code changed.

  **What to change:** nothing.

## 0.2.1

### Patch Changes

- fe30458: Every package exports its `package.json`, so an app can say which version of a package it runs by reading it from the package:

  ```ts
  import prism from '@niscorp/prism/package.json' with { type: 'json' };
  prism.version; // the version that is installed, not the range that asked for it
  ```

  Until now the `exports` map hid it, and the only way to the version was a path into `node_modules`. `check:packages` installs the tarballs and reads every package's version this way.

  **What to change:** nothing. An app that read a version by path can read it by name.

- 1e6d55d: A pool's `query` and `transaction` are called on the pool, and a transaction's `query` on the transaction — never taken off the object first. A driver's own object has them as methods that need their receiver, and taken off they failed inside the driver, on a property nothing in nisc names:
  - **strata** — `migrate` and `upgradeStore` over a `PGlite` threw `Cannot read properties of undefined (reading '_checkReady')`; `status` and `readLedger` did too, once a ledger existed. A pool whose `transaction` hands a checked-out `pg` client through as the transaction failed in `migrate` the same way.
  - **moss** — `createTideStore` took `query` off the transaction. Over a pool that hands its client through, every transaction of the store failed inside the driver, and tide recorded the run as deferred: nothing threw, and the effect never ran.
  - **vex** — `createPostgresAdapter` with a read limit set (`limitReads`) threw on a pool whose `transaction` is a method.

  A `PGlite` now works as a pool as it is, and so does a `pg` wrapper that passes its client through. A pool built from closures (`createPglitePool`, a wrapper that builds its own `query`) behaves as before.

  **What to change:** nothing.

- 5c70059: Vex hashes without `node:crypto`, so `@niscorp/vex` and `@niscorp/vex/pglite` build for a browser as they are.

  Every identity vex computes — `computeRequestHash`, `computeSchemaFingerprint`, the policy key behind the negative cache, a minted `fp_…`, and the row and answer hashes of a reactive read — is a SHA-256, and it came from `createHash` in `node:crypto`. A page has no such module, so a bundler refused the package (`"createHash" is not exported by "__vite-browser-external"`), and every app that runs vex over PGlite in the browser pointed its bundler's `crypto` at a shim of its own.

  The hash is now vex's own (`src/utils/sha256.ts`): synchronous, self-contained, and the same digests as node's byte for byte. Nothing stored moves — a cache row's `request_hash` and `schema_fingerprint`, a `neg:` key and a fingerprint computed at build time by Node all still match what a page computes. The exported functions keep their signatures. It costs about three times node's own hash: 0.003 ms for a request identity, about 0.6 ms per 100 KB of rows.

  **What to change:** nothing. An app that aliased `crypto` (or `node:crypto`) to a shim for vex can delete the alias, the shim and the dependency behind it.

## 0.2.0

### Minor Changes

- f1cec45: A Prism config that validates no longer names an op Prism does not have. `validate` accepted `{ card: { $fetch: … } }` and `{ $eval: "…" }`: the plain-object branch refused only the names of ops that exist, so any other `$` key passed as a template key. Such a config could be stored — an endpoint request, a vex mapping, a strata migration — and then failed every time it was evaluated (`E_NODE_SHAPE`, "Unsupported node shape").

  A key that starts with `$` is now an op's name and nothing else. The template branch refuses every `$` key — the rule the evaluator already held — so `validate` reports it with the key and where it is (`card.$fetch: Not a Prism op. A key that starts with "$" names an op; data with such a key goes in $const.`), and `evaluate` and `compile` fail with `E_SCHEMA` before anything runs. An op's name used as a template key keeps its own message. `E_NODE_SHAPE` is left for a tree that never went through the schema: an IR handed to `execute`. Adding an op no longer takes a key away from templates.
  - **prism** — the change, and a grammar narrowing: `nisc.prism` 2, a marker with no document step (a key that never evaluated has nothing to be rewritten to). `$` keys that are data are untouched: a `$const` payload, `$with` names, `$renameKeys` and `$fromEntries` keys. The JSON Schema's template key pattern is `^(?!\$)` instead of a list of every op.
  - **nova, vex, moss, loom, cli, nisc** — no change of their own. They depend on prism and are released with it, so the set installs together; the configs they hand to prism (endpoint `request` and `response`, `$prism` bindings, vex mappings) are held to the same rule.
  - **create-nisc** — the templates' sources are recorded at `nisc.prism` 2.

  **What to change:** in a config with a `$`-prefixed key that is not a Prism op, remove the key — or put the object in `$const` if it is literal data. An app that keeps a `strata.lock.json` runs `pnpm strata upgrade`, then `pnpm strata verify`; there is nothing to edit unless it has such a config. Everything else: nothing.

  BREAKING — approved by moccadroid, 2026-10-04: a config with a `$`-prefixed key that is not a Prism op no longer validates, compiles or evaluates — also where evaluation never reached the key (an untaken `$case` branch, a short-circuited `$or`, a `$map` body over an empty array), which used to work. A vex seed mapping with one fails when it is seeded, at boot, instead of on each replay. Code that matched `E_NODE_SHAPE` from `evaluate` gets `E_SCHEMA`. The `@niscorp` packages that depend on prism move with it, so an app moves them together (`@niscorp/nisc` 0.3.0).

### Patch Changes

- Updated dependencies [f1cec45]
  - @niscorp/prism@0.2.0

## 0.1.1

### Patch Changes

- 45d6731: `DELETE` on an unlocked fingerprint endpoint refuses a protected mutation entry with 409 `fingerprint_protected`, as it already did a protected read. A seeded write could be evicted by anyone who could reach the endpoint. A locked endpoint (every endpoint moss serves) was never affected.
