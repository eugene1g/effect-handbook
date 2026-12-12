# Workflows & Durable Execution

Suppose payroll accepts a raise and the worker dies. What will the next worker do? If the **WorkflowEngine** recorded the **Activity**'s completed `Exit`, replay uses that result. If only payroll recorded the write, the activity can run again. Give payroll the same idempotency key on every delivery. The workflow journal and payroll do not share a transaction.

**Replay starts the workflow body from the beginning**, not at a saved line of JavaScript. Keep branching deterministic: put clock reads, randomness and external writes in named activities. Use `DurableClock` for timers, `DurableDeferred` for an external decision, and `DurableQueue` to await a separate worker. Recovery after process loss requires a persistent engine and storage; `WorkflowEngine.layerMemory` loses the journal too.

## Workflow

`effect/workflow` — unstable

`Workflow.make(tag, options)` takes a stable tag, payload fields or a struct schema, optional `success`/`error` schemas (defaults `Schema.Void`/`Schema.Never`), and an `idempotencyKey` function. `yield* workflow.executionId(payload)` computes the id without starting anything. It hashes the length-prefixed tag and the key, **not the entire payload**. With the same engine history, submitting a corrected salary under the same key joins the original execution; it does not amend it. Reject conflicting inputs at intake or model a correction as a new operation.

`workflow.toLayer(execute)` registers the body with the engine and returns a `Layer`. The body receives the decoded payload and execution id and returns an Effect. Drive runs with `workflow.execute(payload)` (await result), `execute(payload, { discard: true })` (fire-and-forget, returns execution id), `poll(id)`, `interrupt(id)`, and `resume(id)`.

```ts
import { Effect, Schema } from "effect"
import { Activity, DurableClock, Workflow } from "effect/workflow"

// Typed, recoverable failure — a normal Schema tagged error.
class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  employeeId: Schema.String
}) {}

// 1. The contract: a merit raise to apply, a confirmation string out, BudgetExceeded as the typed failure.
export const ApproveMeritIncrease = Workflow.make("ApproveMeritIncrease", {
  payload: {
    employeeId: Schema.String,
    cycleId: Schema.String,
    // Decimal text validated by the caller; Schema.String alone accepts any text.
    newBaseSalary: Schema.String
  },
  success: Schema.String,
  error: BudgetExceeded,
  // One approval per employee and cycle; the tuple preserves field boundaries.
  idempotencyKey: ({ employeeId, cycleId }) => JSON.stringify([cycleId, employeeId])
})

// 2. The implementation: deterministic glue around journaled activities + a durable wait.
export const ApproveMeritIncreaseLayer = ApproveMeritIncrease.toLayer(
  Effect.fn("ApproveMeritIncrease")(function*(payload, executionId) {
    // Each side effect lives in an Activity. Its recorded result is replayed,
    // while an interrupted delivery may run again before that result is recorded.
    const reservation = yield* Activity.make({
      name: "ReserveMeritBudget",
      success: Schema.String, // a budget reservation id
      error: BudgetExceeded,
      execute: Effect.gen(function*() {
        const idempotencyKey = yield* Activity.idempotencyKey("ReserveMeritBudget")
        return yield* reserveBudget(
          payload.cycleId,
          payload.employeeId,
          payload.newBaseSalary,
          idempotencyKey
        )
      })
    })

    // Survive a restart while we wait out the HRBP review SLA window.
    yield* DurableClock.sleep({ name: "HrbpReviewSla", duration: "2 days" })

    yield* Activity.make({
      name: "WriteSalaryToHris",
      execute: Effect.gen(function*() {
        const idempotencyKey = yield* Activity.idempotencyKey("WriteSalaryToHris")
        yield* writeSalary(payload.employeeId, payload.newBaseSalary, idempotencyKey)
      })
    })

    return `merit increase for ${payload.employeeId} applied (${reservation})`
  })
)

declare const reserveBudget: (
  cycleId: string,
  employeeId: string,
  amount: string,
  idempotencyKey: string
) => Effect.Effect<string, BudgetExceeded>
declare const writeSalary: (
  employeeId: string,
  amount: string,
  idempotencyKey: string
) => Effect.Effect<void>
```

Two annotations change failure handling. `Workflow.CaptureDefects` defaults to `true`: a defect becomes a recorded failure, and a defect closing the final run's scope is combined into its `Complete` result. `workflow.annotate(Workflow.SuspendOnFailure, true)` opts into [parking a failed execution](#detached-children-and-failure-suspended-recovery) for operator intervention instead.

### Finalizers, compensation, and cancellation

Three cleanup mechanisms exist, and they answer to different owners.

| Mechanism | Runs when | Use it for |
| --- | --- | --- |
| `Workflow.addFinalizer((exit) => …)` | The workflow scope closes, normally on execution completion. Skipped when an owner abandons an attempt. Earlier registrations can see a synthetic success. | Idempotent cleanup that can be performed by the finishing owner, **not** authoritative status publication. |
| `Workflow.withCompensation(step, undo)` | The execution terminates in failure **after** `step` succeeded. Built on `addFinalizer`, so it shares its rules. | Saga-style undo of a committed top-level step. |
| Scope finalizers under `Workflow.provideScope(effect)` / `Workflow.scope` | The workflow scope closes on **this owner** — including when the attempt is abandoned for replay. | Process-local resources: a socket, a lock handle, a temp file. |

```ts
import { Effect, Schema } from "effect"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"

const HrbpDecision = DurableDeferred.make("HrbpDecision", {
  success: Schema.Literals(["approved", "rejected"])
})

export const EquityGrant = Workflow.make("EquityGrant", {
  payload: { grantId: Schema.String },
  success: Schema.String,
  error: Schema.Literal("Rejected"),
  idempotencyKey: ({ grantId }) => grantId
})

export const EquityGrantLayer = EquityGrant.toLayer(
  Effect.fn("EquityGrant")(function*({ grantId }) {
    // Removing an already-removed reminder is harmless, whatever the outcome.
    yield* Workflow.addFinalizer(() => clearReminder(grantId))

    // Saga step: if the run later fails, release the shares that were reserved.
    const reservationId = yield* Activity.make({
      name: "ReserveShares",
      success: Schema.String,
      execute: reserveShares(grantId)
    }).pipe(
      Workflow.withCompensation((reservation) => releaseShares(reservation))
    )

    // Owner-local resource: closed with the workflow scope on THIS process.
    yield* Effect.acquireRelease(openAuditSocket(grantId), (socket) => socket.close).pipe(
      Workflow.provideScope
    )

    const decision = yield* DurableDeferred.await(HrbpDecision)
    if (decision === "rejected") return yield* Effect.fail("Rejected" as const)
    return `${grantId}: approved (${reservationId})`
  })
)

declare const clearReminder: (grantId: string) => Effect.Effect<void>
declare const reserveShares: (grantId: string) => Effect.Effect<string>
declare const releaseShares: (reservationId: string) => Effect.Effect<void>
declare const openAuditSocket: (
  grantId: string
) => Effect.Effect<{ readonly close: Effect.Effect<void> }>
```

- **Never release a process-local resource from `addFinalizer`.** If the owner is lost the finalizer is skipped here, and when it eventually runs it may be on another machine.
- **Compensation is not an atomic rollback.** It is an ordinary effect that can fail, be interrupted, or run more than once; make it idempotent and record its own outcome.
- **Registration happens on every pass through the body.** In memory or on the same cluster activation, suppose `EquityGrant` suspends once and is then rejected. Replay reads the reservation instead of reserving again. The final run's scope closes with failure: it releases the shares and clears the reminder. The earlier scope closes with `Exit.void`: it skips compensation but clears the reminder again. An empty scope can be reused. A retained scope can keep a socket open across a suspension, so prefer `Effect.scoped` around the short operation that actually uses it. Read the stored result with `poll` for authoritative status.
- **Compensate a top-level step.** Wrap the activity in `Workflow.withCompensation`, not a nested operation inside its `execute`. Returning `"rejected"` as a successful result would not trigger compensation; the example fails explicitly.
- **Finalizers wait for the body's cleanup.** `Workflow.intoResult` (which wraps every run) lets the handler's own interruption cleanup finish before workflow finalizers and compensation run, even when the interrupt lands right after startup. In `layerMemory`, resuming an execution whose previous run ended in a defect starts a fresh execution scope, and concurrent wakes set up one run at a time, so `addFinalizer` callbacks are not fired early by a resume. Nor does a durable timer or deferred that completes while another step is still running end the workflow scope early: finalizers run only when the execution actually completes.
- **An interrupted child surfaces as a defect in the parent.** When a child workflow that the parent awaits is interrupted, the parent's `child.execute(...)` dies with a defect (`<Child>.execute: execution "<id>" was interrupted`) instead of being interrupted, so the parent can recover with `Effect.catchDefect` or `Effect.exit` and complete; with `ClusterWorkflowEngine` the interrupt also wakes a suspended parent.
- **A workflow cannot await its own execution.** Calling `execute` without `discard` for the current workflow and payload (same execution id) from inside its body dies with a defect (`<Tag>.execute: execution "<id>" cannot await itself`) instead of hanging.

**Cancellation is not rollback.** Test these five events separately:

| Event | What to expect |
| --- | --- |
| The caller stops awaiting `execute` | This alone does not request workflow cancellation. |
| `workflow.interrupt(id)` | Requests a **safe** interrupt. A parked run can replay to reconstruct compensation; a running body can finish normally if it never needs to suspend. A body-level `Effect.onExit` cannot see the deposited interrupt as such. |
| The body suspends | Attempt-local cleanup runs; workflow finalizers and compensation wait. |
| The cluster owner abandons the attempt | The next owner can replay. Do not infer that external writes were undone. |
| Cancellation races completion | Check `poll` for the terminal `Exit`. Returning from `interrupt` is not proof of cancellation. |

`engine.interruptUnsafe(workflow, id)` can interrupt running work instead of waiting for suspension. An interrupted execution can replay to finish cancellation; superseded compensations do not run a second time merely because of that replay. This cannot retract an external request already dispatched.

### Detached children and failure-suspended recovery

`child.execute(payload, { discard: true })` returns the execution id without waiting, but the child remains linked: its completion wakes the parent and parent interruption interrupts it. Opt into `{ discard: true, detached: true }` only for deliberately independent work. A detached call registers neither a completion wake nor interruption linkage for its caller; the cluster engine still records the parent for observability. Detachment belongs to the call, not to the execution: a later non-detached `execute` of the same payload — from the same parent or another workflow — joins the running execution and does register its caller for a completion wake. Several parents may await one shared child execution; all of them are woken when it completes, in `WorkflowEngine.layerMemory`, `ClusterWorkflowEngine`, and the Cloudflare engine alike. Detachment is available only with `discard: true`, not as a generic background-fiber switch.

`Workflow.SuspendOnFailure` is an operator-recovery boundary, not a retry schedule; to retry automatically, wrap the activity in [`Activity.retry`](#durable-retry-schedules), whose policy sees failures before the run suspends. An execution's own failure suspension carries `Workflow.Suspended.failed: true` and does not retry the failed activity until explicitly resumed. Interrupting that execution completes it as interrupted without re-running the failed activity; inherited child failures do not set the parent's `failed` marker. Ordinary durable waits still resume automatically when their dependency completes.

`suspendedRetrySchedule` controls how an **outside caller** waiting in `execute` checks again, not when to retry a failed activity. The default starts at 200 ms, grows by 1.5× and caps at 30 seconds. A finite schedule that runs out defects the wait. Completion can wake the caller early (in the cluster, only on the owning runner); another suspension does not itself trigger that wake.

Losing `DurableDeferred.raceAll` branches release their waits. A late losing clock or deferred does not replay the continuing workflow. A new cluster owner can read a stored but unprocessed completion to recover the winner; if shutdown interrupted a raced activity with the other branches parked, the next owner can replay. Include parallel activity suspension plus deferred completion in recovery tests.

### Abandoned run attempts

With `ClusterWorkflowEngine`, a run can be interrupted for a purely transient reason: its runner is shutting down, or the shard moved. The engine classifies that interrupt as an **abandoned attempt**:

- the abandoned attempt produces no new workflow result, failure, or suspension record; previously journaled activity replies remain;
- `addFinalizer` callbacks and compensations do **not** run, and a parent workflow is **not** resumed;
- owner-local scope finalizers still run, so process resources are released; scopes from earlier runs that suspended are kept through the suspension and released when the execution completes or the owner tears down;
- the execution is replayed from its journal by the next owner, where completed activities return their recorded results.

An in-flight activity may execute again. Test ownership loss with the cluster engine: closing `WorkflowEngine.layerMemory` can run compensation for a running workflow and is **not** a simulation of a shard handoff.

**Reach for it when** you have a multi-step business process that must survive restarts, suppress replay after completed steps are recorded, and be resumable and idempotent by a stable key.

## Activity

`effect/workflow` — unstable

`Activity.make({ name, success, error, execute })` wraps an Effect so the engine runs it, persists its `Exit`, and — on later replay after that persistence succeeds — returns the stored result instead of re-executing. An `Activity` *is* an Effect (use `yield*`), so it composes like any other. Before the `Exit` is durably recorded, an interrupted or redelivered Activity may execute again.

The journal identifies an attempt by **execution id, activity name and attempt number**, not by the arguments captured in `execute`. Give each logical step a stable, unique name. Two iterations over different employees using `"WriteSalary"` can reuse the first result. Include the employee id in the name if each employee is a separate operation.

```ts
import { Effect, Schema } from "effect"
import { Activity } from "effect/workflow"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {}) {}

const PostSalaryChange = Effect.gen(function*() {
  // Activity.CurrentAttempt is a Context.Reference holding the retry attempt (starts at 1).
  const attempt = yield* Activity.CurrentAttempt
  const idempotencyKey = yield* Activity.idempotencyKey("WriteSalaryToHris")
  yield* Effect.log(`writing salary change to HRIS, attempt ${attempt}`)
  return yield* callHrisApi(idempotencyKey)
}).pipe(
  // Activity.retry bumps CurrentAttempt on each attempt. Without `schedule`, attempts
  // follow each other immediately inside this one activity run.
  Activity.retry({ times: 5 })
)

const WriteSalaryActivity = Activity.make({
  name: "WriteSalaryToHris",
  success: Schema.String, // the HRIS record revision id
  error: HrisUnavailable,
  execute: PostSalaryChange
})

declare const callHrisApi: (idempotencyKey: string) => Effect.Effect<string, HrisUnavailable>
```

Here `times: 5` allows **six** calls inside one activity delivery; only the outer activity result is recorded. A restart before that result can start the loop over. To journal separate attempts, apply `Activity.retry` **outside** `Activity.make`, as below.

The separate `interruptRetryPolicy` defaults to at most ten retries for causes containing interruption (400 ms × 1.5, capped at 10 seconds). Suspension bypasses this retry; an exhausted non-suspension interruption becomes a defect. A replacement schedule receives `Cause<unknown>`: retain a `Cause.hasInterrupts` predicate and a finite bound unless retrying typed failures and defects is intentional.

Under `ClusterWorkflowEngine`, resetting an activity's underlying cluster request so a retried attempt can re-execute is itself retried (bounded, exponential backoff) if that reset fails transiently — a transient failure to apply the reset no longer stalls the workflow run.

> **Tip:** `Activity.idempotencyKey(name)` derives a deterministic hash from the current execution id and the name (optionally folding in the attempt) — useful as a dedup token to pass to external systems so retried writes cannot post twice. `Activity.raceAll(name, [a, b, c])` runs several activities as a durable, success-biased race: the first success wins, or the collected failure wins only if every activity fails. The chosen result is journaled across restarts.

**Scope the idempotency key to the logical operation.** `Activity.idempotencyKey(name)` hashes the execution id and the name, so every retry and every replay of that activity sends the *same* token — right when all attempts are one logical operation, such as one payroll write. Pass `{ includeAttempt: true }` only when each attempt is meant to create a distinct external resource. Never mint a fresh random key inside the activity: a replay would produce a different one and defeat the dedup.

**Suspension inside an activity replays the activity itself.** If `execute` writes payroll and then awaits a child that suspends, there is no completed activity result yet. Replay can write payroll again **without a crash**. Split the write and the wait. With `Effect.all([...], { concurrency })`, child starts already in progress (including discarded starts) can dispatch before suspension; a bounded fan-out may require multiple replays. The attempt's resources are released while it waits, and a child completing during cleanup can still wake the parent.

**SQL transaction boundary.** With `ClusterWorkflowEngine` and `SqlMessageStorage`, `.annotate(ClusterSchema.WithTransaction, true)` opts an activity into the storage transaction (default `false`). Writes on the same `SqlClient` commit with the activity result. Unlike a [failing entity RPC](cluster-sharding#messagestorage), an activity's typed failure is **data inside a successful RPC reply** (`Complete` with a failed `Exit`). A row inserted before `Effect.fail` can therefore commit. If it must roll back, put the business operation in its own `sql.withTransaction` inside `execute`, and test the failed path. HTTP writes still need idempotency or an outbox.

**Reach for it when** a step inside a workflow touches the outside world or is otherwise non-deterministic, and its completed result must be remembered. Design the effect for at-least-once delivery with an idempotency token or transactional boundary.

### Durable retry schedules

`Activity.retry` with a `schedule` retries **across** suspensions instead of inside one run: each failed attempt's time is journaled, and the delay before the next one is a [`DurableClock.sleep`](#durableclock), so an hour-long backoff suspends the workflow rather than pinning a fiber. Apply it to the activity in the workflow body, not inside the activity's `execute`.

```ts
import { Effect, Schedule, Schema } from "effect"
import { Activity, Workflow } from "effect/workflow"

class PayrollUnavailable extends Schema.TaggedError<PayrollUnavailable>()("PayrollUnavailable", {}) {}

export const SyncPayroll = Workflow.make("SyncPayroll", {
  payload: { runId: Schema.String },
  error: PayrollUnavailable,
  idempotencyKey: ({ runId }) => runId
})

export const SyncPayrollLayer = SyncPayroll.toLayer(({ runId }) =>
  Activity.make({
    name: "PushPayrollRun",
    error: PayrollUnavailable,
    execute: Effect.gen(function*() {
      const idempotencyKey = yield* Activity.idempotencyKey("PushPayrollRun")
      yield* pushPayrollRun(runId, idempotencyKey)
    })
  }).pipe(
    // 10 minutes, 20 minutes, ... with a 6-hour schedule budget, not a timeout on pushPayrollRun.
    Activity.retry({
      schedule: Schedule.exponential("10 minutes", 2).pipe(Schedule.upTo({ duration: "6 hours" }))
    })
  )
)

declare const pushPayrollRun: (runId: string, idempotencyKey: string) => Effect.Effect<void, PayrollUnavailable>
```

- **`name` identifies the retry in the journal.** It defaults to the activity's name when `retry` is applied directly to an `Activity`; for a wrapped or plain effect (for example after `Workflow.withCompensation`) the types require an explicit `name`, unique within the workflow. Renaming it, or changing the schedule of running executions, can end replay early or repeat completed waits.
- **Replay re-steps the schedule deterministically**: it uses the recorded attempt times (so `upTo` and elapsed-time conditions do not restart) and randomness seeded from the execution id (so jittered delays repeat). Effects inside the schedule — `while`, `until`, taps — run again on every replay; keep them deterministic and read time from the schedule metadata, not `Clock`.
- **The schedule's input is the typed error**; defects and interruptions are not retried and propagate as they would from `Effect.retry`.
- With a schedule, the effect requires `WorkflowEngine | WorkflowInstance`, so it only runs inside a workflow.

Under `Workflow.SuspendOnFailure`, failures inside `Activity.retry` (with or without a schedule) go to the retry policy first; only when the policy is exhausted and the error escapes does the workflow suspend, and a later `resume` replays the stored failures rather than re-running them.

## DurableClock

`effect/workflow` — unstable

`DurableClock.sleep({ name, duration })` uses an in-memory activity for short waits (≤ 60 seconds by default). For longer waits it schedules a `DurableDeferred` wake-up and *suspends* the workflow, freeing the running fiber. A persistent engine can resume on a different machine after a redeploy.

```ts
import { Effect, Schema } from "effect"
import { Activity, DurableClock, Workflow } from "effect/workflow"

export const EquityGrantApproval = Workflow.make("EquityGrantApproval", {
  payload: { grantId: Schema.String, employeeId: Schema.String, shares: Schema.Natural },
  idempotencyKey: ({ grantId }) => grantId
})

export const EquityGrantApprovalLayer = EquityGrantApproval.toLayer(
  Effect.fn("EquityGrantApproval")(function*({ grantId, employeeId, shares }) {
    // Each destination deduplicates its own notification by grantId.
    yield* Activity.make({ name: "NotifyHrbp", execute: notifyHrbp(grantId, employeeId, shares) })

    // Unconditional timer. Race with an approval deferred to escalate only if unanswered.
    yield* DurableClock.sleep({ name: "vp-approval-sla", duration: "5 days" })

    yield* Activity.make({ name: "EscalateToVp", execute: escalateToVp(grantId, employeeId) })
  })
)

declare const notifyHrbp: (grantId: string, employeeId: string, shares: number) => Effect.Effect<void>
declare const escalateToVp: (grantId: string, employeeId: string) => Effect.Effect<void>
```

> **Warning:** Give every sleep a **stable, unique `name`** within the workflow — it's the journal key for that wake-up. Two sleeps sharing a name will collide on replay.

**`inMemoryThreshold` decides which kind of sleep you get.** A duration at or below the threshold (default 60 seconds) runs as an ordinary `Effect.sleep` inside a journaled activity named `DurableClock/<name>`: cheap, but if the owner dies mid-sleep the activity starts over, so the wait restarts from zero. A longer duration schedules a durable wake-up and suspends the run. Pass `inMemoryThreshold: 0` to force the durable path for every non-zero sleep (an explicit `0` is honored), or raise it when short waits dominate and restart precision does not matter. A zero `duration` returns immediately. The default comes from the `DurableClock.InMemoryThreshold` reference (60 seconds unless provided), so `Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero)` makes every sleep without an explicit option durable; the Cloudflare workflow engine provides exactly that, because a Durable Object may be evicted mid-sleep (see [Cluster & Sharding](cluster-sharding#running-on-cloudflare-durable-objects)).

**Reach for it when** a workflow must wait minutes to months without keeping its body running, with a persistent engine to recover the wake-up.

## DurableDeferred

`effect/workflow` — unstable

`DurableDeferred.make(name, { success, error })` defines a durable, named wait-point. Inside a workflow, `DurableDeferred.await(deferred)` blocks by suspending the run until a result is recorded. Outside the workflow, complete it with a **token** via `DurableDeferred.succeed`, `fail`, or `done`.

The token is a branded string identifying the workflow name, execution id, and deferred name. Obtain one inside the run with `DurableDeferred.token(deferred)`, or derive one externally via `tokenFromExecutionId` / `tokenFromPayload`. It is an address, **not authorization**: verify the approver and the target grant before completing it. Another program can complete it through an engine connected to the same durable store.

```ts
import { Effect, Schema } from "effect"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"

// A wait-point for the VP's sign-off on an equity grant.
const VpSignOff = DurableDeferred.make("VpSignOff", {
  success: Schema.Literals(["approved", "rejected"])
})

// Inside the workflow body: capture a token to hand out, then suspend until the VP decides.
const awaitVpSignOff = Effect.gen(function*() {
  const token = yield* DurableDeferred.token(VpSignOff)
  yield* Activity.make({
    name: "NotifyVp",
    execute: Effect.gen(function*() {
      const idempotencyKey = yield* Activity.idempotencyKey("NotifyVp")
      yield* notifyVp(token, idempotencyKey)
    })
  })
  return yield* DurableDeferred.await(VpSignOff) // suspends the run until completed
})

// Elsewhere — e.g. an HTTP handler when the VP clicks "Approve" in the comp tool:
const resolveSignOff = (token: DurableDeferred.Token) =>
  DurableDeferred.succeed(VpSignOff, { token, value: "approved" })

declare const notifyVp: (
  token: DurableDeferred.Token,
  idempotencyKey: string
) => Effect.Effect<void>
```

`DurableDeferred.into(effect, deferred)` records the outcome for waiters, skipping pure interruption and stripping interrupt reasons from mixed causes. Provide the success and error schemas' **encoding** as well as decoding services. `DurableDeferred.raceAll({ name, success, error, effects })` records the first **success**, or the combined failure when all fail. Model a rejection as a successful `"rejected"` decision if it must beat a timer; a failed branch alone will not win.

In `ClusterWorkflowEngine`, a completion arriving before the new owner registers its wait is retained. Waking a suspended run waits for its reply to be persisted and uses `sharding.reset` with `expectedReplyId`, so an older wake cannot clear a newer result. In memory a workflow can complete its own deferred during finalization without waiting for its own cleanup.

**Reach for it when** a workflow must pause until an out-of-band signal arrives — an external approval, a third-party webhook.

## DurableQueue

`effect/workflow` — unstable

`DurableQueue.make({ name, payload, success, error, idempotencyKey })` defines a durable task queue. A workflow calls `DurableQueue.process(queue, payload)` to enqueue and suspend. A worker built with `DurableQueue.worker(queue, handler)` (a `Layer`) or `makeWorker` drains it.

Both sides need a `PersistedQueueFactory` and `WorkflowEngine` connected to the same respective stores. `process` offers the payload and a deferred token, then awaits the result. The offer id includes the workflow execution id, queue name and payload key: identical work in **different executions** is not coalesced. `worker` runs a scoped pool (`concurrency` defaults to `1` per layer).

**Offer retries are not job retries.** `process`'s `retrySchedule` retries store failures during enqueue. The worker captures the handler's `Exit` and completes the deferred with it. A typed handler error delivered successfully fails the workflow step, not the queue take. Retry transient handler errors inside the worker. Make the work idempotent anyway: a crash between doing the work and settling the item can redeliver it.

**Check the queue as well as the workflow.** If delivery exhausts its attempts without a deferred completion, the dead-lettered item leaves the workflow parked. Recover the item out of band; resuming the workflow alone re-offers the same id and cannot dislodge it. Conversely, `process` offers **before** awaiting on every replay. If `PersistedQueue.layerCleanup` already removed a completed item, replay can enqueue work again. Keep deduplication records through the replay window.

```ts
import { Effect, Schema } from "effect"
import { DurableQueue } from "effect/workflow"

const StatementQueue = DurableQueue.make({
  name: "EquityStatements",
  payload: { grantId: Schema.String },
  success: Schema.String, // the rendered statement url
  idempotencyKey: ({ grantId }) => grantId
})

// Producer side, inside a workflow: enqueue and suspend until a worker finishes.
const renderStatement = (grantId: string) =>
  DurableQueue.process(StatementQueue, { grantId })

// Consumer side: a layer that runs 4 workers draining the queue.
const StatementWorker = DurableQueue.worker(
  StatementQueue,
  ({ grantId }) => renderEquityStatement(grantId),
  { concurrency: 4 }
)

declare const renderEquityStatement: (grantId: string) => Effect.Effect<string>
```

**Reach for it when** a workflow needs to offload a unit of work to a pool of durable background workers and wait for the typed result.

## WorkflowEngine

`effect/workflow` — unstable

`WorkflowEngine` is the service that registers workflow handlers, runs executions, journals activity results, stores durable-deferred completions, schedules clocks, polls status, and suspends/resumes runs. `WorkflowInstance` is the per-run state threaded through a single execution.

Everything else is a definition; the engine executes and persists. Its methods are called indirectly via `workflow.execute`, `Activity.make`, etc. Choose the engine layer to provide: `WorkflowEngine.layerMemory` is in-process and ephemeral (tests and local dev); for production provide a persistent engine such as `ClusterWorkflowEngine` from the cluster package.

```ts
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { Workflow, WorkflowEngine } from "effect/workflow"

const ProrateBonus = Workflow.make("ProrateBonus", {
  payload: {
    employeeId: Schema.String,
    monthsWorked: Schema.Natural.check(Schema.isLessThanOrEqualTo(12))
  },
  success: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  idempotencyKey: ({ employeeId, monthsWorked }) => JSON.stringify([employeeId, monthsWorked])
})

const ProrateBonusLayer = ProrateBonus.toLayer(
  ({ monthsWorked }) => Effect.succeed(Math.round((monthsWorked / 12) * 100) / 100)
)

const program = Effect.gen(function*() {
  // Fire-and-forget: get the deterministic execution id back.
  const id = yield* ProrateBonus.execute({ employeeId: "emp_42", monthsWorked: 6 }, { discard: true })
  // Await a result (idempotent — same key => same run).
  const result = yield* ProrateBonus.execute({ employeeId: "emp_42", monthsWorked: 6 })
  // Inspect a run's status.
  const status = yield* ProrateBonus.poll(id)

  if (Option.isSome(status) && status.value._tag === "Complete") {
    yield* Effect.log(Exit.isSuccess(status.value.exit) ? "done" : "failed")
  }
  return result // 0.5
}).pipe(
  // Register the workflow, then back it with the in-memory engine.
  Effect.provide(ProrateBonusLayer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
)
```

`poll(id)` returns `Option<Result>`. `None` means **no result available**, not necessarily an unknown id: a running execution can also return it. `Some(Complete)` carries a success or failure `Exit`; `Some(Suspended)` can mean an ordinary wait or a failure parked for operator intervention (`failed: true`).

**What `layerMemory` proves, and what it does not.** It proves the contract, the control flow, replay determinism within one process, and interrupt/compensation ordering. It does not prove durability, redelivery after a kill, behavior under two owners, or compatibility of stored bytes with a new deployment. Those need the production engine and storage — see [Recovery testing and operations](#recovery-testing-and-operations).

**With `ClusterWorkflowEngine`,** each execution is a cluster entity with a fixed ten-second idle time, so a suspended or finished run releases its runner slot quickly and is rebuilt from storage on its next message; see [Cluster & Sharding](cluster-sharding#clusterworkflowengine). That engine also retries transient `PersistenceError`s from inside a running workflow (activity sends and reply reads, deferred completions, clock scheduling, child starts) instead of recording them as the workflow's defect.

**On Cloudflare,** `CloudflareCluster.layer` (or `CloudflareWorkflowEngine.layer` alone) from the experimental `@effect/platform-cloudflare` provides the engine: each execution is its own SQLite-backed Durable Object driven by one alarm, and the workflow, activity, deferred, and queue APIs are unchanged. See [Running on Cloudflare Durable Objects](cluster-sharding#running-on-cloudflare-durable-objects).

**Reach for it when** wiring the app: `layerMemory` for tests/dev, a persistent engine for production, provided under your workflow layers.

## WorkflowProxy

`effect/workflow` — unstable

`WorkflowProxy.toRpcGroup(workflows)` produces an `RpcGroup`; `WorkflowProxy.toHttpApiGroup(name, workflows)` produces an `HttpApiGroup` of POST endpoints. For each workflow you get three operations: execute, discard (fire-and-forget), and resume-by-execution-id.

A caller can start or resume a run over the wire without importing the workflow's handler or the engine. The contract is generated from the workflow definitions.

| Operation | RPC tag (`toRpcGroup`, optional `{ prefix }`) | HTTP endpoint (`toHttpApiGroup`) | Success |
| --- | --- | --- | --- |
| Execute and await | `<Tag>` | `POST /<tag>` (the tag lower-cased) | the workflow's `success` |
| Start without waiting | `<Tag>Discard` | `POST /<tag>/discard` | the **execution id** (`Schema.String`) — keep it to `poll`, `interrupt`, or `resume` later |
| Resume a suspended run | `<Tag>Resume` | `POST /<tag>/resume` | — (payload `{ executionId }`) |

The workflow's annotations are merged onto all three generated operations, and the execute operation carries the workflow's `error` schema.

```ts
import { Schema } from "effect"
import { Workflow, WorkflowProxy } from "effect/workflow"

const ApproveMeritIncrease = Workflow.make("ApproveMeritIncrease", {
  payload: { employeeId: Schema.String, cycleId: Schema.String, newBaseSalary: Schema.String },
  idempotencyKey: ({ employeeId, cycleId }) => JSON.stringify([cycleId, employeeId])
})

const compWorkflows = [ApproveMeritIncrease] as const

// One RpcGroup describing execute / discard / resume for every workflow.
export class CompWorkflowRpcs extends WorkflowProxy.toRpcGroup(compWorkflows) {}
```

**Reach for it when** something outside the workflow host needs to start or resume runs over RPC or HTTP with full types.

## WorkflowProxyServer

`effect/workflow` — unstable

`WorkflowProxyServer.layerRpcHandlers(workflows)` implements the RPC group produced by `toRpcGroup`; `WorkflowProxyServer.layerHttpApi(api, groupName, workflows)` implements the HTTP group from `toHttpApiGroup`. Each routes execute/discard/resume requests to the matching workflow operation, keeping the engine and handlers on the server side.

Mount under `RpcServer.layer` (or the HTTP API builder), providing the engine and registered workflows. If you use an RPC `prefix`, pass the same option to `toRpcGroup` and `layerRpcHandlers`. Reuse the **same contract** on both sides; the following standalone examples use a simplified void-result workflow.

```ts
import { Layer, Schema } from "effect"
import { RpcServer } from "effect/rpc"
import { Workflow, WorkflowProxy, WorkflowProxyServer } from "effect/workflow"

const ApproveMeritIncrease = Workflow.make("ApproveMeritIncrease", {
  payload: { employeeId: Schema.String, cycleId: Schema.String, newBaseSalary: Schema.String },
  idempotencyKey: ({ employeeId, cycleId }) => JSON.stringify([cycleId, employeeId])
})

const compWorkflows = [ApproveMeritIncrease] as const

class CompWorkflowRpcs extends WorkflowProxy.toRpcGroup(compWorkflows) {}

// Serve the generated RPCs by routing them to the workflows.
const ApiLayer = RpcServer.layer(CompWorkflowRpcs).pipe(
  Layer.provide(WorkflowProxyServer.layerRpcHandlers(compWorkflows))
)
```

**Reach for it when** you've derived a workflow RPC/HTTP surface and need to mount the handlers that actually run the executions.

## Replay, versioning, and rollout

A journal outlives the code that wrote it. Every name and schema a run has touched is a compatibility contract for as long as that run can still replay.

| Identity | Where it is stored | Changing it while runs are in flight |
| --- | --- | --- |
| Workflow tag and `idempotencyKey` output | Execution id (a hash of both) | Orphans live executions and lets the same business intent start a second run. |
| `Activity` `name` | Journal key for the recorded `Exit` | Replay finds no record and **executes the activity again**. |
| `DurableClock` / `DurableDeferred` / `DurableQueue` `name` | Journal key, and part of every deferred token | Outstanding tokens and wake-ups no longer match. |
| `payload`, `success`, `error` schemas (workflow, activity, deferred, queue) | Encoded bytes in storage | Old records fail to decode unless the new schema still accepts them. |
| Order and presence of steps in the body | The body reruns; activity replies are looked up by name and attempt, not source position | New steps may run for old executions; a skipped step can leave an earlier side effect uncompensated. |

Rules that keep upgrades boring:

- **Renaming an import is not a migration.** Only the string tags and names are persisted; keep them frozen and treat a new name as a new workflow.
- **Reusing a tag across conflicting definitions is caught, not silent.** Under `ClusterWorkflowEngine`, registering two workflow definitions that share a tag but disagree (for example on payload/success/error schemas) logs a warning instead of letting the mismatch surface only as a confusing decode failure later.
- **Add, do not mutate.** Evolve schemas so that old encoded values still decode (new optional fields, widened unions). For an incompatible change, introduce `ApproveMeritIncreaseV2` with its own tag and let the old tag drain.
- **Inventory before rollout.** Know how many executions are running or suspended per workflow tag and how long the longest durable wait is; that is how long the old handler must stay registered.
- **Pick one rollout strategy deliberately:** drain old runs first; route by version; dual-read; migrate stored records with a verified tool; or start a new identity. "Deploy and hope" is the only wrong one.
- **Do not read mutable ambient configuration in the body.** A feature flag or limit that changes between the original run and a replay changes the path. Capture it once in an `Activity` (its recorded value is what replays see) or pass it in the payload.
- **Validate before interpreting.** Stored bytes are input: decode with the schema, check the version and tenant you expect, and park records you cannot decode for an operator instead of retrying them forever.

## Recovery testing and operations

The engine's guarantees are only as good as the backend and the deployment. Test the failure windows on the real storage, and label every claim by its evidence: *proved by the library*, *depends on the adapter*, *depends on the deployment*, or *design guidance*.

| Kill or fault the worker… | What must hold afterwards |
| --- | --- |
| before the activity's external effect | The unfinished step is eligible for replay; there is no recorded success to skip it. |
| after the external system accepted the write, before the `Exit` was recorded | The activity runs again with the **same** idempotency token; the sink deduplicates. |
| after the `Exit` was recorded, before the next step | Replay returns the recorded result; the external effect does not repeat. |
| after parking on a long `DurableClock` sleep, `DurableDeferred.await`, or queue wait | The stored wait survives and resumes when ready. Separately verify that a short in-memory sleep can start over. |
| during compensation | Reconcile the external state; compensation may run again, so it must be idempotent. |
| while an old owner is paused past its lease (a long GC or VM pause) | A version check rejects stale writes. An idempotency key alone suppresses only repeats of the same operation. |
| with storage unavailable | New work is refused or waits; nothing is acknowledged that was not persisted. |
| with old and new code on the same store | Old runs replay on new code (or stay on old workers); fixtures of old journal bytes decode. |
| with a corrupt or undecodable record | The record is quarantined and visible to an operator; it does not become a hot retry loop. |

Run these in three separate lanes: a deterministic lane (`WorkflowEngine.layerMemory`, `TestClock`) for control flow and compensation order; an adapter lane against the production storage with real kill-and-restart; and an artifact lane that exercises the built deployable. A kill bypasses every finalizer, so restart behavior must never depend on cleanup having run.

**Operate it as a product surface.** Monitor suspended executions by age, activity attempt counts, replay failures, and dead-lettered queue items. Operator actions — inspect, `interrupt`, `resume`, redrive, release from quarantine — change business state, so authenticate, authorize, and audit them like any other write path. A backup that has never been restored is not a recovery plan; rehearse a restore and replay in-flight executions against it.

> **Tip:** A complete durable workflow app: one or more `Workflow.make` definitions, each `.toLayer(...)` with a deterministic body composed of `Activity`/`DurableClock`/`DurableDeferred`/`DurableQueue` steps; a `WorkflowEngine` layer (memory in dev, cluster in prod) provided under them; and — if external callers need access — a `WorkflowProxy` contract served by `WorkflowProxyServer`. Keep bodies deterministic, journal every side effect.
