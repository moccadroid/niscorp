# @niscorp/cli

`nisc` — the command for a nisc application.

```bash
pnpm add @niscorp/cli
```

A dependency, not a dev dependency, when `nisc start` serves the app: a host
that installs the dependencies alone must still have `nisc`. So is what
`nisc.config.ts` imports.

A new app starts with `npm create nisc`, which writes the `nisc.config.ts`
described below.

```bash
nisc dev       # the app's dev server
nisc build     # bundle the app, draw every path, and check what was drawn
nisc export    # build, then write every path as a file — the site as a folder
nisc start     # serve the built app, each path's first screen drawn
nisc check     # the app's check suite
nisc migrate   # apply the tables' pending migrations, if the app's entries fit the result — the only command that changes a real database
```

An app is one of two things, and the command runs both. **Behind moss**, the
shell lives on the server and the page is a terminal. **With its own shell**,
the shell lives in the page and there is no server at all. Either way the first
thing a browser — or a crawler — receives for a path is that path's screen, as
markup.

## What an app writes

One file at its root, `nisc.config.ts`, exporting `project` — what only the app
knows. Which of the two it is follows from what it hands over.

### An app behind moss

```typescript
import type { NiscMossProject } from '@niscorp/cli';
import { renderSnapshot } from '@niscorp/moss/terminal/react/server';
import { boot } from './src/server/boot';
import { buildRegistry } from './src/ui/registry';

const registry = buildRegistry();

export const project: NiscMossProject = {
  // how it stands up — the same boot its dev server and its checks run
  boot: async () => {
    const { server } = await boot();
    return { server, close: () => server.close() };
  },
  // how one of its screens is drawn to a string
  draw: (snapshot) => renderSnapshot({ snapshot, registry }),
};
```

Everything else is read off the booted app: which paths exist (`/`, and every
page in the manifest), and what each one needs once it has been drawn.

| Field | |
|---|---|
| `boot` | stand the app up: `{ server, close? }`; `nisc` then calls `server.checkFunctions()` (`nisc dev` once `routes` are registered, `nisc start` once `routes` and the site are mounted), which refuses an action calling a function the app does not have before anything is drawn or served |
| `draw` | a terminal that draws a screen to a string (moss's `terminal/react/server`, `/vue/server`, `/dom/server`) |
| `htmlAttributes?` | what the kit would put on `<html>` from an effect (a palette, a scheme) |
| `site?` | the address the site is served at (`"https://example.com"`). With it, every path's document says its own canonical address — see "The head of each page" |
| `paths?` | the paths to build. Default: `/` and every page whose path has no parameter. A page like `/docs/:slug` has as many paths as there are rows — list them here (`server.executeAs` runs a seeded read as a charter role) |
| `routes?` | routes of the app's own (a sign-in handoff, a webhook): `nisc start` registers them before the site, and `nisc dev` registers them too, for the paths `dev.owned` sends to the app server |
| `dist?` | where the bundler writes the terminal (default `dist`) |
| `stylesheet?` | where the built page's stylesheet goes: `'page'` (the default — written into `index.html`, see `nisc build`) or `'file'` (left as the bundler linked it) |
| `checks?` | the check suite `nisc check` runs (default `src/dev/all-checks.ts`) |
| `app?`, `runtime?` | what `nisc migrate` needs: the manifest, and a function that opens the environment it runs on (`NiscRuntime`, plus `close` if there is something to let go of) |
| `tokenKey?` | the wire's token key, when it is not `nisc.token` |
| `dev?` | what only `nisc dev` uses: `dev.signIn(server, who)` mints a token for `/dev/as/<who>` (`null`: nobody of that name); `dev.signInFromNetwork`, `dev.watch` and `dev.owned` are handed to moss's dev plugin |

### An app with its own shell

No moss, and none installed. The config hands over the app's own boot — **the
same one its browser entry runs** — and the two ends of a drawn screen:

```typescript
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { NiscShellProject } from '@niscorp/cli';
import { boot } from './src/boot';
import { Screen, adopt } from './src/ui/screen';

export const project: NiscShellProject = {
  // one fresh shell per call, for one path — and nothing else is handed in
  shell: async ({ path }) => {
    const app = await boot();
    return { shell: app.shell, close: () => app.db.close() };
  },
  // draw it to markup, where there is no browser
  draw: (shell) => renderToString(createElement(Screen, { shell })),
  // pick the markup up — the call the browser entry makes (hydrateRoot)
  adopt,
};
```

The browser entry does the same two things in the page — boot, then adopt:

```tsx
const app = await getApp();
if (root.hasChildNodes()) {
  await shellSettled(app.shell);      // reach the screen the file contains
  adopt(root, app.shell);             // hydrateRoot(root, <Screen shell={shell} />)
} else {
  createRoot(root).render(<Screen shell={app.shell} />);   // dev: nothing was drawn
}
```

`draw` and `adopt` are the adapter's: `react-dom/server` + `hydrateRoot`,
`vue/server-renderer` + `createSSRApp().mount`, or — no framework in the page
at all — nova's DOM adapter, `renderToString` from
`@niscorp/nova/adapters/dom/server` + `mountShell`.

| Field | |
|---|---|
| `shell` | one fresh copy of the app's shell for `{ path }`: `{ shell, close? }`. Called several times per path — it must not memoize |
| `draw` | the shell, drawn to a string |
| `adopt` | `(root, shell)` — the page picking the markup up |
| `htmlAttributes?` | what the kit would put on `<html>` from an effect |
| `site?` | the address the site is served at (`"https://example.com"`) — see "The head of each page" |
| `paths?` | the paths to build (default `/`) — an app that maps paths to actions lists its own |
| `waitMs?` | how long a build waits for a screen to be whole (default 5000) |
| `dist?`, `stylesheet?`, `checks?` | as above |

The built `index.html` must contain the empty root, `<div id="root"></div>` — that
is where a screen goes. The adoption check needs a DOM: `jsdom`, installed in
the app.

### The head of each page

Either kind. A page's `<head>` is a node in a layout — nova's `nova:head` —
and its children are the elements a head contains, bound to the action's data
like everything else on the screen:

```typescript
{ component: 'nova:head', children: [
  { component: 'nova:title', children: '{{$.page.title}} · the site' },
  { component: 'nova:meta', props: { name: 'description', content: '$.page.lead' } },
  { component: 'nova:meta', props: { property: 'og:image', content: '$.page.card' } },
  { component: 'nova:link', props: { rel: 'alternate', type: 'application/rss+xml', href: '/feed.xml' } },
  { component: 'nova:script', props: { type: 'application/ld+json', data: '$.page.about' } },
]}
```

A child's props are that element's attributes, written as given — any `name`,
`property` or `rel`; nova keeps no list. Nothing in a head is drawn on the
screen, nothing is registered, and no code is written.

`build`, `export` and `start` read the elements off the screen they drew and
write them into the built `index.html`'s `<head>`. An element takes the place
of the tag that said the same thing — the `<title>`, a `<meta>` of that name or
property, the canonical address — where that tag stood; anything else is added
after what is there. Everything the screen does not speak of is left as
`index.html` has it. A path whose screen has no head goes out with
`index.html`'s own, and a build of an app that has one somewhere says which is
which.

Two things in a written file are for the page itself, which goes on living
after the file is read: what the screen said is marked (`data-nova-head`), and
a tag that gave up its place is kept, inert, in a `<template data-nova-own>`.
When the screen moves on to one that no longer says it, the document's own
comes back.

**What a head may not contain fails the build.** A layout is data: a script a
browser would run, a stylesheet, `http-equiv`, a handler attribute are refused,
and the path is not written. Those go in `index.html` — the app's own file,
which may contain anything — or in the kit component that needs them.

**Where a page lives.** `site` in the config is the address the site is served
at. With it, every path's document says its own canonical address
(`<link rel="canonical">` and `og:url`), head or no head. Without it,
`index.html`'s canonical tag goes out in every file as it is — which, for every
path but one, names another page. A build with more than one path says so.

An app with no head node and no `site` is built exactly as it was before
either existed.

The config is TypeScript, loaded with the app's own `tsconfig.json` — path
aliases included. `nisc.config.mts`, `.js` and `.mjs` are found too. A config
that hands over both `boot` and `shell` has not said which it is, and is
refused.

## `nisc build`

**Either kind: the stylesheet goes in the page.** A drawn page arrives as
markup, and a browser paints none of it until it has the stylesheet — as a file
of its own, a second round trip before the first paint. So once the app's vite
has bundled, the `index.html` it wrote has each stylesheet it links written
into it as a `<style>`, and one response paints the page. It is done once, to
the file in `dist/`, so `build`, `export`, `start` and moss's document all hand
out the same head. The stylesheet's own file stays in `dist/`.

```
nisc: /assets/index-DALMMv7I.css is in the page (0.7 kB) — one response paints it
```

A link is left as it is, and the build says why, when moving the stylesheet
could change what it means: the link says more than where the file is (a
`media`, a `title`), the file is not in `dist/` (another origin, a vite `base`),
or the stylesheet names another file relative to itself (`url(font.woff2)`,
`@import`). Vite writes those as absolute paths, which survive.

`stylesheet: 'file'` in the config turns it off — what an app needs when its
host sends a `Content-Security-Policy` that forbids inline styles. With
`--skip-bundle` the page is taken as it is: whoever built it finished it.

**An app with its own shell.** Bundles the app, then for every path boots it,
draws it, and checks what it drew:

```
  Route  First screen
○ /      drawn · whole · same twice · adopted   (todo-list, topbar)
         opened with todo-list.loadTodos (/api/query), topbar.loadStats (/api/query) — in the file as answered at build
         can still call todo-list.completeTodo (/api/todos/{{$.toggleId}}/done), todo-list.loadTodos (/api/query)
         waits on todos-changed
```

| Check | Fails the build when |
|---|---|
| **drawn** | the boot threw, or the screen drew to nothing |
| **whole** | something was still loading when `waitMs` ran out — a file that says "loading" is not the page |
| **same twice** | a second boot drew different markup, or said a different head (it says where they part) — the page's boot would not match the file |
| **adopted** | inside a DOM, a third boot ran the app's own `adopt` over the markup and the adapter complained: a hydration error, or a rebuilt root that is not what it was handed |

And one that is true by construction: `shell` is handed a path and nothing else,
so a file is only ever the screen **as nobody in particular sees it**.

What cannot be failed is reported, read off the actions on the first screen:
which endpoints it **opened with** (their answers are in the file as they were
at build — if one answers differently in the page, the page's shell draws that
part again), which it **can still call**, and which channels it **waits on**.
All of those keep working: the shell is in the page.

Exit code 1 if any check failed.

**An app behind moss.** Bundles the terminal (the app's own vite), stands the app up, draws every path
once **for nobody**, and prints how each one is served:

```
  Route   What        Served as  Because
● /       the app     server     auth.login: a person can act on it
                                 auth.login: it calls the function endpoint "enter", which is code
○ /about  page about  file       nothing on it can still happen

○  file    drawn once, for nobody in particular; nothing on it can still happen
●  server  something on it can still happen; it wants moss behind it
```

The verdict is not configured anywhere. It is read off the actions mounted on
each path: a trigger a person can fire, a field they can type in, a channel the
screen waits on, a read that keeps answering, a function it calls. A path with
none of those is finished the moment it is drawn. A read made while the page
opened is named too ("drawn with …") — its answer is in the file as it was at
build.

Exit code 1 if a path could not be drawn at all.

After the table, the build names what the app's charter does not read as
written — a misspelt key such as `denny`, which grants what it meant to take
away — one line each, from the server it booted. The app runs, so the exit code
does not change; an app that wants its check to fail on them reads them with
`verifyApp` from `@niscorp/moss`, as the check of an app `npm create nisc`
makes does.

## `nisc export`

`nisc build`, then the site as a folder (`out/` by default, `--out <dir>`): the
bundle, and one `index.html` per path — `/` at the top, `/about` at
`about/index.html` — which is what any static host serves for that path.

Every export is first written whole into a fresh folder of its own,
`.nisc-export-<process>-<id>`: for `out/`, in `node_modules/.cache/nisc/` under
the app's folder, where git does not look; for a folder named with `--out`,
inside that folder. Only when every file was made there is anything
already in the export's folder touched. A path whose file the system will not
make (on Windows, `/a:b`), or whose file would land outside the export's folder
(on Windows, `/a\..\..\x`), is said, and nothing is written (exit code 1):

```
nisc: the path "/a:b" cannot be written here (ENOENT). Nothing was written.
```

Which names are refused is the system's own answer: names Windows accepts, such
as `/about.` or `/con`, export as any other. A `.nisc-export-…` folder that an
ended export left (a kill, a Ctrl+C) is removed by the next export that makes
its fresh folder in the same place. It is never part of what is written.

**The default folder, `out/`**, is then emptied, and the build and the pages
are copied into it; the fresh folder only shows that every file can be made,
and is removed.
`--out out`, the full path to it, or on Windows and macOS another spelling of
it such as `--out OUT` is the same folder; a link to it is not.

**A folder named with `--out`** loses only the files the previous export wrote
there. A link named with `--out` is followed: the export goes into the folder
it points to. If a file cannot be made, nothing already in the folder is
changed; a folder that did not exist has been made, and is left empty.

- What each export writes there is recorded in
  `node_modules/.cache/nisc/exports.json` under the app's root, keyed by the
  folder's real location: outside the folder, so nothing published lists the
  paths. The record is never written through a link. If it cannot be written
  (a read-only `node_modules`, a link on the way), the export still finishes
  and says so on one line: the next export removes none of what this one wrote.
- The next export removes the recorded files (and any folder that leaves
  empty), then moves its own in. A file or link at a path where it writes is
  replaced; a folder with files of its own where it writes a file is said, and
  nothing is written (exit code 1). If moving the files in fails (a file the
  system will not let go of, another export into the same folder at the same
  time), the command says how many of its files are in place, and exits 1:
  export again to finish.
- Everything else in the folder stays, and every export names it on one line,
  the first five and how many more:

```
nisc: left as they were in /work/site, not written by this export (2): .git/, notes.txt
```

Removal goes by real location. A link where the export writes is removed as a
link, and nothing is written through it. A recorded file is never removed
through a link, nor when it lies outside the folder (a record edited by hand):
it is named `not removed`. So a file the command never recorded — one an older
export left before the record, or after it was lost (a fresh CI checkout has
none) — is never removed by it: it is named on every export until someone
deletes it, and deleting the folder once ends it. A file another step puts in
the folder survives the next export.

`--out` may not be the app's folder, a folder above it, the build, or a folder
inside the build: each is refused before anything is drawn (exit code 1). For a
folder named with `--out`, that is checked as written and where it really
points. A file at a path named with `--out` (other than `out`, which is
replaced) is said and left as it is, and nothing is written (exit
code 1).

A file is **only ever the page as nobody sees it**. No credential reaches a
build, so there is nothing to leak into one.

For an app with its own shell that is the whole deployment: the folder goes on
any static host, each path answers with its screen, and the bundle's shell
picks it up. If a check failed, **nothing is written**.

For an app behind moss: if any path wants a server behind it, **nothing is written** and the command
says which paths and why (exit code 1). A folder cannot be a server. When one
will stand beside the files — the socket at `/socket` on the same origin —
`--allow-live` writes the site anyway: each such file is a true first screen,
and its terminal connects. A path that could not be drawn is named on a line of
its own, and `--allow-live` is not offered for it: written anyway, it is the
template, empty until its terminal connects, and the command says so.

A folder carries no headers, so what a browser may keep of it is the host's to
say. What `nisc start` says is the rule to give it: everything under `/assets/`
kept for a year (`public, max-age=31536000, immutable`), everything else asked
about each time (`no-cache`).

## `nisc start`

**An app with its own shell:** serves the built folder, and answers each path
with its first screen drawn from a fresh boot — per request, so the screen is
as the app answers now, not as it answered at build. No shell is kept.

**An app behind moss:** serves the built terminal from the app's own process: files from `dist/`, and
every page **drawn for whoever is asking** — the app's own screen at `/`, a
manifest page at its path. A signed-in person gets their screen in the markup
(`private, no-store`); nobody gets the page as nobody sees it. `--port <n>`, or
`$PORT`, default 8787; a port that is taken, or not a port, ends the command
with a sentence saying so (exit code 1). A name with an extension that is neither a file in
`dist/` nor a page is a missing file, answered 404 — never a screen.

**Either kind**, around the app's handler:

- **What a browser may keep.** What the bundler wrote under `/assets/` is named
  by its content: `public, max-age=31536000, immutable` — kept for a year, not
  asked about again. Every other file is `no-cache`: asked about each time, and
  answered `304` when it has not changed. An answer that already says for
  itself is left alone — a drawn document does (`no-cache` for nobody,
  `private, no-store` for somebody).
- **How it travels.** Text a browser reads — the document, scripts,
  stylesheets, JSON, SVG, wasm — goes out compressed, brotli or gzip by what
  was asked for (`Vary: Accept-Encoding`), a piece at a time: an answer that
  streams still streams. Fonts and images are already compressed and are left
  alone, and so is an event stream.

Neither touches the app server's own paths (`/api`, `/catalog`, `/socket`,
`/operator`, `/integrations`): what those answer is theirs to say.

The bundler copies the app's `public/` into `dist/` as it is. A file of the
app's own under `public/assets/` would be kept for a year under a name that
says nothing about its content — `nisc build` says so when it finds one. Keep
such files elsewhere in `public/`.

## `nisc dev`

The app's own vite, started from here (`--port <n>`). For an app behind moss
the app server runs inside it — moss's dev plugin (`@niscorp/moss/vite`), fed
from `nisc.config.ts`, so the dev server boots and draws exactly what `build`
and `start` do:

- `/`, and every page's path, is answered with its first screen drawn — and is
  still a vite page (its client, the framework's refresh preamble);
- moss's own paths (`/api`, `/catalog`, the socket, …) go to the app server,
  everything else to vite;
- the config's `routes` are registered on the app server, as `nisc start`
  registers them — a path reaches them once `dev.owned` sends it there;
- an edit under `src/app`, `src/server`, `src/db`, `src/ui` or to the config
  re-boots the app (a fresh database, fresh shells) and reloads the page — the
  old server answers until the new one is up;
- `dev.signIn(server, who)` in the config, if the app gives one, makes
  `/dev/as/<who>` a signed-in URL — in the dev server and nowhere else, and
  for a request from this machine only: one from another device is answered
  `403`, unless the config says `dev.signInFromNetwork: true`;
- `dev.watch` (a `RegExp`) says which changed files re-boot the app, in place
  of the folders above, and `dev.owned` (a `RegExp`) which paths go to the app
  server, in place of moss's own prefixes: an app with routes of its own under
  another prefix names moss's and its own. All three are read when the command
  starts.

The app's `vite.config.ts` has its framework's plugin and nothing about the
server. An app with its own shell is a vite app and nothing more.

## `nisc check`

The app's check suite (`src/dev/all-checks.ts`, or `checks` in the config), run
with the app's own `tsx`. Its exit code is the suite's.

## The shape check — `@niscorp/cli/shape`

An app's own checks test what it does. The shape check reads how it does it:
its source and its actions, for what nisc's rulebook (`AGENTS.md` in
`@niscorp/nisc`) says an app is made of. An app runs it from its suite, as
`src/dev/shape-check.ts`; `npm create nisc` writes that file. An app that does
not call it is not checked.

```ts
import { fileURLToPath } from 'node:url';
import { runShapeCheck } from '@niscorp/cli/shape';
import { actions } from '../app/action-catalog';
import { ENTRIES } from '../app/vex';

process.exit(
  runShapeCheck({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    actions: Object.values(actions),
    entries: ENTRIES,
    functions: { ask: 'the model composes the answer to a message' },
    allow: { formatting: { 'src/server/today.ts': 'the studio’s day, put in every read’s scope' } },
  }),
);
```

It prints one `[pass]` or `[fail]` line per rule and answers the exit code, 0
or 1. It fails on these spellings, and only these:

| Rule | It fails on |
|---|---|
| `style` (rule 16) | in `src/`: an `as` or `<T>` assertion other than `as const` or `<const>`, a non-null `!`, a `function` declaration, a class, an enum, `any`, a default export. `.d.ts` files are not read |
| `formatting` (rule 9) | `Intl.` or a `.toLocale…()` call in `src/`, but `src/dev/` |
| `roles` (rule 11) | `session.roles` or `principal.roles` in `src/server/` |
| `files` (rule 9a) | `FileReader` or a `readAs…` call in `src/ui/` |
| `address` (rule 4) | `location.…`, `history.pushState` or `history.replaceState` in `src/ui/` |
| `dom` (rule 2) | `document.querySelector` and its kin in `src/ui/` |
| `data` | a file in `src/` outside `src/app/` and `src/dev/` imports a function from `src/app/` — resolved by the app's `tsconfig.json`, so a path alias counts. A function that answers the manifest (`NiscApp`) is setup, and passes |

Each is read off the syntax tree, so a word in a comment or a string is never a
finding.

The same reaches spelt another way are **reported, not failed**. A second
reading asks the compiler what each name refers to, and prints an `[info]` line
with the file, the line and the rule for each one the table misses:

| Rule | Reported, whatever the spelling |
|---|---|
| `formatting` | any use of the global `Intl`: `const { NumberFormat } = Intl`, `new globalThis.Intl.DateTimeFormat()` |
| `roles` | a `roles` declared in `@niscorp/moss`'s types, read with a dot, `['roles']` or destructuring: `const { roles } = session` |
| `address` | any value of the browser's `Location` type (`const { pathname } = window.location`), and `pushState`/`replaceState` on a `History` |
| `dom` | `querySelector` and its kin on a value of type `Document`: `window['document'].querySelector(…)` |
| `data` | a function of `src/app/` reached through a namespace import (`helpers.wordsOf(1)`), a re-export (`export { wordsOf } from '../app/helpers'`) or a dynamic import |

```
[info] rule 9: src/server/when.ts:1 Intl, the global one — another spelling of what the rule fails on; reported, not failed
```

A name read only as a type (`import type { wordsOf }`, `typeof wordsOf`,
`export type { wordsOf }`) reaches nothing, and is not reported. Such a line is
left out when the table already fails the same rule for the same name in that
file, and when `allow` names that file for that rule (an
allowance still has to allow something the table fails, or it fails as
allowing nothing). It never changes the exit code: an app that passes keeps
passing. If the second reading cannot run, one `[info]` line says so, and the
exit code is the table's.

`allow` names, per rule, the files that may do what the rule refuses, each with
why: the file that finds the app's day, the identity seam that reads roles, a
routing adapter, a shim. An allowance fails when it gives no reason, names a
file that is not there, or allows nothing in that file.

`functions` names every server function an action calls (an endpoint with
`fn`), each with what it does that a vex read or write replayed by the action
cannot: mail, a model, files, what lives in the person's shell. A function an
action calls that is not named fails, and so does a name no action calls.

It also prints, failing on nothing, how often the actions call functions
against how often they replay vex, how many reads word their rows with a Prism
`mapping`, and the `refresh: 'reactive'` reads no action replays by name.

It reads the source with the app's own TypeScript, 6.x, found from `root`, and
the app as its `tsconfig.json` there says. The second reading adds a second or
two on lyceum.

## `nisc migrate`

For an app behind moss whose config hands over `app` and `runtime`. It is the
only command that changes a real database's tables: `nisc dev`, `nisc build`
and `nisc start` boot the app, and a boot only checks the tables — with a
migration pending it refuses to start and names it — unless the runtime says
`migrations: 'apply'`, which a database that starts empty every time (PGlite in
memory) does. A deployment runs it before the new version starts; on Railway,
as the service's pre-deploy command (`pnpm exec nisc migrate`): a failure stops
the deploy, and the running version keeps serving.

In one transaction it applies every pending table migration — moss's, and the
app's own (`runtime.tables`) — then checks that every entry of the manifest
fits the schema as it would stand. It checks when nothing was pending too, so a
release that changes an entry and no table is checked. If an entry does not
fit, nothing is applied, and the command names the entry and why and exits 1:
the migration never ran, so it is corrected where it is written.

```
nisc: applied 1
  acme.app/3  notes lose their stars
nisc: this run removes notes.stars
```

A run that takes something away — a table or a column removed, a column's
type changed — is refused, each named, unless `--allow-removal` is given; then
it lands and says what it took away. It sees tables and columns, not rows a
step deletes. An entry that already did not fit before the run, and is already
seeded as it is, is listed and does not refuse the run.

`--check` does all of it and rolls it back. It takes the locks the real run
will take, for as long.

`--status` reads and changes nothing: how many migrations of each sequence the
database records and what is pending (exit 0), and anything that would refuse
a run — an edited migration, a database migrated by newer code, a sequence
nobody names (exit 1). Newer code's migrations that the runtime names in
`migrationsAhead` refuse nothing.

```
nisc: applied nisc.moss 6, nisc.moss.sessions 1, nisc.vex.cache 2, acme.app 2
nisc: 1 pending
  acme.app/3  notes lose their stars
```

A run waits for another one running at the same time, up to an hour, and a
step that waits more than 10 s for a table another query has locked gives up — the
run is rolled back, and running it again is safe.

`runtime` only opens the environment. It migrates nothing and seeds nothing:
tables it changes itself are changed before the step can check them, and
`--check` would then change the database. So it calls no `cache.init()` (the
server does, after its check), and a tide store under moss is made
`migrate: false`. Every table an entry reads or writes comes from a sequence in
the run — the app's own go in `runtime.tables`, and so does tide's
(`TIDE_SEQUENCE`, from `@niscorp/tide/postgres`) when the app keeps tide's
tables. A sequence that has run stays there: the run refuses a database that
records one nobody names.

It checks entries. It does not see SQL written by hand, and it does not know
what a value means.

## Options

| | |
|---|---|
| `--root <dir>` | the app's root (default: the current directory) |
| `--out <dir>` | `export`: where the files go (default `out`, which is emptied first); a folder named here loses only what the previous export wrote there (`nisc export`). Never the app's folder or its build |
| `--allow-live` | `export`: write even though some path wants a server |
| `--skip-bundle` | `build`, `export`: the terminal is already built — it is neither bundled nor has its stylesheet written into its page |
| `--check` | `migrate`: do all of it, then roll it back |
| `--status` | `migrate`: what is applied and pending — reads, changes nothing |
| `--allow-removal` | `migrate`: apply a run that removes a table or column, or changes a column's type |
| `--port <n>` | `dev`, `start`: the port (`start`: `$PORT`, then 8787) |

## License

Apache-2.0
