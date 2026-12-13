# Reviewing a nisc application

Establish what the app promises, who may do it, and what actually happens when the operation succeeds, fails or repeats. Review the architecture that protects those outcomes. Report the scope you verified and the boundaries you did not reach.

Every review also answers one question: **does the app do what it does as data, or did code grow where data belongs?** An app can pass all of its own checks and still fail that, because they test what it does and not how. A change that makes the app less declarative, less validated or less observable is wrong even if it works.

Read this guide, the app's `AGENTS.md`, the applicable decisions and open questions in `PLAN.md`, and the changed contracts. Rule numbers refer to the installed [AGENTS.md](AGENTS.md). Use [RECIPES.md](RECIPES.md) for patterns and [OPERATIONS.md](OPERATIONS.md) for failure cases and release evidence. Inspect the installed package's own docs for exact runtime behavior. Record discrepancies between the app, its decisions and the installed contract.

## Choose a review

| Mode | When | What to cover |
|---|---|---|
| Change | After each step of the build or an existing-app change | The diff against the named base, affected promises, callers, grants, readers, jobs, stored data and regressions. |
| Architecture | On request, periodically or after a structural change | The assembled application, ownership, rule compliance, drift from the last review and representative workflows crossing boundaries. |
| Release | Before deploying a candidate | Changes since the deployed revision, critical journeys, failure and recovery, compatibility, scale and operational evidence. Include applicable architecture checks. |

Use the requested scope. For an unspecified review of a diff, use change mode. For an unspecified whole-app review, combine architecture and the applicable release risks, and state what release evidence was available. A narrow review can identify a wider risk without claiming whole-app coverage.

## Establish evidence

1. Record the revision, local changes in scope, baseline, installed versions, D1–D5 decisions and supported configurations. When there is no trustworthy baseline, describe current behavior without claiming a regression.
2. Follow the app's check instructions. For a change use the affected checks plus its standing gates. For a release obtain the full required suite on the candidate. A generated app uses `npm run typecheck` and `npm run check`. Check shape, manifest boot and `strata status --check` where applicable. Keep costly, live and destructive operations separate.
3. If you have read-only tools, inspect the supplied outputs and read the code. Give each relevant check a status of passed, failed, blocked or not run. Identify stale or mismatched results. Missing evidence limits the verdict. Continue the review.
4. Distinguish broken behavior from an intentional startup refusal and an environment that lacks a dependency. Trace a failed gate to the contract it protects. A required release gate without a passing result leaves release readiness unverified.
5. Compare the suite registration with actual check files and the runner's output. Inspect skipped, isolated and flaky cases. Ask which assertion would fail if the result were wrong. Never rewrite a check to dismiss a finding (rulebook, “Before working around a limitation”).

## Measure first

Use the app's actual assembled definitions or a supplied inventory. Count the same configuration, units and sources on each side of a comparison. Start with the inputs to `src/dev/shape-check.ts`. The CLI's `runShapeCheck` only sees the actions and entries supplied to it. Include fragment endpoints, variants and optional features where they exist. A custom check may count differently.

| Inventory | What to inspect |
|---|---|
| Actions, fragments and endpoints | Count declared endpoint slots separately from distinct function IDs and fingerprints. Trace new functions and missing or weak reasons. |
| Seeded reads and mutations | Map each fingerprint to consumers, reach, touched tables, mapping, refresh, ordering and limit. Identify complete reads, changed filters and writes with dependent effects. |
| Grants | Compare supported role combinations against the actual universe. Inspect newly reachable actions, writes, views, functions and layouts. |
| Routes, jobs and providers | Enumerate entry points, identities, effects, retries and recovery. Trace wrappers and aliases of privileged calls. |
| Checks and allowances | Identify affected checks, missing registrations, new exceptions and allowances that no longer match anything. |

Here is a read-only count for an app using the generated catalog and shell paths. Run it at the app root only where executing the local artifact modules is appropriate. A read-only reviewer can use its supplied output. Adapt imports to the app's assembly. This counts declared slots in these two collections. It does not measure live traffic or resolve per-role availability.

```sh
node --import tsx --input-type=module -e "
import { actions } from './src/app/action-catalog.ts'
import { shell } from './src/app/shell/shell.ts'
const cards = Object.values(actions)
const fragments = Object.values(shell.fragments ?? {})
const slots = [...cards, ...fragments].flatMap(a => Object.values(a.endpoints ?? {}))
const functions = slots.filter(e => typeof e?.fn === 'string')
const vex = slots.filter(e => typeof e?.url === 'string' && e.url.endsWith('/vex'))
console.log({ actions: cards.length, fragments: fragments.length, endpoints: slots.length,
  functionSlots: functions.length, distinctFunctions: new Set(functions.map(e => e.fn)).size,
  vexSlots: vex.length, otherSlots: slots.filter(e => !functions.includes(e) && !vex.includes(e)).length })
"
```

### Searches that say where to read

These need only a search tool. A match is a place to read, never a finding by itself. Adapt the folders to the app.

| What | Search | Read further when |
|---|---|---|
| Functions an action calls, against Vex replays | `\bfn: *'` and `url: *'/api/[a-z/]*vex'` in `src/app` | functions outnumber replays |
| Entries with a mapping | `mapping:` in `src/app/vex` | there are none, while the server formats |
| Formatting outside Prism | `Intl\.`, `toLocale` in `src/server`, `src/app`, `src/ui` | any |
| A person's read served by a machine role | `executeAs` in `src/server`, inside `functions(session)` | the role it names reaches more than the person does |
| A write through `executeAs` whose answer nobody looks at | `executeAs` in `src/server`, followed where it is handed on under another name | any: it answers `undefined` when refused and `[]` when an update matched no row |
| A status change whose `where` does not name the old status | `op: *'update'` in `src/app/vex`, and the `where` of each that sets a status | any: two presses both count as the change |
| A job that reads a list with a fallback to an empty one | `catch\(\[\]\)`, `\?\? \[\]` in `src/server` | any: one refused read turns the whole job into nothing, and it reports success |
| Roles read in code | `session\.roles`, `principal\.roles` in `src/server` | outside where a principal is resolved |
| The address and the DOM in the kit | `location\.`, `history\.`, `querySelector` in `src/ui` | outside a declared routing adapter |
| Files read into data | `FileReader`, `readAsDataURL` in `src/ui` | any |

For custom routes inspect the actual resource mounts. If only source searches are available, report them as matches. Shared builders can emit hundreds of endpoints from one literal. A ratio can suggest where to read, never prove a defect.

## Follow the work

Select paths by consequence and change. Include each affected authority boundary and irreversible effect. Cover a common journey, a refusal and a recovery for critical paths. A sample of unrelated actions is insufficient. Name the paths selected, the reason and any remaining gaps.

Follow the initiating person, job or request through the action and endpoint, actual grants, entry or handler, affected rows, outside effects, other readers and final user-visible outcome. Check the same path from every materially different entry point. For instance, cancellation from a member form, a staff desk and an incoming event may share only their final write.

For each path write down the expected outcome first. Look for an input or sequence that would make the implementation disagree. Use the smallest safe reproduction where execution is available. If a candidate issue cannot be established, report what evidence would settle it under open questions.

## Correctness checklist

Use the [worked failure cases](OPERATIONS.md#writes-and-delivery). Apply each question where the mechanism exists.

- **Authority (8, 10, 10a, 11).** Can a different person, tenant, combined role or revoked session obtain the row or cause the effect? Test direct entry reach as well as action visibility. Trace each machine role back to the initiating authority. Inspect the actual write reply for fields outside the caller's read access, including `answerReadableRows` behavior. Inspect views for broader columns or fewer row rules than the underlying tables. Validate the session's owner and scope stamping.
- **Reads (9b, 13a).** Is the result a preview, a browsable page, a complete set or an aggregate? Trace filters applied after limits, ties in ordering, omitted rows, missing context and partial reads. For a complete read check the row beyond the limit. A count from a truncated list can look entirely plausible.
- **Failures (13, 13a).** Inspect `.catch([])`, `?? []`, default values and caught exceptions in workers, handlers and model inputs. Verify which inputs can actually reach the fallback. An optional empty field can be legitimate. A failed read that marks a job complete or tells someone “none” requires investigation.
- **Writes (8a).** Follow `executeAs` and `executeAsOrThrow` through local wrappers. Does the caller distinguish refusal, no match and the expected changed row? Inspect updates to status or ownership for a prior-state guard or equivalent constraint. Try a stale edit and two competing executions. Check dependent statements inside batches too.
- **Delivery (8b).** Locate durable evidence of work owed and the key used on retries. Check duplicate and out-of-order events, a stop after commit, a lost reply after acceptance, a missed signal and a repair after restart. Inspect whether a worker can repeatedly skip the same work.
- **Time and quantities.** Test the instant on both sides of a cutoff, the exact boundary, a delayed event and the configured business day. Check units, currency, rounding, date ranges and totals against an independent example. Verify the persisted result and the words shown.
- **Freshness (4–7).** Trace all displayers after every writer. Check reactive reads or a deliberate snapshot refresh path on another open screen. A target that refreshes need not rerun a placement step. Test reconnect, role change and restart. Identify what the app promises to restore.
- **External boundaries (9a, 12, 13).** List every mounted route with method, purpose, authority and side effects. Include link redemption, pairing, public documents, uploads, downloads, calendars, incoming webhooks and health checks. Inspect external sender verification, replay handling and file ownership. Flag state changes from ordinary GET requests, unexpected reliance on a session cookie and business data bypassing the governed wire. Check any protocol exception against its decision and safeguards.

## Architecture checklist

Review the applicable rules even when behavior checks pass. For a change concentrate on touched boundaries. For a whole architecture review cover every applicable group.

1. **Decisions.** Verify D1–D5 and changed choices have their tier (answered, delegated by name or derived). Check a live claim in each relevant document against the code. Distinguish approved departures, temporary workarounds, unexplained drift and obsolete exceptions. Check scope, protective test and reason to revisit each departure.
2. **Data path (5–9).** Under Vex, prefer a seeded entry replayed under the caller’s policy. A function is the way out for what an entry cannot do: mail, signing, files, push, a model, parsing an upload, what lives in the person's shell rather than in rows, a write that may touch only some columns, a refusal no row rule or mutation `where` can say. For each function, say which of these it is. One that replays entries and reshapes their rows is a read in disguise, and it costs three things: the person's own policy no longer decides what they see, a reactive entry behind it answers once and nothing follows it, and its words are built where Prism cannot check them. Under plain D3 or D4 verify the equivalent contracts in the handler. For D1 client execution, make no claim of server enforcement from a browser charter.
3. **Actions and kit (1–4a, 9, 9a, 11, 14).** Validate openers against the action's declared input and data keys. Only the kit and entry render. Check domain names in components and tones, styling from layouts, cross-component DOM access, shared coordination state and routing outside the adapter. A layout that branches on a flag computed from the person's roles (`canChange`, `isStaff`) is a role branch: the difference belongs in an action only some are granted, or in a served variant. Check for data fetches outside endpoints and files sent over the socket. Formatting and sentences made from data belong in Prism. Derive dates from the app's scoped clock.
4. **Manifest (7a, 7b, 10–11b).** Verify JSON purity and schema parsing on assembled artifacts. Distinguish module-load builders from runtime helpers. Inspect the installed manifest's allowed code seams, unused endpoint handlers, per-shell observers, generated artifacts and publication rights. Resolve wildcard grants against the introspected database including engine tables. Check grants for `public`, individual roles and combinations the app actually issues.
5. **Session and rendering (2a, 11b, 12).** Confirm clean adoption with the real terminal at relevant widths, private signed-in responses (`private, no-store`) and anonymous-only static exports. Verify sign-in, revocation and reconnect. An HTTP sign-in sets the session cookie on the response and keeps the token out of script-visible state.
6. **Boundaries and style (13–16).** Parse external input strictly. For a whole card passed to a function inspect the fields it accepts and actually uses. Check model schemas, prompt constraints and validation. Read the compiler-based style gate and its documented shim exceptions. Inspect the reasons behind shape allowances and any new function debt.
7. **Versions and ownership (17–20).** Check append-only migrations, grammar history, snapshots, prior corpus files, stored upgrades and the verified source lock. Inspect DDL outside sequences, boot-time seeds and scheduled work outside Tide. For optional features check absent configurations, dependency edges and table ownership, including triggers and shared writes.

## Release evidence

Read [Releasing a change](OPERATIONS.md#releasing-a-change). Apply relevant rows to change reviews too.

| Risk | Evidence to seek |
|---|---|
| Existing installations | Candidate tested against the deployed schema and representative old rows, mixed-version handling, recovery point and demonstrated restore or forward repair. |
| Operations | Required production configuration, readiness checks, observable failures, oldest outstanding work and a known recovery procedure. |
| Capacity | Representative data volume, query count and duration, reactive fan-out, payload size and resource use under the expected number of users. Compare with a baseline or explicit budget. |
| Interaction | Critical journeys at relevant widths with the actual renderer, keyboard and focus, accessible names and state, slow responses, accidental repeat presses and reconnect. |
| Assistant | Grounding and omission tests, caller-scoped context and actions, no unauthorized effects, confirmation where required, bounded attempts and cost, sensitive data retention and failure messages. Separate scripted contract tests from live quality evidence. |

## Report

Lead with the most consequential verified outcome. State the mode, revision and comparison, checks and limitations. Give the verdict only for the examined scope. If release evidence is insufficient, name what is missing. A narrower review cannot certify a release.

Rank by consequence. Record the category separately, such as correctness, authorization, architecture, interaction or operations.

| Severity | Consequence |
|---|---|
| Critical | Unauthorized disclosure or control, irreversible data loss or materially incorrect transactions. |
| High | Wrong outcomes, lost obligations or a major workflow unavailable without intervention. Also code where data belongs: reads, policy or formatting moved out of entries and into functions. |
| Medium | Recoverable defects, or another rule broken in one place: what goes stale, or what can no longer be checked. |
| Low | Local clarity, style or minor improvements. |

Use **reproduced** for an observed result under stated conditions and **traced** for a consequence established from the code. Keep unresolved hypotheses in **open questions**. A confirmed mechanism and the probability of its production trigger can have different evidence.

For each finding give severity, category, confidence, the applicable rule or product decision, file and line, triggering conditions, expected and actual outcome, evidence, impact, smallest correction and a regression check. Quote only the relevant fragment. Omit private payloads. Distinguish existing issues from changes introduced by this revision.

Close with what is done right, what remains unexamined and the most valuable next action. When there are no verified findings, say so plainly and still give the coverage and limits.
