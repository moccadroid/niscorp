# Building with nisc

Use these examples with the [application rules](AGENTS.md). Check the installed package grammars when authoring an artifact. The paths in the examples start at the application root. For a deployed workflow also read [OPERATIONS.md](OPERATIONS.md).

- [Choosing packages](#the-toolbox)
- [A reactive list and a write](#a-worked-trio)
- [Seeding and replaying entries](#using-vex)
- [Forms, channels and restored screens](#working-patterns)
- [Generated artifacts](#generated-artifacts)
- [Tree and examples](#layout-of-an-app)
- [Running in a browser](#the-client-degrade-path-d1)

## The toolbox

Pick per need; every piece works standalone. Nova is the only mandatory one for an app with a UI; moss is the default host for one with a server (D1).

| Package | Use it for | Don't use it for |
|---|---|---|
| `nova` | The UI: shells, canvases, actions, layouts, fragments. Renderers are adapters (`/adapters/react`, `/vue`, `/dom`, `/tty`, `/ink`); the core is surface-blind. `/reflect` inspects a live tree (checks, screen diffs), `/agent` is the layout-authoring surface, `/devtools` the inspector. | — |
| `moss` | The app server: `defineApp` manifest + runtime → data layer, per-principal policy and catalogs, server shells, pages, the socket, and the canvas terminal (`/terminal` plus a per-surface entry: `/terminal/react`, `/vue`, `/dom`, `/tty`, `/ink`). Draws a page request's first screen (`renderDocument`, with `/terminal/react/server` and its siblings) and writes pages as files (`exportDocuments`). What is not its core is a feature, created by the app and named in the manifest's `features`: `/integrations` (separate services that add screens), `/agents` (`createAgents`: a person connects their own AI assistant, Claude or ChatGPT, which uses the app's editors with a role of its own, and what it changed is kept and undone) and `/tide` (`createTideFacts`: each committed write, minted into tide as a fact). | Client-degrade apps — they wire their own shell. Routing inside the app: there is none, shell state is the truth. |
| `tide` | Automations, as data: a reflex turns the clock, a write or a signal into one named effect, through a durable ledger. `createTideDriver` paces it (wake on a fact, sleep until the next due instant; given moss's `server.changes`, ask again when its tables are written). `/postgres` is its store over Postgres (`createTideStore(pool)`; `TIDE_SEQUENCE` is its tables, for `runtime.tables`). Under moss a write reaches it through moss's `/tide` feature, and its ledger is read through vex like any table. | A step language — a flow of several steps is a chain of reflexes, each effect producing the fact the next one fires on. |
| `charter` | The policy document: roles → glob selections over the app's universes, resolved per principal, verified at boot. | Enforcement — the governed target enforces. |
| `prism` | Every transform: shaping, formatting, branching. | Anything a schema or layout expresses directly. |
| `vex` | Query and mutation endpoints: `{ fingerprint, context }` → rows or effects (see "Using Vex"). | Writes outside its closed mutation grammar. |
| `loom` | Compiling a Zod schema into an editing form — prefer it over hand-laying a form the schema already describes. | Layouts that aren't schema-backed documents. |
| `signal` | LLM calls. | — |
| `cortex` | Agents, tools, orchestration. | — |
| `solid` | Streaming structured LLM output into UI. | — |
| `haptic` | Reading data from web pages: `discover({ url, instruction })` (`/discovery`, a model run) writes a JSON artifact once, and `prepareArtifact(artifact).run({ url })` reads the page's current values from it later with no model. `/search` finds the pages first when there is only an instruction. An artifact can also be written by hand and checked with `prepared.inspect()` (its `ARTIFACTS.md`). Stored artifacts are upgraded through the `nisc.haptic` grammar (`/migrations`). | Scheduling the runs, storing the data, or deciding what happens with it — those are the caller's. |
| `cli` | The `nisc` command. `dev`; `build` (bundle, then say how each path is served — a file, or a server, and why); `export` (the site as a folder; only ever the page as nobody sees it); `start` (the built terminal, pages drawn); `check`; `migrate` (the tables' pending migrations, applied only if the app's entries fit the result). One file, `nisc.config.ts`, says how the app boots and how a screen is drawn. | Configuration of anything derivable — which paths exist and what each needs is read off the app. |
| `strata` | Versions: an app's tables as ledgered sequences; stored and submitted documents stamped and upgraded through grammar sequences; `strata upgrade` for artifacts in source (see [AGENTS.md](AGENTS.md), "Versions"). | Editing a migration that has run — append one. |

## A worked trio

A member sees up to 200 open todos, earliest due first. Marking one done removes it from the preview on each open screen. These three files live in `src/app/actions/domains/todos/`. The entry definitions follow. The caller has read and update grants with owner rules on both operations.

**`todos.action.ts`** — the definition. Every `data` key carries a default; endpoints declare their shaping; triggers catch refs. It declares no `input`: nothing in it is for an opener to seed (rule 14).

```ts
import type { ActionDefinition } from '@niscorp/nova';
import { todosLayout } from './todos.layout';
import { todosPrism, setDonePrism } from './todos.prism';

export const todosAction: ActionDefinition = {
  id: 'todos.list',
  title: 'Todos',
  // endpoint-fed slots + UI state — every key present, every key defaulted
  data: { rows: [], toggleTodoId: '', toggleDone: false, loading: true, error: '' },
  layout: todosLayout,
  // a contract, not an implementation (rule 7): the same action runs
  // unchanged against moss or against a degrade app's own endpoints
  endpoints: {
    load: { url: '/api/todos/vex', method: 'POST', request: todosPrism, target: 'rows' },
    setDone: { url: '/api/todos/vex', method: 'POST', request: setDonePrism },
  },
  // mount loads; loading is explicit data, never Suspense
  lifecycle: {
    mount: [{
      call: 'load',
      onSuccess: [{ set: 'loading', value: false }],
      onError: [{ set: 'loading', value: false }, { set: 'error', value: 'Could not load todos.' }],
    }],
  },
  triggers: [
    {
      event: 'ui:click',
      ref: 'toggle',
      do: [
        { set: 'toggleTodoId', value: '@event.payload.todo_id' },
        { set: 'toggleDone', value: '@event.payload.next' },
        { set: 'error', value: '' },
        { call: 'setDone', onError: [{ set: 'error', value: 'Could not save this change.' }] },
      ],
    },
  ],
};
```

**`todos.layout.ts`** — JSON. Domain-blind primitives driven by spec props, configured by name, never sized (rule 2); `ref` is what the trigger catches. Component names resolve against the app's registry in `ui/`. Nova ships a headless base set per adapter (`Stack`, `Box`, `Text`, `Input`, `Button`, `Panel`, `JsonTree`, plus the `CanvasSlot` / `ActionSlot` markers) via `registerNovaReactComponents` — but the reference apps take at most the two slot markers and build the rest themselves, because the kit is where the app's look lives (order of work, step 3). Every name here is one you define.

```ts
import type { LayoutNode } from '@niscorp/nova';

export const todosLayout: LayoutNode = {
  component: 'Column',
  props: { gap: 'loose' },                        // a name from the kit's closed set, not a size
  children: [
    {
      component: 'Rows',                          // generic, not TodoRow
      props: {
        rows: '$.rows',
        loading: '$.loading',
        rowKey: 'todo_id',
        empty: 'No rows to show.',
        columns: [                                // repeated structure is DATA
          { label: 'Todo', width: 'fill', cell: { kind: 'primary', key: 'title', subKey: 'due_display' } },
          { label: 'Done', width: 'fit', cell: { kind: 'switch', key: 'done', ref: 'toggle', label: '' } },
        ],
      },
    },
    { if: '$.error', then: { component: 'Text', children: '{{$.error}}' } },
  ],
};
```

**`todos.prism.ts`** — the endpoint bodies. A Vex replay is `{ fingerprint, context }`; `$ref` pulls from the action's own data (rule 5).

```ts
import { todosOpen, todoSetDone } from '../../../vex/todo.entries';

export const todosPrism = {
  fingerprint: todosOpen.fingerprint,
  context: {},
};

export const setDonePrism = {
  fingerprint: todoSetDone.fingerprint,
  context: { todoId: { $ref: '$.toggleTodoId' }, done: { $ref: '$.toggleDone' } },
};
```

Note what is absent: no React, no `fetch`, no date formatting, no `if (role === …)`, no sizes in the layout. No owner is on the wire: whose todos these are is not in any request — the charter's `data` grant and the app's `behaviors` keep `todos` to the caller's own rows (rules 8, 10). `due_display` arrives already formatted — that happened in the entry's mapping, upstream (rule 9).

## Using Vex

Whether to use Vex is D3 (reads) and D4 (writes). How to use it is not a choice.

**Reads the app depends on are deterministic.** Author each one as a seed entry — Vex's own cache row minus the machine-filled bits. `SeedEntry` and `SeedMutation` are exported for exactly this; don't hand-roll a `Pick<>` over the cache types:

```ts
import type { SeedEntry, SeedMutation } from '@niscorp/vex';
import { dayText } from '../prisms/dates.prism';         // shared helper: returns a Prism config

export const todosOpen: SeedEntry = {
  fingerprint: 'todos/open',                            // THE cache key — the name every read replays
  intent: 'Show up to 200 open todos for the caller, earliest due first',
  refresh: 'reactive',
  shape: [{ todo_id: '', title: '', done: false, due_date: '', due_display: '' }], // drives the array-vs-single envelope on replay
  dsl: {                                                // hand-authored; { $context: 'key' } for parameters
    from: ['todos'],
    fields: [{ field: 'todos.id', as: 'todo_id' }, 'todos.title', 'todos.done', 'todos.due_date'],
    filter: { and: [{ eq: ['todos.done', false] }, { eq: ['todos.owner_id', { $scope: 'userId' }] }] },
    sort: [{ field: 'todos.due_date', dir: 'asc' }, { field: 'todos.id', dir: 'asc' }],
    limit: 200,                                         // how many rows this list is for — state it on every list
  },
  mapping: {                                            // Prism over { result, context, scope }: here the rows
    $map: {
      over: { $ref: '$.result' },
      as: 'row',
      body: {
        todo_id: { $get: { from: { $var: 'row' }, path: ['todo_id'] } },
        title: { $get: { from: { $var: 'row' }, path: ['title'] } },
        done: { $get: { from: { $var: 'row' }, path: ['done'] } },
        due_date: { $get: { from: { $var: 'row' }, path: ['due_date'] } },
        due_display: dayText({ $get: { from: { $var: 'row' }, path: ['due_date'] } }),
      },
    },
  },
};

export const todoSetDone: SeedMutation = {
  fingerprint: 'todos/set-done',
  intent: 'Set the completion flag of one of the caller’s todos',
  mutation: {
    op: 'update',
    table: 'todos',
    set: { done: { $context: 'done' } },
    where: { and: [
      { eq: ['todos.id', { $context: 'todoId' }] },
      { eq: ['todos.owner_id', { $scope: 'userId' }] },
    ] },
  },
};
```

This example uses moss and a Vex route mounted at `/api/todos/vex`. Register both entries. The kit's switch emits `todo_id` and the desired boolean `next`. Repeating the same assignment has the same result. The interface renders the followed rows, makes no success claim about a particular update and owes no external effect. Open the list as two people and on two screens as its owner. Change one row, check that both owner screens refresh and verify that the other person can neither read nor change it. For a write that must prove it changed a row see [Writes and delivery](OPERATIONS.md#writes-and-delivery).

- **Every list states its `limit`.** The default is 100. A deployment can clamp a larger request. Vex can warn when an engine-imposed limit is reached. A limit set by the author can truncate silently. A preview may stop there. For complete results follow [Read coverage](OPERATIONS.md#read-coverage).
- **Writes are mutation entries in the same store.** A `SeedMutation`: a statement in the closed mutation grammar in place of a query DSL, the same wire shape (`{ fingerprint, context }`). Mutations are replay-only forever — never generated. `lintMutation` runs at seed and throws on a failing statement, and context signatures are derived for discovery.
- **A parent and its children are one batch.** An array of statements runs in one transaction, and a later statement reads the row an earlier one wrote. `{ $returned: 'orders.id' }` is the id the database just generated for the `orders` insert earlier in the same batch, so a generated id reaches the rows that point at it without leaving the server, and the write is all or nothing. The statement it names must write exactly one row, or the whole batch is refused. The reply is every statement's rows in order — and exactly one row comes back as that row, not an array of one.
- **Under moss (the D1 default), hand the entries to `defineApp({ entries })`.** The server derives the data layer: boots the engine, keeps the entries and compiles them, serves locked replay-only endpoints, and compiles each principal's `ScopePolicy` from the charter's `data` section. The app never touches an engine, and never writes an entry into vex's cache table itself: entries that arrive while the app runs are handed over with `server.replaceEntries(source, entries)`.
- **A client-degrade app boots its own engine** — database adapter + cache backend + `ScopePolicy` — `introspect()` once at startup, memoized behind a single accessor.
  - Prewarm at boot through the cache backend's own `set()`: key = the entry's `fingerprint`, `prismIr` = `await compile(mapping ?? { $ref: '$.result' })` (`@niscorp/prism`), plus the shape, the schema fingerprint, and `protected: true` — a seeded entry can never be replaced by a stray request.
  - Seed the identity IR for mapping-less entries explicitly — a NULL IR falls through to the LLM mapper.
  - Throw on duplicate names while seeding.
  - vex's `seedCache(cache, entries)` compiles each mapping (the identity where there is none) and writes it `protected: true`, but it neither stamps the schema fingerprint nor refuses two entries of one fingerprint (the later replaces the earlier), so a degrade app writes its rows itself, as mythos's `src/vex/prewarm.ts` does.
- **The fingerprint is the cache key.** Every entry replays as `{ fingerprint, context }` — no shape, no intent on the wire. Id fields still follow `<entity>_id` (self-describing rows); never a shared `{ value, label }`.
- **A JSON column whose values carry a stamp is named once, in `defineApp({ upgradedColumns })`**, keyed by table and column: `{ answers: { plan: { stamp: 'grammar', kind: 'acme.answers/plan' } } }`, or `kind: { grammar, column }` when the row says which kind it is. Only the app's own tables: a feature's tables are its own, and naming one refuses the boot. Its grammar goes in `grammars`. Every read of it, replay or reactive, hands the mapping the value upgraded and the stamp current (rule 19). A read returns it only as one of its own fields, and returns its stamp column (and the kind column) beside it; vex refuses any other read of it when the read is compiled, and moss compiles every seeded read at boot, so such an entry refuses the boot. A row that does not upgrade (written by newer code, `TOO_NEW`; a step that fails, `STEP_FAILED`; a kind no grammar declares, `UNKNOWN_KIND`) refuses the whole read, unless the column says `unreadable: 'omit'` (the row is left out) or `'null'` (the value is null); either is said in `meta.warnings`. vex DOCS.md, "Upgraded columns", has every rule. A client-degrade app hands its engine `upgradedColumns` and `upgrader` (strata's `createUpgrader(...)`) itself.
- **The mapping owns the result shape.** Vex evaluates it over `{ result, context, scope }` and returns the output verbatim — array, object, or scalar. The entry's stored shape picks what `$.result` is:
  - an **array** shape → `$.result` is the rows (map with `$map`, or `{ $ref: '$.result' }` for identity);
  - an **object** shape → `$.result` is the single (first) row, `null` when none came back (read fields as `$.result.monthly`, never `[0, …]`).

  Formatting (money, dates) lives here, in shared helpers.
- **Vex app reads are replay-only.** Moss serves its endpoints locked; a client-degrade app passes `{ locked: true }` itself. An unknown fingerprint (a missed prewarm, a discipline break) is a 404 (`cache_miss`), never a silent LLM call. With no AI features, also wire no hooks: warm-only, enforced twice.
- **Live queries are the opt-in LLM path.** Wire `createQueryDsl` / `createShapeMapper` (`@niscorp/vex/agent`) as the engine's `generateDsl` / `mapToShape` hooks. A request without a fingerprint generates, caches, and mints one (`meta.cache.fingerprint`) — embed that to replay the proven query. App reads stay locked and never depend on this path; agents and ad-hoc features do.
- **Freshness is the entry's.** `refresh: 'snapshot'` (the default) answers once; `refresh: 'reactive'` answers again when a write lands on a table the query reads. Declare it on reads that are on screen while others write — a roster, a count, a board. A reactive entry sorts, and reads time from `$scope`, never context: while it is open the scope is asked for again once a minute, so `today` moves on and context does not. Compare with a day (`today`), not `now`: everybody on one value shares one query.
- **Changed entries.** Keep shipped entries in the app's seed definitions. For generated reads send the fingerprint with the changed request: Vex regenerates and replaces the entry, and answers 409 for a protected one until it is unprotected. Never edit cache rows by hand.
- **Scope is engine-side.** Access policy lives in the engine's `ScopePolicy` — compiled from the charter under moss — invisible to and unforgeable by query authors, human or LLM.

## Working patterns

Stack-independent conventions:

- **Action data = endpoint-fed slots + UI state**, every key with a default. Loading is explicit data (`loading: true`), not Suspense.
- **Mount loads; `onSuccess` chains dependent loads.** Each independent section of a detail action is its own endpoint into its own slot.
- **Reactive reads keep screens current; channels are for what is not data.**
  - A vex read whose entry declares `refresh: 'reactive'` answers again, on every screen that has it open, whenever a write lands on a table it reads — nothing announces the change and nothing listens (vex DESIGN.md, "Reactive reads"). Under moss, that is how a screen follows its data.
  - Where a read stays a snapshot, or a client-degrade app has no follower: writers announce, viewers react. A successful write emits a channel (`<entity>s-changed`) and every action displaying that entity listens and re-reads.
  - Channels also carry signals that are not data (the deck moving on). No shared stores.
  - A message can carry a payload (`{ emit: { channel, payload } }`, or moss's `shells.deliver(principal, channel, payload)` from the server); a listener reads it as `@event.payload`. A payload says what happened, never data a screen should read: data still reaches a screen through its reads.
- **One form action per entity, create and edit.** Loaded bare it creates; loaded with the record's raw fields seeded it edits. Keep raw values (numbers, ISO dates, ids) alongside `*_display` strings so forms round-trip.
- **Interaction = `ref` + trigger.** Layout nodes carry `ref`; triggers catch `{ event, ref }` and run steps. Event payloads flow via `@event.payload`; no callbacks in props.
- **A composed surface is rows, not a layout.** Where several things coexist — a home, a launcher strip, an agent's column — use a `list` canvas seeded by `seeds` from resolved rows, and let each action render itself. Which surfaces land where is the *row's* business (its canvas), not a second authored list. Whether an action can appear that way is read off its own contract: an action that declares a collapse key in its `input` can render small, so a surface that ships one joins the composition the moment its rows land, with no registry to update.
- **What should still be there is a row, not a screen.**
  - A server shell is memory. A deploy, a restart or an idle spell replaces it with one built from the manifest and whatever the app reads from rows as it builds — `inputs`, `seeds`, an action's mount hook.
  - So what a person should find again is a row, and an action that shows nothing keeps a canvas on it: its mount reads the row and `replace`s or `reconcile`s the canvas (lyceum's `stage.deck` keeps the stage on the slide its `deck` row names).
  - A screen a person opened that no row describes — a sheet, a record pushed over a list — is gone after a rebuild, with whatever was typed into it.
  - Shell state is the truth of what is on screen now (rule 4); it is not kept.
- **What a lost connection looks like is the kit's.** When the socket drops, the last screen stays up while the terminal reconnects, and looks exactly like a live one. Every render target is told the connection's status: a browser target says it on its root element (`data-wire-status`: `connecting`, `open`, `closed`, `incompatible`, `static`) and draws nothing, so the kit's stylesheet decides what `closed` looks like. No action, layout or component prop carries it: the connection is the terminal's, not the app's data.
- **Seeds choose their clock.** A seed pins a fixed reference date or shifts with the wall clock — per what the seed is for: a regression fixture pins, a demo that must look alive today shifts. Either way the app compares against injected context (`$.today`, per request under moss) — never a wall-clock read inside a transform, query, or layout.
- **The app is a manifest; only degrade shells are factories.** Under moss the app is `defineApp({...})` and the server builds one durable shell per principal — dev checks boot the same manifest with a dev runtime. A client-degrade app builds its shell in the app's own boot (`boot()` in an app `npm create nisc` makes; mythos's `createAppShell`) — see "The client-degrade path".

## Generated artifacts

**7b.** What is generated while the app runs is saved through `session.artifacts`, not set on the shell. For everything a person saves, of every kind:

- No call can name anybody else: moss reads and writes those rows as the caller, and vex keeps them to the caller's own.
- **Who may save is the charter's**: put the call in a function, and grant both the function and the action that calls it to the roles that may.
- With `runtime.artifactsUnusedMs`, what a person saved and nobody has loaded for that long is deleted, every version of it. What is published never ages.

*A person's own layouts*

- `session.artifacts.save([{ kind: 'layout', body: { ref: 'action/<the action's id>', layout, use: true } }])` keeps a layout for the session's principal. It is theirs alone, it is drawn on their screens at once with their data kept, and every save is a version (`list`, `history`, `restore`, `reset`).
- Without `use: true` it is kept and not drawn.
- The layout of the app's own shell is saved the same way under `ref: 'frame'`, and a canvas's under `ref: 'canvas/<the canvas's id>'`. A page keeps the layouts it declares. A shell manifest with no `layout` (or a canvas with no `actionLayout`) has none to take the place of. A frame that leaves a canvas out is saved as it is, so check that yourself where it matters.
- A canvas their shell does not declare, that a layout in force for a person has a canvas slot for, is taken out of their shell, with what is mounted on it, once no layout has the slot. Declare a canvas that is to stay.
- A body moss refuses — a ref no action of theirs keeps a layout under, a component no shell has, a binding to data the action lacks, a control the action listens on left out — rejects with a sentence. Hand it back to whoever wrote the layout.

*Published for everybody*

- What is for everybody is published from the app's own server code and never from a session: `server.defaults(publisher).save([...])`, with the same kinds, the same bodies and the same five calls.
- A published layout is drawn for everybody who has the action, under a person's own layout in use and their roles' layout variant, and over the build's.
- A published action or fragment is given its id by whoever publishes it (`{ kind: 'action', id: 'promo', body }`). The charter grants it by that id, and one under a shipped id replaces the build's for everybody until it is reset.
- A published read is answered to everybody under its fingerprint.
- `publisher` is who published, kept with the save: hand it the session's principal.
- **Who may publish is the charter's** too: put the call in a function and grant both the function and the action that calls it to the owners' role.
- No `userId` is `*`: that is whose the published rows are.

*Generated actions and fragments*

- An action or a fragment generated while the app runs is saved the same way: `{ kind: 'action', body }` or `{ kind: 'fragment', body }`, the body without an `id`, because moss gives it (`generated.` and a uuid, which `save` answers).
- It is its owner's alone, and what it defines replays reads and calls the functions its owner's roles grant. Each endpoint is one of:
  - a `POST` to the app's vex route naming one fingerprint, of a read the app ships and its owner may replay or of a read vex wrote that its owner saved;
  - an `fn:` endpoint to a function its owner's roles grant (`session.functions()` lists them with their descriptions: hand that list to the model that writes the action).
- A function its owner's roles do not grant, a write and any other address are refused with a sentence, and so is a generated action that opens an action its owner does not have.
- Once it is in the shell it is an action like any other: it emits and listens on channels, and a fragment's steps run inside the action it is wrapped around.
- What an assistant may generate is the app's to decide, in its prompt and in the function that calls `save`.
- It is in its owner's shells a moment after `save` answers, not before.
- Never give an action or a fragment the app ships an id beginning with `generated.`.

*Reads vex wrote*

- A read vex wrote for `session.answerIntent` is kept the same way, with no body: `session.artifacts.save([{ kind: 'read', id: '<the fingerprint vex answered>', body: undefined }])`. It is answered to that person alone, it survives a schema change that does not touch what it reads, and their generated actions may replay it.
- `session.answerIntent` also replays a read by its fingerprint, `{ fingerprint, context }`, and answers it with what vex knows of it (the context it binds, what the call left out, its warnings), where the wire answers the rows alone.

*Drafts*

- What is still being generated, and is to be seen at once, goes into the draft of the one shell it is worked on in. `session.draft.add([...])` takes what `save` takes and answers when that shell has it, so the function opens it on its next line.
- `session.draft.save()` then keeps all of it in one save, and `discard()` drops it.
- A draft is saved nowhere and is gone when its shell is.

## Layout of an app

See [the layout rules](AGENTS.md#layout-of-an-app) for allowed builders and naming. The tree below shows the source of each artifact and the code that runs it.

```
src/
  app/                     ARTIFACTS ONLY — pure JSON, each parses its schema
    app.ts                 the defineApp manifest — one import per field
    pages.ts               pages: what is drawn at a path and kept by nothing (single doc) —
                           only if the app has any
    action-catalog.ts      ring 1: the action index (actions)
    layout-variants.ts     ring 2: the minted layout-variant index (layouts) — only if
                           the app mints variants; ring-1 existence covers most difference
    charter/               charter.ts, assignments.ts
    actions/               the trios — chrome/, domains/<x>/, surfaces/, shared/ if earned
                           (a variant layout sits beside its base: topbar.layout.ts + topbar.full.layout.ts)
    shell/                 the shell manifest's chrome — frame.layout, stack layouts, fragments/
    prisms/                shared authored transforms (money, dates)
    vex/                   the vex data surface (governor folder, mirrors charter/)
      <entity>.entries.ts    read + mutation entries, one file per entity
      behaviors.ts           row-level scope semantics (single doc)
      resources.ts           entity subgraphs → /api/<name>/vex (single doc)
    grammars/              only if the app owns a grammar: its strata sequences
                           (`<app>.kit` — its components' props), manifest field `grammars`
  db/                      the environment (D2): schema DDL, seed — NOT artifacts, not in the library
  lib/                     code helpers (date, etc.) — only what has nowhere better to live
  server/                  moss glue (boot + listener), server fns, and the manifest's
                           non-endpoint session code (onSession observers, the run sink).
                           When pages are drawn on the server: document.ts (how a screen is
                           drawn — the kit handed to moss, and what the kit would put on
                           <html>). No production route: `nisc start` serves the built terminal.
                           No dev glue either: `nisc dev` runs the app server inside vite
                           (moss's dev plugin, fed from nisc.config.ts) — vite.config.ts
                           has the framework plugin and nothing else
  ui/                      the component kit + registry — the only renderer code in the app
  dev/                     headless checks; strata.ts lists the artifacts for the `strata` script
  main.tsx                 the terminal entry
nisc.config.ts             what the app tells the `nisc` command: how it boots, how a screen is
                           drawn. Every `nisc` command reads it
strata.lock.json           which grammar version the source is written in (rule 20) — committed,
                           moved only by the `strata` script's `verify`
```

Apps to read, in the nisc repository:

- lyceum (`apps/lab/lyceum`) for a moss server app.
- For an app with its own shell: the app `npm create nisc` makes when the shell runs in the browser, and the `@niscorp/cli` README, "An app with its own shell".
- atrium, lyra and relay (`apps/lab/`) do not follow every rule here: read one for a surface it targets, not as a model.

Why the split: the manifest's data fields are meant to become library rows (deploy = a write, not a rebuild), so keeping them pure and schema-valid — with `db/` and `lib/` code firmly outside `app/` — is what makes the tree row-ready. A client-degrade app replaces `server/` with whatever serves its endpoints (per D2) and boots its shell factory from the entry point.

`ui/` is the app's renderer kit, and which renderer is a choice: a React or DOM terminal in a browser, a tty or ink one in a console. The core is surface-blind, so the kit is the only place that isn't — an app targeting two surfaces ships two kits against one registry contract, and nothing above `ui/` changes.

An app may stand a **sibling service** beside the main one — a connector host, a back-office tool — as its own process with its own port, manifest and charter. It is a separate app under the same roof, not a section of this one: it does not share the main app's shell, and what crosses between them crosses over the wire through a gate the main app owns. Treat it as a second application built by these same rules.

## The client-degrade path (D1)

Use this for offline, zero-backend and portable apps such as a tool served from a static host. The artifacts are identical across postures.

What changes is only who assembles and serves:

- **The shell is a factory, not a manifest.** The app's own boot (`boot()` in an app `npm create nisc` makes; mythos's `createAppShell`) builds it in the browser with everything environmental injected — the fetch seam, the app's `today`, the transform socket (rule 6). Nothing environmental is read from module scope, so a check constructs the real app with real deps and nothing leaks between runs.
- **`server/` is replaced by whatever serves the endpoints** (D2): in-memory fixtures, PGlite in the browser, a real backend, or a mix. Endpoints keep their URLs and shapes — that is what makes the posture invisible upstream. The client-side `fn` registry is the escape hatch here and only here (rule 7).
- **The app boots its own Vex engine**, prewarming and locking replay itself — see "Using Vex" for the exact seeding contract. Under moss the server does all of this; here the app does.
- **`inputs`, `seeds`, `scope`, `onSession` and `runs` have no host.** Whatever they derived, the factory derives at construction. There is no durable per-principal shell and no server-side resolution.
- **The first screen still arrives as markup.** A degrade app is not a blank page until its script runs.
  - `nisc export` runs the app's own boot at build, draws the settled screen to markup, and writes one file per path; the browser entry boots the same shell and adopts it (`@niscorp/cli` README, "An app with its own shell").
  - The `nisc.config.ts` hands over `shell` (the boot — unmemoized, handed a path and nothing else), `draw` and `adopt`. The build fails unless every path is drawn, whole, the same on a second boot, and adopted clean.
  - That makes the boot's determinism a rule here, not a nicety: no random id or wall-clock read may reach the markup. A read that answers differently in the page than it did at build is drawn again there — the build names every such read ("opened with …").

Say this out loud in the interview, because it is the part a user cannot infer: **in a degrade app the charter is not enforcement.** Ring 1 still decides what exists in the shell, and that is honest UI, but the data is in the browser and the policy is in the browser with it. Nothing here is a security boundary. An app that needs one needs a server (D1) — offer that rather than a scope rule that looks like a lock.

`fable` and `mythos` (`apps/lab/`) are arranged differently from the project tree above (`nova/`, `api/`, `vex/`, and mythos's `boot.ts`) — read them for the boot and engine wiring, not for the layout.
