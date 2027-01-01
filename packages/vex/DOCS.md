# Vex Documentation

In-depth usage guide for `@niscorp/vex`. For the high-level pitch see
[README.md](./README.md); for architecture and rationale see
[DESIGN.md](./DESIGN.md).

## Contents

- [Concepts](#concepts)
- [Installation](#installation)
- [Creating an engine](#creating-an-engine)
- [Configuration reference](#configuration-reference)
- [The request/response contract](#the-requestresponse-contract)
- [Engine methods](#engine-methods)
- [The DSL](#the-dsl)
- [Scope policies](#scope-policies)
- [Grants and behaviors](#grants-and-behaviors)
- [Views](#views)
- [Upgraded columns](#upgraded-columns)
- [Mutations](#mutations)
- [Caching](#caching)
- [Wiring the LLM agents](#wiring-the-llm-agents)
- [Framework adapters](#framework-adapters)
- [Events](#events)
- [Error handling](#error-handling)
- [Local development](#local-development)

---

## Concepts

**Request → shape, not query.** A caller sends an `intent` (optional natural
language), a `shape` (an example of the structure they want back), and a
`context` object (runtime values). They do not write SQL or even the DSL.

**The DSL is the intermediate.** Either you hand-write a DSL `Query` and call
`compile`/`test`/`execute`, or an LLM hook generates one from the request. The
DSL is validated by Zod before anything compiles it.

**Deterministic core.** Everything except DSL generation and result mapping is
pure and LLM-free: discover entities → apply scope → resolve to columns/joins →
analyze → compile to parameterized SQL → bind → execute. You can run this whole
path with no model and no network beyond the database.

**Fingerprint caching.** Every generation is cached under a **fingerprint** —
server-minted (`fp_…`, returned in `meta.cache.fingerprint`) or caller-chosen
(a name like `deals/list`). Replaying a fingerprint skips generation entirely
and re-runs only the deterministic path — so scope and context stay current
while LLM cost drops to zero. A fingerprint sent alone replays its generation;
sent with a request that differs, minted or named, it is regenerated and its
content replaced. Design and
rationale: [DESIGN.md](./DESIGN.md) **Cache v2 — fingerprints**.

**Scope is separate from context.** `context` is caller data, visible to the
agent and referenced via `{ $context: "key" }`. `scope` is server-side access
control, invisible to the agent, injected as filters via `{ $scope: "key" }`.
They are passed through different channels and must never be conflated.

**Writes are replay-only, same wire.** A mutation is a dev-authored cache
entry (`kind: 'mutation'`) invoked exactly like a read replay —
`{ fingerprint, context }` — and the entry's kind picks the pipeline. The
def never travels and no generation path exists for writes. See
[Mutations](#mutations).

**Reserved sort keys.** `sortBy` (an `entity.field`) and `sortDir` (`asc`/`desc`)
are reserved keys in `context`: the engine reads them straight into the `ORDER BY`
(the column is schema-validated) and they are never bound as parameters. The
caller's column **leads**; the query's own `sort` keys stay behind it as
tiebreakers, minus a duplicate of the chosen column. That matters for a keyset
page: an entry sorted `(name, id)` keeps `id` behind whatever the caller asks
for, so the order stays total and no row can straddle a page boundary
unreachably. An empty `sortBy` leaves the authored order alone.

**Optional conditions.** `{ optional: { key, then } }` lets a caller switch a
condition ON by supplying its key — omit it and the condition is removed from
the query before it compiles. It is *not there*, as opposed to there and
matching everything, so one entry answers "everyone", "everyone matching a
search", and "one by id" without sentinel values like `'%'`. Absent means
missing, `undefined` or `null` (`''` is a value); a condition reading several
keys names them all, and the direction of the change follows position — under
`and` supplying the key narrows, under `or` it widens. Reads only: the seed lint
refuses one inside a mutation, and the correlation inside an `exists` must hold
unconditionally. `meta.context` marks such keys `optional: true`, plus
`absent: true` on a run that did not supply them, so a caller can learn what a
fingerprint accepts without failing a request first.

---

## Installation

```bash
pnpm add @niscorp/vex @niscorp/prism @niscorp/strata zod
```

`@niscorp/prism` (mappings), `@niscorp/strata` (the cache table's ledger) and `zod` are required peers. Add the others for the paths you use:

```bash
pnpm add pg                                       # Postgres adapter + Postgres cache
pnpm add hono            # or: express            # framework adapter
pnpm add @niscorp/cortex @niscorp/signal          # reference LLM agents
```

For semantic (vector) search you need a Postgres with `pgvector` (the dev setup
uses the `pgvector/pgvector:pg16` image) and an embedding function wired onto the
engine — see [Semantic search](#semantic-search).

---

## Creating an engine

### Minimal (deterministic, no LLM)

```typescript
import pg from 'pg';
import { createQueryEngine, createPostgresAdapter } from '@niscorp/vex';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const adapter = createPostgresAdapter({ pool });

const engine = createQueryEngine({ adapter });

await engine.introspect(); // REQUIRED before compile/test/execute
```

`introspect()` discovers tables, columns, normalized types, relations, and
indexes, and caches the result plus a schema fingerprint. The engine throws
`execution_error` ("schema not loaded") if you call `compile`/`execute`/`test`
before introspecting.

With no `generateDsl` hook, `execute` serves only requests that replay a
cached fingerprint — a seeded entry or a named slot. An unknown fingerprint sent
alone throws `cache_miss`; a request that would need generation throws
`agent_failed`. `compile` and `test` work fully because you pass them a DSL
directly.

### With LLM-backed generation and mapping

```typescript
const engine = createQueryEngine({
  adapter,
  cache,                 // optional; defaults to in-memory
  scope: scopePolicy,    // optional
  onEvent: handler,      // optional
  generateDsl,           // natural language → DSL  (see "Wiring the LLM agents")
  mapToShape,            // raw rows → requested shape
});
await engine.introspect();
```

---

## Configuration reference

### `QueryEngineConfig`

```typescript
type QueryEngineConfig = {
  adapter: DatabaseAdapter;                 // required
  scope?: ScopePolicy;                      // server-side access control
  cache?: CacheBackend;                     // default: createMemoryCache()
  onEvent?: VexEventHandler;                // pipeline event stream
  generateDsl?: (request, schema, caller) => Promise<Query>;
  mapToShape?: (rows, shape, intent?) => Promise<{ ir: CompiledIr; config: unknown; transformed: JsonValue }>;
  embed?: (text, dimensions?) => Promise<number[]>;  // text→vector for semantic filters
  behaviors?: ScopeBehaviors;               // which columns a scope key is bound to (see below)
  upgradedColumns?: UpgradedColumns;        // JSON columns a read returns upgraded (see below)
  upgrader?: ColumnUpgrader;                // strata's Upgrader; required with upgradedColumns
  rows?: LiveRowsConfig;                    // the rows cache behind `refresh: 'reactive'`
  config?: {
    maxNestingDepth?: number;               // default: 2
    defaultLimit?: number;                   // default: 100
    maxLimit?: number;                        // default: 1000
    capAuthored?: boolean;                    // default: false — true holds seeded entries to maxLimit too
    rejectCartesianProducts?: boolean;       // default: true
    warnUnindexedFilters?: boolean;          // default: true
    rejectUnindexedFilters?: boolean;        // default: false
    entities?: string[];                     // whitelist for introspection
    views?: readonly string[];               // the views read as entities, read only (see Views)
    viewExtensions?: readonly string[];      // extensions whose functions a listed view may use (see Views)
    unsatisfiableTtlMs?: number;             // negative-cache TTL, default 300_000 (5 min)
    statementTimeoutMs?: number;             // how long one read may run, default 10_000 (0: unbounded)
    maxPresenceVariants?: number;            // optional-key combinations per entry before a warning, default 32
  };
};
```

- `config.entities`, when set, restricts `introspect()` to those tables.
- `config.views` names the database's views that are read as entities: see
  [Views](#views). None is read unless it is listed.
- `createPostgresAdapter({ pool, exclude })` names tables the adapter never
  reports: `introspect()` leaves them out. It is for tables the host owns that
  are not application data, such as a migration journal.
- `createPostgresAdapter({ pool, schema })` makes `introspect()` list the tables
  of that Postgres schema (`public` without it). Queries and mutations name
  their tables without a schema, so they resolve through the connection's
  `search_path`: with `schema`, set the `search_path` to that schema too, or
  reads and writes reach the tables of another schema.
- `createPostgresAdapter({ pool, schema, qualifyTables: true })` writes the
  schema's name on every table instead (`FROM "app".tasks`), in reads and in
  mutations, so the `search_path` does not matter. `introspect()` then returns
  the name as `namespace` on the `DatabaseSchema`, and the mutation compiler
  reads it there. It is not part of the schema fingerprint, so cached entries
  stay fresh when the option is turned on. Without the option, tables are named
  bare, as above: a host that points the `search_path` at a schema per tenant
  keeps doing so. With the option, `adapter.introspect({ schema: 'other' })`
  lists `other`'s tables but still names them, and reports `namespace`, with the
  adapter's own `schema`.
- `config.statementTimeoutMs` is enforced by the database (`statement_timeout`),
  set up at `introspect()`. A database that cannot enforce it (PGlite) runs
  reads unbounded and the engine warns each time `introspect()` runs. A `PgPool`
  declares such a database with `statementTimeouts: false`, as the pool from
  `createPglitePool` does. When the server's own `statement_timeout` is not
  already within the limit, a pool with `transaction` (`createPgPool`'s) runs
  each read in a transaction that sets it first; a bare `pg.Pool` runs it
  unbounded.
- `config.maxPresenceVariants` is not a limit on what runs: past it, a response
  carries a warning that the entry has compiled that many distinct
  optional-key combinations.
- **`behaviors`** is the same `ScopeBehaviors` document the host's policies are
  compiled from (see [Grants and behaviors](#grants-and-behaviors)). The engine
  reads it for one thing: which columns a scope key is bound to, so a generation
  can be told who its caller is (`GenerationCaller.bindings`). `introspect()`
  throws `execution_error` if a rule names a column the database does not have.
  `scopeBindings(behaviors, tables, scope)` returns that list for the given
  tables: one entry per table, column and key, sorted, and only for keys
  `scope` holds a value for.
- **`upgradedColumns`** and **`upgrader`**: see [Upgraded columns](#upgraded-columns).
- **`rows`** sizes the reactive rows cache — see
  [Reactive reads](#reactive-reads-refresh).
- `defaultLimit` is applied when a DSL omits `limit`. `maxLimit` clamps a larger
  `limit` on a query nobody reviewed — one generated for a request. An entry
  the host stored itself — **seeded** — runs with the `limit` it states, past
  `maxLimit`; `capAuthored: true` clamps those as well. See [Limit](#limit).
- **`embed`** turns text into a vector for `semantic` filters, at parameter-
  binding time. It's an injected provider (wire it to Signal) — *not* a database
  concern, so it lives on the engine, not the adapter (the adapter only emits the
  vector-distance SQL). Required only if your schema has vector columns you
  search over.

### `ExecuteOptions`

```typescript
type ExecuteOptions = {
  scope?: ScopeValues;        // { [key]: value } for $scope references; a value may be `ago(span)`
  entities?: string[];        // restrict generation to this entity subset for this call
  locked?: boolean;           // replay-only: unknown/changed fingerprints throw `locked` instead of generating
  scopePolicy?: ScopePolicy;  // per-request policy; overrides the engine's configured one for this call
  policyForReach?: (reach: string) => ScopePolicy | undefined | Promise<ScopePolicy | undefined>;  // the same principal's policy at a reach a replayed entry declares
  signal?: AbortSignal;       // with onChange: follow a `refresh: 'reactive'` entry until it aborts
  onChange?: (response: QueryResponse) => void;  // every later answer that differs from the last
  onFollow?: () => void;      // this read is followed: called before the first answer is returned
  callerNow?: () => CallerNow | Promise<CallerNow>;  // who is following by now; asked once per `rows.ttlMs`
};

type CallerNow = Pick<ExecuteOptions, 'scope' | 'scopePolicy' | 'policyForReach'>;
```

There is no cache mode — the request body itself expresses
replay/generate/replace semantics via its `fingerprint` field (see the
request contract below).

An engine with a policy (configured, or `options.scopePolicy` per request)
enforces it on every run. `options.scope` supplies the values its row rules
compare against; it never decides whether the policy applies. An engine with no
policy is open and needs no values; a policy with no row rules needs none
either. A statement whose `$scope` slot the caller left empty is refused with
`missing_scope` — it is never read as "everybody".

---

## The request/response contract

### Request

```typescript
type QueryRequest = {
  fingerprint?: string;                  // the cache identity (see postures below)
  intent?: string;                       // natural language (drives the agent)
  shape?: unknown;                       // example of the desired output structure
  context?: Record<string, unknown>;     // runtime values for { $context } refs; reserved `sortBy`/`sortDir` drive ORDER BY (default {})
};
```

The request is Zod-validated; `execute` throws `invalid_request` on failure.
A `fingerprint` or `intent` sent as `null` is read as left out. A `null` in
`context` is a value and stays.
It must carry a `fingerprint`, a `shape`, or both — the three postures:

1. **Explore** — `{ intent, shape, context }`: generate, cache, mint a
   fingerprint (`fp_…`, returned in `meta.cache.fingerprint`).
2. **Replay** — `{ fingerprint, context }`: serve the stored entry; never
   generates. Unknown fingerprint → `cache_miss`. Context values may vary per
   call (they are runtime data, not identity).
3. **Own a slot** — `{ fingerprint, intent, shape, context }`: hit when the
   stored request matches (intent + normalized shape + context key names),
   regenerate and REPLACE the slot when it differs
   (`meta.cache.replaced: true`) — unless the entry is `protected` → throws
   `fingerprint_protected`.

The **shape** is an example, not a schema: use empty strings, zeros, and
booleans as type markers. `[{ id: '', total: 0 }]` means "an array of objects
with a string `id` and a number `total`." A bare object means a single record.

A field can be **declared** rather than shown by example: a Prism expression over
the row's own stored fields, where `$.close_date` is the row's `close_date`.

```typescript
shape: [{ id: '', close_date: '', close_date_display: { $date: { value: { $ref: '$.close_date' }, format: 'MMM D' } } }]
// → [{ id: 'deal_085', close_date: '2026-06-08', close_date_display: 'Jun 8' }]
```

The query is written for the stored fields a declared field reads, and
`createShapeMapper` computes the declared field with Prism, never a model, so
the stored value beside it is never overwritten. A declared field is part of the
request's identity: two formats are two cache entries. A field the rows lack,
such as a form shown only by example (`close_date_display: 'Apr 6'`), is left
to the mapping agent; a field the rows already carry is copied as it is.

The shape also picks the result envelope: an **array** shape maps over the whole
row set (the mapping sees `$.result` as the rows array — a `$map`/identity); a
**non-array** shape maps the single (first) row (the mapping sees `$.result` as
that row, so a detail reads `$.result.field`). So the mapping — not Vex — owns
the output: array, single object, or scalar. On a fingerprint-only replay the
entry's STORED shape drives this — the caller sends none.

Two more roots sit beside `$.result` for the mapping to read:

| root | what it holds |
|---|---|
| `$.result` | the rows (or the single row) — what every mapping is written against |
| `$.context` | the request's own context values |
| `$.scope` | the engine-side scope values (`studioId`, `today`, `locale`, …) |

`$.scope` is what lets a mapping produce words in the **reader's** language:
a mapping is where a row becomes `"Active"`, `"Fri 14 Mar"`, `"€45"`, and words
have a language. Reading it here widens nothing a caller can reach — scope
values are injected by the host per request and are unauthorable by a request.

None of this touches the cache. Vex caches the query **plan** (`dsl` +
`prismIr`), never rows, and a compiled mapping holds the *lookup*, not the
looked-up value — so a locale-parameterised mapping shares one cache entry
across every language.

### Response

```typescript
type QueryResponse = {
  result: JsonValue;                     // the mapping's output (array / object / scalar); raw Row[] if no mapping
  meta: {
    cache: {
      hit: boolean;
      fingerprint?: string;   // the entry's identity — minted or your name
      replaced?: boolean;     // true when a named slot was regenerated + replaced
      intent?: string;        // the stored intent (descriptive only)
    };
    context: Record<string, {                      // the resolved parameter contract
      type?: 'string' | 'number' | 'boolean' | 'string[]' | 'number[]' | 'json';
      kind: 'context' | 'scope' | 'semantic';
      optional?: true;                    // supplying it switches a condition on
      absent?: true;                      // optional, and not supplied this run (so: no type)
    }>;
    timing?: { agentMs?: number; executionMs: number; mappingMs?: number };
    warnings?: string[];                  // analyzer warnings, and the line that says the
                                          // engine's own limit may have cut a list (see Limit)
    missingContext?: string[];            // present when REQUIRED keys were not supplied;
                                          // optional keys never appear here
  };
};
```

If the compiled query needs context/scope values the caller did not provide,
`execute` returns a **valid** response with an empty `result` (`[]`) and
`meta.missingContext` listing the missing keys — it does not throw. Retry with
the values filled in. (A missing **scope** value is different: it throws
`missing_scope`.) `meta.context` always describes the full parameter
contract so a caller knows what to provide.

---

## Engine methods

```typescript
type QueryEngine = {
  introspect: () => Promise<DatabaseSchema>;
  execute: (request: QueryRequest, options?: ExecuteOptions) => Promise<QueryResponse>;
  compile: (dsl: Query) => CompiledQuery;
  tablesRead: (dsl: Query) => readonly string[];
  test: (dsl: Query, scope?: ScopeValues) => Promise<TestResult>;
  getDslSchema: () => object;
  getSchema: () => DatabaseSchema | undefined;
  cache: CacheBackend;
  readonly scopePolicy?: ScopePolicy;
  invalidate: (tables: readonly string[], writes?: readonly WriteResult[]) => void;
  rows: { stats: () => LiveRowsStats; stop: () => Promise<void> };
  changes: {
    watch: (tables: readonly string[], listener: ChangeListener) => () => void;
    heard: () => boolean | undefined;
  };
};

type ChangeListener = { changed: (tables: readonly string[]) => void; hearing: (heard: boolean) => void };
```

- **`introspect()`** — discover and cache the schema + fingerprint. Call once at
  startup (and again after a schema migration).
- **`execute(request, options)`** — the full pipeline described in DESIGN.md.
- **`compile(dsl)`** — run the deterministic pipeline (clamp limit →
  discover → scope → resolve → analyze → adapter compile) and return the
  `CompiledQuery` (`{ sql, paramSlots, contextContract }`). No execution, no
  LLM. Throws `invalid_dsl` if the analyzer finds errors. Every `optional`
  condition is kept, so this is the widest form of the query.
- **`tablesRead(dsl)`** — the tables the read's answer comes from: each table
  it names, and for a [view](#views) the view and the tables under it. Throws
  where the schema was not introspected yet. A host that keeps what a read
  answered uses it to know which writes can change that.
- **`test(dsl, scope?)`** — compile with `limit` forced to 5, build synthetic
  context values, execute, and return `{ rows, warnings, errors }`. Errors are
  caught and returned in `errors` rather than thrown. Useful for validating a
  hand-written DSL against real data. Scope is never synthetic: a query whose
  policy binds `$scope` values needs them passed, or the missing-scope refusal
  comes back in `errors`.
- **`getDslSchema()`** — the DSL as a JSON Schema (draft-7). This is what you
  feed an LLM so it learns the DSL.
- **`getSchema()`** — the last introspected `DatabaseSchema`, or `undefined`.
- **`cache`** — the live `CacheBackend` for inspection or manual eviction.
- **`scopePolicy`** — the policy given to `createQueryEngine` (`scope`), absent
  when none was. A call that passes no policy of its own runs under it, and
  discovery lists under it when the handler has none.
- **`invalidate(tables, writes?)`** — these tables were written: every reactive
  read over any of them is refetched (once per burst). The vex handler calls it
  after every committed mutation, with the `writes` `executeWrites` answered, and
  then a read none of them can have changed is left alone. A host calls it with
  the tables for writes vex did not make.
- **`rows`** — the reactive rows cache: `stats()` (entries, bytes, follows,
  followers, hits, misses, evictions, oversized, refreshes, recheckedUnread,
  ruledOut) and `stop()` (ends every follow and every watch, for a host that
  outlives the engine). `refreshes` counts followed reads read again, after a
  write or at a minute's re-check that gave another statement; `recheckedUnread`
  the re-checks answered from a follow's kept rows with no read; `ruledOut` the
  followed reads a write was weighed against, could not have changed, and were
  not read again.
- **`changes`** — the database's word of what each committed transaction
  wrote, for a host's own state ([Reactive reads](#reactive-reads-refresh)).
  `watch(tables, { changed, hearing })` calls `changed` with the watched tables
  each committed transaction wrote, whoever wrote them, this engine included (a
  write to a partition or child of a watched table counts for it). `hearing` is
  told whether the database tells this process of every one of `tables`: once
  that is known (when the link is proven, or found not to be), then each time
  it changes. It is `true` only where the link is proven and every watched
  table has the trigger (`installChangeTriggers`). While it is `false`, a write
  to a watched table reaches `changed` only where a followed read reads that
  table and its count of writes moved, at the next minute's count, and not at
  once. After `false`, `true` means what was written in between is not known:
  look at everything once. A lost link opened again says so with `hearing(true)`
  alone, not with `changed`. `changed` names every watched table only when the
  database says every table may have changed, which `installChangeTriggers`
  does when it begins telling a table. With an adapter that cannot listen it is
  `false` at once. A watch starts the listening if no followed read has.
  `watch` returns what ends that watch; `rows.stop()` ends every one, and a
  watch made after it is told nothing. `heard()` is whether the link is proven:
  `undefined` until that is known, and while nothing was watched or followed.
  moss watches `sessions`, its generation pointer and the tables its identity
  loader reads, and hands `changes` to tide's driver.

  ```typescript
  const unwatch = engine.changes.watch(['orders'], {
    changed: (tables) => queue.recount(tables),
    hearing: (heard) => (heard ? queue.recountAll() : queue.pollEveryMinute()),
  });
  ```

---

## The DSL

A `Query` is a constrained JSON object. The model never produces SQL — it fills
this in, and the schema's `.describe()` annotations teach it how.

```typescript
type Query = {
  from: Source[];                                  // min 1
  fields?: FieldRef[];                             // optional with `aggregate`; "entity.field" or { field, as }
  filter?: Filter;
  compute?: Record<string, ComputeExpression>;     // alias → expression
  aggregate?: Record<string, AggregateExpression>; // alias → function
  groupBy?: string[];
  sort?: { field: string; dir: 'asc' | 'desc' }[]; // in hand-written JSON `dir` may be left out: it reads as 'asc'
  limit?: number;
  distinct?: boolean;
};

type Source   = string | { as: string; query: Query };  // entity name or subquery
type FieldRef = string | { field: string; as: string }; // bare column, or aliased output key
```

### Limit

Every query runs with a `LIMIT`. Whose number it is depends on who wrote the
query:

| The query | States no `limit` | States one |
|---|---|---|
| **seeded** — stored by the host itself | `defaultLimit` (100) | that number, whatever `maxLimit` is |
| **generated** for a request | `defaultLimit` (100) | that number, at most `maxLimit` (1000) |

`maxLimit` guards against a query nobody reviewed asking for the table. A
number a developer wrote into a seeded entry is a reviewed decision, and it is
honoured: a seeded entry that states `limit: 5000` reads up to 5000 rows. Set
`config.capAuthored: true` to hold seeded entries to `maxLimit` as well.

"Seeded" is not something a request can claim. It is read off the stored
entry: protected, and carrying no request hash. That is what `seedCache`
writes, and what a host writes when it stores an entry through the cache
backend itself (`cache.set(key, { …, protected: true })`). No request can
produce it: a generated entry always carries the hash of the request it was
born from, and protecting one afterwards does not remove it. One consequence:
a generated entry that was protected and is then seeded with the *identical*
definition keeps its hash — `seedCache` leaves a row that already matches
alone — and stays clamped, with the warning below, until it is unprotected or
deleted and seeded again.

`compile(dsl)` takes a bare query with no stored entry behind it, and clamps.
`test(dsl)` runs with a limit of 5, as it always has.

**When the engine's number may have ended a list, the reply says so.** If the
`LIMIT` was the engine's — the default a query was given, or the maximum it was
clamped to — and exactly that many rows came back for a list, `meta.warnings`
carries a line:

```
This list states no limit, so it ran with the engine's defaultLimit of 100, and exactly 100 rows came back — it may have been cut. State a `limit`.
This query asks for 5000 rows, the engine's maxLimit is 1000, and exactly 1000 came back — the list may have been cut. Raise `maxLimit` to read more.
```

It is "may": no extra row is fetched to find out, so a list of exactly that
many rows is told the same. A list that ended on a `limit` its author stated
is never told anything, and neither is a single-row answer (a shape that is
not an array). For a request that named a fingerprint the same line is also
written once per fingerprint to `console.warn` — a host that hands callers
`result` without `meta` would otherwise show it to no one. The fix is in the
entry: state the `limit` the list should have.

### Fields

Each entry is `entity.field`, or `{ field, as }` to set a distinct output key
(so three joined `name` columns can become `company` / `stage` / `owner`
without a compute). There is no `SELECT *`. `fields` is **optional** — omit it
for an aggregate-only query (e.g. a bare `COUNT(*)`); a query must have at least
one of `fields` / `aggregate`. Every entity referenced anywhere must also appear
in `from`. A table with a foreign key to itself can be listed twice and is
joined to itself along it; every path names the last copy, and scope rules
apply to both.

A query is refused when an optional key is `null`: `"limit": null` is an
error, not a missing limit. The query agent's tools read a top-level `null`
argument as left out.

```json
{ "from": ["order", "customer"],
  "fields": ["order.id", "order.total", { "field": "customer.name", "as": "customer" }] }
```

### Filters

```typescript
// Comparison — both sides are field paths, literals, or { $context }/{ $scope }
{ eq:  [a, b] }  { neq: [a, b] }
{ gt:  [a, b] }  { gte: [a, b] }
{ lt:  [a, b] }  { lte: [a, b] }

// Collection — first arg is a field path; second is an array or a ref
{ in:    ["entity.field", [v1, v2]] }
{ notIn: ["entity.field", { $context: "ids" }] }

// String pattern (% wildcard)
{ like:  ["entity.field", "%abc%"] }    // case-sensitive
{ ilike: ["entity.field", "%abc%"] }    // case-insensitive

// Null
{ isNull: "entity.field" }
{ isNotNull: "entity.field" }

// Logic ('and'/'or' require ≥ 2 conditions)
{ and: [f1, f2, ...] }
{ or:  [f1, f2, ...] }
{ not: f }

// OPTIONAL — a condition the CALLER turns on, by supplying its key(s).
// Absent, the condition is removed before the query compiles: it is not
// there, rather than there and matching everything.
{ optional: { key: "q",                  then: { ilike: ["people.name", { $context: "q" }] } } }
{ optional: { key: ["after", "afterId"], then: SEEK } }   // needs both, so it names both

// EXISTS — is there a row over there that points back at this one?
// The subquery is the same { from, filter } a query is, and NOTHING else:
// no fields, no sort, no limit. EXISTS asks whether, not what.
// The correlation is an ordinary field-to-field comparison against the
// OUTER entity — no special syntax, because a dotted string is already a
// field path.
{ exists: { from: ["task"], filter: { eq: ["task.issue_id", "issue.id"] } } }

// NOT EXISTS is `not` around it — "issues nobody has been sent to":
{ not: { exists: { from: ["task"], filter: { eq: ["task.issue_id", "issue.id"] } } } }

// Prefer this over fetching a list of ids and passing them back in a
// `notIn`. Two round trips do not scale, and the set can change between them.

// Semantic vector similarity (query MUST be a $context/$scope ref)
{ semantic: { field: "product.embedding", query: { $context: "search" }, minScore?: 0.7 } }

// Fuzzy string match (Levenshtein)
{ fuzzy: { field: "customer.name", query: { $context: "q" }, maxDistance?: 2 } }
```

There is intentionally **no** `offset` (use a cursor: `{ gt: ["entity.id",
{ $context: "cursor" }] }`) and **no** `between` (use `{ and: [{ gte }, { lte }] }`).

Wrap the cursor in an `optional` so the first page is one that sends no cursor
at all rather than one that sends a sentinel — and name **every** key the seek
reads, because a surviving clause with a missing key returns nothing, which on a
paging loop reads as the end of the list.

### Values

```typescript
"order.status"            // a field path — any string in "entity.field" form (a dot, not at either end)
"published"               // a literal string — any string without a usable dot
42, true, null            // literals
{ $context: "userId" }    // caller-provided value, from request.context
{ $scope: "accountId" }   // server-injected value, from options.scope
```

The resolver distinguishes a field path from a literal string purely by the
`entity.field` shape (a dot that is neither the first nor last character). So
`"order.status"` resolves to a column, while `"published"` is a literal value.

### Compute

Record of `alias → expression`. The alias is the output key.

```json
{
  "compute": {
    "total":       { "add": ["order.price", "order.tax"] },
    "displayName": { "coalesce": ["user.nickname", "user.name"] },
    "tier":        { "case": {
      "when": [{ "condition": { "gte": ["order.total", 100] }, "then": "premium" }],
      "else": "standard"
    } }
  }
}
```

Operators: `add`, `subtract`, `multiply`, `divide` (binary), `concat`,
`coalesce` (≥ 2 args), `case` (`when[]` of `{ condition, then }` + `else`),
`similarity` (a vector column; see [Semantic search](#semantic-search)).

### Aggregates

Record of `alias → function`. Pair with `groupBy` for grouped results; without
it the analyzer warns and you get a single aggregated row. Omit `fields` for an
aggregate-only query (a bare count):

```json
{ "from": ["order"], "aggregate": { "orders": { "count": "*" } } }
```

`sum` / `avg` / `min` / `max` take a field path **or a compute expression**, so
you can aggregate a derived value (no extra column needed):

```json
{
  "from": ["order", "stage"],
  "aggregate": { "weighted": { "sum": { "multiply": ["order.value", "stage.win_probability"] } } },
  "filter": { "eq": ["order.status", "open"] }
}
```

Grouped, with a renamed field:

```json
{
  "from": ["order", "customer"],
  "fields": [{ "field": "customer.name", "as": "customer" }],
  "aggregate": { "revenue": { "sum": "order.total" }, "orders": { "count": "*" } },
  "groupBy": ["customer.name"]
}
```

Functions: `count` (field path or `"*"`); `countDistinct` (a field path —
`COUNT(DISTINCT field)`); `sum` / `avg` / `min` / `max` (a field path or a
compute expression).

### Subqueries

A `from` entry can be `{ as, query }`. Nesting is bounded by
`config.maxNestingDepth` (default 2). Scope, discovery, and resolution all
recurse into subqueries. A subquery's output columns are referenceable from the
outer query as `alias.field` — every selected field (under its `as`, if
aliased) plus every `compute`/`aggregate` alias.

**Joins.** String entity sources are joined automatically by foreign key; a
source with no FK path to the others is an error. A composite foreign key is
one relation in the schema (`localFields[i]` pairs with `foreignFields[i]`) and
joins on every pair. A **nullable** FK compiles to
a `LEFT JOIN` — a null FK never silently drops the referencing row from the
read (the joined fields come back null); a non-nullable FK stays an inner
`JOIN` (equivalent — the column can't be null). Reverse one-to-many joins are
inner by design (rows multiply per child). Subquery sources are **never**
FK-joined — any beyond the first are `CROSS JOIN`ed. That makes a row of
independent aggregates expressible: cross-join N single-row `COUNT(*)`
subqueries and select each one's count, and you get one row with N counts in a
single read (use an object shape so Vex maps that single row).

```json
{ "from": [{ "as": "c",  "query": { "from": ["contact"], "aggregate": { "n": { "count": "*" } } } },
           { "as": "co", "query": { "from": ["company"], "aggregate": { "n": { "count": "*" } } } }],
  "fields": [{ "field": "c.n", "as": "contacts" }, { "field": "co.n", "as": "companies" }] }
```

(Limitation: subquery SQL params are embedded verbatim, so at most one bound
`$context`/`$scope` param across all subqueries is supported today. A policy
row rule counts: it binds a `$scope` param in every subquery over a table it
scopes, so the example above compiles but throws at execute (`08P01`, a
parameter-count mismatch) once two of its tables are row-scoped. Under such a
policy, read each count on its own.)

### Semantic search

`{ semantic: { field, query } }` needs three things wired up: a `vector` column
in the schema, an HNSW or IVFFlat index on it (else the analyzer warns it will
be slow), and an `embed` function on the engine:

```typescript
import { createSignal } from '@niscorp/signal';

const embedder = createSignal('openai').model('text-embedding-3-small');
const engine = createQueryEngine({
  adapter,
  embed: (text, dimensions) =>
    embedder.embed(text, dimensions ? { dimensions } : undefined),
});
```

At execution, the `query` ref's text is read from context (`$context`) or from
the scope values the host supplies (`$scope`), embedded, and bound as the vector
parameter. A missing `$scope` value is refused with `missing_scope`, as any
other scope slot is. (Never select a vector column directly in `fields` — it
is for `semantic` filters and `similarity` only.)

**How near each row is.** `similarity` in `compute` answers the cosine
similarity of a row (1 is nearest) to the text of the `semantic` filter on the
same column:

```json
{
  "from": ["photo"],
  "fields": ["photo.id", "photo.title"],
  "compute": { "nearness": { "similarity": "photo.embedding" } },
  "filter": { "semantic": { "field": "photo.embedding", "query": { "$context": "q" }, "minScore": 0.2 } },
  "limit": 60
}
```

With it an app can keep only what is close to the best match, which a fixed
`minScore` cannot say:

```typescript
const best = rows[0]?.nearness ?? 0;
const shown = rows.filter((row) => row.nearness !== null && row.nearness >= best - 0.04);
```

- The query must have exactly one `semantic` filter on that column, or the
  entry is refused with `invalid_dsl`. One inside an `exists` or a `case` is not
  counted.
- It is `null` for a row with no embedding or an embedding of zeros, and for
  every row in a run that leaves an `optional` semantic filter out.
- With no `sort` the rows come nearest first, as with any `semantic` filter, and
  a vector index can serve that order. A `sort` on the `similarity` cannot use
  the index; with `dir: "desc"` it puts `null` last, in the query that computes
  it (not where an outer query sorts by a subquery's value).
- `max: { "similarity": … }` is the nearest row of a group. Postgres refuses the
  default order in a `distinct` query, and in a grouped one whose group does not
  decide the embedding: give those a `sort` of their own.

---

## Scope policies

Server-side, LLM-invisible access control, applied to the resolved query/mutation
*after* it is authored — so a generated or injected DSL can never reference,
dodge, or forge it. Two roles, named for the SQL they produce:

- **`match`** (RLS) — the row's column must equal a scope value. A `WHERE` filter
  on read/update/delete; on insert the column is pinned to that value.
- **`set`** (identity) — the engine writes the column from a scope value on every
  column-writing mutation: insert values and update set alike (`write` means every
  write; delete writes no columns, so it is structurally exempt).

```typescript
type ScopePolicy = {
  default: 'allow' | 'deny';                  // fallback for unlisted entities / absent phases
  entities: Record<string, ScopeEntityRule>;
};

type ScopeEntityRule =
  | { public: true }                          // fully open
  | { deny: true }                            // fully closed
  | {
      read?:   ScopeMatch[];                  // SELECT WHERE (match only)
      write?:  (ScopeMatch | ScopeSet)[];     // UMBRELLA — grants + rules for insert/update/delete
      insert?: (ScopeMatch | ScopeSet)[];     // specific: just INSERT, rules stack on write's
      update?: (ScopeMatch | ScopeSet)[];     // specific: just UPDATE, rules stack on write's
      delete?: ScopeMatch[];                  // specific: just DELETE (match only — nothing to set)
    };

type ScopeMatch =
  | { match: string; to: string }                 // row.<match> = scope[to]
  | { match: string; in: string };                // row.<match> = ANY(scope[in]) — filters only, never pins an INSERT
type ScopeSet   = { set:   string; to: string };   // INSERT/UPDATE row.<set> := scope[to]
```

Example:

```typescript
const scope: ScopePolicy = {
  default: 'deny',
  entities: {
    order:   { read:  [{ match: 'accountId', to: 'accountId' }],
               write: [{ match: 'accountId', to: 'accountId' }, { set: 'owner_id', to: 'userId' }] },
    country: { public: true },
    secret:  { deny: true },
  },
};

const engine = createQueryEngine({ adapter, scope });
await engine.execute(request, { scope: { accountId: 'acc-99', userId: 'u-1' } });
```

Behavior:

- The query engine enforces the **`read`** rules: each `match` becomes
  `{ eq: ["order.accountId", { $scope: "accountId" }] }`, AND-merged into the DSL.
- `default` covers a discovered entity with no rule *and* a listed entity with no
  matching phase: `'deny'` throws `VexScopeError` (`scope_denied`), `'allow'`
  passes through unfiltered. `{ public: true }` passes; `{ deny: true }` throws.
- The write phases are the contract for a mutation executor (the query engine
  is read-only). **`write`** is the umbrella: its presence grants insert, update
  and delete, and its rules apply to all of them. **`insert`**/**`update`**/**`delete`**
  are specific phases: each grants just its op, its rules stacking on the
  umbrella's (`delete` is match-only — nothing to set). Rule mechanics: `match`
  filters update/delete and pins the column on insert; `set` writes the column
  on insert AND update. Applied server-side, never authored in the mutation
  — so identity/ownership can't be forged.
- A missing `$scope` value throws `missing_scope` — on a read, and on a write,
  where binding it would stamp NULL. A missing `$context` value is different: it
  is the caller's, and a read surfaces it via `meta.missingContext`
  (empty-but-valid).
- `match` is equality (`to`) or set membership (`in`, compiled to
  `col = ANY($n)`). The set form only filters — a read, or the rows an
  UPDATE/DELETE may touch: an empty set matches no row, an absent one is refused
  with `missing_scope` like any other scope value, and a set-valued rule that
  would have to pin an INSERT is refused (`scope_denied`) — a write's subject
  must be a single value.

The policy applies whenever one is configured; the values fill it. Omitting
the values means nobody, never everybody.

---


## Grants and behaviors

A `ScopePolicy` written by hand is fine for one app. A policy *layer* — a
charter, a role system, a config file — wants to hand vex a flat set of strings
and get vex's native contract back. That is the grant dialect.

A grant is `<table>.<verb>` where the verb is one of `SCOPE_VERBS`:
`read`, `write.insert`, `write.update`, `write.delete`. The strings are opaque to
the layer that resolves them and native to vex, so neither imports the other.

```typescript
scopeGrants(['orders', 'users'])   // every grant those tables can carry
createScopePolicy(grants, behaviors, scoping?) // → ScopePolicy
```

**Grants decide whether a phase exists. Behaviors decide what a granted phase
does.** Listing a table in `behaviors` grants nothing.

```typescript
type ScopeRules = { read?: ScopeMatch[]; write?: ScopeRule[]; insert?: ScopeRule[]; update?: ScopeRule[]; delete?: ScopeMatch[] };

type ScopeBehaviors = Record<string, ScopeRules | Record<string, ScopeRules>>;
```

A behavior's `write` rules apply to every write verb the grants carry, ahead of
that verb's own `insert`/`update`/`delete` rules; a delete takes only the
`match` rules among them.

### Scoping profiles

A table carries **either** one rule set — the shape above — **or several named
ones**, of which `default` is what an unprofiled principal gets.

The problem they solve: scoping used to be a property of the *table*, so every
role holding any grant on it got the same reach. *"The desk reads every booking;
a member reads their own"* was unsayable, and the workaround was a second table
carrying the tighter rule — one fact in two places, kept level by a trigger.

Reach is a property of the **principal**, so it is chosen once and applies to
every table they touch:

```typescript
const behaviors: ScopeBehaviors = {
  bookings: {
    default:  { read: [{ match: 'studio_id', to: 'studioId' }] },
    personal: { read: [{ match: 'studio_id', to: 'studioId' },
                       { match: 'membership_id', to: 'membershipId' }] },
  },
  // No variant: everybody reads it the same way, and a profiled principal
  // falls back to this without needing an entry per profile.
  class_sessions: { default: { read: [{ match: 'studio_id', to: 'studioId' }] } },
};

createScopePolicy(new Set(['bookings.read']), behaviors)             // studio-wide
createScopePolicy(new Set(['bookings.read']), behaviors, 'personal') // + their own rows
```

The two shapes are told apart by their keys: a rule set has at least one of
`read`/`write`/`insert`/`update`/`delete`; a named map has none of them. The plain
shape is unchanged and still means "one reach for everyone".

**It fails closed.** An unknown profile denies *everything* — not just the table
it could not find. A mistyped profile that quietly meant "the default" would
widen a principal to every row of every table they hold a grant on, which is the
one failure mode a policy layer may not have. A table declaring named variants
and no `default` likewise refuses an unprofiled principal rather than guessing
that "no rule" is safe.

`scopeProfiles(behaviors)` lists every profile name a map declares — what a
policy layer validates its own names against.

### A principal with several roles

Reach belongs to the role, and a principal may hold more than one — somebody who
teaches at a studio and trains there is staff on the roster and a member in the
class. No single profile describes them: studio-wide on the read they do as
staff, their own rows on the write they do as a member.

So compile **one policy per role**, each with that role's own profile, and merge:

```typescript
mergeScopePolicies(
  roles.map((role) => createScopePolicy(grantsFor(role), behaviors, profileFor(role))),
)
```

A principal may do anything **any** of their roles permits, which is what makes
holding two additive rather than a conflict to arbitrate.

**Merge rule:** per entity and phase, the *broadest* rule set wins — fewest
`match` rules, since every match narrows. Profiles are refinements of a default
(`personal` is the tenant rule plus one more), so "fewest" is "widest" in
practice. A phase only one role grants keeps that role's rules intact, which is
what carries a member's identity stamp onto a write no other role grants.

Two rule sets with the same number of matches are not combined: the role listed
first wins, and the principal reads only the rows its rules allow. The merged
policy is `default: 'deny'`, so a role's `default: 'allow'` is not carried over.
Each entity is read as the phases it grants before the rule sets are compared: a
`public` entity grants all four phases with no rule; a `write` list is added to
insert, update and delete (its `match` rules only, for delete), as
`createScopePolicy` does; a `deny` entity grants nothing, so another role's grant
stands. `{ write: [tenant], update: [] }` therefore merges to
`update: [tenant]`.

### A read that must stay narrow

The merge above widens. For a read whose answer legitimately widens with the
reader — a roster, a schedule, a members list — that is right. For one that means
*mine* it is a leak: an instructor who also trains would open "the classes you
have booked" and get the studio's.

So the ENTRY names the reach it must be served at, and the host recompiles the
same principal under that profile:

```typescript
{ kind: "ok", dsl: { from: ["bookings"], ... }, reach: "personal" }
```

Grants are unchanged — the union of every role the caller holds — so this can
only narrow rows, never widen phases. A caller with no verb for the table is
still refused. A mutation entry takes `reach` the same way (`SeedMutation.reach`),
and the write is compiled at that profile whoever asks.

The host supplies `policyForReach(reach)` (hono: `getPolicyForReach(c, reach)`; express: `getPolicyForReach(req, reach)`),
because vex knows neither grants nor behaviors. **The handler fails closed both
ways:** an entry declaring a reach no host can resolve is a 500, and a host
returning `undefined` is a 403. Falling back to the caller's own reach would be
silent, and silence is the whole risk — the read would answer, with too much.

That is `handleQuery` and the hono and express adapters. `engine.execute`
serves a replayed entry's `reach` through `ExecuteOptions.policyForReach`: the
run uses the policy it returns, and `undefined` throws `scope_denied`. Without
`policyForReach` it runs under the policy it is handed (`scopePolicy`, else the
engine's own), whatever reach the entry declares, and logs one warning per
fingerprint saying so.

## Views

A Postgres view can be read as an entity: a way to give a caller some columns
of a table, or rows of several tables joined, without granting the tables
themselves. A view is read only where it is listed, by name, in
`config.views` (or `adapter.introspect({ views })`); with no list, or an
empty one, `introspect()` answers exactly what it did before, and the schema
fingerprint is the same. A materialized view is never read.

vex has to know which tables a view reads. Nobody writes a view, so a reactive
read of one is answered again only when a table under it is written; and moss
says, at boot, where a role reaches a table's rows through a view. vex reads
the tables and views a view's own SQL names from the query Postgres stores for
it, and its dependency records; neither says anything of what a function does:
so a listed view may name tables and views of the schema, and use no function
but Postgres's own and those of an extension the app vouches for.

```typescript
const engine = createQueryEngine({ adapter, config: { views: ['public_sessions'] } });
await engine.introspect();
// { from: ['public_sessions'], fields: ['public_sessions.starts_on', 'public_sessions.teacher'] }
```

- **What it is.** An entity like a table, with the view's columns and their
  types. It has no primary key, no index, no relation and no row count, and it
  carries `view: { reads, outside? }` (`EntitySchema.view`). `reads` is the
  tables of the schema under it, by entity name, followed through any view of
  the schema it reads. `outside` is what else it uses that vex does not follow,
  each with its kind and as Postgres names it: `table other.rooms`, `table
  pg_catalog.pg_class`, `materialized view public.mat`, `sequence
  public.counter`, `function upcoming()`, `function l2_distance(vector,vector)
  of extension vector`. It
  is absent where there is nothing. Only the view's SELECT is read: a rule
  that writes elsewhere on an insert is not what it reads, and a composite
  type is a shape, not rows. The fingerprint counts `view` only where there is
  one.
- **A name that is not a view refuses.** `engine.introspect()` throws
  `execution_error` when a listed name is a table, a materialized view, not
  there at all, or left out by `entities` or `exclude` (`"nowhere" is not in the
  database, or the introspection leaves it out`). `adapter.introspect({ views })`
  leaves such a name out without a word: a migration step compares two
  pictures of the schema, and a view it dropped is a removal, not a fault.
- **A view that uses what vex does not follow refuses.** `engine.introspect()`
  throws `execution_error` when a listed view has an `outside` (`"per_studio"
  uses materialized view public.sessions_per_studio, which vex does not
  follow`), or reads a table the introspection leaves out (`entities`,
  `exclude`). Either way no write vex sees would answer a reactive read of it
  again, and moss could not say what it shows. `viewMisfits(views, schema)` is
  that check on a picture of the schema: `[]` when every view listed can be
  read, else why not, in these words.
- **Functions: Postgres's own, and extensions listed.** A function is
  Postgres's own when it was there before the database was made (an object id
  below 16384), whatever schema it is in: `upper`, `now`, `coalesce`. Every
  other one is `outside`, called or behind an operator: one the app wrote
  (`SELECT * FROM upcoming()`, `studio ### 'x'`), and an extension's. Write the
  query in the view.
- **`viewExtensions` lists the extensions the app vouches for.** A function of
  an extension listed there is not `outside`, so pgvector's distances and
  pg_trgm's `similarity` are used as Postgres's own are:
  `config: { views: ['nearest_sessions'], viewExtensions: ['vector'] }`. vex
  cannot see what such a function reads: listing an extension says it reads no
  table. Do not list one that runs SQL it is handed (`dblink`, `tablefunc`'s
  `crosstab`).
- **A catalog table of Postgres's own is `outside` too.** Postgres records no
  dependency on its own objects, so a view over `pg_class` or `pg_authid` is
  found in its stored query, not its records: `"table_sizes" uses table
  pg_catalog.pg_class, which vex does not follow`.
- **One hole is left: what Postgres's own function is handed to read, as a
  value.** `query_to_xml('select … from secrets', …)`,
  `table_to_xml(name::regclass, …)` and their kin are Postgres's own, and what
  the text or the name reads is recorded nowhere. A view that hands SQL or a table's name to a function reads
  nothing vex can follow.
- **Read, never written.** A simple view is one Postgres would write through;
  vex refuses every write to one — insert, `insertEach`, update, delete and
  upsert — before it runs: `"public_sessions" is a view: it is read, never
  written.` `mutationMisfits` names it the same way. A `$lookup` from a view
  inside a write is a read, and is allowed.
- **Scope.** A view is listed in a `ScopePolicy` by its name, as a table is,
  and its read rules (`match`) name its own columns. A grant of the view grants
  nothing of the tables under it: that is the point of one.
- **One view per read.** A view has no keys, so it is not joined to anything:
  vex refuses a read that names a view and another entity it would have to join
  it to, as it refuses any two entities with no relation. Join what the read
  needs inside the view, in SQL.
- **Live.** A reactive read of a view follows the tables under it: a write to
  any of them answers it again ([Reactive reads](#reactive-reads-refresh)).
- An index on a table under a view is not paired with the view's columns, so a
  filter on a view's column is never said to be unindexed.
- **Upgraded columns are named under the view.** `upgradedColumns` is keyed by
  entity: a JSON column read through a view is upgraded only where it is named
  under the view's name, with its stamp column in the view too
  (`{ member_cards: { card: { stamp: 'grammar', kind: 'app.members/card' } } }`).
  Named under the table alone, the view's reads return it as it was stored.

## Upgraded columns

A JSON column may hold values written at an older grammar, with the stamp each
was written at in another JSON column of the same row: a strata document (rule
19 of the nisc rulebook). `upgradedColumns` names those columns, keyed by
table and column, and every read that returns one hands it to the mapping, and
to the caller, upgraded to the grammars of the engine's `upgrader`:

```typescript
import { createUpgrader } from '@niscorp/strata';
import { evaluate } from '@niscorp/prism';

const engine = createQueryEngine({
  adapter,
  upgrader: await createUpgrader(grammars, { transform: evaluate }),
  upgradedColumns: {
    // The kind is fixed for the column.
    answers: { plan: { stamp: 'grammar', kind: 'acme.answers/plan', unreadable: 'omit' } },
    // The kind is `<grammar>/<the row's value of column>`: `acme.notes/list` for a row whose `kind` is `list`.
    notes: { body: { stamp: 'grammar', kind: { grammar: 'acme.notes', column: 'kind' } } },
  },
});
```

`stamp` and `kind.column` name columns of the same table. `UpgradedColumnsSchema`
is the setting's schema, and `ColumnUpgrader` the part of strata's `Upgrader`
the engine uses (`upgrade`, `locate`, `stamp`).

**Checked at start.** `createQueryEngine` throws `invalid_request` when
`upgradedColumns` do not parse, when there is no `upgrader`, or when a fixed
`kind` (or the `grammar` of a kind read from the row) is not one the
upgrader's grammars declare. `introspect()` throws `execution_error` when a
column, its stamp or its kind column is not in the database, or when the
column or its stamp is not `json`/`jsonb`.

**What a read must say.** Every query is checked as it is compiled: a replay,
`engine.compile`, `engine.test` and the generator's own test runs. A seeded
entry is therefore checked when it is first replayed, unless its app compiles
it before (moss does, at boot).

- A read that returns an upgraded column returns its stamp column too, and for
  a kind read from the row, that column. Otherwise: `invalid_dsl`, naming the
  field to add.
- An upgraded column is returned only as one of the read's own fields
  (`table.column` or `{ field, as }`). Named anywhere else (a subquery's fields
  or computes, a `compute`, an `aggregate`, a `groupBy`), the read is refused,
  because the value would arrive un-upgraded. A filter or a sort on it, a
  subquery's included, is allowed and compares the stored value.
- Two values returned under one key (two fields, or a field and a compute or
  aggregate of that name) are refused when the key is an upgraded column, its
  stamp or its kind: give each its own key with `as`.

**What a read does.** After the rows come back and before the mapping, each
row's value is upgraded from the stamp in that row, and every key the stamp was
returned under is set to the stamp the upgrade gives back, so a caller that
upgrades the value again changes nothing. A null value is left as it is. This
holds for a replay, a generated read, every answer a reactive read delivers,
`engine.test` and the generator's test runs. The rows a reactive read shares
between callers are not changed. A write's returned rows are as stored.

**A row that does not upgrade.** A value does not upgrade when its stamp is
ahead of the upgrader's grammars (strata's `TOO_NEW`), a migration step fails
on it (`STEP_FAILED`), its kind is one no grammar declares (`UNKNOWN_KIND`),
its stamp is neither null nor an object of grammar names to whole numbers, or
its kind column is not text. The column's `unreadable` says what the read does
then (`UNREADABLE_MODES`):

- `'refuse'` (the default): the whole read fails. Strata's errors are answered
  by `handleQuery` as a 500 with strata's code; a stamp or kind column that is
  not one is vex's `execution_error`, a 400. A reactive read's refetch that
  fails reports `rows.error`, and its followers keep their last answer.
- `'omit'`: the row is left out, and `meta.warnings` says which of the
  database's rows (counting from 0) and why. A list can come back shorter than
  its `limit`; the "may have been cut" warning counts the rows the database
  returned. A read whose shape is an object answers the first row left, so a
  row left out makes `$.result` the next one: use `'null'` or `'refuse'` where
  that would mislead.
- `'null'`: the row stays with that value null, and `meta.warnings` says so.
  This column does not change the stamp; another upgraded column of the row
  that shares it may.

A reactive read delivers again when only its warnings change.

An engine given no `upgradedColumns` returns every column as stored.

## Mutations

Writes are first-class and deliberately narrower than reads: **no generation
path exists.** A mutation is authored by a developer, seeded into the cache
as a `kind: 'mutation'` entry under a named fingerprint (normally
`protected`), and replayed over the same wire shape reads use. An inline
`{ mutation }` body is not a request shape at all.

### The grammar

Five ops, closed and strict. Values are literals, `{ $context: "key" }`,
`{ $scope: "key" }`, a `{ $lookup }` scalar subquery, or — in a batch — a
`{ $returned }` read of the row an earlier statement wrote (both below) — never
a field path. `update`/`delete` REQUIRE a `where` (a real vex `Filter`, which
takes `$context` and `$scope` as a read's does).

**Who a row belongs to is the charter's, column by column.** A column a `set`
rule names is written by the engine after the entry is parsed, over anything
the entry wrote there, whatever its source: a literal, `$context`, `$scope`,
`$lookup` or `$returned`. On an insert, a column a scalar `match` rule names is
written the same way, and a set-valued one (`in`) refuses the insert. On an
update, a value written into a `match` column must be one the rule allows, or
the write is refused (the moved-row check, unless the host turns it off with
`checkMovedRows: false`).

A column no rule names is the entry's to write, from whatever it is given:
`{ $context: 'who' }` writes any id the client sends. vex cannot tell which
column records an owner: `deals.owner_id` and `bookings.teacher` both hold a
person's id, and a teacher is assigned by someone else. So a column that
records who owns a row, or which tenant it is in, must be named by a `set` rule
(`{ set: 'owner_id', to: 'userId' }`). That rule is what keeps an entry from
writing it, and nothing else does.

A `$scope` value is the host's, never the caller's. A column value may not be a
`$scope` value naming a key the request's policy binds (a key one of its `set`
or `match` rules names, such as `userId` or a tenant's id): the write is
refused with `invalid_dsl` before anything runs, saying to write that column
with a `set` rule instead. Under moss, the boot, a publish and a refresh refuse
such an entry against all of the app's behaviors, and `userId` counts whether
or not a rule names it. This refusal is guidance, not the guarantee: it stops
`owner_id: { $scope: 'userId' }` standing in for the rule it should be. A
`where` may still compare with such a key, since it only reads it.

What the author does own is where a value lands: a scope value stored in a
column is read by everyone who can read the row, so write there only what they
may see.

```ts
{ op: 'insert', table: 'tasks', values: { title: { $context: 'title' } } }
{ op: 'update', table: 'tasks', set: { done: { $context: 'done' } },
  where: { eq: ['tasks.id', { $context: 'id' }] } }
{ op: 'delete', table: 'tasks', where: { eq: ['tasks.id', { $context: 'id' }] } }
// one INSERT per element of a caller-sized array (see insertEach below)
{ op: 'insertEach', table: 'slots', items: { $context: 'days' },
  values: { weekday: { $item: 'weekday' }, name: { $context: 'name' } } }
// sugar — insert-or-update keyed on `key`; `insert` columns apply on create only
{ op: 'upsert', table: 'tasks', key: 'id',
  columns: { title: { $context: 'title' } },
  insert: { deal_id: { $context: 'deal_id' } } }
```

An `upsert` updates the row when the call's context carries its `key`, and
inserts when the key is absent or an empty string. A `null` key inserts where
the database makes the key: the introspected key column has a default (such as
`gen_random_uuid()` or a sequence) or is an identity column, and the entry does
not write the key itself in `columns` or `insert`. Like an absent key, it is
then refused with `scope_denied` for a caller who may update but not insert.
Anywhere else a `null` key is an update of no row and answers `[]`, since an
insert there would write NULL into the key. A write that matched no row answers
`[]`: check the length. Introspection gives an identity column the
`defaultValue` `GENERATED ALWAYS AS IDENTITY` or `GENERATED BY DEFAULT AS
IDENTITY`.

An array of ops is a batch and runs in ONE transaction (the client must
expose `transaction`; a batch on a non-transactional client is refused).

### The server's time

vex has no clock. The moment a write is stamped with is a scope value the host
supplies per request, the same one its reads compare with. Under moss that is
the app's `scope` seam:

```ts
// `clock` is the app's own (a test passes a fake one); `dayOf` is the app's too
scope: () => ({ today: dayOf(clock()), now: clock().toISOString() }),

{ op: 'update', table: 'products', set: { archived_at: { $scope: 'now' } },
  where: { eq: ['products.id', { $context: 'id' }] } }
{ from: ['coupons'], filter: { gt: ['coupons.ends_at', { $scope: 'now' }] } }
```

A stamp the client sends in `$context` is the client's to choose; this one is
not. A test's clock reaches it through the same seam. One request is one scope,
so every statement of a batch writes the same instant. A host that supplies no
`now` gets `missing_scope` for the entry, and nothing is written.

- A reactive read is bound anew with the scope of the moment once a minute. It
  compares with a day (`today`), not `now`: everybody on one value shares one
  query.
- A replay the server runs on its own passes the scope itself: moss's
  `server.executeAs(role, fingerprint, context, { now })`. The replay a moss
  feature is handed for its own entries takes no scope, so a feature's entry
  that reads `$scope` is refused there.

### `onConflict` — the database arbitrates

`insert` and `insertEach` take an optional `onConflict`. Where the `upsert`
sugar branches on what the CALLER sent (key present → update that row),
`onConflict` branches on what the DATABASE holds — atomically, in one
statement, the answer to every "look up, then insert if absent" race:

```ts
// create-or-fetch: the no-op "touch" keeps RETURNING * yielding the row on
// BOTH paths — this is the idiom for "ensure this person exists, give me their id"
{ op: 'insert', table: 'people',
  values: { email: { $context: 'email' }, name: { $context: 'name' } },
  onConflict: { target: ['email'], set: { email: { $context: 'email' } } } }

// insert-if-absent: DO NOTHING returns NO row on conflict — callers read the
// absence as "already existed" (a batch reply's row count tells the story)
{ op: 'insert', table: 'memberships',
  values: { person_id: { $context: 'personId' } },
  onConflict: { target: ['studio_id', 'person_id'] } }
```

Two guarantees, both enforced before any SQL runs:

- **`target` must name a real unique constraint.** It is validated against
  the introspected schema (primary key + unique indexes, order-insensitive);
  an ON CONFLICT that arrests nothing is an authoring error with the actual
  unique column sets in the message — never a runtime surprise.
- **DO UPDATE is an update and is governed like one.** Declaring `set`
  requires the update (or `write` umbrella) phase — an insert-only grant
  refuses it. Update-phase `set` rules stamp identity into the DO UPDATE SET,
  and every update-phase `match` compiles to a WHERE on the DO UPDATE half —
  the RLS boundary, again. `mutationEffect` declares the
  entry as the insert-plus-update it really is, so discovery visibility
  follows the same rule.

`values` and `set` are separate positions, each binding its own parameter —
also where they set the same column. Every `$context` key in either is in the
entry's signature and must be sent on every call: the caller cannot know
which half will run.

### `$lookup` — a value read from another table

Any value position (insert `values`, update `set`, `onConflict.set`) may be a
scalar subquery — how a statement references a row it cannot otherwise name:

```ts
{ op: 'insert', table: 'memberships',
  values: {
    person_id: { $lookup: { from: 'people', field: 'id',
                            where: { eq: ['people.email', { $context: 'email' }] } } },
  } }
// → INSERT INTO memberships (person_id, …) VALUES ((SELECT id FROM people WHERE …), …)
```

The lookup READS, so the read-phase scope rules of `from` are ANDed into its
WHERE by the engine — a mutation entry is never a read-scope bypass, and a
table the principal cannot read refuses the whole write. The WHERE should hit
a unique key: more than one matching row is a runtime error (deliberately —
silently picking an arbitrary row would be worse), and zero rows write NULL
(the column's constraints decide whether that lands).

### `$returned` — a value from the row an earlier statement wrote

In a batch, a later statement may read a column of the one row an earlier
statement wrote — how a child row gets the id the database generated for its
parent, in the same transaction:

```ts
[
  { op: 'insert', table: 'orders', values: { note: { $context: 'note' } } },
  { op: 'insertEach', table: 'order_lines', items: { $context: 'lines' },
    values: { order_id: { $returned: 'orders.id' }, sku: { $item: 'sku' }, qty: { $item: 'qty' } } },
]
```

`{ $returned: 'table.column' }` names the earlier statement by the **table** it
writes — an `insert`, `update`, `upsert` or `delete` (a delete returns the row
it removed); `column` is a column of that table, including one the database
generated. It goes in any value position, the same ones `$lookup` does (the
`values`, `set` and `onConflict.set` of every op, an `upsert`'s
`columns`/`insert` among them), and nowhere else: not in a `where`, not inside
a `$lookup`, not as an `insertEach`'s `items`.

Where `$lookup` reads a row that may honestly not exist (and writes NULL when
it does not), `$returned` reads a row this batch claims to have written. So:

- **Exactly one row, or nothing is written.** If the statement it names wrote
  no row — its WHERE matched nothing, the scope boundary kept the row back, an
  `upsert` updated a row that is not there — or wrote several, the batch fails
  with `execution_error` (`details: { returned, rows }`) and the transaction
  rolls back, earlier statements included.
- **Refused before any request** by `lintMutation` (so by `seedCache`), and
  again by the engine for a definition that was never seeded:
  - no **earlier** statement of the batch writes that table (this covers a
    reference pointing forwards, and one in a statement that is not in a batch);
  - **two** earlier statements write it — a reference could not tell them apart;
  - the statement it names is an `insertEach` (it writes a row per item);
  - the statement it names is an `insert` whose `onConflict` has no `set` — on a
    conflict that returns no row. Give it a `set` (the create-or-fetch idiom
    above), and the reference holds on both paths.
- **An unknown column** is `invalid_dsl`, checked against the introspected
  schema before any SQL runs.

The value never passes through the request: the engine binds it from the
returned row between statements, and a context key spelled `orders.id` is not
it. Scope is unchanged — every statement is scoped on its own, and a `set` rule
on a column still wins over anything the author put there, a reference
included.

Two things to know when using it:

- **It is for keys.** The value passes through the database driver on its way
  from one statement to the next. An id, a number, text and json arrive as
  they were; a timestamp read back as a JS `Date` keeps its milliseconds and
  no more.
- **The reply is the rows of every statement, in order, as for any batch** —
  and a reply of exactly one row is that row, not an array of one. A parent
  with two children answers `[parent, child, child]`; the same batch with an
  empty `items` answers `parent`. A caller that needs the new id reads the
  first row in both forms.

### `insertEach` — one statement for a caller-sized list

`items` names a context key holding an array of objects; `{ $item: "key" }`
values read from the current element; every other value — literal,
`$context`, `$scope`, `$lookup`, `$returned` — is constant
across rows. vex binds each element under the column names its `$item`s fill
(a key no `$item` names is dropped) and compiles to a single
`INSERT … SELECT … FROM jsonb_to_recordset($items) AS item(<column> <type>, …)`,
each type the column's own from the introspected schema. Postgres converts
every item as it converts an `insert`'s value, a column the statement does not
write takes its default, and "one row per ticked weekday" is one authored
statement, not a code loop:

```ts
{ op: 'insertEach', table: 'class_templates', items: { $context: 'slots' },
  values: { weekday: { $item: 'weekday' }, starts_at: { $item: 'startsAt' },
            name: { $context: 'name' } },
  onConflict: { target: ['studio_id', 'weekday', 'starts_at'] } }  // composes
```

Scope-wise it is an insert that happens N times: the insert phase gates it,
and `set`/`match` rules pin their columns identically on every row. A
non-array `items` value is refused loudly before any SQL runs; an empty array
inserts nothing and returns no rows.

An array column's item is a JSON array, a `jsonb` column's any JSON value, and
a pgvector `vector` column's a JSON array of numbers (`[0.1, 0.2]`) or the
pgvector text form (`"[0.1,0.2]"`).

### Replay

The handler dispatches by the entry's kind — one wire shape:

```
POST { "fingerprint": "tasks/setDone", "context": { "id": "task_1", "done": true } }
→ 200 { "result": <affected row — or rows for a batch/bulk write> }
```

The pipeline per statement: parse → desugar → **require context** (a write
never executes with holes — missing keys are a hard 400 `missing_context`
whose `details.expected` carries the FULL derived signature) → scope (the
same `ScopePolicy` reads use: `write` `set` rules write identity on insert
and update, `match` rules pin rows) → column check against the introspected schema →
compile (parameterized, via the read pipeline's own operators) → execute
with `RETURNING *`.

Enable replay on a handler by configuring the client and policy:

```ts
handleQuery({ engine, locked: true, mutations: { client: db, policy } }, body, scope);
```

`client` is structural (`MutationClient` — PGlite, a pg wrapper, a test
double). `locked` does not affect writes: they are replay-only under every
posture. Direct library use: `executeMutation(client, def, { context, scope, policy, schema })`.

**A write keeps its rows inside the caller's update rules.** When an
`update`, the update half of an `upsert`, or an insert's `onConflict … set`
writes a column one of the caller's update `match` rules names, the new value
must match that rule too. An update that would move a row out is refused before
anything is written: 400 `scope_denied`, naming the rule and the column (`the
new "tasks.project_id" is not one of the scope's "projectIds"`); in a batch,
the whole batch is refused. An `onConflict` update leaves such a row as it is
and answers no row for it, as for a conflicting row outside the rules; a host
with `default: 'allow'` and only update rules on a table gets this check on
its `onConflict … set` too. A column
a `set` rule stamps is the policy's own value and is not checked. To let a write
move a row out of its own rules — handing a task over by setting `owner_id`
under an `owner_id = me` rule — set `mutations: { …, checkMovedRows: false }`
(`executeWrites(client, def, { …, checkMovedRows: false })` at the library
level).

**What a write answers.** By default a write answers every row it wrote,
whole (`RETURNING *`), whatever the caller's read rules say: renaming a task
the update rules reach answers the whole row, columns and all, even when the
read rules would not show it. `mutations: { …, answerReadableRows: true }`
answers only the rows the caller's read rules show; the write itself is
unchanged. An `update`, a `delete`, and an insert with `onConflict … set` are
filtered; a plain insert answers the row it created. A read rule whose scope
value the host left out hides the row; it does not refuse the write. Off by
default, because some setups depend on the whole answer: a sign-in entry that
deletes a one-time link and reads who signs in from the deleted row, run by a
role that has no read grant on the link table, would answer `[]` with it on.

A host that resolves a policy **per principal** (e.g. compiled from an ACL
layer) passes it per request: `VexHandlerConfig.scopePolicy` overrides the
engine's configured read policy for that request (`ExecuteOptions.scopePolicy`
at the library level), and the same policy goes in `mutations.policy` — one
policy, both sides of the wire. Omitted, the engine default applies.

### Derived context signatures

The input contract of ANY entry — read or write — is computed from its
stored def: each `{ $context }` ref sits at a position whose column the
schema types. Discovery lists it per fingerprint (`context`, plus `shape`
for reads / `effect` = `{ op, table, columns }` for writes), and the
`missing_context` error teaches it. Nothing is authored; nothing drifts.

```ts
collectMutationContext(def, schema);  // { id: { type: 'string', column: 'tasks.id', note: 'upsert key — …' }, … }
collectQueryContext(dsl, schema);     // same idea over a query's filter/compute/subqueries
mutationEffect(def);                  // [{ op: 'update', table: 'tasks', columns: ['done'] }]
mutationMisfits(def, schema);         // [] when it fits — else why not: ['"tasks.id" in the WHERE is not a column of "tasks".']
```

`mutationMisfits` asks the column gates every write passes before it runs —
table, written columns, WHERE, `$lookup`, conflict target, `$returned` —
without running anything, an upsert as both statements it can become. Scope is
not applied.
moss's `migrateTables` asks it of every write entry before a migration run may
commit.

### Authoring lint

`lintMutation(def)` returns a list of issues (empty when clean). It flags an
`update`/`delete` whose WHERE binds no `$context` — such a write is not
caller-bounded (its only row limit is the scope policy) — any statement
containing an `optional` condition, and a `$returned` whose table is not
written by exactly one earlier statement, or is written by an `insertEach` or
a do-nothing `insert` (the four cases under
[`$returned`](#returned--a-value-from-the-row-an-earlier-statement-wrote)).
How many rows that statement returns is known only when it runs. `seedCache` runs it on every mutation entry
and throws on an issue, so an unkeyed write never ships: loud at boot, never at
runtime.

### The write observer

`mutations.onWrite` hears the writes of the handler it is given to, and no
others: no observer hears of a write made through a handler given none, or
through `executeWrites` or `executeMutation` called directly. It
(handler config; the hono adapter passes it through verbatim) fires once per
successful mutation replay, AFTER the commit:

```ts
mutations: {
  client, policy,
  onWrite: ({ fingerprint, writes, scope }) => { … },
  // writes: [{ table, op, rows, readable? }] — per statement, resolved post-desugar
  // (an upsert reports the branch it took; insertEach reports 'insert'),
  // rows as the database returned them; readable, under answerReadableRows,
  // the ones the caller's read rules show. scope: what the request could
  // not forge.
}
```

The grain is the point: a two-statement mutation is two writes, each with
its own `RETURNING` rows, and an UPDATE the scope narrowed to nothing
carries zero rows — the observer is never told "a write landed" about a
write that changed nothing. Reads never fire it; a refused or failed
mutation never reaches it; a listener that throws is logged and contained,
because the response must tell the truth about a commit that already
happened.

What the host does with the news is not the engine's business — moss mints
tide write facts from it and fans row-less pings to the app. If you hand
`rows` onward, know who is on the other end: a row given to code is a row
outside every scope policy this engine compiles.

`executeWrites(client, def, mctx)` is the same per-statement shape at the
library level; `executeMutation` remains the flattened `Row[]` every
existing caller expects.

---

## Caching

### Fingerprints — the one identity

The positive cache is keyed by the request's `fingerprint` (see the request
contract above). There are no cache modes — the body's posture says
everything:

- **No fingerprint** → generate, cache, mint (`fp_…`). Sent alone, the mint
  replays that generation; sent with a differing request, it is replaced like
  any named fingerprint.
- **Fingerprint alone** → replay-or-`cache_miss`. Never generates. Context
  values may vary per call — sorting and parameterized reloads are legal
  against one cached DSL.
- **Fingerprint + request** → a named slot: hit when the stored request
  matches, regenerate-and-replace when it differs; `protected` entries throw
  `fingerprint_protected` instead of being replaced.

Concurrent identical generations collapse to one (single-flight, keyed by the
request hash and the active policy — two callers who can see different tables
are not asking the same thing).

### Lifetime and protection

- A replay stamps `lastUsedAt` (at most once a minute per entry). It calls the
  backend's optional `touch(key, lastUsedAt)`, which writes that field alone, so
  a `PATCH` or a reseed landing between the replay's read and its stamp is kept.
  The memory, Postgres and tiered caches have it (the tiered one when both its
  levels do). A backend without it is stamped through `set` with the whole entry
  the replay read, and keeps the race. A wrapper that spreads a built-in cache
  and overrides `set` inherits that cache's `touch`, so its stamps go through
  `touch` and never reach the wrapper's `set`.
  `sweepCache(cache, { maxIdleMs })` evicts entries idle past the limit,
  skipping protected ones, and returns how many it evicted. Alive = used.
  Nothing in vex calls it: a host runs it at startup or on a timer.
- `protected: true` is written only by the seed path (`seedCache`) or an
  explicit `handleFingerprintPatch` — never by a runtime query.
- `ExecuteOptions.locked` (and `VexHandlerConfig.locked`) makes an engine call
  or endpoint replay-only: asking it to generate throws `locked`.

### Supporting hashes

- **Request hash** — intent + normalized shape + the *names* of context keys
  (values excluded). Stored with named slots (the match/replace test) and the
  key (with the active policy) of the **negative cache**: a `cannotSatisfy` result is cached with a TTL
  (`config.unsatisfiableTtlMs`, default 5 min) so an impossible request isn't
  re-run until it expires.
- Every entry stores a **schema fingerprint**. After a schema change it no
  longer matches and the entry is treated as a miss and evicted — its cached
  DSL might reference columns that changed.

### Backends

```typescript
import {
  createMemoryCache,
  createPostgresCache,
  createTieredCache,
} from '@niscorp/vex';
```

**In-memory** (default) — a `Map`. Fast, volatile, single-process.

```typescript
const cache = createMemoryCache();
```

**Postgres** — durable L2. Stores entries as `jsonb`, enforces TTL server-side,
validates on write, and evicts corrupt/stale rows on read. Used directly it
reads from Postgres on every `get`, so it is meant to sit behind an L1.
`onError` receives a write that failed validation and a row evicted on read;
without it the write throws and the eviction goes to `console.error`.

```typescript
const l2 = createPostgresCache({
  pool,
  schema: 'public',        // default
  table: 'vex_cache',      // default
  onError: (err) => console.error(err),
});
await l2.init();           // applies l2.sequence through strata's ledger — once, recorded
```

`init()` runs a strata migration, so the pool must expose `transaction`. A bare
`pg.Pool` does not; `createPgPool` from `@niscorp/vex/pg` gives it one that
checks one client out per transaction (the PGlite pool has one too):

```typescript
import pg from 'pg';
import { createPgPool } from '@niscorp/vex/pg';

const pool = createPgPool(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
const l2 = createPostgresCache({ pool });
await l2.init();
```

A host that migrates several owners in one run collects `l2.sequence`
(`nisc.vex.cache`) instead of calling `init()`.

`init({ ahead })` is for going back to older code: it names the migrations of a
newer vex the table may already have (strata's `ahead`). moss hands it to every
backend, and one that keeps no ledger ignores it.

**Tiered** — L1 (memory) + L2 (durable), read-through/write-through. Reads hit
L1; on an L1 miss it promotes a validated L2 entry into L1. Writes go to L1
synchronously and L2 fire-and-forget. `onError` receives a failed L2 write and
an invalid L2 entry that was dropped instead of promoted; without it both go to
`console.error`.

```typescript
const cache = createTieredCache({
  l1: createMemoryCache(),
  l2: createPostgresCache({ pool }),
  warmup: 'full',          // 'full' (default) | 'lazy' | { mode: 'partial', fingerprints: [...] }
  onError: (err) => console.error(err),
});
await cache.init();        // runs L2/L1 init + warm-up

const engine = createQueryEngine({ adapter, cache });
```

Warm-up modes: `full` loads all of L2 into L1 at startup; `lazy` fills L1 on
demand; `partial` preloads only the listed fingerprints and lazy-fills the
rest. The tiered cache is single-instance: separate processes keep separate
L1s.

**Who asks.** The engine hands the two lookups that replay an entry the scope
of whoever asks (`get(key, scope)`), so a cache a host writes can answer an
entry to some callers and not to others. The three backends here answer every
caller alike.

**What a query vex wrote keeps.** The query, the compiled mapping (`prismIr`)
and the Prism config it was compiled from (`mapping`), which `mapToShape`
answers as `config`. A compiled form can neither be read back as a config nor
upgraded when Prism changes, so a host that keeps such an entry for longer
keeps the config. The Postgres table has a column for it from
`nisc.vex.cache/2` on: a deployment that runs its migrations before it boots
runs that one first.

**An entry as a stored document.** `@niscorp/vex/migrations` exports
`VEX_SEQUENCE`, a strata sequence with one kind, `nisc.vex/entry`: an entry as
written, `{ dsl, mapping?, shape?, intent?, reach?, refresh? }`, without the
fingerprint it is kept under, its `mapping` a `nisc.prism/config`. A host that
stores entries stamps them with it and upgrades them where it reads them, as it
does nova's and Prism's documents (`VEX_SCHEMAS` is what the grammar check
snapshots).

### Seeding

`seedCache(cache, entries)` turns authored entries into **protected** cache
rows — the API surface of a locked endpoint. Call it at boot, after
`cache.init()`.

```typescript
import { seedCache } from '@niscorp/vex';
import type { SeedEntry, SeedMutation } from '@niscorp/vex';

const ordersRecent: SeedEntry = {
  fingerprint: 'orders/recent',
  intent: 'A customer\'s orders, newest first',
  shape: [{ order_id: '', total: 0, created_at: '' }],
  dsl: {
    from: ['orders'],
    fields: [{ field: 'orders.id', as: 'order_id' }, 'orders.total', 'orders.created_at'],
    filter: { eq: ['orders.customer_id', { $context: 'customerId' }] },
    sort: [{ field: 'orders.created_at', dir: 'desc' }],
  },
  // mapping?: uncompiled Prism over { result, context, scope }; omitted = identity
  // reach?:   the scope profile this read must be served at
  // refresh?: 'snapshot' (default) | 'reactive'
};

const taskSetDone: SeedMutation = {
  fingerprint: 'tasks/setDone',
  mutation: { op: 'update', table: 'tasks', set: { done: { $context: 'done' } },
              where: { eq: ['tasks.id', { $context: 'id' }] } },
};

await seedCache(engine.cache, [ordersRecent, taskSetDone]);
```

- A read's `mapping` is compiled to Prism IR here; with none, the identity
  (`{ $ref: '$.result' }`) is stored, so a replay never falls through to
  `mapToShape`.
- A mutation is linted (`lintMutation`); a failing statement throws.
- A read's `limit` is the author's: a seeded entry runs with the number it
  states even past `maxLimit` (see [Limit](#limit)). One that states none gets
  `defaultLimit` like any other query — state a `limit` on every list.
- It is idempotent against a durable cache: a stored row that already matches
  its authored definition is left alone; anything else at that fingerprint
  converges to the authored definition, protected.

`@niscorp/vex/pglite` exports `createPglitePool(db, parsers?)`, which shapes a
PGlite database as the `PgPool` the Postgres adapter and cache take (with
`transaction`). `@niscorp/vex/pg` exports `createPgPool(pool, parsers?)`, the
same for a node-postgres `pg.Pool`: its `transaction` checks one client out of
the pool, runs `BEGIN`, the callback and `COMMIT` on it (`ROLLBACK` and rethrow
when the callback throws), and releases it. A client whose `ROLLBACK` fails as
well is closed, not reused. Both export `RAW_DATE_PARSERS`,
which returns `DATE`/`TIMESTAMPTZ` columns as raw strings. Pass the parsers to
the adapter's pool; give the Postgres cache a pool without them — it reads its
own timestamp columns as `Date`s:

```typescript
import pg from 'pg';
import { createPgPool, RAW_DATE_PARSERS } from '@niscorp/vex/pg';

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: '-c jit=off' });
const adapter = createPostgresAdapter({ pool: createPgPool(db, RAW_DATE_PARSERS) });
const cache = createPostgresCache({ pool: createPgPool(db) });
```

`options: '-c jit=off'` is worth having where the server's Postgres compiles
queries (`SHOW jit` says `on`). Postgres compiles a query it guesses to be
expensive each time it runs, and a read over a view with many joins or unions
is guessed so on tables that are nearly empty: one was measured at 1.7 seconds
of compiling for 10 milliseconds of reading. A pooler between the app and
Postgres may refuse `options`; there, `ALTER ROLE <role> SET jit = off` does the same.

`@niscorp/vex` and `@niscorp/vex/pglite` import no Node built-in, so a bundler
builds them for a page with no alias and no polyfill. Vex's hashes are the same
SHA-256 digests in a page as on a server, so entries prewarmed at build time
replay in the browser.

### Reactive reads (`refresh`)

An entry's `refresh` says when its answer is refreshed: `'snapshot'` (the
default) answers when asked; `'reactive'` answers again whenever a write lands
on a table the query reads, for as long as somebody follows it. The mode is
authored on a seeded entry — never generated (`REFRESH_MODES`, `isRefresh`,
type `Refresh`).

- **Following.** Pass `{ signal, onChange }` in `ExecuteOptions`: the returned
  promise is the first answer; every later answer that differs goes to
  `onChange` until `signal` aborts. One without the other follows nothing, and
  both are ignored for a snapshot entry. `onFollow` is called where a later
  answer can come, so a host that does not know the entry can tell. Over HTTP there is no callback, so
  `handleQuery(config, body, scope, live?)` takes an in-process `VexLive`
  (`{ signal, onChange, onFollow?, callerNow? }`), and the hono adapter reads
  `signal`, `onChange` and `onFollow` from the request's env under `VEX_LIVE_ENV` (the third argument of
  `app.request`) and answers `callerNow` itself, by asking `getScope`,
  `getPolicy` and `getPolicyForReach` again, in that order. What they
  answer then is what a request would get: no policy means the engine's own.
- **Once a minute** (`ttlMs`) who is following a read is asked again:
  `callerNow` answers the scope and policy of now, the read is built under that
  policy with those values, and its mapping reads them as `$.scope`. So a list
  of today's lessons is tomorrow's after midnight, a minute late at most (half a
  minute more where very many follow). The
  database is asked only where that gives another statement or other values (a
  new day, other roles), or a write that can have changed the rows was made:
  a read nobody wrote to costs no query however long it stays open. What
  `callerNow` leaves out stays as the call was given it; without `callerNow` all
  of it does. Where it throws, or its policy refuses the read, `rows.error` says
  so and the follower keeps its last answer: nothing is delivered, not after a
  write either, until a later minute answers. Where more than a hundred
  followers are due at one time, of whichever reads, they are not asked in one
  go: a part at a time, within half of `ttlMs`. So on a server with very many
  followers, who lost a role is given what a followed read answers for up to one
  and a half `ttlMs`, else for one. A host that has to end it at once aborts the
  read's `signal`.
- **Who says a table was written: the database.** Run
  `installChangeTriggers(pool, schema?)` after your migrations (moss does, in
  `nisc migrate`, and at boot under `migrations: 'apply'`; it is idempotent and
  takes up a table made since): every table of the schema then sends
  `pg_notify('vex_changes', …)` naming itself and the transaction, once per
  transaction that wrote rows of it. A `TRUNCATE` is always told; an `UPDATE`
  or a `DELETE` that matched nothing is not. Seeing the rows makes Postgres
  keep a copy of what each statement wrote. From its first followed read on, the engine listens
  on one connection of its pool (`createPgPool` and `createPglitePool` can; a
  `PgPool` of your own needs `listen`) and reads again every followed read of a
  table it is told of. So whatever wrote it shows at once: a vex mutation and
  what its triggers, cascades, rules and column defaults wrote, raw SQL, another
  process, an edit by hand. The handler also calls
  `engine.invalidate(tablesChangedBy(writes, schema), writes)` after every
  committed mutation, for the rows (below); the engine knows the transaction of
  each of its writes and does not read a table again for the database's word on
  it. `engine.invalidate(tables)` stays for a host that knows of a change no
  table records. A host hears the same word for state of its own with
  `engine.changes.watch` ([Engine methods](#engine-methods)).
- **A read straight after a write** in the same process shows what the
  write's triggers wrote to other tables, where vex can read the trigger: a
  trigger on `coupon_uses` whose body says `UPDATE coupons …` has `coupons`
  read again before the write answers, not when the database's word arrives a
  moment later. vex reads each trigger body when the engine reads the database
  and takes the table right after each `INSERT INTO`, `UPDATE`, `DELETE FROM`,
  `MERGE INTO` and `TRUNCATE`, with the write it makes there (an insert whose
  statement has `ON CONFLICT … DO UPDATE` may update too, a merge may do all
  three); then, in
  turn, what those tables' triggers for those writes take. A table a body only
  looks at is not read again. This is a hint, never the whole story: a trigger
  vex cannot read (one that is not plain plpgsql, or runs text as SQL, opens a
  `DO` block, uses `COPY` or `CREATE`, or names a function, procedure or view
  outside `pg_catalog`) adds nothing, and where the adapter has a change feed
  the engine names its table once with `console.warn`;
  what it wrote, and anything else a hint misses, shows when the database tells
  of it.
- **Where the database is not heard** (a table without the triggers or with one turned off, a pool that
  cannot listen, a pooler in transaction mode, a lost link) the engine reads
  Postgres's write counts for the followed tables once a minute in one query,
  and reads again the reads of a table whose count moved: a change shows within
  about a minute. It says so with `console.warn` once each time it stops being
  heard. Behind a pooler that
  costs a connection and up to 5 s of waiting each minute, as the link is tried
  again. Nothing is told of a write the trigger does not fire for
  (`session_replication_role = replica`: logical replication applying,
  `pg_restore --disable-triggers`). An adapter with no `changes` (not Postgres)
  says nothing of what was written: there every followed read is read again
  each minute. A read of a
  [view](#views) follows the tables under it, and a view whose answer moves with
  the database's clock (`now()`, `current_date`) changes with no write at all:
  take the day from `$scope`, and a recent stretch of time from
  [`ago(span)`](#agospan--the-rows-of-a-recent-stretch-of-time).
- **What a write leaves alone.** A followed read with a condition
  `column = value` (its own, or a row rule) is not made again by a write whose
  rows all have another value there, before and after it. So give a read of one
  person's rows that person's column, and write `where` or `onConflict` with it:
  an update by `id` alone does not say whose row it was. This goes for `text`,
  `uuid`, `integer`, `smallint` and `boolean` columns. Not for a
  [view](#views), nor for a table where a write may change other rows: one whose
  foreign keys pass the write on, one with partitions, children or rewrite rules,
  or one with a trigger that writes, names a function or view of yours, or is not
  plain plpgsql (a quoted name or a letter beyond ASCII in its body is enough).
  There every read of the table is made again.
- **The rows cache** is per engine, in process memory, sized by
  `QueryEngineConfig.rows`:

```typescript
type LiveRowsConfig = {
  ttlMs?: number;          // how long stored rows are trusted, and how often who follows a read is asked again; default 60_000
  changes?: {              // where the database's word of what it wrote is heard (Postgres)
    everyMs?: number;      // how often tables nobody tells of are counted, and a lost link opened again; default 60_000
    probeMs?: number;      // silence after which a notification is sent round the link to show it carries them; 0 never; default 600_000
    answerMs?: number;     // how long that notification may take to come back; default 5_000
  };
  maxEntries?: number;     // default 5_000
  maxBytes?: number;       // JSON length of stored results; default 64 MiB
  maxEntryBytes?: number;  // largest single result stored; default maxBytes / 10
  debounceMs?: number;     // burst window before followed reads refetch; default 10
};
```

A followed read's last rows are kept with its follow for as long as it is
followed, outside `maxEntries` and the byte bounds: a re-check compares
against them.

`engine.rows.stop()` ends every follow and closes the listening connection; it
settles once no read of a followed or stored result, and nothing of the listening,
is still out. A snapshot read of your own is yours to wait for. Close a PGlite
only after it has settled: one closed with a query still out blocks the process.

A reactive entry should `sort`, and reads time from `$scope`, never context:
context stays what the request said. A delivery whose `onChange` throws is
reported as `rows.error` and made again at the next refetch.
Design: [DESIGN.md](./DESIGN.md) **Reactive reads**.

### `ago(span)` — the rows of a recent stretch of time

```typescript
import { ago, scopeAt } from '@niscorp/vex';

const SCAN_MS = 15 * 60 * 1000;
await engine.execute(request, { scope: { scanFrom: ago(SCAN_MS) } });
```

`ago(span)` is a scope value that means "now minus `span` milliseconds, at the
moment the rows are read". A read uses it as any scope value: the entry above
filters `{ gt: ['scans.scanned_at', { $scope: 'scanFrom' }] }`. `span` is a
whole number of milliseconds above 0; any other is refused when vex runs the
read, with a `TypeError` that names the scope value (`The scope value
"scanFrom" is ago(0): ago takes a whole number of milliseconds above 0.`).
Under moss the app's `scope` hook is handed the same `ago` (moss DOCS,
`scope`).

**A window.** The value makes a followed read a window where it is the bound
of a `gt` or `gte` on a `timestamptz` column of one of the read's own `from`
tables, in the filter's top-level `and` or as the whole filter, and the read
has no `aggregate`, `groupBy` or `distinct`.

- The moment is taken each time the rows are fetched, and the read's key names
  the span, not the moment: callers whose other scope values are the same
  share one read.
- vex fetches that column beside the read's own fields, under
  `vex_window_<n>`, and takes it off the rows before anything else sees them.
- The read is fetched again on a write to its tables, as any followed read, or
  when its oldest row leaves the window: at the smallest value of the column,
  plus `span`, plus 1 ms. With no row, only a write fetches it again. Where that
  moment has already passed when the rows arrive, it is fetched once more at
  once.
- The minute's re-check (`ttlMs`) finds the same key and the same rows, and
  sends no query.

A phone screen that lists recent previews and recent scans this way makes one
query when a preview or a scan leaves its window, where a moment the app
computed itself cost two queries a minute.

**Anywhere else** — in an `or` or an `exists`, with `lt` or `lte`, in a join
condition or a row rule, where the same scope key is bound a second time, on a
column that is not `timestamptz`, or in a read with `aggregate`, `groupBy` or
`distinct` — the value is bound as the moment now − `span` when the scope is
given (the request, and each re-check that asks who is following), and a
followed read is fetched again at each re-check (`rows.ttlMs`, a minute), as
with a time the app computes itself.

A mapping reads the moment as `$.scope.<key>`, an ISO string, and a write binds
the moment it runs at. `scopeAt(scope, at)` answers the scope with each `ago`
value turned into its moment at `at` (epoch milliseconds), as an ISO string,
for code that reads scope values itself; it refuses a bad span the same way.

---

## Wiring the LLM agents

The engine consumes two hooks. Both are optional; supply them to answer
free-form requests.

```typescript
type GenerateDsl = (request: QueryRequest, schema: DatabaseSchema, caller: GenerationCaller) => Promise<Query>;
type MapToShape  = (rows: Row[], shape: unknown, intent?: string) =>
  Promise<{ ir: CompiledIr; config: unknown; transformed: JsonValue }>;

type GenerationCaller = {
  read: (dsl: Query) => Promise<{ rows: Row[]; sql: string; warnings: string[] }>;
  bindings: ScopeBinding[];   // { entity, field, key } — columns bound to scope keys the caller carries
};
```

- `generateDsl` runs on a cache miss; it must return a DSL that passes
  `QuerySchema`. To signal an impossible request, throw
  `new VexError('unsatisfiable', reason)` — the runtime negative-caches it.
- `mapToShape` runs when a shape is in play (the request's, or the stored one on
  a fingerprint-only replay) and the entry has no stored mapping; it returns a
  compiled Prism `ir`, the Prism `config` it was compiled from, and the mapped
  result. Both are stored with the entry only on a miss — a replayed entry that
  has none calls the hook every time.
  Without the hook the raw rows are returned.

You can implement these however you like. Vex also ships a **reference
implementation** built on `@niscorp/cortex` and `@niscorp/prism`, exported from
the `@niscorp/vex/agent` subpath (`@niscorp/cortex` is an optional peer, needed
only if you import it; the model client comes from `@niscorp/signal`):

```typescript
import { createQueryDsl, createShapeMapper } from '@niscorp/vex/agent';
import { createSignal } from '@niscorp/signal';

const llm = createSignal('openrouter', { apiKey, model: 'qwen/qwen3.8-27b' });

const generateDsl = createQueryDsl({ llm, queryJsonSchema: bare.getDslSchema() });
const mapToShape  = createShapeMapper(llm);

const engine = createQueryEngine({ adapter, generateDsl, mapToShape, cache });
await engine.introspect();
```

(`bare` is any engine — `getDslSchema()` needs no introspection, so
`createQueryEngine({ adapter })` is enough to read it from.)

- `createQueryDsl(config)` builds the `generateDsl` hook by running
  `vexQueryDslAgent`. It is built from a model and the DSL spec only — who it
  runs for arrives with every call. The agent reads the schema and the DSL spec
  as compact text — an entity per line with its relations and indexes, the DSL
  as types with every description — and, for a shape with declared fields, the
  stored fields those read. The engine calls the hook as
  `generateDsl(request, schema, caller)`: `schema` holds only the tables the
  caller's policy can read, and `caller.read(dsl)` runs a DSL through the
  engine's own pipeline under the caller's policy and scope values (`$context`
  binds NULL). That capability is the tools' only way to the database.
- `createShapeMapper(llm)` builds the `mapToShape` hook. A flat shape whose
  fields the first row carries, each plain one of the kind its example shows —
  plain fields by key, declared fields computed from the stored fields they
  read — is mapped by Prism with no model call. Any other shape (nested, a field
  the rows lack, a value of another kind) goes to Prism's `mappingAgent`, handed the request's intent and run on the rows
  before it is used: a mapping that fails there is written again, up to three
  attempts. `rowsFitShape` is still exported. The `@niscorp/vex/agent` subpath
  also exports `vexQueryDslAgent` itself, `createQueryTools` for customizing the
  tool set, and `describeCaller`, which turns `caller.bindings` into the
  context line the agent reads. A run of `vexQueryDslAgent` given no `caller`
  dep tells the model that nothing identifies the caller.

The reference query agent (`vexQueryDslAgent`, id `vex.query`) is a Cortex
agent whose envelope payload is a `QuerySchema` query, with six tools:

| Tool | Input | Purpose |
|------|-------|---------|
| `getSchema` | `{ entities? }` | Read the schema (optionally a subset) |
| `getSampleRows` | `{ entity, limit? }` | See real rows (default 5) |
| `getDistinctValues` | `{ entity, field, limit? }` | Field cardinality (default 20) |
| `describeField` | `{ entity, field }` | type, nullable, cardinality, null count, min/max |
| `testQuery` | the draft query itself (not wrapped) | Validate + compile + execute with synthetic params (LIMIT 5) |
| `cannotSatisfy` | `{ reason }` | Declare the request impossible (`createQueryDsl` aborts the run and throws `unsatisfiable`) |

Bounds: `stepCount(20)`, `outputRetries(3)` and `repeatedCalls(2)` stop conditions on the agent. Every
data-touching tool is a DSL run through `caller.read` — there is no SQL in the
tool set — so a sample row, a distinct value and a statistic are all things the
caller could have read. (If you build your own generator,
none of this applies — only the `Query` you return matters.)

`testQuery` executes drafts with **NULL synthetic params** — valid SQL against
a column of any type (Postgres infers from the column side), so a draft is
judged on executability, never on a guessed value's cast.

### `vexGuide()` — the exported agent-facing contract

Any agent that reads or embeds Vex endpoints should inject `vexGuide()` (a
string): the three request postures, fingerprint semantics, per-call context
values, reserved `sortBy`/`sortDir`, the response envelope, and discovery.
Attach it as a cortex tool `guide` or context producer. Apps never hand-write
their own Vex explanation — that is how docs drift.

---

## Framework adapters

Vex does not own a server, but ships thin adapters that expose a resource with a
discovery endpoint (`GET`) and a query endpoint (`POST`). Both are optional
sub-exports.

### Hono

```typescript
import { Hono } from 'hono';
import { vex } from '@niscorp/vex/hono';

const app = new Hono();

app.route('/api/orders/vex', vex({
  engine,
  entities: ['orders', 'order_items'],         // optional: restrict this resource
  getScope: async (c) => ({ accountId: await resolveAccount(c) }),
}));
```

The rest of `VexHonoConfig`, all optional:

| Option | Purpose |
|--------|---------|
| `locked` | Replay-only endpoint: no generation, no fingerprint management |
| `manageFingerprints` | `false` refuses `PATCH` and `DELETE` with 403 `locked` on an unlocked endpoint, which still generates. Default on: an unlocked endpoint with it on logs one warning as it is mounted |
| `getPolicy(c)` | Per-request `ScopePolicy`; governs reads, mutation replay and discovery on this endpoint. Returning `undefined` leaves the engine's policy and `mutations.policy` in force |
| `getPolicyForReach(c, reach)` | The same principal's policy at a reach an entry demands |
| `mutations` | `{ client, policy?, onWrite?, checkMovedRows?, answerReadableRows? }` — enables mutation replay; `policy` is the fallback when `getPolicy` is absent. A request that gets a policy from neither replays no write: a mutation fingerprint answers 500 |
| `onExecute` | The execution observer (see [Events](#events)) |

`vex` and `VexHonoConfig` are generic over the hono `Env`: `vex<AppEnv>({ … })`
hands `getScope`, `getPolicy` and `getPolicyForReach` a `Context<AppEnv>`, so
they read the host's typed context variables without a cast.

### Express

```typescript
import express from 'express';
import { vex } from '@niscorp/vex/express';

const app = express();
app.use(express.json());

app.all('/api/orders/vex', vex({
  engine,
  entities: ['orders', 'order_items'],
  getScope: (req) => ({ accountId: req.user.accountId }),
}));
```

`VexExpressConfig` also takes `locked`, `manageFingerprints`, `mutations` (`{ client, policy, onWrite?, checkMovedRows?, answerReadableRows? }`),
`getPolicy(req)`, `getPolicyForReach(req, reach)` and `onExecute`. These mean
what they mean for Hono: `getPolicy` governs reads, mutation replay and
discovery, and when it returns `undefined` the engine's policy and
`mutations.policy` stay in force. `PATCH` and `DELETE` carry no per-request
policy. Any method other than `GET`/`POST`/`PATCH`/`DELETE` answers 405.

### The endpoints

- **`GET`** → discovery JSON: `vex` protocol version, description, the filtered
  entities (fields, relations, row counts — the database's estimate of the
  whole table, left out where the policy reads the table under row rules), the
  request body contract (the three fingerprint postures), the protection
  summary (`protection: "all"|"some"|"none"`, `locked`), the fingerprint
  overview (`[{ fingerprint, kind, protected, schemaFresh, intent, createdAt,
  lastUsedAt, context, shape|effect }]` — `context` is the derived, typed input
  signature; `effect` summarizes a write), and the full DSL JSON Schema. A
  client or agent can read this to learn how to call the resource — and exactly
  what each fingerprint takes. Each is listed only where the policy it runs
  under lets it run. Entities and read entries go by the policy a query there
  runs under: the per-request policy when there is one, otherwise the engine's
  (`createQueryEngine({ scope })`). A write entry goes by the policy its write
  runs under, `mutations.policy` (the per-request policy on an adapter with
  `getPolicy`).
- **`POST`** → runs a query OR replays a write, one body shape. A
  `fingerprint` naming a `kind: 'mutation'` entry dispatches to the write
  pipeline (when `mutations` is configured); anything else is the read path
  (fingerprint replay, generation, or named slot); scope comes from
  `getScope`. Returns `{ status, body }` mapped to the HTTP response —
  unknown fingerprint → 404 `cache_miss`, protected mismatch → 409
  `fingerprint_protected`, a write with missing context → 400
  `missing_context` with the full derived signature in `details.expected`,
  other `VexError`s (including `locked` and `scope_denied`) → 400 with
  `{ error, message, details }`. A body that is not JSON → 400
  `invalid_request` (`Body must be JSON`): the Hono adapter parses the body
  itself and never reads the content type, so JSON sent as `text/plain` is
  read; the Express adapter is handed `req.body` as the host's parser left
  it. A reach the host cannot serve for this
  principal → 403 `scope_denied`. 500s are the host's faults: `missing_scope`
  (key names stay in the log), an entry demanding a reach with no
  `policyForReach`, a mutation fingerprint on a handler with no `mutations`
  configured, and unexpected errors, a context value that does not fit its
  column among them. The log line of an unexpected error carries its code,
  message and stack, and the SQL text where the driver's error carries it
  (PGlite's does, node-postgres's does not); never the error object, which can
  hold the statement's bound values.
- **`PATCH`** with `{ fingerprint, protected }` → flip the protection bit.
  **`DELETE`** with `{ fingerprint }` → evict (a protected entry, read or mutation,
  is refused with 409 `fingerprint_protected`). Both are refused with 403 `locked` on a
  locked endpoint, or one with `manageFingerprints: false`, and answer 404
  `cache_miss` for an unknown fingerprint. Otherwise they check nobody: no
  policy, no scope. Whoever reaches the endpoint can unprotect any entry, a
  seeded one included, and delete it; the adapter logs one warning saying so
  when it mounts such an endpoint. An agent's endpoint that generates but
  should manage nothing sets `manageFingerprints: false`.
  Fingerprints ride the body — names contain `/` — and a body that is not
  JSON, or carries no fingerprint, is a 400 `invalid_request` before anything
  else is checked.

Under the hood all of these call the framework-agnostic `handleDiscovery` /
`handleQuery` / `handleFingerprintPatch` / `handleFingerprintDelete` from
`handler.ts`, which you can use directly with any framework. A handler config
with `locked: true` makes the whole endpoint replay-only.

---

## Events

Pass `onEvent` to observe the pipeline. Every event is a discriminated union
member on `type`:

```typescript
import type { VexEvent } from '@niscorp/vex';

const onEvent = (e: VexEvent) => {
  switch (e.type) {
    case 'query.start':  /* intent, shape, fingerprint, entities */ break;
    case 'query.cache':  /* hit, fingerprint, replaced */ break;
    case 'query.dsl':    /* dsl, agentMs */ break;
    case 'query.sql':    /* sql, warnings */ break;
    case 'query.rows':   /* count, executionMs */ break;
    case 'query.mapped': /* mappingMs */ break;
    case 'query.done':   /* totalMs */ break;
    case 'query.error':  /* code, message */ break;
    case 'rows.evict':   /* reason: 'capacity' | 'oversized', bytes */ break;
    case 'rows.error':   /* message, code, fingerprint — a followed read could not be asked for again, refetched or delivered; the last good answer stands */ break;
    // llm.request / llm.response — only if you emit them from your LLM wrapper
  }
};

const engine = createQueryEngine({ adapter, onEvent });
```

The `llm.request`/`llm.response` variants exist for callers that wrap their LLM
client to record a transcript (the dev server does this to write a full debug
log); the engine itself emits the `query.*` and `rows.*` events.

### The execution observer

`onExecute` (handler config; the hono and express adapters pass it through) fires once per
`handleQuery`, read or write, after the outcome is known:

```typescript
type ExecuteRecord = {
  kind: 'query' | 'mutation';
  status: 'ok' | 'error' | 'refused';   // 200 | anything else | 403
  fingerprint?: string;
  reach?: string;
  cacheHit?: boolean;                   // reads
  rows?: number;                        // returned (reads) or written (mutations)
  startUnixNano: number;
  endUnixNano: number;
  scope: ScopeValues;
};
```

With no observer the record is not built. A listener that throws is logged and
contained. `startUnixNano` is epoch nanoseconds read from a millisecond clock;
`endUnixNano` adds the elapsed time from a monotonic clock, so their difference
is a sub-millisecond duration while each value alone is millisecond-accurate.

---

## Error handling

`execute` throws `VexError` on failure (the framework handlers convert these to
HTTP responses). Missing context is **not** an error — it returns an empty
response with `meta.missingContext`.

```typescript
import { VexError } from '@niscorp/vex';

try {
  const res = await engine.execute(request, { scope });
} catch (err) {
  if (err instanceof VexError) {
    // err.code, err.message, err.details
  }
}
```

Under `require`, each entry point carries its own copy of the class. An error the
engine itself throws is an `instanceof` the `VexError` exported beside it; one made
by a hook from `@niscorp/vex/agent` (`agent_failed`, `unsatisfiable`) is not — it
has the same `name`, `code` and `message`, so read `err.code` there. The framework
handlers recognise both.

`VexError.code` is one of:

| Code | Meaning |
|------|---------|
| `invalid_request` | The request failed Zod validation |
| `invalid_dsl` | The analyzer rejected the resolved query (cartesian product, nesting, etc.) |
| `missing_scope` | A `$scope` slot the host did not fill. The host's fault, not the request's: the HTTP handler answers 500 and keeps the key names in its log |
| `scope_denied` | An entity is denied by the scope policy (`VexScopeError`). `err.entity` names the entity |
| `missing_context` | A required context value was absent. Reads surface it softly via `meta.missingContext`; a WRITE hard-400s with the full derived signature in `details.expected` |
| `execution_error` | Schema not loaded, or a database/runtime failure. Also a batch whose `$returned` found no row, or several, where it needs exactly one — `details: { returned, rows }`, nothing written |
| `agent_failed` | Generation was needed and there is no `generateDsl` hook, or the reference agent's run failed |
| `cache_miss` | A fingerprint was sent alone and nothing is stored under it |
| `fingerprint_protected` | A protected entry was asked to change: a named-slot request that no longer matches its stored one |
| `locked` | A replay-only call (`locked: true`) would have needed generation |
| `unsatisfiable` | The agent declared the request impossible (negative-cached) |

---

## Local development

The package ships a Postgres-backed dev environment and a runnable HTTP server.

### Database

```bash
pnpm --filter @niscorp/vex docker:up     # pgvector/pgvector:pg16 on host port 5433
pnpm --filter @niscorp/vex seed          # idempotent schema + sample data
pnpm --filter @niscorp/vex docker:down
```

The dev database is `vex_dev` (user/pass `vex`/`vex`), exposed on **5433** to
avoid clashing with a local 5432. `scripts/init.sql` runs on first boot; `seed`
loads a realistic schema (customers, orders, products, categories, reviews, …)
including a vector column for semantic search.

### Environment

`.env` (see `.env.example`):

```bash
OPENROUTER_API_KEY=     # enables the query + mapping agents
OPENAI_API_KEY=         # enables embeddings (text-embedding-3-small) for semantic search
```

The dev server also reads `DATABASE_URL` (default
`postgresql://vex:vex@localhost:5433/vex_dev`), `PORT` (default 3456), and
`VEX_CACHE` (`memory` | `postgres`) with `VEX_CACHE_SCHEMA` / `VEX_CACHE_TABLE`.

### Run the server

```bash
pnpm --filter @niscorp/vex dev:server
```

It seeds if needed, introspects, wires the reference agents when
`OPENROUTER_API_KEY` is set (falling back to deterministic-only otherwise),
mounts several scoped resources via the Hono adapter, and logs per-stage timing
to the console and a full LLM transcript to `logs/vex-debug.log`. `GET` any
endpoint for discovery; `POST` to query.

### Tests

```bash
pnpm --filter @niscorp/vex test
```

Unit tests (schemas, discovery, scope, hashing, resolver, analyzer) need no
database or LLM. Integration tests (introspection, compilation, execution, cache
backends, handlers) run against the seeded Postgres.
