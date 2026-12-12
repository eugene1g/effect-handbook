# The Durability and Distribution Ladder

An Effect application does not become durable by moving a fiber to another machine. It also does not become distributed merely because a value is in a database. Durability and distribution are separate axes:

- **durability** decides which facts, results, messages, and waits survive a crash;
- **distribution** decides where work runs, who owns a key, and how callers reach it.

This guide follows one business operation—applying an approved compensation change—up the ladder. Each rung adds a specific guarantee and a specific operational cost. Stop at the lowest rung that meets the failure model.

These workflow, persistence, event-log and cluster modules are unstable. Pin the version and test **stored records** separately from **live traffic**. Event payloads use `SchemaBinary` in the journal; runner traffic defaults to `SchemaBinary` on the wire, but `SqlMessageStorage` stores JSON-encoded payloads and exits. Changing runner serialization does not migrate old rows.

![Diagram: the durability ladder, from in-memory state through Persistence, EventLog, and Workflow to Cluster entities, with the need that justifies each step up](/diagrams/durability-ladder.svg)

_These are choices, not prerequisites. The diagram groups history with persisted data; the walkthrough tackles jobs and workflows before history. You can use an event log without a workflow, or an entity without either._

## Begin with the failure boundary

Suppose `applyApprovedRaise` must validate an approval, update payroll, and publish a notification. Before choosing an API, write down what must remain true after each failure:

| Failure | Question that chooses the primitive |
| --- | --- |
| The current request is interrupted | May the caller retry the whole operation? |
| The process restarts | Must queued work, cached results, or a wait survive? |
| A worker crashes after payroll accepted the write | Can the write safely be delivered again? |
| A deployment changes the workflow code | Can an older execution still replay deterministically? |
| A cluster node disappears | Which node should own `employee-42` next? |
| A projection is lost | Can authoritative history rebuild it? |

“Exactly once” is usually not an end-to-end guarantee. Effect can durably record messages or completed activity results, but an external API and the Effect store do not share a transaction. A crash can occur after the external commit and before the acknowledgement is stored. Design external writes for **at-least-once delivery** with a stable idempotency key, a uniqueness constraint, or a transactional outbox.

### Start from an invariant and mark the crash windows

State the property first — "every accepted raise reaches *applied* or *dead-lettered*", "no stale owner commits after a handoff" — and then walk the path every unit of work takes:

```text
input -> durable state -> claim -> external effect -> result persisted -> acknowledged
       ^              ^        ^                  ^                   ^
       a crash in any of these gaps must leave the invariant intact
```

If domain state and delivery state live in **different stores**, assume there is no atomic commit between them. An outbox commits the business change and the intent to deliver in **one** database; a relay can still send twice. An inbox or unique command id at the destination makes that duplicate harmless. A version check solves a different problem: rejecting an older write after a newer one.

### Classify every outcome of an external write

On confirmed success, record the result. When a write appears to fail, distinguish three cases:

| Outcome | How you know | What to do |
| --- | --- | --- |
| Failed **before** dispatch | The request was never sent (validation, authorization, connection refused). | Retry under a bounded schedule, or fail the job. |
| Failed with a **known** answer after dispatch | The sink replied with a definite rejection. | Record it; retry only if the rejection is transient. |
| **Unknown** after dispatch | Timeout, interruption, a dropped connection, or a process death after the request left. | Never replay blindly. Re-send only with the same idempotency key, or query the sink's status API; otherwise park it for an operator. |

Separate **accepted** (intent durably stored) from **applied** (outcome confirmed and recorded). Count attempts durably and persist exhaustion. A defect needs investigation. An interrupt may mean cancellation, a worker shutting down or a shard moving; it is not evidence that payroll rejected the raise.

### Label each guarantee by its evidence

When you write down what the system promises, tag every line: **library-proved** (the engine journals a completed `Exit`), **adapter-dependent** (the SQL backend commits the activity result with your row in one transaction), **deployment-dependent** (only one replica consumes this queue), **unsupported** (the library does not fence stale owners), or **design guidance** (we pass an idempotency key). Only the first kind survives a change of backend or topology unexamined.

## Rung zero: ordinary Effects and scoped resources

Start with normal services, `Effect`, `Layer`, `Ref`, `Queue`, fibers, schedules, and scopes. They provide typed composition, concurrency, cancellation, and resource safety inside one running process. They do not survive process loss.

**Contextual.** Provide the `Payroll` service before running. This is enough when the caller can retry and payroll deduplicates the command.

```ts
import { Context, Effect, Schema } from "effect"

class PayrollError extends Schema.TaggedError<PayrollError>()("PayrollError", {
  message: Schema.String
}) {}

class Payroll extends Context.Service<Payroll, {
  readonly applyRaise: (input: {
    readonly employeeId: string
    readonly newSalary: string
    readonly idempotencyKey: string
  }) => Effect.Effect<void, PayrollError>
}>()("app/Payroll") {}

const applyApprovedRaise = (input: {
  readonly approvalId: string
  readonly employeeId: string
  readonly newSalary: string
}) =>
  Effect.gen(function*() {
    const payroll = yield* Payroll
    yield* payroll.applyRaise({
      employeeId: input.employeeId,
      newSalary: input.newSalary,
      idempotencyKey: `approval:${input.approvalId}`
    })
  })
```

If the process dies, an in-memory `Queue`, `Ref`, cache, scheduled fiber, or retry state disappears. Do not describe those as durable because they are wrapped in a `Layer`.

`Effect.acquireRelease` registers cleanup after successful acquisition. In an ordinary sequential scope, releases run in reverse order on **both** success and failure. Check the closing `Exit` in the release function to compensate only on failure. This cannot survive process death: a kill runs no finalizers. See [Failure, Retry, Fallback, and Interruption](failure-retry-fallback-and-interruption) and compare `Workflow.withCompensation` on rung three.

## Rung one: persist data or completed results

Use the persistence family when the unit that must survive is a value or a completed typed result:

- `KeyValueStore` stores raw strings or bytes behind interchangeable backends.
- `Persistence` stores schema-encoded `Exit` values in named stores.
- `PersistedCache` adds an in-memory cache in front of persisted results.
- `RequestResolver.persisted` adds cross-restart result reuse to persistable requests.

This rung avoids recomputation. It does not orchestrate a multi-step process and it does not create a worker queue. Memory layers are test implementations, not durability tests; use a filesystem, SQL, Redis, or browser-backed layer appropriate to the module.

Choose cache keys as durable domain identities, and include every input that changes the answer. Version a key or namespace when the encoded schema or computation semantics change.

Know what this rung is *not*. A persisted cache stores `Exit` values, so it **can replay a cached failure** until its TTL expires; it is not a fleet-wide single-flight (two nodes may compute the same miss concurrently) and it is not a transactional source of truth. A memory-backed `RateLimiter` store limits one process only; the Redis store adds atomic scripts across nodes, not availability, fairness, or persistence guarantees. The [Persistence](../tooling/persistence) page covers each store's layers and time-to-live rules.

## Rung two: persist independent jobs

Use `PersistedQueue` when the durable unit is an independent job. Producers can supply an id to suppress duplicate enqueueing. Consumers `take` work, acknowledge it on success and make failures eligible for another claim up to the attempt limit. Concurrent consumers can finish out of order.

**Contextual.** This snippet is complete at the Effect boundary; production wiring must provide a durable queue store and the application-specific payroll layer.

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"

const RaiseJob = Schema.Struct({
  approvalId: Schema.String,
  employeeId: Schema.String,
  newSalary: Schema.String
})
type RaiseJob = Schema.Schema.Type<typeof RaiseJob>

class Payroll extends Context.Service<Payroll, {
  readonly apply: (
    job: RaiseJob,
    idempotencyKey: string
  ) => Effect.Effect<void, Error>
}>()("app/Payroll") {}

export const enqueueAndConsume = Effect.gen(function*() {
  const payroll = yield* Payroll
  // The retry policy belongs to the queue definition, not to take().
  const queue = yield* PersistedQueue.make({
    name: "approved-raises",
    schema: RaiseJob,
    maxAttempts: 8
  })

  yield* queue.offer(
    {
      approvalId: "approval-917",
      employeeId: "employee-42",
      newSalary: "132000.00"
    },
    { id: "raise:approval-917" }
  )

  yield* queue.take(
    (job, item) =>
      payroll.apply(job, `raise:${job.approvalId}`).pipe(
        Effect.annotateLogs({ queueItemId: item.id, attempt: item.attempts })
      )
  )
})

export const MemoryQueueLayer = PersistedQueue.layer.pipe(
  Layer.provide(PersistedQueue.layerStoreMemory)
)
```

The custom offer id makes producer retries idempotent: de-duplication survives completion until `PersistedQueue.layerCleanup` removes the finished element (30 days by default). That is the default `deduplicate: "untilRemoved"` mode; `offer(value, { id, deduplicate: "untilExecuted" })` instead reserves the id only while the element is pending or retrying, which coalesces repeated triggers but is not an idempotency key (see [PersistedQueue](../tooling/persistence#persistedqueue)). An element that exhausts `maxAttempts` — or no longer decodes with the queue schema — is dead-lettered and kept until you drain it or set `failedTimeToLive`. None of this makes the external payroll operation atomic. Pass a stable domain key to payroll as well.

`take` invokes your handler for **one** item. It returns the handler's value or propagates its failure after scoped settlement. If payroll fails, this example ends; another `take` is needed to retry the item. Run a worker loop with an explicit failure policy. The next claim can be any eligible job, not necessarily the one just offered.

| What happened to attempt 1? | What the next consumer sees |
| --- | --- |
| Handler failed and attempts remain | Attempt 2 after the retry delay. `maxAttempts` (default 10, here 8) sets the limit; an exhausted `retrySchedule` repeats its final delay, not the job limit. |
| Pure interruption and successful cleanup | The claim is released without charging an attempt: attempt 1 again. |
| Process killed while holding a durable claim | No finalizer ran. The claim counted; after recovery the next claim is attempt 2 if budget remains. |
| Stored job cannot decode | The item is dead-lettered; `take` skips it internally rather than returning a schema error. |

`offer(value, { id, delay: "30 seconds" })` postpones only the first delivery; retries still use the queue's `retrySchedule`. A duplicate id does not change its existing delay. SQL uses the database clock and rounds delays up to seconds; Redis relies on agreement between producer and polling-worker clocks. Zero, negative, or omitted delays enqueue immediately. An infinite delay returns the id **without storing anything**, including no deduplication record: it is not a parked job. With delayed and retried work, FIFO is not a promise of global completion order.

> **Migration:** the Redis `PersistedQueue` lock format changed with per-acquisition fencing and is incompatible with older workers on the same prefix. Stop every old worker and let its locks expire before starting upgraded workers; do not run a mixed fleet. See [PersistedQueue](../tooling/persistence#persistedqueue).

Use this rung for email delivery, document rendering, imports, and other retryable jobs whose lifecycle is essentially “pending, processing, done, or exhausted and awaiting operator recovery.” When the process must pause, branch, compensate, and remember multiple completed steps, move up one rung.

### A lease is not a fence

Suppose worker A pauses, B takes over and applies salary version 8, then A wakes and submits version 7. A lease on a queue claim or a shard did not stop A. The SQL and Redis `PersistedQueue` stores tie settlement and lock refresh to one acquisition, so A cannot settle B's claim. A cluster runner also re-checks its shard lock before storing a persisted final reply. Neither check reaches payroll:

- For **different commands**, have payroll reject a stale version atomically, for example `UPDATE ... WHERE version = $expected`. Check the affected row count. Generate, persist and propagate the version yourself.
- For **repeated delivery of one command**, enforce uniqueness of its idempotency key. Two distinct approval ids can both be unique and still arrive in the wrong order.
- Size lease durations for the pauses you actually observe, not for the happy path.

**Process death skips that process's finalizers.** `Effect.acquireRelease` and `Layer` teardown cannot clean up after a killed owner. `Workflow.addFinalizer` instead belongs to terminal execution: an abandoned attempt skips it, but replay can register it on a new owner and run it when the workflow eventually completes. It is neither a crash hook nor an exactly-once cleanup guarantee. Restart behavior must never depend on old-owner cleanup having run, and graceful shutdown should acknowledge only work whose outcome is already committed.

## Rung three: orchestrate a durable business process

`Workflow` describes deterministic orchestration. `Activity` contains every side effect and source of nondeterminism. The workflow engine journals completed activity `Exit` values; replay returns a recorded result instead of deliberately executing that activity again.

The activity can still run more than once if the worker is interrupted after the external side effect commits but before its `Exit` is durably recorded. Its `name` is a stable journal key, and `Activity.idempotencyKey(name)` produces a stable token for the external system.

**Contextual.** The contract and implementation compile as one module; `writePayroll` is the application adapter that the deployment supplies.

```ts
import { Effect, Schema } from "effect"
import { Activity, DurableClock, Workflow } from "effect/workflow"

class PayrollUnavailable extends Schema.TaggedError<PayrollUnavailable>()(
  "PayrollUnavailable",
  { message: Schema.String }
) {}

export const ApplyApprovedRaise = Workflow.make("ApplyApprovedRaise", {
  payload: {
    approvalId: Schema.String,
    employeeId: Schema.String,
    newSalary: Schema.String
  },
  success: Schema.String,
  error: PayrollUnavailable,
  idempotencyKey: ({ approvalId }) => approvalId
})

export const ApplyApprovedRaiseLayer = ApplyApprovedRaise.toLayer(
  Effect.fn("ApplyApprovedRaise")(function*(payload) {
    yield* Activity.make({
      name: "WritePayroll",
      error: PayrollUnavailable,
      execute: Effect.gen(function*() {
        const key = yield* Activity.idempotencyKey("WritePayroll")
        yield* writePayroll(payload.employeeId, payload.newSalary, key)
      })
    })

    yield* DurableClock.sleep({
      name: "PayrollPropagationWindow",
      duration: "10 minutes"
    })

    return `raise ${payload.approvalId} applied`
  })
)

declare const writePayroll: (
  employeeId: string,
  newSalary: string,
  idempotencyKey: string
) => Effect.Effect<void, PayrollUnavailable>
```

The workflow body will run again during replay. Never read the ordinary clock, generate random values, call an external service, or mutate process state directly in it. Put that work in a named `Activity` or use a durable primitive:

- `DurableClock` for a scheduled wake-up (the ten-minute wait above suspends; by default waits of 60 seconds or less can restart from zero after a crash);
- `DurableDeferred` for an out-of-band approval or webhook;
- `DurableQueue` to hand a step to separately deployed workers and receive their typed outcome, including a handler failure;
- compensation or finalizers when the process needs explicit cleanup semantics.

The in-memory workflow engine proves contracts and control flow only. A production engine needs durable storage, and workflow changes need compatibility discipline: retain stable workflow, activity, sleep, and deferred names for in-flight executions.

**Starting is different from joining.** `{ discard: true }` still links child completion wakes and parent interruption. `{ discard: true, detached: true }` omits both links for **that call**. A later ordinary `execute` with the same execution key joins the child and registers the waiter for a wake. Several parents can join one child.

**Resume is not retry.** `Workflow.SuspendOnFailure` parks the execution's own failure for explicit `resume` or `interrupt`. `Activity.retry` runs its retry policy first. After exhaustion, resuming can simply replay the stored failures and park again. See [detached children and recovery](../systems/workflows-durable-execution#detached-children-and-failure-suspended-recovery).

Three behaviors of the cluster-backed engine shape how you write the body:

- **An owner can abandon an attempt.** On runner shutdown or shard loss the abandoned attempt writes no new run result, runs no compensation or `Workflow.addFinalizer`, and does not wake its parent. Previously recorded steps remain. The next owner can repeat unfinished work.
- **Workflow cleanup is not a status feed.** `Workflow.addFinalizer` can be registered on each replay. Earlier registrations can see a synthetic success even if the execution failed. For sockets, locks and temp files use owner-local scope finalizers under `Workflow.provideScope`; they run on graceful abandonment too.
- **Compensation is a saga action, not an atomic rollback.** `Workflow.withCompensation` undoes a successful top-level step on terminal workflow failure. It can fail or run more than once. Give it its own idempotency key and record its outcome. A safe `interrupt` request alone is not a terminal failure: the body can still finish without suspending.

Under `ClusterWorkflowEngine` a workflow entity can passivate after ten seconds idle. Do not depend on process-local state still being present at resume. The [workflow chapter](../systems/workflows-durable-execution#finalizers-compensation-and-cancellation) covers the five cancellation events to test.

## Rung four: make immutable events authoritative

Use `effect/eventlog` when the durable unit is a domain fact and current state must be reproducible from history. An event log is not merely a queue with long retention. Events are immutable business facts, handlers update projections, and replay or replication can rebuild those projections.

Effect's `EventLog` is handler-first: it runs the matching handler and only commits the journal entry if the handler succeeds. With `SqlEventJournal`, SQL-backed handler work using the supplied `SqlClient` can share the journal transaction. IndexedDB cannot make arbitrary handler work and its later journal write one transaction, so backend choice changes the atomicity boundary.

**Illustrative.** This is the portable event contract; see the event-log chapter for handler, journal, identity, and sync layers.

<!-- effect-example id=eventlog.compensation-event-contract check=pseudocode -->
```ts
import { Schema } from "effect"
import { EventGroup, EventLog } from "effect/eventlog"

export const CompensationEvents = EventGroup.empty.add({
  tag: "RaiseApplied",
  payload: Schema.Struct({
    approvalId: Schema.String,
    employeeId: Schema.String,
    newSalary: Schema.String
  }),
  primaryKey: ({ employeeId }) => employeeId
})

export const CompensationEventSchema = EventLog.schema(CompensationEvents)
```

Here `employeeId` groups conflicting `RaiseApplied` facts. It does **not** deduplicate `approvalId`. Two calls to `write` produce two journal entries, even with identical payloads. A projection receiving an older salary after a newer one must resolve the conflict or it can disagree with an ordered rebuild. Choose an event log for history or replication, not simply to retry work.

The `SchemaBinary` event payload must remain decodable. Test old bytes against the new schema; if incompatible, migrate them or start a new store id with the old journal kept read-only. Changing RPC transport serialization alone cannot repair a stored payload.

Replication is at-least-once. The sync loop retries a failed remote write indefinitely on a capped backoff, re-authenticates and retries when the server answers `Forbidden`, and skips the remote call entirely when nothing is uncommitted; the server acknowledges writes rather than echoing them back, and the receiving side de-duplicates by entry id. A replayed remote batch that fails to decode or whose handler fails is retried rather than committed unapplied. The remote protocol and the encrypted batch format change across releases — upgrade clients and servers together (see [Event Log](../systems/event-log-event-sourcing)). Design projections so that seeing an entry twice is harmless.

## Rung five: distribute ownership by key

Cluster entities are addressable actors whose ids are mapped to shards and owned by runners. They solve placement, routing, per-key serialization, passivation, and failover. By default, entity RPC messages are volatile. Annotate an RPC with `ClusterSchema.Persisted` when that message requires durable at-least-once delivery.

**Illustrative.** The entity contract shows the durability choice at the individual RPC boundary.

<!-- effect-example id=cluster.employee-entity-contract check=pseudocode -->
```ts
import { Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

const ApplyRaise = Rpc.make("ApplyRaise", {
  payload: {
    approvalId: Schema.String,
    newSalary: Schema.String
  },
  success: Schema.Void
}).annotate(ClusterSchema.Persisted, true)

const ReadCurrentSalary = Rpc.make("ReadCurrentSalary", {
  success: Schema.String
})

export const Employee = Entity.make("Employee", [
  ApplyRaise,
  ReadCurrentSalary
])
```

Entity handlers run sequentially per live instance unless `concurrency` or `Rpc.fork` opts into overlap. Rebuild state after passivation or a move. `ApplyRaise` above saves a request with durable `MessageStorage`, not the salary. Two fresh invocations are distinct: to deduplicate retries, add `primaryKey: ({ approvalId }) => approvalId` to `Rpc.make` and protect the debit itself against redelivery before a reply commits.

| Situation | Volatile RPC | Persisted RPC with durable storage |
| --- | --- | --- |
| `discard: true` returns successfully | Normally a delivery acknowledgement, not handler success. Unassigned sends can be abandoned during teardown. | The request was stored; notification and a reply need not have completed. |
| Shard moves | `Sharding` retries unavailability and non-assignment by default; no stored reply resolves ambiguous delivery. | A waiter can recover the next owner's reply from storage. Shutdown of its **own** runner interrupts the wait. |
| New address at `maxResidentEntities` (default 10,000) | `MailboxFull` can surface immediately. | The message waits in storage for a free slot. |
| Calling runner disconnects | An interruptible handler is interrupted; it may already have written. | Disconnect alone does not cancel the request. Explicit caller interruption can still send an interrupt. |

**Runner wire format is a cluster-wide contract.** Runner-to-runner traffic is serialized with `SchemaBinary` by default (`serialization: "binary"` on `NodeClusterSocket.layer` / `NodeClusterHttp.layer` and the Bun and Deno equivalents); `serialization: "ndjson"` is the text-based alternative both generations of a rolling upgrade can share. A cluster cannot mix runners on different serialization settings, and a change to the RPC envelope itself (such as the optional `discard` field added to requests) changes the binary fingerprint, so runners on either side of such a release must be upgraded together. Likewise, a rollout that changes the default must pin every node to the same `serialization` option throughout the rollout and rehearse a mixed-version pair in staging first. See [Cluster & Sharding](../systems/cluster-sharding#transport-options).

Persisted messages and their replies stay in `MessageStorage` so duplicates are recognised; for an entity type that handles an unbounded stream of distinct requests, bound that storage with [`MessageRetention`](../systems/cluster-sharding#messageretention), choosing a retention longer than any caller's retry window (a primary key re-sent after deletion runs again). Never apply it to workflow or `ClusterCron` entities. The same entity and workflow definitions can also run on Cloudflare Durable Objects through the experimental `@effect/platform-cloudflare`, where each entity id is its own object with SQLite storage and there are no runners or shard locks ([Running on Cloudflare Durable Objects](../systems/cluster-sharding#running-on-cloudflare-durable-objects)).

Use entities when many keys need single-owner logic spread across machines. Use a singleton for one cluster-wide process. Distribution may sit below a workflow engine, host workers for a persisted queue, or expose an event-sourced aggregate, but those are compositions—not substitutes for one another.

## Compose rungs by assigning one owner to each truth

A production raise application might use only a workflow and an idempotent payroll adapter. A larger system might use this composition:

1. An HTTP command starts `ApplyApprovedRaise` with `approvalId` as its workflow idempotency key.
2. A named activity writes payroll with an activity-derived idempotency token.
3. After payroll confirms, another activity records `RaiseApplied`. In **one** transaction on the same `SqlClient`, insert a unique `approvalId` and append through `SqlEventJournal` only for a new id. If the activity crashes after commit, a retry verifies the existing approval matches and returns success without appending again.
4. Projections serve reads; cluster entities are introduced only if per-employee distributed ownership is required.

Do not let a queue row, workflow journal, event, and entity `Ref` all claim to be the authoritative status. Name one source of truth and treat the others as delivery state, orchestration state, projections, or caches. Record a durable handoff before acknowledging its predecessor, or use a transaction/outbox when both records share a database.

### A compact selection guide

| Need | Smallest fitting primitive |
| --- | --- |
| Retry during one process lifetime | `Effect.retry` and `Schedule` |
| Cache a typed result across restarts | `PersistedCache` or persisted resolver |
| Deliver an independent job after restart | `PersistedQueue` |
| Resume a multi-step process and durable waits | `Workflow`, `Activity`, durable primitives |
| Preserve immutable domain history and rebuild projections | `EventLog` |
| Route typed commands to one owner per key across nodes | Cluster `Entity` |
| Make selected entity messages survive failover | `ClusterSchema.Persisted` plus durable `MessageStorage` |
| Keep persisted entity storage bounded | `MessageRetention` (not for workflow or `ClusterCron` entities) |

## Treat persisted bytes as input, and their names as a contract

Everything above rung zero writes bytes that a *later* version of your program will read. Two rules follow.

**Stored records are untrusted input.** Persist an explicit envelope — protocol version, tenant, a stable operation id, a state tag, attempt metadata, a bounded payload, timestamps from a declared clock, and the fencing token if the sink needs one — and validate version, identity, and size *before* any business interpretation. A record you cannot decode is not a retryable failure: quarantine it durably where an operator can see it. `PersistedQueue` does this for you (an undecodable element is dead-lettered instead of being retried); for your own tables, do the equivalent.

**Names are identities.** Store ids, queue names, workflow tags, activity and deferred names, event tags, entity types, RPC tags and computed keys can all address live data. Renaming a TypeScript import does not migrate it. For a pair of strings use a stable encoder such as `JSON.stringify([cycleId, employeeId])`: joining `["a:b", "c"]` and `["a", "b:c"]` with `:` produces the same `a:b:c`.

| Rollout strategy | Use it when |
| --- | --- |
| Drain, then deploy | In-flight work is short and you can pause intake. |
| Read-old / write-new | The new schema can still decode old records; keep old readers and handlers until the backlog is gone. |
| Route by version | Old and new code must coexist for long-lived executions; the version is part of the identity. |
| Verified migration | Records must be rewritten; test the migrator on production-shaped fixtures and keep a rollback copy. |
| New identity | Semantics changed; start `…V2` and let the old name finish. |

Before any of them, **inventory what is in flight** — suspended workflows and their longest wait, queue depth and dead letters, unacknowledged persisted messages — and test old fixtures against new code, plus old and new workers against one store. Do not read mutable ambient configuration during a replay; capture it once in a journaled step.

## Capstone validation plan

Validate the chosen guarantee, not only the happy-path return value:

1. Unit-test the domain services and idempotency-key derivation with ordinary test layers.
2. Redeliver the same queue item, activity, or persisted RPC and prove the external state changes once.
3. Kill the worker after the external commit but before acknowledgement; restart it and verify recovery.
4. For workflows, suspend and resume with the production storage backend and test replay of an older execution against the new deployment.
5. For event sourcing, import newer and older salaries in reverse order, then compare an empty projection rebuilt from history with the live one. Fail the second item in a batch and check both journal and projection.
6. For cluster entities, passivate an instance and fail over a runner; prove state reconstruction and persisted-message behavior.
7. Test poison messages and permanent failures so retries terminate, surface diagnostics, and reach an operator-controlled recovery path.
8. Pause an owner past its lease (freeze the process, let another take over, then thaw it) and prove the stale owner's write is rejected by the sink.
9. Run old and new code against one store, and replay fixtures of old stored bytes on the new build; include a corrupt record and check it is quarantined, not retried.
10. Take storage away mid-operation and verify nothing is acknowledged that was not persisted; then restore from a backup and resume in-flight work.
11. For a cluster upgrade, rehearse the serialization pin with one old and one new runner before touching production.

Keep three lanes separate, because each proves something different: a **deterministic** lane (memory layers, `TestClock`) proves the state machine and compensation order; an **adapter** lane on the production backend with real kill-and-restart proves durability and redelivery; an **artifact** lane runs the built deployable with its real configuration and shutdown signals. A green deterministic lane says nothing about crash durability.

## Operational checklist

- Pin the exact Effect release while using unstable modules.
- Give stores, queues, workflows, activities, deferreds, events, entities, and RPCs stable names.
- Use domain idempotency keys at every external-write boundary.
- Decide retention, compaction, schema migration, encryption, backup, and restore policy for every durable store.
- Monitor queue age, attempts, exhausted items, suspended workflows, replay failures, shard ownership, and storage latency.
- Bound retries and distinguish transient failures from permanent typed failures.
- Verify the real production backend; memory layers cannot demonstrate crash durability.
- Document which record is authoritative and which records are delivery or projection state.
- Rehearse deployment compatibility while durable work is still in flight, including stored-format changes (event-log payloads) and wire-format changes (cluster `serialization`).
- Classify every external write outcome as before-dispatch, known, or unknown; never auto-replay an unknown.
- Protect sinks against stale owners with a version or fencing check; a lease alone is not enough.
- Never rely on finalizers for restart correctness; a kill skips them.
- Alert on cluster residency approaching `maxResidentEntities` and on persisted-message backlog age.
- Authenticate, authorize, and audit operator actions (inspect, interrupt, resume, redrive, quarantine release), and run restore drills rather than trusting that backups exist.

Continue with [Workflows & Durable Execution](../systems/workflows-durable-execution.md), [Persistence](../tooling/persistence.md), [EventLog & Event Sourcing](../systems/event-log-event-sourcing.md), [Cluster & Sharding](../systems/cluster-sharding.md), and [Testing an Effect Application](./testing-an-effect-application.md).
