# create-nisc

A new [nisc](https://github.com/moccadroid/niscorp) application.

```bash
npm create nisc
```

Four questions, because they are what shape the files:

1. **Where should it go?** The folder's name becomes the app's name.
2. **Who leads?** You — classic: you build the screens, and a first one that
   works is there. Or a model — model-first: a person types a message, and the
   answer is a sentence and the app's own cards, in a conversation (below).
3. **Where does the shell run?** On a server — moss: one shell per person on
   the server, the charter enforced there. Or in the page — no server: offline,
   static hosting, and the charter is not a security boundary. A model-first
   app is behind moss, and is not asked.
4. **What draws the screen?** React, or plain DOM (no framework in the page).

A model-first app then asks for its key, masked (see "Keys" below): Groq for
gpt-oss-120b.

```bash
npm create nisc my-app -- --page --dom     # flags answer the questions
npm create nisc my-app -- --model-first    # a model leads; the key is asked
npm create nisc my-app -- --yes            # the defaults: classic, moss, React
```

| | |
|---|---|
| `dir` | where the app goes (default `my-nisc-app`) |
| `--classic` / `--model-first` | you build the screens (the default), or a model answers every message with the app's cards |
| `--moss` / `--page` | the shell on a server (the default), or in the page |
| `--react` / `--dom` | React draws the screen (the default), or plain DOM |
| `--yes` | take the defaults for anything not given, and ask nothing |
| `--workspace` | depend on the nisc packages of the workspace it is made in (`workspace:^`) — for an app inside the nisc repository |
| `--help`, `-h` | this list |

With no terminal to ask in, the flags are all there is and the rest takes the
defaults. An option it does not know is an error, never ignored — a typo must
not quietly make a different app.

## What you get

The structure the rulebook describes, and a first screen that works:

- one action on a canvas, a kit with its stylesheet, and an entry — the first
  screen **arrives as markup** (drawn by the server, or written at build) and
  is picked up by the page;
- `npm run dev`, `build`, `check` and `start` — and, with the shell in the
  page, `export` — all the `nisc` command; `nisc dev` runs a moss app's server inside vite, so its
  `vite.config.ts` has nothing but the framework's plugin;
- four checks: the artifacts are pure, schema-valid JSON; the app keeps nisc's
  shape (`shape-check`); the source is at the installed grammars
  (`strata.lock.json`); the welcome screen is served, drawn and pressed — with
  the shell in the page, whole and pressed;
- every `@niscorp` package at **the release this create-nisc was built and
  checked against** — a caret range from each one's version (such as `^0.2.0`), not
  whatever is newest — and `@niscorp/nisc` itself, which pins that set
  exactly and carries the rulebook.

A model-first app has, instead of the welcome screen:

- a frame: the screen — cards one under another — and one dock at the bottom
  with the conversation, the screens and the line to ask in;
- **the message loop** (`src/server/compose/`), one run of the model a message:
  gpt-oss-120b, as a cortex agent, is told the cards the person may be shown
  and the conversation so far, and answers with one sentence and up to three
  cards, filled in. The answer is checked against the app's actions and their
  input schemas, and sent back inside the run when it fails. The turn
  goes into the conversation; the screen behind is never changed by an answer.
  The conversation lasts as long as the person's shell;
- **a tour of nisc** to start from: five screens of cards to read, and a
  counter, a checklist and a quick check to use, which the model can fill in
  too. A card's link opens a screen at once; only what is typed, or a thing to
  ask pressed, goes to the model. Its `AGENTS.md` says how to remove the tour —
  a folder, a check, its vex entries and its migration, and edits in seven
  files and the two documents — and the first steps from there to a full app;
- checks that run the loop offline with a scripted model, one for the loop and
  one for the tour, and `src/dev/live-ask.ts`, which asks the real model a run
  of cases and fails on a miss.

And the documents:

- **`README.md`** — the app's commands, and what to read before building.
- **`PLAN.md`** — what was decided when it was made (the posture with its
  consequences, the renderer), and everything else the rulebook's interview
  asks, written down as **open**. Nothing gets built on an open decision.
- **`AGENTS.md`** — where the rules are: `node_modules/@niscorp/nisc/AGENTS.md`,
  the rulebook for the version installed. It does not copy them.
- **`.claude/agents/nisc-reviewer.md`** — a read-only reviewer for a change,
  the architecture or a release. Give it the comparison and check results.
  It follows the installed `REVIEW.md` and reports evidence and coverage.

## A folder that already exists

It never overwrites. A folder that already has something in it is fine — a fresh
repository's `.git`, a `LICENSE` — as long as nothing a new app would write is
there. Your `README.md` is kept; your `.gitignore` gets the lines it lacks. If
anything else it would write already exists, or a file stands where it needs a
folder (a file named `src`), it writes **nothing** and names them; make the app
in a subfolder instead:

```bash
npm create nisc site -- --page --dom
```

A folder that is a file, or inside one, is refused before any other question.

## How an app is put together

An app is made of **items**, one for each answer, plus the ones every app has.
Each is a folder under `templates/`, and the questions are
`templates/questions.json`: the command's code names no item, so a new kit, a
new shell or a new kind of app is a new folder, and its flag and its place in
the questions follow from it.

```
templates/
  questions.json          [{ id, message }], in the order they are asked
  <item>/
    item.json             what it answers, and what it adds
    files/                written into every app made with it
    with/<other item>/    written only when that other item is chosen too
    agents-section.md     a section added to the app's AGENTS.md
```

`item.json`:

| field | |
|---|---|
| `id` | the folder's name, and its flag: `--<id>` |
| `answers` | the question it answers; absent, every app has it |
| `label`, `hint`, `usage`, `summary` | what the question offers, the flag's line in `--help`, and its words in the line said once it is made |
| `default` | the answer taken when nobody gives one: exactly one per question |
| `requires` | `{ question: item }` — what another question must be answered with; that question is then not asked |
| `package` | a `package.json` fragment: fields, `scripts`, `dependencies`, `devDependencies` (`workspace:^` for a nisc package) |
| `env` | the keys it asks for: `{ name, message, required? }`, or `{ choose, message, options: [{ value, label, hint?, keys? }] }` |
| `docs` | its lines in AGENTS.md and PLAN.md: `is`, `where`, `runs`, `decisions`, `answered`, `open`, `order` |
| `with` | `{ <other item>: { package, env, docs } }` — added only when that other item is chosen too |

An `item.json` with a field of the wrong shape is refused when the templates
are read, naming the file and the field (`in round/item.json, env[0].message is
not a string`). Two items that write the same file, or disagree about a field, a
script or a dependency, is a mistake in the templates: it is refused before
anything is written. In every file, `nisc-template-app` becomes the app's name.

## Keys

An item that needs keys asks for them after the questions, masked, and they go
into `.env`; `.env.example` gets the names alone. A key left empty is filled in
`.env` later. Keys are never flags — a flag stays in the shell's history — so
with no terminal to ask in, they are read from the environment. A `.env` that
is already there keeps what it has and gains only the lines it lacks.

## Why it can be trusted to work

CI makes every kind of app with the built `create-nisc`, outside the
repository, installs it from the packed packages under pnpm's strict
resolution, and typechecks, checks, builds and serves it (`pnpm check:create`);
its tests make every combination the questions allow and refuse any two items
that collide. A new app starts from something that works today.

## License

Apache-2.0
