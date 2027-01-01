# create-nisc

## 0.12.11

No changes in this release.

## 0.12.10

No changes in this release.

## 0.12.9

No changes in this release.

## 0.12.8

No changes in this release.

## 0.12.7

No changes in this release.

## 0.12.6

No changes in this release.

## 0.12.5

No changes in this release.

## 0.12.4

No changes in this release.

## 0.12.3

No changes in this release.

## 0.12.2

No changes in this release.

## 0.12.1

No changes in this release.

## 0.12.0

No changes in this release.

## 0.11.10

No changes in this release.

## 0.11.9

No changes in this release.

## 0.11.8

No changes in this release.

## 0.11.7

No changes in this release.

## 0.11.6

No changes in this release.

## 0.11.5

### Patch Changes

- 360da0b: The application rulebook covers changes to existing apps, complete reads, guarded writes and recovery after failure. The package now ships worked patterns in `RECIPES.md` and verification and deployment guidance in `OPERATIONS.md`. `REVIEW.md` and the read-only reviewer in new apps distinguish change, architecture and release reviews, with findings ranked by impact and evidence. An app made earlier has its own `.claude/agents/nisc-reviewer.md`, which names parts of `REVIEW.md` that are gone: replace it as `UPGRADING.md` says.

## 0.11.4

No changes in this release.

## 0.11.3

No changes in this release.

## 0.11.2

No changes in this release.

## 0.11.1

No changes in this release.

## 0.11.0

### Patch Changes

- c2d3c7c: A folder that is a file, inside a file, or with a file where the app needs a folder (a file named `src`) is refused with a sentence that names it, and nothing is written; before, it failed with Node's own ENOTDIR, sometimes after writing part of the app.
  An `item.json` of the wrong shape is refused when the templates are read, with the file and the field named.
- 7842b56: Its source is made of modules (`command`, `generate`, `catalog`); the command, its exports and the apps it makes are the same.
  The question asked about a folder that is not empty says it `already has` that many things in it; the README and the templates' comments and words are reworded to match.
  A new app behind moss (classic or model-first) checks that its charter reads every key it is given: `npm run check` fails on a misspelt key such as `denny`. Apps made before are not changed.
  A `.gitignore` that is a folder, or an `.env` that is a folder when the app asks for keys, is refused with the sentence that names what is in the way, and nothing is written; before, it failed with Node's own EISDIR.
  An `.env` that already sets a key as `NAME = value` or `export NAME=value` no longer gains an empty `NAME=` after it when the key is left empty, which hid the key from Node. A key that is given is added as before.
  The "Next" lines quote a folder whose path has a space or a shell character: `cd "with space\app"`.
  The README's `env` row names an option's `hint`, which the question shows.
  A new model-first app reads its own `.env` wherever the command is run from (`nisc build --root app` from the folder above found no key before).
  A new model-first app's words match its code: the `ask` function's description says it is sent `{ asked }`, and its AGENTS.md names `begin` and `said` and counts the tour's places right.
  A new model-first app's PLAN.md lists, as open, who may ask the model: as made, everyone (`public`), so anybody who reaches the deployed app spends the Groq key; its AGENTS.md says the same under "Deploying".
  A new app behind moss no longer depends on `@niscorp/tide`, which nothing in it imports; an app that wants tide adds it.
  A new app has `@niscorp/cli` as a dependency, and an own-shell DOM app `jsdom` (its `nisc.config.ts` imports it), so a host that installs the dependencies alone can `npm start` it. An own-shell React app keeps `jsdom` as a dev dependency, for the build's check.

## 0.10.0

No changes in this release.

## 0.9.6

### Patch Changes

- 686e9c7: **`$localeDate` takes its zone from the source, and Prism's grammar is at version 4.** `options.timeZone` is a node, as `value` and `locale` already were: `{ "timeZone": { "$ref": "$.zone" } }` words a date where its reader is, so one mapping serves every zone instead of one config per zone. A written zone works as before and is still folded at compile time; a config with a bound zone compiles to one fingerprint, and `execute` reads the zone from each source.

  A zone written in the program is still text or it is refused as the config is read, as before (`E_SCHEMA`, its message now naming both forms a zone may take); what is new is an op there that reads one. The JSON Schema (`getConfigJsonSchema`, a profile's) says only "a node" at `timeZone` and does not carry that rule, as it does not carry a `$ref` path's; `validate` and `compile` do. The form an error message shows for `$localeDate` reads `"timeZone"?: <node>`. A zone `Intl` does not know, written or read — or a bound one that is not text, `null` included — is refused with `E_TYPE` at `$localeDate.options.timeZone`, saying what it got. An unknown written zone used to escape as a bare `RangeError` from `Intl`; it is now a `PrismError`, which is still an `Error`. The zone is looked at after the date, so a bad date is still `E_DATE_INVALID` whatever the zone, and a written zone spends no step of the budget, as before.

  **A locale tag `Intl` cannot read is refused the same way.** `$localeDate` and `$localeNumber` refuse text `Intl` cannot read as a locale tag (`"en_GB"`), written or read, with `E_TYPE` at `locale`, where it escaped as a bare `RangeError`. It is looked at after the date, so a bad date is still `E_DATE_INVALID`; where both the zone and the locale are bad, the zone is refused first. A well-formed tag `Intl` has no data for is read as before. `$localeMoney` is unchanged: it still prints the code beside the amount for a locale it cannot read, with a divisor of 100 whatever the currency, which DOCS.md now says.

  **The grammar.** `nisc.prism` goes from 3 to 4 with one migration that rewrites nothing: this is an addition, and a reader at 3 must refuse a config with a bound zone.

  **What to change:** an app that keeps Prism configs in its source moves its stamp: `npm run strata upgrade`, then `npm run strata verify`. There is nothing to edit; `strata.lock.json` goes to `nisc.prism 4`. A config written before parses to exactly what it did, so a compiled IR's fingerprint does not move. An app made by `create-nisc` from this release starts at `nisc.prism 4`.

## 0.9.5

No changes in this release.

## 0.9.4

### Patch Changes

- fddbeaf: A model-first app answers each message with a turn of a conversation: a sentence, and up to three of the app's cards under it, filled in. It no longer rewrites the screen area by area.
  - **One run of the model a message.** gpt-oss-120b on Groq, as a cortex agent, is told the cards the person may be shown, the last four turns and the message. The answer is checked — every card one the app has, its input one its schema takes, nothing shown twice — and sent back when it fails, five tries in all. Jev and the TypeSafe key are gone, and so are streaming, the reads, writes and arrangements in the prompt, and the bypass around moss that swapped layouts.
  - **The conversation is in the dock**, above the screens and the line to ask in. The question shows at once, still being answered; messages are answered one at a time, in order; a turn and its cards never take a step Back. The conversation lasts as long as the person's shell. An answer that does not come is a turn saying why.
  - **A screen is its cards, one under another**, the ones the person's roles reach, opened from the dock or by a card's link. The arrangements, the six areas and the answer stack with back and forward are gone.
  - **The kits** lose `Area`, `Menu` and the `summary` button tone, which only the old model-first used, and gain `Talk`, the conversation's scroll box.
  - **AGENTS.md** says how the assistant answers, how to remove the tour, and the first steps from there to a full app. `live-ask` fails on a miss.

  **What to change:** nothing. An app already made keeps its files; this is what `npm create nisc --model-first` makes from now on.

## 0.9.3

No changes in this release.

## 0.9.2

### Patch Changes

- af2ea3c: The README says a new app runs four checks (the shape check included), what removing the model-first tour takes, and that every app gets a README and the `nisc-reviewer` agent. A classic app's PLAN.md names the shape check among its checks.

  **What to change:** nothing. Documentation only.

## 0.9.1

### Patch Changes

- a7b2a05: A shape check, `runShapeCheck` from the new entry `@niscorp/cli/shape`: it reads an app's source and its actions for what its own checks cannot see — rule 16 by the TypeScript compiler, formatting outside Prism, roles read in server code, the kit reading files, the address or the document, code in `src/app` called while the app runs — and fails on every server function an action calls that the app has not named with why it is not a vex read or write. What an app allows, it names per rule and per file, each with its reason. It reads with the app's own TypeScript (6.x) and adds no dependency.

  `create-nisc` writes it into every app as `src/dev/shape-check.ts`, run by `npm run check`. The rulebook's "Verification" and `REVIEW.md` say what it does.

  **What to change:** nothing; an app that does not call it is not checked. To check an app made before this, copy `src/dev/shape-check.ts` from a new one, add it to `src/dev/all-checks.ts`, and name what it reports.

- 8fa42d1: Every app it makes ships a reviewer: `.claude/agents/nisc-reviewer.md`, a Claude Code agent with read-only tools that follows `node_modules/@niscorp/nisc/REVIEW.md` and reports by rule number. The app's `AGENTS.md` says to run it after each step of the order of work.

  The model-first tour now reads data the way an app should: its new packages card replays the vex read `guide/packages` over the app's own `packages` table, whose rows a migration step writes, and the read's Prism `mapping` words each row. The charter grants `packages.read` to `public`, the reads-and-writes card shows that entry, and "Remove the tour" in the app's `AGENTS.md` lists what goes with it.

  **What to change:** nothing. An app made before this can copy `.claude/agents/nisc-reviewer.md` from a new one.

## 0.9.0

### Patch Changes

- 2780c56: A moss app's `nisc.config.ts` hands over `app` and `runtime`, so `nisc migrate` works the day the app moves to a real database; `boot` uses the same `runtime`, so the tables `nisc migrate` applies are the ones the boot checks. The in-memory runtime writes `migrations: 'apply'` and no longer calls `cache.init()`.

  AGENTS.md rule 17: a real database's tables change only through `nisc migrate`; a boot checks them; only a runtime whose database starts empty every time writes `migrations: 'apply'`; every sequence that has run stays in `runtime.tables`; one app per database schema.

  **What to change:** an app already made from the moss template writes `migrations: 'apply'` in its in-memory runtime when it takes this release (see the moss changeset): without it, its boot refuses with `PENDING`. A new app gets all of the above.

## 0.8.12

No changes in this release.

## 0.8.11

No changes in this release.

## 0.8.10

No changes in this release.

## 0.8.9

No changes in this release.

## 0.8.8

No changes in this release.

## 0.8.7

No changes in this release.

## 0.8.6

No changes in this release.

## 0.8.5

No changes in this release.

## 0.8.4

No changes in this release.

## 0.8.3

### Patch Changes

- 2757814: A model-first app's AGENTS.md now names every helper in `src/dev/live-ask.ts` that only the tour's cases use (`at`, `listOf`, `tour`), so following its "Remove the tour" list leaves nothing of the tour behind. Its "the model never presses anything" line no longer gives the tour's checklist as its example.

## 0.8.2

### Patch Changes

- 49a4766: `npm create nisc` makes an app from items instead of four whole templates. Each answer is a folder under `templates/` — `moss` or `page`, `react` or `dom`, and the kind of app — with its files, its files for another item (`with/<item>/`), its `package.json` fragment, the keys it asks for and its lines in AGENTS.md and PLAN.md; the questions are `templates/questions.json`. The command names no item, so a new kit, shell or kind of app is a new folder, and its flag follows from it. The four apps it made before come out as they were, but for a sentence: the welcome screen no longer says which kit draws it, PLAN.md's scaffold step says "the files `npm create nisc` wrote", and AGENTS.md's line for `nisc.config.ts` is one sentence for both shells.

  An item that needs keys asks for them masked, after the questions, and writes them to `.env` (`.env.example` gets the names); with no terminal they are read from the environment, never from a flag. `--workspace` keeps `workspace:^` ranges, for an app made inside the nisc repository.

- 49a4766: `npm create nisc` asks who leads. **Model-first** (`--model-first`) is a moss app where a person types a message and the answer is a screen: up to six canvases, each an action opened with an input, on the areas of an arrangement (`src/app/arrangements.ts`) or a grid the model writes. One dock at the bottom holds the screens, a chip naming the answer shown with back, forward and every answer to go back to, and the line to ask in.

  Jev, a fast decision model, reads the message and the open screen and says which actions likely belong; gpt-oss-120b on Groq composes the screen as a cortex agent, naming only the areas that change, and its reply is checked against the app's actions, their input schemas and the arrangements, and corrected inside the run when it does not hold. The answer streams in. What a person presses, ticks and picks stays on the screen, the model sees it, and an answer gone back to shows it as it was left. A card's link opens a screen at once; only what is typed, or a thing to ask pressed, goes to the model. Every message is recorded as a run for each model it went to, through `session.recordRun`. It asks for its keys — Groq, and TypeSafe for Jev — and writes them to `.env`.

  The app starts as a tour of nisc: five screens of cards to read, and a counter, a checklist and a quick check to use, which the model can fill in too. Its AGENTS.md says how to remove the tour — a folder, a check, and edits in five files — and what to build next. The checks run the loop offline with a scripted decision model and chat model, and `src/dev/live-ask.ts` asks the real models a run of cases.

  Both kits gain the components it uses — a frame, the dock, a menu, a grid and its areas, a card, code, points, steps, a checkbox, an input and the line to ask in — and a classic app has them too. The stylesheet gains their look. `src/dev/strata.ts` is each kind's own: a model-first app's also records its frame and arrangements.

## 0.8.1

No changes in this release.

## 0.8.0

No changes in this release.

## 0.7.0

No changes in this release.

## 0.6.1

No changes in this release.

## 0.6.0

No changes in this release.

## 0.5.0

No changes in this release.

## 0.4.0

No changes in this release.

## 0.3.3

### Patch Changes

- 78a563f: A new app's terminal entry is `browserEnv()`, and AGENTS.md rule 12 says where a session is kept: in the browser's own cookie, which no script can read — not in `localStorage`, and not in a cookie copy.

  The rule used to tell an app that draws its pages on the server to keep a script-readable copy of the session token in a cookie (`browserEnv({ cookie: true })`) and to have every sign-in handoff store that copy too. moss now keeps the session itself, where the page cannot reach it, so the rule says the opposite: nothing in an app stores a token, and a sign-in the app answers over HTTP sets the session cookie on its response (`sessionCookies(request, token)`) and hands the page nothing. D5 and check 6d follow.

  **What to change:** nothing in an app that exists — `browserEnv({ cookie: true })` still compiles, and the option does nothing now.

## 0.3.2

No changes in this release.

## 0.3.1

### Patch Changes

- fe30458: Every package exports its `package.json`, so an app can say which version of a package it runs by reading it from the package:

  ```ts
  import prism from '@niscorp/prism/package.json' with { type: 'json' };
  prism.version; // the version that is installed, not the range that asked for it
  ```

  Until now the `exports` map hid it, and the only way to the version was a path into `node_modules`. `check:packages` installs the tarballs and reads every package's version this way.

  **What to change:** nothing. An app that read a version by path can read it by name.

## 0.3.0

### Patch Changes

- de6d980: A fix for the last fix: `nova:head` is the document's `<head>`, and holds what a head holds. 0.1.4 gave it five props (`title`, `description`, `image`, `kind`, `structured`) and wrote tags from them, which closed a head to whatever nova had been taught: no `og:image:alt`, no `og:type` but two, no whole address inside structured data. That was wrong, and it is replaced, not extended. The maintainer withdrew 0.1.4's props on 2026-10-04; this ships as a patch on that decision.

  **What to change** (only an app that used 0.1.4's props): a `nova:head` node no longer takes props. Write its children instead — `nova:title`, `nova:meta`, `nova:link`, `nova:script` — each with the element's attributes as its props. `{ title: X }` becomes `{ component: 'nova:title', children: X }`; `description` becomes `nova:meta` with `name: 'description'`; `image` and `kind` become `nova:meta` with `property: 'og:image'` and `property: 'og:type'`; `structured` becomes `nova:script` with `type: 'application/ld+json'` and `data`. `og:title` and `og:description` are no longer written from the title and description: say them if they are wanted. An address is written as given — a picture's is not made whole from `site`. Code that called `headOf`, `placeHead` or `createTitleKeeper`, or read `head` off `renderDocument`'s result or a route report, takes the new shapes below.
  - **nova** — a head's children are the elements a head holds, named as HTML names them, and **a child's props are that element's attributes, written as given**: nova keeps no list of them, so any `name`, `property` or `rel` can be said. Nothing in a head is drawn on the screen and no name has to be registered. With more than one head on a screen they are read in the order the screen is drawn, and an element that says the same thing as an earlier one (the title, a `<meta>` of that name or property, the canonical address) takes its place; anything else stands beside its like. What runs or styles is refused, left out and named: a script a browser would execute (`nova:script` is a data block — a JSON `type`, never a `src`), a stylesheet, `http-equiv`, a handler attribute. `headOf(api)` returns `{ elements, actions, refused }`. In `@niscorp/nova/document`, `placeHead(html, elements, { site, path })` writes them — an element takes the place of the tag that said the same thing, where it stood; what it wrote is marked `data-nova-head`, and a tag that gave way is kept inert in a `<template data-nova-own>` — and `createHeadKeeper(document)` replaces `createTitleKeeper`: the whole head follows the screen in the page, and the document's own tags come back when the screen stops saying them. Removed: the five props, the `Head` and `HeadProps` types, `createTitleKeeper`.
  - **cli** — `build`, `export` and `start` write each path's head from those elements. A head that holds what it may not fails the path, like any other check. `site` still gives every path its own canonical address and `og:url`; it no longer touches a picture's address.
  - **moss** — `renderDocument` and `exportDocuments` do the same from the snapshot (`head` on the result is `{ elements, actions, refused }`; a refusal is logged and left out), and the terminal keeps the whole head off the wire.
  - **create-nisc** — the two own-shell templates write their welcome screen's head this way.

  **Where a script goes:** in the app's own `index.html`, which holds anything and from which every page is written, or in the kit component that needs it. A layout is data and does not carry one.

- f1cec45: A Prism config that validates no longer names an op Prism does not have. `validate` accepted `{ card: { $fetch: … } }` and `{ $eval: "…" }`: the plain-object branch refused only the names of ops that exist, so any other `$` key passed as a template key. Such a config could be stored — an endpoint request, a vex mapping, a strata migration — and then failed every time it was evaluated (`E_NODE_SHAPE`, "Unsupported node shape").

  A key that starts with `$` is now an op's name and nothing else. The template branch refuses every `$` key — the rule the evaluator already held — so `validate` reports it with the key and where it is (`card.$fetch: Not a Prism op. A key that starts with "$" names an op; data with such a key goes in $const.`), and `evaluate` and `compile` fail with `E_SCHEMA` before anything runs. An op's name used as a template key keeps its own message. `E_NODE_SHAPE` is left for a tree that never went through the schema: an IR handed to `execute`. Adding an op no longer takes a key away from templates.
  - **prism** — the change, and a grammar narrowing: `nisc.prism` 2, a marker with no document step (a key that never evaluated has nothing to be rewritten to). `$` keys that are data are untouched: a `$const` payload, `$with` names, `$renameKeys` and `$fromEntries` keys. The JSON Schema's template key pattern is `^(?!\$)` instead of a list of every op.
  - **nova, vex, moss, loom, cli, nisc** — no change of their own. They depend on prism and are released with it, so the set installs together; the configs they hand to prism (endpoint `request` and `response`, `$prism` bindings, vex mappings) are held to the same rule.
  - **create-nisc** — the templates' sources are recorded at `nisc.prism` 2.

  **What to change:** in a config with a `$`-prefixed key that is not a Prism op, remove the key — or put the object in `$const` if it is literal data. An app that keeps a `strata.lock.json` runs `pnpm strata upgrade`, then `pnpm strata verify`; there is nothing to edit unless it has such a config. Everything else: nothing.

  BREAKING — approved by moccadroid, 2026-10-04: a config with a `$`-prefixed key that is not a Prism op no longer validates, compiles or evaluates — also where evaluation never reached the key (an untaken `$case` branch, a short-circuited `$or`, a `$map` body over an empty array), which used to work. A vex seed mapping with one fails when it is seeded, at boot, instead of on each replay. Code that matched `E_NODE_SHAPE` from `evaluate` gets `E_SCHEMA`. The `@niscorp` packages that depend on prism move with it, so an app moves them together (`@niscorp/nisc` 0.3.0).

## 0.2.4

### Patch Changes

- af903c6: A page's head is its screen's own. `nisc export` wrote every path with the built `index.html`'s `<head>`, so a site with more than one page shipped each of them under the front page's title, description, preview card and canonical address.

  What a screen says about itself is now a node in a layout: nova's `nova:head`, with `title`, `description`, `image`, `kind` and `structured` bound to the action's data like any other node's props. It draws nothing — no adapter builds an element for it, no registry has to hold it, and a component is never handed one as a child — and it rides in the render tree, so it reaches a shell in the page, a snapshot a server drew and the trees on a wire alike. `headOf(api)` reads it off any of them; with more than one on the screen the last one speaks.
  - **nova** — `HEAD_NAME`, `HeadPropsSchema`, `HEAD_META`, `headOf`, `isHeadNode`; and `@niscorp/nova/document`: `placeHead` writes a head into an HTML document (the tag that said the same thing is replaced, a missing one is added before `</head>`, everything else is left as it was; values are escaped) and `createTitleKeeper` keeps a tab's title on it. The DOM, React and Vue adapters keep the title on the head as the screen moves, and give the page's own back when the screen has none.
  - **cli** — `build`, `export` and `start` write each path's document with its screen's head. "Same twice" also fails a boot that says a different head the second time, and the route table says whose head each path goes out with once an app has one. New config field `site`: the address the site is served at. With it every path says its own canonical address (`<link rel="canonical">`, `og:url`) and a head's picture gets a whole address; a build with several paths, a canonical tag in `index.html` and no `site` says so.
  - **moss** — `renderDocument` and `exportDocuments` do the same from the snapshot (`site` on the config, `head` on the result), and the terminal keeps the tab's title off the wire for every render target.
  - **create-nisc** — the two own-shell templates say their welcome screen's head.

  **What to change:** nothing. An app with no `nova:head` node and no `site` is built, served and drawn exactly as before. An app that rewrote its exported files to give each page a head can delete that step: put the node in the layout and set `site`.

## 0.2.3

No changes in this release.

## 0.2.2

No changes in this release.

## 0.2.1

### Patch Changes

- d24bce8: The package no longer carries the templates' local `.turbo` logs or a stale build chunk, and `check:create` holds its tarball to the templates as source and nothing built or local.
