# Core Runtime & Execution

An **Effect** describes work. A **fiber** runs it. A **scope** owns resources used by that work. When a fiber finishes, its **Exit** is either a success carrying the value or a failure carrying a **Cause**. The cause can contain more than one reason: a request can fail and its cleanup can crash too.

**This page covers building and combining Effects.** How they run — `Exit` and `Cause`, fibers and their handles, `Scope`, the scheduler and clock, `Deferred`, `Latch`, and `ManagedRuntime` — is on [Fibers, Scopes & Runtimes](fibers-scopes-runtimes).

> **Official examples:** The release-matched `ai-docs` corpus has runnable examples for [Effect basics](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/01_effect/01_basics), [resource safety](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/01_effect/05_resources), [running programs](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/01_effect/06_running), and [ManagedRuntime integration](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/04_integration).

> **Official guides:** [Creating Effects](https://effect.website/docs/v4/getting-started/creating-effects), [Running Effects](https://effect.website/docs/v4/getting-started/running-effects) (its `runFork` text still names a `RuntimeFiber` return type; `Effect.runFork` returns `Fiber`). These guides track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

## Effect

`effect/Effect` — stable

`Effect<A, E, R>` is a lazy, immutable description of a computation that yields an `A`, may fail with typed `E`, and requires services `R`. Think of it as program-as-data: you assemble a recipe and the runtime executes it. That indirection enables typed errors, dependency injection, retries, interruption, and tracing as ordinary composition.

**Read the three slots.** `A` is what success returns, `E` lists the failures the program *chose to model*, and `R` lists what must still be provided. **`E = never` means "no modeled failure is left", not "cannot go wrong"**: defects (a throw inside `Effect.sync`, a bug in a finalizer) and interruption travel in the [Cause](fibers-scopes-runtimes#cause), not in `E`. The type doesn't say whether the work is synchronous, safe to retry, or cancellable at the source. When a channel has to be named, extract it from the inferred type: `Effect.Success<typeof program>`, `Effect.Error<typeof program>`, `Effect.Services<typeof program>`.

**The ownership habit.** For anything that runs or holds a resource, ask three questions: *who closes it, what bounds it, and what runs when it loses?* The answers are a `Scope` owner ([section 6](#6-interruption-resource-safety)), a fork owner ([Fiber](fibers-scopes-runtimes#fiber)), a `{ concurrency }` bound ([section 4](#4-concurrency)), and a finalizer.

### 1. Creating effects

Pull values, sync code, promises, nullables, and callback APIs into the Effect world. Note `Effect.callback` (v4's name — not `async`) and `Effect.tryPromise` for fallible promises.

**Choose the constructor by the JavaScript convention being wrapped** — how the foreign code reports failure and when it does its work — not by which one makes `E` smallest. A constructor is an assertion about the wrapped code: `sync` and `promise` assert "this cannot throw or reject", so when it does anyway the failure is a defect, invisible in `E`.

| You are wrapping | Constructor | A throw or rejection becomes |
| --- | --- | --- |
| A value you already hold | `Effect.succeed(value)` | not applicable — the argument is evaluated eagerly (see the warning below) |
| A known failure | `Effect.fail(error)`, or `yield* new MyError(...)` | not applicable; `Effect.failSync(() => error)` when building the error is itself work |
| Synchronous code that cannot throw | `Effect.sync(() => ...)` | a **defect** |
| Synchronous code that can throw (`JSON.parse`, `new URL`) | `Effect.try({ try, catch })` | the typed error `catch` returns; the bare-thunk form `Effect.try(() => ...)` yields `Cause.UnknownError` |
| A Promise that is not expected to reject | `Effect.promise((signal) => ...)` | a **defect** |
| A Promise that can reject (`fetch`, SDK calls) | `Effect.tryPromise({ try: (signal) => ..., catch })` | the typed error `catch` returns (`Cause.UnknownError` for the bare-thunk form); a synchronous throw while creating the Promise goes through the same `catch` |
| A one-shot callback API | `Effect.callback<A, E>((resume, signal) => ...)` | a registration throw is a defect; report expected failures with `resume(Effect.fail(error))` |
| "Building the next effect is itself work" — recursion, a mutable read, branches of different effect types | `Effect.suspend(() => effect)` | a **defect** if the thunk throws |
| An `Option`, `Result`, or nullable value | `Effect.fromOption`, `Effect.fromResult`, `Effect.fromNullishOr` | not applicable |

`Effect.promise(() => fetch(url))` is the classic misuse: it claims the network cannot fail and silently moves every outage out of the typed channel. For `Effect.try` and `Effect.tryPromise`, the bare-thunk form always has `E = Cause.UnknownError` and the `{ try, catch }` form has exactly the type `catch` returns; there is no overload for an explicit two-type-argument call on the bare form, nor for an argument that is a union of both forms — write `{ try, catch }` with a real mapper instead.

> **Warning:** **Arguments are evaluated before the call.** `Effect.succeed(Date.now())`, `Effect.succeed(counter.next())`, and `Effect.fail(buildError())` do their work while the program is being *built*, and every run — and every retry — replays that one captured value. Symptoms: stale timestamps, work that "already happened" before anything ran, retries that reuse the first result. Use `Effect.sync` / `Effect.try` when the work must happen at run time, and `Effect.suspend` when even *choosing* the next effect must wait. The same trap applies to any helper that takes a value instead of a thunk. A cheap regression test: build the effect, assert the spy count is 0, run it, assert 1.

`Effect.fromOption(option, onNone?)` lifts an `Option`; without the callback it fails with `NoSuchElementError`, while `onNone` lets the boundary produce a custom typed error lazily.

```ts
import { Effect, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {
  endpoint: Schema.String,
  cause: Schema.Defect()
}) {}

class InvalidBandFile extends Schema.TaggedError<InvalidBandFile>()("InvalidBandFile", {
  cause: Schema.Defect()
}) {}

const fromValue = Effect.succeed({ cycle: "2026-MERIT" })          // already have it
const fromSync = Effect.sync(() => crypto.randomUUID())            // a throw would be a defect
const fromEnv = Effect.fromNullishOr(process.env.HRIS_BASE_URL)   // -> fails NoSuchElementError if unset

// Synchronous code that can throw: the throw becomes a typed failure.
const parseBandFile = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new InvalidBandFile({ cause })
  })

// Fetch the raw file; parsing is a separate decision. Keep the body read in the
// same abortable operation as the request. HTTP errors do not reject fetch().
const fetchBandFile = Effect.fn("fetchBandFile")(function*(endpoint: string) {
  const { ok, status, text } = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(endpoint, { signal })
      return { ok: response.ok, status: response.status, text: await response.text() }
    },
    catch: (cause) => new HrisUnavailable({ endpoint, cause })
  })
  if (!ok) return yield* new HrisUnavailable({ endpoint, cause: `HTTP ${status}` })
  return yield* parseBandFile(text)
})

// Callback-style async: resume once, return a finalizer for interruption.
// e.g. a payroll webhook that fires once the nightly run settles.
const awaitPayrollAck = Effect.callback<string>((resume) => {
  const id = setTimeout(() => resume(Effect.succeed("ack:run-2026-06")), 10)
  return Effect.sync(() => clearTimeout(id))
})
```

`Effect.callback` details: only the first `resume(...)` counts (later calls are ignored, so a multi-event source needs a `Queue` or [`Stream.callback`](../concurrency/streaming-channels) instead); the register function also receives an `AbortSignal` as its second argument; and the type parameters usually have to be written out because nothing in the body lets TypeScript infer them. An optional second argument, `{ blockedOn }`, names the object the waiting fiber is blocked on for a [Supervisor](fibers-scopes-runtimes#supervisor); pass it only when the program itself completes the wait, as in a custom synchronization primitive, and leave it out for I/O, timers, and promises. Adapters that must be cancellable are covered in [section 8](#8-cancellable-adapters-for-promises-and-callbacks).

**Deferring construction with `Effect.suspend`.** Three situations need it: an expression that would otherwise be captured once while building (a counter, a mutable lookup); a recursive function that would build its whole tree of effects before anything runs; and a function whose branches return differently typed effects, which `suspend` unifies into one `Effect<A, E, R>`.

```ts
import { Effect } from "effect"

let attempts = 0
const captured = Effect.succeed(++attempts)                      // incremented once, while building
const perRun = Effect.suspend(() => Effect.succeed(++attempts))  // incremented on every run

// Recursion: each level is built only when the previous one runs.
const vestedAfter = (quarters: number): Effect.Effect<number> =>
  quarters === 0
    ? Effect.succeed(0)
    : Effect.suspend(() => vestedAfter(quarters - 1)).pipe(Effect.map((shares) => shares + 250))
```

### 2. Sequencing with gen & fn

Use `Effect.gen` inline; use `Effect.fn("name")` for reusable functions when a tracing span and readable stack traces help. `yield*` runs the step and returns its success value, or stops the generator on failure. Use `return yield*` for a terminal step: `return effect` alone would return the description **as a value**.

```ts
import { Effect, Schema } from "effect"

class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()(
  "BudgetExceeded",
  { remaining: Schema.Finite, requested: Schema.Finite }
) {}

// A traced, reusable effect-returning function. Note: do NOT .pipe an Effect.fn —
// pass extra combinators as further arguments instead.
// Draw a raise down against the remaining merit-budget pool.
export const drawDownBudget = Effect.fn("drawDownBudget")(
  function*(remaining: number, raiseAmount: number) {
    if (raiseAmount > remaining) {
      return yield* new BudgetExceeded({ remaining, requested: raiseAmount })
    }
    yield* Effect.log(`Approving raise of ${raiseAmount} from pool`)
    return remaining - raiseAmount
  }
)
```

> **Tip:** **gen vs. fn vs. fnUntraced.** Use `Effect.gen` for one-off inline composition. Use `Effect.fn("name")` for any function called from elsewhere — the span name is valuable in traces. Drop to `Effect.fnUntraced` only on genuinely hot paths where per-call span overhead shows up in a profile. In between, `Effect.fn("name", { captureStackTrace: false })` (or `Effect.fn({ captureStackTrace: false })` for the unnamed form) skips capturing the call-site stack on every call — the costly part on a hot path — while keeping the definition location and, for a named function, the span. Like `Effect.fn`, `Effect.fnUntraced` (and `fnUntracedEager`) accepts `{ self }` before the generator body to bind `this` for a method defined as a class field.

`Effect.fnUntracedEager` is **not** a drop-in performance switch: it starts stepping the generator when the function is called. Likewise, `mapEager` and `flatMapEager` can call your function immediately on an already available success. Keep side effects out of eager callbacks.

**Pipeline combinators have different jobs.** `Effect.map(self, f)`, `pipe(self, Effect.map(f))`, and `self.pipe(Effect.map(f))` are the same operation. Use a pipeline when each step needs only the previous result, and switch to `Effect.gen` once several intermediate values are needed.

| Combinator | Give it | Success value afterwards | Typical mistake |
| --- | --- | --- | --- |
| `Effect.map(f)` | a plain function `A => B` | `B` | passing an effect-returning function: the result is a nested `Effect` that never runs |
| `Effect.flatMap(f)` | `A => Effect<B>` | `B` | — |
| `Effect.andThen(next)` | an effect, or `A => Effect<B>` | `B` | passing a plain value, Promise, `Option`, or `Result` — only the two forms on the left have overloads |
| `Effect.tap(f)` | an effect, or `A => Effect<X>` | the original `A` (a failing tap still fails the pipeline) | using `tap` to "change" the value: it is silently unchanged |
| `Effect.as(value)` / `Effect.asVoid` | a constant / nothing | `value` / `void` | — |

An effect that is created inside a callback but neither returned nor chained is silently dropped — the pipeline form of [“My Effect never ran”](../troubleshooting/troubleshooting-and-anti-patterns).

> **Note:** **Yield descriptions, not handles.** Inside `Effect.gen` you can `yield*` an `Effect`, an `Exit`, a `Context.Service` key or `Context.Reference`, a `Config`, and a yieldable error (`Schema.TaggedError`, `Data.TaggedError`, the built-in `Cause.*Error` classes). Runtime handles and plain data types are **not** effects: for a `Fiber`, `Ref`, `Deferred`, `Option`, or `Result` use `Fiber.join`, `Ref.get`, `Deferred.await`, `Effect.fromOption`, or `Effect.fromResult`. `yield* someOption` is a type error, and forcing it past the compiler dies with `Not a valid effect`. (`Option` and `Result` keep their iterators for `Option.gen` / `Result.gen`.)

Generator functions do not inherit `this`. In a class method, bind it with the options overload instead of aliasing `const self = this`: `Effect.gen({ self: this }, function*() { return this.cycleId })`.

**Do notation is the pipe-only equivalent.** You will meet `Effect.Do` with `Effect.bind` / `Effect.bindTo` / `Effect.let` in migrated code and in other modules. Each step adds a named field to a growing record (a repeated name replaces the field); later steps receive the whole record. The handbook standardizes on `Effect.gen` because it is flat, uses native control flow, and needs no record threading.

```ts
import { Effect } from "effect"

declare const loadBaseSalary: Effect.Effect<number>
declare const loadMeritRate: Effect.Effect<number>

const viaDo = Effect.Do.pipe(
  Effect.bind("base", () => loadBaseSalary),
  Effect.bind("rate", () => loadMeritRate),
  Effect.let("raise", ({ base, rate }) => base * rate),
  Effect.map(({ base, raise }) => base + raise)
)

const viaGen = Effect.gen(function*() {
  const base = yield* loadBaseSalary
  const rate = yield* loadMeritRate
  return base + base * rate
})
```

Official guides: [Using Generators](https://effect.website/docs/v4/getting-started/using-generators), [Building Pipelines](https://effect.website/docs/v4/getting-started/building-pipelines) (it says `Option` and `Result` can be yielded inside `Effect.gen`; they cannot), [Simplifying Excessive Nesting](https://effect.website/docs/v4/code-style/do).

### 3. Error handling

`Effect.catchTag` recovers one named failure; `catchTags` assigns different policies to several. A handler can also fail. Here a missing employee means “skip”, but a band violation must still reach the reviewer. A final `Effect.catch(() => Effect.succeed(0))` would silently turn that violation into a zero raise.

<!-- effect-example id=effect.catch-tags-result check=contextual -->
```ts
import { Effect } from "effect"
import type { EmployeeNotFound, BandViolation } from "./errors.ts"

declare const proposeRaise: (
  employeeId: string
) => Effect.Effect<number, EmployeeNotFound | BandViolation>

const recommendation: Effect.Effect<number | "skip", BandViolation> = proposeRaise("emp_142").pipe(
  Effect.catchTags({
    EmployeeNotFound: () => Effect.succeed("skip" as const),
    BandViolation: (error) => Effect.logInfo("review required").pipe(Effect.andThen(Effect.fail(error)))
  })
)

// `Effect.result` moves the failure into a value so you can branch on it.
// Result.Success carries the value in `.success` (not `.value`).
const inspected = Effect.gen(function*() {
  const result = yield* Effect.result(recommendation)
  return result._tag === "Success" ? result.success : result.failure._tag
})
```

**Tagged reasons.** When an error has a `reason` field typed as a `Schema.Union` of tagged errors, `Effect.catchReason` handles one reason tag and `Effect.catchReasons` handles several. Their optional fallback covers **other reasons on the same parent**, not unrelated errors. `Effect.unwrapReason` lifts the reasons into the error channel so `catchTag`/`catchTags` apply.

```ts
import { Effect, Schema } from "effect"

// A tagged error whose `reason` is itself a tagged union — the v4 idiom for an
// error that wraps several distinct failure causes.
class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", { retryAfter: Schema.Natural }) {}
class QuotaExceeded extends Schema.TaggedError<QuotaExceeded>()("QuotaExceeded", { limit: Schema.Natural }) {}
class HrisError extends Schema.TaggedError<HrisError>()("HrisError", {
  reason: Schema.Union([RateLimited, QuotaExceeded])
}) {}

declare const fetchRoster: Effect.Effect<ReadonlyArray<string>, HrisError>

// catchReason: handle ONE reason tag, with an optional catch-all for the rest.
const oneReason = fetchRoster.pipe(
  Effect.catchReason(
    "HrisError",                                                 // parent error _tag
    "RateLimited",                                               // reason _tag
    (reason) => Effect.succeed([`retry after ${reason.retryAfter}s`]),
    (reason) => Effect.succeed([`HRIS failed: ${reason._tag}`])  // optional catch-all
  )
)

// catchReasons: handle SEVERAL reason tags at once.
const manyReasons = fetchRoster.pipe(
  Effect.catchReasons("HrisError", {
    RateLimited: (reason) => Effect.succeed([`retry after ${reason.retryAfter}s`]),
    QuotaExceeded: (reason) => Effect.succeed([`quota ${reason.limit} hit`])
  })
)

// unwrapReason: lift the reasons into the error channel, then use catchTags.
const unwrapped = fetchRoster.pipe(
  Effect.unwrapReason("HrisError"),
  Effect.catchTags({
    RateLimited: (reason) => Effect.succeed([`back off ${reason.retryAfter}s`]),
    QuotaExceeded: (reason) => Effect.succeed([`raise quota past ${reason.limit}`])
  })
)
```

**A defect blocks typed recovery.** If a `Cause` contains a `Die`, `Effect.catch`, `catchTag`, `result` and `retry` do not handle a domain error beside it. They propagate it as a defect too. Without a defect, they consider the *first* `Fail`; a matching handler replaces the whole outcome, even if there is an `Interrupt` reason beside it. That is different from cancelling a running fiber, which can skip handlers entirely. See [recovery and mixed causes](errors-option-result#recovery-and-mixed-causes) and the [full recovery toolkit](errors-option-result#effect-error-handling).

Official guide: [Expected Errors](https://effect.website/docs/v4/error-management/expected-errors) (it defines errors with `Data.TaggedError`; the handbook's house style is `Schema.TaggedError`, and both are valid constructors).

### 4. Concurrency

`Effect.forEach` and `Effect.all` are sequential by default. Set `concurrency` to a positive integer to cap in-flight work, or `"unbounded"` to remove that cap. `Types.Concurrency` is exactly `number | "unbounded"`; there is no `"inherit"` mode. A cap is not a rate limit: ten slots can start many more than ten requests per second.

```ts
import { Effect } from "effect"

declare const employeeIds: ReadonlyArray<string>
declare const loadCompBand: (id: string) => Effect.Effect<{ mid: number }>

// Sequential (default): one at a time.
const serial = Effect.forEach(employeeIds, loadCompBand)

// Bounded: at most 10 active lookups in this traversal.
const bounded = Effect.forEach(employeeIds, loadCompBand, { concurrency: 10 })

// Unbounded: no concurrency cap.
const all = Effect.forEach(employeeIds, loadCompBand, { concurrency: "unbounded" })

// Collect both results in input order.
const bundle = Effect.all([loadCompBand("emp_1"), loadCompBand("emp_2")], { concurrency: 2 })
```

**The `Effect.all` contract.** `Promise.all(ids.map(fetchOne))` receives already-started Promises. `Effect.all(ids.map(loadCompBand))` receives descriptions: `map` still runs immediately, but a well-behaved `loadCompBand` starts no work until evaluation. The default is sequential and fail-fast.

| Facet | Contract |
| --- | --- |
| Shape | A tuple returns a tuple, an iterable returns an array, and a record of effects returns a record with the same keys. Positions and keys follow the *input*, even when a later member finishes first. Prefer the record form for unrelated inputs — there is no positional destructuring to get wrong. |
| Default mode | **Fail-fast, no partial results.** Sequentially, later members never start. Concurrently, the first failure interrupts and awaits active siblings. Their non-interruption reasons can join the `Cause`: a sibling's dying finalizer can turn a typed batch failure into defects. |
| `{ mode: "result" }` | Collects typed failures as a `Result` per slot (`E = never`). Defects and interruption can still stop the batch. The only modes are `"default"` and `"result"`. |
| `{ discard: true }` | Side effects only: the result is `void`. This does not make a concurrent traversal streaming; it still materializes the input. |
| Accumulating over a collection | `Effect.partition(items, f)` returns `[successes, failures]` with `E = never`; `Effect.validate(items, f)` fails with a non-empty array of all typed errors. See [Errors, Option & Result](errors-option-result#accumulating-errors-instead-of-failing-fast). |

```ts
import { Effect } from "effect"

declare const loadBand: Effect.Effect<{ readonly mid: number }, "BandMissing">
declare const loadBudget: Effect.Effect<number, "BudgetMissing">

// Record in, record out.
const inputs = Effect.all({ band: loadBand, budget: loadBudget }, { concurrency: 2 })
// Effect<{ band: { readonly mid: number }; budget: number }, "BandMissing" | "BudgetMissing">

// Keep each typed outcome; a defect still fails the batch.
const outcomes = Effect.all([loadBand, loadBudget], { mode: "result" })
// Effect<[Result<{ readonly mid: number }, "BandMissing">, Result<number, "BudgetMissing">]>

// Side effects only.
const announce = Effect.all([Effect.log("cycle open"), Effect.log("budget loaded")], { discard: true })
```

For exactly two effects, `Effect.zip(a, b)` returns the pair and `Effect.zipWith(a, b, f)` combines them; both are sequential unless you pass `{ concurrent: true }` (a boolean — not the `concurrency` option used elsewhere). `Effect.zipLeft` / `zipRight` no longer exist; see [section 9](#9-branching-and-looping).

Official guide: [Basic Concurrency](https://effect.website/docs/v4/concurrency/basic-concurrency) (its printed `Cause` output shows nested `Parallel` / `Sequential` nodes; a `Cause` here is flat — see [Cause](fibers-scopes-runtimes#cause)). The guide for `zip`, `forEach`, and `all` shapes is linked from [section 9](#9-branching-and-looping).

### 5. Racing & timeouts

`Effect.race` returns the first *success* and interrupts the loser; `raceFirst` lets the first *completion* (success or failure) win. `Effect.timeout` fails with `Cause.TimeoutError`; `timeoutOption` gives `Option.none` instead; `timeoutOrElse` runs a fallback.

```ts
import { Effect } from "effect"

declare const livePayBand: Effect.Effect<number>
declare const cachedPayBand: Effect.Effect<number>

// Whichever source answers first wins; the other is interrupted —
// the live HRIS and a warm replica race for the band midpoint.
const fastest = Effect.race(livePayBand, cachedPayBand)

// Bound a flaky HRIS call; on timeout, fall back to last night's snapshot.
const guarded = livePayBand.pipe(
  Effect.timeoutOrElse({
    duration: "2 seconds",
    orElse: () => Effect.succeed(150_000) // cached midpoint
  })
)
```

**Race semantics, precisely.**

| Operator | Who wins | When every contender fails | Losers |
| --- | --- | --- | --- |
| `Effect.race(a, b)` / `Effect.raceAll([...])` | the first **success** — an early failure does not end the race | fails with one flat `Cause` holding every contender's failure reasons | interrupted, and the race result is delivered only after their finalizers finish |
| `Effect.raceFirst(a, b)` / `Effect.raceAllFirst([...])` | the first **completion**, success or failure | not applicable — the first failure already won | same as above |

`race` is `raceAll` with two members, and `raceFirst` is `raceAllFirst` with two. Supply at least one contender: an empty race waits indefinitely. A synchronous winner can settle the race before later contenders start. The optional `onWinner` callback receives `{ fiber, index, parentFiber }`; keep it synchronous and non-throwing.

**Waiting for cleanup is not collecting its outcome.** The race requests interruption as it settles, then waits for the started losers. A slow finalizer delays the winner, but a losing branch's defect is not added to a successful result. In fact `race` can succeed even after another contender died. If any first failure must end the race, use `raceFirst`; for the first completion as data, race `Effect.exit` values. `Effect.result` alone captures only typed failures.

**Timeout semantics.** All three operators are built on `raceFirst` against a sleep, so they interrupt the source when the deadline passes and wait for that interruption — including the source's finalizers — before continuing. `Effect.timeoutOrElse` evaluates its fallback only after the source has finished interrupting, in the caller's fiber, so the fallback never overlaps the source's cleanup. A source failure that happens before the deadline is preserved as-is by all three, and `Effect.timeoutOption` maps *only* the timeout to `Option.none()` — typed failures stay in `E`, so it is not a failure suppressor. There is no `timeoutFail` / `timeoutFailCause` / `timeoutTo`: to surface a domain error, fail from `orElse` (reserve `Effect.die` there for invariant violations).

```ts
import { Effect, Schema } from "effect"

class HrisTimeout extends Schema.TaggedError<HrisTimeout>()("HrisTimeout", {
  afterMillis: Schema.Int
}) {}

declare const primaryBand: Effect.Effect<number, "PrimaryDown">
declare const replicaBand: Effect.Effect<number, "ReplicaDown">

// First success wins; a replica that fails fast does not end the race.
const fastestBand = Effect.raceAll([primaryBand, replicaBand], {
  onWinner: ({ index }) => console.log(`band source #${index} answered first`)
})

// A domain error instead of Cause.TimeoutError.
const bounded = fastestBand.pipe(
  Effect.timeoutOrElse({
    duration: "2 seconds",
    orElse: () => Effect.fail(new HrisTimeout({ afterMillis: 2000 }))
  })
) // Effect<number, "PrimaryDown" | "ReplicaDown" | HrisTimeout>
```

> **Warning:** A deadline can only fire where the fiber can be interrupted. A long synchronous section (a tight loop, a large `JSON.parse`) runs to completion — and can even beat the deadline it overran — before `Effect.timeout` can act, and an interrupted adapter that ignores its `AbortSignal` leaves the foreign work running — see [section 8](#8-cancellable-adapters-for-promises-and-callbacks).

Official guides: [Timing Out](https://effect.website/docs/v4/error-management/timing-out), [Basic Concurrency](https://effect.website/docs/v4/concurrency/basic-concurrency) (it says an all-failing `raceAll` fails with the last error; it instead fails with one `Cause` collecting every contender's failure reasons).

### 6. Interruption & resource safety

Interruption requests that a fiber stop. `Effect.uninterruptible` defers external interruption across a critical section; `uninterruptibleMask` gives you a `restore` that reinstates the caller's **previous** interruptibility, not necessarily `true`. `Effect.acquireRelease` registers cleanup on successful acquisition; the scope runs it on close, whether the work succeeded, failed, died or was interrupted.

```ts
import { Effect } from "effect"

declare const openHrisConnection: Effect.Effect<{
  close: () => void
  query: (sql: string) => string
}>

// Acquire/release ties cleanup to the surrounding scope. Requires Scope,
// so run it under Effect.scoped (or a Layer).
const readHeadcount = Effect.gen(function*() {
  const conn = yield* Effect.acquireRelease(
    openHrisConnection,
    (c) => Effect.sync(() => c.close()) // always runs, even if a review is interrupted
  )
  return conn.query("SELECT count(*) FROM employees")
}).pipe(Effect.scoped)
```

**Why not `try` / `finally`?** A JavaScript `finally` in an async function runs when control leaves the `try` block, not when a caller stops awaiting it. A failed `yield*` in an Effect generator need not resume the generator at all. Use an Effect finalizer so the runtime can run cleanup on interruption and combine any cleanup failure with the original cause. Dropping a `runPromise` result still does **not** request interruption; pass a signal or own the fiber.

**Choose the bracket by the lifetime's shape, then name the owner.**

| Lifetime shape | Tool | Who closes it | May cleanup fail in `E`? |
| --- | --- | --- | --- |
| Exactly one operation; the handle must not escape | `Effect.acquireUseRelease(acquire, use, release)` | the bracket, as soon as `use` ends | yes — `release` receives `use`'s `Exit` and may fail |
| Acquire now, use across several later steps | `Effect.acquireRelease(acquire, release)`, which adds `Scope` to `R` | whoever discharges `Scope`: `Effect.scoped`, a Layer build, or a manually closed scope | no — the release effect's error type is `never` |
| JavaScript `Disposable` / `AsyncDisposable` | `Effect.acquireDisposable(acquire)` | the owning scope calls `[Symbol.asyncDispose]()` if present, otherwise `[Symbol.dispose]()` | no — a throw or rejection is a defect |
| The whole application (pool, client, exporter) | `Layer.effect(Service, ...)` whose build uses `acquireRelease` | the layer's scope: `Layer.launch` under `runMain`, `ManagedRuntime.dispose()`, or the test layer's teardown | no |
| Cleanup around existing work, no resource value | `Effect.ensuring(finalizer)` | runs when the wrapped effect ends | no |
| Cleanup that depends on the outcome | `Effect.onExit`, `Effect.onError`, `Effect.onInterrupt` | runs when the wrapped effect ends | `onExit` and `onInterrupt` yes; `onError` no |
| Register cleanup in the current scope without a resource value | `Effect.addFinalizer((exit) => ...)` | the scope's owner | no |

**`Scope` still in `R` means nobody owns the resource yet.** `acquireRelease` registers cleanup but does not decide who closes it; the requirement stays in the type until an owner discharges it. Read a signature such as `Effect<Conn, never, Scope>` as "a connection whose lifetime the caller must choose".

| Finalizer | Runs on | Receives |
| --- | --- | --- |
| `Effect.ensuring(fin)` | every outcome | nothing — it cannot tell how the work ended |
| `Effect.onExit((exit) => ...)` | every outcome | the full `Exit<A, E>` |
| `Effect.onError((cause) => ...)` | typed failure, defect, or interruption | the `Cause<E>` |
| `Effect.onInterrupt((ids) => ...)` | any cause containing an interruption, even beside a defect | `ReadonlySet<number>` of known interrupting fiber ids; can be empty |
| `Effect.addFinalizer((exit) => ...)`, or the `release` of `acquireRelease` | the owning scope closing | the `Exit` that closed the scope |

```ts
import { Cause, Effect, Exit } from "effect"

declare const openLedgerTx: Effect.Effect<{
  readonly post: (entry: string) => Effect.Effect<void, "LedgerDown">
  readonly commit: Effect.Effect<void>
  readonly rollback: Effect.Effect<void>
}>

// One operation; do not return the handle. Release sees how `use` ended.
const postRaise = Effect.acquireUseRelease(
  openLedgerTx,
  (tx) => tx.post("raise:emp_142:8500"),
  (tx, exit) => (Exit.isSuccess(exit) ? tx.commit : tx.rollback)
)

declare const settlePayroll: Effect.Effect<number, "LedgerDown">

const audited = settlePayroll.pipe(
  Effect.onInterrupt(() => Effect.logInfo("payroll run interrupted")), // includes mixed causes
  Effect.onError((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.void
    : Effect.logError("payroll run failed", cause)),
  Effect.onExit((exit) => Effect.logInfo(`payroll run finished: ${exit._tag}`)),
  Effect.ensuring(Effect.logDebug("leaving payroll run"))
)
```

Facts that decide correctness:

- **Finalizers of a scope run in reverse registration order**, so a dependent resource closes while the thing it depends on is still alive (`Scope.make("parallel")` opts into concurrent finalization).
- **Acquisition and finalizer registration are protected together.** `acquireRelease` with `{ interruptible: true }` restores the caller's interruptibility during acquisition. Use it only if the acquisition itself cleans up on cancellation. Finalizers run uninterruptibly by default: an unbounded finalizer can block shutdown.
- **Release is registered only after `acquire` succeeds.** If one acquire effect allocates two things and fails on the second, nothing releases the first. Give each allocation its own `acquireRelease` (the earlier one then unwinds when the later one fails) or make the acquire effect roll back its own partial work. The same applies inside a `Layer.effect` build.
- **`Effect.acquireUseRelease` releases even when `use` throws synchronously** before returning an effect; the throw becomes a defect.
- **Cleanup attached with `Effect.tap` or `Effect.andThen` is success-only.** It passes every happy-path test and leaks on failure and interruption.
- **Distinguish interruption from clean cancellation.** `Exit.hasInterrupts(exit)` also matches an interrupted fiber whose cleanup died. To suppress only routine cancellation, test `Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)`.

**An interruption reason is not a cancellation request.** `Effect.interrupt` fails with an `Interrupt` reason, which `Effect.exit` can capture. `Fiber.interrupt` requests cancellation of a running fiber. While the fiber is interruptible, it skips ordinary recovery handlers, even `catchCause`, and runs registered finalizers. Use `onInterrupt` for cleanup, not `tapCause`. Observe the final `Exit` *from another fiber* with `Fiber.await`.

```ts
import { Effect } from "effect"

interface Cursor {
  readonly readAll: Effect.Effect<ReadonlyArray<string>>
  readonly close: Effect.Effect<void>
}
declare const openPool: Effect.Effect<{
  readonly openCursor: Effect.Effect<Cursor, "CursorLimit">
  readonly close: Effect.Effect<void>
}>

// One acquireRelease per allocation: if `openCursor` fails, the pool is still released.
const exportRoster = Effect.gen(function*() {
  const pool = yield* Effect.acquireRelease(openPool, (p) => p.close)             // registered first, closed last
  const cursor = yield* Effect.acquireRelease(pool.openCursor, (c) => c.close)    // closed first, pool still alive
  return yield* cursor.readAll
}).pipe(Effect.scoped)
```

**Limits of cooperative interruption.** User code never polls a cancellation flag: an interruptible fiber that is suspended — sleeping, awaiting a callback, waiting on a queue — is resumed with the interruption at once, and code opts out only by marking a region `uninterruptible`. Two things interruption cannot do: pre-empt a long *synchronous* section (a tight loop or a large `JSON.parse` finishes first), and force an uncooperative external system to stop — that needs a real cancel mechanism such as the `AbortSignal` in [section 8](#8-cancellable-adapters-for-promises-and-callbacks), a driver-level cancel, or a process kill. What to do when the cleanup itself can fail is [section 10](#10-when-cleanup-can-fail); manual scopes and finalizer order are under [Scope](fibers-scopes-runtimes#scope). For the full startup, readiness, and shutdown story see [Owning Lifetimes — Startup, Readiness, and Shutdown](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown).

Official guide: [Resource Management: Introduction](https://effect.website/docs/v4/resource-management/introduction).

### 7. Sequential folds and context control

`Effect.reduce(iterable, () => zero, step)` is the effectful, strictly sequential fold: the lazy seed is rebuilt on every run, the step receives its zero-based index, and the first failure stops later steps.

`provideContext` satisfies part of an environment while retaining unrelated outer services; `setContext` replaces the wrapped effect's **entire** environment. `updateServiceScoped(Service, f, { reset? })` changes a service on the current fiber. At scope close the default restores the original only if the current value still equals the installed value by `===`. Supply `reset(original, updated, current)` to merge a later update instead.

Two small accessors round this out: `Effect.withFiberSucceed((fiber) => value)` computes a value from the current fiber without building an effect (the effectful sibling is `Effect.withFiber`), and `Effect.head(effect)` takes the first element of an effect's iterable result, failing with `Cause.NoSuchElementError` when it is empty.

### 8. Cancellable adapters for promises and callbacks

Interruption stops the *fiber*. The socket, query, timer, or child process behind an adapter keeps running — and keeps holding its connection or quota — unless the adapter tells the foreign API to stop. Deadlines, races, and structured shutdown are only as good as the leaf adapters, so the chain must be unbroken: host signal → root fiber interruption → the adapter's `AbortSignal` → foreign cancel → finalizers.

- **Create the Promise inside the thunk and forward the `signal`.** `Effect.tryPromise` and `Effect.promise` allocate a controller only if the thunk's `length` is nonzero. Declare `(signal) => ...` without a default or rest parameter. With `fetch`, read the body in the same thunk: once the Promise resolves at headers, that adapter no longer owns an outstanding read.
- **For callback APIs, pass the `signal` or return a cleanup effect.** Declare both parameters `(resume, signal)` to get a signal. The returned cleanup handles interruption, not normal completion; use a one-shot listener or detach it on completion too. `Effect.effectify` wraps Node-style error-first callbacks but does not install cancellation for you.
- **Keep cancellation as cancellation.** If interruption wins, the adapter aborts its signal and ignores the late rejection, so the `tryPromise` error mapper does not run for that rejection. An independent abort by the SDK while the fiber is still awaiting it is an ordinary rejection. Do not classify every `AbortError` as proof the caller left.
- **Let `Effect.timeout` own the deadline.** A second wall-clock timer inside the adapter (`setTimeout`, `AbortSignal.timeout`) cannot be driven by `TestClock` and races the outer deadline.
- **If the adapter accepts an external signal, check `signal.aborted` first** and refuse before starting transport work.
- **A foreign Promise is a trust boundary.** Whatever it rejects with is `unknown`. Mapping all of it to one domain error makes a `TypeError` inside the adapter indistinguishable from an expected outage, and a retry policy will then happily retry a bug. Recognize the failures the contract allows and `Effect.die` the rest.
- **Interrupting `tryPromise` does not wait for the Promise to settle.** It aborts the signal and continues immediately. When the next step must not overlap the previous attempt's teardown (a retry after a timeout, releasing a lock), build the adapter with `Effect.callback` and return a cleanup effect that awaits settlement; `Fiber.interrupt`, `Effect.timeout`, and `Effect.race` then wait for it.

```ts
import { Effect, Schema } from "effect"

class PayrollApiDown extends Schema.TaggedError<PayrollApiDown>()("PayrollApiDown", {
  status: Schema.Int
}) {}

class UnrecognizedSdkFailure extends Schema.TaggedError<UnrecognizedSdkFailure>()("UnrecognizedSdkFailure", {
  cause: Schema.Defect()
}) {}

interface Receipt {
  readonly receiptId: string
}
declare const payrollSdk: {
  submitRun(runId: string, options: { readonly signal: AbortSignal }): Promise<Receipt>
}
declare const isOutage: (cause: unknown) => cause is { readonly status: number }

// Promise adapter: lazy, abortable, and honest about what it recognizes.
const submitRun = Effect.fn("submitRun")((runId: string) =>
  Effect.tryPromise({
    try: (signal) => payrollSdk.submitRun(runId, { signal }),
    catch: (cause) =>
      isOutage(cause)
        ? new PayrollApiDown({ status: cause.status }) // allowed by the contract: stays typed
        : new UnrecognizedSdkFailure({ cause })
  }).pipe(
    // Anything the contract does not allow is a bug: a defect, invisible to retry policies.
    Effect.catchTag("UnrecognizedSdkFailure", (failure) => Effect.die(failure.cause))
  )
)

// Callback API that understands AbortSignal: the listener is removed on interruption.
const nextApproval = (bus: EventTarget) =>
  Effect.callback<Event>((resume, signal) => {
    bus.addEventListener("raise-approved", (event) => resume(Effect.succeed(event)), { once: true, signal })
  })

// Interruption completes only after the foreign Promise has settled.
const submitRunAndSettle = (runId: string) =>
  Effect.callback<Receipt, unknown>((resume, signal) => {
    const running = payrollSdk.submitRun(runId, { signal })
    running.then((receipt) => resume(Effect.succeed(receipt)), (cause) => resume(Effect.fail(cause)))
    return Effect.promise(() => running.then(() => undefined, () => undefined))
  })
```

`Effect.abortSignal` is the scope-bound variant — an `Effect<AbortSignal, never, Scope>` whose signal is aborted when the surrounding scope closes — for APIs that take a signal outside a Promise adapter, such as a long-lived subscription.

The host side of the same chain — turning a request's `AbortSignal` into fiber interruption with `{ signal }` — is in [section 11](#11-running-effects-at-an-owned-edge), with a complete walk-through in [Recipe: Request Cancellation Through a Host](../recipes/request-cancellation-through-a-host).

### 9. Branching and looping

Effect 4 keeps the control-flow surface small: **branch with ordinary `if` / ternaries and loop with ordinary `for` / `while` inside `Effect.gen` or `Effect.fn`**, and reach for an operator only when the *condition* is itself an effect. Coding agents routinely emit the operators below, which do not exist in Effect 4.

| Not in Effect 4 | Write instead |
| --- | --- |
| `Effect.if`, `Effect.unless` | a JavaScript conditional inside `Effect.gen`, or `Effect.suspend(() => cond ? a : b)` |
| `Effect.whenEffect`, `Effect.unlessEffect` | `Effect.when(self, conditionEffect)`; negate the condition for "unless" |
| `Effect.loop`, `Effect.iterate` | a `for` / `while` loop in `Effect.gen`; `Effect.forEach` or `Effect.reduce` for collections |
| `Effect.zipRight` | `Effect.andThen(next)` |
| `Effect.zipLeft` | `Effect.tap(next)`, or `Effect.zip` followed by `Effect.map` |

`Effect.when` takes an `Effect<boolean>` — not a boolean and not a thunk, so `Effect.when(() => cond)` does not type-check — and reports the skipped case as `Option.none()`, so its result type is `Option<A>`. `Effect.whileLoop({ while, body, step })` still exists, but it is a low-level primitive that returns `void`; prefer a generator loop.

```ts
import { Effect } from "effect"
import type { Option } from "effect"

declare const cycleIsFrozen: Effect.Effect<boolean>
declare const notifyManager: Effect.Effect<void>

// Plain condition and plain loop: ordinary JavaScript inside a generator.
const drawDown = Effect.fn("drawDown")(function*(pool: number, raises: ReadonlyArray<number>) {
  let remaining = pool
  for (const raise of raises) {
    if (raise > remaining) return yield* Effect.fail("OverBudget" as const)
    remaining -= raise
  }
  return remaining
})

// Effectful condition: a skip is Option.none(). This is the old `unlessEffect` shape.
const maybeNotified: Effect.Effect<Option.Option<void>> = notifyManager.pipe(
  Effect.when(Effect.map(cycleIsFrozen, (frozen) => !frozen))
)
```

Official guide: [Control Flow Operators](https://effect.website/docs/v4/code-style/control-flow) (its `whileLoop` signature block shows an `Effect.loop`-style shape; the real `whileLoop` takes `{ while, body, step }`, has no state, no result array, and no `discard`).

### 10. When cleanup can fail

`Effect.acquireRelease`, `Effect.ensuring`, `Effect.onError` and `Effect.addFinalizer` require cleanup with `E = never`. That does not prevent defects. **Decide what a failed `close()` means before choosing the bracket.**

| Policy | Shape | Choose when |
| --- | --- | --- |
| Log and ignore | `close.pipe(Effect.ignore({ log: "Warn", message: "..." }))` | nobody can act on the failure |
| Bound, then ignore | `close.pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: "Warn" }))` | shutdown must not hang on a dead peer — a telemetry exporter, a remote flush |
| Escalate to a defect | `close.pipe(Effect.orDie)` | a failed close is a bug, or leaves state you cannot reason about |
| Report to the caller | `Effect.acquireUseRelease` or `Effect.onExit`, whose cleanup may fail in `E` | the caller must see it — a commit or flush whose failure means lost data |

A failed release can turn a successful `use` into a failure. If **both** fail, the bracket combines their causes rather than keeping only the last failure. A dying finalizer takes precedence over a typed failure: the runtime records `[Die(error), Die(defect)]`, so `catchTag` no longer handles it. Test through `Effect.exit` and inspect `cause.reasons` (see [Recovery and mixed causes](errors-option-result#recovery-and-mixed-causes)). `Effect.ignore` absorbs typed failures, not defects.

```ts
import { Effect } from "effect"

declare const openExporter: Effect.Effect<{
  readonly flush: Effect.Effect<void, "ExporterUnreachable">
}>

// Best effort: bound an interruptible flush and log typed failures, including timeout.
const exporter = Effect.acquireRelease(openExporter, (handle) =>
  handle.flush.pipe(
    Effect.timeout("5 seconds"),
    Effect.ignore({ log: "Warn", message: "exporter flush failed during shutdown" })
  )
)
```

`timeout` is not a hard shutdown limit: it waits for the losing fiber's own cleanup. A synchronous block or a nested uninterruptible wait can still delay shutdown.

### 11. Running effects at an owned edge

Nothing runs until a runner is called. **Choose the runner by the outcome contract the host needs**, and treat every `runFork` as an ownership obligation — somebody must join, observe, or interrupt the fiber it returns.

| Runner | Returns | Failure surfaces as | Choose when |
| --- | --- | --- | --- |
| `Effect.runSync` | `A` | throws the squashed cause, or `Cause.AsyncFiberError` if the fiber cannot finish synchronously | the effect is known to finish synchronously. The types cannot tell you that, so this is a deliberate edge case, not a default. |
| `Effect.runSyncExit` | `Exit<A, E>` | never throws; async work shows up as a defect holding `AsyncFiberError` | a synchronous edge that wants the outcome as data |
| `Effect.runPromise` | `Promise<A>` | a rejection with the squashed cause — the `Fail` / `Die` / `Interrupt` distinction is lost | a JavaScript edge that wants value-or-rejection |
| `Effect.runPromiseExit` | `Promise<Exit<A, E>>` | always resolves | an adapter, reporter, or test that must keep typed failure, defect, and interruption apart. Prefer it whenever the host can represent the outcome. |
| `Effect.runFork` | `Fiber<A, E>`, immediately | `Fiber.await` or `fiber.addObserver` | the caller keeps the handle and owns its lifetime. The other runners are built on it. |
| `Effect.runCallback` | an interruptor function | the `onExit` callback receives the `Exit` | callback-style hosts |
| Platform `runMain` | `void` | a logged error and a process exit code — see [Runtime](fibers-scopes-runtimes#runtime) | the process entry point |
| `ManagedRuntime` | the same family as methods | same as above | a host that calls in repeatedly — see [ManagedRuntime](fibers-scopes-runtimes#managedruntime) |

`Effect.runFork`, `runPromise`, `runPromiseExit` and `runCallback` accept `RunOptions`: `signal`, `scheduler`, `uninterruptible` and `onFiberStart`. The runtime checks the signal and installs the hook only if work remains after the initial synchronous evaluation. Check an already-aborted request *before* running it. `runSync` is not a safe test for synchrony either: an `AsyncFiberError` holds the unfinished fiber; throwing it does not cancel that fiber.

Each `Effect.run*` function also has a curried `*With(context)` twin — `Effect.runPromiseWith(context)(effect)`, `runForkWith`, `runSyncWith`, and so on — for a host that already owns a `Context<R>` covering the effect's requirements. Keep the context's resources alive until the run finishes.

**Run at *owned* edges, not "once".** A server, a test runner, and a plugin host each legitimately run many effects. The rule is that reusable code — services, domain functions, libraries — never calls a runner.

**An interior runner severs supervision.** `Effect.promise(() => Effect.runPromise(inner))` type-checks and returns the right value, but:

- `inner` is now a separate **root fiber**: interrupting the outer fiber (timeout, race, shutdown) does not reach it, so it runs to completion unobserved;
- bare runners start from an empty context, so `inner` loses the surrounding services and references — the provided `Clock` (and therefore `TestClock`), loggers, the current span — and its `R` must already be fully provided;
- its typed failure is flattened into a rejection, which `Effect.promise` then reports as a defect.

Return the Effect and let the caller compose it. If a third-party callback insists on a Promise, forward the adapter's signal and carry the `Exit` back so the failure keeps its type. This still does **not** inherit the outer context or wait for the nested root's cleanup on interruption. If ordering matters, use an [adapter that awaits teardown](#8-cancellable-adapters-for-promises-and-callbacks).

```ts
import { Cause, Effect, Exit } from "effect"

declare const recomputeBudget: Effect.Effect<number, "LedgerDown">

// A host edge that distinguishes clean cancellation. The runner looks at `signal` only
// after the fiber's first synchronous run, so check an already-aborted signal yourself.
const onRecomputeRequest = async (signal: AbortSignal): Promise<string> => {
  if (signal.aborted) return "client went away"
  const exit = await Effect.runPromiseExit(recomputeBudget, { signal })
  if (Exit.isSuccess(exit)) return `budget ${exit.value}`
  return Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed"
}

// Unavoidable nested runner: `{ signal }` restores interruption, and re-raising the
// Exit restores the typed failure.
const throughLegacyHook = <A, E>(inner: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.promise((signal) => Effect.runPromiseExit(inner, { signal })).pipe(Effect.flatten)
```

**Reach for it when** you want typed errors, dependency injection, structured concurrency, and interruption-safe resource handling as the default.

## ExecutionPlan

`effect/ExecutionPlan` — unstable

An ordered failover policy for an `Effect` or `Stream`. Each step provides the services needed by the same computation and may add an attempt count, a retry `Schedule`, or a `while` predicate. `Effect.withExecutionPlan` reruns the computation under each step until it succeeds or the plan is exhausted; `Stream.withExecutionPlan` does the same for an entire stream execution.

```ts
import { Context, Effect, ExecutionPlan, Layer, Schedule } from "effect"

const Endpoint = Context.Service<{ readonly url: string }>("handbook/HrisEndpoint")

const fetchEmployees = Effect.gen(function*() {
  const endpoint = yield* Endpoint
  if (endpoint.url === "https://primary.invalid") {
    return yield* Effect.fail("HRIS unavailable" as const)
  }
  return endpoint.url
})

const hrisPlan = ExecutionPlan.make(
  {
    provide: Layer.succeed(Endpoint, { url: "https://primary.invalid" }),
    attempts: 2,
    schedule: Schedule.exponential("100 millis")
  },
  {
    provide: Layer.succeed(Endpoint, { url: "https://backup.example" })
  }
)

const events: Array<string> = []
const program = Effect.withExecutionPlan(fetchEmployees, hrisPlan, {
  onEvent: (event) =>
    Effect.sync(() => events.push(`${event._tag}:${event.stepIndex}`))
})

const selectedEndpoint = await Effect.runPromise(program)
console.log(selectedEndpoint) // "https://backup.example"
console.log(events) // ["AttemptStart:0", "AttemptFailure:0", "AttemptStart:0", "AttemptFailure:0", "AttemptStart:1", "AttemptSuccess:1"]
```

The retry schedule sleeps between attempts, so the program is asynchronous: run it with `Effect.runPromise` (or inside a larger program). `Effect.runSync` would throw an `AsyncFiberError` instead of returning.

`attempts` counts **total calls per step**, not retries. Without `attempts` or a schedule a step gets one call. The first step starts immediately. Each later step applies **its own** schedule and `while` to the preceding error before its first call. A primary predicate rejecting an error does not by itself stop fallback: guard the backup too. A defect or pure interruption stops the plan. For streams, `preventFallbackOnPartialStream: true` prevents restarting after output has escaped.

`ExecutionPlan.CurrentMetadata` exposes the cumulative 1-based attempt and 0-based step index. `onEvent` receives `AttemptStart` then `AttemptSuccess` or `AttemptFailure`, including on interruption. `stepAttempt` resets per step; failures carry the full `Cause`. The observer's returned Effect must have `E = never` and is awaited inline, so keep it short. `ExecutionPlan.merge` concatenates plans; `plan.captureRequirements` captures services for layers, predicates and schedules.

**Reach for it when** one operation should retry or fail over across interchangeable service implementations — regional endpoints, model providers, replicas, or storage tiers — without putting fallback branching inside the operation itself.

## Effectable

`effect/Effectable` — stable

Make custom values into Effects that can be `yield*`-ed inside `Effect.gen`. Use `Effectable.Class<A, E, R>` for a new base class, `Effectable.Mixin(Base)` to keep an existing class hierarchy, or `Effectable.Prototype` for a class-free builder. With `Class` and `Mixin` you implement `asEffect()` to return the Effect your value stands for. The runtime calls it **on the instance for each execution**, so it sees current receiver state and the services provided at that point.

```ts
import { Clock, Effect, Effectable } from "effect"

// A domain value that *is* an Effect when evaluated: "the current
// review-cycle timestamp", read through the testable Clock.
class ReviewClockStamp extends Effectable.Class<number> {
  // The abstract member is the effect this value stands for.
  asEffect() {
    return Clock.currentTimeMillis
  }
}

// Mixin keeps an existing base class (and its constructor) and infers A/E/R
// from the concrete asEffect() return type.
class ReviewCycle {
  readonly cycleId: string
  constructor(cycleId: string) {
    this.cycleId = cycleId
  }
}

class OpenedReviewCycle extends Effectable.Mixin(ReviewCycle) {
  asEffect() {
    return Effect.map(Clock.currentTimeMillis, (at) => ({ cycleId: this.cycleId, at }))
  }
}

const program = Effect.gen(function*() {
  // Yielding the value evaluates its asEffect().
  const stampedAt = yield* new ReviewClockStamp()
  const opened = yield* new OpenedReviewCycle("2025-Q4")
  return { event: "cycle-opened", at: stampedAt, opened }
})
```

With `Mixin`, Effect's prototype members shadow same-named base members: `pipe`, `toString`, `toJSON`, `[Symbol.iterator]`, and the Node inspect hook.

**Reach for it when** building a library primitive or DSL whose values should be first-class citizens of `Effect.gen`.
