# Moss — API Reference

Nineteen entry points: `@niscorp/moss` (the server), `@niscorp/moss/node` (the
Node listener and the built site), `@niscorp/moss/vite` (the dev plugin),
`@niscorp/moss/integrations` (a feature: services that add screens),
`@niscorp/moss/tide` (a feature: a write minted into tide as a fact),
`@niscorp/moss/agents` (a feature: a person’s own AI assistant using the app’s editors),
`@niscorp/moss/protocol` (the names of code that speaks the wire itself),
`@niscorp/moss/unverified` (the whole shell of a session),
`@niscorp/moss/client` and `@niscorp/moss/client/node` (the wire and its Node
host), `@niscorp/moss/terminal` (the terminal), and the render targets:
`terminal/react`, `terminal/vue`, `terminal/dom` (each with a `/server` entry
that draws to a string), `terminal/tty` and `terminal/ink`. The version is below 1.0 and
the package is live on npm all the same: what is documented here keeps working
from one release to the next, and what should go is deprecated, not removed.
0.5.0 is the one release that did not keep to that, with the maintainer's
approval: moss was rebuilt as modules and its entries were cut to what an app
calls. Its entry in `CHANGELOG.md` says what an app changes.

**What is exported is a file.** Every name an entry point exports is one line
of `packages/moss/api.txt` in the repository (it is not in the published
package): the entry point and the name (`. MossServer`). `pnpm check:api`
fails when the file and the entry points differ. What the file does not record
is a member or a signature: a member whose type changes moves no line.
Each exported name is documented below, under its entry point. Where this
document names a type, a constant or a file that no entry exports, it says
so: the name is there so a shape can be read, and an app reaches the shape
through the exported type that carries it (`NiscRuntime['fabric']`,
`Awaited<ReturnType<ShellHost['session']>>`).

The nisc packages (`charter`, `nova`, `prism`, `strata`, `vex`) and
`zod` are required peers. `react`/`react-dom`, `vue`, `ink`, `vite` and
`@niscorp/tide` are optional peers, needed only by the entry that names them
(tide: `@niscorp/moss/tide`). `hono`,
`@hono/node-server` and `ws` are moss's own dependencies.

## `@niscorp/moss`

### The manifest

#### `defineApp(app: NiscApp): NiscApp`

Returns its argument: the one name an app file needs besides its artifacts.
The manifest is read by a schema, and then frozen, where it is handed over:
in [`createServer`](#createserverapp-runtime-promisemossserver). Until then an
app may go on assembling it.

#### `NiscApp`

```typescript
type NiscApp = {
  charter: Charter;                                   // resolved per principal
  assignments?: Record<string, readonly string[]>;    // principal → roles (authored; or `identity`)
  wearable?: readonly (readonly string[])[];          // the role combinations one principal may wear
  actions: Record<string, ActionDefinition>;          // the app's actions
  layouts?: Record<string, LayoutVariant>;            // ring 2: variant id → { action, layout }
  behaviors?: ScopeBehaviors;                          // row-level scope semantics, per table or per profile
  entries?: readonly (SeedEntry | SeedMutation)[];     // the API surface: the reads and writes the app serves
  views?: readonly string[];                          // the database's views read as tables, read only
  viewExtensions?: readonly string[];                 // extensions whose functions those views may use
  resources?: Record<string, readonly string[] | { entities: readonly string[] }>;
  shell?: ShellManifest;                              // the server shell, as data — THE APP
  pages?: Record<string, PageManifest>;               // what is drawn at a path and kept by nothing
  grammars?: readonly Sequence[];                     // the app's own strata grammar sequences
  upgradedColumns?: UpgradedColumns;                  // JSON columns every vex read returns upgraded
  visitor?: { headers: readonly string[] };           // the request headers a function is told (see "Who is connecting")
  // the code seams
  scope?: (principal: string | null, identity?: IdentityRecord) => Record<string, unknown>;
  identity?: { as?: string; resolve: (principal, read) => Promise<IdentityRecord> };
  phrases?: (session) => Phrasebook | undefined | Promise<Phrasebook | undefined>;
  phraseKeys?: PhraseKeys;
  functions?: (session: FunctionSession) => readonly FunctionDefinition[] | Record<string, FunctionHandler>;
  onSession?: (session: FunctionSession) => void;
  runs?: RunSink;
  reconcilers?: Record<string, Reconciler>;           // what reconciles a canvas that names one
  reactions?: readonly { table; op?; run }[];         // see "Reacting to writes"
  // what is added to moss that is not its core (see "Features"); `Feature` is not exported
  features?: readonly Feature[];
};
```

Every field is an artifact (authored data) except the code seams — `scope`,
`identity`, `phrases`, `functions`, `onSession`, `runs`, `reconcilers`, a
reaction's `run` — and `features`. Absent `shell`, the app serves data only
(no server shells). Absent `functions`, `fn:` endpoints fail loudly.

- `assignments` is optional: an app that declares `identity` answers roles per
  principal and never builds the map. `wearable` declares the role
  combinations the boot gates check; absent, they are derived from
  `assignments`, one per distinct combination.
- `scope(principal, identity, { ago })` — what a principal is beyond its id (a tenant,
  an org). Moss always injects `{ userId }` (the principal; `'anonymous'` for
  nobody signed in); this contributes the rest, merged
  server-side and asked per request, so a value derived from the clock is
  never kept for a session. A `refresh: 'reactive'` read that stays open is
  asked for again once a minute, with the scope and the roles of that moment: a
  screen left open follows the clock a minute late at most, and what a role no
  longer grants is delivered no more, at most that minute after the identity is
  resolved again. Where more than a hundred open reads are due at one moment they
  are asked over up to half a minute, so with many people on it can be a minute
  and a half. Synchronous. `identity` is the record
  `identity.resolve` answered: absent for nobody signed in, and in an app with
  no `identity` seam. What `scope` answers is merged over that record's
  `scope`, the values that are kept for the session.
  The third argument (its type is exported as `ScopeClock`) has `ago(span)`:
  "now minus `span` milliseconds, at the moment the rows are read", for a read
  that keeps the rows of a recent stretch of time. `span` is a whole number of
  milliseconds above 0; any other is refused with a `TypeError` that names the
  scope value, when vex runs the read or when moss hands the values to a
  feature. A read uses it as any scope value,
  `{ gt: ['scans.scanned_at', { $scope: 'scanFrom' }] }`, and vex reads it
  again when its oldest row leaves that stretch instead of every minute (vex
  DOCS, "`ago(span)`"). A feature or an integration that is handed the scope
  values gets the moment, as an ISO string.

  ```typescript
  scope: (principal, identity, { ago }) => ({ scanFrom: ago(SCAN_MS) }),
  ```
- `identity.resolve(principal, read)` — who a principal is, resolved once per
  session and cached by moss (bounded by `runtime.identityMax` /
  `identityIdleMs`, re-resolved every `identityRevalidateMs`, which is
  `sessionRevalidateMs` unless it is set, and forgotten when a table it reads
  is written: see `identityRevalidateMs`). Returns an
  `IdentityRecord`: `{ roles, scope, installed?, tag? }`. `read(fingerprint,
  scope)` executes an entry the app serves through moss's engine, replay-only, under
  the policy of the charter role `identity.as` names (it throws when `as` is
  unset). Moss never reads inside the record's `scope`. Absent, `assignments`
  and `scope` answer, and every registered integration is live for everybody.
- `identity.tables` — the tables `identity.resolve` reads other than through
  `read` (its own SQL on `runtime.pool`, say): a write to one of them forgets
  every resolved identity, as a write to a table of an entry it reads through
  `read` does. Optional; those moss finds itself.
- `functions(session)` — the functions behind `fn:` endpoints. Called once
  for each shell that is built: the app's, a page's, and the one a reset
  builds. Like `onSession`, it runs before the shell finishes building, so it
  must not touch `session.shell` synchronously. It returns a list of
  `FunctionDefinition`, `{ id: string; description: string; execute:
  FunctionHandler }`: `id` is what the charter's `functions` and an `fn:`
  endpoint name, `execute` is what an `fn:` endpoint calls, `(data, signal) =>
  Promise<unknown>`, and `description` says what it does and what to send, for
  the model that writes a call to it (`session.functions()` lists it). Two
  under one id are refused: `moss: functions(session) returned "auth.leave"
  twice.` A map of handlers by id still works and is deprecated.
  **`server.checkFunctions()`** builds nobody's shell once, drops it, and reads
  what its `functions(session)` returned, so what is wrong with the functions
  is refused or said before anyone is served. The app calls it once it has
  the server, as a session hook may reach for the server, after it has
  mounted every route of its own, and before it listens. Nobody's shell
  makes its reads in-process, and the server takes no route once it has
  answered one: a route mounted after the check throws `Can not add a route
  since the matcher is already built.` `serve` of `@niscorp/moss/node` calls
  it, so do `nisc dev`, `nisc build` and `nisc check` after the project's
  `boot`, and `nisc start` once the project's `routes` and the site are
  mounted. It says: `[moss] functions(session)
  returned a map of handlers, which is deprecated: return a list of { id,
  description, execute }.`, or `[moss] functions with no description:
  auth.leave. Give each a description.` An empty description counts as none,
  and a function given by a map has none. **A shell has only the functions
  its principal's roles grant**, in the charter's `functions` part (names or
  globs, with `extends` and `deny`, as `actions`): a role with none may call
  none, and an `fn:` endpoint to one it does not grant fails when it is called.
  What a living shell has follows the roles an adopt answers, as its actions
  do.
  - **The boot is refused** where somebody is granted an action that calls a
    function their roles do not grant, and **`server.checkFunctions()` refuses**
    where an action, or a fragment the shells ship, calls a function the app
    does not have (`"home" calls "auth.leave", which the app has no function
    of`); an app with no `functions` has none. It reads the `fn:` endpoints of
    the actions granted to each role on its own, each combination `wearable` or
    `assignments` lists, and `public`, and of the fragments the shells ship,
    and lists every call that is missing: `"member" hold "chrome.topbar",
    which calls "auth.leave": their functions do not grant it`. A set handed
    over while the app runs is checked the same way. A name with a template in it
    (`fn: '{{$.saveFn}}'`) is worked out when it is called, and the shell's map
    decides then.
  - **`functions: ['*']`** grants every function, as an app had before this
    part existed. The boot says so for each role that has it: `role "member"
    allows every function ('*'): the generated actions of the people who hold
    it, or a role that extends it, may call any it does not deny`. Grant each
    role the functions it calls.
  - **The charter's own checks over the functions run in `checkFunctions`
    too**, against what nobody's shell was given: a deny that matches nothing
    refuses (`Charter is incoherent over the app’s functions — refusing to
    serve:`), and a grant that names no function or a function no role grants
    is said (`[moss] charter: role "member" allows "notes.ad" (functions)
    which matches nothing`). Every check reads nobody's functions: an app that
    hands a function only to signed-in sessions is refused where an action
    calls it, and a later session that adds one is not read again.
- `onSession(session)` — called once per living app shell, for session code
  that is not an endpoint (an observer, a roster). It runs before the shell
  finishes building, so it must not touch `session.shell` synchronously. Its
  return value is ignored. It does not run for a page.
- `runs: (record: RunRecord, session: FunctionSession) => void` — where model
  runs go. Fed by `session.recordRun`; no default sink, unset means
  unrecorded. A `RunRecord` carries `at`, `principal`, `shellId`, `agentId`,
  `agentPath`, `label`, `provider`, `model`, the token counts, `reported`,
  `steps`, `elapsedMs`, `outcome`, and optionally `turns: RunTurn[]` (the whole
  exchange; a tool call and its result are two turns) and `response`.
  - `at` is when the run was recorded, in epoch milliseconds. `agentPath` is
    the agent's lineage when one agent runs inside another, and `label` is the
    app's own name for the way in that produced the run.
  - `reported` is `false` when any step's tokens were counted and not
    reported by the provider. `outcome` is `'ok'` or `'failed'`.
  - A `RunTurn` is `{ role, content, calls?, name? }`. `calls` is what the
    model asked for on that turn, each `{ name, args }` with `args` the JSON
    text as the provider sent it; `name` is the tool a `'tool'` turn is the
    answer from.
  - `session` is the session that recorded the run, so a sink can write the
    record through `session.wire`, as the caller.
- `reconcilers` — nova `Reconciler`s by name. A canvas whose `reconcile` names
  one, in the app's shell or a page's, is reconciled by it whenever a
  `reconcile` step aims at it (nova's SHELL_DOCS.md, "A canvas that names its
  own reconciler"): handed each row as written, it decides what is kept,
  matched, moved and removed — several cards of one action on one list canvas,
  matched by a key and kept in the list's order. Every shell moss builds has
  them, the app's and each page's, the one a document is drawn from and the
  socket's: from one seed, a reconciler that answers the same rows the same
  way places the same instances in both. A reconciler
  is handed the shell `session.shell` is: what would change what the shell is
  made of throws there. **The boot is refused** where a canvas names one the
  app does not hand over: ``shell.canvases.1.reconcile: "keyed" is not a
  reconciler the app hands over in `reconcilers` ``.
- `views` — the names of the database's views that are read as tables, read
  only: how a role is given some columns of a table, or rows of several, without
  being granted the tables. The app creates each view in its own migrations, and
  the charter grants it by its name: `public: { data: ['public_sessions.read'] }`.
  A view is `<view>.read` in the `data` universe and nothing else, so a
  `write` grant naming one matches nothing (the charter says so, as it says of
  any grant that matches nothing), and a `*.read` wildcard reaches it as it
  reaches a table. What vex does with one — a read
  of it under the reader's row rules, every write to it refused, a reactive read
  of it answered again when a table under it is written, no join through it — is
  vex's ([Views](../vex/DOCS.md#views)). Absent or empty, no view is read, and the
  app's universe and the schema fingerprint are what they were.
  - **The boot is refused** where a name listed is not a view of the database: a
    table, a materialized view or nothing at all (`The views listed cannot be
    read: "nowhere" is not in the database, …`); and where a view listed uses
    anything but the app's tables and Postgres's own functions, such as a table
    of another schema or of Postgres's catalog, a materialized view, or a
    function the app wrote or an extension's ([Views](../vex/DOCS.md#views)).
  - `viewExtensions` lists the extensions whose functions the views may use:
    `defineApp({ views: ['nearest_sessions'], viewExtensions: ['vector'] })`
    for pgvector's distances. It says those functions read no table, which
    nothing checks: list only an extension that computes from its arguments.
  - **The boot says** where a role is granted a view and is not granted a table
    under it, so a review sees the new way to that table's rows: `[moss] public
    reads public_sessions, a view over class_sessions, which it is not granted.`
    It is one line for a role and a view, and names every such table.
    It says too where a role reads both, the table under row rules and the
    view under none, in the role's own policy as the boot compiles it (its
    `scoping` profile, the app's `behaviors` and moss's own rules on what was
    saved): `[moss] staff reads public_sessions, a view over class_sessions,
    without the row rules it reads class_sessions under.` Both are said, not
    refused: that is what a view is for.
  - A `deny` naming a view's write (`deny: ['public_sessions.write.*']`) matches
    nothing in the universe, and the charter refuses the boot for it
    (`dead-deny`), as it refuses any deny that matches nothing.
  - A JSON column read through a view is upgraded where `upgradedColumns` names
    it under the view ([Views](../vex/DOCS.md#views)).
  - `views` and `viewExtensions` are the one list of them, which `nisc
    migrate` reads too: a `runtime.vexConfig` that has either refuses the boot.
  - `nisc migrate` reads the views the app lists, so a run that drops one is a
    removal, refused without `--allow-removal`, as a dropped table is. One
    dropped and made again in the same run is not. A run that leaves a listed
    view the boot could not read is refused, applying nothing, with the boot's
    words (`"sized" uses table pg_catalog.pg_class, which vex does not
    follow`).
- `grammars` — strata sequences for documents only this app defines the shape
  of (its kit's component props, and the values of its `upgradedColumns`). See
  "Documents are read in this code's grammars" below.
- `upgradedColumns` — the app's JSON columns whose values are stamped in
  another column of the row, keyed by table and column:
  `{ answers: { plan: { stamp: 'grammar', kind: 'acme.answers/plan' } } }`, or
  with the kind read from the row, `kind: { grammar: 'acme.notes', column: 'kind' }`,
  and what a read does with a row that does not upgrade, `unreadable: 'refuse' | 'omit' | 'null'`.
  Moss hands them to the app's engine, and to the one that answers intents,
  with the upgrader it builds from nova's, Prism's and vex's grammars and the
  app's `grammars`: every read through either returns those columns upgraded,
  before its mapping. What a read must select and what a row that does not
  upgrade does are vex's ([Upgraded columns](../vex/DOCS.md#upgraded-columns)).
  Only the app's own tables can be named: a feature's tables, the
  artifactory's and the generation pointer's are read by their owner's own
  entries, which read them as stored. **The boot is refused** where a table
  named is one of those, where a kind, or the grammar of a kind read from the
  row, is in none of the upgrader's grammars, where a column or its stamp is not a json
  column of the database, and where a seeded read in `entries` does not compile
  (moss compiles each one at boot, and each one a refresh hands over, only for
  an app that names `upgradedColumns`).

A `LayoutVariant` is `{ action: string; layout: LayoutNode }` — ring 2: the
charter's `layouts` section selects who is granted which variant id, and moss
puts the granted variant's layout where that action's layout is kept in the
shell ("Where an action's layout is kept", under `createServer`). The base is
the floor; variants enrich upward as grants. A role, or a combination
of roles somebody may wear, that is granted two variants of one action refuses the
boot, and so does a variant of an action the app does not have.

#### `ShellManifest`

```typescript
type ShellManifest = {
  canvases: ShellCanvas[];        // a canvas's `initial` may be a CANDIDATE list
  layout?: LayoutNode;            // the frame — CanvasSlot markers, served verbatim
  layoutStore?: Record<string, LayoutNode>;   // what a `{ ref: id }` in the frame resolves to at boot; no name is `frame` or begins with `action/` or `canvas/`
  fragments?: Record<string, ActionFragment>;
  inputs?: (session: { principal, actions, roles, identity, wire }) =>
    Record<string, Record<string, unknown>> | Promise<…>;
  seeds?: (session: { principal, actions, roles, wire }) =>
    Record<string, CanvasSeed[]> | Promise<…>;
  components?: Record<string, { meta?: { description?; propsSchema? } }>;
};
```

Two per-principal boot hooks, both of which may be async and are handed the
session's governed `wire`. `inputs` derives boot **data** (nav flags, user
chips), merged over each canvas's static seed. `seeds` derives boot
**instances**: by canvas id, the actions to push, in order, ring-1-filtered
like every other mount — a seed for an action the shell is not built with
does not mount. A shell is built with what its principal is granted and what
they generated.
A `CanvasSeed` is an action id or `{ action, input?, with? }`, and a
`ShellCanvas` is nova's canvas config with `initial` widened to one seed or a
list of candidates. Neither type is exported by name: `ShellManifest['canvases']`
carries both. Of a list of candidates, the first action the principal is granted
mounts; a canvas none of whose candidates they are granted starts empty. A canvas's
`reconcile` names one of the app's `reconcilers`.

`components` is the kit as the server knows it: each component's name, with
its `meta` (a `description`, and `propsSchema`, the zod schema of its props).
A name listed there is registered in the shell whether or not a layout of the
app uses it. The `components` of the app's own `shell` are also the kit a
bundle's layouts are checked against at intake, and the one the integrations'
contract lists ([`@niscorp/moss/integrations`](#niscorpmossintegrations)): a
bundle's layout that uses a component not listed there is refused, and where
a component's `propsSchema` is a zod object, so is a prop it has no place for.

#### `PageManifest` — `app.pages`

```typescript
type PageManifest = ShellManifest & {
  path: string;      // "/about", "/docs/:slug" — literal segments and `:name` parameters
  params?: string;   // the canvas whose seed receives the path's parameters as input
  connect?: 'press'; // connect when somebody first presses something, not as the page opens
};
```

`shell` is **the app**: one durable shell per signed-in person, the thing that
rearranges itself around them. A **page** is the other thing a path can lead
to — a welcome, the docs, a published talk. It is a shell manifest of its own
(a frame, canvases, what mounts on them), drawn for whoever asks and then let
go. It is the same machinery with the keeping taken out:

- **The same actions and the same charter.** What exists on a page for a given
  person is ring 1, as everywhere: a strip saying who is signed in is an action
  a member is granted, on a canvas whose candidate list a stranger is granted
  none of. Nothing in a layout asks who anybody is.
- **The same policy on every read.** A page's endpoints ride the server's own
  surfaces as whoever asked — nobody, or the signed-in principal.
- **No shell is kept.** A page's shell lives for one read (the document) or one
  connection (a terminal on a page that can still do something). A principal's
  app shell is neither built nor touched by a page.
- **`onSession` does not run.** Session code is the app's. `functions` are
  endpoints and serve a page's actions as they serve the app's.

A path matches a page when both have the same number of segments and every
literal one is equal; nothing else (no wildcards, no order). Two pages that
could both answer one path are refused at boot, as is a `params` canvas the page
does not have, and a path that names one parameter twice (`/docs/:id/versions/:id`:
the parameters are handed over by name). Any path no page answers is the app's.
A page with no `params` hands its path's parameters to no canvas.

**`connect: 'press'`** is for a page most people only read. A page that can
still do something has a connection, and a shell of its own, for as long as it
is open, also for somebody who never presses anything. With this, its terminal
waits with both until the first press: what they read is the page as it was
drawn, `status()` is `'static'`, and no place is taken in `anonymousShellMax`.
The first press connects and is sent once the screen it was made on is there
again; what is pressed or typed after it goes along in order. If that canvas has
changed since the page was drawn, the press is not sent: the screen shows what
is true now, and the press counts as dropped, as after any reconnect.

- What is on the page does not change by itself until it connects: at the first
  press, or when it comes back, shown again after it was hidden or online again
  while it is shown (`onResume`), as what it shows may be old by then. A page that
  has to change while somebody only looks at it leaves `connect` out.
- `publish`, `back` and `popTo` before the first press do nothing.
- Its shell is whole before its first screen is sent (or two seconds old), so an
  action that signs somebody in or out as it mounts does not belong on such a page.
- A page that was not drawn whole in time connects as it opens, as does one the
  server did not draw.

Whether a page may be kept by a cache, or written to a file, is not a property
of the page: see [who may keep a page](#who-may-keep-a-page).

#### `phrases` / `phraseKeys` — the words a shell wears

The language twin of `scope`. Moss renders server-side and serializes; between
those two, every word the reader will see is present at once, so that is where a
language is applied — one pass over the frame with
[`@niscorp/nova/i18n`](../nova/src/i18n), source phrase in, translated phrase
out. Nothing downstream (the socket, the delta encoder, the terminal) learns a
language exists.

```typescript
phrases?: (session: { principal: string | null; identity: Record<string, unknown>; wire: FetchFn }) =>
  Phrasebook | undefined | Promise<Phrasebook | undefined>;      // source phrase → translation
phraseKeys?: PhraseKeys;                                         // which keys carry prose
```

- Per **principal**, because a shell is per principal. Resolved once when the
  shell is built, so changing somebody's language is a `reset`/rebuild — exactly
  like changing their catalog. May be async; it is handed the session's wire
  and the scope half of the resolved identity, so a book can be read from rows.
- Returning `undefined` or `{}` is the **source language** and costs nothing: the
  pass returns the same tree object and the frame serializes to the bytes it
  always did.
- **Freeze the book** (`Object.freeze(book)`). A canvas nothing changed on is not
  drawn again, and a book that is not frozen could have changed: with one, every
  canvas is drawn at every change of any.
- `phraseKeys` is how an app names its own prose-bearing keys — nova's defaults
  plus, typically, a display-field suffix (`{ suffixes: ['_display'] }`) so the
  closed-set words a query manufactures are translatable without listing them.

Moss supplies the *mechanism*; where the words come from is the app's business
(rows, files, an API). See [`/docs/I18N.md`](../../docs/I18N.md) for the whole
picture, including the three channels this pass deliberately does not cover.

#### `FunctionSession`

What the manifest's in-process functions close over:

```typescript
type FunctionSession = {
  shell: Shell;                    // the session's living, durable shell (a getter — a reset replaces it); eight members throw
  artifacts: SessionArtifacts;     // what this principal saved, and saving: `session.artifacts`, below
  draft: SessionDraft;             // what is being generated in this one shell, before it is saved: `session.draft`, below
  principal: string | null;
  actor?: string;                  // set where an agent of the principal's asks: the agent's own principal
  roles: readonly string[];
  identity: Record<string, unknown>;  // the scope half of the resolved identity
  actions: readonly string[];      // the ids of the actions the shell was built with: what the roles are granted, installs filtered, and what the principal generated
  wire: FetchFn;                   // the server's own surfaces, as this session
  grant: (token: string) => void;  // session GRANT (login): send it down, reconnect
  revoke: () => Promise<void>;     // session REVOKE (sign-out): close 4403, evict
  answerIntent: (                  // a query written for an intent, as this principal
    writers: { generateDsl: GenerateDsl; mapToShape: MapToShape },
    asked: { intent: string; shape: unknown; context?: Record<string, unknown> },
  ) => Promise<QueryResponse>;
  recordRun: (run: Omit<RunRecord, 'at' | 'principal' | 'shellId'>) => void;
  functions: () => readonly { id: string; description?: string }[]; // the app's functions this session may call, what its roles' `functions` grant
  visitor?: { ip: string | null; headers: Readonly<Record<string, string>> } | null; // what was read from the request that opened this shell; moss always sets it
};
```

`visitor` is the IP and the headers the manifest lists, read once from the
request that opened the shell ([Who is connecting](#who-is-connecting)). It is
`null` on the app's shell for somebody signed in, which serves every connection
they open: a limit for them is keyed on `principal`. A function that limits
what nobody signed in may do keys on `visitor.ip`:

```typescript
functions: (session) => [{
  id: 'store.buy',
  description: 'Buys one thing for nobody signed in',
  execute: async (data) => buy(data, session.principal ?? session.visitor?.ip ?? null),
}],
```

`revoke` settles when the credential is gone: under `session: 'sessions'` it
deletes every session the principal has (`revokeAllFor`). It need not be
awaited: a failure is logged. `recordRun` is a
no-op when the manifest declares no `runs` sink.

**`shell` refuses the eight members that change what a shell is made of**:
`registerAction`, `removeAction`, `addCanvas`,
`removeCanvas`, `setCanvasLayout`, `setLayout`, `setPhrases` and `dispose`
throw, and so do `set` and `delete` on its `layoutStore`, which is to read. A
definition read off it (`shell.getRuntime(id).definition`) is the action as it
was written, with the layout it is drawn with now in place: where moss keeps a
layout does not show. An action, a fragment, a canvas, a layout and the phrases reach a shell
through moss, which verifies them and decides who is granted them; added on the
shell directly they are not verified, are in nobody's catalog and are gone
when the shell is rebuilt. Everything else (reads, navigation, `dispatch`,
`publish`, the observers) works as on nova's `Shell`, which is still the
type. Code that goes around moss anyway takes the whole shell from
`@niscorp/moss/unverified`, so the file that does it says so in its imports.
The shell of what `server.shells.session(…)` answers is the same shell.

```typescript
import type { FunctionSession } from '@niscorp/moss';
import { unverifiedShell } from '@niscorp/moss/unverified';
import type { ActionDefinition } from '@niscorp/nova';

const register = (session: FunctionSession, definition: ActionDefinition): void => unverifiedShell(session).registerAction(definition);
```

**A session says who is calling and has no key.** It carries no `runtime`
(the database pool, the operator key) and no `policy` (the
object the routes enforce for everybody wearing those roles). What app code
needs of either has a call:

- **A read or a write as the caller**: `session.wire`, the routes, enforced.
- **A query written for an intent**: `session.answerIntent(writers, asked)`.
  The routes replay stored queries and write none. An app that lets a model
  write one hands over vex's two writers (`generateDsl`, `mapToShape`), the
  intent and the shape. The query is written, compiled and run under the
  policy and the scope values the routes serve this principal under, resolved
  when it is asked: the writer is shown only the tables they may read, and a
  query that reaches past their policy is refused. A replay of an entry that
  declares a `reach` is served at that reach, as the routes serve it. It is kept in the cache the
  routes replay from, so `answer.meta.cache.fingerprint` replays over
  `session.wire` afterwards, for whoever the policy lets. Moss keeps one
  engine for each `writers` object: hand over the same object each time. It
  rejects with what vex throws (`code: 'unsatisfiable'`, `'scope_denied'`).
- **What the caller's roles may read and write**, for code that chooses what
  to offer: `server.policyForRoles(session.roles)`. A copy compiled for the
  asking, the asker's own.
- **The app's own database**, for machinery no caller's policy describes
  (minting a session for somebody else, a sync, a refresh): the runtime the app
  created and handed to `createServer`, closed over where the app builds its
  manifest. Moss does not hand it back.

The run sink, with what a record carries:

```typescript
import type { RunSink, RunTurn } from '@niscorp/moss';

const runs: RunSink = (record) => {
  const turns: readonly RunTurn[] = record.turns ?? [];
  console.log(record.agentId, record.totalTokens, turns.length);
};
```

#### `session.artifacts` — what the session's principal saved

What somebody or a model generated while the app runs is kept by moss, as a
version, in two tables of its own. Four kinds are kept: a layout (for an
action, or for the app's own shell), an action, a fragment, and a read vex
wrote. A session saves for its own principal. A layout for everybody is
published from the server and never from a session (`server.defaults`, under
`MossServer` below). Not built yet: a layout of a page's shell, and an action,
a fragment or a read for everybody.

```typescript
type SessionArtifacts = {
  save: (artifacts: readonly { kind: ArtifactKind; id?: string; body: unknown }[]) => Promise<{ save: string; artifacts: readonly { kind: ArtifactKind; id: string }[] }>;
  list: (kind?: ArtifactKind) => Promise<readonly ArtifactVersion[]>;
  history: (kind: ArtifactKind, id: string) => Promise<readonly ArtifactVersion[]>;
  restore: (kind: ArtifactKind, id: string, save: string) => Promise<{ save: string }>;
  reset: (kind: ArtifactKind, id: string) => Promise<{ save: string }>;
};

type ArtifactKind = 'layout' | 'action' | 'fragment' | 'read';

type ArtifactVersion = {
  kind: ArtifactKind;
  id: string;
  save: string;               // the save this version belongs to
  createdAt: string;          // ISO
  copiedFrom: string | null;  // the save it is a copy of, where it is one
  body: unknown;              // null: this version says none is in force
};
```

The three types are reached as `FunctionSession['artifacts']`; none is
exported by a name of its own.

**A layout's body** is `{ ref, layout, use? }`. `ref` is the name the layout
of the action it is for is kept under in the shell's layout store,
`action/<the action's id>`, or, for a layout of the app's own shell (further
down), `frame` or `canvas/<a canvas's id>`. `layout` is a nova layout.

```typescript
functions: (session) => [
  {
    id: 'layout.keep',
    description: 'Keeps a layout for the deals list as the person’s own. Send { layout }.',
    execute: async ({ layout }) => session.artifacts.save([{ kind: 'layout', body: { ref: 'action/deals.list', layout, use: true } }]),
  },
],
```

**A generated action's body** is a nova action definition without an `id`,
and **a generated fragment's** a nova fragment without one. Moss gives the id:
`generated.` and a uuid, which `save` answers. A body that names another id is
refused, and a save that names the `id` of one of the principal's own is a new
version of it.

```typescript
functions: (session) => [
  {
    id: 'screen.keep',
    description: 'Keeps an action the person generated. Send { action }.',
    execute: async ({ action }) => session.artifacts.save([{ kind: 'action', body: action }]),
  },
],
```

- **It is its owner's and nobody else's.** It is among the actions (or the
  fragments) their shells are built with, its layout is in their layout store
  under `action/<its id>`, and a layout of their own may be saved for it as
  for a shipped action. No charter grant is asked about it, and it is in no
  catalog: `/catalog`, the socket's hello and `server.catalogOf` answer what
  the charter grants. What somebody generated is listed by
  `session.artifacts.list('action')`.
- **It ages out when nobody uses it.** With `runtime.artifactsUnusedMs`, a
  version of an artifact a person saved is stamped as used when a shell is
  built for them (`last_used_at`, once an hour at most), and every artifact of
  theirs whose newest version was neither saved nor used within that time is
  deleted, every version of it, by a sweep that runs as the server comes up and
  then every hour. What is published for everybody never ages, and what the
  build ships is not a row. Without the setting nothing is deleted. A limit
  that is not a whole number of milliseconds, or is under two hours
  (7,200,000 ms), refuses the boot.

  **Time the app is down counts as unused.** After a downtime longer than
  `artifactsUnusedMs`, the sweep as the server comes up deletes everything of
  everybody's that was not used since. With `runtime.artifactsUnusedSinceStart:
  true` the time is counted only since this server started: the sweep deletes
  nothing until the server has been up for `artifactsUnusedMs`, so what was
  last used before the start is unused from the start on. Running time before
  the start does not count either, and a server restarted more often than
  `artifactsUnusedMs` deletes nothing.
- **It reaches its owner's open shells a moment after the save answers**, as a
  saved layout does, and not before: a function that saves an action and
  opens it in the same call finds it not there yet. One that is to be seen at
  once is added to the draft (`session.draft`, below), which answers when the
  shell has it.
- **What it defines replays reads, and calls the functions its owner's roles
  grant.** An `fn:` endpoint names a function its owner's roles grant in the
  charter's `functions` (`session.functions()` lists them with their
  descriptions, for the model that writes it); one they do not grant is refused. Every other endpoint is a
  `POST` to the app's vex route (`/api/vex`, or `/api/<resource>/vex`) whose
  `request` names one fingerprint, written out. That fingerprint is a read the app ships or
  was handed (`replaceEntries`) that its owner's policy may replay, or a read
  vex wrote that its owner saved (below). Refused, with a sentence: a function
  its owner's roles do not grant, a write, a read its owner may not replay, any other fingerprint (a
  query a model wrote that nobody saved, `fp_…`, among them), a fingerprint
  that is computed, an address with a template in it, and every other
  address.
- **Moss checks the artifact, and what it is combined with is nova's.** Once
  it is in a shell it is an action, or a fragment, like any other. A message
  it emits reaches every action open in its owner's shell. The steps of a
  fragment run inside the action it is wrapped around, with that action's
  endpoints, and where both define an endpoint of one name the action's is
  the one called. What an assistant is told it may generate is the app's to
  decide: it writes the prompt, and its own function calls `save`.
- **A generated action opens the actions its owner is granted**, their own
  generated ones among them, and no other: nova's audit is run on it with
  those as its catalog, and what it finds refuses the save, as it does for a
  saved layout. So do a component no shell of the app has, and a layout that
  names a ref moss keeps a layout under (`action/…`, `canvas/…`, `frame`). A fragment is checked against its schema, its id, its
  layout and its endpoints, and not against that audit, which reads a whole action:
  a step of a fragment that opens an action its owner is not granted is refused
  by nova when it runs, because that action is not in their shell.
- **It is checked when it is saved and again when a shell is built.** One
  that no longer passes (its owner lost the grant its read needs, say) is left
  out of every shell built from then on, with a line (`[moss] the action "…"
  of … is left out: …`).
- **A reset takes it out of its owner's shells**, and the layouts they saved
  for it are not drawn while it is out: a layout whose action its owner has
  no longer is not loaded. `list('layout')` still lists them. Going back to a
  version of the action brings both back.
- **No action an app ships or hands over, and no fragment of a shell, has an
  id beginning with `generated.`**: a boot, `replaceActions` and the
  manifest's parse refuse one. Nor is an action under the id of a fragment a
  shell ships, since a nova shell keeps both in one registry: a boot and
  `replaceActions` refuse that too.
- A fragment that left, by a reset or because it no longer passes, is taken
  out of a shell that is already open, as an action is. What was opened with
  it stays as it was composed.

**Every call is for the session's principal, and no call can be for anybody
else.** No argument names whose rows are meant. Moss runs its own entries over
the two tables as the caller, with the scope values the routes serve that
caller under, and under one row rule: a caller reads and writes only the rows
whose `principal` is their `userId`, and a row they insert or update carries
it, whatever the statement says. Vex keeps that rule on every read and every
write; moss's code passes no principal. **Who may save at all is the charter's**: a function that calls
`session.artifacts.save` is the app's, an action calls it, and the charter
says who is granted that action. A session nobody is signed in to saves nothing
and lists nothing: everybody who is not signed in shares one `userId`.

- The layout is the principal's and nobody else's. Moss gives it its id, a
  uuid, and answers it; a save that names that `id` is a new version of the
  same layout, and an id that is not one of theirs is refused.
- Several of somebody's own may be for one ref: the one whose body says
  `use: true` is the one their shells draw, and marking one takes the mark off
  their others for that ref in the same save. One that is not marked is kept
  and not drawn.
- Their open screens follow at once, with what was typed into them kept; in a
  deployment of several processes the others are told over the fabric
  (`adopt`, under "Many processes").

**Whose a row is, is the caller's `userId`**: the scope value moss supplies
for every caller, which an app's `scope` can set. An app that gives a person one account for each tenant
keeps their layouts apart by tenant. An app where one account spans tenants
has that person's layouts follow them into each. In neither does anybody read
or write a row of another account.

**A read vex wrote** for a request (`session.answerIntent`) is saved under
the fingerprint vex gave it, with no body:
`session.artifacts.save([{ kind: 'read', id: 'fp_…', body: undefined }])`.
Moss takes the entry from vex's own table and keeps it as written: the query,
the Prism config of its mapping, its shape and its intent, so a read that
comes with a body is refused.

- **It is answered to the person who saved it and to nobody else.** When one
  of their requests replays that fingerprint, moss answers it, compiled, from
  their rows. Anybody else who sends the fingerprint gets what vex's own table
  still has under it, as for any query vex wrote and nobody saved, and a
  caller nobody is signed in for is never answered a saved read.
- **It is a query vex wrote, and is kept as one.** Vex's limits apply to it
  (`maxLimit`), as they do not to an entry the app ships. A request that names
  its fingerprint with an intent and a shape is written anew by vex into its
  own table; the saved read is what its owner is answered until they save the
  new one.
- **It survives a schema change that does not touch what it reads.** Vex drops
  the copy in its own table at the first replay after any schema change; the
  saved one is not dropped. One whose query no longer runs is refused by vex
  when it is replayed, and is left out of what is in force with a line
  (`[moss] the read "fp_…" of … is left out: …`), with any generated action of
  its owner that replays it.
- **Its owner's policy applies when it is replayed.** A generated action over a
  read whose tables its owner can no longer read stays in force, and its
  replay is refused, where one over such an entry the app ships is left out.
- **A generated action may replay a read its owner saved**, as it may an entry
  the app ships that its owner may replay. A draft takes a read too, and an
  action added to the same draft may replay it.
- **What is refused**, in a sentence: a read with no id, or with a body; one
  under the fingerprint of an entry the app ships or was handed; one vex did
  not write for a request; a write; one whose mapping vex kept no config for
  (it was written before vex kept one: ask for it again); and one whose query
  does not run against the schema.

**What a shell draws under an action's ref**, the first of these that there
is: the principal's own layout marked in use; the layout variant their roles
are granted (`app.layouts`); the layout published for everybody that is marked in use
(`server.defaults`); the layout the build ships.

**What is refused**, at a save and at a restore, in a sentence, with nothing
written: a body that is not `{ ref, layout, use? }`; a `ref` nothing is kept
under for the principal (an action they are not granted, or one that is not in
force; an action with no layout of its own, or one that names a layout of the
store by its id; any name that is none of `action/<id>`, `frame` and
`canvas/<id>`); a component no shell of
the app has (and a prop its declared schema refuses, as for an integration's
layouts); a layout that names a ref moss keeps a layout under (`action/…`,
`canvas/…`, `frame`); and what nova's audit
(`auditAction`) finds of the action with the layout in place and does not find
of the action as it is built (a binding to a key the action has no data for,
a control the action listens on that the layout leaves out, a control no
trigger handles). The same is asked of every saved layout when a shell is
built, there against the components of that shell alone: one that does not
pass is left out, what is under it is drawn, and a line says why (`[moss] the layout "…" of … is left out: …`). One whose ref
its owner's store keeps nothing under any more (the action left, or they
are granted it no longer) is not loaded and nothing is said.

**The layouts of the app's own shell** are saved with the same calls: its own
under `ref: 'frame'`, and a canvas's under `ref: 'canvas/<the canvas's id>'`.
`session.artifacts.save([{ kind: 'layout', body: { ref: 'frame', layout, use:
true } }])`.

- **They are the app's own shell's.** Under either name that shell draws the
  first of these that there is: the principal's own marked in use, the one
  published for everybody that is marked in use, the one the manifest
  declares. A page draws the layouts its own manifest declares, whatever was
  saved: an app that lets people save a frame has, in a page, a screen no
  saved frame changes. A draft of a page's shell takes none.
- **A shell manifest with no `layout` has none to take the place of**, nor
  has a canvas with no `actionLayout`, or with one that is the name of a
  stored layout. A save for one is refused as for any ref nothing is kept
  under.
- **What is refused**: a body that is not `{ ref, layout, use? }`, a component
  the app's own shell has none for (and a prop its declared schema refuses),
  and a layout that names a ref moss keeps a layout under. Nova's audit reads
  an action, and is not asked of these. One that names a ref nothing is kept
  under is saved, and nova draws its error box in that place, as it does in
  an action's layout.
- **A frame may leave a canvas of the shell out.** That canvas stays the
  shell's and is drawn nowhere: what is mounted on it runs unseen, and what an
  action opens on it does not show. Moss does not refuse it. An app that wants
  every canvas placed checks the layout in its own function before it saves.

**A canvas that only a layout's slot draws goes when the slot goes.** Nova
gives a shell a canvas when something is first pushed onto it, whether or not
its manifest declares it, and it is drawn where a layout has a canvas slot for
it (`{ component: 'CanvasSlot', props: { canvasId: 'notes' } }`). Moss reads
which canvases the layouts a shell is built from have a slot for and its
manifest does not declare. Every layout counts (the frame, a canvas's, an
action's that the principal is granted, a fragment's, one the app keeps in its
layout store), the build's and a saved or generated one alike. Once a layout
leaves force and no other has a slot for such a canvas, an open shell loses
the canvas, with what is mounted on it. A slot whose `canvasId` is worked out
when it is drawn (`'$.c.id'`, a template) counts for none. Moss gives a shell
no canvas, and the canvases a manifest declares are never taken out. What is
pushed onto a canvas after its slot went is mounted and drawn nowhere, as on
any canvas no layout has a slot for.

**A save, a restore and a reset each add rows and change none.** The one
column moss changes is `last_used_at`, and the one delete is the aging sweep's
("It ages out when nobody uses it"). `list` answers the latest version of each
of the principal's artifacts that has a body. `history` answers the versions
of one, the newest first (the newest 500). `restore` is a new save that contains
a copy of a version and says which (`copiedFrom`); it is checked as a save
is. `reset` is a new save whose version has no body: none of the principal's
is in force under that id, and what is under it is drawn again. A reset is a
version too, and can be gone back from. Two saves by one person at the same
moment can each leave a layout marked in use for one ref. The later one is
drawn. The next save that marks one for that ref, or takes the one in use out
(a reset, or a save of it without the mark), takes the mark off the rest.

The rows are in `artifact_saves` (one for each save) and `artifacts` (one for
each version a save contains), which migration `nisc.moss/5` makes. They are
read and written through three vex entries of moss's own that no route serves
(`src/artifactory/saves.ts`). What is in force for an artifact is its latest
version by `created_at`; every id moss gives is a uuid. A body is kept with
the grammar stamp it was written at and is brought to the grammars the server
runs when it is read. What somebody saved is asked of the rows once for each
shell that is built for them and once for each adopt; nothing of it is kept in
memory, so a save made in another process is theirs here at the next build
whether or not a fabric is set. The entries are loaded when the server boots,
and a boot that cannot load them fails. A row always has a principal: the two
`principal` columns refuse a null, so an app whose `scope` answers no `userId`
for somebody saves nothing for them.

**No caller's `userId` is `*`.** What is published for everybody is kept as
the rows of that one principal, under the same row rule, so a caller whose
`userId` were `*` would read and write what is published as their own. Moss
refuses one wherever it composes a caller's scope for vex: no shell is built
for them (`moss: a caller’s \`userId\` is "*", …`), `/api/vex` answers them
500, and an intent a function asks for them is refused. An app's sign-in, or
its `scope`, answers another id. A scope that carries `artifactSavedBy` is
refused in the same places: who made a save is written from that value, and
it is moss's to say. (`server.executeAs` is the app's own code, and hands vex
the scope it is given.)

**The row rule is moss's, wherever a policy is compiled.** The two tables are
in the data a charter selects from, as every table is: no role reaches them
unless its charter grants them. A role that is granted them, by name or by a
wildcard (`*.read`), reads and writes its own rows there and nobody else's,
because the same rule is part of the policy `server.policyForRoles` answers.
An app does not say otherwise: `behaviors` that name either table refuse the
boot. (A policy an app compiles itself, from its charter and its own
`behaviors` and without the server, does not carry the rule.) Moss's own
entries only add rows. An app whose charter grants a role update or delete
on the two tables, and that ships an entry of its own to do it, lets that
role change or remove its own rows, and never another's. A save itself (a row
of `artifact_saves`) is moss's alone to make: who made it (`created_by`) is
written from a scope value no caller's scope carries (`artifactSavedBy`), so
an app's entry that inserts or updates one for a caller is refused (500,
`missing_scope`).

**A save is not told to `app.reactions`.** Moss's own entries tell the app's
engine which tables changed, so a read of the app's that follows them
refreshes, and tell no subscriber of the routes. The function that saved
knows that it did.

#### `session.draft` — what is being generated in this shell

What a person or a model is still working on is in the draft of the one shell
it is worked on in. It is shown there at once and saved nowhere: no other
shell has it, the person's own others included, and it is gone when the shell
is (a reset, an idle shell that was dropped, a restart).

```typescript
type SessionDraft = {
  add: (artifacts: readonly { kind: ArtifactKind; id?: string; body: unknown }[]) => Promise<{ step: number; artifacts: readonly { kind: ArtifactKind; id: string }[] }>;
  list: () => readonly { kind: ArtifactKind; id: string; body: unknown }[];
  remove: (kind: ArtifactKind, id: string) => Promise<{ step: number }>;
  show: (step: number) => Promise<void>;
  discard: () => Promise<void>;
  save: () => Promise<{ save: string; artifacts: readonly { kind: ArtifactKind; id: string }[] }>;
};
```

```typescript
functions: (session) => [
  {
    id: 'screen.try',
    description: 'Shows an action the person is trying out, without keeping it. Send { action }.',
    execute: async ({ action }) => {
      const added = await session.draft.add([{ kind: 'action', body: action }]);
      session.shell.push('main', added.artifacts[0].id);
    },
  },
  { id: 'screen.keep', description: 'Keeps what the person is trying out.', execute: async () => session.draft.save() },
],
```

- **`add` takes what `session.artifacts.save` takes and refuses what it
  refuses**, with the same sentences. Each artifact is checked beside what is
  in force for the principal with the draft laid over, so a layout may be for
  an action that is itself in the draft. A draft is one shell's, so what is
  added to it is checked against the components of that shell, where a save
  is checked against those of any shell of the app. A new action or fragment
  gets its `generated.` id here, and keeps it when the draft is saved. An `id` names
  one in the draft, or one the principal saved: a new take of it, which stands
  in for the saved one in this shell until the draft is saved or the take is
  taken out. An add that marks a layout `use: true` takes the mark off the
  draft's others for that ref, as a save does.
- **What is added is in the shell when the add answers.** The function that added an action
  opens it on its next line. An open screen follows a drafted layout with what
  was typed into it kept, as it follows a saved one. An add the shell could not
  take rejects, and the draft is as it was.
- **What the shell draws**: what is in the draft, then what `session.artifacts`
  would draw. A drafted layout marked `use: true` is drawn in place of a saved
  one that is marked for the same ref.
- **`list`** answers what the draft contains, and **`remove`** takes one out of
  it; what is under it is drawn again. **`discard`** empties it.
- **Each add or removal is a numbered step**, from 1. **`show(step)`** has the
  shell show the draft as it was after that step, and `show(0)` none of it. A
  add or a removal while an earlier step is shown goes on from that step: the
  steps after it are dropped. The steps are the draft's and are saved nowhere.
- **`save`** is one save of what the draft contains, as the principal's own and
  under the ids it had, checked once more. The draft is then empty and the
  shell keeps what it shows. An empty draft is refused.
- **Calls on one draft are taken in turn**: each starts from the draft as the
  one before it left it.
- A session nobody is signed in to has no draft, as it saves nothing. Every
  call on the draft of a shell that was replaced since is refused (`moss: this
  session’s shell is gone, and its draft with it.`), `list` and `save` among
  them: what was in it is saved by nobody.

### The environment

#### `NiscRuntime`

```typescript
type NiscRuntime = {
  pool: PgPool;                    // SQL
  db: MutationClient;              // writes
  cache?: CacheBackend;            // defaults to vex's postgres cache on `pool`
  vexConfig?: Omit<NonNullable<QueryEngineConfig['config']>, 'views' | 'viewExtensions'>;  // the query engine's settings (limits, read timeout); default vex's own
  vexRows?: LiveRowsConfig;        // the query engine's rows cache and followed reads (`ttlMs`, `changes`, bounds); default vex's own
  vexMaxRequestBytes?: number;     // the largest body a request from outside may send to the vex routes; default 1 MiB, `Infinity` is no limit
  vexOverNetwork?: boolean;        // `false`: the vex routes answer only what the server asks itself; default true
  embed?: (text: string, dimensions?: number) => Promise<number[]>;  // a text as a vector, for `semantic` filters; default none
  answerReadableRows?: boolean;    // a write on the vex surfaces answers only the rows the caller may read; default false
  checkMovedRows?: boolean;        // refuse a write that moves a row out of the caller's update rule; default true
  session: SessionVerifier | 'sessions' | 'dev-open';  // REQUIRED — no default
  origins?: readonly string[];     // origins that are the app's own page, beside the host a request names (a proxy that rewrites `Host`)
  migrations?: 'apply' | 'verify'; // the boot's ledgered run; default 'verify'
  migrationsAhead?: readonly string[]; // newer code's migrations (`'acme.app/7'`) this code may run on: a rollback; default none
  tables?: readonly Sequence[];    // the app's own table sequences, in that same run
  shellIdleMs?: number;            // idle shell eviction; default 30 min, `0` disables
  artifactsUnusedMs?: number;      // delete what a person generated once nobody has loaded it for this long; default never
  artifactsUnusedSinceStart?: boolean; // count that time only since this server started; default false: time the app was down counts
  anonymousShellMax?: number;      // shells for nobody signed in alive at once; default 1,000, `Infinity` is no limit
  anonymousShellMaxPerIp?: number; // of those, how many one IP may have; default no limit
  ipHeader?: string;               // the header the proxy in front writes the visitor's IP into; default none: the address at the other end of the socket
  endpointTimeoutMs?: number;      // a server shell's endpoint call, and the build of a shell; default nova's, 30s
  sessionRevalidateMs?: number;    // ask about a live socket's token this often; default 60s, with 'sessions' only while the database is not heard; `0` disables
  sessionRememberMs?: number;      // take a token this process verified as verified again, this long; default 0: every request asks
  identityMax?: number;            // resident identity records; default 10,000; 0 or less refuses the boot
  identityIdleMs?: number;         // drop an unread identity record; default 30 min, `0` disables
  identityRevalidateMs?: number;   // resolve a kept identity record again once it is this old; default `sessionRevalidateMs`, or 60s; `0`: never by time
  shellFrameDelta?: boolean;       // send changed canvases as deltas; default off
  socketCompression?: boolean | Record<string, unknown>;  // permessage-deflate; default on, 100 messages at one time, from 1024 characters
  socketMaxMessageBytes?: number;  // the largest message a connection may send; default 256 KiB
  operatorKey?: string;            // enables `/operator/*`; absent, every route there is 404
  operatorGate?: (c: Context, next: Next) => Response | void | Promise<Response | void>;
  fabric?: Fabric;                 // cross-process invalidations and nudges; default off
  telemetry?: Telemetry;           // one span sink; default off
};
```

`SessionVerifier` is `(token: string) => string | null | Promise<string | null>`:
the function form of `session`. The type is not exported by name.

`socketCompression` and `socketMaxMessageBytes` are settings of the Node
transport. The server reads them, once, and the socket it hands out
(`server.socket`) carries them to whichever transport is handed it. So they
apply wherever that socket is attached: under `serve`, `nisc start`, the dev
plugin (`nisc dev`), and a host of the app's own that calls
`attachSocket(httpServer, server.socket)`. No host says them again.

`vexConfig` is handed to the app's query engine, with the app's `views`. A list of tables given there
(`entities`) cuts down what that engine knows: the entries the app serves, and
the `data` universe its charter is resolved over. It says nothing about moss's
own reads and writes. The generation counter and a feature's own entries (the
integrations' registry) read the tables that are theirs off the database
whatever the list names, and know no other table.

`vexRows` is vex's `rows` (vex DOCS, "Reactive reads"). A followed read is read
again when the database says one of its tables was written, or once a minute
moves who follows it to another statement (a new day, other roles). `nisc
migrate` has every table of the schema tell (vex's `installChangeTriggers`), and
so does a boot under `migrations: 'apply'`: a write shows on every open screen
at once, whoever made it, raw SQL on `pool` and another process of the app
among them. A table that does not tell yet (an app on `'verify'` whose last
`nisc migrate` ran before this version) is counted once a minute while it is
followed, and so is every table while the database cannot be heard (a pooler in
transaction mode does not pass notifications on): a change then shows within
about a minute. `close()` ends the connection the engine listens on, and the
promise it answers settles once that connection is closed.

`vexMaxRequestBytes` is over `/api/vex` and `/api/<resource>/vex`, and over no
other route: one of the app's own under `/api` keeps the limit the app gives
it. A larger body is answered `413` (`request_too_large`) before it is read as
JSON; a client still sending a much larger one may find the connection closed
instead. What the server asks itself (a screen's endpoints, `session.wire`, a
page as it is drawn) has no limit here. A request the app makes with
`server.request` or `server.fetch` is one from outside. A body that middleware
of a host's in front of the server has read already is the host's to limit.

`vexOverNetwork: false` closes `/api/vex` and `/api/<resource>/vex` to every
request from outside: each is answered `404`, a signed-in person's and the
listing (`GET`) included (`401` where the token is nobody's, as on any path). Left open, whoever is signed in can replay by its
name any entry whose tables their roles hold, also one no action of theirs
calls. An app whose shells run on the server loses nothing: their endpoints,
`session.wire`, a followed read, a page as it is drawn and an assistant's
calls are asked by the server itself.

- Not for an app something calls from outside: an integration's service with
  its `ik_` key, a client of the app's own, a shell that runs in the browser.
- The app's own code asks with `session.wire` or `server.executeAs`.
  `server.request` and `server.fetch` make a request from outside, in a check
  too.
- It is no policy. What a person's own actions may ask, those they generated
  included, is what their roles hold, under the row rules and an entry's
  `reach`, as before.

`embed` is vex's option of that name (vex DOCS, "Semantic search"): the app's
function that turns a text into an embedding. A `semantic` filter sends the
text it is asked with through it, with the number of dimensions of the column.
Postgres (pgvector) leaves out the rows whose cosine similarity is below the
filter's `minScore`, 0 unless it states one, and answers the rest nearest
first, unless the entry has a `sort` of its own. The app supplies the function
and moss ships no provider. With `text-embedding-3-small` at 512
dimensions, on a table of embeddings beside the posts they are of:

```typescript
// The app's tables. The database needs the pgvector extension.
const SEARCH: Sequence = {
  id: 'studio.search',
  migrations: [{
    description: 'what the posts are about',
    steps: [
      { kind: 'sql', sql: 'CREATE EXTENSION IF NOT EXISTS vector' },
      { kind: 'sql', sql: 'CREATE TABLE post_embeddings (post_id uuid PRIMARY KEY REFERENCES posts (id), embedding vector(512) NOT NULL)' },
    ],
  }],
};

// The app's entry: the caller's own posts, nearest to `q` first.
const nearestPosts: SeedEntry = {
  fingerprint: 'posts/nearest',
  dsl: {
    from: ['posts', 'post_embeddings'],
    fields: ['posts.id', 'posts.title'],
    filter: {
      and: [
        { semantic: { field: 'post_embeddings.embedding', query: { $context: 'q' } } },
        { gte: ['posts.published_at', { $context: 'since' }] },
      ],
    },
    limit: 10,
  },
};

// The app's environment.
const openai = createSignal('openai').model('text-embedding-3-small');
const runtime: NiscRuntime = {
  pool, db: pool, session: 'sessions', tables: [POSTS, SEARCH],
  embed: (text, dimensions) => openai.embed(text, dimensions === undefined ? undefined : { dimensions }),
};
```

- The row rules of `posts` narrow this read as they narrow any other: a post
  the caller may not read is not answered, however near it is. A role that
  reads it is granted both tables (`posts.read`, `post_embeddings.read`). A
  rule is on its own table: a read of `post_embeddings` alone is kept to no
  rule of `posts`, so give that table a rule too where its rows must not be
  read by themselves.
- `embed` is called for the text of a read. An embedding to store is made by
  the app and written by an entry of its own: an `insertEach` takes it as an
  array of numbers, an `insert` as pgvector's text form (`"[0.1,0.2]"`).
- What `embed` throws is in the answer: the read fails with 500 and the error's
  message. Throw one of the app's own where a provider's must not be seen.
- Without `embed`, a read with a `semantic` filter answers 500 with `Semantic
  parameter "q" requires an embed function`. Every other read is as it was.

`answerReadableRows` is vex's option of that name on the `/api/vex` surfaces
(vex DOCS, "Replay"). Without it a write answers every row it wrote, whole,
whatever the caller's read rules say. With it, a write answers only the rows
the caller's charter lets them read, and an entry whose role cannot read the
table it writes answers no row: a sign-in entry that deletes a one-time link
and reads who signs in from the deleted row stops working.

`checkMovedRows` is vex's option of that name, on the `/api/vex` surfaces and
`executeAs` (vex DOCS, "Replay"). An update that writes a column the caller's
update rule pins (`owner_id` under an `owner_id = me` rule) to a value the rule
does not allow is refused with 400 `scope_denied`, and nothing is written.
`checkMovedRows: false` lets such a write move the row, as moss did before.

`session` is required, deliberately — authentication is the one door that must
not default open, and it used to. Three answers: `'sessions'` uses moss's own
stored credential (below); `'dev-open'` trusts every well-formed token and says
so at boot — harnesses and demo floors; a function is the app's own identity
provider — return `null` for a token that has expired or been revoked. moss
never learns what expiry means — it only asks again, on both surfaces. A
function is named at boot too, in one line (`[moss] session: a function the app
supplied (…) decides who a token is.`): moss cannot tell an identity provider
from a stub that trusts whatever it is shown, so the choice is in the log.

`endpointTimeoutMs` is how long an endpoint call of a server shell waits for
its reply before it fails to the action's `onError`. An endpoint that names a
`timeoutMs` of its own waits that long instead. The build of a shell is
bounded by this number alone. A build waits for the app's code and for the
database. While the process itself computes, one stretch counts as a second at
most, however long it lasts, so one long computation does not by itself use up a
limit of more than a second. In a process that is kept busy, a build that hangs
is therefore given up later.

`sessionRevalidateMs` is how often a live socket's token is asked about again:
every minute when it is left out. With `session: 'sessions'` that pass runs
only while the database is not heard. Where it is heard (`nisc migrate` put
vex's trigger on `sessions`, and the pool can listen), the database tells
every process when a row of `sessions` is written, whoever wrote it: a
sign-out through moss, `revokeAllFor` through any pool, a statement or trigger
of the app's own. Each process then reads, in one query, when every token its
sockets were opened with ends, and asks the verifier about each token that has
no session left: a socket whose session is gone is closed. Each token also has
a timer for its `expires_at`, read once when its socket opens and again at
each such read, so a session that runs out closes its sockets at its end.
While the database is not heard (no trigger on `sessions`, a pool that cannot
listen, a pooler in transaction mode that drops `LISTEN`, a lost link), the
minute pass runs; once it is heard again, every open token's end is read once.
With `'dev-open'` or a verifier of the app's own the pass always runs: moss
cannot see that store. `0` turns the pass off, and so does `Infinity` or any
interval above 2^31 − 1 ms (24.8 days), the longest a timer of Node's can
wait. It is also how old an identity record grows before it is resolved
again, unless `identityRevalidateMs` is set: left out, 60 s.

`identityRevalidateMs` takes the identity record off that clock. Left out, it
is `sessionRevalidateMs`, or 60 s. Beside the clock, a write to a table the
`identity` seam reads forgets every resolved record, and each is resolved
again when it is next looked at. Those tables are found from the entries it
reads through `read`, a view's own tables included, from the first time it
reads each one, and `identity.tables` names what it reads another way. A write
by any process counts, this one's own included, while the database is heard;
when it is heard again after a time it was not, every record is forgotten
once. `0` keeps who somebody is (their roles and scope) until such a write,
`invalidateIdentity` or `invalidateTag` names them, a change of the app
forgets it, or nobody has asked for it for `identityIdleMs`: never by time
alone. That is for an app whose roles and scope change only when those tables
are written: a role that changes with the clock alone (a membership the loader
compares with today's date), or one written while the database is not heard,
is then not seen until the record is dropped, where it would otherwise be seen
within a minute. With `0` an open app costs no resolve each minute, and a
socket that reconnects costs none either.

`sessionRememberMs` is how long a token this process verified is taken as
verified again without asking `session`: a request, a function's call, the
reads a screen opens, a socket's upgrade and `server.principalOf`. Left out
(or `0`), every one of them asks, as before. A few thousand milliseconds is
what it is for: one app being opened asks once instead of five or six times.
A token a socket of this process was upgraded with is taken as verified while
that socket is open: the socket's re-check every `sessionRevalidateMs` still
asks `session` itself, and each answer keeps the token for
`sessionRevalidateMs` + `sessionRememberMs` more (a `null` closes the socket,
as before, and forgets the token). So a verifier that throws or does not answer
keeps it no longer than that after its last answer, and once the socket closes
it is kept no more than one `sessionRememberMs`. Where no pass re-checks on a
timer (`sessionRevalidateMs: 0`, or `session: 'sessions'`, whose pass runs only
while the database is not heard), a token is remembered for
`sessionRememberMs` only. A
refusal is never remembered. Forgotten at once in this process: every token of
a principal signed out through moss (`session.revoke()`), and every token of a
principal named to `invalidateIdentity`, here or, through the fabric, in another
process. `revokeAllFor`, and an app's own verifier deleting its credential, do
not reach what a server remembers: call `invalidateIdentity` after them. What another process sees of a sign-out is under
[Many processes](#many-processes).

`operatorKey` is what a request under `/operator` presents as
`x-operator-key`. A request with a wrong key is answered `404`, as every
request is when the key is unset. `operatorGate` is a gate of the app's own
over the whole prefix: its own authentication, a rate limit, an audit. It
runs before the key check. Returning a `Response` refuses the request.
`await next()` lets it on to the key check and the routes, and `c.res` is
then what they answered, so an audit records the outcome and not only the
attempt. A gate adds a lock and removes none: the key check runs on every
request it lets through. A gate that returns nothing has not refused: the
request goes on to the key check, whether or not the gate called `next()`.

`anonymousShellMax` — how many shells for nobody signed in may be alive at
once. Somebody signed in has one shell however many terminals they open; nobody
signed in has one for each connection, and opening a connection takes no
account and no token. A connection over the limit is sent
`{ type: 'error', code: 'at_capacity' }` and closed with `4503`; no shell is
built for it, and its terminal tries again later, as after any other close.
Somebody signed in is served whatever the count is, and a shell one of the
manifest's pages builds for somebody signed in takes no place.

**What the limit is, exactly.** One count, for everybody with nobody signed
in, in one process. It bounds what that process keeps in memory for them, and
it does nothing else:

- It is not a limit for each visitor. Whoever takes the places keeps them:
  one client that opens `anonymousShellMax` connections and keeps them open
  has every place, and every other visitor with nobody signed in is sent
  `at_capacity` until one of those closes. People who are signed in go on
  being served.
- A connection whose other end went away without closing — a phone killed, out
  of battery, out of signal — keeps its place for at most a minute, or some
  three where screens were still on their way to it. The Node
  transport sends every connection the WebSocket protocol's own ping every 30
  seconds, and closes one that has not answered the last one. A ping waits
  behind what is still to be sent on its connection, so the time counts from
  when it left; one that cannot leave for three minutes counts as unanswered.
  A browser that is
  awake answers it by itself, whatever its moss; one that is asleep (a phone
  that has put the page away) does not, and its connection is closed too. That
  close is like any other: the place is given back, a shell for nobody is
  disposed, and a signed-in person's shell starts its idle time.
- It is counted by the process that takes the connection. A deployment of N
  processes allows up to N times the limit.

`anonymousShellMaxPerIp` — of those places, how many one IP may take. Unset,
there is no limit for each IP. With it, a connection for nobody from an IP that
has that many is sent `at_capacity` and closed with `4503`, as above, with a
message that says it is that IP that is full; a connection from another IP is
served. An IPv6 address counts as its /64, since one machine is usually handed a
whole /64. A connection moss has no IP for (see [Who is
connecting](#who-is-connecting)) is not counted for one. The IP is what
`ipHeader` names, so behind a proxy the two are set together: with no
`ipHeader` behind a proxy, every connection has the proxy's IP, and a limit of
20 lets 20 visitors in for the whole site. Many people can share one IP (a
mobile carrier, an office, a school), so a low number turns real visitors away.

**A deployment that faces the internet** sets `ipHeader` and
`anonymousShellMaxPerIp`, or limits how many connections one IP may keep open
at its proxy or load balancer, on the socket's path (`/socket`). With that in
place, `anonymousShellMax` is what it is sized for here, memory. What an app
can do on its own: a first screen for nobody that is a page which is not live
opens no socket and takes no place (`nisc build` says which pages are live, and
why).

The default is from a measurement (2026-10-10, Node 24): lyceum's real boot,
2,000 connections for nobody opened through `server.socket` and kept open, the heap
read after a forced collection before and after, with a transport that drops
what it is sent.

| | for each shell for nobody |
| --- | --- |
| heap used, lyceum (its lock screen: 6.7 KB as JSON) | 52.5 KB |
| resident size, lyceum | about 110 KB |
| heap used, an app of one canvas and one action | 26.7 KB |
| the Node transport, compression on (below) | about 260 KB resident more |

At 1,000 that is about 53 MB of heap, and about 370 MB resident with the
transport's compression: the largest round number that still fits a process
given 512 MB. A deployment with a public screen and more visitors at once than
that raises it from those numbers and its own memory, and turns compression off
or down first.

#### Who is connecting

**Behind a proxy, set `ipHeader`.** Without it, the IP moss tells a function
is the address at the other end of the socket, which behind a proxy is the
proxy's, the same for every visitor: a limit an app keys on it is one limit for
the whole site.

A shell built for one connection, or for one page request, keeps what moss read
from the request that opened it, and every function of that shell is told it
as [`session.visitor`](#functionsession):

```typescript
session.visitor: { ip: string | null; headers: Readonly<Record<string, string>> } | null
```

It is frozen. The app says which headers it keeps, in its manifest, the
same everywhere it runs; the deployment says which header its proxy writes the
IP into, in its runtime, since that differs from host to host:

```typescript
defineApp({ ...app, visitor: { headers: ['accept-language', 'user-agent'] } });
createServer(app, { ...runtime, ipHeader: 'x-real-ip' });   // only where a proxy writes it
```

- **Which request.** The socket's upgrade, for a shell a connection opens; the
  page request, for the shell a page is drawn with. They are two requests, and
  need not carry the same headers. The shell that answers what is pressed is
  the socket's.
- **Which shells.** A shell built for one connection or one page request: every
  shell for nobody signed in, and every page's shell, signed in or not. The
  app's shell for somebody signed in serves every connection they open, on
  every device, so it has no single request, and its `visitor` is `null`: a
  limit for them is keyed on `principal`. A reset builds the shell again with
  the visitor it had. `onSession` runs for every app shell: on one for nobody
  signed in it is told that shell's visitor, on the kept shell of somebody
  signed in `null`. It does not run for a page.
- **Only from a request of the server's own.** Moss reads a visitor only from
  what a transport hands over (moss's Node transport, under `serve`,
  `nisc start`, the dev plugin and `attachSocket`) and from a page request
  `mountSite` or the dev plugin served off a Node request. A page the server
  fetches of itself, as an action's endpoint does through the server's own
  surfaces, is drawn for no visitor, whatever headers the action wrote. A
  transport of the app's own that hands over no `headers` gives `null`.
- **The IP.** With `ipHeader` unset, it is the address at the other end of the
  socket. With it set, it is that header's value and nothing else: missing, or
  anything but one IP (a list, a name), it is `null`, and the address at the
  other end of the socket is not used in its place. An IPv4 address written as IPv6
  (`::ffff:203.0.113.7`) is told as `203.0.113.7`; IPv6 is told whole, and one
  machine usually has a whole /64 to move about in. `ipHeader` that is not a
  header name refuses the boot.
- **What a header is worth.** Every header in `headers` is what the browser, or
  whatever pretends to be one, wrote. The IP is what the deployment vouches for,
  and only when the app can be reached through its proxy alone, and that proxy
  writes the header over whatever arrived. Naming `x-forwarded-for` or
  `forwarded` gives `null` for every request that came through more than one
  proxy, since that is a list.
- **What a manifest may list.** Names a header may have. Never one that says who
  sent a request: `authorization`, `cookie`, `proxy-authorization`,
  `x-operator-key`, and `sec-websocket-protocol`, which carries the session
  token on the socket. The manifest's check refuses them, with the place. A
  header the request did not carry is not in `headers`. One that came twice is
  told as Node joins it, `a, b`.
- **Where it is kept.** With the shell, in memory, and nowhere else: moss writes
  it to no table and no log. A request's headers are at most 16 KB together
  under Node's own limit, so a shell keeps at most that much more, and a
  transport of the app's own sets its own.

The header a proxy writes the IP into:

| Where | `ipHeader` |
| --- | --- |
| Railway | `x-real-ip` |
| Fly.io | `fly-client-ip` |
| Cloudflare in front | `cf-connecting-ip` |
| nginx, with `proxy_set_header X-Real-IP $remote_addr;` | `x-real-ip` |

On Railway, a request over its private network (`*.railway.internal`) or through
a TCP proxy does not pass the edge, and carries whatever header its sender
wrote.

Headers an app might keep, and who writes them: `accept-language` and
`user-agent` (the browser); a country, on hosts whose edge adds one
(`cf-ipcountry` on Cloudflare); `sec-gpc` and `dnt`, the browser's privacy
signals; a host's request id, to find a request in the host's own log.

#### `mintSession(pool, principal, ttlMs)` / `revokeAllFor(pool, principal)`

The stored credential behind `session: 'sessions'` — the integration key's
standard, one table over: 256 bits behind an `st_` prefix, the row keeps only
the hash, `expires_at` is enforced on every read, and revocation is deleting
the row.

- `mintSession` answers the token, once. The app mints at its own door after
  its own identity check and hands the token to the terminal (or sets it as
  the browser's cookie, [`sessionCookies`](#sessioncookiespage-token-options)).
  Expired rows are swept on every mint — no timer to run.
- `revokeAllFor` deletes every token a principal has: signed out everywhere.
  `session.revoke()` in a function calls it for the session's own principal;
  this is for signing out somebody else (an owner removes a member).
  No exported call deletes one token and leaves the principal's others.
  It is handed a pool, not a server, but the database tells every server what
  it deleted: each process whose database is heard reads when its open
  sessions end and closes the person's sockets at once, through whichever pool
  the rows were deleted (while it is not heard, at the next minute pass). It
  tells no server what that server remembers: under
  `runtime.sessionRememberMs` call `server.invalidateIdentity(principal)`
  after it, or a process that remembers one of their tokens goes on taking it
  (see `sessionRememberMs`).
- Who a token is, is asked of the server: `server.principalOf(token)`. The
  table is made by `migrateTables` (`nisc migrate`), and by `createServer`
  under `migrations: 'apply'`, under `session: 'sessions'` and only then.
  Nothing else is exported of the stored credential.
- **They are for a deployment whose `session` is `'sessions'`, and for no
  other.** The stored sessions are what that verifier reads, and nothing else
  reads them.
- **An app whose `session` is a verifier of its own keeps its own
  credential.** It mints its tokens, stores what it needs to recognise one,
  and answers `null` for one that expired or was revoked: none of that is
  moss's, and there is no stored session of moss's for it to consult
  (`server.principalOf(token)` asks the app's own verifier, so calling it
  from inside that verifier is the verifier asking itself). `session.revoke()`
  in a function closes that principal's terminals and disposes their shell,
  and deletes nothing: the app deletes its own credential where it signs
  somebody out. Under `runtime.sessionRememberMs` it does forget the tokens of
  theirs that process remembers, as it runs: delete the credential before
  calling it, or call `server.invalidateIdentity(principal)` once it is deleted,
  as anywhere else the app deletes its credential. An app that wants moss's stored sessions and a rule of its
  own on top (a member who was removed, a suspended account) sets
  `session: 'sessions'` and puts the rule where it belongs: `revokeAllFor`
  when the member is removed, or `identity.resolve` answering
  `{ roles: ['public'], scope: {} }` for somebody who may be granted nothing.

```typescript
// the app's own door: who they are is the app's to establish, then a session
const token = await mintSession(runtime.pool, 'usr_ada', 30 * 24 * 60 * 60 * 1000);
// ...and an owner removing a member signs them out everywhere
await revokeAllFor(runtime.pool, 'usr_ada');
```

**Tables go through a ledger.** moss creates no table on its own: its tables are
[strata](../strata/README.md) sequences — `MOSS_SEQUENCE` (`nisc.moss`:
integrations, their actions, the generation pointer, the two tables of what
was saved) and the sessions table's
(`nisc.moss.sessions`; the sequence itself is not exported) — and
`createServer` checks them with the vex cache's sequence in
one ledgered run before introspection: refused if the ledger was edited, written
by newer code, or records a sequence the run does not name (strata's
`complete`). `migrations` on the runtime picks the posture: `'verify'` (default)
refuses to boot while anything is pending, naming each migration and the two
commands that apply it (`npx nisc migrate --check`, then `npx nisc migrate`) —
a real database's tables change only through `nisc migrate`; `'apply'` runs what
is pending, for a database that starts empty every time (PGlite in memory).

**Going back to older code.** Code refuses a database that newer code migrated
(`TOO_NEW`; `UNKNOWN_SEQUENCE` for a sequence it has never heard of), so a
rollback after a migration does not start. `migrationsAhead` names the
migrations it may find there, each as `<sequence>/<n>`; the boot,
`migrateTables` and `tableStatus` excuse those and no other. Hand it over from
the environment, so a version already built can go back:
`migrationsAhead: (process.env.MIGRATIONS_AHEAD ?? '').split(/\s+/).filter(Boolean)`.
Only a version that reads it can go back; one from before the app handed it over
can't. It says that somebody tried this, and proves nothing itself: before a release,
start the version that runs now on a copy the new one has migrated, and
exercise its writes. `migrateTables` still refuses where an entry does not fit;
a boot does not ask that. A stored document of a newer grammar is refused as
before. Code that goes back applies nothing: with a migration of its own pending
it is refused (`TOO_NEW`). Take the names out once the newer code runs again.

On a database that is up to date the check only reads the ledger, so the app's
database role needs no right to change tables.

The run's order is: `MOSS_SEQUENCE`, the sessions table's under
`session: 'sessions'`, the vex cache's, the tables the app's features keep (in
the order the app named the features), then `runtime.tables`.

`tables` on the runtime hands over the app's own table sequences. They join
that run last — one transaction, one lock, one posture, so `'verify'`
covers them. Every sequence that has run on the database is named there:
another owner's tables the app keeps (tide's: `TIDE_SEQUENCE`, from
`@niscorp/tide/postgres`, with the store made `migrate: false`), and a sequence
the app no longer uses — a removed feature's, or the sessions table's after the
app stopped storing sessions. To remove a sequence's tables, append a migration
that drops them. The runtime migrates nothing itself and calls no
`cache.init()`: the server does both, in that order.

#### `migrateTables(runtime, app, { dryRun?, allowRemoval? })`

The step that changes tables, for a deployment that migrates before it starts
(`nisc migrate` calls it). It applies everything pending in the one run,
whatever `runtime.migrations` says — the tables the app's features keep
included, read off `app.features` as the server reads them — and before the
run may commit it asks
whether `app`'s entries fit what it leaves: every read is resolved against the
schema as the transaction sees it, every write is put to the gate vex puts it
to before it runs (`mutationMisfits`: its table, the columns it writes, its
WHERE, its lookups, its conflict target, what it reads from an earlier
statement). An entry that does not fit refuses the run — strata's
`DOES_NOT_FIT`, each
reason as `fingerprint: why` — and nothing was applied. It asks on every run,
so a release that changes an entry and no table is checked too.

One kind of entry is said and not refused: one that already did not fit before
the run and that the cache table already has a copy of, exactly as it is. That
is an old fault, not this run's. A new or changed entry gets no such pass. A
copy is there where a release before 0.6.0 wrote it, or where the app writes
one itself for an engine of its own (`seedCache`). Moss writes none since
0.6.0: it keeps an app's entries in memory, so in a database only moss writes
to, an entry first shipped since then has no copy and gets no pass either.

The schema it reads, before the run and after it, has the views `app.views`
lists that are there, so a view and its columns are compared as a table's are.

What it answers is strata's `{ applied, plan }` plus `removed` (tables, views and
columns the run takes away), `retyped` (columns whose type it changes, as
`table.column (was → now)`) and `alreadyBroken`. `dryRun` does all of it and
rolls it back.

A run that removes a table or a column, or changes a column's type, is refused
(`DOES_NOT_FIT`, a sentence each) unless `allowRemoval` is given. It sees what
vex reads off the schema: not rows a step deletes, not keys a step takes out of
a document. The picture before the run is read before the run's lock, so a
removal another run made meanwhile can be refused here too; running again
passes. moss's own sequence removes columns (`nisc.moss/4`): a database that
has not run it needs `allowRemoval` once.

#### `tableStatus(runtime, app) : Plan`

What `migrateTables` would act on, read and nothing else — no lock, no
transaction, nothing created: strata's plan (`applied` per sequence, `pending`
in order, `problems`) over the same sequences. `nisc migrate --status` prints
it.

It sees entries and nothing else: not SQL written by hand, not a column a scope
rule stamps, not what a value means.

**Documents are read in this code's grammars.** Stored integration actions
carry a `grammar` stamp. At boot, after the
tables, moss upgrades every stored action that is behind — through nova's and
Prism's grammar sequences plus the app's own (`NiscApp.grammars`: sequences
whose document steps are Prism configs, e.g. a kit renaming a component's
prop) — and a row written by newer code refuses the boot. A bundle may declare
the `grammar` it was built on; intake upgrades its actions from there before
parsing them, stores them stamped current, and refuses a bundle built on newer
grammars than the host (*the host must be updated first*). Reads upgrade too:
a row another process wrote since boot is read current, and one it cannot read
is left out with a logged sentence. Migration 1 of each sequence is the DDL
boots used to run, so a database from before the ledger adopts on its next
`nisc migrate`.

`shellFrameDelta` and `socketCompression` are the two wire-size knobs. They are
environment settings, not manifest ones — an operational decision about a
deployment, never something an application is written against. See
[Wire size](#wire-size).

```typescript
import { migrateTables } from '@niscorp/moss';

// what a run would apply, and nothing applied
const report = await migrateTables(runtime, app, { dryRun: true });
console.log(report.applied.length, report.removed, report.retyped);
```

#### `mintDevToken(sub, claims?) : string`

Mints a dev token — base64url JSON, `sub` is the principal, no signature and
no expiry. The verifier that trusts one is not exported: it is reachable only
through `session: 'dev-open'`, never by default. Anybody who can spell a
principal's id can be them, which is a property a harness wants and a
deployment must opt into out loud.

### The server

#### `createServer(app, runtime): Promise<MossServer>`

Stands up the data layer, **refuses to boot** on an incoherent charter
(`verifyCharter`'s errors), memoizes per-principal policy,
catalogs, and ring-2 variant bindings, mounts the vex surfaces and `/catalog`, and — when the manifest
declares a shell — the shell host behind the socket. Also refused at boot: an
entry whose `reach` names no profile the behaviors declare, an entry that
writes a column from a `$scope` value naming a key the behaviors bind (or
`userId`, always: who a row belongs to is written by a `set` rule, vex DOCS
"The grammar"), and two pages that could answer one path. A broken closure is not among them: the closure audit's
findings land in the report's `perRole[].issues`, which boot does not read. A
role granted an action that pushes one it is not granted boots, and the press
does nothing. Returns a Hono app extended with the `MossServer` members below.

`createServer` wires, and answers no question of its own (`src/server/`). In
order: the manifest is read and frozen; who a token is is resolved
(`runtime.session`; unset, the boot is refused here, before a table exists);
the tables are checked (migrated under `migrations: 'apply'`) and the data
module stands; the running manifest is
created, which is the boot check, and the data module is told to ask it for an
entry (it compiles the ones it keeps, and one vex cannot run refuses the boot);
identity; the server's own routes (the
authentication, `/catalog`, vex); the shell hosts, the app's and each page's;
what crosses processes; the features, each started with seams made for it; the
operator prefix; the app's reactions hear a write; the generation pointer is
watched; the socket.
A step that refuses is the boot's refusal.

**Where the app's entries are kept.** In the running manifest
(`src/artifactory/`), in memory, and nowhere else. It keeps the entries the
app shipped and each set handed over with `server.replaceEntries`, compiled as
vex replays them, and it is what the engine asks first: a request's
fingerprint, and the list of fingerprints a feature or the operator is told
of, resolve there. So what a fingerprint resolves to is what this process's
app ships, read from the build at every boot.

What the running manifest does not have is asked of the cache table
(`vex_cache`, or the cache `runtime.cache` hands over). That table keeps what
vex wrote itself while the app runs: a query `session.answerIntent` wrote.
**Nothing is copied into it at boot, and a row in it that no request wrote is
not replayed.** Vex gives a query it writes the hash of the request it was
written for, and that is what moss asks of a row before it answers from it. A
release before 0.6.0 copied every entry of the app there at each boot, and a
database that ran one still has those rows, which carry no such hash. Moss
answers from none of them and deletes none: an entry the app no longer ships
is refused (`cache_miss`). Two things an app may have leaned on are gone with
the copy:

- **An engine of the app's own over the same table** finds no entry of the app
  there. It is given the entries it replays by the app
  (`seedCache(cache, entries)`, as the server used to do for it).
- **A row the app writes into the table itself**, to serve an entry that is
  not in its manifest, is not replayed. `server.replaceEntries` is the way an
  entry reaches a running server.

**Where an action's layout is kept.** In the shell's layout store, under
`action/<id>`. An app goes on writing an action's layout in its definition;
where a shell is built, moss moves it into the store, and the definition the
shell is handed names it by `{ ref: 'action/<id>' }`. A layout variant the
person's roles are granted is what the store keeps under that name instead. An action
with no layout, or one whose `layout` is already the name of a stored layout,
is handed over as it is. Three things follow:

- **A layout that changes reaches a screen that is already open**, with the
  data on it kept. Until 0.6.0 an open instance kept the layout it was opened
  with, and only one opened afterwards showed the new one. What an open
  instance still keeps is the rest of its definition: its data's shape, its
  endpoints and its triggers.
- **Code that reads an action's definition off its session's shell**
  (`session.shell.getRuntime(id).definition`) finds it as it was written, with
  the layout in place: the one the store keeps now, so a variant or a change
  shows. `server.actions()` answers the definitions as they were written too.
  Only the whole shell (`unverifiedShell(session)`), which is nova's own,
  shows `{ ref }`; there the layout is `shell.layoutStore.get('action/<id>')`.
- **`action/` belongs to moss in a layout store.** A manifest whose
  `layoutStore`, the app's shell's or a page's, declares a name beginning with
  it refuses the boot (`shell.layoutStore.action/home: a name beginning with
  "action/" is where the layout of that action is kept`). So does an action's
  layout, or a layout variant, that names one by `{ ref }` or as its layout's
  name, at boot and when a set is handed over (`"panel" names the layout
  "action/panel": …`): a layout cannot be drawn inside itself, and an action
  cannot draw another's.
- **The layout of an action that leaves a shell leaves its store.**

**The shell's own layout and a canvas's are kept there too**, under `frame`
and `canvas/<the canvas's id>`. An app goes on writing `layout` in its shell
manifest and `actionLayout` in a canvas; where a shell is built, moss moves
each into the store and the shell draws it by that name. A shell manifest with
no `layout` has no `frame` in its store and is drawn with nova's own, and a
canvas whose `actionLayout` is already the name of a stored layout, or that
has none, is handed over as it is. So is a `layout` that is the name of a
stored layout: the shell draws by that name, and nothing is kept under
`frame`. Both names belong to moss in a layout
store, as `action/` does: a manifest whose `layoutStore`, the app's shell's or
a page's, declares one refuses the boot (`shell.layoutStore.frame: "frame" is
where the layout of the shell is kept`, `shell.layoutStore.canvas/main: a name
beginning with "canvas/" is where the layout of that canvas is kept`). So does
an action's layout, or a layout variant, that names one by `{ ref }` or as its
layout's name (`"panel" names the layout "frame": …`). Only a node that is
`{ ref }` and nothing else names a layout: a `ref` a component carries, on its
node or in its props, names none. Both can be saved for the app's own shell
(`session.artifacts`).

**The manifest is read first.** Before a table is created or a row is read,
`createServer` parses the manifest with a schema, and a manifest that does not
parse refuses the boot:

```
The manifest does not parse — refusing to serve:
  actions.home: Unrecognized key: "tittle"
  shell.inputs: expected a function
```

Each line is a place and what was expected there. An action, a fragment and a
layout (a layout variant's, a canvas's, the frame's, the layout store's) are
read by nova's schemas; an entry's `dsl` and `mutation` by vex's and its
`mapping` by Prism's; `grammars` by strata's. Every other data field is checked against
the shape `NiscApp` gives it, and a field `NiscApp` does not have is refused.
A code seam is checked to be a function. A component's contract
(`shell.components`) is the kit's own record and may carry more than moss
names. The charter and `behaviors` are checked to be objects; the charter is
verified by the check below and `behaviors` by vex when a policy is compiled.

**Then it is frozen**, every level of it, in place. Once `createServer` has
returned, an edit to the manifest throws a `TypeError` where it is written:
`app.actions.x = …`, `delete app.actions.x`, `app.actions = …`,
`app.charter.role = …`, `app.entries.push(…)`, a write to a definition, a
layout node, a canvas, a variant. A function, and an instance of a class (a
zod schema handed over as a component's `propsSchema`), is not frozen and not
looked inside. An object the app shares between its manifest and its own code
is frozen for both.

What an app consists of changes in two ways while a server runs: a set of
actions is handed over with `server.replaceActions(source, actions)`, and a set
of entries with `server.replaceEntries(source, entries)`. Each verifies before
it switches. A charter, a layout variant, a behavior and the shell do not
change under a running server; they change in the manifest the next server is
created with.

What the server answers over HTTP:

| Path | What |
|---|---|
| `GET /catalog` | `{ principal, actions, hash }` — the application, resolved for the caller |
| `/api/vex` | the vex surface over the full schema: locked (replay-only), scoped per principal |
| `/api/<resource>/vex` | the same, over one of `app.resources`' entity subgraphs |
| `/operator/*` | nothing of the server's own; a feature's operator routes and the app's, behind `x-operator-key` and `runtime.operatorGate` |

A feature the app names in `features` adds its own routes to these (see
[`@niscorp/moss/integrations`](#niscorpmossintegrations) for the ones that
feature serves).

The socket is not a Hono route: `server.socket` is fed by the runtime's
transport (`/socket` under `serve` and `attachSocket`). Every request is
identified once, from `Authorization: Bearer <token>` (the scheme in any
case; a header with no scheme is read whole as the token): a session token goes
through the `session` verifier (`401` when it does not resolve); a token
whose prefix a feature registered is that feature's to read (the integrations
read `ik_`, an integration key); no header is the anonymous principal. There
is no `/fns` surface.

A token that is nobody's is a failed sign-in: `401`, `invalid_token`. A
failure to *find out* who is calling is not: the verifier throwing, the
identity seam throwing, an identity record that does not parse, a feature's
credential that cannot be read. That is answered `500`
`{ error: 'identity_failed', message }` and the error is in the server's log;
none of its text is sent. A client that drops its session on a `401` does not
drop it over a fault of the server's. An app whose `identity.resolve` does not
know a principal answers a record for nobody (`{ roles: ['public'], scope: {} }`)
and does not throw.

#### `MossServer`

`Hono<Env> & { socket; visitorOf?; shells?: ShellHost; principalOf; page; pages;
refresh; replaceActions; replaceEntries; actions; defaults; catalogOf;
policyForRoles; charterReport; invalidateIdentity; invalidateTag; identity;
executeAs; executeAsOrThrow; nudge; close; changes; liveness; identities? }`.
It's a Hono app — mount it, extend it, or hand it to a listener.

- `principalOf(token): Promise<string | null>` — the deployment's own session
  verifier, the one every surface already asks. For an app's own code that is
  handed a token some other way than a Bearer header (a link it is redeeming,
  a terminal that is not a page). `null` is a refusal. It is what
  `renderDocument` asks for the session a page request carries.
- `visitorOf({ peer, headers }): { ip: string | null; headers: Readonly<Record<string, string>> } | null` — what a function is told of
  whoever sent a request, read as the socket reads it, by the manifest's
  `visitor.headers` and the runtime's `ipHeader` ([Who is
  connecting](#who-is-connecting)). `renderDocument` asks it for a page
  request; a host of the app's own that draws pages passes it what it was
  handed. No `headers` is no visitor.
- `pages: readonly { name, path }[]` — every page the manifest declares, with
  the path it is drawn at: what a build walks to know which paths exist besides
  the app's own.
- `page(path): { name, host, inputs } | undefined` — the page a path leads to
  (its name, the `ShellHost` that draws it, the input its path carries), or
  `undefined` for a path that is the app's. The document route and the socket
  ask the same question here.
- `refresh(): void` — something the server derived its answers from changed
  where it cannot see (a role, an install): run the check boot runs over what
  is in force (the charter, every entry's reach, the layout variants), drop
  every per-principal memo and identity record, and have every living shell
  adopt: it is brought level with what its principal is granted now, in place
  ("A change is the server's", under `shells` below). Every living shell is
  the one kept for each signed-in person, the one built for each connection
  of nobody signed in, and the one a page built for each connection. It also
  moves the generation
  pointer, and every other process on the same database follows it within
  one poll: it reads again the sets of actions it has a loader for, runs the
  same check, drops what it derived and has its living shells adopt (see
  [Many processes](#many-processes)).
  It ships nothing: the manifest that was handed over cannot be edited, and
  `replaceActions` is how actions arrive.
- `replaceActions(source, actions): void` — hand over a set of actions that
  arrived while the app runs (an app that loads actions from its own tables).
  `source` names the set: handing the same name over again puts the new set in
  place of the old, so an action it no longer names leaves. The actions in
  force are what the app shipped, then each set. What the app would then
  consist of is verified first: refused, it throws (`Refresh refused — …`,
  with what the check found) and nothing changed; accepted, it does what
  `refresh` does in this process, and the set is frozen as the manifest was,
  so a set is changed by handing over another of the same name.
  **The set is handed to this process, and no other process is handed it.**
  Another process follows the pointer the call moved, as after a `refresh`,
  and goes on serving the set of that name it was last handed itself, or
  none. An app that runs several processes hands the set to each of them
  ([Many processes](#many-processes), "The pointer carries no set"). Every definition of the
  set is read by nova's schema first: one nova does not read refuses the set
  (`Refresh refused — actions nova does not read:`, naming the action and what
  is wrong with it). **A set has one writer.** Each feature the app names
  keeps a set of its own under its own name (`'integrations'` is the
  integrations feature's, read from its tables) and is the only one that
  replaces it: handing a set over under a feature's name throws (`moss: the
  set "integrations" is the feature "integrations"'s, and only its owner
  replaces it. …`).
- `replaceEntries(source, entries): Promise<void>` — hand over a set of
  entries that arrived while the app runs (an app that loads its reads and
  writes from its own tables), as `replaceActions` hands over actions and
  under the same names: `source` names the set, handing the same name over
  again puts the new set in place of the old, so an entry it no longer names
  is refused from then on, and a name a feature keeps is not the app's. The
  entries in force are what the app shipped, then each set: an entry of a set
  is replayed in place of one the app shipped under the same fingerprint, for
  as long as the set contains it. Every entry is read by the schema the
  manifest's entries are read by, compiled, and checked before the set is
  taken: a write by vex's authoring lint, and the reach an entry declares by
  the check boot runs. Refused, the promise rejects with what was found
  (`Refresh refused — entries that do not parse:`, with the place and what
  was expected there) and nothing changed. Sets handed over at the same
  moment are taken in the order they were handed over. Accepted, the next request replays
  it, the set is frozen, living shells adopt and the pointer moves, as for a
  set of actions. Like one, **the set is handed to this process, and no other
  process is handed it** ([Many processes](#many-processes)). An app that
  hands over actions and the entries they replay hands the entries first.
- `actions(): Readonly<Record<string, ActionDefinition>>` — the actions in
  force now, by id: what the app shipped, then each set handed over. To read;
  a set changes through `replaceActions`.
- `defaults(publisher): SessionArtifacts` — what is published for everybody,
  with the five calls a session's `artifacts` has (`save`, `list`, `history`,
  `restore`, `reset`), the same kinds and the same bodies. A published default
  is drawn, opened or replayed by everybody, nobody signed in included, under
  what a person has of their own; every publish is a version, and a `reset`
  shows the build's again. **A layout:** `server.defaults(who).save([{ kind:
  'layout', body: { ref: 'action/<id>', layout, use: true } }])` is drawn under
  that action's ref unless its principal has a layout of their own in use or
  their roles are granted a layout variant; `ref: 'frame'` and `ref: 'canvas/<id>'`
  publish the layouts of the app's own shell. **An action or a fragment** is
  given its id by whoever publishes it, as a shipped one has one: `save([{
  kind: 'action', id: 'promo', body }])`; one without an id is refused, and so
  is one under `generated.`. The charter grants it by that id, so a new id
  needs a grant and one that is a shipped action's or fragment's replaces the
  build's for everybody until it is reset. **A read** vex wrote is published
  under its fingerprint, `save([{ kind: 'read', id: '<fingerprint>', body: undefined }])`, and is
  answered to everybody after what the caller saved themselves; one under the
  fingerprint of a shipped entry is refused. `publisher` is who the publish is
  made by, kept with the save (`artifact_saves.created_by`); an empty one is
  refused.
  **No session can publish.** The rows are those of one principal no caller
  is (`*`), and every write a session makes carries its own `userId`: vex's
  row rule, the one a person's own rows are under. Only the app's own code on
  the server reaches this call, as it reaches `replaceActions`. **Who may
  publish is the charter's**: the app puts the call in a function, hands it
  the session's principal as `publisher`, and grants the action that calls
  that function to the roles that may. A function is declared before the
  server exists, so the app keeps the server where its functions can reach it.
  **What is published is checked three times.** At the publish, as a person's
  save is: a layout against every action in force and every shell's kit, an
  action or a fragment as a generated one is, as the publisher (its `fn:`
  calls are ones the publisher's roles grant, its reads ones they may replay,
  no write), and then the whole as a manifest, as a set handed over is:
  `Publish refused — actions call functions the app does not have, or that
  their holders’ charter does not grant:` lists whoever is granted an action
  whose call their roles do not grant. When the rows are read, the same
  again, and what does not pass any more is left out with a line, said once for each read of the rows: a
  layout, an action or a fragment on its own where its own check refuses it
  (`[moss] the action "…" published for everybody is left out: …`), and the
  actions and fragments all together where the manifest refuses them (`[moss]
  what is published for everybody is left out, and the build’s copies stand:
  …`). Once `checkFunctions` has read the app's functions, the rows are read
  again against them: a published action calling a function a new build
  dropped is left out, and the boot is not refused. When a shell is built, for
  that shell and that principal: a layout for an action they are not granted is
  not loaded, and a published fragment a shell cannot draw is left out of that
  shell (`[moss] the fragment "…" published for everybody is left out of a
  shell that cannot draw it: …`).
  One read of the rows answers every shell a process builds, and every save a
  session makes. A boot makes it, and fails if it cannot. The first shell built
  after this process publishes, or after the generation pointer moves, makes it
  again, and a read that fails fails that shell and is made again by the next.
  A publish has every living shell adopt, as `refresh` does, and moves the
  pointer, whether or not the rows can be read back: every other process on
  the same database follows the pointer and reads them.
- `catalogOf(principal): Promise<{ ids, hash }>` — what a principal is granted of the
  actions in force: `{ ids, hash }`, the granted action ids sorted, with a
  content-hash version token (equal hash, equal application). The principal is
  resolved the way a request resolves it (the `identity` seam, or
  `assignments`), so an integration's actions are there only where it is
  installed. `null` is nobody signed in.
  There is no asking by a list of roles: what somebody is granted depends on who
  they are resolved to be, installs included, and the server resolves it.
- `policyForRoles(roles): ScopePolicy` — what a set of roles may read and
  write: the vex policy a request by somebody wearing exactly these roles is
  served under, compiled from the charter and `behaviors` over every table the
  database has. **One policy per role, merged** — a person may wear several (an
  instructor who also trains here), and reach belongs to the role rather than
  to the person; the merge is a union, broadest wins. For a check or a tool
  that reads the rules (`policy.entities['bookings']`): nothing is queried, and
  the answer is compiled for the asking, so it is the caller's own.
- `charterReport(): VerifyReport` — the report `verifyCharter` gave this server:
  boot's, then that of each change that passed. `{ errors, warnings,
  perRole }`, over the universes boot resolved against. Boot and `refresh` read
  `errors`, and boot prints the `shape` warnings (a key the charter does not
  read, a string where a list belongs) and nothing else, so this is where a host reads
  it, to draw, log or stop a deploy on: `warnings` (an action no role grants, an
  `allow` that matches nothing) and each role's closure `issues`. `errors` is
  always empty here. A push whose target is a binding (`@event.payload`,
  `$.target`) is listed among the `issues` as "not in the catalog", though it is
  resolved when the step runs; a `{{…}}` target is not listed.
- `invalidateIdentity(principal): boolean` — forget one principal's identity
  record and reset every living shell of theirs (a role change): the one the
  app keeps for them, and the one a page built for each connection of theirs.
  `false` = no record was kept.
- `invalidateTag(tag): number` — forget every identity record wearing the
  tag the app put on it (`IdentityRecord.tag`); answers how many. Then every
  living shell adopts, as after `refresh` ("A change is the server's", under
  `shells` below): it is brought level with what its principal is granted now,
  in place, so a function or an action their new roles do not grant is no
  longer in their shell. No shell is reset: what people were in the middle of stays. Every
  living shell, not only those of the records forgotten: a record can be
  dropped while its shell lives (past `runtime.identityMax`, or unread for
  `runtime.identityIdleMs`), and no tag finds it then. So each call asks the app's
  `identity` again for every signed-in person with a living shell whose
  record is not kept.
- `identity(principal): Promise<IdentityRecord>` — who one principal is,
  resolved the way a request resolves it: `{ roles, scope, installed? }`,
  through the same cache the request path uses. `null` is nobody signed in.
  With no `identity` seam the roles are the ones `assignments` names, and
  `scope` is empty. A principal it does not name as its own key is `public`,
  one called `toString` or `constructor` included.
- `identities?: { list(); meter() }` — the resident identity
  roster (`{ principal, since, lastSeen }`) and what the cache costs
  (`{ size, max, resolved, evicted, expired }`). Present only when the app
  declares `identity`. `since` is when a record was resolved and `lastSeen`
  when it was last read, both in epoch milliseconds. `evicted` counts the
  records dropped at `runtime.identityMax` or for sitting unread, and
  `expired` the ones found older than `identityRevalidateMs` and resolved
  again.
- `executeAs(role, fingerprint, context, scope?): Promise<unknown>` — execute a
  entry the app serves as a declared charter role, for surfaces with no principal by
  nature. In-process only, replay-only, policy compiled from that role, scope
  values supplied by server code. Its type is exported as `ExecuteAs`, for
  code that is handed the function and no server. It answers the entry's
  result. An execution vex refuses is logged and answers `undefined`.
- `executeAsOrThrow(role, fingerprint, context, scope?): Promise<unknown>` —
  `executeAs`, for a caller that must not carry on when the entry did not run:
  a write above all. It answers the same and writes the same line to the log,
  and where `executeAs` answers `undefined` it throws an `ExecuteAsError`. Its
  type is `ExecuteAs` too ([What a failed write
  says](#what-a-failed-write-says)).
- `nudge(principal, channel): void` — tell one principal's screens that a
  channel changed. It is published, payload-less, onto every living shell of
  theirs: the one the app keeps for them, and the one a page built for each
  connection they have to it; in this process, and over the fabric in every
  other. What is mounted and listening reads again. It answers nothing.
  This is the way for server code to say "something they are looking at
  changed". `shells.deliver` is a different thing (below): a message with a
  payload, into the shell the app's own host keeps, in this process alone.
- `close(): Promise<void>` — stop every timer the server started (the
  generation pointer's poll, the identity sweep, socket revalidation, the shell
  idle sweeps) and end every watch of the database. The promise settles once
  every one of them has stopped, a session check, a minute pass, or a read or
  move of the generation pointer already out has finished, and the connection the engine listens to the database on is
  closed: end the pool after it (`await server.close(); await
  pool.end()`). For a host that retires a server in-process; every timer is unref'd,
  so a process that boots once needs none of it.
- `changes` — what the database tells this process each commit wrote, whoever
  wrote it: the app's query engine's `changes` (vex DOCS, "Reactive reads").
  `changes.watch(tables, { changed, hearing })` and `changes.heard()`. Hand it
  to tide's driver (`createTideDriver({ tide, changes: server.changes })`), so
  the driver asks what is due when tide's tables are written instead of on a
  timer.
- `liveness()` — what keeps this process's screens and sessions current
  without a timer, read at the moment it is called: `{ heard, rows, sessions?,
  pointer?, identity }`. `heard` is whether the database is heard
  (`changes.heard()`: `undefined` until that is known). `rows` is the query
  engine's `rows.stats()`. `sessions` (with `session: 'sessions'`), `pointer`
  (the generation pointer) and `identity` each answer `{ told, heard,
  timerRuns, timerRunsSaved, queries }`: `told` counts the writes to its tables
  the database told of; `heard` the times the database came to be heard, the
  first included, each of which looked at everything once; `timerRuns` the
  runs of its timer, which runs only while the database is not heard;
  `timerRunsSaved` the runs that timer did not make because the database was
  heard, one for each interval of that time (`sessionRevalidateMs` for
  `sessions`, a minute for the pointer); `queries` the
  queries it sent (for `sessions`, the verifier's questions and the reads of
  when sessions end; for the pointer, its reads). `identity` has no timer and
  counts no query: what it costs is the resolves in `identities.meter()`.

`executeAs`, for machinery that has no principal (its type is `ExecuteAs`):

```typescript
import type { ExecuteAs } from '@niscorp/moss';

const dueReminders = (executeAs: ExecuteAs, studioId: string): Promise<unknown> =>
  executeAs('automation', 'reminders/due', {}, { studioId });

await dueReminders(server.executeAs, 'st_north');
```

#### What a failed write says

`executeAsOrThrow` throws `ExecuteAsError`. Its `message` is one plain sentence,
the same for every failure, that names no table, entry or constraint: thrown out
of a function, it is what the screen's `@error.message` reads. The rest is for
code and logs:

| Field | What it is |
|---|---|
| `fingerprint` | the entry |
| `status` | the status vex answered |
| `code` | vex's error code, or the code the database driver gave |
| `details` | what vex added, or `undefined` |
| `vexMessage` | the message vex answered: it can name tables and constraints, so not for a screen |

Read `status` first: `code` can be `execution_error` under 400 and under 500.

- **400 to 499: vex refused, and nothing was written.** The role has no grant
  (`scope_denied`), nothing is served under the fingerprint (`cache_miss`), a
  context value is missing (`missing_context`), or a later statement of a batch
  needed the row an earlier one did not write: `execution_error` with
  `details: { returned: 'orders.id', rows: 0 }`.
- **500: the entry failed while it ran, and the status alone does not say
  whether the write landed.**
  - `missing_scope`: the caller left out a scope value the entry needs. The
    database was not asked, and nothing was written.
  - A Postgres code that starts with `23`: the write broke a constraint (`23505`
    is a value that has to be unique and is taken), and nothing was written.
  - Anything else: take it as not known. A connection can drop after the
    database committed and before it answered.

Some answers are not failures, and the caller still looks at them:

- A write that touched no row answers an empty list. An update or a delete does
  where no row matches its `where` and the role's row rule together, so also
  where the row is there and is not the role's to write. An insert with
  `onConflict` and no `set` does where the row was there already. In a batch, a
  statement like that adds no row to the answer.
- A read that is missing a context value answers an empty list.

A role the charter does not declare is a mistake in the code, not a failure of
the entry: both functions throw the charter's own error, which names the role.

```typescript
import { ExecuteAsError } from '@niscorp/moss';

try {
  await server.executeAsOrThrow('cashier', 'orders/place', { orderId });
} catch (error) {
  if (error instanceof ExecuteAsError && error.code === '23505') return 'already placed';
  throw error;
}
```

In a tide effect a thrown refusal is retried like any other failure, one that
will be the same next time included, until the reflex's `retry` is spent and the
task is `failed`. The task's `error` is the `message` alone: why it failed is in
the server's log. An effect that catches the error and returns marks its task
`done`.

### The document

A page request is answered with the screen the socket would have streamed a
moment later: the caller's shell is read as it stands, drawn to a string by the
app's kit, and written into the app's own `index.html` beside the snapshot it
was drawn from. The browser's terminal starts from that snapshot and adopts the
elements already there. Nothing about the socket changes; a drawn page is a
first frame delivered early.

#### `shells.snapshot(token, principal, options?): Promise<ShellSnapshot>`

```typescript
type ShellSnapshot = {
  frame: RenderNode[];
  trees: Record<string, RenderNode[]>;   // by canvas id — what `attach` would send
  seed?: string;        // an ephemeral shell's id seed (see below)
  settled: boolean;     // false: the wait ran out and the screen went as it stood
  live: boolean;        // can anything on this screen still happen
  why: string[];        // one line per reason it is live
  drawnWith: string[];  // reads whose answers are already in the trees
  connect?: 'press';    // put there by `renderDocument`, for a page that says so and was drawn whole
};
```

The current screen for whoever this is, without attaching anything. Read-only:
the attached connections' baseline is untouched.

- **A principal's app shell is built if it is not standing, and kept** — the
  socket would have built it a moment later, and the one the page was drawn from
  is the one the socket attaches to (same shell, same instance ids).
- **Nobody's shell, and any page's, is built, read and disposed.** It is built
  under a random `seed`, and mints its instance ids in order under it
  (`act-<seed>-<n>`). A terminal names that seed on the socket (`?seed=`); the
  throwaway shell built for its connection mints the same ids, so its first
  frames match the page. The seed is random per document: ids stay unguessable,
  and a stale origin from another shell still names nothing.
- **It waits for the screen to settle**, for at most `options.waitMs` (default
  300): the manifest's `seeds` pushed, and no instance still `initializing` —
  nova marks an instance `active` only after its mount hook has been awaited.
  Past the wait the screen goes out as it stands (`settled: false`), with
  whatever is still loading drawn as loading. A kept shell that sleeps is woken
  first, for as long as a build may take.
- `options.inputs` — input for canvas seeds, by canvas id, merged over the
  manifest's `inputs`. A page's path parameters arrive here.

#### `live` — can anything on this screen still happen

`live` is asked of the instances actually mounted for this principal. A screen
is live when something on it can still happen:

| Reason | Read off |
|---|---|
| a person can act on it | a `ui:` trigger, or a two-way `model` binding |
| it waits on a channel | a `message:` trigger |
| a read keeps answering | an endpoint whose entry is `refresh: 'reactive'` |
| it calls code | a `fn:` endpoint that anything calls — code is not read |
| it cannot be read | a `layout` that is the name of a stored layout; a fingerprint the manifest does not carry |

What can be pressed is read off the layout a screen is drawn with: a `{ ref }`
in it, the one an action's own layout is named by included, is read through
to the layout the shell's store keeps under it.

A read made while the action opened is **finished**: its answer is in the tree
(and listed in `drawnWith`). The app's own shell is always live for a signed-in
principal — it is the thing that is kept. nova supplies the facts
(`livenessOf`, `@niscorp/nova/reflect`); moss composes the verdict, because
the running manifest keeps the entries in force, by fingerprint
(`src/shells/snapshot.ts`; the function is not exported, its answer is
`live`, `why` and `drawnWith` on the snapshot). It reads that list and not
the cache table, which can have more: a fingerprint the running manifest does
not have (a query written by `answerIntent`) is the last line of the table.

When `live` is false the trees are the whole of the screen, and the terminal
opens no socket.

#### `renderDocument(config): Promise<DrawnDocument>`

```typescript
const page = await renderDocument({
  server,                                   // the MossServer, or anything with its `principalOf`, `page` and `shells`
  template,                                 // the app's index.html, as it would go out undrawn
  request: { path, cookie, host, peer, headers },  // what the request named and carried; `peer` and `headers` only from a request of the server's own
  draw: (snapshot) => renderSnapshot({ snapshot, registry, slotWrapper }),
  htmlAttributes: (snapshot) => ({ 'data-accent': … }),   // optional
  site: 'https://example.com',                            // optional
});
// → { html, headers, drawn, principal, page?, head?, live?, why?, drawnWith?, settled? }
```

What it is handed is `DocumentConfig`, and what it answers is `DrawnDocument`.

- **Which shell**: the page `server.page(path)` names, else the app's.
- **For whom**: the principal behind the browser's session cookie for the
  wire's token key (`tokenKey`, default `nisc.token`), or nobody. The cookie's
  name ends with the port a page is on, so `request.host` (the `Host` header)
  is how a page on a port finds it; `mountSite` and the vite plugin pass it.
  Behind a proxy that rewrites `Host` to its upstream, the port `site` names
  is tried too.
  `request.peer` and `request.headers` are what the page's functions are told
  of the visitor, read through `server.visitorOf` ([Who is
  connecting](#who-is-connecting)); `mountSite` and the vite plugin pass them
  only for a request that came in over a Node socket, so a page the server
  fetches of itself is drawn for no visitor.
  A cookie that no longer resolves is nobody. Nothing is written here — the
  upgrade is where the cookie is set and taken back. A verifier that *throws*
  is a fault, not a sign-out: the page goes out undrawn.
- **`draw`** is a terminal that draws to a string — the app's kit bound to
  `renderSnapshot` from `terminal/react/server`, `terminal/vue/server` or
  `terminal/dom/server`. It may be async.
- **`htmlAttributes`** is for what a kit would otherwise set on `<html>` from an
  effect, which never runs on a server: a palette, a colour scheme. Read it off
  the same node the effect reads it from. Values are escaped.
- **The page's `<head>` is its screen's own.** It is a node in a layout —
  nova's `nova:head`, whose children (`nova:title`, `nova:meta`, `nova:link`,
  `nova:script`) are the elements a head contains, their props the elements'
  attributes. It is in the snapshot's trees like everything else on the screen,
  so the elements are read off them and written into the template's `<head>`:
  one takes the place of the tag that said the same thing, anything else is
  added, and the rest of the head is left as the template has it. `head` in the
  result is what was read (`{ elements, actions, refused }`); absent, the
  screen has no head and the page went out with the template's. What a head may
  not contain — something that runs, or styles — is left out and logged. In the
  browser the terminal keeps the page's head on the same node as the screen
  moves, and the template's own tags come back when it stops saying them.
- **`site`** is the address the site is served at. With it, every path's
  document says its own canonical address (`<link rel="canonical">`, `og:url`).
  Without it the template's is left as it is.
- **`template`** must contain the empty root (`root`, default
  `<div id="root"></div>`). The screen goes inside it, the snapshot element
  straight after. `root` is an empty element written as it stands in the
  template, its opening tag and at once its closing tag: any element
  (`<main id="app"></main>`), not only a `div`. A template that does not contain
  the root, or a root that is not an empty element (an opening tag alone, one
  that contains something, one closed in its own tag), has no place for a screen:
  the page goes out undrawn (`drawn: false`), and the second case is logged.
- **`server`** is asked three things, and its type says so
  (`DocumentConfig['server']`): `principalOf(token)`, `page(path)` and
  `shells`, and of each shell host only `snapshot`. A `MossServer` is one.
  With no `shells` (the app declares no shell), a path that is not a page
  goes out undrawn.
- **`waitMs`** is how long the screen may take to settle before it is drawn
  as it stands: `shells.snapshot`'s `waitMs`, in milliseconds, default 300.
- **What it answers.** `drawn` says whether the screen is in the page.
  `principal` is who it was drawn for, and `page` the name of the page the
  path led to (absent: the app's own). `live`, `why`, `drawnWith` and
  `settled` are the snapshot's, and are there when the page is drawn. An
  undrawn page answers `principal: null` and the headers of a page for
  nobody, whoever asked.
- **Nothing here can fail a page.** A kit component that throws, a shell that
  will not build: the answer is the template as it is (`drawn: false`), and the
  terminal paints it the way it did before any of this existed.

The route is the app's own — in production `mountSite` from `@niscorp/moss/node`
(what `nisc start` mounts), in dev a vite middleware that runs
`index.html` through `transformIndexHtml` first so the drawn page still carries
vite's client.

#### Who may keep a page

`renderDocument` answers the headers its page goes out with (`page.headers`),
and they follow from who it was drawn for:

| Drawn for | `Cache-Control` | `Vary` |
|---|---|---|
| nobody | `no-cache` | `Cookie` |
| somebody | `private, no-store` | `Cookie` |

This is the whole rule, and it is in one place: who may keep a page follows from
who asked. A page drawn for nobody is the same for everybody; a page drawn for
somebody is theirs. No page declares which it is.

#### `exportDocuments(config): Promise<ExportedDocument[]>`

The same draw, for nobody, once per path in `config.paths` — what a static host
serves. There is no credential to pass and no way to pass one: a file is the
page as nobody in particular sees it, which is the only page that may be kept.
`config` is `DocumentConfig` without its `request`, and `paths`. Each result
(`ExportedDocument`) carries `{ path, html, page?, head?, drawn, live, why, drawnWith, settled }`.
A path that could not be drawn is not taken to be finished: it is reported
`drawn: false`, `live: true`, with `why` saying that it could not be drawn.
A page that is `live` is still written, and says why — its file is a true first
screen and its terminal will look for a socket. Whether that is acceptable (a
server stands beside the files) or a mistake (there is none) is the build's to
decide, from the report. Writing the files, and listing a parameterised page's
paths (`server.executeAs` runs a read the app serves as a charter role), are the
caller's.

`renderDocument` is the one way a page is drawn, and its parts are not
exported. It reads the session the browser keeps off the request's cookie, and
it writes the snapshot into the page as a
`<script type="application/json" id="nisc-snapshot">` element with every `<`
(and U+2028/2029) escaped: a tree carries what people typed, and a path is
whatever was asked for, and nothing in either can close the element or open
another.

One page drawn for whoever asks, and the same pages written out for nobody:

```typescript
import { exportDocuments, renderDocument } from '@niscorp/moss';
import type { DocumentConfig, DrawnDocument, ExportedDocument } from '@niscorp/moss';

const drawing: Pick<DocumentConfig, 'server' | 'template' | 'draw' | 'site'> = { server, template, draw, site: 'https://app.example' };
const page: DrawnDocument = await renderDocument({ ...drawing, request: { path: '/docs/intro', cookie, host: 'app.example' } });
const files: ExportedDocument[] = await exportDocuments({ ...drawing, paths: ['/', '/docs/intro'] });
```

#### `sessionCookies(page, token, options?)`

The `Set-Cookie` values that keep `token` in the browser of the page at this
origin — or, for `null`, take it back. For a sign-in the app answers over HTTP
(a link redeemed, a provider's callback): set them on the response, and the
page that follows is signed in having never had the token.

```typescript
server.get('/login', async (c) => {
  const token = await mintSession(pool, principal, TTL_MS);
  for (const cookie of sessionCookies(c.req.raw, token, { lastsMs: TTL_MS })) c.header('set-cookie', cookie, { append: true });
  return c.redirect('/');
});
```

`page` is the request (its `Origin`, else where it was addressed and the
`X-Forwarded-Proto` it arrived with) or the page's origin as a string.
`options.key` is the seat (the terminal's `tokenKey`; default `nisc.token`);
`options.lastsMs` is how long the browser keeps it — left out, until the
browser closes. A sign-in made over the socket (`session.grant`) needs none of
this: the answer to the terminal's next upgrade writes the same cookie.

### Reacting to writes

Moss hears every write the app's entries make through a vex route
(`/api/vex`, `/api/<resource>/vex`), an action's included, and
offers each down two lanes with deliberately different privileges: the
app's reactions, which are part of the manifest and are handed no row, and a
feature that hears writes, which is handed them. The one feature that does is
the tide lane, `createTideFacts`. Features
are told first, in the order the app named them, then the reactions, and each
on its own: a listener that throws (an app's `identity`, say) is logged, and
the others still hear of that write. The write was committed before any is
told.

Neither lane hears of these writes:

- **One made through `executeAs` or `executeAsOrThrow`.** No reaction runs, and
  `createTideFacts` mints no fact. The code that made the write tells whoever has to know, with
  `server.nudge` or a signal to the tide driver.
- **One that went around the app's entries:** SQL the app runs on the pool
  itself, and what a feature writes through entries of its own.
- **One whose process stops right after the commit.** A write is told once, in
  the process that made it, and nothing keeps a record of the telling. A fact
  that tide could not store is logged (`[moss:facts]`) and not tried again.

Where a write must lead to something, a mail to its customer for one, the write
records that in a row of its own: see tide's
[DOCS.md](../tide/DOCS.md#when-a-write-owes-a-notification), "When a write owes
a notification".

#### `app.reactions` — the app's lane, row-less

```ts
reactions: [
  { table: 'notifications', op: 'insert',
    run: ({ fingerprint, table, op, count, scope }, { deliver }) => { … } },
  { table: 'studio_integrations', run: () => resync() },
]
```

Interest is **declared**, not discovered: moss routes each committed statement
to the reactions whose `table` (and optional `op`) match, so app code never
hears about writes it did not ask for and never string-matches a fingerprint
to work out what happened. `deliver(principal, channel, payload?)` publishes
onto every living shell of a principal in this process, the one the app keeps
and each one a page built for them, with the payload; every other process is
nudged on the same channel, without it. `false`: no shell of theirs lives
here.

**A channel is not a trusted lane.** The person's own terminal can publish
any channel with any payload into their own shell (`{ type: 'publish',
channel, payload }` on the socket), and inside the shell that cannot be told
apart from `deliver`. An action must not treat what arrives on a channel as
coming from the server: it re-reads what it needs under its own policy, as a
reaction does.

Two rules keep this lane honest:

- **A reaction is told THAT a write landed, never what it wrote.** No rows.
  A receiver that wants the data re-reads it under its own policy — a row
  handed to imperative code is a row outside every fence the stack builds,
  and `deliver` payloads are pings for the same reason.
- **Zero-row statements fire nothing.** An update the scope narrowed to
  nothing, an insert a conflict clause skipped: nothing changed, so there is
  no news. A reaction is never told about a write that did not happen.

A reaction naming a table nothing writes is not an error anywhere — it simply
never fires. Derive the names from `mutationEffect` over your own entries and
assert them in a check.

#### `createTideFacts` — the tide lane, rows and all

```ts
import { createTideFacts } from '@niscorp/moss/tide';

features: [
  createTideFacts({
    tide: () => driver,                                   // the waking intake
    identity: (scope) => `automation@${scope['studioId']}`,
    chain: (scope, hints) => (isRobot(scope) ? hints : undefined),
  }),
]
```

A feature, from an entry point of its own (`@niscorp/moss/tide`), and not a
field of the manifest: an app that runs no tide names none, and moss's core
imports nothing of tide. `@niscorp/tide` is an optional peer, installed by an
app that names this feature. A manifest that still carries `facts`, where
these three functions used to be, is refused at boot.

Each committed row becomes one `{ kind: 'write', entity, op, row }` fact.
Rows travel here because tide has the fence that makes it safe: `identity`
stamps each fact from the **write's own scope**, and tide offers a fact only
to reflexes running under the same identity — so whose write it was decides
who may be woken by it. Returning `undefined` mints nothing (an operator
surface, a write with no tenant).

`chain` is the causality gate. A tide effect writing back through vex names
its chain position in `x-tide-cause` / `x-tide-depth`. The two headers are
this feature's: the core's routes read no header by name, and hand whoever
hears a write what its request said. `chain` decides whether
that caller's word is good, so the chain-depth ceiling survives the trip
through the database. Absent = hints are always dropped, which is the safe
default: a forged depth could park an innocent chain. A position is a cause
that is not empty and a depth written as `String(depth)` writes a whole number
that is not negative: digits and nothing else. Anything else (an empty depth,
`0x2`, `1e1`, `+2`, a number too large to be exact) is no position, and `chain`
is not asked.

Hand `tide` the **driver** (`createTideDriver`, from `@niscorp/tide`), not
bare tide, so a minted fact wakes the engine instead of waiting for somebody's
beat. It is a getter because the driver stands up after the server does: while
it answers `undefined`, nothing is minted.

#### The driver and the store are tide's

`createTideDriver` and the type `TideDriver` are exported by `@niscorp/tide`.
`createTideStore(pool, options?)`, `TIDE_SEQUENCE`, `TIDE_TABLES` and
`TIDE_DDL` are exported by `@niscorp/tide/postgres`. They were moss's: see
tide's [DOCS.md](../tide/DOCS.md), "The driver" and "The Postgres store". Hand
the driver the server's `changes`
(`createTideDriver({ tide, changes: server.changes })`): it then asks what is
due when one of tide's tables is written, by this process or another, and on a
five-minute timer only while the database is not heard. `createTideStore(runtime.pool, { migrate: false })` takes the
pool the runtime keeps, with `TIDE_SEQUENCE` in `runtime.tables`, and its tables
are ordinary tables to moss: migrated by `nisc migrate`, introspected,
grantable, and scoped by a behavior like any other.

### Features

A feature is something moss adds to its core and keeps apart from it: it owns
none of what the core answers (who is calling, what exists for them, what they
may read and write, what they are looking at, how it reaches them). It ships
from an entry point of its own, and the core never imports it. There are three,
[`@niscorp/moss/integrations`](#niscorpmossintegrations),
[`@niscorp/moss/tide`](#niscorpmosstide) and
[`@niscorp/moss/agents`](#niscorpmossagents), and they are moss's own: an app
cannot write one, and `Feature` and `FeatureSeams`, the types moss and its
features meet at, are not exported. An app creates the ones it wants and names
them in `features: [createIntegrations(...), createTideFacts(...)]`.

`createServer` starts each one, in order, once its core stands and before
anything is served; one that throws refuses the boot. No two features of an
app share a name. What a feature routes, keeps and serves is documented under
its entry point.

A feature names the tables that are its own and the strata sequences that make
them. The sequences are checked in the one ledgered run, before the feature
starts (migrated there under `migrations: 'apply'`), and `migrateTables`
applies them. A feature reads and writes those
tables through vex, as an app does, with entries of its own: they are seeded into a
cache of their own, kept by an engine no route is handed, so `/api/vex`
answers `cache_miss` for one of them whatever the charter grants whoever asks,
and no surface lists it. They run under a policy that admits the tables the
feature named as its own and no other, and asks for no principal. An entry
that reads or writes any other table refuses the boot (`moss: the feature "…"
handed over an entry that reads or writes a table that is not its own: "…"`).
What another table contains, a feature reads as the app does: through the app's
entries, under the charter. A write by a feature tells the app's engine which
tables changed, so a reactive read over one of them answers again.

### Many processes

- `runtime.fabric` — `{ publish(message), subscribe(apply) }`, the
  host's transport (Postgres `LISTEN/NOTIFY` is the expected one; the type is
  `NiscRuntime['fabric']`, and is not exported by a name of its own). A
  message is one of the four below with `origin`, the process that
  sent it, which moss stamps and checks. Three are what
  `server.invalidateIdentity`, `invalidateTag` and `nudge` publish after
  applying locally: `invalidate-identity`, `invalidate-tag` and `nudge`. The
  fourth, `adopt`, names a principal and tells a process to bring the shells
  it keeps for them level with what they are granted now; moss publishes it when a
  layout is saved for that principal (`session.artifacts`), and it says
  nothing of what was saved. Best-effort:
  each targets state that heals on its own clock. Unset, every path behaves as
  in one process. The wiring is `src/server/signals.ts`; it is the server's
  own and is not exported.
  `subscribe` is called once, while the server boots, with the function the
  transport hands each message it receives to. `publish` is never awaited,
  and a throw from it is caught and logged: a transport that is slow or down
  costs nothing to the call that published. A transport may hand a process
  its own messages back (`LISTEN/NOTIFY` does): moss drops them by `origin`.
  **What the transport hands to `apply` is read by a schema** before anything
  of it is used: the object moss published, with exactly its fields. `apply`
  takes whatever the transport read off its wire (`unknown`), so a transport
  hands over what `JSON.parse` answered and casts nothing. What does not parse
  (text that was not parsed, a field of the wrong type, a field no message
  has, a `kind` this process does not know) is dropped, and the first one is
  logged with what was wrong with it and nothing it carried
  (`[moss:fabric] the transport handed over what is not a message…`); the ones
  after it are dropped without a line.
- The generation pointer — the persistent counter `server.refresh()`,
  `server.replaceActions()`, `server.replaceEntries()` and a publish
  (`server.defaults`) move (`moss_generation`, one row, part of
  `MOSS_SEQUENCE`). Each process reads it when the database tells it the row
  was written, by whichever process; while the database is not heard (no
  trigger on `moss_generation`, a pool that cannot listen, a lost link) it
  reads it every minute, and once it is heard again it reads it once. When it
  has moved, the process reads again every set of actions
  it has a loader for, drops what it had read of what is published for
  everybody (the next shell it builds reads that again), runs the check
  boot runs over what it would then serve, drops what it derived (what each set of roles is granted, the compiled
  policies, the identity records) and has its living shells adopt.
  **The pointer carries no set.** It says that something changed, and a
  process learns what by reading rows. The only set that has a loader is the
  integrations feature's (`'integrations'`). A set handed to
  `server.replaceActions` or `server.replaceEntries` in one process is in that
  process's memory: every other process reaches the same generation and goes
  on serving the set of that name it was last handed itself, or none. So an
  app that runs several processes hands the set to each of them, on a signal
  of its own. Each call moves the pointer once more, and the others drop
  what they derived and adopt again.
  The row is read and moved through vex, by two
  entries of moss's own that no route serves (`src/data/own-entries.ts`);
  `src/artifactory/generation.ts` keeps the clock and no SQL. A move is a compare
  and a set: the next number is written where the counter is still what was
  read, and read again where it is not. A process reads its own move too, and
  finds nothing new in it. A read of the pointer that fails, and a move a
  process could not follow, are tried again at the next look until it is
  followed: a write the database tells of, being heard again, a minute's read
  while it is not heard, and, while it is heard, a look a minute after the
  failure, so a failure is not left until the next write. A process counts from
  the first number it reads. Where the reads before that one failed, the
  pointer may have moved meanwhile, so the process does once what it does for a
  move. A failure is logged when that is news: when it first fails
  (`[moss:generation] could not read the generation pointer: …`,
  `[moss:generation] the generation pointer moved (3 → 4) and this process
  could not follow it: …`), again when the pointer
  has moved on or the read or the reload fails another way, and once when it
  is read again (`read the generation pointer again, after 12 looks that
  failed`) or followed (`followed the generation pointer to 4, after 12 looks
  that failed`). A read or a reload that fails the same way at every look is
  one line.
- The identity cache — what keeps the records `app.identity` resolves. It is
  the server's own (`src/identity/cache.ts`) and is not exported. Its limits
  are `runtime.identityMax` (default 10,000) and `runtime.identityIdleMs`
  (default 30 minutes). At `identityMax` the least recently read record is
  dropped to make room, and whoever it was is resolved again on their next
  request. A record is forgotten with `server.invalidateIdentity`,
  `invalidateTag` and `refresh`; every record is forgotten when a process
  writes a table `app.identity` reads (`identityRevalidateMs`). What is kept is
  read through `server.identities`.
- The tokens a process remembers (`runtime.sessionRememberMs`) are its own. A
  sign-out through moss deletes the person's rows and forgets their tokens in
  the process it was made in. Another process goes on taking a token of theirs
  it remembers for at most `sessionRememberMs` after it last asked. With
  `session: 'sessions'` the database tells that process the rows were deleted,
  and a socket of theirs is closed at once (while the database is not heard, at
  the next minute pass). With a verifier of the app's own, a token one of its
  sockets was opened with is taken until that socket's next re-check, at most
  `sessionRevalidateMs` (a minute), which then closes the socket as before
  (while the store does not answer, `sessionRevalidateMs` + `sessionRememberMs`
  after its last answer). In
  that time the shell of that socket can still read and call as the person.
  `invalidateIdentity(principal)` after the sign-out, with a fabric, ends it at
  once everywhere: each process forgets the tokens of whoever it names, and,
  with `session: 'sessions'`, asks about every socket of theirs (with a
  verifier of the app's own, those wait for the minute pass).
- With moss's sessions (`session: 'sessions'`) a sign-out in one process
  reaches every other through the database, with a fabric or without: a write
  to `sessions` in any process has each process read when its open sockets'
  sessions end, in one query, and close those that ended. The minute pass runs
  only while the database is not heard. With `'dev-open'` or a verifier of the
  app's own, each process asks about its sockets' tokens at the minute pass.
- The fabric does not carry writes, and need not: the database tells every
  process what each commit wrote (vex DOCS, "Reactive reads"), with a fabric
  or without. That covers moss's own tables too: `sessions`, the generation
  pointer, and the tables `app.identity` reads. `server.liveness()` says
  whether this process hears the database, and what that spared.

### Telemetry

`runtime.telemetry` is a `Telemetry`, `{ emit(span) }` — one sink, off by
default. A `TelemetrySpan` is `{ name, startUnixNano, endUnixNano, status: 'ok'
| 'error' | 'refused', attributes, traceId?, spanId?, parentSpanId? }`. Moss
emits one per vex execution, fn call, integration call, shell build, and socket
upgrade and close: `name` is `vex.execute`, `fn.call`, `integration.call`,
`shell.build`, `socket.upgrade` or `socket.close`.
A vex execution is a request's replay, one `executeAs`
makes, and one a feature makes of its own entries: the integrations'
registry reads and writes are `vex.execute` spans whose `fingerprint` starts
with `integrations/` and whose `hasPrincipal` is `false`. The generation
counter's poll emits none. A `socket.upgrade` is `ok` (admitted), `refused` (the token
offered is nobody's, or no place is left for a shell for nobody) or
`error` (the session could not be opened: the verifier
threw, what somebody is granted could not be asked, their shell could not be built).
A `socket.close` span runs from the upgrade to the close.
`emit` is never awaited, and a sink that throws costs the caller nothing: the
throw is caught where the span is emitted, and logged.

`refused` is a no the server gave (a policy, a limit, an integration that is
not installed): an outcome, and not a fault. `attributes` contains identifiers
and measurements (a fingerprint, a count, a status) and never a payload, a
row or who a principal is: a principal is there only as `hasPrincipal`. Moss
sets none of `traceId`, `spanId` and `parentSpanId`.

```typescript
import type { Telemetry, TelemetrySpan } from '@niscorp/moss';

const spans: TelemetrySpan[] = [];
const telemetry: Telemetry = { emit: (span) => void spans.push(span) };
// ...and `telemetry` on the runtime handed to createServer
```

### Resolution

Who somebody is, what they are granted and what they may read and write are asked of
the server, which resolves a principal the way a request does (the `identity`
seam, or `assignments`): `(await server.identity(principal)).roles`,
`server.catalogOf(principal)`, `server.policyForRoles(roles)`. Nothing is
exported that answers them from a manifest alone: three functions did, read
`assignments` and nothing else, and so answered `public` for everybody in an
app that resolves people through `identity`.

- Nobody signed in, and a signed-in principal with no role, wears
  `['public']`. The name is fixed, and the charter has to
  define it (`public: []` grants nothing). Where it does not, the server still
  boots and nothing is said; then every request with no session, and every
  signed-in principal with no assignment, fails with `Unknown role "public"` —
  a 500, a socket closed `4500`, a page served undrawn.
- A policy is compiled **one per role, merged** — a
  person may wear several (an instructor who also trains here), and reach belongs
  to the role rather than to the person. The merge is a union: broadest wins.
- An entry that declares a `reach` (vex) is served under the same roles'
  grants recompiled at that named profile. The vex surfaces and `executeAs` do
  it themselves; it narrows rows, never widens verbs.
- A layout variant a set of roles is granted (ring 2) is put in place of its
  action's layout where a shell is built, in the shell's layout store.
  Nothing answers the variants by themselves.
- `verifyApp(app, grants, views?)` — the check boot runs, for an app
  that is not booted (a check, a build step): the charter with each role's
  closure audited, every entry's reach, the layout variants. It reads `charter`,
  `actions`, `layouts`, `wearable`, `assignments`, `entries` and `behaviors`
  of what it is handed, so a check may hand it those alone. `grants` is every
  `<table>.<verb>` the database can carry (vex's `scopeGrants(tables)`, and
  `<view>.read` for each view the app lists). `views`, `{ name, reads }[]` with
  `reads` vex's `view.reads`, is what the boot's lines on views read (with
  `behaviors`, for the row rules; moss's own rules on what was saved are
  added by a boot, not here); without it nothing is said of views. The
  report is `{ errors, said, charter, rowRules }`: `errors` is `{ check, detail }[]`,
  `check` one of `'actions'` (a definition nova's schema does not read),
  `'charter'`, `'functions'` (an action calls a function the app does not
  have, or its holders' charter does not grant), `'identity'` (an entry writes
  a column from a `$scope` value naming a key the behaviors bind, or
  `userId`), `'reach'` and `'variants'`; `said` is what a boot only says (a
  chain of steps that never ends, a role that allows every function, what
  `rowRules` holds, and the charter's `shape` warnings), and `charter` is the
  charter engine's whole report. `rowRules` is, for an app with `behaviors`,
  what they leave open. `open` is each table people hold that no behavior
  names, so that they read, update or delete any row their grant is for
  (`{ table, roles }[]`). `clashes` is each two roles one person can wear whose
  rules on a table differ, neither having all of the other's, so that whoever
  has both is under those of one (`{ table, phase, roles }[]`, `phase` one of
  `'read'`, `'update'` and `'delete'`). Counted are the roles `wearable` or
  `assignments` name, and `public`; where they name none, every role for
  `open`, and no `clashes`: who wears two roles is not known. A table that is
  open on purpose is named so, `behaviors: { hours: { default: {} } }`; an
  empty `{}` closes it. A view handed in `views` is not among them, since it
  has lines of its own; without `views` it is taken for a table. A check of
  the app's that fails on `rowRules.open` keeps a new table from going out
  without a decision. A boot refuses on `errors`. A running server answers for what is in
  force with `server.charterReport()`. It verifies and does nothing else: what
  it is handed is not read by the manifest's schema and is not frozen.

A charter check that boots no server builds the universe a boot resolves
`data` over (the app's tables and the engine's own, AGENTS.md rule 10a) and
asks `verifyApp`:

```typescript
import { PGlite } from '@electric-sql/pglite';
import { MOSS_SEQUENCE, verifyApp } from '@niscorp/moss';
import { migrate } from '@niscorp/strata/postgres';
import { createPostgresCache, scopeGrants } from '@niscorp/vex';
import { createPglitePool } from '@niscorp/vex/pglite';

const scratch = createPglitePool(new PGlite());
await migrate(scratch, [MOSS_SEQUENCE, createPostgresCache({ pool: scratch }).sequence]);
const { rows } = await scratch.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
const report = verifyApp(app, scopeGrants([...tables, ...rows.map((row) => String(row['table_name']))]));
for (const error of report.errors) console.error(`${error.check}: ${error.detail}`);
```

### The shell host

- `ShellHost` — `{ session, snapshot, deliver, list, reset }`:
  the durable per-principal shell host, as `server.shells` and
  `server.page(path).host`. The server creates it (`src/shells/`; the factory
  is not exported). It is handed no manifest and no
  runtime, but a typed object of what it needs: one function that answers what
  a principal's shell is made of (who they are, the action definitions they
  are granted, the canvases and the frame, each naming its layout in the layout
  store, the layout store's seed with those layouts in it (for an action the
  published one over the build's, their roles' layout variant over that, and
  over it the layout of their own they marked in use), the
  fragments, the entries, the component names), the
  app's code a shell calls (`inputs`, `seeds`, `phrases`, `functions`,
  `onSession`, `runs`, `reconcilers`), the wire for a token, and its limits. Everything in
  that answer but who somebody is comes from the running manifest, which is
  asked once for each build and once for each adopt
  (`artifactsFor`, `src/artifactory/running.ts`): an action, a layout, a fragment and an entry
  reach a shell through that one answer, and the server's wiring reads none
  of them off the app. For an entry that is what a shell is told of the reads
  on its screens. What a read replays the engine asks the running manifest
  for too (see "Where the app's entries are kept", under `createServer`).
  A kept shell may sit unattached for
  `runtime.shellIdleMs` (default 30 minutes; `0` disables the sweep).
  **It sleeps meanwhile:** within two minutes of the last connection its live
  reads stop asking, so a shell nobody looks at costs no queries. Whoever comes
  back, and a document drawn from it, waits until those reads have been asked
  again, so nobody is shown what was true when it fell asleep; what was typed
  and opened is still there. Where a read is not answered, the shell is built
  again; where that fails too, the connection is refused and the next one
  tries again. A delivery (below) wakes it too, and is published after it has
  read. App code that touches `session.shell` of somebody who left does not
  wake it, and finds it as it was. `attach` a session as soon as `session`
  answers it.
  A shell
  that is not kept (nobody signed in; any shell of a page's host) ends when
  its last terminal leaves, and the host keeps nothing of a shell that has
  ended.
  - `session(token, principal, options?)` — `options = { seed?, inputs?, waitMs? }`
    (`waitMs`, how long it waits for the screens to be whole, only where the
    shell is not kept);
    `snapshot` is described under [The document](#the-document), and what it
    answers is exported as `ShellSnapshot`.
    Two first arrivals for one principal in the same moment are handed one
    shell: one is built.
    A build is bounded by `runtime.endpointTimeoutMs` (30 seconds when
    unset; [`NiscRuntime`](#niscruntime) says what counts). It runs the app's code (`identity`, `inputs`, `phrases`), and
    code that hangs for one call costs that call: a build that has not
    landed by then fails, `session` and `snapshot` reject for whoever waited
    on it, and the next arrival builds afresh. What the app's code answers
    after that is not used: the build stops there, calls none of
    `functions`, `onSession` and `seeds`, and makes no shell.
    A session whose shell is not kept is the host's until that shell ends,
    so that a change can reach it. The socket ends it when the connection
    closes. Code that opens one in process and attaches nothing ends it
    itself, with `session.detach(connection)` (any connection: none was
    attached); until then the host keeps the shell.
  - A host has no `adopt` and no `stop`. Each was a second way, for one
    host, to something a server does for all of them at once.
    **A change is the server's.** When what the app consists of changes
    (`server.refresh()`, `server.replaceActions()`, `server.replaceEntries()`, an integration approved
    or removed, a change another process made), every living shell of every
    host adopts (a layout somebody saved for themselves is adopted by the shells of that principal alone): it is brought level with what its principal is granted now, in
    place. Every living shell: the ones a host keeps, and the ones it built
    for one connection, which for the app's host is each visitor's and for a
    page's host is everybody's. Definitions that arrived or changed are
    registered and mounted instances keep their state; one that left, or is no
    longer granted, is removed and its instances unmounted. The shell's own
    layouts are taken from the same answer: each `{ ref }` of the layout
    store and each fragment that is answered differently from the last time
    is put in place, and every attached terminal is sent the frame. The
    shell's layout, a canvas's and an
    action's own layout are each one of those refs, so a screen that is open shows a
    layout that changed, with its data kept, and a ref that is answered no
    longer is taken out of the store. One
    that is answered as it was is left alone, so a ref the shell's own code
    set since (`shell.setLayout`) stands through a change that did not touch
    it. The canvases a shell's manifest declares, and what is mounted on any
    canvas, are the shell's own state and are not taken again: a reset builds
    that afresh. A canvas the manifest does not declare, that a layout in
    force had a slot for, is taken out by an adopt, with what is mounted on
    it, once no layout has the slot. A
    shell that cannot adopt is logged and keeps what it had; the rest go on.
    Each shell adopts on its own: one whose principal is never answered (an
    `identity` that hangs for them) delays no other. So a change asks about
    every living shell in the same moment, and an app's `identity` runs at
    once for every signed-in principal whose record is not kept.
    A shell whose build was under way adopts when it lands, and so does one a
    reset was replacing; no change waits for a build, or for another change.
    One built for the length of a `snapshot` is read and ended, and adopts
    nothing.
    **So is stopping.** `server.close()` stops every host's idle sweep, with
    everything else the server started.
  - `deliver(principal, channel, payload?): boolean` — publish a message,
    with what it carries, into every living shell this host has for one
    principal. `server.shells` is the app's own host, which keeps one shell
    for a principal: that one. (A page's host keeps none and reaches the one
    it built for each of their connections.) `false` = they have no living
    shell in this host; nothing is built. To one that sleeps it is published
    once its live reads have been asked again, or could not be. This host, in this process: it
    reaches no page's shell and no other process. To tell somebody's screens
    that something changed, wherever they live, a server calls `nudge`. The
    person's own terminal can publish the same channel with any payload, so
    what arrives on a channel is a ping, not the server's word.
  - `list()` — every durable shell alive right now, each as
    `{ principal, connections, since, idleSince, canvases }`. moss owns the map,
    so moss enumerates it; an app keeping its own note beside it can only drift.
    `connections` is how many terminals are attached now. `since` is when the
    shell was built: a reset builds another, and moves it. `idleSince` is
    since when no terminal has been attached, and `null` while one is. Both
    are epoch milliseconds. `canvases` is each canvas with something mounted,
    as `{ id, actions }`: the ids of the actions on its stack, the top one
    first.
  - `reset(principal): boolean` — dispose that principal's shell and stand its
    replacement in the same slot, carrying the attached connections across.
    Every living shell of theirs on this host: the one it keeps for them, or,
    on a host that keeps none (a page's), the one built for each of their
    connections, each replaced for itself.
    `false` = they have no shell, which is an answer, not an error. The
    replacement is built from what the shell was opened with (for a page's,
    the inputs of its path and its id seed), and a shell's resets run one
    after another. A reset that arrives while another waits for its turn is
    answered by that one, whose build has read nothing yet; it is never
    answered by the build under way, which may have read what it builds from
    before the change the later reset is for. So a burst of resets costs two
    builds at most: the one under way and one more. A reset whose build
    throws, or has not landed within `runtime.endpointTimeoutMs`, is logged
    and leaves the shell that stood; the reset after it goes ahead.
- **What a screen reports is logged.** A shell passes nova an `onError` that
  writes a line to the server log:

  ```
  [moss/shells] a screen reported RENDER_ERROR prism="E_BUDGET" prop="options" component="Select" actionId="signIn"
  [moss/shells] a screen reported LIFECYCLE_ERROR hook="mount" endpoint="load" status=409 actionId="signIn"
  ```

  A value that failed to compute, a failed call in a lifecycle hook that has no
  `onError` steps, a component or a layout that is not there, an action a step
  opens that this shell does not have: what is reported, and what is not, is
  nova's `onError` (its `SHELL_DOCS.md`). A `$prism` value that fails with
  `E_MISSING_PATH` is not reported: a `$ref` to data that is not there yet. One
  that computes with a list or an object that is still `null` is (`E_TYPE`),
  so a screen that starts so writes a line at its first draw. A failed call
  outside a lifecycle hook is not reported. What people see is the same with
  the log and without.

  The line has codes and the names the app's definitions use, and nothing
  else. The text of an error is left out, since it can quote a row, and so is
  who the shell belongs to. `UNKNOWN_ACTION` comes without the id that was
  asked for, since that can be read from a row. Of a nova error that a reconciler of the app throws, nothing
  but the code is logged.

  A shell logs a line once, however often it draws. After 100 different lines
  a shell logs no more. A reset builds another shell, which starts again.
- **An open read that cannot be kept up to date is logged.** A
  `refresh: 'reactive'` read is asked for again about once a minute for each screen
  that has it open, and after a write that can have changed it (none of this
  while the shell sleeps). When that fails, the
  screen keeps what it shows, the read is tried again a minute later, and the
  server log has a line:

  ```
  [moss/reads] an open read could not be kept up to date entry="notes/mine" code="scope_denied"
  [moss/reads] an open read could not be kept up to date entry="notes/mine" code="ECONNREFUSED"
  ```

  It fails where its reader may no longer read it, where `scope` or
  `identity.resolve` throws, where the database refuses or does not answer, or
  where the entry's mapping fails on a row. The code is the error's own: vex's,
  Prism's, the database's or the app's. A line without one means the error had
  none, which is usual for an error your own `scope` or `identity.resolve`
  throws, and for a database connection that timed out or was cut.

  As in the line above, the text of the error and who was reading are left out.
  The same line is written at most once an hour, however many screens it is true
  of.
- What `ShellHost.session(token, principal)` returns (a type that is not
  exported by name: `Awaited<ReturnType<ShellHost['session']>>`):
  `{ shell, attach, detach, resync, dispatch, publish, back, popTo, reset }`. The living nova `Shell`,
  for in-process hosts (dev checks, embedded tools) that drive it directly;
  remote clients ride `attach`/`dispatch`. Nine members of `shell` throw, as
  on [`FunctionSession`](#functionsession): the whole shell is
  `unverifiedShell(session)`. `shell` is a **getter** — `reset`
  replaces the shell under a session already handed out, so a snapshot of the field
  would go on addressing the disposed one.
  `dispatch(canvas, event)` checks what a terminal sent to the shell: the
  canvas must be one the shell has, an `origin` the event names must be an
  instance on that canvas (with none, the canvas's active instance is
  stamped), and the event must parse as one of nova's (`NovaEventSchema`:
  `ui:click`, `ui:submit`, `ui:input`, `ui:focus`, `ui:blur`, `ui:model`,
  `ui:key`, `ui:drop`, with their fields and no others). One that fails any
  of the three is dropped.
  `attach(connection, { delta? })` takes anything with `send(text)` and
  `close(code?, reason?)`. `delta: true` says the connection can apply frame
  deltas, which it is then sent where `runtime.shellFrameDelta` is on; absent,
  it is sent whole frames. `resync(connection)`, `back()`, `popTo(canvas,
  instance)` and `reset()` do what the message of the same name does
  ([The socket protocol](#the-socket-protocol)). `back()` answers `false`
  when there was nothing left to undo. After `reset()` the session object is
  still good: the attached connections are carried across and sent a fresh
  frame.

A check that connects in process hands the socket a `Connection` of its own,
and reaches the app's shell host as `server.shells`:

```typescript
import { mintDevToken } from '@niscorp/moss';
import type { ShellHost } from '@niscorp/moss';
import { PROTOCOL, offerToken } from '@niscorp/moss/protocol';
import type { Connection } from '@niscorp/moss/protocol';

const frames: string[] = [];
const connection: Connection = {
  send: (text) => void frames.push(text),
  close: () => undefined,
  onMessage: () => undefined,
  onClose: () => undefined,
  // who is asking, as a transport reads it off the upgrade (`session: 'dev-open'`)
  upgrade: { offered: offerToken(mintDevToken('usr_ada')) },
};
await server.socket(`/socket?protocol=${PROTOCOL}`, connection);
const shells: ShellHost | undefined = server.shells;
// a message with a payload, into the shell this process keeps for her
const shown: boolean = shells?.deliver('usr_ada', 'notify', { text: 'Saved.' }) ?? false;
// "her notes changed": every shell of hers, in every process, reads again
server.nudge('usr_ada', 'notes-changed');
```

### The socket protocol

- `server.socket` is called once for each connection, by the runtime's
  transport: `server.socket(url, connection)`. `server.socket.stop()` ends
  revalidation (the timer is unref'd, so a plain process needn't call it).
  `createServer` builds it (`src/socket/`), handed who a token is, what
  somebody is granted, and where a session comes from for the app and for each
  page. Neither its factory nor its type is exported by name: the type is
  `MossServer['socket']`.
- **Identity is asked twice.** At upgrade, and then again for as long as the
  connection lives. With `'dev-open'` or a verifier of the app's own, every
  `runtime.sessionRevalidateMs` (default 60 seconds; `0` disables). With
  `session: 'sessions'`, at the session's end, at a sign-out through moss,
  when `invalidateIdentity` names the person, and whenever the database tells
  of a write to `sessions`, from any process; the pass every
  `sessionRevalidateMs` runs only while the database is not heard. A token that stops resolving — or starts resolving to
  somebody else — gets an `invalid_token` error frame and a `4401` close, which
  is the recovery the terminal already performs: drop the token, reconnect
  anonymous, land on the served lock screen.
  - Anonymous connections are never revalidated: nothing they have can expire.
  - A verifier that **throws** is a fault, not a sign-out — the connection is
    left alone and asked again next pass (where no pass runs, a minute later;
    so is a session whose end could not be read), so a database blip cannot become an
    outage. Only an explicit `null` (or a changed principal) closes. That it
    threw is logged, once for a pass: how many connections could not be asked
    about, and the first error.
  - One pass at a time: a pass asks the verifier once for each token, every
    token at the same moment, so connections that present one token share one
    call, and a revoked token's socket closes within one `sessionRevalidateMs`
    plus the time the verifier takes to answer, however many connections there
    are. The most the verifier is called is once for each distinct token every
    `sessionRevalidateMs`, and the calls of a pass arrive together at its
    start: with 200 tokens, 200 calls at once each interval. A verifier with a
    strict limit on calls at once queues them itself; with
    `session: 'sessions'` they are 200 queries on the pool at once, ahead of
    requests that arrive in that moment. A pass waits for the answers until
    the next pass is due; an answer that comes later is acted on when it comes
    (a `null` closes), and those connections are not asked about again until
    it has come. A pass that came due while another was still waiting starts
    as soon as that one ends. A slow verifier is not asked more the slower it
    gets. A verifier that never answers for one token leaves only that token's
    connections unchecked, and every other is still asked.
  - Without this the socket was the asymmetry: the HTTP surfaces re-ask on
    every request, so an expired credential left the socket open and rendering
    while every endpoint the server shell called came back 401 — a live
    interface whose every load silently fails.
- `Connection` (`@niscorp/moss/protocol`) — the transport seam: `{ send, close, onMessage, onClose }`.
  `onClose` is called once, as soon as who is asking is decided and before
  `hello`: a connection that closes while its session is being opened (its
  catalog asked, its shell built) is not attached to a shell, so a kept shell
  idles and one built for that connection alone is disposed. The type also
  has `upgrade` (below) and `seal`. `seal` is set by the socket, on a
  connection whose browser has a seal: a transport leaves it out.
- `ServerMessage` (`@niscorp/moss/protocol`) — what the server sends: `hello | catalog | frame | render |
  render-delta | session | pong | error`.
- What a terminal sends is `event | publish | resync | reset | back | popTo | ping`,
  each with exactly the fields the protocol names (`src/protocol/messages.ts`;
  the type of these is not exported, a terminal written by hand sends the
  object).
- **A message a terminal sends is at most 256 KB**, counted as it is once
  inflated. One over that closes the connection with `1009` — the transport's
  own close, not one of moss's — and what it carried did not arrive: the
  terminal reconnects as after any other close, and a signed-in person's shell
  is as it was. The limit is the Node transport's, set by
  `runtime.socketMaxMessageBytes` wherever the server's socket is attached,
  and it is a bound on memory, not on speed: the
  server keeps what a message carried — the value in the shell, and again in
  the last frame it sent — and sends it back down in every later frame of that
  canvas. An event is a press, a typed value, a row handed back. A file never
  goes over the socket (AGENTS.md rule 9a): the picker sends it to a route the
  app mounts, or to a system the app already has, and the event carries what
  came back.
- `render-delta` is only ever sent to a connection that advertised `?delta=1`
  on the upgrade, and only when the server is configured for it. Everything
  else is served whole frames, unchanged. See [Wire size](#wire-size).
- `resync` says *this connection's copy of a canvas is not what you think it
  is* — a delta failed its checksum, or arrived with no base. It is answered
  with whole frames, the state both ends can always agree on. Distinct from
  `reset`: the shell is fine, only this connection's copy drifted, so nothing
  is torn down and no other terminal notices.
- `ping` is answered `pong`, with a shell or without one, and reaches no shell:
  it is how a terminal finds out whether a socket that has gone quiet is still
  there. It came without a protocol of its own: a server from before it answers
  `invalid_message`, which a terminal takes as an answer all the same.
- `reset` names no canvas, deliberately: it is the recovery for a session whose
  canvases are the broken thing, so it must not travel through one. It is
  protocol-level, not app-level — no action declares it and no charter grants
  it — and it is answered by the frames it produces, not by an envelope of its
  own. Any terminal may send it, signed in or not, and each one that is acted
  on is a whole build: who somebody is, what they are granted, and the app's
  `inputs`, `phrases`, `functions` and `seeds`. Resets that arrive while one
  waits for its turn are answered by it (`reset(principal)`, under `shells`),
  so a burst costs two builds at most. Nothing limits how often: a terminal
  that sends one each time a build lands keeps one build of its shell running.
- `back` names no canvas either, and for a related reason: back is one gesture
  over the whole shell, and the terminal that sends it has no idea which canvas
  moved last — it is served trees, not stacks. The shell decides what back
  means (nova's navigation journal, SHELL_DOCS § `back()`), and it is answered
  by whatever canvases moved. Protocol-level, so a browser's back button, a
  TUI's Escape and an app's own control are one message on one wire, and an app
  authors nothing to receive it.
- `popTo` names a canvas and an instance already on its stack
  (`{ type: 'popTo', canvas, instance }`): unmount everything above it, in one
  step — a breadcrumb's jump, which several `back`s would race.
- **The close codes.** Two are exported, by `@niscorp/moss/protocol`, because
  they are the two a terminal recovers from by dropping its token:
  `CLOSE_INVALID_TOKEN = 4401` and
  `CLOSE_SIGNED_OUT = 4403`. Three more are numbers a terminal written by hand
  names itself (their constants are in `src/protocol/connection.ts` and are
  not exported):
  - `4500`: the server could not open a session for this connection (commonly
    a definition failing validation). A `session_failed` error frame, then the
    close. The frame names the failing definitions when that is the cause; of
    any other cause it says nothing, and the error is in the server's log. The
    refusal is that terminal's alone, and reconnecting later is reasonable.
  - `4503`: the server is serving as many terminals with nobody signed in as
    `runtime.anonymousShellMax` allows, and built no shell for this one. An
    `at_capacity` error frame, then the close. Not a recovery: the terminal
    keeps what it has and reconnects with its usual backoff, which grows
    for as long as it is refused (a hidden page: every 5 to 10 minutes).
  - `4426`: the two ends speak protocols the other cannot (below).
- `error` codes: `invalid_token`, `session_failed`, `at_capacity`,
  `client_too_old`, `server_too_old`, `no_shell` (the app serves no shell: it
  sends an empty `frame` once it listens, as a server with a shell sends its
  first, and answers every message with this),
  `invalid_message`
  (what was sent is not JSON, not one of the messages above, or one of them
  with a field it does not have: nothing of it is acted on), `message_failed`
  (the server threw acting on a message it could read; why is in its log, and
  the connection stays open), `seal_not_kept` (a sealed sign-in came back with
  no seal to open it).
- **Who a terminal is** is decided on the upgrade request, from a header of
  it — never from its address, which is what every proxy on the way writes
  into its log. A terminal offers the subprotocol `nisc`, and beside it its
  token when it has one: `offerToken(token | null)` returns the list to
  construct the socket with (`new WebSocket(url, offerToken(token))`), and the
  server answers `nisc`. A token in the address (`?token=`) is not read. A
  transport hands the offer over as `connection.upgrade.offered`
  (`Sec-WebSocket-Protocol`, split); one that leaves it out serves every
  terminal as nobody. `attachSocket` does it.
- **A browser on the app's own page** is who its session cookie says
  ([`sessionCookies`](#sessioncookiespage-token-options)). The cookie is read
  only when the upgrade's `Origin` is the host it was addressed to, or one
  `runtime.origins` lists. A `Host` that writes out the scheme's own port
  (`app.example.com:443` for `https://app.example.com`, `:80` for `http`)
  names the same host. (Behind a proxy that rewrites `Host` and with
  nothing listed, no page is the app's own: terminals keep their own tokens,
  as before, and moss says so once in the log.) A token such a page offers is who it is and is
  moved into the cookie by the answer to the upgrade; one that no longer
  resolves is nobody (served, not refused) and is taken back. `?key=` names
  which of the browser's sessions the terminal is — a seat; the cookie is named
  by it. `?leave=1` is a terminal that was signed out: it is nobody whatever
  its browser has, and the cookie is taken back. A transport passes what the
  request carried as `connection.upgrade` — `{ offered, origin, host, cookie }`
  — and, when it has not answered the request yet, `answer(cookies)`: moss
  calls it once who is asking is decided, with the `Set-Cookie` values to
  answer with. A transport without `answer` reads cookies and writes none.
  Beside those it passes `peer`, the address at the other end of the request's
  socket, and `headers`, the request's headers by lowercase name: what a
  function is told of the visitor is read from them ([Who is
  connecting](#who-is-connecting)). A transport that passes no `headers`
  serves every connection with `visitor: null`, and the size of what it keeps
  is bounded by its own header limit.
- **A sign-in is handed to such a page sealed.** A terminal whose browser can
  keep a session says so (`?sealed=1`; `browserEnv` does), and the answer to
  its first upgrade gives the browser a *seal*: a key in a second cookie no
  script can read — or, over https, set (`__Http-nisc.seal`; `nisc.seal` over
  plain http) — sent only with the socket's path. `session.grant(token)`
  then reaches that terminal as `{ type: 'session', sealed }` — the token,
  encrypted with the seal and good for a minute — which it offers back on its
  next upgrade (`offerToken(null, sealed)`); the browser's seal opens it there
  and the session cookie is written. Offered with another seal, altered, or
  late, it opens nothing and the terminal is nobody. A browser that sent no
  seal to open it with does not keep cookies: the terminal is told
  (`seal_not_kept`), stops asking, and is handed the next sign-in as a token.
  Any other terminal — a process, a page on another origin — is handed
  `{ type: 'session', token }`, as before.
- **Protocol version.** `PROTOCOL` is the wire protocol this server speaks and
  `PROTOCOL_MIN` the oldest it still serves. A terminal names its protocol on
  the upgrade (`?protocol=N`); one that names none speaks `1`, which is every
  terminal built before the question existed. Outside the range the connection
  is refused before anything is served: an `error` frame (`client_too_old` or
  `server_too_old`) and a `4426` close. `hello` carries `protocol`, so a
  terminal can refuse a server older than it can speak to. Bump `PROTOCOL` when
  a message changes shape; raise `PROTOCOL_MIN` only when the server stops
  speaking an old one. Both are `2` today: at `1` the token rode the address,
  and a server that went on reading it there would keep that open. `PROTOCOL`
  and `offerToken` are exported from `@niscorp/moss/protocol`, for a terminal
  written by hand; `PROTOCOL_MIN` and `CLOSE_PROTOCOL_MISMATCH` are defined in
  `src/protocol/connection.ts` and are not.
- **`?path=`** — the path the terminal is on. A path that leads to a page is
  served that page's shell, built for this connection alone and seeded with the
  path's parameters; any other path (and no path) is the app's shell. A
  signed-in terminal on a page does not build its principal's app shell.
- **`?seed=`** — the id seed of the page the terminal was drawn from (see
  [`shells.snapshot`](#the-document)). An ephemeral shell built under it mints
  the same instance ids as the page's. Ignored for a kept shell, and ignored
  unless it is 8–40 hex characters.
- Both are optional and unknown to older servers, which ignore them: `PROTOCOL`
  is unchanged.
- A canvas whose layout renders no visible content is served as an empty
  tree (`[]`), so a terminal collapses chrome on `length` alone. An
  `ActionSlot` is a boundary, not content — visibility is decided by what's
  inside it.

A terminal written by hand, with the four things it takes from this entry:

```typescript
import { CLOSE_INVALID_TOKEN, CLOSE_SIGNED_OUT, PROTOCOL, offerToken } from '@niscorp/moss/protocol';
import type { ServerMessage } from '@niscorp/moss/protocol';

const socket = new WebSocket(`wss://app.example/socket?protocol=${PROTOCOL}`, offerToken(token));
socket.addEventListener('message', (event) => {
  const message: ServerMessage = JSON.parse(String(event.data));
  if (message.type === 'render') show(message.canvas, message.tree);
});
socket.addEventListener('close', (event) => {
  // the token is nobody's, or its session ended: do not offer it again
  if (event.code === CLOSE_INVALID_TOKEN || event.code === CLOSE_SIGNED_OUT) forgetToken();
});
```

### Wire size

Two independent reductions, both optional, both invisible to an application.
Neither changes a rendered tree, and an app that sets neither behaves exactly
as it did before they existed. The reasoning and the measurements are in
DESIGN.md § What a frame costs.

#### Compression — `runtime.socketCompression`, default **on**

`permessage-deflate` (RFC 7692), negotiated by the transport below the
`Connection` seam. Nothing in moss or in an app sees it, and every browser
understands it.

```typescript
socketCompression: true                       // the default
socketCompression: false                      // off
socketCompression: { threshold: 4096 }        // passed through to `ws`
```

Roughly 3–4× on render trees. The cost is memory: about **260 KB resident per
connection** at the `ws` defaults, against about 43 KB for the shell being
served. Turn it off — or tune `zlibDeflateOptions.memLevel` / `windowBits`
through the object form — when connection count matters more than bandwidth.
An object is handed to `ws`; see its `perMessageDeflate` options. Two of them
moss fills in where the object does not:

- **`concurrencyLimit`, 100.** `ws` compresses only so many messages at one time
  for the whole process, 10 by its own default, and each takes a turn of the
  event loop: when many people arrive at once, their messages wait for one
  another and not for the processor. The first server or client of the process
  that compresses sets the limit for all of them.
- **`threshold`, 1024.** A message of fewer characters is sent as it is.

The setting is the Node transport's, and the server's socket carries it there
from the runtime: it applies under `serve`, `nisc start`, the dev plugin, and a
host that attaches `server.socket` itself.

#### Frame deltas — `runtime.shellFrameDelta`, default **off**

A changed canvas, described against the frame that connection already has:
copy runs from the old frame plus literal inserts, checksummed.

```typescript
// server
const server = await serve(app, { pool, db, session: 'sessions', shellFrameDelta: true });

// terminal — both ends have to want it
const wire = createWire({ delta: true });
```

**Both ends must opt in.** The terminal advertises `?delta=1` on the upgrade
url; the server sends deltas only if `shellFrameDelta` is on *and* the delta is
at most 60% of the whole frame. A terminal that never advertises — including
every terminal built before this existed — receives whole frames forever, from
the same shell, in the same pass. The two kinds of connection coexist.

**A canvas whose frame is over 64 KB is always sent whole.** Comparing two
frames costs the server in proportion to their size, not to what changed, and
it does that work on the thread every session shares — about 7 ms at 64 KB, a
second at 2.7 MB. So when the frame a terminal has, or the one replacing it,
is longer than 64 KB, the server does not compare them. It is not a setting.

What it buys, measured on Lyra:

| change | delta, as a share of the whole frame |
| --- | --- |
| in-place (keystroke, one row's badge) | 1–4% |
| navigation (a genuinely different tree) | ~80% — over the threshold, so sent whole |

Correctness, which matters more than the saving:

- Every `render-delta` carries `hash`, a checksum of the frame it must rebuild.
  A terminal that lands anywhere else — bad ops, missing base, a decode that
  throws — **discards the result**, keeps the tree it was already showing, and
  sends `resync`. It never renders a partially applied frame and never throws
  on the connection.
- Bases are dropped on every reconnect: attaching is served whole frames, so a
  base carried across a reconnect is one the server never assumed.
- A `reset` carries the capability across to the replacement shell.
- `src/protocol/delta.ts` is the whole implementation — `encodeDelta`, `applyDelta`,
  `frameHash`, none of them exported — with no dependency, small enough to
  read in full. A delta layer that cannot be audited is a desync you cannot
  diagnose.

## `@niscorp/moss/node`

- `serve(app, runtime & { port? }): Promise<MossServer>` — boots and listens:
  `createServer` runs inside (boot refusal included), then HTTP + the socket
  in one process. `port` defaults to 8787. **`close()`
  on the server it returns stops what `serve` started**: every connection
  (closed `1001`), then the listener, then moss's own timers and its
  connection to the database. It answers a promise that settles once the
  server's own `close()` has; the listener is told to close and is not waited
  for. `serve` hands back
  neither the listener nor the transport, so that is the one way to stop them.
- `attachSocket(httpServer, accept, path?, options?): { close }` — embed the
  socket on an existing server (raw `ws`, `noServer`, path-matched — coexists
  with vite HMR). `path` defaults to `/socket`. **A host that attaches a
  server's socket passes no options**: `server.socket` says how it is to be
  attached (`runtime.socketCompression`, `runtime.socketMaxMessageBytes`), and
  the transport reads that off it. `serve`, `nisc start` and the dev plugin
  all attach it that way. `options = { compression?, maxMessageBytes? }` is
  for a host that means otherwise, and for an accept of its own that says
  nothing; a setting named there wins, and one that is not named stays what
  the socket says. What neither says is the default: `compression` `true`,
  and `maxMessageBytes` 256 KB (`256 * 1024`), the largest message a
  connection may send, in bytes; a message over it closes that connection
  with `1009`. It is handed to `ws` as `maxPayload`, whose own default was
  100 MiB. What it answers is how
  the transport is retired: `close()` ends every connection it opened (`1001`)
  and takes no more, for a host that stops its listener while the process goes
  on.
- A frame the transport refuses — malformed, not UTF-8, over the limit — ends
  that connection (`1002`, `1007`, `1009`) and logs one line; no other
  connection is touched.

- `mountSite(server, { dist, draw, htmlAttributes?, site?, tokenKey?, waitMs?, owned? })`
  — the built terminal, served by the same process as the app (the second
  argument is `SiteConfig`). Every GET that
  nothing registered earlier answers is a file from `dist`, or a page:
  `index.html` with the caller's screen drawn into it (`renderDocument`) — the
  app's own for `/`, one of the manifest's pages for a path that leads to one.
  `index.html` itself never goes out as a file. Register the app's own routes
  first; this is the catch-all. `owned` (default: moss's own prefixes) names
  what is never a page — an unknown path under one is a 404, not a screen. So is
  a **missing file**: a name with an extension that is neither a file in `dist`
  nor a page of the manifest is answered 404 (a browser keeping a page from
  before a deploy asks for its script by the old name, and needs "gone" back,
  not a document). A page's own path may have a dot in it (`/docs/v1.2`).
  What a browser may keep of these files, and compressing what goes out, is not
  said here: `nisc start` puts both around the whole server (`@niscorp/cli`,
  "`nisc start`"). A host running its own listener over `mountSite` says them
  itself.
- `MOSS_PATHS` — the prefixes the app server answers itself: `/api`, `/catalog`,
  `/socket`, `/operator`, `/integrations`, and the two addresses under
  `/.well-known` an assistant asks how to sign in
  ([`@niscorp/moss/agents`](#niscorpmossagents)). The default `owned` here and in
  the dev plugin.

A host with a listener of its own does by hand what `serve` does:

```typescript
import { serve as listen } from '@hono/node-server';
import { MOSS_PATHS, attachSocket, mountSite } from '@niscorp/moss/node';
import type { SiteConfig } from '@niscorp/moss/node';

const site: SiteConfig = { dist: 'dist', draw };
mountSite(server, site);
const httpServer = listen({ fetch: server.fetch, port: 8787 });
const sockets = attachSocket(httpServer, server.socket);
// ...and to stop: await server.close(); sockets.close(); httpServer.close();

// is a path one the app server answers itself?
MOSS_PATHS.test('/api/vex');
```

## `@niscorp/moss/vite`

Requires the optional `vite` peer.

- `mossDev(options: MossDevOptions): Plugin` — the app server inside vite's
  dev process (serve only): no proxy and no second process. The socket is
  heard once on vite's own http server, and each upgrade is answered by the
  transport of the app that is booted then: one for each app, set as its
  runtime says (`socketCompression`, `socketMaxMessageBytes`). An upgrade that
  arrives during a boot waits for it; one that meets an app that did not boot
  is refused with `503`. `/` and any path a page answers go out as
  `index.html` through `transformIndexHtml` with the screen drawn in
  (`renderDocument`); `MOSS_PATHS` go to the app server; the rest is vite's.
  An edit under a watched path re-boots the whole app and reloads the page;
  the outgoing server answers until the new one is up, and a failed re-boot
  keeps it. What the charter does not read as written (its `shape` warnings
  in `server.charterReport()`, such as a misspelt `denny`) is shown over the
  page on vite's error overlay each time a browser connects, one line for
  each; the app runs under it. While the overlay is open, it covers the page,
  and vite turns the next live update into a full reload. An app whose
  charter has no `shape` warning never sees it. The connections of an app that is let go are closed (`1001`), so
  a terminal that is not a page connects again, to the app that is booted.
  - `options.app(load): Promise<DevApp>` — stand the app up. `load` is vite's
    `ssrLoadModule`. `DevApp = { server, close?, draw?, htmlAttributes?,
    site?, tokenKey?, signIn? }`; absent `draw`, pages go out undrawn.
    `close` is how the app is let go (default: `server.close()`).
  - `signIn(who)` enables `/dev/as/<who>`: it puts the returned token in the
    browser's session cookie and goes to `/`. `null` is nobody of that name.
    **It answers requests from this machine only**: the address at the other
    end of the request's socket is loopback (`127.0.0.0/8`, `::1`, or either
    written as an IPv4-mapped IPv6 address). Any other request is answered
    `403` with a sentence that says why, and the app is not asked. What a
    header says of where a request came from (`X-Forwarded-For`) decides
    nothing; behind a proxy on the same machine every request is the proxy's,
    and is this machine's. A tunnel (ngrok, cloudflared, a dev tunnel) is such
    a proxy: anybody who has its address signs in as anybody. When
    `X-Forwarded-For`, `X-Real-IP` or `Forwarded: for=` names an address other
    than this machine, the sign-in is answered (`302`, with the session) and
    the dev log says so. A proxy that names no address (`Forwarded:
    for=unknown`, or a hidden name such as `for=_hidden`) gets the same line in
    the log; nothing is refused for it.
  - `signInFromNetwork?: boolean` (default `false`) answers the sign-in to
    every device that can reach the dev server, for trying a signed-in screen
    on a phone. It hands out a session for whoever the address names: with it
    on and vite listening on a network (`--host`), anybody on that network
    signs in as anybody. Turn it on for as long as the phone needs it, on a
    network you trust, and not while browsing elsewhere.
  - `watch?: RegExp` (default: `src/app`, `src/server`, `src/db`, `src/ui` and
    the nisc config), `index?` (default `index.html`), `owned?` (default
    `MOSS_PATHS`), `label?` (default `moss`). `index` is the page template,
    relative to vite's root, and `label` the name in vite's log. `owned` is
    the paths that go to the app server, and a path it does not match is
    vite's. It takes the place of `MOSS_PATHS`: an app with a route of its
    own under another prefix names moss's prefixes and its own there.

```typescript
import { mintDevToken } from '@niscorp/moss';
import type { MossServer } from '@niscorp/moss';
import { mossDev } from '@niscorp/moss/vite';
import type { DevApp, MossDevOptions } from '@niscorp/moss/vite';

const app: MossDevOptions['app'] = async (load): Promise<DevApp> => {
  const { boot } = await load('/src/server/boot.ts');
  if (typeof boot !== 'function') throw new Error('src/server/boot.ts exports no boot');
  const server: MossServer = await boot();
  return { server, signIn: (who) => mintDevToken(who) };
};

export const plugins = [mossDev({ app })];
```

## `@niscorp/moss/integrations`

An integration is a separate service registered with the deployment, whose
actions join the manifest once an operator approves them. It is a feature: an
app that wants integrations creates it and names it in `features`.

```typescript
import { z } from 'zod';
import { createIntegrations } from '@niscorp/moss/integrations';

// What this app lets a bundle say beyond nisc's own fields.
const Listing = z.object({ title: z.string(), placedUnder: z.string().optional() }).strict();

const integrations = createIntegrations({
  integrationActor: (integration, actsFor) => `ig_${integration}@${actsFor}`,
  extension: {
    schema: Listing,
    check: (listing) => (listing.placedUnder === undefined || listing.placedUnder === 'hub.people' ? [] : [`placedUnder: "${listing.placedUnder}" is not a hub of this app`]),
    contract: { title: 'the store tile’s title', placedUnder: ['hub.people'] },
  },
});
const app = defineApp({ charter, actions, features: [integrations] });
const server = await createServer(app, runtime);

const registered = await integrations.listIntegrations();
const titles = registered.map((integration) => integration.extension?.title);
```

**A bundle** is what an integration publishes at `<url>/bundle`. Five fields
are nisc's own, and moss reads them; a sixth is the host app's.

| Field | What |
|---|---|
| `integration` | its id |
| `grants` | `{ actions, data }`: what it asks to be allowed. The operator's approval grants it |
| `grammar` | the grammar stamps its documents are written at (optional) |
| `actions` | its action definitions, by id |
| `phrasebook` | its phrases, by language (`de`, never `de-AT`) |
| `extension` | whatever the host app's own vocabulary is (optional). Moss does not read inside it |

The schema is strict. Any other top-level key refuses the bundle: `"meta" is
not a field of a bundle. What belongs to the host app’s own vocabulary goes
under `extension`.` A store listing, where a screen is placed, a setting a
person may change, a capability, a document a person edits: each is one app's
vocabulary, and the app that has it defines it.

#### `createIntegrations(config?: IntegrationsConfig<Extension>): Integrations<Extension>`

`IntegrationsConfig`, every field optional:

- `integrationActor(integration, actsFor): string | null | Promise<string | null>`
  — the principal a call made with an integration's key acts as; `actsFor` is
  the request's `x-nisc-acts-for`. `null`, or absent, refuses (`403`).
- `extension: ExtensionConfig<Extension>` — the app's own vocabulary for a
  bundle. Absent, a bundle that carries an `extension` is refused. Its four
  members:
  - `schema: z.ZodType<Extension>` — what a bundle's `extension` may be. It
    reads whatever the bundle carries there, a bundle that carries nothing
    included: a schema that takes `undefined` (`.optional()`, `.prefault({})`)
    makes the extension optional. Each place it does not read is a reason
    under `extension`. It also reads back what was stored, so it takes what it
    answers.
  - `check(extension, bundle): string[]` — the reasons the app refuses an
    extension the schema read, each a sentence. They are reported with moss's
    own, and any one refuses the bundle.
  - `prepare(extension, bundle): Extension | Promise<Extension>` — run once
    for an import that passed every check, before the row is written: what it
    answers is what is stored. For what must not depend on the vendor's
    service being reachable later (an image copied to the app's own store).
    Throwing refuses the bundle whole. Not called for an extension that reads
    as `undefined`.
  - `contract: unknown` — what the app tells vendors about its vocabulary: a
    plain value, served with the contract as it is.

  `check` and `prepare` are handed, as `bundle` (`ExtensionContext`), what moss
  knows of the bundle: `integration` (its id), `url` (where its service
  lives), `actions` (its action definitions, each already checked against its
  namespace, its endpoints and the kit), `fingerprints` (the ones the app
  serves), and `layoutMisfits(layout)` (each place a layout does not fit the
  app's kit, for a vocabulary that lets a bundle carry one).
- `signingSeed: string` — a fixed seed for the keypair assertions are signed
  with: 32 bytes, as base64 (`node -e
  "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`).
  With none, a keypair is made when the feature starts and kept nowhere, so
  each boot and each process has its own. Give one where an integration's
  service keeps the public half in its environment, or where a deployment
  runs more than one process: the same seed is the same key everywhere. It is
  this feature's setting and no other feature is handed it. One that decodes
  to fewer than 32 bytes refuses the boot.
- `outboundTimeoutMs: number` — how long a call out to an integration's
  service may take, its answer and its body together. Default `30000`, nova's
  default wait for an endpoint's reply. A whole number of milliseconds from 1
  to 2^31 − 1: anything else, `Infinity` included, throws where
  `createIntegrations` is called. It bounds every call: a screen's
  through the proxy, a vendor's webhook, `callIntegration`, the bundle fetched
  at registration, and the operator's probe. A call that is given up on reads
  as a service that is unreachable: `502` from the proxy, the webhook and a
  registration whose bundle did not arrive; `callIntegration` rejects; the
  probe answers `status: 0`. The shorter of this and an action's own
  `timeoutMs` ends a call, so an integration whose endpoint is slow by nature
  needs this raised as well; an answer that streams for longer than this is
  cut.
- `maxRequestBytes: number` — the largest body a webhook, or a call through the
  proxy, may send on to an integration. Default 50 MiB; `Infinity` is no
  limit. A larger one is answered `413` and is not forwarded. Anything but a
  whole number above 0, or `Infinity`, throws where `createIntegrations` is
  called.

An integration's id is lower-case letters, digits and hyphens, starting with a
letter: it is a segment of every path the integration is served under and a
part of every action it ships. A registration under any other id is a `400`,
and a bundle that calls itself anything else is refused at intake.

`Integrations` is a feature that also carries the calls an app makes. They
work once a server has started the feature, and reject with a sentence before
that:

- `listIntegrations(): Promise<RegisteredIntegration<Extension>[]>` — every
  registered integration, in the order of the ids: `{ id, status, url,
  extension }`. `status` is `'pending'` or `'approved'`; `extension` is what
  the row stores, read by the app's schema and so typed by it (`undefined`: the
  bundle carried none, the app supplied no schema, or the schema no longer
  reads what was stored, which is logged with the integration's id). An app
  builds its placements, its listing and anything else from this.
- `callIntegration(id, path, { principal, method?, body?, scope? }):
  Promise<Response>` — call an installed integration when
  nobody is driving; throws unless it is approved and installed for the
  principal's tenant. It is not checked against the integration's reach: an app calls
  an endpoint its own vocabulary names (a preview, a page it mounts on a route
  of its own) with this. `principal` is who the call is made for, and who the
  assertion names. `method` defaults to `POST`; `body` is sent as JSON;
  `scope` is merged over the principal's scope values in the assertion. What
  the integration answers comes back whatever its status: only a refusal and
  a service that cannot be reached throw. So a call that must still reach an
  integration that is being uninstalled (an erase) is made before the
  uninstall.
- `integrationByKey(key): Promise<string | undefined>` — the approved
  integration a presented key belongs to.
- `integrationOfAction(actionId): string | undefined` — which integration an
  `ext.<audience>.<integration>.<name>` action belongs to. It reads nothing,
  and answers before a server has started the feature.

Which integrations are live for a principal is `installed` on the record the
app's `identity.resolve` answers; absent, every approved integration is live
for everybody, and an empty list is none.
The rule that reads it is this feature's (an
`ext.<audience>.<integration>.<name>` action is there for somebody only where
that integration is in their list), and it is laid when the feature starts:
an app that names no feature has no such rule, and has an `ext.…` action
of its own wherever the charter grants it.

What the feature serves once it is started:

| Path | What |
|---|---|
| `/api/integrations/*` | `GET contract` (`?id=`, `?format=md`), `GET verify-key` |
| `/integrations/:id/*` | the proxy to an approved integration, as the signed-in caller; plus `hook/*`, which takes no session |
| `/operator/integrations` | list, register (`POST`), `:id/approve`, `:id/probe`, `DELETE :id` — keyed by `x-operator-key`, so only when `runtime.operatorKey` is set |

A bearer token with the `ik_` prefix is an integration key: it is resolved to
the integration it was issued to and, through `integrationActor`, to a
principal (`401` unknown key, `403` no actor). No two integrations have the
hash of one key (a unique index on `integrations.key_hash`).

**What intake checks a bundle against**, before any of it is kept. It is upgraded by
its grammar stamps and read by the bundle's schema. Each action is named
`ext.<audience>.<integration>.<name>` under the integration's own id; each of
its endpoints is a fingerprint the app serves, called on one of the app's vex
routes (`/api/vex`, `/api/<resource>/vex`), or a URL under
`/integrations/<id>/` (and not under `hook/`, the door that asks for no
session), and none is `fn:`. The path of that URL, up to its `?`, is written
as it resolves, because the path a URL parser reads is the one that is
routed: a `..`, `.`, `%2e` or `\` that would move it is refused, and so is a
`{{…}}` template, which is filled in when the endpoint is called; one in the
query is taken. Its layout composes what the app's kit has; and no
chain of its steps, laid over the app's own actions, runs for ever. Then
`extension` is read by the app's schema and checked by the app's `check`. Every
reason, moss's and the app's, is reported together, and any one refuses the
bundle whole: the last good import keeps serving.

**What the routes do, in order.**

- *Register* (`POST /operator/integrations`, `{ id, url }`) fetches the
  bundle, runs intake, runs the app's `prepare`, and for an integration that
  is already approved asks whether the app could be served with the new
  actions. Then the bundle lands in one transaction: the integration's row,
  its actions in place of the ones it shipped before, and the hash of its key
  on the import a key is issued with. It lands whole, or the import before it
  is still there, whole. The answer carries `key` once, on the registration
  whose key the row stores: the hash is written where the row has none, so of
  two registrations of one new integration in the same moment one is answered
  the key and the other is answered as a later import is, with none.
- *Approve* (`POST /operator/integrations/:id/approve`) reads what the
  integration shipped, asks whether the app could be served with it, and only
  then writes the approval. Refused, it answers `422` with the reason and
  nothing is written. Written, its actions are read from the rows and handed
  to the running app; if the app does not take them all the same (something
  else changed what it consists of in between), the approval is taken back:
  the row is pending again with the reason in `lastError`, and the answer is
  the same `422`.
- *The list* (`GET /operator/integrations`) answers each integration as `{ id,
  url, status, requestedActions, requestedData, approvedData, extension,
  lastImportAt, lastError, actionCount }`. `extension` is the stored value,
  as it is (`null`: none).
- *The contract* (`GET /api/integrations/contract`) carries the kit's
  components with their props, the audiences the charter drew an `ext.` fence
  for, the namespace, the key assertions are verified with, and, under
  `fingerprints`, the reads and writes the caller's own policy lets them
  replay: an integration asking with its key reads what its actor's rung
  reaches, and nobody signed in reads what `public` reaches. Under `extension`
  it carries the app's `extension.contract`, as the app handed it over; the
  key is absent when the app handed none.
- *The proxy* (`/integrations/:id/*`) forwards a signed-in caller's call to an
  approved integration that is installed for them, with an assertion that
  says who they are. It forwards the paths the integration's actions declare
  as endpoints, each for whoever is granted an action that declares it, and
  answers `404` for any other path.
- *A webhook* (`POST /integrations/:id/hook/*`) takes no session and no
  assertion is minted for it: the body goes on to the integration's service
  byte for byte, and the integration checks the vendor's signature itself.
  The vendor's headers go with it, signature headers and `content-type`
  among them, but not the credentials a browser or a proxy adds:
  `authorization`, `cookie`, `proxy-authorization` and moss's
  `x-operator-key` stay behind, and so does `host`. Any web page can send a
  signed-in visitor's browser to the hook, so what it carries of the app's
  session must not leave. The headers that
  frame one connection (`transfer-encoding`, `keep-alive`, `expect`,
  `upgrade`) stay behind too: the request to the service is framed anew from
  the body that arrived. A request that asks to upgrade its connection
  (`Connection: upgrade` with `Upgrade`) is a socket upgrade, which the door
  never sees. One that carries `Connection: upgrade` without `Upgrade` is
  answered `502`: Node's fetch refuses to send that header. An integration
  that is unknown or not approved answers `404`. **The door has a limit, and
  it is a limit per process**: 240 calls a minute for each integration,
  counted in the memory of the process that takes them, in windows of a minute
  that start at a window's first call. Past it the answer is `429`
  `{ message: 'Too many.' }` and nothing is forwarded. With several processes
  behind one address a vendor is let through up
  to that many times 240 a minute, however the balancer splits its calls, and
  a process that restarts counts from nothing. It is not a ceiling for the
  deployment, and neither number is a setting: a deployment that needs one
  ceiling across its processes sets it where they meet, at its proxy.
- *How an answer is served.* What the integration's service answers, through
  the proxy or a webhook, goes back with its status, its body and its
  `content-type`, plus `x-content-type-options: nosniff` and
  `content-security-policy: sandbox allow-scripts allow-forms allow-popups
  allow-popups-to-escape-sandbox allow-modals allow-downloads
  allow-top-navigation`. A page a browser lands on (an OAuth `form_post`
  callback, a SAML POST) still runs its script, submits its forms and moves
  the window on, but as a page with no origin, never the app's own: it cannot
  read the app's cookies or browser storage, a socket it opens is refused,
  and a form it posts into the app carries no session cookie. A `fetch` that
  reads the answer is not affected by either header.

**A vendor's own page inside the app** is the app's to mount. Moss frames
none: an app that wants one serves a route of its own (`routes(server)` in
`nisc.config.ts`), decides there who may open it, and fetches the page from the
integration's service with `callIntegration`, which signs the call as the
person looking.

**Its tables.** `integrations` and `integration_actions` are part of
`MOSS_SEQUENCE` (`@niscorp/moss`), and the feature names both as its own. They
are tables like any other in the charter's `data` universe: a role granted a
data wildcard denies them (`integrations.*`, `integration_actions.*`). An
app's own vex entry reads `integrations.extension` as it reads any column.

| Column of `integrations` | What |
|---|---|
| `id`, `url`, `status` | which it is, where its service lives, `pending` or `approved` |
| `key_hash` | the hash of the key it was issued; never the key |
| `requested_actions`, `requested_data`, `approved_data` | what it asked to be allowed, and what the approval granted |
| `reach` | every path the proxy forwards, with the actions that declare it |
| `phrasebook` | its phrases, by language |
| `extension` | what its bundle said in the app's own vocabulary, as the app's `prepare` answered it |
| `last_import_at`, `last_error` | when the last good import landed, and why the last one did not |

`integration_actions` has one row for each action: `integration_id`,
`action_id`, `definition`, and `grammar`, the stamps the definition is written
at.

The feature reads and writes them through vex, with entries of its own that no
route serves (see [Features](#features)); it contains no SQL. Landing a bundle is
a batch, so `runtime.db` has to have `transaction`, as it does for any batch an
app writes.

The configuration, built apart from the call:

```typescript
import { z } from 'zod';
import { createIntegrations } from '@niscorp/moss/integrations';
import type { ExtensionConfig, Integrations, IntegrationsConfig, RegisteredIntegration } from '@niscorp/moss/integrations';

const Listing = z.object({ title: z.string(), press: z.array(z.string()).default([]) }).strict();
type Listing = z.infer<typeof Listing>;

const extension: ExtensionConfig<Listing> = {
  schema: Listing,
  // A press image is a path of the integration's own.
  check: (listing, bundle) => listing.press.filter((path) => !path.startsWith(`/integrations/${bundle.integration}/`)).map((path) => `press "${path}": not under this integration's own prefix`),
  // Copied once, at import: the listing never depends on the vendor's service again.
  prepare: async (listing, bundle) => ({ ...listing, press: await Promise.all(listing.press.map((path) => copyToOwnStore(bundle.url, path))) }),
};
const config: IntegrationsConfig<Listing> = { extension, signingSeed: process.env['SIGNING_SEED'] };
const integrations: Integrations<Listing> = createIntegrations(config);
const approved = async (): Promise<RegisteredIntegration<Listing>[]> => (await integrations.listIntegrations()).filter((integration) => integration.status === 'approved');
```

#### `createAssertionSigner(seed?)`

`{ verifyKey, mint(claims, ttlMs?) }` — the ed25519 assertion the feature signs
every call to an integration with, for a check or a service in the same
workspace that wants to mint or keep one. An integration verifies it against
`GET /api/integrations/verify-key`.

`seed` is 32 bytes as base64, and makes the same keypair wherever it is given:
it is what the feature is given as `signingSeed`. With no seed (absent, or
the empty string) a keypair is generated and kept nowhere. **A seed that is
given and decodes to fewer than 32 bytes throws**, when the signer is made,
which for a server is while it boots: `moss: the signing seed decodes to 13
bytes, and a signing key is 32. …` The sentence says the length and never the
seed. It used to be dropped without a word and a random key made in its place.
A seed longer than 32 bytes is its first 32.

```typescript
import { createAssertionSigner } from '@niscorp/moss/integrations';

// a check of an integration's own service: it is given the public half, and
// is then called with what a deployment would have signed
const signer = createAssertionSigner();
process.env['VERIFY_KEY'] = signer.verifyKey;
const assertion = signer.mint({ integration: 'belts', principal: 'usr_ada', scope: { studioId: 'st_north' } });
```

## `@niscorp/moss/tide`

A committed write, minted into [tide](../tide/README.md) as a fact. A feature:
an app that runs tide creates it and names it in `features`. It is what moss
keeps of hosting tide; the store and the driver are tide's own.

```typescript
import { createTideFacts } from '@niscorp/moss/tide';

const app = defineApp({ charter, actions, features: [createTideFacts({ tide: () => driver, identity, chain })] });
```

- `createTideFacts(config: TideFactsConfig)` — the feature an app names in
  `features`. The server starts it; it hears each committed write, and keeps no
  table.
- `TideFactsConfig` — `{ tide: () => Pick<Tide, 'ingest'> | undefined;
  identity: (scope) => string | undefined; chain?: (scope, hints) => hints |
  undefined }`. What each is asked, and when, is under
  [Reacting to writes](#reacting-to-writes). `ingest` is the one verb the
  feature calls: a `Tide` and a `TideDriver` each have it.

`@niscorp/tide` is an optional peer of moss, and this entry is the only one
that names it, as a type: an app that imports this entry has tide installed.

```typescript
import { createTideFacts } from '@niscorp/moss/tide';
import type { TideFactsConfig } from '@niscorp/moss/tide';

const facts: TideFactsConfig = {
  tide: () => driver,
  identity: (scope) => (typeof scope['studioId'] === 'string' ? `automation@${scope['studioId']}` : undefined),
};
const app = defineApp({ charter, actions, features: [createTideFacts(facts)] });
```

## `@niscorp/moss/agents`

A person's own AI assistant (Claude, ChatGPT, any MCP client), connected to the
app: it opens the app's editors, fills them in and presses their buttons, as a
terminal does, with roles of its own.

### Turning it on

Four things: the feature, a role for the assistant, a page that asks the person,
and the tables. This is a whole app's worth of it.

```typescript
import { createAgents } from '@niscorp/moss/agents';

export const agents = createAgents({
  name: 'Studio',
  about: 'A dance studio: its classes and its plans. Prices are in euros.',
  roles: (person) => (person.includes('owner') ? ['assistant'] : []),
  connect: { url: 'https://app.example.com', page: (request) => `/connect/${request}` },
});

const charter = {
  public: { actions: ['signin.form'], functions: ['signin.*'] },
  owner: {
    actions: ['plan.edit', 'plan.pay', 'assistant.connect'],
    // What the page below and a list of the connected ones call.
    functions: ['agents.*'],
    data: ['plans.*'],
  },
  // What an assistant reaches. It extends no person's role, so what that role gains later is not the assistant's.
  assistant: { actions: ['plan.edit'], data: ['plans.read', 'plans.write.insert', 'plans.write.update'] },
};

const app = defineApp({
  charter,
  wearable: [['public'], ['owner'], ['assistant']], // every set `roles` can answer is one of them
  features: [agents],
  functions: (session) => [...agents.functions(session), ...others(session)],
  pages: {
    connect: {
      path: '/connect/:request',
      params: 'ask', // the page's `request` is the action's
      // An owner is asked; whoever is not signed in signs in, on this page, and is asked then.
      canvases: [{ id: 'ask', initial: ['assistant.connect', 'signin.form'] }],
      layout: { component: 'CanvasSlot', props: { canvasId: 'ask' } },
    },
  },
  actions, // …
});
```

The page's action says who asks and what it could do, and sends the answer:

```typescript
export const connectAction: ActionDefinition = {
  id: 'assistant.connect',
  title: 'Connect an assistant',
  input: z.toJSONSchema(z.object({ request: z.string().describe('What the assistant asked, from the address.') })),
  data: { request: '', asks: { name: '', host: '', goesTo: '', local: false }, answer: { to: '' }, error: '' },
  layout: {
    component: 'Card',
    children: [
      { component: 'Text', children: 'Connect {{$.asks.name}}?' },
      { component: 'Text', children: 'The answer goes to {{$.asks.goesTo}}.' },
      { component: 'Text', children: 'It can change plans, at once. What it reads goes to the company behind it.' },
      { component: 'Button', ref: 'refuse', props: { label: 'Don’t connect' } },
      { component: 'Button', ref: 'allow', props: { label: 'Connect' } },
      { component: 'Text', children: '{{$.error}}' },
      { component: 'Leave', props: { to: '$.answer.to' } },
    ],
  },
  endpoints: {
    asks: { fn: 'agents.request', target: 'asks' },
    allow: { fn: 'agents.allow', target: 'answer' },
    refuse: { fn: 'agents.refuse', target: 'answer' },
  },
  lifecycle: { mount: [{ call: 'asks', onError: [{ set: 'error', value: '{{@error.message}}' }] }] },
  triggers: [
    { event: 'ui:click', ref: 'allow', do: [{ call: 'allow', onError: [{ set: 'error', value: '{{@error.message}}' }] }] },
    { event: 'ui:click', ref: 'refuse', do: [{ call: 'refuse', onError: [{ set: 'error', value: '{{@error.message}}' }] }] },
  ],
};
```

- **`Leave` is a component of the app's kit**: no step of nova's leaves the app. When `to` is not empty it does
  `window.location.assign(to)`, once, in an effect, and draws a link to it as well: a browser may ask before it opens an
  app (`claude://…`), and the page stays where it is then.
- **Say what is true on that page**: which of its changes are live at once, what it reads, and that what it reads is sent
  to the company behind the assistant. Show `goesTo`, and `host`, the site that vouches for it: a client says its own name.
  Where `local` is true the answer goes to a program on the person's computer, and any program there can say it is that one.
- **The tables**: name the feature in the app `nisc migrate` is given, and run it before the new version is deployed.
- **The address a person gives their assistant** is `https://app.example.com/api/agents/mcp` (`AGENTS_PATH`): in Claude or
  ChatGPT, a custom connector. It is asked to sign in, and sends the person to the page.
- **In front of it**, a proxy passes on `/api/agents/*`, `/.well-known/oauth-protected-resource/api/agents/mcp` and
  `/.well-known/oauth-authorization-server/api/agents`, with the `Authorization` header, and keeps no answer of theirs.
  Assistants call from their companies' servers: bot protection must let them through. Only the origin of `connect.url`
  is used.
- **Trying it on your own machine**: `await agents.connect({ person, name: 'Trying', options: [] })` answers a key, once a
  server has started; a client sends it as `Authorization: Bearer ag_…`. The Claude app opens a page to sign in on https
  only, so signing in cannot be tried on `http://localhost` with it.

### What it reaches

**What its roles are granted in the charter, and nothing else.** Its
editors are the actions they are granted, each offered with its `title`, its
`description` and its `input`. What a button may call is their `functions`, what a
read or a write reaches is their `data`. It reads and writes as the person it
acts for: `userId`, what the app's `scope` answers and `session.principal` are
theirs, and `session.actor` is set to the agent's own principal (`agent:…`). To a route of
the app's own (Hono's `c.get('principal')`) it is that principal, and not the person.

An agent's shell is its own: the person's screens do not move, it draws what the app
ships and not what the person saved, and `shells.list()` leaves it out. It is built as any
shell is, so `onSession`, `seeds`, `inputs` and a canvas's `initial` run for it with
the person as `principal`: code there that marks somebody as present asks for `session.actor` first.

What the roles or the scope of an agent become counts from its next step, also in a call that is running: what was open
in the old ones is closed, and the answer says so. So what `identity.resolve` answers in `scope` should not move by itself:
a counter there closes the editor each time it is read again. One whose person has no role for it any more is refused (`403`).

- `name`, and `about` (optional): what a client is told the app is.
- `roles(person, options)`: the roles the agent has, given the ones the person has now and
  the `options` they let it. An empty list: that person may connect none.
- `options` (optional): names of the app's own for what a person may let an agent besides (`['people']`).
  Each is off until the person says so, for one connection, and can be changed at any time; `roles` turns it into a
  role. One that is not named here is refused. The person undoing a change themselves has them all.
- `connect` (optional): `url`, the address people open the app at (https anywhere but
  on localhost, `.localhost` and `.test`), and `page(request)`, the path of the app's page that asks the
  person. It is one of the app's `pages`, or the server does not start; it is never drawn in a frame. Left out, an agent connects with a key alone.
- `open` (optional): the canvas an editor is opened on and the fragments around
  it. Left out: the shell's first canvas, and none.
- `reads` (optional): the reads the agent may ask, by fingerprint. Left out:
  every one its roles may. An editor asks what it needs either way, so a role can
  be granted a table for an editor's list and the agent still cannot ask for its
  rows. One the app does not serve refuses the boot.
- `hiddenProps` (optional): names of props that only say how a component looks
  (a tone, an icon), left out of what an agent is shown.
- `pressOf(control, value)` (optional): `{ ref, payload? }`, what a press sends,
  for a kit whose component sends another than its ref and its `value`.
- `pictureOf(path, person, roles)` (optional): `{ type, data }`, the bytes of a picture the
  app's screens show at a path of its own. With it, the agent can look at
  pictures that are on its screen (JPEG, PNG, WebP or GIF, up to 2 MB). Answer nothing the person may not see, nor
  what the agent may not: `roles` are its own, and a screen can show an address it has no right to.
- `uploads` (optional): the kinds of file an agent may send, by a name of the app's own. See "Files it sends".
- `asks` (optional): functions its editors call that change nothing. A press or a fill that runs any other function is
  kept as a change.
- `undo` (optional), by the editor: `made: { id, input, press, editor? }`, how a new thing is
  taken away (`id`, a path in the editor's data where its id is once saved; `input`, the key the
  editor, or `editor`, is opened with; `press`, the labels pressed in turn), and `press`, the labels
  pressed to take a press back (`{ Archive: ['Restore'] }`).

### What `Agents` carries

Once a server has started it: `connect({ person, name, key?, options? })`
answers `{ id, key }`, a key that does not run out (shown once), for a script or a
development machine; `revoke(id)`; `list(person)`, a `ConnectedAgent` for each (`{ id, person, name, host, options,
connectedAt, lastUsedAt }`); `forget(person)`, which deletes everything of a person's agents
(call it where the app deletes a person); and `functions(session)`, for the app's own screens.

**`agents.functions(session)`** answers eight functions. The app grants them in its charter to whoever may connect an
agent. They act for the person signed in and refuse an agent of theirs.

| Function | Send | Answers |
|---|---|---|
| `agents.request` | `{ request }` | `{ name, host, goesTo, local }`: what it calls itself, the site that vouches for it (empty: none), where the answer goes, and whether that is a program on the person's computer |
| `agents.allow` | `{ request, options? }` | `{ to }`: where the browser goes on to |
| `agents.refuse` | `{ request }` | `{ to }`, the same; empty where an app of the person's computer asked: it is not opened, and the browser stays |
| `agents.options` | `{ connection, options }`: all it is let, from now on | `{ set }` |
| `agents.connections` | | `{ id, name, host, options, connectedAt, lastUsedAt }` for each |
| `agents.disconnect` | `{ connection }` | `{ ended }` |
| `agents.changes` | | an `AgentChange` for each, the newest 100 first |
| `agents.undo` | `{ change }` | the change, undone |

An `AgentChange` is `{ id, agent, editor, title, thing, pressed, isNew, fields, at, undoes, undone, stays }`: the agent's
name (empty where the person undid something themselves), the editor's id and title (of a file it sent: `upload:<kind>`), the first line of text in it (as a
rule, the thing's name), the button (empty for a choice that took effect at once), whether it was something new, `fields`
as `{ label, before, after }` (a choice by its words), the change it undoes, whether it was undone, and `stays`: why it cannot be undone, in words,
or null.

### Signing in

OAuth 2.1 as MCP asks for it: a code with PKCE (`S256`), for a client known by its metadata
document (its id is an https address, read from a public address only) or registered (`/api/agents/register`, which keeps nothing).
It is answered at an https address or at localhost, as it registered it; or, which MCP does not foresee and the Claude app
asks for, at an app's own scheme: one that is a maker's name turned round (`com.example.app:`), or `chatgpt:`, `claude:`, `codex:`,
`cursor:`, `raycast:`, `vscode:`, `vscode-insiders:`, `windsurf:` and `zed:`. A code lasts five minutes and is used once.
An access token lasts an hour. A refresh token lasts 90 days and is replaced
each time it is used; one used again more than a minute after it was replaced ends the connection. Within that minute it is answered
again, as two programs of one client can refresh at once, and each answer stands by itself: a token stolen and used in
that minute is not noticed. A code used a second time is refused, and what it was exchanged for stands. Every one is kept as its hash.
A connection stands until it is disconnected or not used for 90 days: signing out of the app does not end it.

**The address** is `POST /api/agents/mcp`. It speaks MCP over Streamable HTTP with
JSON answers and no session: `2026-07-28`, and the revisions with a handshake back to
`2025-03-26`. A token opens this address and no other: `/api/vex` replays a
write by its name, past every editor. A page of another site cannot call it. There is no limit on how often it is called:
put one in front where strangers reach the app.

### The tools

`list_editors`, `list_reads`, `read`, `screen`, `open`, `look` and `changes`
change nothing and say so (`readOnlyHint`); `fill`, `press` and `undo` may, and so may `send_file` and `file_sent`, which are
there only with `uploads`.

**A screen** is answered as lines of text, each control with a number, under a name (`Screen 3fa9c1`). `fill` and
`press` say the name with the numbers. One that is not the screen last shown does nothing: of two calls sent at once, the
second is shown the new screen instead. So is a row of a list that moved under it, and a button, once what was filled in was
changed on the screen by somebody else. A control that is off, a value that is
none of its choices or longer than its `maxLength`, and a control that has left the
screen are refused, as the screen would refuse a person. A text of more than 20,000 characters is shown cut and cannot be
changed. What is in a control with `type: 'password'` is never shown, and never kept.

**What a press did** is said from what was written: done; refused; that there was nothing to change; not known, where no
answer came in time; or not done yet, after 20 seconds. What finishes later than that is kept as a change when it does.
A press that opens an action the agent is not granted says so.

A component is read by its props: `label` or `title` names it, `options` are its choices, `on` or
`checked` is a switch. One that holds several controls in one prop is shown and
cannot be used.

### Files it sends

An agent sends no file until the app names what it takes. A file never passes through a call: the app hands out an address
for each, the agent sends the file there itself, and the app looks at what came.

```typescript
import type { UploadKind } from '@niscorp/moss/agents';

const photo: UploadKind = {
  title: 'Photo', // what the list of changes calls it
  description: 'A photo for the library, JPEG or PNG, up to 15 MB.', // told to the agent
  begin: async (file, by) => {
    if (!by.roles.includes('assistant')) throw new Error('Your connection may not add photos.');
    const type = ['image/jpeg', 'image/png'].find((one) => one === file.type);
    if (type === undefined) throw new Error('It is no JPEG or PNG.');
    if (file.size > 15 * 1024 * 1024) throw new Error('It is larger than 15 MB.');
    const { id, url } = await incoming.open('photo', { ...file, type }, by.person);
    return { id, url, headers: { 'Content-Type': type }, until: inAnHour() };
  },
  finish: async (id, by) => {
    if (!by.roles.includes('assistant')) throw new Error('Your connection may not add photos.');
    const { photoId, name } = await incoming.take('photo', id, by.person);
    return { thing: name, answer: `It is in the library as ${photoId}.` };
  },
};

createAgents({ name, roles, uploads: { photo } });
```

- With it the agent has two more tools: `send_file` (a kind, and the name, type and size of up to 60 files), which answers a
  command for each, and `file_sent`, once it has sent them.
- `begin(file, by)` answers `{ id, url, method?, headers?, until }`: where this one file goes, a `PUT` where `method` is left out. `id` is a
  new one for each file. `url` is a whole address that does not end in a slash: https, or http on this machine (localhost, or a name
  that ends in `.localhost` or `.test`). What it throws is told to the agent, in those words, and the other files go on. `file` is what the agent says of it and is not to be believed; its
  `name` is no path.
- `finish(id, by)` answers `{ thing, answer }`: the name of what it became, and what the agent is told, with the id its editors
  take. It checks that the upload is this person's and was begun as this kind, and the file itself: its size, and its type by what is in it. An
  agent that heard no answer asks again: answer the same, and take it once. It is one change however often it is asked.
- `by` is `{ person, agent, roles }`, `roles` being the agent's own, read again for each file. A connection that ended in the middle
  of a call has nothing more begun or finished. Every agent is told every kind: **the app refuses in `begin`
  and in `finish` who may not**.
- The address carries its own right to send, as the agent sends no key there. Make it good for one file, of that size, and for
  a short time. It can be a storage's signed address or a route of the app's own.
- What was sent and never finished is the app's to delete. An upload is in the list of changes, its `editor` being `upload:` and the kind, and is not
  undone from there.
- A call begins nothing more after 30 seconds, or once its answer is long, and ends where the app takes more
  than 20 seconds over one; the agent is told what is left. What is begun goes on, so `finish` can be asked for a file again while it is still at it.
- Which assistants can send: ones that run commands on a machine that may reach the address. One that only chats cannot.

### What it changed, and undoing it

**Kept for 180 days**: the editor, the name of the thing, what it was opened with, what the agent
changed in it, before and after, and what was pressed. Not what somebody else changed meanwhile. It is what vex wrote for
the press, a function not named in `asks`, or a route of the app's called with anything but `GET`. Rows an editor writes as
it opens are kept too, though `open` is said to change nothing: give an agent none that does. A function it calls then is
taken to answer. An agent is told of its own changes, and the
person of all their agents'. Values are kept as they were typed: they are personal data where the editor's are.

**Undo** opens the same editor, checks that each field is as the agent left it, fills in what was there before, checks that
the editor has it all, and presses the same button. A new thing is taken away only where the fields its
editor has by the same names are as they were left. It is refused, in words, where a field is not as it was left, and where the editor cannot say what it
was: something new with no `made`, a press with no way back, something chosen on a page of its own, a row of a list, or
what was asked first in another action.

### Several processes

The connections, the tokens and the changes are rows, and any process answers for them. **The editor that is open is not**: it is in
the memory of the process that opened it, as every shell is. A `fill` or a `press` that reaches another process does nothing
and says so, and the assistant opens the editor again. Where the app runs in more than one process, send the calls of one
assistant to the same one: route `/api/agents/mcp` by its `Authorization` header (a client keeps no cookie), or run one process
for that path.

### Its tables, and taking it out again

`moss_agent_connections`, `moss_agent_tokens`, `moss_agent_codes` and `moss_agent_changes` are a sequence of its own,
`nisc.moss.agents`, in an app that names the feature. They are in the
charter's `data` universe: a role granted a data wildcard denies them (`moss_agent_*.*`).

Once `nisc migrate` has run it, the database's ledger has that sequence, and a version of the app that does not name the
feature refuses to start (`UNKNOWN_SEQUENCE`), as with any sequence. So:

- **To turn it off, leave it in `features`** and answer no roles: `roles: () => []`. Nobody can connect one and every one
  that is connected is refused.
- **To take it out**, keep its sequence in the runtime (`tables: [...appTables, ...agents.tables.sequences]`), and drop the
  tables in a migration of the app's own where they are not wanted.
- **To go back to the version before it** after the migration, that version needs the sequence named as well, or its
  migrations in `migrationsAhead` ("Going back to older code"). Turning it off is simpler.

Holding a save until a person approves it is not built.

## `@niscorp/moss/protocol`

For code that speaks the wire itself: a client written by hand (a check that
opens a socket and reads frames), or a transport other than the one in
`@niscorp/moss/node`. A terminal uses `@niscorp/moss/client`, and an app
served by `nisc` or `serve` needs none of this. It exports `PROTOCOL`,
`offerToken`, `CLOSE_INVALID_TOKEN`, `CLOSE_SIGNED_OUT` and the types
`ServerMessage` and `Connection`, each described under
[The socket protocol](#the-socket-protocol).

## `@niscorp/moss/unverified`

`unverifiedShell(session)` — the whole nova `Shell` of a session, for code that
goes around moss: see [`FunctionSession`](#functionsession).

## `@niscorp/moss/client`

- `createWire(config?): Wire` — the app end of the socket. `config` is a
  `WireConfig`: `{ url?, env?, delta?, initial?, path? }`. Plain TypeScript, no React, no globals — everything
  host-shaped comes in as a `WireEnv`. `delta` (default `false`) advertises
  that this terminal can rebuild frame deltas; the snapshot it produces is
  identical either way. See [Wire size](#wire-size). `env` defaults to
  `browserEnv()`, and `url` (the socket's address) to `env.defaultUrl()`.
- `WireEnv` — the host seam: `{ tokens: { load, save, clear, held?, key? },
  socket({ url, offered }), defaultUrl(), onResume?, visible? }`. `onResume(resumed)`
  calls `resumed` when the page is shown again or the network comes back and
  returns the unsubscribe; `browserEnv` listens for `visibilitychange`, a
  `pageshow` from the back-forward cache and `online`. `visible()` says
  whether the page is on screen (`browserEnv`: not `document.hidden`, so a
  page that is shown and has no focus, on a second screen or a kiosk, is on
  screen); absent, it always is. A page that has to stay connected while its
  browser calls it hidden says so itself:
  `env: { ...browserEnv(), visible: () => true }`. `nodeEnv` has neither. The socket API is WHATWG-standard
  in every host (browser, Node ≥22, Bun); an env only constructs it —
  `new WebSocket(url, offered)`. What is offered is who the terminal is, so an
  env that drops it connects as nobody. `held()` is for a host whose browser
  may keep the session itself: asked after an upgrade is answered, `true`
  makes the wire let go of the token it offered, `false` makes it store it. A
  host with `held` also asks to be handed sign-ins sealed. A host without it
  stores a token as soon as it is handed one. `key` names the terminal's seat
  in the socket's address.
- `browserEnv({ tokenKey?, cookie? }?): WireEnv` — the default host: url
  derived from `window.location`, the page's WebSocket, and the session
  wherever the page can have it kept. Served by the app it talks to, the page
  does not keep it: the browser does, in a cookie the page cannot read, and
  `held` reads the flag beside it. Anywhere else — another origin, a browser
  that refuses cookies — the token is in localStorage under `tokenKey`
  (default `nisc.token`). `tokenKey` is also the seat, and the cookie's name.
  `cookie` is accepted and does nothing: it kept a script-readable copy of the
  token for the server to draw the page from, and the page is now drawn from
  the browser's own cookie.
- `readDocumentSnapshot(doc?): DocumentSnapshot | undefined` — the snapshot a
  server-drawn page carries (`{ frame, trees, principal, seed?, path?, live?, connect? }`),
  or `undefined` for a page that carries none. Never throws. `principal` is a
  boolean — whether the page was drawn for somebody — never who.
- `initial` — pass what `readDocumentSnapshot()` returned. The wire starts from
  it instead of from nothing, so the first render matches the page's HTML and
  the first frames off the socket confirm it. It is used only when it was drawn
  for who this terminal is — signed in and with a token, or neither;
  anything else is somebody else's screen and the wire starts empty. Its `seed`
  is named until a connection is served, and by none after that. Its `path` is
  named on every connect (`config.path` overrides it; a page that was not drawn on the server passes
  `location.pathname` there).
- **A page with nothing left to happen opens no socket.** When `initial.live`
  is `false`, the wire does not connect and `status()` is `'static'`. `reset()`,
  or a token arriving, connects after all. So does the first `dispatch` where
  `initial.connect` is `'press'` ([`PageManifest`](#pagemanifest--apppages)).
- `Wire` — `{ subscribe, snapshot, status, droppedEvents?, dispatch(canvas,
  event), publish, reset, back, popTo(canvas, instance), dispose }`.
  `snapshot()` is a `WireSnapshot`, `{ frame, trees }`, where `trees` is a map
  from a canvas's id to its tree. `status()` is a `WireStatus`,
  `'connecting' | 'open' | 'closed' | 'incompatible' | 'static'`, and changes notify subscribers like
  snapshot changes do (a renderer must be able to tell a dead socket from an
  empty app). It is `'open'` from the connection's first frame, not from the
  socket opening: the server sends that frame once it listens, and a message
  before it would be lost. `droppedEvents()` is how many events the wire kept
  while it could not send them and then dropped (below); it only grows, and
  subscribers are told when it does. `createWire` always gives it; it is
  optional on the type so that a wire an app makes itself, a stand-in in a
  check, need not count. Hand it to a renderer.

Reconnect is exponential backoff with jitter, capped at 30s (or at once when
the page comes back, and after minutes while it is hidden, both below), reset
when a connection is served its first frame and on any principal change (a session
grant or a close-code recovery starts the backoff clean). Not when the socket
opens: a server opens a connection before it refuses it (`4503`, `4500`), so
a terminal that is refused each time waits longer each time. Two close codes are recoveries, not retries: `4403`
(signed out) and `4401` (invalid token) both drop the stored token and
reconnect anonymous — retrying with a stale token would loop forever. A
`4426` (protocol mismatch, either direction) is neither: the wire stops and
reports status `incompatible`, because every retry would speak the same
protocol again — a browser terminal needs a reload for the current build. Server
`error` frames and unknown message types are `console.warn`ed; `hello` and
`catalog` are deliberately ignored (the terminal is grant-blind).

`reset()` is the escape from a wedged shell, and the only one that can work:
the shell is server state keyed by principal, so dropping the token here hands
you a throwaway anonymous shell and signing back in reattaches to the same
wreck. On an open socket it sends `{ type: 'reset' }` and the fresh frame
arrives on that same socket — same session, same token, nothing signed out. On
a dead one it reconnects immediately instead of waiting out the backoff, which
is the same recovery a layer down. It is also the way out of `incompatible`,
once the server has been updated: the connection it makes is found compatible
or not on its own account, and is retried like any other when it drops.

**The wire has one socket at a time.** Before it makes one it lets go of the
one it had: its handlers come off and it is closed. That one may have closed
already, may have carried another principal, or may be a connect still in
flight when `reset()` was called; whichever, nothing it says afterwards is
heard, and its closing schedules nothing.

**When the page comes back, the wire checks its socket.** A phone that puts a
page away may kill its socket without the page hearing of it until later. On
`onResume`, while `visible()` is not `false`, a closed connection is made again
at once instead of after the backoff, and one that still reads open is sent `{ type: 'resync' }`. Until
anything is heard on it, events are kept (below) and `publish`, `back` and
`popTo` are dropped; one that answers nothing within 2 seconds is replaced, and
one that closes meanwhile is made again at once. `status()` stays `'open'`
through it: on a live socket it is over in a round trip, and saying otherwise
would flicker every target on every return to the page. `reset()` is still sent
on that socket. A connection still being made is left to finish.

**A hidden page whose connection drops waits 5 to 10 minutes before it connects
again**, and connects at once when it is looked at. A device that sleeps closes
its sockets and wakes for moments: each time, every tab left open would connect,
have its shell read its screens, and be cut off again, for nobody.

- What the page does without being looked at (its title, a sound) is as old as
  the drop for that long, after a deploy too. While its connection stands it is
  as current as ever: hiding a page closes nothing.
- An event kept or dispatched while it waits (a press made just before the page
  was hidden) has it retry as a page on screen does, in time for the event.
- A retry it was already waiting for when it was hidden is still made. The
  network coming back is no reason to connect while it is hidden.
- It looks at `visible()` every half minute as it waits, so a host that never
  calls `resumed` is connected within that. The time a device sleeps does not
  count as waited; a browser that slows a hidden page's timers makes the wait
  longer.
- Somebody signed out elsewhere while the connection was down is signed out on
  this page when it connects: looked at before that, it shows the old screen
  until it has.
- A shell with nothing attached for `runtime.shellIdleMs` (30 minutes unless
  set) is let go, and what was opened and typed in it with it. A page that waits
  keeps its shell while its device is awake. One whose device sleeps for longer
  than that finds a new shell when it is looked at, also where the device woke
  now and then, which used to keep it. So does one on a server that sets
  `shellIdleMs` under some ten minutes.

**A socket that has gone quiet is pinged.** A socket can also die while its
page is on screen — a network that switches, a router that drops a connection
that says nothing. When nothing has been heard on an open connection for 25
seconds and `visible()` is not `false`, the wire sends `{ type: 'ping' }`.
Anything heard is the answer; one that has heard nothing 10 seconds later is
replaced, and one that closes meanwhile is made again at once. Unlike a page
coming back, nothing is kept while a ping is answered: the screen of a quiet
socket is current, so presses, `back` and `publish` are sent as ever, and one
sent onto a socket that turns out dead is lost. Nobody waits on the answer, so
it is given long enough to spare a socket that works on a slow link. A server
that keeps talking is never pinged; a hidden page is not pinged, and is checked
when it comes back. 25 seconds is below the 30 to 60 seconds after which
proxies and NATs commonly drop a quiet connection, so the ping also keeps it
from being dropped.

**A screen sent again draws nothing.** A reconnect, and a page coming back,
is sent every screen whole. A frame or a canvas whose text is the same as the
one on screen changes nothing and tells no subscriber; a sign-in or sign-out,
which blanks the screen, draws the next one whatever it is.

**Nothing is sent on a socket that is not open. An event is kept, and sent
only onto the screen it was pressed on.** A server-drawn page is on screen
before its socket is, and a page that comes back is on screen before its
connection is, so there is a moment in which something can be pressed with
nothing to send it over. `dispatch` then keeps the event with the tree of the
canvas it names, as the terminal showed it. Once the connection is open and
every canvas the kept events name has come back on it, they are sent, in the
order they were pressed, if each of those canvases came back exactly as it
was; otherwise all of them are dropped. They are also dropped when that has
not happened 5 seconds after the first was pressed, and when a sign-in or
sign-out changes who the terminal is. Dropped together, because an intention
replayed against a screen that has moved since is worse than one lost, and so
is half of a sequence. `droppedEvents()` counts them, for an app that tells
the person. An event pressed while nothing can carry it joins the kept ones;
one pressed once the connection is open drops them and is sent, because it was
pressed on the screen the person sees now. `publish`, `back` and `popTo` name
no canvas to check against, and are dropped unless the connection is open.

`back()` sends `{ type: 'back' }` and nothing else — no location is kept here,
so what comes back is whatever canvases moved, over the same stream every other
change arrives on. It is dropped on a closed socket rather than queued: a back
pressed during an outage is about a screen the person is no longer being served,
and replaying it on reconnect would move them somewhere they asked to go one
outage ago.

```typescript
import { createWire } from '@niscorp/moss/client';
const wire = createWire();                 // browser host; the session is the browser's to keep
wire.subscribe(() => render(wire.snapshot()));
wire.dispatch('main', { type: 'ui:click', ref: 'save' });
```

## `@niscorp/moss/client/node`

- `nodeEnv({ url, tokenFile? }): WireEnv` — the wire on a plain Node (or Bun)
  process: token in a file (default `~/.moss/token`), the runtime's WHATWG
  WebSocket, `url` explicit (a process has no location to derive one from).
  Its own entry so node builtins never enter a browser bundle.

```typescript
import { createWire } from '@niscorp/moss/client';
import { nodeEnv } from '@niscorp/moss/client/node';
const wire = createWire({ env: nodeEnv({ url: 'ws://127.0.0.1:8787/socket' }) });
```

## `@niscorp/moss/terminal`

The terminal: the wire plus a **render target**. Framework-blind — targets live
in the subpaths.

- `createTerminal({ target, wire }): { destroy }` — the conductor: one
  target, one wire. Subscribes the target's `update` to the wire and routes
  events back.
- `mountTerminal(config): { swap, reset, back, destroy }` — the switcher:
  hot-swaps render targets over ONE wire, so the socket, session, and current
  trees survive the swap. `config` is a `MountTerminalConfig`: `{ targets,
  swapKey?, resetKey?, trapBack?, initial?, wire?, url? }` — targets by name, cycled in insertion order;
  `swapKey` (e.g. `"ctrl+shift+y"`) binds the hotkey, and `swap` is returned for
  a host's own control. `initial` names the target that is mounted first
  (default: the first). Omit `wire` and the terminal makes (and owns) one; `url`
  seeds it. `resetKey` binds `wire.reset()` — the escape hatch, on a keystroke
  because it has to work when every surface on screen is dead. Both hotkeys are
  browser-only (they listen on `window`); a TTY or Node host binds `swap` and
  `reset` to its own control instead.
- **The back gesture.** `trapBack` (default **on**) catches the browser's back
  button and sends it up the wire instead of letting it unload the page. It
  keeps one spare history entry ahead of the page and spends it on every press,
  putting another straight back — so the URL never changes and the application
  is never left. Nothing at all where there is no history to catch (a TTY, a
  TUI, a plain process), so the conductor asks for it unconditionally. `back` is
  returned for a host's own control, and `trapBack: false` leaves the page's
  back button to the host.

  It does not touch the address bar, and that is the honest position while
  location lives on the server: a shell is keyed by principal, not by tab, so a
  URL would be a per-tab claim on state two tabs share. Deep links, when they
  come, are a projection of the shell's own location — and the gesture is
  already here.
- `TerminalApi` — what a target renders against: nova core's `RenderApi`
  (`frame`, `canvasTree`, `dispatch`, `publish`), not redeclared — the DOM
  adapter, the React adapter, and the conductor share one contract — and
  beside it `status(): WireStatus`, the connection's status. A target never
  touches the wire directly.
- `Target` — `(api) => TerminalMount` where `TerminalMount = { update,
  destroy }`. The render surface (a DOM root, a stdio pair) is construction
  config on the concrete target, never part of the contract — the conductor
  is surface-blind and runs anywhere the wire does. Renders once on mount;
  the conductor calls `update` on every wire change: a frame, a tree, the
  status.

**The connection's status reaches every target, the same way.** When a
connection drops, the trees the terminal has stay on screen: a reconnect
re-sends the current ones, and blanking in between would show a working app as
an empty one. So a screen left up by a dead socket looks exactly like a live
one, and every target is told which it is: `api.status()` is `'connecting' |
'open' | 'closed' | 'incompatible' | 'static'`, pulled like the frame and the
trees, and a change of it is an `update`. What a target does with it:

| Target | What it does |
|---|---|
| `terminal/react`, `terminal/vue`, `terminal/dom` | Says it on its root element, `data-wire-status="closed"`, from mount to destroy. Draws nothing. |
| `terminal/tty` | Prints a line for each real change: `… connecting`, `✓ connected`, `× connection lost — retrying`. |
| `terminal/ink` | Shows a line above the screen for as long as it is not open. |
| a target of the app's own | Reads `api.status()` where it paints. |

What a lost connection LOOKS like in a browser is the app's: its kit's
stylesheet (`[data-wire-status='closed'] { … }`), or a component of its kit
that reads the status from what the target provides (`TerminalApiContext`,
`TerminalApiKey`, below) and is drawn again when it changes. Nothing in an
action or a layout knows there is a connection.

```typescript
import { mountTerminal } from '@niscorp/moss/terminal';
import { reactTarget } from '@niscorp/moss/terminal/react';
import { domTarget } from '@niscorp/moss/terminal/dom';

const root = document.getElementById('root')!;
mountTerminal({
  targets: { react: reactTarget({ root, registry, slotWrapper }), dom: domTarget({ root }) },
  swapKey: 'ctrl+shift+y',
  resetKey: 'ctrl+shift+u',   // ask the server for a fresh shell
});
```

## `@niscorp/moss/terminal/react`

Requires the optional `react`/`react-dom` peers.

- `reactTarget({ root, registry, slotWrapper? }): Target` — the app's
  component registry bound to the wire via nova's React adapter, rendered
  into `root`. Registers wire-backed `CanvasSlot` and `ActionSlot` (the
  terminal has no shell for nova's shell-backed ones).
- `TerminalApiContext` — the `TerminalApi` the target renders against, for a
  kit component that needs the wire itself:
  `useContext(TerminalApiContext)?.status()` is the connection's status, and
  the component is drawn again on every update.
- `TerminalSlotWrapper` — an app component wrapping each action instance at
  the `ActionSlot` boundary; the terminal twin of nova's client-shell
  SlotWrapper. Served trees carry identity only, so its props
  (`TerminalSlotWrapperProps`) are `{ canvasId, instanceId, definitionId }`
  and the content as `children` — `definitionId`, not `action`.
- **Adoption.** A `root` that already contains elements, on a wire that has a
  frame, was drawn on the server from the snapshot the wire started from: the
  target adopts those elements (`hydrateRoot`) instead of replacing them. An
  empty root, or a wire with no frame (the page was drawn for somebody else),
  is rendered as before.

### `@niscorp/moss/terminal/react/server`

- `renderSnapshot({ snapshot, registry, slotWrapper? }): string` — the React
  target, drawing to a string (its argument is this entry's
  `RenderSnapshotConfig`): the same registry, the same wire slots and the
  same frame as the browser's target, so what a server writes is what the browser
  adopts. Its own entry, so a browser bundle never carries `react-dom/server`.
  `snapshot` is `{ frame, trees, live? }` — what `shells.snapshot` answers is
  one. It is drawn with the status the page's terminal starts in: `'static'`
  when `live` is `false` (no socket is opened for that page) or `connect` is
  `'press'` (none is opened yet), `'connecting'` otherwise. So a kit component that draws the status draws the same thing on
  both sides. The same applies to the Vue entry below.

**What a kit owes a server-drawn page.** The first pass in the browser must
draw exactly what the server drew, so nothing that differs between the two may
decide a component's first render:

- The window (its width, a media query, `localStorage`) — read it through
  `useSyncExternalStore` with a server snapshot, or in an effect, never in a
  `useState` initialiser guarded by `typeof window`. That guard is the bug: it
  makes the two sides disagree about the same render.
- A portal — only after the first pass (the server has no `document.body`).
- What a component puts on `<html>` from an effect is not in the page until the
  script runs; give it to `renderDocument`'s `htmlAttributes`.

An app guards this with a check: draw the page, open it in a DOM with the real
wire and target, and assert React said nothing (atrium's and lyra's `ssr-check`).

## `@niscorp/moss/terminal/vue`

Requires the optional `vue` peer.

- `vueTarget({ root, registry, slotWrapper? }): Target` — the app's Vue
  component registry bound to the wire via nova's Vue adapter (its argument is
  `VueTargetConfig`), mounted on
  `root` with `createApp`. Registers wire-backed `CanvasSlot` and
  `ActionSlot` — the same origin rule as the react target (an event from
  inside an instance boundary carries that instance as `origin` unless it
  already has one). `update` never remounts: the target's reads of the wire
  depend on a revision the conductor bumps, so only the frame and the canvas
  slots re-render and Vue patches in place — focus and input drafts survive.
- `TerminalApiKey` — the injection key of the live `TerminalApi` (a kit
  component reading `frame()` / `canvasTree()` / `status()` in its render
  re-renders on wire updates).
- `TerminalSlotWrapper` — a Vue component wrapping each action instance at
  the `ActionSlot` boundary, handed `{ canvasId, instanceId, definitionId }`
  as props (`TerminalSlotWrapperProps`) and the content as its default slot.
- **Adoption**, as the react target: a root that contains server-drawn elements,
  on a wire with a frame, is mounted with `createSSRApp` and adopted.

### `@niscorp/moss/terminal/vue/server`

- `renderSnapshot({ snapshot, registry, slotWrapper? }): Promise<string>` — the
  Vue target, drawing to a string through Vue's own server renderer (which is
  asynchronous, so this is). Its argument is this entry's
  `RenderSnapshotConfig`.

## `@niscorp/moss/terminal/dom`

- `domTarget({ root, registry? }): Target` — nova's DOM adapter rendered into
  `root`. Omit `registry` for nova's default component kit, with its
  stylesheet injected once per document and its class on the root; pass your
  own and nothing is injected — the look is the app's. Zero framework. It needs no adoption:
  the first render of nova's DOM adapter replaces server-drawn elements with
  the same elements in one synchronous step. Every render after it patches: an
  element whose part of the tree did not change is the same node, so a wire
  update costs what changed and nothing on the page loses its focus, scroll or
  animation to it (nova's ADAPTER.md, "The DOM adapter keeps what did not
  change").

### `@niscorp/moss/terminal/dom/server`

- `renderSnapshot({ snapshot, registry?, window }): string` — the DOM target,
  drawing to a string (its argument is this entry's `RenderSnapshotConfig`). A DOM kit builds real elements, so the host hands in a
  DOM to build them in (`window`: jsdom, happy-dom, linkedom — moss depends on
  none). Omit `registry` for nova's default kit, as on `domTarget`.
  A kit's components name `document` as a global, so for the length of
  one draw — synchronous, start to end — the window's names are lent to the
  global scope and taken back whatever happens.

## `@niscorp/moss/terminal/tty`

- `ttyTarget({ input, output, registry?, fallback?, onQuit?, debounceMs?,
  prompt? }): Target` — the line-terminal target: a REPL over the wire (its
  argument is `TtyTargetConfig`). It
  reports the connection's status (`… connecting`, `✓ connected`,
  `× connection lost — retrying`) — once per real transition, never the
  backoff flap.
  nova's TTY adapter renders each served frame to text with numbered `[n]`
  markers; commands map onto them with the same event vocabulary every other
  target dispatches. Runs on any Readable/Writable pair — a real TTY, a
  test's PassThrough, a pipe. `onQuit` fires on `quit`/EOF (the host owns
  the wire and the process); `debounceMs` (default 80) coalesces a burst of
  wire updates into one repaint, and `0` paints at once. Omit `registry` for
  nova's default TTY kit; `fallback` draws a component the kit has no entry
  for (default: nova's). `prompt` defaults to `› `.

Typing IS the input scheme — numbers act, words fill: a bare number taps
`[n]` (click a button or row, flip a toggle, focus an input — the next line
typed is the focused input's value, verbatim; an empty line cancels), and
bare words go straight into the only input on screen. Explicit forms
(`click/set/toggle/key <n> …`) plus `refs`, `show`, `publish <ch> [json]`,
`help`, `quit`. All of it is target policy — the wire sees ordinary events.

```typescript
import { createWire } from '@niscorp/moss/client';
import { nodeEnv } from '@niscorp/moss/client/node';
import { createTerminal } from '@niscorp/moss/terminal';
import { ttyTarget } from '@niscorp/moss/terminal/tty';

const wire = createWire({ env: nodeEnv({ url: 'ws://127.0.0.1:8787/socket' }) });
createTerminal({ target: ttyTarget({ input: process.stdin, output: process.stdout }), wire });
```

## `@niscorp/moss/terminal/ink`

- `inkTarget({ registry?, slotWrapper?, stdin?, stdout?, onQuit?, patchConsole? }):
  Target` — the full-screen terminal target (its argument is
  `InkTargetConfig`, every field optional): nova's Ink kit
  (`@niscorp/nova/adapters/ink`) on the React adapter's walker, mounted with
  ink's renderer. `registry` puts the app's own Ink kit in its place.
  Interaction is the TTY REPL's numbered addressing plus
  live focus: every interactive shows a `[n]` marker (the numbering is the
  TTY walker run over the same served trees — `[7]` is the same thing in
  the REPL and the TUI), and typed digits act on it — buttons and rows
  click, toggles flip, an input takes focus and typing types (a focused
  input claims digits as text; multi-digit numbers accumulate for a beat,
  unambiguous ones act at once, and digits that arrive together are the
  number they spell). Tab/Shift+Tab and ↑/↓ still walk the focus ring; Enter
  activates; Ctrl+C leaves. Inputs are draft-preserving and
  `debounce`-honoring (ADAPTER.md §6). A line above the screen says the
  connection's status while the socket is not open. The wire-backed slots
  are shared with `terminal/react` — same seam, different renderer.
  `onQuit` is the terminal ending, and the host's to act on (it owns the wire
  and the process): the person left, or a component of the kit threw and ink
  ended the app, which is logged and ends that one terminal. It is not called
  for a `destroy`, which is the host's own doing. `patchConsole` (default on) routes the process's
  console above the frame; a host rendering several targets in one process
  (an SSH server, one per connection) turns it off, so its own logs never
  reach whoever is connected. ESM-only, like ink.

```typescript
import { inkTarget } from '@niscorp/moss/terminal/ink';
createTerminal({ target: inkTarget(), wire });
```
