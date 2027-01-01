# Keeping an application correct in use

Follow the sections that apply to the change. The [rulebook](AGENTS.md) gives the invariants. [REVIEW.md](REVIEW.md) explains how to examine the result. The smallest useful check names a person or worker, an initial state, a sequence of events and an outcome someone can observe.

## Read coverage

Choose by the promise made to the caller (rules 9b and 13a). For a Vex list always state a limit, even when the caller traverses the list. A limit controls one reply. The author’s own limit can be reached without a Vex warning.

| Promise | Implementation | Evidence |
|---|---|---|
| Preview, such as the next five departures | Limit and order with a unique tie breaker. Say what subset is shown. | Six departures, two with the same time. The intended five appear in order. |
| Browsable list | Stable order and a continuation based on that order. Define what concurrent edits do to the view. | Traverse several pages with ties and an intervening insert. Check the promised behavior for repeats and omissions. |
| Complete set, such as everyone due a notice | Enforced upper bound or exhaustive traversal. For changing populations define a cutoff, snapshot or durable work set. | At limit − 1, limit and limit + 1 compare the actual identities with an independently constructed set. For an enforced bound prove that excess cannot enter. |
| Aggregate | Apply scope and filters to the full population before aggregating. | Include a contributing row beyond the first page. Check the exact value and the effect of an excluded row. |

A batch of workers that keeps selecting the first page must make progress even when an early item repeatedly fails. Check the last eligible item. Name how a deferred item becomes visible again. Filters applied after a limit can turn a matching population into an empty reply.

### Unavailable and partial data

Validate required context before replay. A missing context value can produce an empty answer. Parse the response at its boundary. Distinguish genuine absence, refusal, malformed data and interruption internally, even when the caller should receive the same public message.

- When completeness matters, stop or keep the work outstanding. A failed eligibility check grants nothing. A failed population read cannot complete a job as “zero due”.
- When a partial result is useful, validate each row separately, preserve valid rows and account for omissions. Tell a person or a model what could not be established.
- Exercise an empty result, a refused read and one malformed row among valid rows. Check the final screen, job outcome or answer. A log alone does not demonstrate recovery.

## Writes and delivery

Begin with the invariant. For instance, an order can move from packing to ready once, and that transition owes the customer one notification. The app must preserve that promise across two presses, a timeout and a restart (rules 8, 8a and 8b).

1. **Authority.** Resolve the actor and tenant on the server. Validate the subject and allowed fields. Test as the intended caller and someone with no right to this subject. A machine role needs an explicit reason and a check of the initiating person's authority.
2. **Claim.** Guard the change with the prior state or version in the write itself. Use a unique constraint for a unique business operation. Two callers can both pass a separate preliminary read.
3. **Outcome.** Check the returned shape and expected cardinality before using the result. Decide whether an already applied change is success, a conflict or a reason to reload. Do not reveal whether someone else's row exists.
4. **Durability.** In one transaction record both the change and any required work. In a Vex batch, a later insert using `$returned` from the guarded update requires exactly one source row. An ambiguous source refuses the batch. Independent statements in a batch do not acquire that protection automatically.
5. **Delivery.** Have a worker find outstanding work after restart and on a recurring sweep. Use a stable operation key on every attempt with a provider that honors it. Check the provider's retention window. Record completion after acceptance. If a reply is lost, look up the original operation before deciding to retry. When the result cannot be established, leave a visible case for reconciliation.
6. **Recovery.** Bound retries, distinguish permanent refusal and transient failure, and show who can resume unresolved work. A best-effort effect may be dropped only when the product decision permits it. Say how failure is observed and keep its failure separate from the already committed change.

### What the runtime tells you

- Under moss, `executeAs` can return `undefined` for a refused execution. `executeAsOrThrow`, where the installed version provides it, throws on that refusal. A successful update that matched no row can return `[]` through either. A batch collects the returned rows. Its overall length alone may say nothing about one particular statement. See moss `DOCS.md` under `executeAs`.
- Inspect the configured write response on the actual route. Vex can return whole written rows by default, including columns the caller cannot otherwise read. With `answerReadableRows` an update can change a row that is absent from the reply. A caller that needs proof of a change must use a contract that provides that proof. Test the response separately from persisted state.
- A Vex reactive read updates its endpoint target. Verify that every display follows the relevant write. If a screen is placed by a step, demonstrate how that placement runs again.
- Moss reactions and the Tide fact feature hear writes through the app’s Vex routes. A machine write through `executeAs` or `executeAsOrThrow` does not invoke those observers. A process can stop after commit and before notification. A signal can wake a worker sooner. The durable obligation is what recovers missed work.
- For the batch, worker, wake-up and sweep together, read “When a write owes a notification” in `@niscorp/tide/DOCS.md` and “Reacting to writes” in `@niscorp/moss/DOCS.md`. A durable queue alone cannot guarantee exactly one external delivery.

### A regression to keep

A job finds accounts due a reminder. A row records when each reminder became due. A separate delivery record says whether mail is owed. Capture accepted messages in an isolated provider stand-in and inspect the persisted records as well.

| Exercise | Assert |
|---|---|
| Run twice in sequence | One obligation, one accepted delivery. |
| Pause both executions after selecting the same row, then release both | Only the successful transition creates the obligation. Check the loser initiates no second effect. |
| Refuse the claim or let it match zero rows | No delivery from that attempt. The caller reports the appropriate outcome. |
| Stop after commit, before signalling | A fresh worker discovers the obligation. |
| Fail the first send before acceptance | The work is still owed. A later successful attempt settles it. |
| Accept the send, lose its reply, then restart | Recover the original acceptance or surface uncertainty. Check for duplicate acceptance using the provider's records. |
| Mix one malformed row with valid rows | The job identifies incomplete work. It cannot silently succeed with zero due. |

Exercise the actual scheduler separately. An overlapping-handler test establishes how the handler behaves under overlap. Whether the deployed scheduler permits overlap needs separate evidence.

## Verification layers

Keep the real application in the path being tested. Choose evidence by what can fail. Record which dependencies were simulated.

| When | Exercise |
|---|---|
| Artifact, charter or feature changed | Validate assembled values, grants, matching inputs, feature presence and absence. Recheck a direct call under the least privileged affected role. |
| Workflow changed | Drive the real shell. Assert durable rows, side effects, a second reader and the user-visible outcome. Check Back, repeat and restart where meaningful. |
| External dependency changed | Force delayed, repeated, out-of-order, malformed and lost replies at its boundary. Keep an independent record of accepted effects. |
| Competing transactions or database-specific behavior | Use separate connections against a disposable instance of the production database engine. Coordinate competing calls at the disputed step. A single-connection test cannot settle locking behavior. |
| Web rendering or interaction changed | Open the served document with its real wire and target. Exercise each relevant width, initial adoption, keyboard focus, touch, reconnect and a slow response. Type and immediately press Back or Save. Check the latest value and the actual action taken. |
| Clock-driven behavior | Inject time. Check just before, at and after the boundary, the configured time zone, a daylight-saving change where relevant and a missed run after downtime. |
| Model-assisted behavior | Script valid, unauthorized, malformed and unavailable answers. Check grounding, confirmation, bounded attempts, time and spend. Keep a separate evaluated sample for model quality. Record what a live run sends and costs. |
| High-volume or reactive path | Measure representative row counts, follower counts, query work, latency and payload size. Compare to the app's expected load and agreed budget. Check that closing a screen releases work. |

For a regression, demonstrate that the assertion distinguishes the broken case from the intended behavior. Use a failing fixture or a controlled fault in an isolated environment. Never weaken a check to match a new implementation. Investigate stale passes as well as failures.

## Releasing a change

Follow the application's deployment procedure. A review inspects evidence. It does not authorize a live migration, external send or deployment.

1. Identify the deployed revision, candidate, installed package versions, pending changes and affected persistent data. Verify required production configuration without printing secrets. Check that development fallbacks cannot silently replace a required service.
2. Rehearse on a disposable database initialized by the deployed version. Seed representative existing rows and old documents, including incomplete operations. Use the actual migration command and flags planned for the release. Check the old and new values, ownership and row counts. Re-run to confirm there is no further work.
3. During a rolling change, prove which old readers and writers can coexist with the new schema. Add and populate before switching writers and readers. Remove the old shape in a later deploy once existing processes and stored clients no longer depend on it. Respect strata's ledger and grammar checks.
4. Name the recovery point and how to verify a restore or a forward repair. Check whether the prior binary can boot on the resulting ledger. A previous image alone may be unusable: it refuses newer migrations unless its runtime names them (`migrationsAhead`, moss DOCS.md, "Going back to older code"), and that is for after it was tried on the migrated schema. Account for outside effects that restoring a database cannot undo.
5. Require a readiness signal that exercises critical dependencies, a representative journey, and a way to notice failed jobs, old outstanding work and repeated provider failures. Identify who can act. Keep personal data and credentials out of evidence.
