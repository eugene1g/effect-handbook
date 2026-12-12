# Failure, Retry, Fallback, and Interruption

A raise request fails. Should you ask the manager to correct it, retry a lookup, report a bug or stop because the client left? Start with what failed. Then decide which work is safe to repeat, how long to wait, and who owns cleanup. The examples below use independent snippets from the same workflow.

Use [Core Runtime & Execution](../foundations/core-runtime-execution) for `Effect`, `Exit`, `Cause`, and `ExecutionPlan`; [Errors, Option & Result](../foundations/errors-option-result) for the full recovery surface; [Scheduling & Time](../concurrency/scheduling-time) for Schedule semantics; [Observability](../operations/observability) for telemetry; and [Testing & Dev Tooling](../tooling/testing-dev-tooling) for virtual time.

## Begin with the four outcomes

An `Effect<A, E, R>` has a success type `A`, an expected error type `E` and requirements `R`. At runtime an `Exit` is either a success or a failure. The four cases below describe success and the three kinds of failure **reason**; more than one reason can appear in a single failure.

- **Success `A`** — the operation produced its value.
- **Expected failure `E`** — a domain or integration condition callers are expected to handle.
- **Defect** — an unexpected bug or violated invariant, preserved in `Cause` rather than `E`.
- **Interruption** — cooperative cancellation, also preserved in `Cause`.

`Effect.catch` and `catchTag(s)` handle the typed error channel. A `Cause` with *no* typed failure — a pure defect or a pure interruption — passes straight through them. A `Cause` is a flat list of reasons, and when it holds a typed failure *and* a defect, they do not recover either: the typed failure is turned into a defect and the whole `Cause` propagates (see [Typed recovery and mixed causes](#typed-recovery-and-mixed-causes)). `catchCause` can see every reason, but reaching for it too early often erases the distinction the runtime is maintaining for you.

Not every unpleasant outcome belongs in `E` at all: a correct negative answer ("not eligible", "no band on file") is a success value. [Designing the error model](../foundations/errors-option-result#designing-the-error-model) has the channel-selection table and a worksheet to fill in before writing error classes.

Official guide: [Two Types of Errors](https://effect.website/docs/v4/error-management/two-error-types).

### Model errors for decisions

Errors should carry the facts needed to decide recovery. Avoid a single `ApplicationError { message }` that forces retry, HTTP, and telemetry code to parse text.

> **Example status — Runnable:** this block defines and selectively handles domain errors.

```ts
import { Effect, Schema } from "effect"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String }
) {}

class InvalidRaise extends Schema.TaggedError<InvalidRaise>()("InvalidRaise", {
  requestedPercent: Schema.Finite,
  maximumPercent: Schema.Finite
}) {}

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  {
    operation: Schema.String,
    retryable: Schema.Boolean,
    cause: Schema.Defect()
  }
) {}

const approveRaise = Effect.fn("approveRaise")(
  function*(employeeId: string, percent: number) {
    if (percent <= 0 || percent > 0.2) {
      return yield* new InvalidRaise({ requestedPercent: percent, maximumPercent: 0.2 })
    }
    if (employeeId === "missing") {
      return yield* new EmployeeNotFound({ employeeId })
    }
    return { _tag: "Approved" as const, employeeId, percent }
  }
)

const recovered = approveRaise("missing", 0.1).pipe(
  Effect.catchTag("EmployeeNotFound", (error) =>
    Effect.succeed({ _tag: "Skipped" as const, employeeId: error.employeeId })
  )
)

console.log(await Effect.runPromise(recovered)) // { _tag: "Skipped", employeeId: "missing" }
```

The inputs here are already decoded, including a finite percentage. A missing employee becomes an explicit skip, **not** an approved zero-percent raise. `InvalidRaise` can still escape. `HrisUnavailable` is declared for the next step but not in this function's inferred `E`: the example has not called the HRIS yet.

Translate SDK errors with [`Effect.mapError`](../foundations/errors-option-result#transforming-the-error-channel) where you know their meaning. `HrisUnavailable` is internal: `Schema.Defect()` can encode a wrapped error's name, message and nested cause. Send only a safe public variant to HTTP or RPC clients.

### Route each variant to the layer that decides its policy

Before choosing a catch operator, write down which boundary owns the policy for each variant. For the three errors above:

| Variant | Owner | Policy at that owner |
| --- | --- | --- |
| `InvalidRaise` | the API edge | reject the request; never retried |
| `EmployeeNotFound` | the use case that knows whether absence is acceptable | recover to an alternative, or let the edge answer 404 |
| `HrisUnavailable` | the retry boundary around the HRIS call | bounded backoff while `retryable`, then typed for the caller |
| a violated invariant | nobody; it is a defect, not a member of `E` | reported once at the process edge |

When one boundary must classify the *whole* union, make the classification exhaustive so that adding a variant fails compilation exactly where policy must change. Here the retry boundary owns "is this transient?".

> **Example status — Contextual:** the exhaustive classifier drives the retry predicate.

```ts
import { Effect, Match, Schedule, Schema } from "effect"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String }
) {}

class InvalidRaise extends Schema.TaggedError<InvalidRaise>()("InvalidRaise", {
  requestedPercent: Schema.Finite,
  maximumPercent: Schema.Finite
}) {}

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { operation: Schema.String, retryable: Schema.Boolean }
) {}

type RaiseFailure = EmployeeNotFound | InvalidRaise | HrisUnavailable

// No default branch: a new RaiseFailure member is a compile error here.
const isTransient = Match.type<RaiseFailure>().pipe(
  Match.tagsExhaustive({
    EmployeeNotFound: () => false,
    InvalidRaise: () => false,
    HrisUnavailable: (error) => error.retryable
  })
)

declare const syncRaise: Effect.Effect<number, RaiseFailure>

const guarded = syncRaise.pipe(
  Effect.retry({
    while: isTransient,
    times: 3,
    schedule: Schedule.exponential("200 millis")
  })
)
```

Completeness is mechanical: the compiler proves every tag has a row, not that the row is right. [Classifying an error union](../foundations/errors-option-result#classifying-an-error-union) compares `Match.exhaustive`, `Match.tagsExhaustive`, and a `satisfies Record<...>` table.

## Recover at the narrowest owner

Recovery belongs where the fallback has business meaning:

- A repository maps “row absent” into `EmployeeNotFound` because it owns storage semantics.
- A use case may turn `EmployeeNotFound` into a domain alternative if absence is acceptable there.
- An HTTP handler maps unhandled domain errors to statuses because it owns transport semantics — a terminal fold, shown below.
- The process edge reports any remaining `Cause` and chooses an exit code.

Every handler should be one of four things: *recover* (a truthful value for the handled condition), *translate* (`mapError` at an abstraction boundary), *compensate* (undo, then re-fail), or *observe*. Use `tapError` or `tapCause` to observe without recovering. Use `Effect.result` when the outcome itself is data. Use `orDie` only when a typed failure is genuinely unrecoverable at and above that boundary; it converts the error into a defect and removes it from `E`.

**Accept `orDie` only through a gate.** All three must hold:

1. Validated construction makes the failure impossible, *or* a process owner deliberately makes a startup failure fatal.
2. No caller could recover, retry, compensate, or translate it.
3. Nothing else of value can travel in the same `Cause`: on a typed failure with only interruptions beside it, `orDie` replaces the whole `Cause` with one `Die` and the interruption disappears. (A defect beside the typed failure is kept; the typed failure joins it as a second `Die`.)

`orDie` is never a way to shrink a union that is inconvenient to handle.

> **Example status — Contextual:** the application handles only the failure it owns and leaves infrastructure failure typed.

```ts
import { Effect } from "effect"

declare const loadEmployee: (
  id: string
) => Effect.Effect<{ readonly id: string }, EmployeeNotFound | HrisUnavailable>

const optionalEmployee = (id: string) =>
  loadEmployee(id).pipe(
    Effect.catchTag("EmployeeNotFound", () => Effect.void),
    Effect.tapError((error) =>
      Effect.logWarning("employee lookup failed", { tag: error._tag, employeeId: id })
    )
  )
```

After `catchTag`, only `HrisUnavailable` remains in the error channel. That shrinking union is useful evidence: the type shows exactly which policy has and has not been applied.

### Fold at the edge that owns the response

Selective recovery keeps a workflow alive. The terminal owner does something different: it must produce exactly one ordinary shape — an HTTP response, a CLI summary, a worker acknowledgement — so it *folds* both channels with `Effect.match` (or `matchEffect` when the handlers log or record metrics).

> **Example status — Contextual:** after the fold `E` is `never`, which documents that this boundary has accounted for every expected failure.

```ts
import { Effect, Match, Schema } from "effect"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String }
) {}

class InvalidRaise extends Schema.TaggedError<InvalidRaise>()("InvalidRaise", {
  requestedPercent: Schema.Finite,
  maximumPercent: Schema.Finite
}) {}

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { operation: Schema.String, retryable: Schema.Boolean }
) {}

declare const approveRaise: (
  employeeId: string,
  percent: number
) => Effect.Effect<
  { readonly employeeId: string; readonly percent: number },
  EmployeeNotFound | InvalidRaise | HrisUnavailable
>

const toStatus = Match.type<EmployeeNotFound | InvalidRaise | HrisUnavailable>().pipe(
  Match.tagsExhaustive({
    EmployeeNotFound: () => 404 as const,
    InvalidRaise: () => 422 as const,
    HrisUnavailable: () => 503 as const
  })
)

const handle = (employeeId: string, percent: number) =>
  approveRaise(employeeId, percent).pipe(
    Effect.match({
      onFailure: (error) => ({ status: toStatus(error), body: { error: error._tag } }),
      onSuccess: (raise) => ({ status: 200 as const, body: raise })
    })
  ) // Effect<{ status: ...; body: ... }, never>
```

Lower layers should not fold: a repository that turns `HrisUnavailable` into a "success" DTO has stolen the retry and status decisions from every caller. The fold sees typed failures only, so a defect still reaches the process edge; `matchCause` is the variant that also folds defects and interruption, with the same caution as `catchCause`.

## Retry only a repeatable operation

`Effect.retry(schedule)` re-runs the entire wrapped Effect. It does not roll back external state. Before adding retry, answer three questions:

1. Is this failure transient?
2. Is the operation safe to repeat, or protected by an idempotency key/transaction?
3. What bounds attempts and elapsed time?

A Schedule receives the error as input. Use `Schedule.while` to reject permanent failures and a backoff for spacing. `upTo({ times: n })` permits `n` recurrences after the initial attempt, so the operation may run `n + 1` times. `upTo({ duration })` checks elapsed time at a scheduling decision. It does **not** cancel an in-flight attempt or keep the next sleep from running past the budget. For that, put a timeout around the retry loop.

> **Example status — Contextual:** this is a production-shaped retry policy for the `HrisUnavailable` error above.

```ts
import { Duration, Effect, Schedule } from "effect"

const hrisRetry = Schedule.exponential("200 millis").pipe(
  (backoff) => Schedule.min([backoff, Schedule.spaced("5 seconds")]),
  Schedule.jittered,
  Schedule.setInputType<HrisUnavailable>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ times: 5 }),
  Schedule.tap(({ attempt, duration, input }) =>
    Effect.logWarning("retrying HRIS operation", {
      operation: input.operation,
      attempt,
      delayMillis: Duration.toMillis(duration)
    })
  )
)

declare const idempotentLookup: Effect.Effect<string, HrisUnavailable>

const guardedLookup = idempotentLookup.pipe(Effect.retry(hrisRetry))
```

The five possible base delays here are 200, 400, 800, 1,600 and 3,200 ms. `Schedule.min` chooses the shorter delay while either schedule continues; `Schedule.max` chooses the longer while **both** continue. The five-second cap would matter with more retries. `Schedule.jittered` runs **after** the cap here and scales by 0.8–1.2, so a capped delay could approach six seconds. Jitter the exponential branch *before* `min` if five seconds is the maximum acceptable sleep. See the [Schedule decision table](../concurrency/scheduling-time#quick-reference).

Do not put a logging side effect inside the retried operation merely to count retries: it also runs on the first attempt and may duplicate higher-level logging. `Schedule.tap` observes retry decisions directly.

**Build the attempt inside the retried Effect.** `Effect.retry` re-runs an *Effect*, not a Promise. If a Promise is started once and the retried Effect merely awaits it, every "retry" replays the same settled rejection and the foreign call runs exactly once; call the Promise-returning function inside `Effect.tryPromise({ try: (signal) => ... })` so each attempt starts new work. Retry the transient operation, not the whole use case around it.

**`Effect.retry` does not retry a defect.** A pure defect or interruption passes through unchanged. Even if `while` would accept the error, `[Fail, Die]` propagates as `[Die, Die]`. A recorded `[Fail, Interrupt]` with no pending cancellation can still trigger a retry. See [Typed recovery and mixed causes](#typed-recovery-and-mixed-causes).

For simple policies `Effect.retry` also accepts an options object, `{ times, while, until, schedule }`, as used in [the classifier example](#route-each-variant-to-the-layer-that-decides-its-policy); [Scheduling & Time](../concurrency/scheduling-time#schedule) owns the Schedule API inventory.

### Idempotency is outside the retry combinator

A GET-like read is usually naturally repeatable. A payment, email, queue publish, or remote database write is not. If a write can fail after the external system commits but before the caller observes success, a retry can duplicate it.

> **Example status — Contextual:** the stable operation id lets the external service deduplicate repeated delivery.

```ts
import { Effect } from "effect"

interface PayrollGateway {
  readonly recordRaise: (input: {
    readonly operationId: string
    readonly employeeId: string
    readonly amount: number
  }) => Effect.Effect<void, HrisUnavailable>
}

declare const payroll: PayrollGateway

const recordRaise = (cycleId: string, employeeId: string, amount: number) =>
  payroll.recordRaise({
    operationId: `raise:${cycleId}:${employeeId}`,
    employeeId,
    amount
  }).pipe(Effect.retry(hrisRetry))
```

This key assumes **one raise per employee per cycle** and unambiguous identifiers. The receiver must deduplicate atomically and reject a conflicting amount for an existing key. If adjustments are separate operations, give each its own durable id before the first attempt. A local SQL transaction cannot atomically commit an unrelated API call. An [outbox](../recipes/transactional-write-with-outbox) can preserve intent across a crash, but redelivery still needs a deduplicating receiver.

### Degrade when the policy is exhausted

`Effect.retryOrElse(effect, schedule, orElse)` gives the fallback the last typed error **and** the schedule's final output. Unlike `retry`, it takes a `Schedule`, not the options object. The fallback runs when the policy stops, **including when `while` rejects the first error**. Check the error again so a permanent failure cannot silently become stale data.

> **Example status — Contextual:** after two recurrences the live lookup gives way to the last published snapshot.

```ts
import { Effect, Schedule, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { operation: Schema.String, retryable: Schema.Boolean }
) {}

declare const liveBandMidpoint: Effect.Effect<number, HrisUnavailable>
declare const snapshotBandMidpoint: Effect.Effect<number>

const bandMidpoint = Effect.retryOrElse(
  liveBandMidpoint,
  Schedule.recurs(2).pipe(
    Schedule.setInputType<HrisUnavailable>(),
    Schedule.while(({ input }) => input.retryable)
  ),
  (error, recurrences) => {
    if (!error.retryable) return Effect.fail(error)
    return Effect.logWarning("HRIS still unavailable; serving snapshot", {
      operation: error.operation,
      recurrences
    }).pipe(Effect.andThen(snapshotBandMidpoint))
  }
) // Effect<number, HrisUnavailable>
```

For this schedule, three transient failures give `recurrences = 2` and use the snapshot. A permanent first failure gives `recurrences = 0`, no retry and no snapshot. A different schedule may output something other than a count.

Official guides: [Retrying](https://effect.website/docs/v4/error-management/retrying), [Schedule cookbook](https://effect.website/docs/v4/scheduling/cookbook).

## Bound waiting and preserve cancellation

Timeout has two observers. If the deadline wins, the **operation** is interrupted while the **caller** of `Effect.timeout` gets a typed `TimeoutError`. A source failure that wins is preserved. `timeoutOption` turns only deadline expiry into `None`; `timeoutOrElse({ duration, orElse })` runs a fallback after the source fiber finishes interrupting.

The timeout waits for the losing fiber's finalizers. That is not a hard wall-clock bound, and a defect in the loser's cleanup is not added to the winning timeout. Report critical cleanup failures where they occur. An aborted `tryPromise` also need not have settled: remote work can overlap a fallback or already have committed. The same idempotency rule applies if anyone retries a write.

> **Example status — Runnable:** timeout interrupts the loser and the scoped finalizer still runs.

```ts
import { Effect, Ref } from "effect"

const program = Effect.gen(function*() {
  const closed = yield* Ref.make(false)

  const useConnection = Effect.gen(function*() {
    yield* Effect.acquireRelease(
      Effect.succeed({ name: "hris-connection" }),
      () => Ref.set(closed, true)
    )
    return yield* Effect.never
  }).pipe(Effect.scoped)

  yield* useConnection.pipe(
    Effect.timeout("1 millis"),
    Effect.catchTag("TimeoutError", () => Effect.void)
  )

  return yield* Ref.get(closed)
})

console.log(await Effect.runPromise(program)) // true
```

Finalizers run uninterruptibly by default. Keep protected commit regions short. In `uninterruptibleMask`, `restore(effect)` restores the **previous** interruptibility, which might itself be uninterruptible. [Core Runtime & Execution](../foundations/core-runtime-execution#6-interruption-resource-safety) covers the mechanics.

**Test cancellation from another fiber.** `Effect.interrupt` creates an interrupt reason an ordinary handler can see. `Fiber.interrupt` instead requests cancellation. A running, interruptible fiber skips ordinary handlers while that request is pending. This distinction matters for both cleanup and bug reporting:

```ts
import { Cause, Effect, Exit, Fiber } from "effect"

const cancel = (brokenCleanup: boolean) => Effect.gen(function*() {
  const events: Array<string> = []
  const work = Effect.never.pipe(
    Effect.tapCause(() => Effect.sync(() => events.push("tap"))),
    Effect.onInterrupt(() => Effect.sync(() => events.push("cleanup"))),
    Effect.ensuring(brokenCleanup ? Effect.die("close failed") : Effect.void)
  )
  // Start synchronously through registration to the first suspension, Effect.never.
  const child = yield* Effect.forkChild(work, { startImmediately: true })
  yield* Fiber.interrupt(child)
  const exit = yield* Fiber.await(child)
  return {
    events,
    interrupted: Exit.hasInterrupts(exit),
    clean: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
    died: Exit.hasDies(exit)
  }
})

console.log(await Effect.runPromise(cancel(false))) // cleanup, interrupted: true, clean: true, died: false
console.log(await Effect.runPromise(cancel(true)))  // cleanup, interrupted: true, clean: false, died: true
```

Neither run records `tap`. The second cause has both `Interrupt` and `Die`. Silencing everything matching `Exit.hasInterrupts` would hide the failed close. Use `onInterrupt` for cancellation cleanup, `onExit` for every outcome and `Fiber.await` for the child's final `Exit`.

### Where the timeout sits relative to retry

"What bounds attempts and elapsed time?" has two different answers depending on operator order, and production code usually wants both:

- **`timeout` before `retry` is a per-attempt budget.** Each attempt is interrupted at its own deadline, and `TimeoutError` becomes an *input to the retry policy* — it is retried only if the policy classifies it as retryable.
- **`timeout` after `retry` is a whole-operation budget.** It requests cancellation of the entire sequence, delays included, when the deadline wins.

> **Example status — Contextual:** a two-second budget per attempt inside a ten-second budget for the operation.

```ts
import { Cause, Effect, Schedule, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { operation: Schema.String, retryable: Schema.Boolean }
) {}

declare const fetchRoster: Effect.Effect<ReadonlyArray<string>, HrisUnavailable>

const guardedRoster = fetchRoster.pipe(
  Effect.timeout("2 seconds"), // per attempt: E is now HrisUnavailable | TimeoutError
  Effect.retry({
    // The policy must say whether a timed-out attempt is worth repeating.
    while: (error) => Cause.isTimeoutError(error) || error.retryable,
    times: 3,
    schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered)
  }),
  Effect.timeout("10 seconds") // whole operation, backoff included
)
```

A per-attempt timeout on a write has the same hazard as any other retry of a write: the interrupted attempt may already have committed remotely.

Official guide: [Timing Out](https://effect.website/docs/v4/error-management/timing-out).

## Inspect the full Cause without flattening it

Concurrent Effects can fail together, and finalizers can fail while another operation is already failing. A `Cause<E>` can record several reasons in a **flat** array of `Fail`, `Die`, and `Interrupt` values. There are no sequential or parallel nodes to walk. `Cause.combine(left, right)` joins two causes, deduplicating equal reasons. The list is not an attempt log.

Use `Effect.exit` when code needs to inspect how an Effect ended without failing. Use `Cause.pretty` for diagnostics; `hasFails` / `hasDies` / `hasInterrupts` for whole-cause questions; `findError` (a `Result`) or `findErrorOption` (an `Option`) for the first typed failure, and `findDefect` for the first defect; and the `is*Reason` guards when looping over `cause.reasons`. `Cause.squash` is a last-mile bridge to an exception-shaped API; it collapses the list to a single value, so do not use it as the application's internal error model.

> **Example status — Runnable:** the value distinguishes typed failure from successful completion without catching defects broadly.

```ts
import { Cause, Effect, Exit, Option, Schema } from "effect"

class QuotaExceeded extends Schema.TaggedError<QuotaExceeded>()(
  "QuotaExceeded",
  { limit: Schema.Int }
) {}

const exit = await Effect.runPromise(
  Effect.exit(Effect.fail(new QuotaExceeded({ limit: 10 })))
)

if (Exit.isFailure(exit)) {
  const failure = Cause.findErrorOption(exit.cause)
  if (Option.isSome(failure)) console.log(failure.value._tag)
}
```

Do not `catchCause(() => Effect.void)` around a long-running service. It can swallow defects and explicit interrupt reasons, and it cannot guarantee cleanup on external cancellation. Recover specific typed failures inside the loop. At a boundary, propagate causes you do not own with `Effect.failCause(cause)`.

### Typed recovery and mixed causes

For ordinary application errors, typed **recovery** looks at the **first `Fail` reason** and what sits beside it. This describes a cause reaching the handler, not a pending external interrupt.

- **No `Fail` reason** (a pure defect, a pure interruption): the `Cause` passes through untouched. This is the case people have in mind when they say "`catch` does not catch defects".
- **An unmatched `Fail` with no defect** (`catchTag("Other", ...)`): without a fallback the original `Cause` is re-raised, every reason intact.
- **A `Fail` reason beside a `Die`:** the operator does **not** recover. It converts every typed error to a defect, keeps reason order and any interruptions, and propagates — so reasons `[Fail(e), Die(d)]` come out as `[Die(e), Die(d)]` and the handler never runs.
- **A `Fail` reason beside interruptions only:** the handler runs and its result becomes the *entire* outcome; the interruption is dropped.

The defect rule applies to `Effect.catch`, `catchTag` / `catchTags`, `catchIf`, `catchFilter`, `catchReason(s)`, `orDie`, `orElseSucceed`, `firstSuccessOf`, `match` / `matchEffect`, `result`, `option`, `ignore`, and `retry` (a mixed `Cause` is not retried; it propagates after the first attempt). `mapError` is not recovery: it maps **every** typed error in place and preserves defects, interruptions, and order. `catchDefect` is the mirror image: it looks for the first `Die` and, when it recovers, drops a typed failure recorded beside it. Only the *first* `Fail` is inspected, so `catchTag("B", ...)` does not fire for reasons `[Fail(A), Fail(B)]`.

Mixed causes are not exotic. They arise whenever outcomes combine: a failing operation whose finalizer then dies, a concurrent sibling whose cleanup dies while it is being interrupted, an `Effect.race` in which every contender fails, or an explicit `Cause.combine`. When the runtime itself combines a typed failure with a defect — a dying finalizer after a failure, or a dying sibling — it records the typed failure as a defect already, so the `Cause` reads `[Die(error), Die(defect)]` before any operator sees it.

> **Migration:** In earlier 4.0 releases a handled `Fail` replaced the whole `Cause`, so `catchTag`, `result`, or `retry` on a `[Fail, Die]` cause succeeded and silently dropped the defect. Code that relied on that now sees the crash; recover it deliberately with `catchDefect` or a guarded `catchCause`.

> **Example status — Runnable:** one typed failure plus a dying finalizer, handled four ways.

```ts
import { Cause, Effect, Exit, Schema } from "effect"

class ExportFailed extends Schema.TaggedError<ExportFailed>()(
  "ExportFailed",
  { batchId: Schema.String }
) {}

// A typed failure whose finalizer then dies: the runtime records both as defects.
const exportBatch = Effect.fail(new ExportFailed({ batchId: "b-7" })).pipe(
  Effect.ensuring(Effect.die(new Error("ledger handle already closed")))
)

// The same pair built explicitly keeps its Fail reason: [Fail, Die].
const mixed = Effect.failCause(
  Cause.combine(
    Cause.fail(new ExportFailed({ batchId: "b-8" })),
    Cause.die(new Error("ledger handle already closed"))
  )
)

// 1. Typed recovery: the defect wins, the handler never runs, the error becomes a defect.
const notRecovered = mixed.pipe(
  Effect.catchTag("ExportFailed", () => Effect.succeed("skipped"))
)

// 2. mapError maps the typed error in place and keeps the defect.
const mapped = mixed.pipe(Effect.mapError((error) => error.batchId))

// 3. Guarded catchCause: recover only when nothing besides typed failures is present.
const guarded = mixed.pipe(
  Effect.catchCause((cause) =>
    Cause.hasDies(cause) || Cause.hasInterrupts(cause)
      ? Effect.failCause(cause)
      : Effect.succeed("skipped")
  )
)

// 4. catchDefect: an explicit decision to absorb the crash (and the typed failure beside it).
const absorbed = mixed.pipe(Effect.catchDefect(() => Effect.succeed("absorbed")))

const reasonTags = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? "Success"
    : exit.cause.reasons.map((reason) => reason._tag).join("+")

console.log(reasonTags(await Effect.runPromiseExit(exportBatch))) // Die+Die
console.log(reasonTags(await Effect.runPromiseExit(mixed))) // Fail+Die
console.log(reasonTags(await Effect.runPromiseExit(notRecovered))) // Die+Die
console.log(reasonTags(await Effect.runPromiseExit(mapped))) // Fail+Die
console.log(reasonTags(await Effect.runPromiseExit(guarded))) // Fail+Die
console.log(reasonTags(await Effect.runPromiseExit(absorbed))) // Success
```

Practical rules:

- **Typed handlers cannot swallow a crash, so do not reach for `catchCause` to "fix" a mixed cause.** Use `catchDefect` or a guarded `catchCause` (or `sandbox`) only where absorbing a defect is genuinely the owner's decision, and re-fail with the unchanged cause otherwise. Around plain domain logic, ordinary `catchTag` is still the right tool.
- **`tapError`, `tapCause`, and `tapDefect` lose nothing**: they re-raise the original `Cause` after a successful observer.
- **Never use `orDie` as union cleanup**: it turns expected failures into defects, and on a mixed cause it only adds more defects beside the one you would most want to see.
- **`Effect.sandbox` has no `unsandbox` counterpart** (a stale doc comment still names one); restore the ordinary error model with `Effect.catch((cause) => Effect.failCause(cause))`.
- **Multiple domain errors are better modeled as data** — `Effect.validate` or `Effect.partition` — than as several `Fail` reasons, because typed handlers see only the first.

[Core Runtime & Execution](../foundations/fibers-scopes-runtimes#cause) documents the `Cause` API itself.

Official guides: [Parallel and Sequential Errors](https://effect.website/docs/v4/error-management/parallel-and-sequential-errors), [Cause](https://effect.website/docs/v4/data-types/cause), [Sandboxing](https://effect.website/docs/v4/error-management/sandboxing).

## Roll back partial work with exit-aware finalizers

A release function receives the `Exit` its scope closed with. That turns a sequence of `acquireRelease` steps inside one `Effect.scoped` into an in-process compensating transaction: each step's release undoes its creation *only when the scope closes with a failure*, and the undo steps run in reverse order of acquisition, so a dependent record is removed before the thing it depends on.

> **Example status — Runnable:** the third step fails, so the ledger entry and then the grant are undone; on success nothing is undone.

```ts
import { Effect, Exit, Schema } from "effect"

class PayrollDown extends Schema.TaggedError<PayrollDown>()(
  "PayrollDown",
  { operationId: Schema.String }
) {}

const log: Array<string> = []

const step = (name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      log.push(`create ${name}`)
      return name
    }),
    // Undo only when the enclosing scope closes with a failure (or interruption).
    (created, exit) =>
      Exit.isFailure(exit)
        ? Effect.sync(() => { log.push(`undo ${created}`) })
        : Effect.void
  )

const issueGrant = (payrollUp: boolean) =>
  Effect.gen(function*() {
    yield* step("equity-grant")
    yield* step("ledger-entry")
    if (!payrollUp) {
      return yield* new PayrollDown({ operationId: "grant:2026:e-42" })
    }
    return "issued"
  }).pipe(Effect.scoped)

await Effect.runPromiseExit(issueGrant(false))
console.log(log) // ["create equity-grant", "create ledger-entry", "undo ledger-entry", "undo equity-grant"]

log.length = 0
await Effect.runPromise(issueGrant(true))
console.log(log) // ["create equity-grant", "create ledger-entry"]
```

Three limits keep this honest:

- **Recovery placement determines rollback.** Put `catchTag` **outside** `Effect.scoped` to recover after undo. Catching `PayrollDown` inside and returning success tells the scope to keep both records. An acquisition that fails before registering its release must undo its own partial work.
- **Scope releases cannot fail in `E`.** The release of `acquireRelease`, `Effect.ensuring`, and `Effect.addFinalizer` has error type `never`. Log and ignore only a genuinely optional undo; escalate an invariant violation with `orDie`. For typed cleanup failure use `Effect.acquireUseRelease` or `Effect.onExit`. A failing use and a failing release can both appear in the resulting `Cause`.
- **It does not survive process death.** This is rung zero of the [durability ladder](durability-and-distribution-ladder); when the crash boundary crosses systems, use an outbox, an idempotent remote operation, or a durable Workflow with compensation.

## Use fallback when the implementation changes

Retry repeats the same Effect under the same service graph. Fallback often means trying the same logical operation with a different region, model, replica, or credential set. `ExecutionPlan` expresses that distinction: each ordered step supplies a Context or Layer and may define attempts, a Schedule, and a predicate.

> **Example status — Runnable:** the primary endpoint is attempted twice, then the same operation succeeds under the backup service.

```ts
import { Context, Effect, ExecutionPlan, Layer, Schema } from "effect"

class EndpointFailure extends Schema.TaggedError<EndpointFailure>()(
  "EndpointFailure",
  { endpoint: Schema.String, retryable: Schema.Boolean }
) {}

class Endpoint extends Context.Service<Endpoint, {
  readonly name: string
}>()("handbook/Endpoint") {}

const Primary = Layer.succeed(Endpoint, { name: "primary" })
const Backup = Layer.succeed(Endpoint, { name: "backup" })

let primaryCalls = 0
const request = Effect.gen(function*() {
  const endpoint = yield* Endpoint
  if (endpoint.name === "primary") {
    primaryCalls++
    return yield* new EndpointFailure({ endpoint: endpoint.name, retryable: true })
  }
  return `response-from-${endpoint.name}`
})

const plan = ExecutionPlan.make(
  {
    provide: Primary,
    attempts: 2,
    while: (error: EndpointFailure) => error.retryable
  },
  { provide: Backup, while: (error: EndpointFailure) => error.retryable }
)

const events: Array<string> = []
const program = Effect.withExecutionPlan(request, plan, {
  onEvent: (event) =>
    Effect.sync(() => events.push(`${event._tag}:${event.stepIndex}`))
})

console.log(await Effect.runPromise(program)) // response-from-backup
console.log(primaryCalls) // 2
console.log(events)
```

`attempts: 2` means **two total calls** on the primary, not two retries. The backup's own `while` checks the preceding failure **before its first call**. Delete that second guard and a permanent failure can skip the primary retry but still reach the backup. Change `retryable: true` to `false` to see one primary failure and no backup. Inspect with `Effect.runPromiseExit` rather than letting the rejection terminate the example.

`onEvent` receives ordered start/success/failure events; the returned observer Effect is awaited and its failure ignored. A Stream plan may restart after emitting elements; set `preventFallbackOnPartialStream: true` when mixing elements from two providers would violate the protocol.

Use ordinary `catchTag` when the fallback is a different value or business path. Use `ExecutionPlan` when the computation stays the same and the provided implementation changes. Between the two sit the value-level fallbacks: `Effect.firstSuccessOf([a, b, c])` tries *different effects* in order and fails with the last error, `Effect.retryOrElse` degrades after a policy is exhausted, and `Effect.orElseSucceed` replaces every typed failure with a value computed from the error — narrow with `catchTag` first if only one variant should default. All of them act on typed failures only; see [Fallback values and ignoring failures](../foundations/errors-option-result#fallback-values-and-ignoring-failures).

Official guide: [Fallback](https://effect.website/docs/v4/error-management/fallback).

## Observe once, where ownership is clear

Retries and fallbacks multiply attempts, so telemetry needs two levels:

- One span for the logical operation (`Effect.fn("Payroll.recordRaise")`).
- Attempt events from `Schedule.tap` or the `onEvent` option of `Effect.withExecutionPlan`, tagged with attempt/step metadata.
- One terminal log or metric at the boundary that owns the operation.

Avoid logging the same failure in repository, service, handler, and process code. Lower levels should enrich typed errors or spans; the owner decides whether an outcome is noteworthy. Never put secrets or rejected personal data into annotations merely because structured logging makes it convenient.

`Effect.tapErrorTag("HrisUnavailable", f)` selects a typed failure (it also accepts an array of tags). `tapDefect` selects the first defect. `tapCause` sees the entire cause that reaches it, not every external cancellation. When a tap succeeds it re-raises that cause. **When a tap fails, its failure replaces the original.** Keep optional telemetry from failing in `E`; `ignore` does not protect against a bug in the observer.

> **Example status — Contextual:** a typed telemetry outage leaves the original failure in place.

```ts
import { Effect, Schema } from "effect"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String }
) {}

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { operation: Schema.String, retryable: Schema.Boolean }
) {}

declare const loadEmployee: (
  id: string
) => Effect.Effect<{ readonly id: string }, EmployeeNotFound | HrisUnavailable>

declare const recordOutage: (operation: string) => Effect.Effect<void, "MetricsDown">

const observed = (id: string) =>
  loadEmployee(id).pipe(
    Effect.tapErrorTag("HrisUnavailable", (error) =>
      // A failing metrics backend must not turn HrisUnavailable into "MetricsDown".
      recordOutage(error.operation).pipe(Effect.ignore({ log: true }))
    ),
    Effect.tapDefect((defect) => Effect.logError("bug in employee lookup", defect))
  ) // E is still EmployeeNotFound | HrisUnavailable
```

## Runnable capstone: classify, retry, and recover

The capstone makes the policy order explicit: validate first, run an idempotent remote operation, retry only transient failures, and recover only the expected domain case. A permanent remote failure stays typed for the caller.

> **Example status — Runnable:** three independent submissions with no wall-clock delay. Inputs are already decoded as finite amounts.

```ts
import { Effect, Ref, Schedule, Schema } from "effect"

class InvalidAmount extends Schema.TaggedError<InvalidAmount>()(
  "InvalidAmount",
  { amount: Schema.Finite }
) {}

class RemoteFailure extends Schema.TaggedError<RemoteFailure>()(
  "RemoteFailure",
  { retryable: Schema.Boolean, attempt: Schema.Int }
) {}

const policy = Schedule.recurs(2).pipe(
  Schedule.setInputType<RemoteFailure>(),
  Schedule.while(({ input }) => input.retryable)
)

const submit = (amount: number, transient: boolean) => Effect.gen(function*() {
  const attempts = yield* Ref.make(0)

  const write = Effect.gen(function*() {
    const attempt = yield* Ref.updateAndGet(attempts, (n) => n + 1)
    if (attempt < 3) {
      return yield* new RemoteFailure({ retryable: transient, attempt })
    }
    return { _tag: "Submitted" as const, operationId: "raise:2026:e-42", amount }
  })

  const validated = Effect.succeed(amount).pipe(
    Effect.filterOrFail((n) => n > 0, () => new InvalidAmount({ amount }))
  )
  const decision = yield* validated.pipe(
    Effect.andThen(write.pipe(Effect.retry(policy))),
    Effect.catchTag("InvalidAmount", () => Effect.succeed({ _tag: "Rejected" as const }))
  )
  return { decision: decision._tag, attempts: yield* Ref.get(attempts) }
})

console.log(await Effect.runPromise(submit(0, true)))     // { decision: "Rejected", attempts: 0 }
console.log(await Effect.runPromise(submit(5_000, true))) // { decision: "Submitted", attempts: 3 }
const failure = await Effect.runPromise(Effect.flip(submit(5_000, false)))
console.log(failure._tag, failure.attempt) // RemoteFailure 1
```

Validation sits outside `write`, so invalid input does not consume retry attempts. The stable operation id is part of the simulated remote contract; a real receiver must enforce its uniqueness.

## Test time and interruption deterministically

Tests should assert the semantic promise: attempt count, delay progression, cancellation, cleanup, and final error—not merely that “eventually it worked.” `@effect/vitest` supplies `TestClock`; fork sleeping work before advancing virtual time.

> **Example status — Runnable in Vitest:** it validates two scheduled retries without waiting two seconds.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Fiber, Ref, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"

class TemporaryFailure extends Schema.TaggedError<TemporaryFailure>()(
  "TemporaryFailure",
  { attempt: Schema.Int }
) {}

it.effect("retries twice on the declared cadence", () =>
  Effect.gen(function*() {
    const attempts = yield* Ref.make(0)
    const action = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((attempt) =>
        attempt < 3
          ? Effect.fail(new TemporaryFailure({ attempt }))
          : Effect.succeed("ok")
      ),
      Effect.retry(
        Schedule.spaced("1 second").pipe(Schedule.upTo({ times: 2 }))
      )
    )

    const fiber = yield* Effect.forkChild(action)
    yield* Effect.yieldNow
    assert.strictEqual(yield* Ref.get(attempts), 1)

    yield* TestClock.adjust("1 second")
    assert.strictEqual(yield* Ref.get(attempts), 2)

    yield* TestClock.adjust("1 second")
    assert.strictEqual(yield* Fiber.join(fiber), "ok")
    assert.strictEqual(yield* Ref.get(attempts), 3)
  }))
```

Also test a permanent error stops immediately, exhaustion returns the last typed failure, and the idempotency key stays identical across attempts. For cancellation, assert the observed cleanup **and** `Cause.hasInterruptsOnly` on the failed exit. Add a broken-cleanup case that must report a defect, as in [Bound waiting and preserve cancellation](#bound-waiting-and-preserve-cancellation). See [The three failure buckets](../foundations/errors-option-result#the-three-failure-buckets).

## Operational checklist

- Keep expected failures in `E`; reserve defects for bugs and impossible invariants; return a correct negative answer as a success value.
- Give error variants decision-relevant fields rather than parseable message strings.
- Decide each variant at the layer responsible for its policy, and classify a whole union with `Match.exhaustive` / `Match.tagsExhaustive` so a new variant fails compilation there.
- Handle an error at the narrowest layer that owns a meaningful recovery; fold with `Effect.match` only at the terminal boundary.
- Use `tapError`/`tapCause` for observation and `catchTag(s)` for recovery; keep observers infallible.
- Accept `orDie` only through the three-condition gate, never to shrink a union.
- Remember that typed recovery does not run when a defect sits beside the typed failure: the error becomes a defect and the whole `Cause` propagates. Absorb a crash only deliberately, with `catchDefect` or a guarded `catchCause`.
- Retry only classified transient failures, with both attempt and time/delay bounds, and decide whether each timeout is per attempt or for the whole operation.
- Prove the whole retried Effect is repeatable or supply enforced idempotency.
- Remember that timeout/interruption does not prove a remote write was rolled back.
- Keep uninterruptible regions small; place slow waits inside restored interruptibility.
- Let scoped acquisition own cleanup and test that interruption runs finalizers.
- Decide what a failing cleanup means: choose a scope release with `E = never` or a fallible `acquireUseRelease` / `onExit` and inspect the resulting `Cause`.
- Use exit-aware finalizers for in-process rollback, and a durable mechanism once the crash boundary crosses systems.
- Use `ExecutionPlan` when fallback changes provided implementations.
- Preserve every `Cause` reason internally; squash only at exception-shaped edges.
- Emit one logical-operation span, explicit attempt telemetry, and one terminal outcome.
- Drive Schedule and timeout tests with `TestClock`, never real sleeps.

The reliable sequence is: **classify the failure, decide whether the operation is repeatable, bound retries, preserve cancellation and cleanup, then choose recovery or a different implementation explicitly.**
