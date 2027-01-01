# @niscorp/strata

Versions for nisc. Every document an app writes — a screen, a query, a
transform — carries a **stamp**: how far along each grammar its writer was.
Read by newer code, it is upgraded through the migrations in between; read by
older code, it is refused (`TOO_NEW`), never guessed at. See
[Documents](#documents).

The tables those documents live in follow the same rules. A **sequence** is an
append-only list of migrations owned by one thing — a grammar's documents, a
package's tables, an app's tables. For tables, strata applies what is pending
**once**, records it in a **ledger**, and refuses a database whose history no
longer matches the code.

```bash
pnpm add @niscorp/strata zod
```

```ts
import { defineSequence } from '@niscorp/strata';
import { migrate } from '@niscorp/strata/postgres';

export const appSequence = defineSequence({
  id: 'acme.app',
  migrations: [
    { description: 'People', steps: [{ kind: 'sql', sql: 'CREATE TABLE people (id text PRIMARY KEY, name text NOT NULL)' }] },
    { description: 'People can be archived', steps: [{ kind: 'sql', sql: 'ALTER TABLE people ADD COLUMN archived_at timestamptz' }] },
  ],
});

await migrate(pool, [appSequence]);            // applies what is pending, records it
await migrate(pool, [appSequence], { mode: 'verify' }); // refuses if anything is pending
```

Under moss you rarely call it: `nisc migrate` runs every owner's sequence —
moss's own tables, the sessions table, the vex cache, the app's — in one
ledgered run, and the server checks them at boot.

## The rules

- **A migration's number is its position.** A sequence's version is its length.
  Nobody bumps a number; you append.
- **An applied migration is history.** Its steps are checksummed into the
  ledger; change them and every database that ran it refuses to boot
  (`EDITED`). Append a new migration instead. Descriptions, `dependsOn` and
  full-line `--` comments are not part of the checksum — rewording is not
  editing. A line that begins with `--`, after any spaces, is left out even inside a string
  literal or a dollar-quoted body, so an edit to such a line is not caught:
  keep text like that off the start of a line, or in a migration of its own.
- **One statement per step.** A driver that prepares statements (PGlite, `pg`
  with parameters) refuses a string carrying several. For a DDL file, use
  `sqlSteps(ddl)` — never split on every `;`: a comment containing one is cut
  in two and its tail becomes SQL (lyceum's schema would have failed at boot).
  `sqlSteps` is not a SQL parser: a `;` that ends a line inside a string, a
  function body, a `/* */` comment or a trailing `--` comment cuts there too,
  and two statements on one line, or a `;` followed by a trailing comment, stay
  one step. Write those as their own steps.
- **A run reads before it writes.** The ledger is read first; a database with
  nothing pending, run without `guard` or `dryRun`, is answered from that read
  — no lock, no DDL, no transaction — so an app whose database role cannot
  change tables can still check them.
- **A run is one transaction** under an advisory lock. A step throws, nothing
  from the run happened — Postgres DDL is transactional. Two processes migrating
  at once serialize; the second finds the work done. A statement Postgres will
  not run inside a transaction (`CREATE INDEX CONCURRENTLY`) always
  fails its run with `STEP_FAILED` ("cannot run inside a transaction block"):
  write it without `CONCURRENTLY`, or run it outside strata.
- **A run sets its own timeouts**, for its transaction only: a statement
  timeout (1 hour) that also bounds the wait for another run, then a lock
  timeout (10 s) so a step queued behind a busy table gives up instead of
  queueing every later query on that table behind it. A step that times out
  fails the run like any other (`STEP_FAILED`); nothing is retried.
- **A database migrated by newer code is refused** (`TOO_NEW`), never guessed at.
  The one way past it is to name, in `ahead`, each migration of the newer code
  (`"acme.app/7"`) this code was tried on: a rollback. One that is not named is
  still refused, and a migration this code knows is compared as ever. They are
  excused by name: their checksum is not looked at, as this code has none to
  compare it with. Nothing is applied on top of one (`TOO_NEW`).
- **A sequence that has run stays in the code.** Given `complete: true`, a
  ledger sequence nobody names is refused (`UNKNOWN_SEQUENCE`) — a renamed
  sequence would otherwise run its first migration again. To remove a
  sequence's tables, append a migration that drops them. One app per database
  schema: two apps sharing a schema share one ledger.
- **Sequence ids are namespaced**: `nisc.vex.cache`, `nisc.moss`, `acme.app`.
  An id is lowercase, in at least two dot-separated parts (`<owner>.<name>`),
  each a letter followed by letters, digits or hyphens.
  Order across sequences is the order you pass them, bent only by `dependsOn`
  (`"nisc.moss/1"`) — deterministic, the same every time.

## API

**`@niscorp/strata`** — pure, storage-blind.

| | |
|---|---|
| `defineSequence(seq)` | Type-checks a sequence where it is written. |
| `prepare(sequences)` | Parses (Zod, at the boundary), numbers and checksums. Throws `INVALID_SEQUENCE`. Two sequences with the same id are refused the same way. |
| `planMigrations(prepared, ledger, { complete, ahead })` | Pure: what is pending, in order, and every problem (`EDITED`, `TOO_NEW`, `UNKNOWN_DEPENDENCY`, `CYCLE`, and with `complete` `UNKNOWN_SEQUENCE`). Returns `{ applied, pending, problems }`; `applied` is, per sequence given, how many of its migrations the ledger records. `UNKNOWN_DEPENDENCY` is a `dependsOn` naming a migration that no sequence given provides and the ledger does not record. |
| `refuseProblems(plan)` | Throws a plan's problems as one `StrataError`: its `code` is the first problem's, its `details` list them all. Returns when the plan has none. `migrate` refuses a plan this way. |
| `checksumOf(migration)` | SHA-256 over the steps (WebCrypto — Node ≥ 22 and every browser). |
| `sqlSteps(ddl)` | A DDL file as one step per statement, for a file where every statement ends its line with `;`. Cuts at each line that ends in `;`, full-line `--` comments excepted. Not a SQL parser. |
| `SequenceSchema`, `MigrationSchema`, `StepSchema` | The grammar, as Zod. |
| `StrataError` | `code` + a sentence + `details`. |

**`@niscorp/strata/postgres`**

| | |
|---|---|
| `migrate(pool, sequences, { mode, complete, ahead, guard, dryRun, lockTimeoutMs, statementTimeoutMs, table, schema })` | The run. `mode: 'apply'` (default) or `'verify'` — which only reads: it needs `SELECT` on the ledger and nothing else, not even `transaction`. Returns `{ applied, plan }`. `lockTimeoutMs` (default 10 000) and `statementTimeoutMs` (default 3 600 000) hold for the run's transaction only. `guard(tx, { applied })` is asked inside the run, after the last pending step — when nothing was pending too, with `applied` empty: every sentence it returns refuses the run (`DOES_NOT_FIT`), and nothing was applied. `dryRun` does all of it, guard included, then rolls it back — the report says what would be applied, and it takes the locks a real run takes. `applied` is what this run applied, in order; `plan` is the plan it acted on, so `plan.applied` holds each sequence's position before the run. `'verify'` refuses with `PENDING` when anything is pending, and a step that throws refuses the run with `STEP_FAILED`. |
| `status(pool, sequences, { complete, ahead, table, schema })` | The plan, read-only — creates nothing, not even the ledger. |
| `readLedger(pool, options)` | The ledger's rows; empty for a database never migrated. |
| `ledgerDdl(options)` | The ledger table's DDL — the one statement strata runs outside a ledger. |

The pool is structural — `{ query, transaction }`, the shape vex's PGlite pool
and a wrapped `pg` pool already have. A pool without `transaction` is refused
(`NO_TRANSACTION`) when it has something to apply, or a `guard` or `dryRun`:
a run must land whole or not at all. `query` and
`transaction` are called on the object that has them, so a driver's own object
whose methods reach for `this` — a PGlite, a `pg` client handed through as the
transaction — works as it is.

The ledger defaults to `strata_ledger` in the connection's schema, beside the
app's tables; `table` and `schema` move it.

Because a check only reads, the database can enforce who changes tables: the
app connects as a role that may not, and the step that migrates connects as
one that may. The app's role needs `USAGE` on the schema, `SELECT` on the
ledger, and its rights on the tables the migrating role creates (`ALTER DEFAULT
PRIVILEGES FOR ROLE <migrator> IN SCHEMA <schema> GRANT … TO <app role>`). The
migrating step is given its own connection string — on Railway, a pre-deploy
command such as `DATABASE_URL=$MIGRATION_DATABASE_URL pnpm exec nisc migrate`.
A run that has to apply something as the app's role is refused by Postgres
("permission denied for schema").

The wait for another run is bounded by the statement timeout: the run clears
any `lock_timeout` the pool set before it takes the lock. A timeout during that
wait is Postgres's own error, not `STEP_FAILED`; nothing was applied.

## Adopting a database from before strata

Packages used to converge their tables on every boot with
`CREATE … IF NOT EXISTS` + `ADD COLUMN IF NOT EXISTS`. Each package's migration
1 is that DDL, verbatim — so it **is** the adoption: run once over any earlier
shape of the tables it lands the current one, keeps the rows, and is recorded
so it never runs again. From then on changes are plain appended migrations.

## Documents

A **grammar** sequence owns document kinds instead of tables. It declares its
kinds and where other documents nest inside them (its **embeddings**), and its
migrations are **document steps** — a transform over one document of one kind.
A kind's name in `documents` is lowercase — a letter, then letters, digits or
hyphens — and everywhere else the kind is written `<sequence id>/<name>`
(`nisc.nova/layout`).

```ts
export const NOVA_SEQUENCE = {
  id: 'nisc.nova',
  documents: {
    action: { embeds: { layout: 'nisc.nova/layout', 'endpoints.*.request': 'nisc.prism/config' } },
    layout: { embeds: { children: 'nisc.nova/layout', 'children[]': 'nisc.nova/layout', then: 'nisc.nova/layout' } },
  },
  migrations: [],
};

// An app's kit: Button's `label` prop is now `text` — one flat node at a time.
// `documents` is what says this sequence is a grammar; the kit has no kinds of
// its own (it rewrites nova's layouts), so it declares none.
export const kit = {
  id: 'acme.kit',
  documents: {},
  migrations: [{ description: 'Button: label → text', steps: [{ kind: 'document', at: 'nisc.nova/layout', transform: renameLabelPrismConfig }] }],
};

const upgrader = await createUpgrader([NOVA_SEQUENCE, PRISM_SEQUENCE, kit], { transform: prismEvaluate });
const { document, stamp, applied } = upgrader.upgrade(storedAction, { kind: 'nisc.nova/action', stamp: row.grammar });
```

- **A document carries a stamp** — `{ "nisc.nova": 3, "acme.kit": 1 }`, how far
  along each grammar its writer was — and is upgraded where it is read. Grammars
  are never recorded in a ledger: documents travel (an add-on built on older
  code submits older documents), so their version travels with them. One
  sequence owns tables or documents, never both. `migrate` refuses a grammar
  sequence (`WRONG_OWNER`).
- **A grammar declares `documents`**, from its first release — `{}` if it has
  no kinds of its own. That is how strata tells the two owners apart: a sequence
  is a grammar when it declares `documents` or has a document step, and anything
  else owns tables. A kit with no migrations yet, or with only empty markers,
  and no `documents` therefore reads as owning tables, and `createUpgrader`
  refuses it (`WRONG_OWNER`). Declare `documents`; do not hand it to `migrate`.
- **The walker does the recursion.** Embedding paths use `key`, `*` (every
  value of a record) and `[]` (every item of an array) — kept apart because
  nova's `children` is a lone node or an array. Every document of a step's kind
  is found at any depth and rewritten on its own, deepest first; a transform
  only ever sees one node.
- **Embedding paths have no version.** Every migration finds nested documents
  through the paths `embeds` declares now, whatever the document's stamp. A
  migration that renames the key a kind is embedded under (`children` →
  `items`) therefore keeps the old path in `embeds` beside the new one
  (`{ 'children[]': …, 'items[]': … }`), for good: with the new path alone, the
  nested documents of a document written before the rename are not found, are
  not migrated, and are stamped current with their parent.
- **The transform is injected** — `(config, source) => unknown`, nova's socket.
  Under moss it is Prism's `evaluate`; a migration runs exactly like an endpoint.
  The source is `{ document, path }`.
- **No stamp** (`{}`, `null`) reads as the start of every grammar. **Ahead of
  the code** on any grammar the code was given is refused, `TOO_NEW`: the reader
  upgrades first. A stamp entry for a grammar the code was not given is neither
  ahead nor behind: it is kept on the stamp as it was, for code that has it.
- **An entry is a number of migrations.** It is read with `Number`, so digits
  in a string and `null` (none) read too. An entry for a grammar the code was
  given that reads as no number (`"v0"`) is refused, `INVALID_SEQUENCE`: read
  as current, the document would come back unmigrated and stamped current.

| | |
|---|---|
| `createUpgrader(grammars, { transform })` | `{ stamp, upgrade, locate, behind }` — the stamp a document written now carries; upgrade one; every document inside one, by kind; is a stamp behind (throws if ahead). A kind no sequence given declares is refused (`UNKNOWN_KIND`): a step's `at` or an embedding's target when the upgrader is created, the `kind` passed to `upgrade` or `locate` when it is called. |
| `upgrader.upgrade(document, { kind, stamp })` | Returns `{ document, stamp, applied }`: `stamp` is what to store with the document, `applied` the refs of the migrations that ran, in order — empty when the document was already current. |
| `upgrader.locate(document, kind)` | Given the root's kind, `{ path, kind, value }` for the root itself and every document embedded in it; `path` is the keys and indexes from the root. |
| `upgradeStore(pool, store, upgrader)` | `@niscorp/strata/postgres`. Rewrites every row of a table of documents that is behind, in one transaction; a row from newer code refuses the pass. It locks every row and reads each one's key and stamp, then reads a behind row's document by its key, one at a time: a store whose rows are all current loads no document. `store` is `{ table, schema?, column, stamp, kind, key }`: `column` and `stamp` name the jsonb columns with the document and its stamp, `kind` is the kind of every document in the store (`"nisc.nova/action"`), `key` lists the columns that identify a row. Returns `{ total, upgraded, applied, unread? }`: rows read, rows that were behind and rewritten, per migration ref the number of rows it was applied to, and — only when there are any — the rows it could not read and left as they are, each named by its key (`id="e"`): a stamp that is neither null nor a JSON object (a `text` column), an entry for a given grammar that is no number, or a key the driver does not hand back exactly as stored (a `timestamptz` with microseconds). |

## The check

**`@niscorp/strata/check`** — the gate a grammar change has to pass. Pure; the
host keeps the files.

| | |
|---|---|
| `snapshotOf(sequence, schemas)` | Each kind's JSON Schema, through the schema's own Standard JSON Schema hook (Zod ≥ 4.2, Valibot, ArkType), as the validator wrote it — keys sorted, nothing removed. `schemas` must cover exactly the grammar's kinds. |
| `compareSnapshot(recorded, current)` | `same`, `missing`, or `changed` with short diff lines (`+ properties.retry`, `- required["id"]`, `+ required["key"]`). Changed at the same version = a migration is owed. Both sides are compared without prose (the `description` keyword — a field named `description` is grammar) and in one spelling (definitions inlined unless recursive, `allOf: [{ $ref }]` as `$ref`, a union of bare types as a type list), so a reworded `.describe()` or a validator's respelling is not a change. `recorded` is the snapshot kept for the grammar's current version, `undefined` when none was kept (`missing`). |
| `snapshotText(snapshot)` | Stable file text: sorted keys. |
| `checkCorpus(upgrader, schemas, documents)` | Every captured document, upgraded from its stamp, must pass its kind's current schema. |
| `diffJson(a, b, limit)` | What differs between two JSON values, as short lines: `+ a.b` (added), `- c` (removed), `~ d: 1 → 2` (changed). At most `limit` lines, 20 by default. |

A snapshot only says *something moved*; the corpus of real documents is the
judge of whether old ones survive. nisc runs both on its own grammars in CI
(`pnpm check:grammars`; records in the repo's `strata/` directory).

## Source — `strata upgrade`

Artifacts written in an app's TypeScript are not rewritten by machine — a
codemod would have to understand every way a person writes an object. strata
works out EXACTLY what each must become, and holds the edit to it.

```ts
// the app's src/dev/strata.ts — it lists its artifacts; strata does the rest
import { runSourceUpgrade } from '@niscorp/strata/node';
process.exit(await runSourceUpgrade({ root, grammars, transform: evaluate, schemas, documents }, process.argv.slice(2)));
```

```bash
pnpm strata status --check   # the source against the installed grammars (CI)
pnpm strata upgrade          # .strata/upgrade/: expected JSON + REPORT.md (file, "look in", migrations, diff)
pnpm strata verify           # the edited source must equal it; then strata.lock.json moves
```

`strata.lock.json` (committed) is the source's stamp: each grammar's entry is
how many of its migrations the source is written at, a whole number (digits in
a string are read too); any other entry is refused (`INVALID_SEQUENCE`). `upgrade` plans from it:
artifacts a migration changes get their expected JSON and a positional diff;
the rest are recorded as untouched. `verify` passes only when every planned
artifact equals its expected JSON (key order aside) and passes its kind's
current schema in `schemas`, every untouched one is
still one no migration would change, and nothing was added or removed since
the plan — then the lock moves and the files the plan wrote go. The lock is the
source's stamp: `verify` refuses a plan made from any other ("plan again"),
whatever `plan.json` says, and compares stamps by grammar, not by the order
the grammars were given in. A migration whose result
fails the current schema stops the plan: no edit could pass. `init` records a
lock for a source that has never had one.

| | |
|---|---|
| `@niscorp/strata/upgrade` | Pure: `planSourceUpgrade`, `verifySourceUpgrade`, `renderReport`, `changedStrings`. `verifySourceUpgrade` compares JSON only; `runSourceUpgrade` checks the schemas as well. `planSourceUpgrade`'s `describe(ref)` returns the description of the migration `ref` names, for the report; it is asked for every migration between the source's stamp and the upgrader's. |
| `@niscorp/strata/node` | `runSourceUpgrade(options, argv)` — the lock, the work directory, the report, "look in" hints from the source. `sources` is the directory under `root` that is searched for the files an artifact is written in (default `src`). `workDir` (default `.strata/upgrade`) is where `upgrade` writes `plan.json`, `REPORT.md` and `expected/`; `upgrade` and `verify` remove only those files, and a directory only once it is empty, so nothing else in it is touched. In a `workDir` the host names, a `REPORT.md` is strata's only when it begins with `# strata upgrade` (a byte-order mark aside) and a `plan.json` only when it has a plan's shape: given one that is not, `upgrade` leaves it as it is and exits 1 ("Move it, or give strata a workDir of its own."), and nothing removes it. An expected file is named after the artifact's kind and id; a second id that cleans to the same name (`a/b`, `a_b`) gets `~2`. |

See [DESIGN.md](./DESIGN.md) and [the plan](../../docs/plans/versioning.md).

## `INVALID_SEQUENCE`

One code covers input strata cannot read as what it was given for; the error's
sentence says which:

| Refused | Where |
|---|---|
| a sequence that does not parse, `null` included | `prepare` |
| two sequences with one id | `prepare` |
| a ledger `table` or `schema`, or a store's table, schema or column, that is not a plain identifier | `migrate`, `status`, `readLedger`, `ledgerDdl`, `upgradeStore` |
| a store whose `key` names no column | `upgradeStore` |
| a stamp entry, for a grammar the upgrader was given, that is no number | `upgrader.upgrade`, `upgrader.behind` (`upgradeStore` names such a row in `unread` instead) |
| a `strata.lock.json` that is JSON but not a lock, or has an entry that is not a whole number of migrations | `runSourceUpgrade` |
| two artifacts with one kind and id | `planSourceUpgrade`, `runSourceUpgrade` |

A `strata.lock.json` that is not JSON at all throws the parser's own `SyntaxError`.

## License

Apache-2.0
