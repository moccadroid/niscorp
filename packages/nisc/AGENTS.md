# Building an application on nisc

> **Reading this from `node_modules/@niscorp/nisc/`?** It is the rulebook for the nisc version installed beside it, shipped with it. Where it names a path in the nisc repository, look here instead: `packages/<name>/README.md` and `DESIGN.md` are `node_modules/@niscorp/<name>/`; the lab apps it points to as examples (`apps/lab/lyceum`, …) and `docs/` are at [github.com/moccadroid/niscorp](https://github.com/moccadroid/niscorp). An app made by `npm create nisc` points its own `AGENTS.md` here.

> **Changing nisc itself — a package, not an app built on it?** The `@niscorp` packages are live on npm and may be in use by third parties. No change may break an app that works today, and a breaking change is never yours to decide: it is a last resort that needs the maintainer's explicit approval *before* it is written. Read `STYLE_GUIDE.md`, beside this file, "The packages are live", first, and then `CHANGING_A_PACKAGE.md`, beside this file (`packages/nisc/` in the repository): where a new thing goes, and the builds that fail when it goes somewhere else.

> **Building an app?** Read this file, the app's own `AGENTS.md` and the relevant decisions in `PLAN.md`. For an existing app start with [Changing an existing application](#changing-an-existing-application). For a new one start with the interview.
>
> **Reviewing?** Start with [REVIEW.md](REVIEW.md). It covers a change, the architecture or a release. A check proves only the cases it exercises.
>
> [RECIPES.md](RECIPES.md) has the worked example, package choices, generated artifacts, Vex patterns and project tree. Read the applicable section before using that pattern. For writes with consequences, complete reads, external systems and deployment, follow [OPERATIONS.md](OPERATIONS.md) as well.

For agents generating or reviewing a nisc application. This file states the application-level rules, and it presumes no app that came before it. It is not the whole specification:

- The **grammars** are in the package docs, and they are required reading, not background. A layout node, an `ActionDefinition`, a Prism config, a charter document and a Vex DSL are each defined in their own package's `README.md`, `DESIGN.md` and reference docs (`DOCS.md`; nova's `ACTION_DOCS.md`, `LAYOUT_DOCS.md` and the rest).
- Read the docs of a package before authoring that package's artifact.
- This file governs how they compose into an application.

## The thesis

Everything the app does is data with a schema. An action, a layout, a transform, a query, a mutation, a charter and a plan are each JSON. Each artifact is validated by a Zod schema at the boundary and executed by a runtime; nothing executable is a code string.

Imperative TypeScript exists only at the edges, and only as:

1. a **renderer primitive** — a registry component: props in, events out;
2. an **endpoint** — real data access behind a URL or registered function;
3. **setup** — manifest assembly, registry assembly, boot;
4. **authored data** — an `ActionDefinition`, a Prism config, a Zod schema: data written in TS for type-checking, serializable as-is;
5. a **check** — a `dev/` script driving the real shell to assert behavior.

Code that is none of these — a React feature component, a fetch-and-massage helper, an inline formatter — is a discipline break.

**The UI: shells host canvases, canvases host action instances, actions render JSON layouts.** There are no screens. Chrome, lists, forms, dialogs, dashboards — all of them are actions loaded onto canvases. How actions are arranged across canvases is a design choice.

A canvas keeps its instances in one of two modes:

- `stack` (the default) is a card deck: the top instance is active, the rest suspended, and the canvas renders the top alone — menu → list → detail → form, with Back real.
- `list` is a tray: every instance stays live and the canvas renders them all through an `actionLayout` that loops `$.instances` into `ActionSlot`s. A list canvas is how a surface gets *composed* rather than drawn — nobody hand-authors a launcher; the actions render themselves.

**Where the shell runs.**

- By default the shell runs on the server: the app is a `defineApp` manifest handed to moss, which builds one durable shell per principal and streams rendered trees to a thin canvas terminal. That shell is **the app** — one per person, the thing that rearranges itself around them.
- A path can also lead to a **page** (`pages` on the manifest): the same actions on a manifest of its own, drawn for whoever asks and kept by nothing — a welcome, the docs.
- The first screen of either can arrive *with* the page request, drawn on the server by the app's own kit and adopted by the terminal (moss DESIGN.md, "The document" and "Pages").
- Client execution — the shell in the browser, built by the app's own factory — is an explicit degrade for offline and zero-backend apps (D1), not a mode menu.

## Decisions are the user's

This document has **rules** and **decision points**. Rules you follow without asking. Decision points are choices nisc deliberately leaves open — **never resolve one silently**. Present the options, the tradeoffs, and a recommendation, then wait for the answer. Decide alone only when you have all the information an informed decision needs — for architecture questions you almost never do.

Collect the answers for the work in scope **before implementation starts**. The build is meant to run as an implement/check loop, and a loop that stops mid-flight to ask questions isn't running — front-loading the decisions is what lets it run to done.

The known decision points:

- **D1 — Posture.** A moss server app (default: the shell runs server-side, the client is a canvas terminal) or a client-degrade app (the shell runs in the browser — offline, zero-backend, portable). The degrade is explicit, per app or per canvas.
- **D2 — Environment.** What the runtime is handed: the database (PGlite for dev and demos, Postgres for real), a cache backend, a session verifier. For a client-degrade app: what serves the endpoints — in-memory fixtures, PGlite, a real backend, mixed.
- **D3 — Reads.** Vex query endpoints, or plain endpoints with hand-written handlers. *Whether* to use Vex is the decision; *how* is fixed (see "Using Vex").
- **D4 — Writes.** Vex mutation entries — the closed grammar, authored like reads and replayed as `{ fingerprint, context }` — or plain endpoint handlers. Either way a write is an endpoint; nothing writes inline.
- **D5 — Routing.** What a path leads to. Three separate questions:
  1. Whether the first screen is **drawn on the server**. It is drawn for whoever the browser's session cookie says (rule 12), and a page drawn for a signed-in person may be kept by nothing between the server and their browser.
  2. Which paths are **pages** rather than the app, and whether those are served live or written out as files. A file is only ever the page as nobody sees it; the build reports which pages can still do something and so want a server beside them.
  3. Whether the app's own shell state syncs to the address bar.

  Consequences to say out loud: a page keeps no shell, so anything on it that can be pressed gets a shell per connection, not per person; and the app's shell is one per person across every tab they have open, so a URL cannot carry a position inside it that two tabs disagree about.

Any other fork not covered by a rule gets one of two treatments:

- A genuine open choice is surfaced like a decision point.
- A choice that plainly follows from answers already given — the canvas arrangement implied by the views, one form per entity, delete-with-confirm — is **derived**: recorded in `PLAN.md` for review, not asked.

When in doubt, ask. Conflicts get the same treatment: when this document, a package README, and the code disagree, one of them has rotted — report the discrepancy, don't guess which one is right.

## Changing an existing application

Start with the behavior the user wants changed and what must keep working. Read the app's check instructions and the installed contracts. Keep settled decisions. Ask only about a new or reopened decision that affects this change. An unanswered choice blocks the work that depends on it.

1. Trace one real path from the person's action, job or incoming request through the policy, rows and effects to what somebody sees. Find the other callers, including old clients, saved documents and jobs still in flight.
2. State the outcome to preserve, the intended difference and who may cause it. For a defect, reproduce it first. Add a check that distinguishes the old and new outcomes.
3. Change the owning artifacts and the smallest necessary seams. Coordinate changes to stored data with readers still running during a deploy (rules 17–20).
4. Run the affected checks and the app's required gates. Review the change against [REVIEW.md](REVIEW.md), including the other end of every changed contract. A change that makes the app less declarative, less validated or less observable is wrong even if it works. Record changed decisions, retire obsolete exceptions and say what remains unverified.

An approved departure names the rule, the specific scope, who decided, why, the check protecting the underlying behavior and when to revisit it. An allowance in source alone is no approval. Do not spread an exception to a new case by analogy.

## Before any code: the interview

Step one for a new app is a conversation, not a scaffold. Ask the user one batched round of questions and record every answer in `PLAN.md` before writing anything else:

- **The decision points D1–D5**, each with options, a recommendation, and the consequences spelled out. Consequences are the point: "a browser database" is not an answer a user can evaluate — "your data lives in one browser profile: no sync, no other devices, gone if site data is cleared" is.
- **Operations with consequences.** For each, ask who may cause it, what success promises, what must survive a restart and which outside effects may be missed. Derive routine implementation details from those answers.
- **The dial-in:** which entities and relationships; expected scale; who uses it (a single principal, or roles — a multi-principal app sketches its roles and charter in the interview, not after); AI features (now, later, never — this shapes D3); look and feel; deployment target; what happens to the data long-term.

Rules of the interview:

- **Front-load everything.** Sweep the brief against D1–D5, the rules, and the order of work, and ask it all in one round. The goal is zero questions after the build starts. A fork that surfaces mid-build still gets asked, but treat it as a defect of your interview, not as routine.
- **Every choice lands in `PLAN.md` with its tier**: **answered** by the user, **delegated** by name ("D4: delegated"), or **derived** — it plainly follows from answers already given and is recorded for review, not asked. A blanket "go" or "you decide" delegates nothing. A choice that fits none of the three tiers blocks the build.
- If an answer implies a constraint the user didn't name (multi-user later → roles and scope rules now; AI later → keep reads Vex-shaped now), say so during the interview, not in a commit message.

## The toolbox

Choose only what the app needs. Nova supplies a UI, moss hosts a server shell by default. See the [package table](RECIPES.md#the-toolbox). For the browser shell read [the client-degrade path](RECIPES.md#the-client-degrade-path-d1). **A policy in a browser alone cannot protect data from the person operating it.** Explain this in the interview.

## Rules

### Actions

**1.** Everything visible is an action (`.action.ts`) + JSON layout (`.layout.ts`) loaded onto a canvas. No React views, no app logic in components.

**2.** One component registry, assembled once.

- Primitives are domain-blind. A component name containing a domain noun (`InvoiceRow`, `DealCard`) is a feature component in disguise — wrong.
- Repeated structure is a data-driven spec prop on a generic primitive (a `Table`'s `columns`), not a new component.
- A component never imports the shell, actions, or data code. If it needs domain knowledge to render, compute the field upstream in a transform.
- **Components are configured, never styled.** A prop says what a thing is (an area, an ink, a level) from a closed set of names. No `style`, `className`, colour or size is accepted from a layout, and an unknown value falls back to the default.
- The look lives only in the kit's CSS and tokens. A different look is a different stylesheet over the same layouts.

**2a.** A kit whose pages are drawn on the server draws the same thing on its first pass in the browser.

- Nothing that differs between the two — the window's width, a media query, storage, a portal target — may decide a component's first render. Read it through `useSyncExternalStore` with a server answer, or in an effect.
- A `typeof window` guard around a state initialiser is not a fix, it is the bug: it makes the two sides disagree about the same render, and the terminal throws the page's elements away.
- What a component writes onto `<html>` from an effect (a palette, a scheme) is not in a drawn page until its script runs. The app reads it off the snapshot and hands it to the document (`renderDocument`'s `htmlAttributes`).

**3.** Reusable chrome (dialog frame, panel, drawer) is a fragment composed when an action is loaded (`with: [...]`), not a wrapper component. Modality is arrangement — an action loaded onto an overlay canvas with fragment chrome — never a `$.modalOpen` flag inside an action.

**4.** Shell state is the truth.

- Routing (D5), if wired, is a data table mapping paths ↔ actions, synced by an adapter; Nova stays URL-agnostic.
- A **page** is not routing inside the app. It is a separate manifest at a path (`pages`), drawn and let go. A path's parameters seed the canvas the page names — nothing else about a URL reaches an action.

**4a.** A page's `<head>` is a node in a layout.

- `nova:head` contains the elements a head contains — `nova:title`, `nova:meta`, `nova:link`, `nova:script`. A child's props are that element's attributes, written as given and bound to the action's data like any other node's.
- Nothing in it is drawn on the screen. Whoever draws the page writes it into the document's `<head>` (`nisc build`/`export`/`start`, moss's `renderDocument`), and in the page the head follows the screen.
- No hook builds a head and no script rewrites a drawn file.
- What runs or styles — a script a browser would execute, a stylesheet, `http-equiv` — is never in a layout. It goes in `index.html`, the app's own file, or in the kit component that needs it.
- A page's canonical address comes from `site` in `nisc.config.ts` and the path.
- Whether a head sits in the action's own layout or in chrome around it (a fragment, the frame) is arrangement, like everything else.

### Data

**5.** All data in and out of an action flows through its declared `endpoints`.

- Shaping is declared on the endpoint. A static request body is plain JSON; a body derived from the action's data is a Prism config, kept in a sibling `.prism.ts`.
- Prefer plain JSON when no mapping is required.
- Components never shape data.
- Prism's `$ref` indexes as `$.rows[0].title`; a layout binding, a trigger's `set … from` and an `@event` path index with a dot, `$.rows.0.title` (nova splits on `.`). The wrong spelling reads nothing and draws empty, with no error.

**6.** Nova doesn't know Prism: the shell's injected `transform` is the socket that makes Prism endpoint configs work.

- Wire it once in setup. Fold ambient app context (the app's "today", the session's principal) into the source there — per session on the server under moss, in the shell factory in a client-degrade app — never into per-action data.
- The socket takes Prism's `evaluate` as it is (`transform: evaluate`), or a wrapper that adds to the source: `(config, source) => evaluate(config, { ...source, today })`.
- Hand `evaluate` the config object itself, never a copy of it and never one parsed again: it checks a config the first time it sees the object and only evaluates it after that.
- A test or a tool that must check everything on every call passes `{ check: 'always' }`.
- A config that is stored is compiled once and its IR executed (`compile`, `execute`).

**7.** An endpoint is a contract, not an implementation (D1, D2).

- In-browser, server, or mixed — actions can't tell the difference, and must not be able to.
- Server functions are endpoints too: the manifest's `functions(session)` seam runs them in-process under the caller's policy.
- The seam returns a list of `{ id, description, execute }`. The id is what the charter and an `fn:` endpoint name; the description says what the function does and what to send, for the model that writes a call to it. A map of handlers is deprecated.
- A client-side `fn` registry is the escape hatch for client-degrade apps, and discouraged elsewhere.

**7a.** Four of the manifest's code seams are distinct, and app code goes in the one that describes it.

- `functions(session)` is for **endpoints** — things an action calls.
- `onSession(session)` is for per-shell code that is **not** an endpoint: an observer, a roster, an agent watching the screen. Registering a handler nothing calls, to get code to run per session, is a lie about what that code is — use `onSession`.
- `runs` is the **sink** for model runs, fed by `session.recordRun`.
- `reconcilers` is for **how a canvas is reconciled**: a function a canvas names with `reconcile`, which decides from a `reconcile` step's rows what that canvas keeps, matches, moves and removes — several cards of one action, matched by a key and kept in the list's order (moss DOCS.md, `reconcilers`). A function that pushes and removes cards itself is not one: each of its moves is a step `back` takes on its own, where everything a reconcile does is one.
- `onSession` and `functions` both run before the shell finishes building, so neither may touch `session.shell` synchronously. The members of that shell that change what it is made of (`registerAction`, `setLayout`, `addCanvas` and their kin) throw there, and a reconciler is handed that same shell. The whole shell is `unverifiedShell(session)` from `@niscorp/moss/unverified`.

**7b.** Store generated artifacts through `session.artifacts`. Give temporary work to `session.draft`. Publish only through a separately authorized server operation. Verify both the function and action grants, the owner, and what the resulting artifact can call. Follow [Generated artifacts](RECIPES.md#generated-artifacts) for ownership, precedence, drafts and version history.

**8.** An action writes through an endpoint fired by a trigger (D4). For jobs and incoming events identify the authorized server operation and apply the same outcome and recovery rules.

- Identity and tenancy are stamped server-side from the session, never client-supplied: a form never carries `owner_id`.
- Who a row belongs to is the charter's: a column that records an owner or a tenant is named by a `set` rule in behaviors (`{ set: 'owner_id', to: 'userId' }`), which writes it over whatever an entry wrote. A column no rule names is the entry's to write, from context too, so only that rule protects it. An entry that writes `{ $scope: 'userId' }`, or any key a rule binds, into a column refuses the boot: write the `set` rule instead.
- The moment a write is stamped with is the server's too: the app's `scope` seam, asked per request, returns `now` from the app's own clock (`clock().toISOString()`, a fake one in tests), and the entry writes `archived_at: { $scope: 'now' }`. Never a time from context, and never a function only to stamp the clock.
- What a principal *is* beyond its id — a tenant, an org, a region — is the manifest's `scope(principal)` seam. Moss always injects `{ userId }`, `scope` contributes the rest, and the merged set is what a behavior's `to:` resolves against at execute.
- The mapping is application knowledge, so the app supplies it; the values are injected server-side and unreferenceable by a request.

**8a. A write proves its outcome.** For a transition, state the allowed prior state and guard it in the write. Distinguish refusal, success with no match and the expected change. Verify what the write returns to the caller, including any filtering of the reply. Only a successful transition may create the obligation for its effects. Define what a repeat returns. Check a repeat and, where executions can overlap, a concurrent pair. A plain assignment with no dependent effect may already be idempotent.

**8b. Work owed by a committed change survives a restart.** Decide whether an effect is required or best effort. For required work, record the obligation atomically with the change or show how durable state lets a worker reconstruct it. Recover missed work and reconcile uncertain outcomes. Verify failure before and after the external service accepts the request. See [Writes and delivery](OPERATIONS.md#writes-and-delivery).

**9.** Formatting and derivation live in Prism transforms, never in components and never in action code.

**9a.** File pickers live in the kit. A file never goes over the socket; the app saves it wherever it wants.

**9b. A read states what it covers.** Distinguish a preview, a browsable list, a complete set and an aggregate. Bound the work and prove the required coverage. An explicit limit can silently exclude a row. Check the boundary on each read that promises completeness. See [Read coverage](OPERATIONS.md#read-coverage).

### Principals

**10.** The charter is the app's policy document: role names → glob selections over the app's universes.

- The universes: `actions` (which action ids exist for a principal), `data` (`table.verb` capabilities, compiled into the Vex `ScopePolicy`; the verbs: `read`, `write.insert`, `write.update`, `write.delete` — `todos.write.update`, not `todos.update`), `functions` (which of the app's functions a principal's shell has: a role with none may call none) and `layouts` (which served layout variants a principal gets, rule 11).
- Grant each role the functions its actions call, deliberately. Moss refuses to boot and lists every call whose grants miss — for each role on its own, each combination people wear, and `public` — and says where a role allows every function (`'*'`).
- `server.checkFunctions()` is called once the app has the server and has mounted every route of its own, before it listens (nobody's shell makes its reads in-process, and the server takes no route once it has answered one). It builds nobody's shell once to read the functions and refuses every call to one the app does not have. The `nisc` command calls it itself wherever it boots the app's server.
- The charter compiles; it never enforces and never shapes. Moss resolves it per principal and refuses to boot incoherent.
- Assignments (principal → roles) are app data beside it. Row-level semantics the charter can't express are `behaviors`, compiled into the policy.
- One role name is fixed: a request with no session, and a signed-in principal with no assignment, resolve to `public`, so every charter defines it — `public: []` where it grants nothing. Boot does not check for it; without it those requests fail (`Unknown role "public"`).

**10a.** The `data` universe is the INTROSPECTED database, not your schema file — and the views the app lists, read only.

- It has the engine's own tables too: moss's `integrations` (integration key hashes), `integration_actions`, `moss_generation`, `moss_agent_connections`, `moss_agent_tokens` (token hashes), `moss_agent_codes` and `moss_agent_changes` (in an app that names `@niscorp/moss/agents`), `artifacts`, `artifact_saves`, `sessions` (session token hashes, under moss's credential), the `strata_ledger`, the vex cache.
- A role granted a data wildcard (`*.read`) denies them explicitly: `data: { allow: ['*.read'], deny: [...] }`. Denies do not inherit, so every role that grants the wildcard denies.
- A charter check resolves against the universe boot resolves against — the app's migrations and moss's run on a scratch database, then introspected — or it proves nothing about wildcards.
- A view the app lists in `views` (`defineApp({ views: ['public_sessions'] })`) is `<view>.read` in the universe and nothing more: it is how a role reads some columns of a table without being granted the table. The app creates it in its migrations, over its own tables, one view per read with what it needs joined in SQL, since a view is joined to nothing; the boot refuses one over a table of another schema or of Postgres's catalog (`pg_class`) or a materialized view, and one that uses a function but Postgres's own — an extension's only where `viewExtensions` lists it (`['vector']` for pgvector's distances). Every write to one is refused, and a `*.read` wildcard reaches it as it reaches a table. The boot says where a role reads a view over a table it is not granted, or over a table it reads under row rules the view has none of. A JSON column read through one is upgraded where `upgradedColumns` names it under the view.

**11.** Per-principal UI is existence or a served variant, never a conditional.

- An action a principal lacks does not exist in their shell (ring 1). A different shape of the same action is a served variant (ring 2).
- Layouts and components never branch on roles or capability data.
- Ring 1 does the deriving: a canvas's `initial` takes a **candidate list**, and the first id the principal is actually granted mounts — members boot their home, anonymous boots the login, and nobody configures which. An ungranted candidate simply isn't there.

**11a.** Per-principal boot has two hooks, and they are twins.

- `inputs` derives boot **data** — merged over each canvas's static seed, read from action data downstream.
- `seeds` derives boot **instances** — which actions to push onto which canvases, computed from the session and its own reads over the session's wire, ring-1-filtered like every other mount.
- A composed surface (a home, an agent's column) is `seeds` plus a `list` canvas; hand-authoring the same arrangement names it twice.
- Branching chrome on `inputs` is a stopgap where a served variant doesn't exist yet.

**11b.** A page is drawn for whoever asks, and what it has for them is ring 1 like everything else.

- A strip naming the signed-in person is an action a member is granted, on a canvas whose candidates a stranger is granted none of.
- A page never knows less about a signed-in person than the app does, and never keeps a shell for them.
- **Who may keep a drawn page follows from who asked, and from nothing else.** Drawn for nobody, it is the same for everybody and may be cached or written to a file; drawn for somebody, it is theirs.
- No page, route or app declares which. A static build only ever asks for the page as nobody.

**12.** Auth is a session token, nothing else.

- Magic link is the default strategy; there are no username/password pairs in a nisc app if it can be avoided. Login is the anonymous principal's application.
- Session lifecycle is a **capability, not a channel**: login and sign-out are ordinary `fn:` endpoints calling `session.grant(token)` and `session.revoke()`, and the terminal reconnects as the new principal.
- The server consumes sessions and never mints identity.
- A page served by its app does not keep its session: the **browser** does, in a cookie no script can read. Moss writes it in its answer to the socket's upgrade and reads it for two things only — the upgrade from the app's own page, and choosing whose screen to draw. No route answers to it.
- Nothing in an app stores a token: not `localStorage`, not a cookie script can read.
- A sign-in the app answers over HTTP (a redeemed link, a provider's callback) sets that cookie on its response with `sessionCookies(request, token)` and redirects; it never hands the token to the page.
- A terminal that is not a page of its app (a process, another origin) keeps its own token and offers it.

### Schemas

**13.** Everything that crosses a boundary is parsed by a Zod schema at that boundary. `.strict()` on external input.

**13a. Failure keeps its meaning.** A refused or failed read cannot establish that a list is empty, a balance is zero or an operation is allowed. Parse the boundary, then either fail visibly or preserve valid rows with an explicit indication of what is missing where partial results are acceptable. Check both a legitimate empty answer and an unavailable one.

**14.** An action's openable inputs live in its definition's optional `input` field.

- `input` is a JSON Schema — authored in Zod with `.describe()` on every field, converted with `z.toJSONSchema` — of the `data` keys an opener may seed when loading the action.
- The fields are a subset of `data`. No seedable keys, no `input`.
- That schema is the action's public contract, for a nav item, a URL, a command palette, and an agent alike.
- Catalogs curate ids and descriptions and are resolved per principal (moss serves the resolved catalog). They read `input` off the definition, never restate it.

**15.** For any LLM contract, the Zod schema is the single source of truth: constraints in `.describe()`, JSON Schema injected into the prompt at runtime, always minified. No prose "how the DSL works" sections in prompts.

### Code

**16.** `STYLE_GUIDE.md`, beside this file, applies in full, with two app-level overrides:

- It is written for the packages, so its "custom error classes for domain errors" does **not** apply here: an app declares no classes at all and throws plain `Error`.
- "Package prompts serve every app" binds packages, not apps: an app's prompts may be about the app. What an app measures against a package's agent is fixed in that package only in general form (see that section).

Zero-tolerance: `any`, type assertions (`as` and `<T>` — `as const` and `<const>` excepted), non-null `!`, `enum`, classes, default exports, `function` declarations. In an app, the shape check reads these by the compiler (see "Verification"). Deps via `pnpm add` only. Files: `kebab-case.role.ts`.

Declared exception: a file that must match an external module's shape (a shim) may break these rules — it says why in a header comment, and reviewers honor it.

### Versions

`@niscorp/strata`; the why is `packages/strata/DESIGN.md`.

**17.** No package — and no app, where it can help it — runs DDL outside a strata sequence.

- Tables change by APPENDING a migration to their owner's sequence. A migration that has run is history, checksummed in the ledger; editing it makes every database that ran it refuse to boot.
- The first migration of a sequence may be the old `IF NOT EXISTS` DDL verbatim — split with `sqlSteps(ddl)`, never on every `;` — and that is how an existing database adopts.
- An app's own tables are its `<app>.app` sequence, handed to moss in `runtime.tables` — with `TIDE_SEQUENCE` (from `@niscorp/tide/postgres`, the store made `migrate: false`) when it keeps tide's tables.
- A real database's tables change only through `nisc migrate`. A boot checks them and refuses to start while a migration is pending (`migrations: 'verify'`, the default). Only a runtime whose database starts empty every time (PGlite in memory) writes `migrations: 'apply'`.
- The function that opens a runtime migrates nothing, seeds nothing and calls no `cache.init()`: what it changes itself is changed before the step can check it.
- A sequence that has run on a database stays in `runtime.tables` even when nothing uses it any more — the run refuses a ledger that records a sequence nobody names (`UNKNOWN_SEQUENCE`). Its tables go by an appended migration that drops them.
- One app per database schema: a schema has one ledger.
- `nisc migrate` refuses a run that removes a table or column or changes a column's type unless it is given `--allow-removal`, and a run that leaves a view the app lists unreadable at boot.
- Rows an app needs in order to start are written by a migration step, in the same transaction as its tables. A seed that runs at start is for development and demos.

**18.** A grammar change is a migration.

- Changing a schema behind a document kind — nova's actions and layouts, Prism's config, vex's entries, an app kit's component props (`NiscApp.grammars`) — appends to that grammar's sequence: an empty marker for an addition (strict readers must still refuse the newer documents), document steps (a Prism config over ONE node; the grammar's embeddings find every node) for anything else.
- The check refuses the change until it does, and checks every captured document still upgrades and parses. For nisc's own grammars that is `pnpm check:grammars` in the nisc repository. For an app kit's grammar it is the app's own snapshot check, built on `@niscorp/strata/check` (lyceum's `src/dev/kit-check.ts`); nisc ships no such script to an app.
- A grammar version is history — its migrations, and every corpus file captured at an earlier stamp.
- Its snapshot is its fingerprint. When the grammar did not change but what records it did (a validator describing the same schema differently, strata reading it differently), the current version is re-recorded — `pnpm strata:snapshot --rebaseline` in the nisc repository, an app kit's own snapshot script with `--rebaseline` — in a commit that changes nothing else, and only while the corpus passes. Never edited by hand, never answered with a marker.

**19.** Stored and submitted documents carry the stamp they were written at and are upgraded where they are read. Ahead of the reader on any grammar the reader was given is refused (`TOO_NEW`), never guessed at: the reader upgrades first — host before add-on, server before terminal. A JSON column an app reads through vex is upgraded by vex: name it once in `upgradedColumns` ("Using Vex"), not in a function around the read.

**20.** An app's source records its grammars in `strata.lock.json`.

- When a grammar moves: the app's `strata` script runs `upgrade` (`npm run strata upgrade`), which writes the exact expected JSON and a report; edit what it lists; `npm run strata verify` checks the edit against that JSON and only then moves the lock.
- Never edit the lock by hand, and never "fix" an edit toward a green verify by any route but the expected JSON.
- An app whose source is behind fails its checks: the suite of an app made by `npm create nisc` runs `strata status --check` (in the nisc repository, `pnpm check:sources` runs it over the lab apps).

## Using Vex

Read [Using Vex](RECIPES.md#using-vex) and [the worked trio](RECIPES.md#a-worked-trio) before writing entries. D3 and D4 choose the implementation independently. Under Vex, seed deterministic reads and mutations, replay by fingerprint under the caller's policy and keep formatting in Prism. Enforce ownership even for direct replays. With plain endpoints the same ownership, coverage, failure and outcome rules apply at the handler.

## Working patterns

Under moss use reactive reads for changing data on screen. Check another open screen after a write. A refreshed value updates its target without rerunning the original success steps. A channel can signal work such as replacing a composition, or refresh a snapshot where there is no follower. Check who receives it across sessions and processes. See [Working patterns](RECIPES.md#working-patterns) for forms, composition, reconnection and durable state.

## Before working around a limitation

Each of these cost more than the check that would have prevented it. The first three share one shape: concluding the system cannot do something without testing whether it can.

1. **Do not turn a limitation into a principle.** A rule earns its place by naming a case it prevents. A rule justified by analogy to a different rule, when you cannot name the bad thing it stops, is a limitation wearing a principle's clothes. For example: two layout variants for one action genuinely conflict, because a screen renders one; two roles of one person that reach different rows do not — someone can be staff in one place and a member in another.
2. **Test the mechanism before you blame it.** Before documenting a limitation in someone else's package, write the smallest program that demonstrates it. If that program is hard to write, the limitation probably is not real.
3. **Believe the schema over the resolver.** When a resolver contradicts a comment in the schema, the schema is usually right: it was written by somebody thinking about the domain, the resolver by somebody thinking about the code. For example: a schema that keeps two tables apart because one person can be in both is usually right over a resolver that gives each person one role.
4. **Undoing a workaround moves a boundary — say where it went.**
   - When a check fails because the design moved, do not adjust it to match the new behaviour: rewriting a red assertion is exactly where a leak gets let through unnoticed. Work out what the old assertion was protecting, then write the assertion that protects the same thing under the new shape — for example, compare what a member reads against the owner's figure rather than testing for a status code.
   - Re-read the checks that stayed green. A check that asserts a *mechanism* can go on passing while the *consequence* it stood for has inverted. After a change to how far somebody reaches, re-read every assertion that mentions them, not only the red ones.

The habit that catches all four: before building around a constraint, spend five minutes proving it exists. When you take a workaround out, name what it was keeping in place: a workaround that was never needed still moved a boundary while it was there.

## Layout of an app

Keep the manifest's data fields pure, serializable and valid against their schemas. A helper may build data once at module load. Only the resulting data is a portable artifact. A helper used at request time belongs outside `src/app`. The manifest's documented setup and code seams are separate from its artifacts.

Three naming rules make the tree legible, and they're the same rules the artifact library will type its rows by:

- **A folder names the governor** (or, for nova's many kinds, the domain): `charter/` and `vex/` group a library's artifacts; `actions/domains/<x>/` groups a domain's.
- **A suffix names the kind** — the specific artifact type, which is also its library row type: `.action.ts`, `.layout.ts`, `.fragment.ts`, `.prism.ts`, `.entries.ts`. Multi-member kinds (many files, one artifact each) carry it. A file with several artifacts of one kind pluralizes — `issue.actions.ts`, `arrival.layouts.ts` — a legitimate grouping when the artifacts are one feature's set, not a dumping ground.
- **A single-document field is named by the field, no suffix**: `charter.ts`, `assignments.ts`, `behaviors.ts`, `resources.ts`, `app.ts`. There's only one — nothing to disambiguate. Index files that assemble a kind are named for it: `action-catalog.ts`, `layout-variants.ts`.

There is deliberately **no library suffix** (`.vex.ts`, `.charter.ts`): the suffix names the kind, not the governor — the governor is the folder. `.action.ts` is not `.nova.ts`.

See [the project tree and reference apps](RECIPES.md#layout-of-an-app) for paths, renderer placement, sibling services and examples.

### When the app has optional features

Give each feature an owner for its artifacts, tables, writes and checks. Declare allowed dependencies. The core works without optional features. Compose them at setup through narrow contracts for reads, contributions and effects. Each owner supplies its own writes, including its part of a shared transaction. Keep a feature's settings and extensions to another owner's rows in its own tables.

Check a supported configuration with the feature absent as well as present. Inspect imports, writes, triggers, migrations and grants. A dependency check should reject new violations and flag obsolete allowances. A small app with no optional parts needs no feature registry.

## Order of work

For a new app, follow these steps. If a scaffold already exists, confirm the choices it recorded and interview for what remains open.

1. **The interview** (see "Before any code") — every decision answered, delegated by name or derived, recorded in `PLAN.md` with scope, data model, and roles.
2. **Scaffold** — manifest + runtime + terminal (moss), or boot + shell factory (degrade); canvases + empty registry; one placeholder action renders. `npm create nisc` makes exactly this — every app it can make is made, installed and checked by CI — and writes `PLAN.md` with D1 and the renderer answered and the rest open; the interview (step 1) is then about what it left open.
3. **Kit** — primitives against a kitchen-sink action; lock the look before any real feature.
4. **Data layer** — per D2/D3: schema, seed, entries, behaviors; prove one read end-to-end.
5. **Actions** — domain by domain: list → detail → form; chrome and routes as they're needed; new action ids granted in the charter as they're minted.
6. **Writes** — per D4. Prove a round trip through the writer, persisted state and another reader. Exercise refusal, repeat and recovery wherever applicable.
7. **Checks and polish** — a check per feature, including empty, pending and failed states. Verify the interactions people depend on.

Each step ends with its relevant checks passing and a change review. Follow the app's cadence for the complete suite.

## Verification

Every feature ships a headless check in `src/dev/`. Boot the real manifest with a development runtime or the actual client shell factory. Dispatch events and assert the resulting data and rendered tree (`@niscorp/nova/reflect`). Report each assertion and exit nonzero on failure. Keep the shell, policy and persistence under test real. Use a controlled stand-in at an external boundary to force outcomes such as a timeout after acceptance.

Run each check in a separate process with its own fresh database. Include representative existing histories where they matter. Register checks in the suite (`src/dev/all-checks.ts` under `nisc check` in a generated app). Compare the files with what actually runs. List separate or live checks and why they are separate.

Run the app's shape check. A generated app uses `runShapeCheck` from `@niscorp/cli/shape` for rule 16, formatting, role and kit access, code in the artifact tree and the reasons for function endpoints. Inspect the inputs and allowances. Include fragments that declare endpoints and the actual entries when applicable. Check artifact purity and schema validity separately.

Add the [verification layers](OPERATIONS.md#verification-layers) the change needs. A shell alone cannot demonstrate browser adoption or database locking across processes. Before a release, review the candidate and the recovery path using [REVIEW.md](REVIEW.md).
