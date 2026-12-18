# Tide — API Reference

Every symbol the package exports, and what it promises. See [DESIGN.md](./DESIGN.md) for why the shapes are these shapes.

## Contents

- [createTide](#createtide)
- [The reflex](#the-reflex)
- [Triggers](#triggers)
- [Drafts](#drafts)
- [Policy](#policy)
- [Templates and `$`](#templates-and-)
- [The fact](#the-fact)
- [Verbs](#verbs)
- [The ledger](#the-ledger)
- [Events](#events)
- [The seams](#the-seams)
- [The store contract](#the-store-contract)
- [The Postgres store](#the-postgres-store)
- [The driver](#the-driver)
- [When a write owes a notification](#when-a-write-owes-a-notification)
- [Occurrence math](#occurrence-math)
- [The reflex agent](#the-reflex-agent)
- [Errors](#errors)

Five entry points: `@niscorp/tide` (everything below unless it says otherwise),
`@niscorp/tide/agent`, `@niscorp/tide/testing`, `@niscorp/tide/postgres` and
`@niscorp/tide/migrations`. `zod` is the one required peer. Two peers are
optional: `@niscorp/cortex`, imported by `/agent`, and `@niscorp/strata`, by
`/postgres` (and named, as a type, by `/migrations`).

`@niscorp/tide/migrations` is tide's grammar for a host that keeps reflexes or
drafts as documents: `TIDE_GRAMMAR`, the strata sequence `nisc.tide` with the
documents `reflex` and `draft`, and `TIDE_SCHEMAS`, each document's schema. A
document is kept with the grammar it was written at and upgraded where it is
read. Version 1 adds a weekly clock on several weekdays; it rewrites no
document, and a reader at 0 refuses one that uses it.

---

## createTide

```typescript
const tide: Tide = createTide(config: TideConfig);
```

```typescript
type TideConfig = {
  store: TideStore;                      // required
  transform: TransformFn;                // required — (config, source) => value
  select?: SelectFn;                     // required only if a reflex has a selection
  effects?: EffectRegistry | ((as: string | undefined) => EffectRegistry);
  actor?: (as: string | undefined) => unknown;   // default: the `as` string itself
  maxChainDepth?: number;                // default 24 — a fact deeper than this is parked
  maxChainFacts?: number;                // default 10 000 — facts one chain may mint beneath its root; the rest are parked
  storeUnwatchedWrites?: boolean;        // default true — false drops a write fact no loaded reflex could watch
  maxFanOut?: number;                    // default 10 000 — rows one selection may return; a run whose selection returns more is skipped
  leaseMs?: number;                      // default 300 000 — how long a claim is good for
  onEvent?: (event: TideEvent) => void;
};
```

`effects` may be a function of the reflex's `as`, which is how a host builds a
per-identity registry. Load-time verification sees the union across every
declared identity, so an unregistered effect is still caught before it runs.

`onEvent` hears every fact the ledger admits — `fact.ingested` whether the host
ingested it, a handler emitted it or a run settled — and every one it refuses on
its `dedupeKey`, as `fact.deduped`. All three paths go through one door in the
engine, and a fact written inside a transaction is announced only once that
transaction commits, so an event always describes a row that exists.

`storeUnwatchedWrites: false` is for a host whose ledger is not its audit log.
`ingest` then returns `undefined`, stores nothing and announces nothing for a
`write` fact whose entity (and op) no loaded reflex's trigger names. It asks
only that — it ignores `enabled`, arming and `as` — and it drops nothing while
no reflexes are loaded. Signal and manual facts are always stored.

`leaseMs` is the recovery story for a process that dies between the effect and
the record. A task still `claimed` past its lease is claimable again; the
fencing token is what makes that safe. An effect whose `timeoutMs` is not
shorter than the lease can still be running when another instance claims its
task again, so `load` names each such reflex in `warnings`; it loads it all
the same. With a `clock` passed to `advance`, as the driver does, a task's
lease starts as its effect starts rather than when its claim was made.

---

## The reflex

```typescript
type Reflex = {
  id: string;                 // unique; a tenant's reflex is the tenant's own row
  intent: string;             // one factual sentence, in the operator's language
  on: Trigger;
  as?: string;                // opaque identity; the host resolves it
  params?: Record<string, unknown>;      // authored knobs, visible as $.params
  select?: {
    query: unknown;           // opaque — a template: evaluated by `transform`, the result handed to the `select` seam
    mode: 'each' | 'batch';   // default 'each'
    unitKey?: string;         // required for 'each' — the idempotency grain
  };
  when?: unknown;             // predicate template; FACT triggers only
  effect: { name: string; input?: unknown };
  policy: Policy;
  enabled: boolean;           // default true — a switch, not part of the version
};
```

`ReflexSchema` parses it; `ReflexInput` is the input type (defaults not yet
applied — `policy`, `enabled` and `select.mode` may be omitted). The parts are
exported too: `SelectionSchema`, `EffectRefSchema`, `TriggerSchema` and its
members (`ClockTriggerSchema`, `ClockRecurringSchema`, `ClockOnceSchema`,
`WriteTriggerSchema`, `SignalTriggerSchema`, `RunTriggerSchema`,
`ManualTriggerSchema`), `ClockUnitSchema`, `TimeZoneSchema`, `OpSchema`, `WEEKDAYS`,
`PolicySchema`, `RetrySchema`, `FactInputSchema` and `FactKindSchema`, with the
types `Selection`, `EffectRef`, `Trigger`, `Clock`, `ClockRecurring`,
`ClockOnce`, `Op`, `Weekday`, `Policy`, `Retry`, `FactInput` and `FactKind`.

A clock's `tz` is a zone `Intl` knows (`TimeZoneSchema`) — an IANA name, in any
case, or an offset such as `+01:00`: any other is refused where the reflex is
parsed, since it would throw wherever the clock is read.

A host that keeps reflexes its people wrote parses them with only the trigger
kinds it offers, as a draft is parsed:

```typescript
reflexSchemaOf(choice?: { triggers?: readonly ReflexTrigger[] }): z.ZodType<Reflex, ReflexInput>
REFLEX_TRIGGERS                         // 'clock' | 'write' | 'signal' | 'run' | 'manual' → its schema
```

`reflexSchemaOf()` is `ReflexSchema`; it throws a plain `Error` on an empty
`triggers` list, and keeps the reflex's own rules.

**Load refuses**, in one pass: a reflex that does not parse, a duplicate id, an
unregistered effect, `when` on a non-fact trigger, `each` mode with no
`unitKey`, a run subscription to a reflex that is not
loaded, and an **unguarded cycle** — a loop on which no reflex has a `select`
or a `when`. By default one such reflex refuses the whole load. With
`load(reflexes, { isolate: true })` each is left out alone — with every reflex on
an unguarded cycle, and any reflex left watching the run of one left out — and
the rest load; the report's `refused` gives one entry for each reason a reflex
was left out (`LoadRefusal`), so a reflex with two faults is in it twice. That
is for a host whose reflexes are its people's rows. It keeps one person's bad
reflex from stopping another's only where the host owns the ids (a duplicate
leaves out every reflex after the first) and one person's triggers never wake on
another's writes (every reflex on an unguarded cycle is left out, whoever's it
is).

**`enabled` is the host's.** Tide reads it off the reflex it is handed and
holds no copy. To pause an automation, write your own row and `load` again.

---

## Triggers

```jsonc
// the clock — recurring
{ "clock": { "every": "day" | "week" | "month" | "year",
             "on": 1..31 | "mon".."sun" | ["mon", …] | "MM-DD",   // omitted for `day`
             "at": "HH:MM", "tz": "Europe/Vienna" } }

// the clock — one shot; seconds optional
{ "clock": { "at": "2026-09-14T09:00", "tz": "Europe/Vienna" } }
{ "clock": { "at": "2026-09-14T09:00:30", "tz": "Europe/Vienna" } }

// a timer — in a DRAFT only (ReflexDraftSchema), never stored: anchorDraft
// fixes it to a one-shot clock when the draft is saved
{ "timer": { "hours": 0, "minutes": 5, "seconds": 0 } }        // each optional, > 0 in total

// a write somebody made (pushed by the host)
{ "fact": { "entity": "invoices", "op": "insert" } }   // `op` optional

// an external event, on a named intake
{ "fact": { "signal": "stripe" } }

// another reflex's run settled — fan-in and dependency
{ "fact": { "run": "billing.charge-due" } }

// only by hand
{ "manual": {} }
```

**Clock semantics.** Occurrence identity is *local calendar fields* — `2026-03`
for monthly, `2026-03-07` for daily/weekly, `2026` for yearly. A DST transition
can move the instant a key fires at but cannot mint a second key or lose one.
Day-31 clamps to month end (February bills on the 28th). An erased
spring-forward local time shifts past the gap; an ambiguous fall-back time takes
the first occurrence. Both match Temporal's `disambiguation: 'compatible'`, in
every zone, those at +12 and +13 (Auckland, Chatham) included.

A clock reflex with **no arming time** establishes its baseline on the first
`advance` and mints nothing — materializing from the epoch would backfill decades.
Pass `load(reflexes, { at })` to arm it at a known moment.

**A paused clock does not replay its pause.** A disarmed reflex materializes
nothing, and its watermark is moved to the moment it was turned off and again
when it is turned on, to the `at` of the load that turned it on or, without
one, to the first `advance` after that load: eight days paused is eight days of nothing, not
eight occurrences waiting to be minted the moment it comes back. A clock whose
schedule changed starts the same way, from the `at` of the load that changed it
or the first `advance` after, also across a restart: the store keeps which
clock, on or off, the watermark was written under. A watermark another process
wrote under its own definition of the clock (the old one, still running during
a deploy) is taken back at once until this definition has a start, and after
that at its next occurrence, so two processes do not move it back and forth.
Otherwise the watermark is
written only when an occurrence is made or skipped, so an `advance` with
nothing due writes no state.
A reflex that *enters* the loaded set re-baselines to the `at` passed to `load`,
for the same reason: coming back is not the same as never having left.

**A restart re-baselines too, unless the load says `resume`.** An engine knows
only what it has loaded itself, so after a restart every reflex enters the set
and the downtime is passed over: a daily reflex down three days runs nothing
for them, and a one-shot clock due during the restart never fires.
`load(reflexes, { at, resume: true })` hands the downtime to each reflex's
`catchUp` instead: a reflex this engine has never loaded keeps the watermark
the store has. One left out of a load and brought back by the same engine
still re-baselines. Pass it on the load a process makes when it starts — not
on an engine made for each request, whose every load would then run what was
missed since the one before.

**There is no poll.** A data change is a write fact the host pushes when it
sees its own write; an external source with no write choke point enters through
an importer that ingests write facts at the door. A poll could only re-discover
what was already pushed, one interval late — see `DESIGN.md`.

---

## Drafts

A draft is a reflex as it is written, before it is saved: `id`, `intent`, `on`
and `effect` — nothing that is the host's (`as`, `policy`, `enabled`). It is the
shape the [reflex agent](#the-reflex-agent) answers with. Its `id` is a short name
the agent makes up and never asks for; a host may store the reflex under an id of
its own.

```typescript
draftSchemaOf(choice?: DraftChoice): z.ZodType<ReflexDraft>
type DraftChoice = {
  triggers?: readonly DraftTrigger[];   // 'clock' | 'timer' | 'write' | 'signal' | 'run' | 'manual' — default: all six
  fields?: readonly DraftField[];       // 'params' | 'select' | 'when' — default: none
};
ReflexDraftSchema                       // draftSchemaOf() — every trigger kind, no extra fields
DRAFT_TRIGGERS                          // trigger kind → its schema
TimerSchema, TimerTriggerSchema         // { hours?, minutes?, seconds? } — non-negative integers, > 0 in total
```

`draftSchemaOf` throws a plain `Error` on an empty `triggers` list. The draft
schemas keep the reflex's own rules: `when` on a non-fact trigger and `each`
with no `unitKey` are refused.

```typescript
anchorDraft(draft: ReflexDraft, anchor: { at: number; tz: string }): Reflex
timerMs(timer: Timer): number
```

`anchorDraft` turns a draft into a stored reflex at the moment it is saved. A
`timer` becomes a one-shot clock at `anchor.at` plus its length, rounded **up**
to the whole second, as a local date-time in `anchor.tz` — or, where that local
time names another instant (the hour a clock turns back shows twice, and a local
time there names its first pass), in `UTC`, which names every instant once. Any
other trigger passes through. The result is parsed by `ReflexSchema`, so defaults are applied
and a bad draft throws. The host adds `as` afterwards.

---

## Policy

```typescript
type Policy = {
  retry?: { max: number; backoff: 'fixed' | 'exponential'; baseMs: number };  // default max 3 / exponential / 60s
  timeoutMs: number;        // default 30 000
  overlap: 'skip' | 'allow';   // default 'skip'
  catchUp: 'run' | 'skip' | 'latest';   // default 'run'
  lateMs: number;           // default 3 600 000 — only `catchUp: 'skip'` reads it
  order: 'any' | 'serial';  // default 'any'
};
```

- **retry** — bounded. `max` is retries *after* the first attempt; exhausting
  them parks the task `failed`, terminal and visible, exitable only by `retry()`.
- **overlap: 'skip'** — refuses to start a run while the previous one is
  unsettled. The skip is a recorded run row with a note, never an absence.
  It governs **repeats**: a clock occurrence and a `manual` fact are the same
  intent coming round again. A `write`, `signal` or `run` fact is a distinct
  event that exists exactly once, so it always opens a run whatever this says —
  discarding it would be data loss, and the tool for bounding concurrency
  without discarding is `order: 'serial'`, which queues.
- **catchUp** — after downtime: `'run'` opens a run for every missed occurrence,
  `'latest'` fires only the most recent, `'skip'` fires only what is inside
  `lateMs`. Every decision leaves a run row saying which happened.

  `overlap` is then asked of each run `catchUp` opens, and the two defaults meet
  here. Occurrences missed together come due in one `advance` and are repeats of
  one another, so under `overlap: 'skip'` the **oldest** runs and every later
  one, the one that is on time included, is recorded `skipped` with an overlap
  note and a `run.skipped` event. The report's `skippedOccurrences` counts
  catch-up decisions and does not count those. To run each missed occurrence,
  say `overlap: 'allow'` (with `order: 'serial'` they run one task at a time); to
  run only the newest, say `catchUp: 'latest'`. `catchUp: 'skip'` meets the same
  rule when `lateMs` spans more than one occurrence.
- **order: 'serial'** — one in-flight task at a time for that reflex. Enforced
  inside the claim, not by a filter applied around it.

**There is no `coalesce`.** It cost two port methods, a table, an exactly-once
promise and a `DELETE … RETURNING` on every `advance`, and nothing ever set it. A
digest that genuinely needs batching is a *delayed run*: the first fact of a
group mints one at `now + window` under `cause: 'coalesce:<key>:<start>'`, the
rest collide on `UNIQUE(reflexId, cause)` and are refused, and when it comes due
the reflex selects what changed. Mechanisms that already exist, and no table.

---

## Templates and `$`

A template is a transform-config slot inside a reflex — `effect.input`, `when`
and `select.query`. Tide stores, diffs and hashes them but never interprets
them: they go to the `transform` seam verbatim (under moss, Prism —
`evaluate` from `@niscorp/prism` fits the seam as it is).

What tide puts in `$` itself is plain JSON: a fact carries no key for a value
it was never given, in the memory store as in a database. What the host handed
over is the host's — a `row` its `select` answered, a write fact's `row`, a
signal's `payload`.

```
$ = { params,        // the reflex's knobs
      occurrence?,   // clock runs: { key, at }
      fact?,         // fact runs: the fact
      facts?,        // runs carrying more than one fact, in `at` order
      row?,          // per-unit in `each` mode
      rows?,         // in `batch` mode
      now }          // the advance's LOGICAL now — never a wall-clock read
```

Truthiness is one predicate, shared by the matcher and by `preview`: `false`,
`null`, `undefined`, `0`, `''` and `[]` are all falsy, so a `when` that
previews as "this will fire" fires.

The honest cost of opacity: a typo'd `$ref` cannot be caught at load. It
surfaces at `preview()` — which is why preview is the authoring loop's inner
verb — and, if it slips through, on the task's `error`.

---

## The fact

The public intake contract. Anything that can produce this shape can drive tide.

```typescript
type FactInput = {
  kind: 'write' | 'signal' | 'manual' | 'run';
  entity?: string;  op?: 'insert' | 'update' | 'delete';  row?: Record<string, unknown>;
  name?: string;    payload?: unknown;                    // signal
  reflex?: string;  runId?: string;  occurrence?: string;
  stats?: { total: number; done: number; failed: number };  // run
  target?: string;  by?: string;                          // manual (via `fire`)
  at: number;                 // supplied by the caller — tide reads no clocks
  notBefore?: number;         // a delayed fact: timers as data
  dedupeKey?: string;         // a repeat is refused — no row, a `fact.deduped` event; not an error
  cause?: string;             // set by tide when an effect emits
};
```

**The union is enforced end to end.** A `write` needs an `entity`, a `signal` a
`name`, a `manual` a `target`, a `run` both `reflex` and `runId` — and each
refuses the key fields of the others (`entity`, `name`, `target`, `runId`; a
`signal` also refuses `op`). The rest are not checked by kind: a `write`
accepts `payload`, `reflex`, `stats` and `by`. `{ kind: 'write' }` with no entity
is refused by `ingest`, so the producer learns its fact could never wake anything.

**Ops are distinct stimuli.** "Only on create" is `op: 'insert'`. Things that
happen exactly once ride inserts naturally when the domain models intent as
rows: a receipt follows a *payment* (inserted once), not "invoices where status
= paid" (a state every later edit still satisfies). Where a domain does hang
state on a wide row, the guard is the selection — ask "is there work left to
do", not "is the row in state X".

**`notBefore` needs no cancel API.** The reflex it wakes re-checks reality
through its selection, and zero rows is an ordinary outcome. Reality is the
cancellation token.

**Dedupe is keyed on `(kind, entity, name, dedupeKey)`.** `entity` is in the key
because two sources over different tables whose event ids happen to agree are
not duplicates of each other, and without it one of them loses its rows. The
identity `ingest` is given is not in the key: a `dedupeKey` is unique across
the whole ledger, so two tenants ingesting the same event id under one kind,
entity and name keep only the first. A host whose keys are unique only within
a tenant puts the tenant in the key (`'tenant-a:evt_1'`).

---

## Verbs

```typescript
load(reflexes, options?: { at?: number; isolate?: boolean; resume?: boolean }): Promise<LoadReport>
```
Validates, hashes versions, derives and verifies the graph, and arms. `at` is
the host's boot time; arming persists, so a restart does not reopen the past.
`resume` is under [Triggers](#triggers): what a restart does to the occurrences it
missed. Loads run one at a time, in the order they are called: a second call
resolves after the first, and the set it was given is the one loaded. An
`advance` makes its clock occurrences between loads, never during one. Before
the first load, `advance` matches no fact and fans out no run; both wait for it.
`LoadReport` carries `{ loaded, cycles, blind, warnings, refused }` — guarded
cycles are legal and reported; effects with no `writes` are reported as
blind edges; `warnings` names a reflex that subscribes to its own run, a
reflex whose `timeoutMs` is not shorter than `leaseMs`, and a one-shot clock
whose date does not exist (`2026-02-30`), with the day it fires on (2 March);
`refused` has one entry for each reason `isolate` left a reflex out, as
`{ reflexId, code, message }` (`reflexId` is undefined for one with no string
`id`),
and is empty without it. Calling it again is how a host changes what is running,
including turning one off. The tasks of a reflex left out are not claimed until
a load brings it back, so they spend no attempt while it is away.

```typescript
ingest(fact: FactInput, options?: { as?: string; cause?: string; depth?: number }): Promise<Fact | undefined>
```
One write. Undefined means a `dedupeKey` collision — a refusal, not an error,
announced as `fact.deduped` so a repeat is never mistaken for silence — or,
under `storeUnwatchedWrites: false`, a write nothing watches, dropped silently.
A fact that does not parse throws `invalid_fact`, and so does a `run` fact: tide
mints one when a run settles, and one ingested would forge that settlement.
Matching happens in `advance`, against whatever is loaded when the fact comes
due, which is what lets a delayed fact meet the reflexes of the day it fires.

**`as` is whose fact this is**, and it is the tenant boundary at the intake. A
fact is only ever offered to reflexes running under the SAME identity, so a
webhook ingested for one tenant cannot wake another tenant's reflex on the same
signal. It is a second argument rather than a field on the fact because the
fact shape is what a webhook body parses into: an identity a caller can choose
is not an identity.

The rule is strict, and a `manual` fact keeps it too — a fact with no identity
reaches only reflexes with no identity. A single-tenant host names no `as` anywhere and is unaffected;
a multi-tenant host that forgets one gets silence rather than a leak. An event
that genuinely concerns every tenant is ingested once per tenant, by the only
party that can know which those are.

**`cause` and `depth` are the chain thread**, and they exist for one producer: a
bridge that mints an effect handler's own writes back in as facts. It forwards
the task's `ctx.depth` (and a `cause`) with the write, so the chain ceiling
survives the trip through the host's database instead of resetting at every
hop. Like `as`, they are the host's word at the door — a `cause` that arrived
inside the fact is discarded. Anything else ingests with neither: `depth`
defaults to 0.

```typescript
advance(options: { now: number; limit?: number; clock?: () => number }): Promise<AdvanceReport>
```
Materialize → match → fan out → claim → execute → settle. Idempotent and
safe to run concurrently. `limit` (default 100) bounds facts, fan-outs and
claims per pass. A chain advances one hop per call, so the driver drains to quiescence and
then sleeps until `nextDue`.

The tasks of one claim run one after another, and their leases start at
`now`, so a task late in a slow pass can start after its lease has run out,
when another instance may have claimed it again. `clock` is the host's clock:
given one, each task's lease starts again, from `clock()`, just before its
effect (never to end before the claim's, should the clock read earlier), and the effect runs only if the task is still this claim's. A task
another instance took back is left to it. That is one more write per task.
The driver passes its own `now`; without `clock`, nothing is renewed. The
guarantee assumes the instances' clocks agree to within `leaseMs − timeoutMs`,
as the lease already does.

```typescript
type AdvanceReport = {
  now: number;
  materialized: number; skippedOccurrences: number;
  factsMatched: number; runsCreated: number; tasksCreated: number;
  executed: number; succeeded: number; failed: number; retrying: number; reclaimed: number;
  runsSettled: number; parked: number;
};
```

```typescript
nextDue(now: number): Promise<number | undefined>
```
The next instant at which `advance` can make progress: an undelivered fact's
`notBefore ?? at`, a pending run's `dueAt`, a waiting task's backoff, a claimed
task's lease lapse, a loaded clock's next occurrence. `undefined` means nothing
is scheduled — sleep until an `ingest`. The timer is the driver's; tide still
reads no clock.

```typescript
reflexes(): readonly Reflex[]
```
What is loaded now, as parsed.

```typescript
fire(reflexId, { now, input?, by? }): Promise<Fact | undefined>
```
Sugar over `ingest`: mints a `manual` fact aimed at one reflex, under that
reflex's own `as`, with `input` as its `payload` and `by` (default `'operator'`)
recorded. Works on a
**disarmed** reflex — arming gates triggers, not people. Throws
`unknown_reflex` when the reflex is not loaded.

```typescript
retry(taskId, now): Promise<boolean>
```
Reopens a `failed` task **and rewinds its run** from `settled` back to `fanned`,
in one transaction, so the next `advance` actually claims it. The task comes off
the run's `failed` count whether or not the run had settled, so retrying several
tasks at once, or one while the run is still going, leaves the counts true.
`false` when the task does not exist or is not `failed`. The run keeps
`drained`, so re-settling does not announce a second time: the digest that
already went out saying twelve failed is not sent again.

```typescript
preview(reflexId, { now, fact? }): Promise<PreviewReport>
```
Runs the real pipeline against real data and stubs exactly one function, the
effect executor. Writes nothing. Returns the occurrence or fact, the selected
rows by name, each unit's resolved input, and whatever the handler's `preview`
hook renders. For a clock reflex the occurrence is the most recent one at or
before `now` (for a one-shot, its one date, even when that is still ahead),
whether or not the reflex was armed then or is enabled now, so an `advance` at
the same `now` may create no run. `fired` is `false`, with a `reason`, when
`when` does not match the `fact` passed in or the fan-out fails (the selection
throws, a unit key repeats); `true` does not say a run is due.

```typescript
graph(): GraphReport      // { edges: { from, to, via }[], cycles, blind, errors, refusals, warnings } over what is loaded
sweep(now, retention): Promise<number>   // { facts?, runs?, tasks? } horizons in ms
```

---

## The ledger

Three readable row kinds, all reachable through `tide.ledger` and — under a host
that exposes the tables — through ordinary queries.

```typescript
tide.ledger.runs(filter?)      // { reflexId?, limit? } — newest first
tide.ledger.run(id)
tide.ledger.tasks(filter?)     // { runId?, reflexId?, state?, limit? }
tide.ledger.task(id)
tide.ledger.facts(filter?)     // { reflexId?, limit? } — newest first; `reflexId` keeps run and manual facts naming that reflex
tide.ledger.fact(id)
tide.ledger.causeChain(factId)     // walks `cause` upward — the fact first, then its ancestors
tide.ledger.releaseParked(factId)  // let a parked fact through, once; false if it is not parked
```

- **fact** — everything that arrived: the `FactInput` plus `id`, the `as` it
  was minted under, `depth`, `deliveredAt`, any `parked` reason and `released`
  override, the `root` of its chain and (on a root) its `descendants` count.
  `depth` counts the hops from the start of a chain: a fact a handler emits or
  a settled run mints is one deeper than the task or run it came from, and
  `ingest` stores the `depth` it is handed. `deliveredAt` is the `now` of the
  `advance` that offered the fact to every loaded reflex, set whether or not
  one matched. `root` is the id of the fact that started the chain, and that
  fact itself has none.
- **run** — one activation: cause, version hash, the identity it ran `as`, what
  the selection returned, the counts, the outcome. A run's `cause` is
  `occurrence:<key>` or `fact:<id>`; a fact's is `task:<id>` when a handler
  emitted it and `run:<id>` when a run's settlement minted it.
- **task** — one unit of effect work: unit key, pinned `env`, attempt count,
  lease, last error, `output`. `unit` is the row's `unitKey` value as a string
  in `each` mode, and `''` for a `batch` run and for a run with no selection.
  `claimedUntil` is when the lease lapses, and `0` while the task is not
  `claimed`.

States: a task moves `pending → claimed → done | retrying | failed`; a run moves
`pending → fanned → settled`, or lands on `skipped` (overlap, catch-up, a
refused fan-out, or a reflex no longer loaded — always with a `note`).

`limit` means **the most recent N**, in every store.

**There is no attempt table.** Correctness needs the count and the last error,
and both are on the task; per-attempt history is the host's log, which is where
it was being read from anyway.

**Retention** is a policy, not an accident. The default is keep-forever, which
is the only honest default when the rows are billing history:

```typescript
await tide.sweep(now, { facts: THIRTY_DAYS, runs: NINETY_DAYS });
```

`facts` removes the facts delivered before its horizon, `runs` the runs that settled or were skipped
before its horizon and their tasks with them, and `tasks` the tasks settled
before its horizon, whatever their run.

---

## Events

`onEvent` receives a `TideEvent`. Events are not rows — they are what a host
logs at whatever grain it wants.

| `type` | Carries | When |
|---|---|---|
| `run.created` | `run` | a run opened |
| `run.settled` | `run` | its last task settled, or it fanned out to no tasks — once per run, not again after a `retry` |
| `run.skipped` | `reflexId`, `reason` | overlap, or a fan-out tide refused |
| `run.deferred` | `reflexId`, `runId`, `reason` | a fan-out failed in a host seam; retried after the reflex's retry wait |
| `task.done` / `task.failed` | `task` | an attempt recorded a terminal outcome |
| `task.retrying` | `task`, `nextAt` | an attempt threw or timed out with retries left |
| `task.reclaimed` | `task` | a lapsed lease was taken back |
| `fact.ingested` | `fact` | a fact was stored — ingested, emitted, or a settled run's |
| `fact.deduped` | `fact` | a fact was refused on its `dedupeKey` |
| `fact.parked` | `fact`, `reason` | the matcher parked it at `maxChainDepth`. A fact parked on arrival by `maxChainFacts` is announced as `fact.ingested`, with `parked` set |
| `fact.unmatched` | `fact`, `reflexId`, `reason` | a `when` said no, or threw |

---

## The seams

| Seam | Contract |
|---|---|
| `store` | `TideStore` — six capabilities; see below |
| `transform` | `(config: unknown, source: Row) => unknown` |
| `select` | `(query: unknown, ctx: SelectCtx) => AsyncIterable<Row> \| Iterable<Row> \| Promise<Iterable<Row>>` |
| `effects` | `name → { run(input, ctx), writes?, preview? }` |
| `actor` | `(as: string \| undefined) => unknown` — threaded into `select` and `run`, opaque throughout |

```typescript
type TideCtx = {
  reflexId: string; runId: string; taskId: string;
  taskKey: string;   // the downstream idempotency key — pass it to the provider
  attempt: number;
  depth: number;     // how deep in a cause chain this task sits — a bridge forwards it to `ingest`
  now: number; actor: unknown;
  emit: (fact: Omit<FactInput, 'cause'>) => void;   // buffered; commits with a SUCCESSFUL attempt only
};
```

`select` receives `SelectCtx` — `{ reflexId, now, actor, env }`, where `env` is
`$`. An effect's optional `preview(input, ctx)` receives `PreviewCtx` —
`{ reflexId, unit, now, actor }`.

**The calling convention is the retry classification.** Return = done, however
unhappy the outcome (a card decline is a domain outcome: record it as a row and
let another reflex branch on it). Throw = transient, retried on bounded backoff.

**`emit` accepts `write` and `signal` only, and validates.** A handler that
could emit `manual` would reach past the arming switch, because manual facts are
checked before enablement on purpose — arming gates triggers, not people, and a
handler is not a person. `run` is tide's own bookkeeping. A malformed emit
throws inside the handler, so the attempt fails visibly rather than minting a
fact that matches nothing and vanishes.

---

## The store contract

```typescript
type TideStore = {
  transact:       <T>(fn: (tx: TideStore) => Promise<T>) => Promise<T>;
  appendIfAbsent: (table, row) => Promise<Row | undefined>;
  claim:          (spec: ClaimSpec) => Promise<readonly Row[]>;
  cas:            (table, id, expect, set) => Promise<boolean>;
  query:          (spec: QuerySpec) => Promise<readonly Row[]>;
  remove:         (spec: RemoveSpec) => Promise<number>;
};
```

Six capabilities over four tables — `fact`, `run`, `task`, `state`. The old port
had a method per noun per verb, twenty-seven of them, so `claimTasks`,
`drainSettled` and `claimClosedWindows` were three hand-written implementations
of one operation and diverged three ways.

- **`appendIfAbsent`** is idempotent on the table's unique key, declared once in
  the exported `UNIQUE_BY` constant. Those four constraints *are* the engine's
  exactly-once promises; a store that does not enforce all four is not a tide store.
  It returns the stored row, or `undefined` on a collision: a refusal, not an
  error. The store mints the `id` of a `fact`, `run` or `task` row that carries
  none. A key with a `when` column applies only to rows that have that column
  set, so a fact with no `dedupeKey` is always appended.
- **`claim`** selects and mutates in one step. `set` accepts `{ inc: n }` for a
  counter, because `attempt` has to rise at claim time or a handler that
  reliably kills the process retries forever. `onePer` is `order: 'serial'`,
  and it lives inside the claim because a caller that looks first and claims
  second loses the race. `onePer: { column, held, only }` lets at most one row
  per value of `column` be held at a time, counting rows that match `held`
  from an earlier claim; it applies to the values listed in `only`, and every
  other value claims freely. A value in `only` with nothing to claim takes no
  room from the others. A store should take the values in `only` first, one row
  each, and give what they leave of `limit` to the other rows, as both of
  tide's stores do: taken strictly in `order`, a busy reflex outside `only` can
  fill every claim before a serial one's row is reached.
- **`cas`** is the fence: a timed-out attempt finishing late finds its token
  superseded and is discarded. Setting a field to `undefined` clears it.
- **`transact`** is required. Fan-out committing with its run's transition, and
  an attempt recording with the facts it emitted, are transactions rather than
  conventions.
- **`query`** and **`remove`** take `{ table, where?, order?, limit? }` and
  `{ table, where? }`. A `where` value is a literal (equality) or a
  `Comparison` — `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `in`, `notIn`, `isNull`,
  listed in the exported `COMPARISON_OPS`. There is no OR. Removing a run
  removes its tasks.

`PRIMARY_KEY` is exported beside `UNIQUE_BY`: the column `cas` addresses a row
by — `id` for `fact`, `run` and `task`, `reflexId` for `state`. The spec types
(`ClaimSpec`, `QuerySpec`, `RemoveSpec`, `Where`, `Comparison`, `Order`,
`Mutation`, `UniqueKey`, `TableName`, `TideTables`) are exported with them.

```typescript
import { createMemoryStore } from '@niscorp/tide';
import { STORE_CONTRACT } from '@niscorp/tide/testing';
```

`createMemoryStore()` is the reference implementation and what headless checks
run against. It also exposes `snapshot()` for assertions — deliberately outside
`TideStore`, so the engine cannot reach around its own contract.

`STORE_CONTRACT` is the executable definition of everything above: a
`readonly StoreCheck[]` — `{ name: string; run: (store: TideStore) => Promise<void> }`
— of checks that throw, with no test framework, so any runner can drive them.
Each check wants a fresh, empty store.

```typescript
for (const check of STORE_CONTRACT) it(check.name, () => check.run(makeStore()));
```

It is exported rather than kept in `test/` because the contract is not tide's
private business. The last SQL store in this package said in its own header that
it was "held to the same tests" and had none; it diverged in eleven ways and
every one of them was invisible. Tide's own Postgres store (below) runs this
same list against a real database, in two pool shapes.

---

## The Postgres store

```typescript
import { createTideStore, TIDE_SEQUENCE, TIDE_TABLES, TIDE_DDL } from '@niscorp/tide/postgres';
import type { TidePool, TidePoolQuery, TideStoreOptions } from '@niscorp/tide/postgres';
```

An entry point of its own, so that the engine's entry imports nothing but zod.
It imports `@niscorp/strata`, an optional peer: install it to use this entry.

```typescript
createTideStore(pool: TidePool, options?: TideStoreOptions): TideStore & { ready: Promise<void> }
```

A `TideStore` over four tables: `tide_fact`, `tide_run`, `tide_work`,
`tide_reflex_state` (`TIDE_TABLES`). `appendIfAbsent` is `ON CONFLICT DO
NOTHING` on the key `UNIQUE_BY` names; `claim` is one `UPDATE … FOR UPDATE SKIP
LOCKED`; the state columns carry CHECK constraints; deleting a run cascades to
its work. The ids it mints for `fact`, `run` and `task` rows are UUIDs (rows
written by an earlier version keep theirs: an id is text, and nothing reads its
shape).

- **`pool`** is a `TidePool`: `{ query(text, values?), transaction?(fn) }`. It
  is a type of the store's own, and structural: vex's `PgPool`, a PGlite behind
  a shim, a `pg` pool that checks a client out for each transaction. `query`
  and `transaction` are called on the object that has them. A pool with no
  `transaction` cannot run tide: fan-out, attempt recording and a serial claim
  are transactions, and each refuses with a sentence.
- **`ready`** resolves when the tables are there. Every method awaits it. The
  store migrates them itself, through a strata ledger, unless
  `options.migrate` is `false`: then whoever owns the database's migrations has
  run `TIDE_SEQUENCE` in a run of its own (under moss, `runtime.tables`).
- **`TIDE_SEQUENCE`** is the tables as a strata sequence. Its id is
  `nisc.moss.tide`: the store was in `@niscorp/moss` when the sequence was
  named, and every ledger that has run it holds it under that name.
  `TIDE_DDL` is the text of its first migration. Both are history: the tables
  change by appending a migration, never by editing one.
- **A row is read by a schema.** What comes back from the database is parsed,
  one schema for each table: a row that does not fit throws where it is read,
  naming the table and the field.
- **A string in a JSON column.** A payload, an input or an output that is a
  string reads back as itself when it is not JSON text (`'hello'`). On a
  driver that parses jsonb itself (`pg`, PGlite) one that is JSON text reads
  back parsed: `'123'` as `123`, `'{"a":1}'` as `{ a: 1 }`. A host that needs
  such a string back exactly puts it inside an object.
- **A serial group is claimed by one instance at a time.** Asking whether a
  group is held and claiming in it run in one transaction, behind an advisory
  lock on the group (`pg_try_advisory_xact_lock`). An instance that does not
  get the lock leaves the group to the one that has it.

The engine's own writes go through the pool, not through a host's write path:
an engine claiming its own task has no principal to run a policy for. The
ledger READS are the host's, as ordinary queries over these tables.

---

## The driver

```typescript
import { createTideDriver } from '@niscorp/tide';
import type { TideChanges, TideDriver, TideDriverConfig, TideDriverReport } from '@niscorp/tide';

createTideDriver({ tide, now?, retention?, changes? }): TideDriver
```

The engine reads no clock and paces nothing; this is the thing that does, for
a host that does not write its own.

- **Wake** — `ingest` and `fire` advance the engine immediately, to
  quiescence: a chain advances one committed hop per step, so the driver
  loops until a step reports nothing moved. `wake()` returns the promise of
  that drain, so a "run it now" button can await a settled world.
- **Sleep** — after quiescence, `tide.nextDue(now)` names the next instant
  worth waking for and one timer sleeps until then, preempted by any ingest.
  No beat, no polling for work. A wait longer than a timer can hold (2^31 − 1
  ms, 24.8 days) is cut to that: the driver wakes, finds nothing, and waits
  out the rest.
- **Told** — given `changes`, the driver watches tide's four tables
  (`tide_fact`, `tide_run`, `tide_work`, `tide_reflex_state`). When the
  database tells of a write to one of them, by this process or another, it asks
  `nextDue`: it advances when something is due by now, and otherwise sets its
  timer for what is due. That is how work another process committed is found:
  a fact it stored, or a claim it took before it died, whose lease lapse
  `nextDue` names. Writes told while a question is out are one more question
  after it; a write told while a drain runs is asked about when the drain ends.
  `changes` is moss's `server.changes`, or vex's `engine.changes` for a host
  of its own: `{ watch(tables, { changed, hearing }) }` (`TideChanges`).
- **Not heard** — while the database is not heard (no trigger on tide's
  tables, a pool that cannot listen, a pooler that drops `LISTEN`, a lost
  link), and always with no `changes`, the driver asks `nextDue` every five
  minutes. When the database is heard again, it asks once.
- **Retry** — when the question asked after an advance that moved nothing
  still finds work due by now (facts waiting for reflexes to load, say),
  neither the driver's timer nor a write it is told of advances again sooner
  than 1 s later, then twice as long each time, up to five minutes. An advance
  that throws, and a failed question of what is due, wait the same way. A
  question that finds nothing due by now ends the wait; `ingest`, `fire` and
  `wake()` always advance at once.
- **Retention** — with `retention`, `tide.sweep` runs once a day, the first a
  day after the driver is made. Absent `retention`, nothing is swept.

A `TideDriver` is `{ ingest, fire, wake, report, stop }`. Hand a host's intake
the driver, not the bare engine, so a fact wakes it instead of waiting for
the driver's next question. After a `load`, call `wake()`: the timer was set
from what was loaded before, and a clock the load turned on or changed would
otherwise wait for the driver's next question, its occurrence made late or,
without `at`, not at all. `stop()` resolves once nothing the driver started
still touches the store: await it before closing the database. `now` replaces
the clock (`Date.now`), and is what the driver passes to `advance` as both
`now` and `clock`. What it logs, it logs as `[tide:driver]`.

`report()` answers `TideDriverReport`, `{ told, heard, timerRuns,
timerRunsSaved, asked, advances }`: the writes to tide's tables the database
told of; the times it came to be heard, the first included, each followed by
one question; the beats of the five-minute timer, which runs only while it is
not heard; the beats that timer did not make because it was heard, one for
each five minutes of that time; the `nextDue` questions asked, each a few
reads; and the advances run.

---

## When a write owes a notification

An order becomes ready and its customer is owed a mail. Sent by the code that
made the write, the mail is lost when the process stops in between, or when the
mail service is down. So the write records what it owes, as a row, and a reflex
sends what is still owed. This is the recipe under moss, whose `executeAs`
replays a vex entry as a role of the app's charter.

**1. The write and what it owes are one batch.**

```sql
CREATE TABLE order_mails (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   text NOT NULL REFERENCES orders(id),
  state      text NOT NULL,                        -- 'owed' | 'sent'
  created_at timestamptz NOT NULL DEFAULT now()
);
```

```typescript
import type { SeedEntry, SeedMutation } from '@niscorp/vex';

export const orderEntries: (SeedEntry | SeedMutation)[] = [
  {
    fingerprint: 'orders/ready',
    mutation: [
      { op: 'update', table: 'orders', set: { status: 'ready' },
        where: { and: [{ eq: ['orders.id', { $context: 'orderId' }] }, { eq: ['orders.status', 'packing'] }] } },
      { op: 'insert', table: 'order_mails', values: { order_id: { $returned: 'orders.id' }, state: 'owed' } },
    ],
  },
  {
    fingerprint: 'order-mails/owed',
    dsl: { from: ['order_mails'], fields: ['order_mails.id'], filter: { eq: ['order_mails.state', 'owed'] },
           sort: [{ field: 'order_mails.created_at', dir: 'asc' }], limit: 1000 },
  },
  {
    fingerprint: 'order-mails/owed-one',
    dsl: { from: ['order_mails', 'orders'], fields: ['orders.email'],
           filter: { and: [{ eq: ['order_mails.id', { $context: 'id' }] }, { eq: ['order_mails.state', 'owed'] }] } },
  },
  {
    fingerprint: 'order-mails/sent',
    mutation: { op: 'update', table: 'order_mails', set: { state: 'sent' }, where: { eq: ['order_mails.id', { $context: 'id' }] } },
  },
];
```

The update names the status it moves from, and the insert takes the order's id
from the updated row (vex's [`$returned`](../vex/DOCS.md#returned--a-value-from-the-row-an-earlier-statement-wrote)).
Of two presses, the second finds no order that is `packing`: its whole batch is
refused, and nothing is written.

**2. A reflex sends what is still owed.**

```typescript
import { z } from 'zod';
import { createTide, createTideDriver } from '@niscorp/tide';
import type { ReflexInput } from '@niscorp/tide';
import { createTideStore } from '@niscorp/tide/postgres';
import { evaluate } from '@niscorp/prism';

const sendOwedMails: ReflexInput = {
  id: 'order-mails.send',
  intent: 'Send each order mail that is still owed.',
  on: { fact: { signal: 'order-mails.owed' } },
  select: { query: { entry: 'order-mails/owed' }, mode: 'each', unitKey: 'id' },
  effect: { name: 'order-mail.send', input: { id: { $ref: '$.row.id' } } },
  policy: { order: 'serial' },
};

const asMailer = async (entry: string, context: Record<string, unknown>): Promise<unknown> => {
  const result = await server.executeAs('mailer', entry, context);
  if (result === undefined) throw new Error(`${entry} was refused`);
  return result;
};

const tide = createTide({
  store: createTideStore(runtime.pool, { migrate: false }),
  transform: evaluate,
  select: async (query) => {
    const { entry } = z.object({ entry: z.string() }).parse(query);
    return z.array(z.record(z.string(), z.unknown())).parse(await asMailer(entry, {}));
  },
  effects: {
    'order-mail.send': {
      writes: ['order_mails'],
      run: async (input) => {
        const { id } = z.object({ id: z.string() }).parse(input);
        const [mail] = z.array(z.object({ email: z.string() })).parse(await asMailer('order-mails/owed-one', { id }));
        if (mail === undefined) return { sent: false, why: 'no longer owed' };
        await sendMail({ to: mail.email, key: id });
        await asMailer('order-mails/sent', { id });
        return { sent: true };
      },
    },
  },
});
```

`TIDE_SEQUENCE` is in `runtime.tables`, since the store migrates nothing here.
`sendMail` is the app's, and throws when the mail was not sent: a throw is what
makes tide try again. The row is marked **after** the send, never before. Marked
first, a send that fails finds its row already marked at the next try, returns,
and the mail is lost.

**3. A signal after the commit, and one at every start.**

```typescript
const driver = createTideDriver({ tide });

const signalOwedMails = async (): Promise<void> => {
  try {
    await driver.ingest({ kind: 'signal', name: 'order-mails.owed', at: Date.now() });
  } catch (error) {
    console.error('order mails: not signalled, they wait for the next signal', error);
  }
};

const markReady = async (orderId: string): Promise<void> => {
  const written = await server.executeAs('warehouse', 'orders/ready', { orderId });
  if (written === undefined) throw new Error('Not confirmed: the order was no longer being packed, or the write failed or went unanswered.');
  await signalOwedMails();
};

await tide.load([sendOwedMails], { at: Date.now() });
await signalOwedMails();
```

The signal only says "look": which mails are owed is in the rows. A signal that
could not be stored is caught, because the order did change, and the caller must
not be answered with an error for it. The signal at the start finds what an
earlier process left.

`markReady` is for code with nobody signed in behind it, a webhook of the
warehouse here. It signals for itself, because moss tells nobody of a write made
through `executeAs`. A person's press is an action that replays `orders/ready`
through a vex route, under that person's own grants, and there a reaction signals:
`reactions: [{ table: 'order_mails', op: 'insert', run: () => void signalOwedMails() }]`.

**What it needs**

- **One tide.** An app that already runs one adds this effect and this reflex to
  it, has its `select` read this query too, and loads the reflex with its
  others: `load` replaces the whole set. A second tide on the same tables takes
  signals meant for the first, which then never sees them.
- **The grants.** Whoever marks the order ready updates `orders` and inserts
  `order_mails`. `mailer` reads both and updates `order_mails`.
- **The `select` seam on `createTide`.** Without it the reflex loads, and each of
  its runs is `skipped`, with a note that says so.
- **The same `as` on both sides.** The reflex here has none and neither has the
  signal. A reflex with `as: 'mailer'` needs `{ as: 'mailer' }` as the second
  argument of `ingest`; where they differ nothing runs and nothing is reported.
- **`order: 'serial'`.** Two signals open two runs, and both select a row that is
  still owed. One task at a time is what lets the second find it sent; without
  it, two instances send the same mail twice.

**What it does not do**

- **It does not send exactly once.** When the process stops between sending and
  marking, or the mark is refused, the row is still owed and the mail goes again,
  at every try. One whose send outlives `timeoutMs` (30 seconds unless you set
  it) can go again too. Where the mail service takes an idempotency key, give it
  the row's `id`, as `key` does here, and not `ctx.taskKey`, which is different
  in every run.
- **After a process stopped in the middle of a send, the mails behind it wait**
  until its lease has run out (`leaseMs`, five minutes unless you set it) and the
  driver next asks what is due: at a signal, at the lapse itself where the
  driver was told of the claim, or within five minutes while the database is
  not heard.
- **A missed row waits for the next signal or the next start.** A row is missed
  when the process stops right after the commit, when the commit landed but its
  answer did not arrive, when the signal could not be stored, when an instance
  that has not loaded the reflex took the signal, when its retries ran out (four
  tries in about seven minutes, unless `policy.retry` says otherwise), and when
  more rows were owed than the read's `limit`.
- **It tells nobody that a mail was not sent.** The error is on the task, in
  `tide.ledger`. To hear of it, give `createTide` an `onEvent` and log
  `task.failed`, and `run.deferred` for a list that could not be read.
- **A mail that can never be sent is tried again at every signal.** Where the mail
  service says so for good, write that to the row as a state of its own and
  return.

If waiting for the next signal can take too long, add a clock that gives one. The
finest recurring clock is a day:

```typescript
import type { EffectHandler } from '@niscorp/tide';

const lookDaily: ReflexInput = {
  id: 'order-mails.daily',
  intent: 'Look once a day for order mails that are still owed.',
  on: { clock: { every: 'day', at: '06:00', tz: 'Europe/Vienna' } },
  effect: { name: 'order-mails.look' },
};

const lookForOwedMails: EffectHandler = {
  run: (_input, ctx) => ctx.emit({ kind: 'signal', name: 'order-mails.owed', at: ctx.now }),
};
```

Register `lookForOwedMails` as `order-mails.look` in `effects`, and load both
reflexes. It emits the signal rather than sending, so every send is still a task
of the one serial reflex. If `sendOwedMails` has an `as`, give `lookDaily` the
same one: what an effect emits has the `as` of its reflex.

---

## Occurrence math

Exported because a host that renders a schedule needs the same answers the
engine uses:

```typescript
occurrencesBetween(clock, after, through, cap): Occurrence[]   // (after, through]
occurrenceKey(clock, day): string
zonedToUtc(day, hour, minute, tz): number
zonedParts(instant, tz): LocalParts
daysInMonth(year, month): number
versionOf(reflex): string      // the content hash, excluding `enabled`
```

`occurrenceKey` takes a recurring clock. `anchorDraft` and `timerMs` are under
[Drafts](#drafts).

---

## The reflex agent

`@niscorp/tide/agent` — needs `@niscorp/cortex`, the optional peer. Given what
somebody wants automated and the effects the host offers, it answers with one
of three things: a reflex draft, a question back, or a refusal. It schedules
nothing; the host shows the answer, and saves a draft with `anchorDraft` and
`load`.

```typescript
createReflexAgent(config: { effects: readonly OfferedEffect[] } & DraftChoice): AgentDefinition<ReflexAnswer>

type OfferedEffect = { name: string; description: string; input: ZodType };
type ReflexAgentInput = { intent: string; now: string; tz: string };   // now: local "YYYY-MM-DDTHH:MM" in tz
type ReflexAnswer = ReflexDraft | ReflexQuestion | ReflexRefusal;
type ReflexQuestion = { question: string };
type ReflexRefusal = { refused: string };
```

`triggers` and `fields` narrow what a draft may use, as in `draftSchemaOf`. A
draft naming an effect that is not offered, or an input that effect's schema
refuses, is sent back to the model to correct within the same run.

Dates are looked up, never counted. From the `now` it is handed — which must
begin `YYYY-MM-DDTHH:MM` for this — the agent is told today with its weekday,
the coming days (the rest of this week, Monday to Sunday, and the two weeks
after it), and this month and the next. It is told that a weekday on its own is
the coming one, and to ask about today's own weekday and about "next" before one
that could be this week's or next week's; nothing checks that it does, and it
often does not. It is told to write every date it drafts or asks about with
its weekday ("Fri 2026-11-06"), and a date its reasoning writes beside the wrong
weekday is sent back in the same run with the weekday it is, as is a date that
does not exist. How it words a date is its own: a draft is never sent back for
that, so a date it writes some other way is not checked. The draft itself is: a
one-shot clock whose date does not exist (`2026-02-30`, which would fire on
2 March) is sent back too, whatever the reasoning says.

```typescript
const agent = createReflexAgent({ effects, triggers: ['clock', 'timer'] });
const result = await agent.run({ intent, now, tz }, { llm }).result;
if (result.ok && isDraft(result.output.data)) {
  // …shown to the person; when they save it:
  await tide.load([{ ...anchorDraft(result.output.data, { at: Date.now(), tz }), as: owner }], { at: Date.now() });
}
```

- `isDraft(answer)` — narrows a `ReflexAnswer` to a draft.
- `answerSchemaOf(choice?)` — the answer schema for what the caller offers;
  `ReflexAnswerSchema` is `answerSchemaOf()`.
- `ReflexAgentInputSchema`, `ReflexQuestionSchema`, `ReflexRefusalSchema` — the
  input and the two non-draft answers.
- `effectProblem(effects, draft): string | undefined` — what is wrong with a
  draft's effect, as a sentence, or nothing. The check the agent runs.
- `reflexConversation({ now, tz, earlier, latest }): Message[]` — the
  conversation so far as chat turns: each earlier `{ request, answer, reasoning? }`
  and the person's `latest` words. Pass it to `run` in place of a single input
  when a question is answered or a draft corrected.

---

## Errors

`TideError` carries a `code` and optional `details`; `isTideError(value)` narrows it.

| Code | Raised when |
|---|---|
| `invalid_reflex` | a reflex failed `ReflexSchema` — including `when` on a non-fact trigger and `each` with no `unitKey` |
| `invalid_fact` | a fact failed `FactInputSchema`, or `ingest` was given a `run` fact, or a handler emitted one that did not parse, or emitted a kind other than `write` / `signal` |
| `duplicate_reflex` | two reflexes share an id |
| `unknown_reflex` | `fire`/`preview` named a reflex that is not loaded, or `load` found a reflex watching the run of one that is not there |
| `unguarded_cycle` | `load` found a loop on which no reflex has a `select` or a `when` |
| `unknown_effect` | `load` found a reflex naming an effect that is not registered |
| `no_transform` | in `TideErrorCode`; not raised — `transform` is a required config field |
| `duplicate_unit` | a selection's `unitKey` was not unique, or `maxFanOut` was exceeded. Never thrown to a caller: the run is skipped with the message as its `note`, and `preview` answers it as `reason` |
| `store` | a selection exists but no `select` seam is wired |

`load` checks the whole graph in one pass. When it refuses, `details.errors`
lists every reason and `details.refusals` gives each with its own code and the
`reflexIds` it is about (`GraphRefusal`, as `graph().refusals` gives them); the error's `code` is the first one's. Under `isolate`
nothing is thrown for these: they are in the report's `refused`.

Runtime failures are **not** exceptions: a handler that throws becomes a
recorded attempt, a `when` that throws becomes a recorded non-match, and an `advance`
does not crash because one reflex is broken.

**A fan-out failure is two different things and the engine tells them apart.**
A `TideError` is tide's own refusal — a duplicate unit key, a missing `select`
seam — which means the reflex is wrong and will be wrong again next `advance`, so the
run is `skipped` with a note. Anything else came out of a host seam: a
selection, a transform, a database. That is a bad minute, not a bad reflex, so
the run stays `pending` and is tried again after a wait — a row past its due
time that a query can see. The wait is the reflex's own `policy.retry`: after
the n-th deferral it is `baseMs` with `backoff: 'fixed'`, and
`baseMs · 2^(min(n, max) − 1)` with `'exponential'` — with the defaults 60 s,
120 s, 240 s, then 240 s for good. `max` does not end the run, and nothing caps
the wait but the largest whole number of milliseconds (about 285 000 years): a
large `max` makes a long wait, `max: 20` with the default `baseMs` 364 days.
While a run waits, the pending runs behind it fan out. Each engine keeps its own
waits, in memory: after a restart each deferred run is tried once at once, then
waits again, and two instances each pace it by their own count. A run another
instance fans out or skips is forgotten on the next pass. Skipping it instead would
lose it for good: runs are idempotent on `(reflexId, cause)`, so the occurrence
cannot open a second run.
