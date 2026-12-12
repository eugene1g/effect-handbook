# Fibers, Scopes & Runtimes

What happens after you build an `Effect`: how it finishes (`Exit` and its full `Cause`), the fibers that run it and the handles that supervise them, the `Scope` that bounds every resource, the scheduler and clock underneath, the one-shot and gate primitives fibers coordinate with, and the runtimes that run Effects from non-Effect code. [Core Runtime & Execution](core-runtime-execution) covers building and combining Effects; this page covers owning them while they run.

![Diagram: an Effect is run on a root fiber; forkChild, forkScoped, and forkDetach give forked fibers different owners; acquireRelease and Layers register finalizers in a Scope; the run ends in an Exit](/diagrams/effect-fiber-scope-ownership.svg)

_Running an Effect starts a root fiber. A parent or scope can stop the fibers it owns; detaching removes that guarantee. A scope releases the resources registered with it. The run ends in an `Exit`, carrying the full `Cause` on failure._

## Exit

`effect/Exit` — stable

`Exit<A, E>` is the result of a finished computation: either `Success<A, E>` (holding the value) or `Failure<A, E>` (holding a `Cause<E>`). `runSyncExit`, `runPromiseExit`, and `Fiber.await` give you an `Exit`; exit-aware finalizers **receive** one. An `Exit` is itself an `Effect`, so you can `yield*` it to re-raise its result. Pattern-match with `Exit.match`, or guard with `isSuccess` / `isFailure`.

```ts
import { Cause, Effect, Exit, Fiber } from "effect"

const program = Effect.gen(function*() {
  // Run a per-employee review task and capture its outcome as data
  // instead of letting a single failure propagate.
  const fiber = yield* Effect.forkChild(Effect.fail("hris timeout"))
  const exit = yield* Fiber.await(fiber) // Exit<never, string>, never fails
  return exit
})

// Branch on a finished review result.
const describe = (exit: Exit.Exit<number, string>) =>
  Exit.match(exit, {
    onSuccess: (raise) => `approved raise: ${raise}`,
    // onFailure receives the *Cause*, not a bare error.
    onFailure: (cause) => `review failed: ${Cause.pretty(cause)}`
  })
```

> **Note:** Use `Effect.catch` for error handling within effects. Use `Exit` at boundaries where a computation has *already finished* and you need to inspect the result as a value: awaiting a fiber, reading a finalizer's exit, or running at the app edge with `runSyncExit`.

Inside an effect, `Effect.exit(self)` captures the complete outcome — typed failure, defect, and interruption — as a value with `E = never`; `Effect.result` captures only the typed failure. Construct exits with `Exit.succeed`, `Exit.fail`, `Exit.die`, `Exit.interrupt`, and `Exit.failCause(cause)`; classify them with `Exit.hasFails` / `Exit.hasDies` / `Exit.hasInterrupts` — plain `boolean` checks, like their `Cause` counterparts, so a `false` does not narrow the exit; narrow with `Exit.isSuccess` / `Exit.isFailure` — and pull the first typed error out with `Exit.findErrorOption`. Test assertions should match on this structure, never on rendered failure text.

Official guides: [Exit](https://effect.website/docs/v4/data-types/exit), [Unexpected Errors](https://effect.website/docs/v4/error-management/unexpected-errors).

**Reach for it when** you've crossed out of the Effect world and need to inspect success-or-cause synchronously.

## Cause

`effect/Cause` — stable

The complete, structured record of why an effect failed. A single failure can be several things simultaneously — a typed error, a finalizer that threw, and an interruption. `Cause` retains all of them. A `Cause` is a flat array of reasons. There are exactly three reason kinds: `Fail` (typed error), `Die` (unexpected defect), and `Interrupt` (fiber cancelled). An empty cause is an empty array.

```ts
import type { Cause } from "effect"

type CauseShape<E> = {
  readonly reasons: ReadonlyArray<Cause.Reason<E>>
}
// Cause.Reason<E> = Cause.Fail<E> | Cause.Die | Cause.Interrupt
```

Because it's flat, inspection is a loop, not a recursion. Narrow each reason with `is*Reason` guards; query whole-cause with `hasFails` / `hasDies` / `hasInterrupts`.

```ts
import { Cause } from "effect"

const summarize = (cause: Cause.Cause<string>): string => {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) return `comp error: ${reason.error}`
    if (Cause.isDieReason(reason)) return `defect: ${String(reason.defect)}`
    if (Cause.isInterruptReason(reason)) return `cycle interrupted by ${reason.fiberId}`
  }
  return "empty cause"
}

// Whole-cause predicates avoid hand-rolling the loop.
declare const cause: Cause.Cause<string>
const wasCancelledCleanly = Cause.hasInterruptsOnly(cause)
const allFails = cause.reasons.filter(Cause.isFailReason)
```

**When a `Cause` holds more than one reason.** Reasons accumulate where outcomes combine: a failing `use` plus a failing finalizer ([section 10 of Core Runtime & Execution](core-runtime-execution#10-when-cleanup-can-fail)), an `Effect.race` where nobody succeeded, or an explicit `Cause.combine(a, b)`. Concurrent `Effect.all` and `Effect.forEach` fail fast, but **fail-fast does not mean one reason**. The first failure interrupts running siblings; non-interruption reasons from those siblings, such as a cleanup defect, can join the cause. To deliberately collect expected failures instead of cancelling siblings, use `{ mode: "result" }`, `Effect.partition`, or `Effect.validate`.

**Constructing and re-raising.** Build causes with `Cause.fail(error)`, `Cause.die(defect)`, `Cause.interrupt(fiberId?)`, and `Cause.combine`; fail with one through `Effect.failCause(cause)` (a die-only or interrupt-only cause leaves `E = never`). After `Effect.catchCause`, propagate what you cannot handle with `Effect.failCause(cause)` *unchanged* — `Effect.fail(Cause.squash(cause))` collapses the record to a single value. `Interrupt.fiberId` is `number | undefined`.

**Rendering.** `Cause.prettyErrors(cause)` returns an `Error` per failure or defect. Interruptions are omitted beside those errors, or summarized as one error when they are the only reasons. `Cause.pretty` renders these for humans (an empty cause renders as the empty string). Inspect `reasons` for assertions or cancellation policy. `Cause.annotate(cause, annotations)` merges tracing metadata into every reason, keeping existing keys unless `{ overwrite: true }`; the runtime and `Cause.annotate` merge into reasons directly rather than invoking a reason's own `annotate` method.

Official guides: [Cause](https://effect.website/docs/v4/data-types/cause), [Parallel and Sequential Errors](https://effect.website/docs/v4/error-management/parallel-and-sequential-errors), [Sandboxing](https://effect.website/docs/v4/error-management/sandboxing).

**Reach for it when** you need to distinguish a typed error from a defect from an interruption, inspect every reason when outcomes combine, or render a full diagnostic with `Cause.pretty`.

### Recovering from a mixed Cause

The typed recovery operators — `Effect.catch`, `catchTag` / `catchTags`, `catchIf`, `Effect.match`, `Effect.result`, `Effect.retry`, and `Effect.orDie` — look up the **first `Fail` reason** in the flat cause, with one rule first: **a defect takes precedence.** If the cause holds any `Die`, they do not recover; they turn ordinary typed errors into defects and propagate them (the [Pull](#pull) protocol's `Cause.Done` is exempt from conversion). If there is no `Fail`, the cause passes through untouched. An interruption beside a `Fail` does not block recovery, and is dropped when the handler's result replaces the outcome. `Effect.mapError` is not recovery: it maps every typed error in place and keeps all other reasons.

| Input cause | `Effect.catch(() => fallback)` | `Effect.orDie` | Guarded `catchCause` (below) |
| --- | --- | --- | --- |
| `Die` only | unchanged — still a defect | unchanged | unchanged |
| `Fail` only | success with the fallback | `Die(error)` | success with the fallback |
| `Fail` + `Die` | `Die(error)` + `Die(defect)` — the handler does not run | `Die(error)` + `Die(defect)` | unchanged — both reasons kept |
| `Fail` + `Interrupt` | **success** — the interruption is lost | `Die(error)` — the interruption is lost | unchanged — both reasons kept |
| two `Fail` reasons | the handler sees only the first | `Die(first)` | success with the fallback |

The runtime applies the same precedence when it combines outcomes itself: a typed failure followed by a dying finalizer, or a failing fiber whose interrupted sibling dies during cleanup, already yields `[Die(error), Die(defect)]`.

If another recorded reason matters, use `Effect.catchCause` with an explicit guard. The guard below accepts any non-empty group of ordinary failures. To accept **only one**, also require `cause.reasons.length === 1`. This describes reasons already in a cause, not a way to defeat an external interruption of the executing fiber. `Effect.tapError` preserves the original outcome only if the observer succeeds; a failing finalizer can add a defect.

```ts
import { Cause, Effect } from "effect"

// Recover the expected failure only when nothing else went wrong alongside it.
const recoverCleanFailure = <A, E, R>(self: Effect.Effect<A, E, R>, fallback: A) =>
  self.pipe(
    Effect.catchCause((cause) =>
      !Cause.hasFails(cause) || Cause.hasDies(cause) || Cause.hasInterrupts(cause)
        ? Effect.failCause(cause) // not ours to handle: propagate every reason
        : Effect.succeed(fallback)
    )
  )
```

`Effect.sandbox(self)` is the other route: it moves the whole `Cause<E>` into the error channel so ordinary typed combinators (`catch`, `mapError`, `result`) see it. There is no `unsandbox`; restore the normal model with `Effect.catch(Effect.failCause)`. For a single recovery step `catchCause` is simpler. The operator-by-operator treatment is in [Errors, Option & Result](errors-option-result#effect-error-handling).

## Fiber

`effect/Fiber` — stable

`Fiber<A, E>` is a running or finished execution of an effect. `Effect.forkChild` returns a handle and binds the child to its parent's lifetime. Ending the parent interrupts and awaits remaining children, but a child failure does not automatically fail the parent. `Fiber.await` gives you the `Exit`; `Fiber.join` propagates the result into the current effect; `Fiber.interrupt` requests cancellation and waits for cleanup.

```ts
import { Effect, Fiber } from "effect"

const program = Effect.gen(function*() {
  // forkChild: a supervised child that recomputes one employee's vested equity.
  const valuation = yield* Effect.forkChild(
    Effect.gen(function*() {
      yield* Effect.sleep("1 second")
      return 4_250 // vested shares as of today
    })
  )

  // join propagates success/failure into this fiber...
  const vested = yield* Fiber.join(valuation)
  // ...whereas await would hand back the Exit without failing.
  return vested
})
```

A fork returns a **handle, not a result**, and a `Fiber` is not yieldable — `yield* fiber` does not compile. Turn handles back into effects and then use ordinary combinators: `Fiber.join` for one, `Fiber.joinAll(fibers)` for an array of results, `Fiber.awaitAll(fibers)` for an array of exits, `Fiber.interruptAll(fibers)` to cancel a group. Low-level integrations that read a fiber's derived state use `fiber.cache` (`scheduler`, `span`, `logLevel`, `minimumLogLevel`, `maxOpsBeforeYield`, ...); there is no separate family of `current*` fields. Once a fiber exits, its `cache.span` and `cache.stackFrame` are cleared, so a finished fiber held by a cache entry, an observer, or a `Deferred` does not keep its last span and that span's parents alive.

Official guide: [Fibers](https://effect.website/docs/v4/concurrency/fibers) (its prose calls `Effect.yieldNow()`; `Effect.yieldNow` is a value, not a function, and the guide does not mention `startImmediately`).

**Reach for it when** you need manual control over a background task — fork work, keep the handle, and await or interrupt on your own schedule. For fixed bundles of work, prefer `Effect.all`/`forEach` with `{ concurrency }`.

### Choosing a fork by its owner

**Name the owner first; the fork function follows.** The four fork functions differ only in who is responsible for interrupting the fiber.

| Function | Owner | Interrupted when | Choose when | Avoid when |
| --- | --- | --- | --- | --- |
| `Effect.forkChild(effect)` | the current fiber | the parent ends — success, failure, or interruption — and the child's finalizers run | the work must not outlive the code that started it: a helper for this request or this batch | the work has to survive the function that forked it |
| `Effect.forkScoped(effect)` (adds `Scope` to `R`) | the surrounding `Scope` | that scope closes | background work owned by a Layer, a request scope, or a test | the nearest scope closes too early — wrapping the fork itself in `Effect.scoped` interrupts it at once |
| `Effect.forkIn(effect, scope)` | a `Scope` you were handed, or captured with `Effect.scope` | that scope closes | "start it here, own it there" — forked inside an inner scope but owned by an outer one | the current scope is already the right owner |
| `Effect.forkDetach(effect)` | nobody — the global scope | never, unless someone keeps the handle and interrupts it | process-lifetime work with a documented stop path | library and domain code. If nobody can say who interrupts a detached fiber, it is a leak. |

**An inner scope can close before the parent fiber ends.** A `forkChild` inside `Effect.scoped` can still be using the connection when that scope releases it. Join the child inside the region or `forkScoped` **after** acquiring the connection, so interruption and cleanup run before release. Likewise `forkIn` changes who stops the fiber, not the lifetime of services it captured. `Fiber.runIn(fiber, scope)` attaches an already started fiber to a scope.

All four forks accept `{ startImmediately, uninterruptible }`. A new fiber is interruptible by default even under a masked parent; `uninterruptible: "inherit"` copies the parent's setting. Forking into a closed scope never runs the effect, even with those options: it returns an already-interrupted fiber. For dynamic populations use [FiberHandle](#fiberhandle), [FiberMap](#fibermap), or [FiberSet](#fiberset); see [Structured Concurrency Through a Bounded Worker](../deep-dives/structured-concurrency-through-a-bounded-worker).

```ts
import { Effect } from "effect"

declare const heartbeat: Effect.Effect<never>
declare const pollApprovals: Effect.Effect<never>

const meritCycleServer = Effect.scoped(Effect.gen(function*() {
  const cycleScope = yield* Effect.scope
  yield* Effect.scoped(Effect.gen(function*() {
    yield* Effect.forkIn(heartbeat, cycleScope) // owned by the outer scope
    yield* Effect.forkScoped(pollApprovals)      // owned by this inner scope
  }))
  // pollApprovals is already interrupted here; heartbeat runs until the outer scope closes.
}))
```

### When a forked fiber starts

**The four `Effect.fork*` operations schedule the fiber by default.** Publishing to a `PubSub` immediately after forking a subscriber can lose the first event. A queue can buffer a message before a taker starts; a broadcast needs the subscription in place. `{ startImmediately: true }` runs the child inline until it yields, suspends, or finishes. That proves registration only if it happened in that synchronous prefix. For asynchronous setup, complete a [Deferred](#deferred) on success **or failure** and wait for it; `Effect.yieldNow` is not a handshake. In contrast, `FiberHandle.run`, `FiberMap.run`, and `FiberSet.run` start immediately unless passed `{ startImmediately: false }`.

```ts
import { Effect, Fiber, Ref } from "effect"

const program = Effect.gen(function*() {
  const events = yield* Ref.make<ReadonlyArray<string>>([])
  const record = (event: string) => Ref.update(events, (all) => [...all, event])

  const lazyListener = yield* Effect.forkChild(record("listener registered"))
  yield* record("first approval published") // runs first: the child is only scheduled so far
  yield* Fiber.join(lazyListener)

  const eagerListener = yield* Effect.forkChild(record("eager listener registered"), {
    startImmediately: true
  })
  yield* record("second approval published") // runs after the eager child registered
  yield* Fiber.join(eagerListener)

  return yield* Ref.get(events)
})
// ["first approval published", "listener registered",
//  "eager listener registered", "second approval published"]
```

### Requesting cancellation versus awaiting cleanup

`Fiber.interrupt(fiber)` returns `void` only after the target finishes, including finalizers. Use `Fiber.await(fiber)` as well if cleanup defects matter. Interrupting a fiber that is merely **waiting** with `await` or `join` stops that wait; it does not cancel an independently owned target.

An uninterruptible region can keep running and recovering errors inside the mask. When interruptibility is restored, a pending interruption wins over an ordinary failure: outside recovery handlers are skipped and defects are retained. For signal-only cancellation `fiber.interruptUnsafe()` is the synchronous hook used by platform runners. The target still needs an owner that awaits it before releasing its dependencies.

## FiberHandle

`effect/FiberHandle` — stable

A scoped holder for *at most one* fiber. Setting a new fiber interrupts the previous one (unless `onlyIfMissing` is passed); closing the owning scope interrupts the current fiber automatically, and also waits for replaced fibers that are still running their interruption cleanup. "Latest wins." The structured-concurrency answer to the `let current; current?.cancel(); current = start()` pattern.

```ts
import { Effect, FiberHandle } from "effect"

// Recompute the merit-budget pool whenever a recommendation changes.
declare const recomputeBudget: Effect.Effect<void>

const makeBudgetRecomputer = Effect.gen(function*() {
  const handle = yield* FiberHandle.make<void>()

  // Each edit replaces the in-flight recompute — the older one is interrupted.
  const trigger = FiberHandle.run(handle, recomputeBudget)

  yield* trigger
  yield* trigger // first recompute cancelled, second takes over
}).pipe(Effect.scoped) // closing the scope interrupts whatever is running
```

**Reach for it when** one task should be current and re-triggering should cancel the old one. Replacement does not wait for old cleanup before starting new work; for strict non-overlap, await the previous fiber's termination first.

## FiberMap

`effect/FiberMap` — stable

A scoped map of fibers keyed by some value. Running work under a key requests interruption of the previous fiber without waiting for it to stop. `onlyIfMissing` skips the new work while that key is occupied; it does not remember completed jobs. Closing the scope interrupts and awaits remaining fibers, including replaced ones still running cleanup.

```ts
import { Effect, FiberMap } from "effect"

// Run one supervised review task per employee, keyed by employee id.
declare const runReview: (employeeId: string) => Effect.Effect<void>

const meritCycle = Effect.gen(function*() {
  const reviews = yield* FiberMap.make<string>()

  // One supervised fiber per employee.
  yield* FiberMap.run(reviews, "emp_142", runReview("emp_142"))
  yield* FiberMap.run(reviews, "emp_207", runReview("emp_207"))

  // Idempotent start: don't restart a review that's already running.
  yield* FiberMap.run(reviews, "emp_142", runReview("emp_142"), {
    onlyIfMissing: true
  })

  const inFlight = yield* FiberMap.size(reviews)
  return inFlight
}).pipe(Effect.scoped) // every review fiber is interrupted on shutdown
```

**Reach for it when** you have a dynamic population of keyed background fibers and want them all interrupted cleanly when the parent scope closes.

## FiberSet

`effect/FiberSet` — stable

A scoped, unkeyed bag of fibers. Added fibers remove themselves on completion; closing the scope interrupts and awaits the rest. **Tracking does not limit concurrency or propagate failures to the forker.** For a fixed batch use `Effect.forEach` with explicit concurrency if you want bounded work and failure propagation.

```ts
import { Effect, FiberSet } from "effect"

// Small, best-effort batch: one fiber per notification.
declare const notifyManager: (raise: unknown) => Effect.Effect<void>
declare const approvedRaises: ReadonlyArray<unknown>

const sendApprovals = Effect.gen(function*() {
  const fibers = yield* FiberSet.make<void>()

  for (const raise of approvedRaises) {
    yield* FiberSet.run(fibers, notifyManager(raise)) // fire-and-supervise
  }

  yield* FiberSet.awaitEmpty(fibers) // completion, not proof of successful delivery
}).pipe(Effect.scoped)
```

Stop intake before `awaitEmpty`: it returns when the open set is empty, not when future submissions are impossible. `FiberSet.join` instead reports the first tracked failure (interruptions ignored by default) or waits for closure. It does not cancel siblings, and an empty but open set does not complete `join` successfully.

Official guide: [Tracking Fibers](https://effect.website/docs/v4/observability/tracking-fibers) (uses `FiberSet.size` as a live "fibers in flight" gauge).

**Reach for it when** you spawn many independent throwaway fibers and want them tracked as a group — interrupted together on scope close, or awaited together with `awaitEmpty`.

## Supervisor

`effect/Supervisor` — experimental

An observer of fiber lifecycles. A `Supervisor` is a plain object with four synchronous hooks — `onStart(fiber, parent)`, `onBlock(fiber, blockedOn)`, `onUnblock(fiber)`, and `onEnd(fiber, exit)` — that the runtime calls for every fiber created where it is installed. It only observes: it cannot restart, interrupt, or reschedule anything. Typical uses are a test harness that reports fibers a test left running, or a diagnostic dump of what each fiber of a hung program is waiting on.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Deferred, Effect, Fiber, Supervisor } from "effect"

// Record which review fibers block on a Deferred, without changing the program.
const events: Array<string> = []
const recorder: Supervisor.Supervisor = {
  onStart: (fiber) => events.push(`start #${fiber.id}`),
  onBlock: (fiber, blockedOn) =>
    events.push(`#${fiber.id} waits on ${Deferred.isDeferred(blockedOn) ? "a Deferred" : "something external"}`),
  onUnblock: () => {},
  onEnd: (fiber, exit) => events.push(`end #${fiber.id}: ${exit._tag}`)
}

const reviewCycle = Effect.gen(function*() {
  const approved = yield* Deferred.make<number>()
  const planner = yield* Effect.forkChild(Deferred.await(approved))
  yield* Effect.yieldNow
  yield* Deferred.succeed(approved, 2_400_000)
  return yield* Fiber.join(planner)
})

// Observes the region's own fiber and everything it forks.
const observed = Effect.withSupervisor(reviewCycle, recorder)
```

**Where it is installed decides what it sees.** A fiber reads the Supervisor once, when it is created, and reports to it for its whole life.

| Install with | Observes |
| --- | --- |
| `Effect.withSupervisor(effect, supervisor)` | runs `effect` in a new child fiber, so that fiber and everything it forks — use it around `main` |
| `Supervisor.layer(supervisor)` | the root fibers of a built `ManagedRuntime` and what they fork; under `Layer.launch`, a platform `runMain`, or `Effect.provide` inside a fiber, only fibers forked after the layer is built |
| `Effect.provideService(Supervisor.Supervisor, supervisor)` | only fibers forked inside the region, and it *replaces* any Supervisor already in place; providing `undefined` opts the region's forks out |

`withSupervisor` and `layer` add to whatever Supervisor is in place (the existing one is called first), and `Supervisor.combine(outer, inner)` merges two explicitly; a Supervisor already in the combination is called only once.

**What a blocked fiber waits on.** `onBlock` receives the object behind the wait when only the program itself can complete it: the `Deferred`, `Queue`, `Latch`, `Semaphore`, `PartitionedSemaphore`, or `Pool`; the `PubSub` for a back-pressured publish and the `PubSub.Subscription` for a take; the awaited fiber, or an array of fibers for `Fiber.awaitAll` / `joinAll`; a `Set` of forked fibers for races and concurrent `forEach`; an array of the `TxRef`s a retrying transaction read; and `Effect.never` itself. It receives `undefined` when something outside the program may complete the wait — a promise, I/O, or a live-clock sleep. Narrow it with the guards `Deferred.isDeferred`, `Queue.isQueue`, `PubSub.isPubSub`, `PubSub.isSubscription`, `Latch.isLatch`, `Semaphore.isSemaphore`, `PartitionedSemaphore.isPartitionedSemaphore`, `Pool.isPool`, `Fiber.isFiber`, and `TxRef.isTxRef`. A custom primitive built on [`Effect.callback`](core-runtime-execution#1-creating-effects) labels its own waits with the `{ blockedOn }` option, and a `TestClock` sleep reports the `Latch` that `TestClock.stateUnsafe()` lists for that pending sleep.

- **Hooks run synchronously inside the runtime.** They may read the fiber (`id`, `getRef`, `pollUnsafe`) and update the Supervisor's own state, and must be cheap. They must not throw, and must not act on the runtime — no interrupting, completing a `Deferred`, offering to a `Queue`, forking, or running effects. Defer any action with `queueMicrotask`; a hook that throws or acts leaves the runtime in an unspecified state.
- **Order per fiber is fixed**: `onStart`, then `onBlock`/`onUnblock` pairs, then at most one `onEnd`. Across fibers, the only promises are that a child's `onStart` precedes its forker continuing and a fiber's `onEnd` precedes the wake-up of anyone waiting on it.
- **Hold fibers weakly in a long-lived Supervisor.** A fiber that never unblocks gets no further events, so a strong set of "live" fibers leaks; key per-fiber state with a `WeakMap` or `WeakRef`.

**Reach for it when** a test, diagnostic, or devtool needs to know which fibers exist and what each is blocked on. Lifetimes are still owned by [fork owners](#choosing-a-fork-by-its-owner) and [FiberSet](#fiberset)-style handles; a Supervisor never replaces them.

## FiberDiagnostics

`effect/FiberDiagnostics` — experimental

A ready-made [`Supervisor`](#supervisor) for finding stuck and leaked fibers. Create one with `FiberDiagnostics.make()` (or `makeUnsafe()` outside an Effect) and install it like any Supervisor, usually `Effect.withSupervisor(main, diagnostics)`. It then answers:

| Read | Returns |
| --- | --- |
| `snapshot` / `snapshotUnsafe` | Every live fiber in start order as a `FiberState`: `Running` (not waiting), `Blocked` (with the `blockedOn` primitive, as `onBlock` reports it), or `Pending` (waiting on I/O, a live timer, or a promise). Each carries the `fiber`, whose `id` matches its log entries and whose `context` holds `Effect.fn` frames, spans, and log annotations, and its observed `parent`. |
| `stats` / `statsUnsafe` | `started` and `changes` counters, plus live `running`, `blocked`, and `pending` counts |
| `watch(diagnostics, { quietFor, onStall })` | A scoped host timer, independent of Effect's clock, that calls `onStall(snapshot)` once per period with live fibers and no start, block, unblock, or end event |
| `settle` | Waits up to 10 scheduler turns for finishing fibers, returning early when none are left or all remaining fibers are `Blocked` and nothing changed — run it before checking what a test region left running |
| `unjoinedDefects(diagnostics, { except? })` | The last 100 causes of fibers that died with a defect while no observed fiber was joining or awaiting them; typed failures and interruptions never count |

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, FiberDiagnostics } from "effect"

declare const main: Effect.Effect<void>

export const program = Effect.gen(function*() {
  const diagnostics = yield* FiberDiagnostics.make()
  yield* FiberDiagnostics.watch(diagnostics, {
    quietFor: "30 seconds",
    onStall: (snapshot) => {
      for (const entry of snapshot) console.error(`#${entry.fiber.id} ${entry._tag}`)
    }
  })
  yield* Effect.withSupervisor(main, diagnostics)
}).pipe(Effect.scoped)
```

A quiet period is a lead, not proof of a deadlock: a `Running` fiber may be computing, a `Pending` one may still get its I/O, and a `Blocked` one may still be woken by a callback or, under `TestClock`, by advancing the clock. It keeps every live fiber until that fiber ends, so a fiber blocked forever stays in every snapshot. A join that happens after the fiber already died does not block and is not seen, so that defect is still listed.

## Runtime

`effect/Runtime` — stable

Process-lifecycle helpers: `makeRunMain` (used by platform packages to build `runMain`), `Teardown` / `defaultTeardown` (turn an `Exit` into a process exit code), error markers for custom exit codes, and the `InterruptExitCode` annotation for interruptions that end the program on purpose. Application code almost never imports this directly — use `NodeRuntime.runMain` / `BunRuntime.runMain`, which are built on `makeRunMain`. Touch it only to customize how completion maps to an exit code.

```ts
import { Effect, Exit, Runtime } from "effect"

// A custom teardown for the nightly payroll job: log the outcome, then
// choose an exit code so the cron wrapper knows whether the run succeeded.
const teardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit)) {
    onExit(0)
  } else {
    console.error("payroll run failed:", exit.cause)
    onExit(1)
  }
}

declare const nightlyPayroll: Effect.Effect<void>
// Platform runMain accepts a `teardown` override:
// NodeRuntime.runMain(nightlyPayroll, { teardown })
```

**What `runMain` does by default.** It forks the program as the root fiber and tries to keep the process alive with an interval until that fiber finishes. A bare `runFork` waiting on a `Deferred` need not keep Node alive. On Node and Bun the runner interrupts the root on `SIGINT` or `SIGTERM`, waits for finalizers, and uses `Runtime.defaultTeardown` to choose an exit code:

| Outcome | Exit code | Logged? |
| --- | --- | --- |
| Success | `0` | no |
| Interrupt-only `Cause` (a signal arrived, nothing else failed) | `130` | no |
| Interrupt-only `Cause` in which **every** interruption carries a `Runtime.InterruptExitCode` annotation | the largest annotated code | no |
| Any other failure | the squashed error's `[Runtime.errorExitCode]` when it is a number, otherwise `1` | yes, with `Effect.logError` — unless `{ disableErrorReporting: true }` is passed or the error carries `[Runtime.errorReported] = false` |

**Ending the program on purpose by interruption.** A component that finishes the program by interrupting the main fiber — a stdio server whose input closed, say — would otherwise report `130`, the code for an external signal. `Runtime.InterruptExitCode` is a `Context.Service` key whose value is the exit code; attach it to the interruption itself with `Fiber.interruptAs(fiber, fiberId, annotations)`. `defaultTeardown` reads it from the final `Cause`, not from the running effect's services, so `Effect.provideService(Runtime.InterruptExitCode, 0)` does nothing. One unannotated interruption (a real `SIGINT` or `SIGTERM` arriving at the same time) keeps the exit code at `130`, and a cause that also holds a failure or defect uses the failure path. The RPC and MCP stdio servers exit with `0` this way once stdin closes and pending responses drain.

```ts
import { Context, Fiber, Runtime } from "effect"

// The payroll import's input stream ended: stop the main fiber and exit 0, not 130.
const finishImport = (main: Fiber.Fiber<void>) =>
  Fiber.interruptAs(main, undefined, Context.make(Runtime.InterruptExitCode, 0))
```

The two markers let a domain error choose its own exit code and avoid double logging without a custom `teardown`:

```ts
import { Data, Effect, Runtime } from "effect"

class CompConfigInvalid extends Data.TaggedError("CompConfigInvalid")<{ readonly key: string }> {
  // `override`: Effect augments the global `Error` interface with both optional markers.
  override readonly [Runtime.errorExitCode] = 78    // the process exits with 78 instead of 1
  override readonly [Runtime.errorReported] = false // already reported by the loader; skip runMain's log
}

const main = Effect.fail(new CompConfigInvalid({ key: "MERIT_BUDGET" }))
// NodeRuntime.runMain(main)
```

The entry-point recipe is [Recipe: A Graceful Node Entrypoint](../recipes/graceful-entrypoint-and-shutdown). Official guide: [Platform Runtime](https://effect.website/docs/v4/platform/runtime) (it describes exit codes as only `0` and `1` and names only `SIGINT`; the runtime also uses `130` for interruption-only failures and listens for `SIGTERM` as well as `SIGINT`).

**Reach for it when** writing a platform adapter or needing bespoke exit-code logic for a process entry point. For ordinary apps, use `NodeRuntime.runMain`.

## Scope

`effect/Scope` — stable

A lifetime boundary. A `Scope` collects finalizers; closing it runs them (sequentially or in parallel) with the `Exit` that ended the work. The machinery underneath `acquireRelease`, `Effect.scoped`, and every `Layer`. Most of the time you never name a scope — `Effect.scoped` opens one, runs your effect, and closes it, discharging the `Scope` requirement. Manipulate scopes directly only when a resource must outlive the expression that created it.

```ts
import { Effect, Scope } from "effect"

declare const acquireHrisConn: Effect.Effect<{ close: () => void }, never, Scope.Scope>

// Open a scope by hand when the connection must outlive a single expression —
// e.g. it's reused across loading employees, bands, and writing raises.
const manual = Effect.gen(function*() {
  const scope = yield* Scope.make()

  // `Scope.use` supplies this scope, runs all work that may use the connection,
  // and closes the scope with the work's actual Exit. Do not return the scoped
  // connection: it is finalized before `Scope.use` completes.
  return yield* Scope.use(
    Effect.gen(function*() {
      const conn = yield* acquireHrisConn
      // ...use `conn` across loading employees, bands, and writing raises...
      return "review batch complete"
    }),
    scope
  )
})
```

> **Tip:** Prefer the high-level path: `Effect.acquireRelease` to register cleanup, `Effect.scoped` to bound it, and `Layer` when a resource should live for the whole app. Hand-managed `Scope.make` / `close` is for the rare case where a resource's lifetime doesn't align with any single effect.

**Finalizer order and what finalizers see.**

- **A scope runs its finalizers in reverse registration order** (the default `"sequential"` strategy), which is what makes "open the pool, then open a cursor on it" tear down safely: the cursor closes while the pool is still alive. Every finalizer runs even if an earlier one fails. `Scope.make("parallel")` runs them concurrently instead.
- **Finalizers see the scope's exit.** `Effect.addFinalizer((exit) => ...)`, `Scope.addFinalizerExit(scope, (exit) => ...)`, and `Effect.acquireRelease(acquire, (resource, exit) => ...)` see how the **owner** closed. A request failure does not close a shared pool, and `Scope.close(scope, Exit.void)` reports success even if earlier work failed. Use `Scope.use` to forward the work's actual exit. `Effect.addFinalizer` and `acquireRelease` also capture the registering context for cleanup.
- **Acquisition and registration are masked by default.** Only a successful acquisition registers a release. `{ interruptible: true }` on `Effect.acquireRelease` restores the surrounding interruptibility during acquisition, not registration. Use it only when an interrupted acquisition cleans up its own partial work. Abandoning a Promise that may later resolve to an open connection is not safe cancellation.
- **`Scope` in `R` is an unpaid debt.** Until `Effect.scoped`, a Layer build, `Scope.use`, or `Scope.provide` discharges it, the resource has no owner — see the chooser in [section 6 of Core Runtime & Execution](core-runtime-execution#6-interruption-resource-safety).

**Interleaved lifetimes.** For a shorter lifetime inside an existing scope, use `Scope.fork(parent)`. Early close unregisters the child; otherwise the parent closes it. `Scope.provide(scope)` attaches work's resources to that scope **without** closing it. Closing runs finalizers and interrupts fibers forked into that scope, not arbitrary holders of its resources. Registering a finalizer on an already closed scope runs it immediately.

**Closing once is not the same as waiting together.** `Scope.close` masks interruption and marks the scope closed before running finalizers. A second close returns immediately, even while the first is still cleaning up. If multiple callers must await shutdown, share one completion signal or Promise.

```ts
import { Effect, Exit, Scope } from "effect"

declare const openStagingTable: Effect.Effect<void, never, Scope.Scope>
declare const openLedgerConnection: Effect.Effect<void, never, Scope.Scope>
declare const loadIntoStaging: Effect.Effect<void, "StagingRejected">
declare const postToLedger: Effect.Effect<void, "LedgerDown">

const payrollImport = Effect.gen(function*() {
  const parent = yield* Effect.scope
  const staging = yield* Scope.fork(parent)
  const ledger = yield* Scope.fork(parent)
  yield* openStagingTable.pipe(Scope.provide(staging))    // attaches to `staging` without closing it
  yield* openLedgerConnection.pipe(Scope.provide(ledger))
  yield* loadIntoStaging
  yield* Scope.close(staging, Exit.void)                  // staging is released now...
  yield* postToLedger                                      // ...while the ledger connection stays open
}).pipe(Effect.scoped)
```

Official guide: [Scope](https://effect.website/docs/v4/resource-management/scope).

**Reach for it when** a resource must live longer than the expression that creates it, or when implementing a primitive that controls finalization order directly.

## Scheduler

`effect/Scheduler` — stable

Decides *when* queued fiber work runs on the JavaScript thread, and when a long-running fiber should yield. The default is a `MixedScheduler` in `"async"` mode, installed as a `Context.Reference` so it can be swapped: it batches queued tasks by priority (FIFO within a priority) and dispatches each batch with `setImmediate`. Where `setImmediate` does not exist — browsers — it uses `scheduler.postTask` when available, then a `MessageChannel` in pages and dedicated workers (Safari and other WebKit browsers), both of which avoid the 4 ms clamp browsers apply to nested `setTimeout(0)` calls, and `setTimeout(0)` otherwise. It falls back to a Promise microtask when setting that timer throws — Cloudflare Workers forbid timers in global scope — so an effect run at module load can still yield. `new MixedScheduler("sync")` dispatches through microtasks. Effect's fibers are cooperative — they run in bursts and periodically yield to keep the event loop responsive. Two useful knobs: `Scheduler.MaxOpsBeforeYield` (operations before yielding, default 2048) and `PreventSchedulerYield` (disable yielding for controlled workloads).

```ts
import { Effect, Scheduler } from "effect"

// A hot, latency-insensitive pass: value every equity grant in the ledger.
declare const valueAllGrants: Effect.Effect<void>

// Try fewer automatic yields; measure both throughput and other fibers' latency.
const tuned = valueAllGrants.pipe(
  Effect.provideService(Scheduler.MaxOpsBeforeYield, 8192)
)
```

> **Note:** The scheduler counts Effect operations, not time inside a JavaScript call. A long loop inside one `Effect.sync` still blocks other fibers, timers, and cancellation. Split it into chunks and yield between them, or move CPU work to a worker.

**Reach for it when** tuning throughput-vs-fairness for a heavy workload, or needing deterministic task ordering in a test. Otherwise the default scheduler is correct.

## Clock

`effect/Clock` — stable

The service that owns "what time is it" and "sleep." `Clock.currentTimeMillis` and `currentTimeNanos` read the time as effects; `Effect.sleep` goes through the clock too. Installed as a `Context.Reference` — always available and always replaceable. Time is a dependency, not a global: read it through the clock so tests can install a virtual one and fast-forward to any point without real waiting.

```ts
import { Clock, Effect } from "effect"

// Time as an effect — substitutable in tests, never a hidden global.
const stampReviewOpened = Effect.gen(function*() {
  const now = yield* Clock.currentTimeMillis
  return { event: "merit-cycle-opened", at: now }
})

// `clockWith` hands you the current clock (including a test override) —
// e.g. how long is left before the review-cycle deadline.
const timeUntilDeadline = (deadline: number) =>
  Clock.clockWith((clock) =>
    Effect.sync(() => deadline - clock.currentTimeMillisUnsafe())
  )
```

> **Warning:** `Date.now()` and `new Date()` bypass `TestClock`. Read current time through `Clock` (or `DateTime` for calendar math). Constructing `new Date(timestamp)` from a supplied instant is fine.

Wall-clock readings (`currentTimeMillis` / `currentTimeNanos`) may jump when the operating system corrects its clock; elapsed-time measurement uses the separate monotonic clock. A custom `Clock.Clock` implementation must therefore provide both `monotonicTimeNanosUnsafe()` and `monotonicTimeNanos`, with an arbitrary but consistently increasing origin.

**Reach for it when** any logic depends on current time, durations, or delays — so you can drive it with a virtual clock under test.

## Deferred

`effect/Deferred` — stable

A one-shot, write-once coordination cell. A `Deferred<A, E>` starts empty, can be completed *exactly once* (with a success, failure, defect, or interruption), and lets any number of fibers `await` the result. Awaiting suspends the fiber without blocking a thread; every waiter sees the same outcome. A `Promise` completed by hand, but Effect-native: typed error channel, interruptible await, runtime-integrated.

```ts
import { Deferred, Effect } from "effect"

const program = Effect.gen(function*() {
  // The approved merit budget, published once HRBP signs off.
  const approvedBudget = yield* Deferred.make<number>()

  // Producer completes the cell exactly once.
  yield* Effect.forkChild(
    Effect.gen(function*() {
      yield* Effect.sleep("100 millis")
      yield* Deferred.succeed(approvedBudget, 2_400_000)
    })
  )

  // Every per-manager planner awaits the same approved figure.
  const budget = yield* Deferred.await(approvedBudget)
  return budget
})
```

> **Tip:** `Deferred.into(effect, d)` runs the producer with the surrounding interruptibility restored, then publishes its full `Exit` under a mask. If an interruptible producer is cancelled while running, its waiters receive interruption rather than hanging.

**Every completion function returns `Effect<boolean>`: `true` only for the call that actually completed the cell.** That boolean is how competing producers learn who won; ignoring it hides lost writes. A `Deferred` is a handle, not an effect — read it with `Deferred.await`, or check it without suspending via `Deferred.isDone(d)` and `Deferred.poll(d)` (an effect yielding `Option<Effect<A, E>>`).

| Complete with | Function |
| --- | --- |
| a value | `Deferred.succeed(d, value)`, `Deferred.sync(d, () => value)` |
| a typed failure | `Deferred.fail(d, error)`, `Deferred.failSync(d, () => error)` |
| a defect, a full cause, or interruption | `Deferred.die(d, defect)`, `Deferred.failCause(d, cause)`, `Deferred.interrupt(d)` |
| an already computed `Exit` | `Deferred.done(d, exit)` |
| one producer's stored outcome — every waiter replays that `Exit` | `Deferred.complete(d, effect)` skips execution if already complete; `Deferred.into(effect, d)` still runs the producer |
| the effect **itself** — not memoized, each waiter runs it again | `Deferred.completeWith(d, effect)`; a sharp edge for side-effecting effects |

**One winning write is not one execution.** Two producers can both start `Deferred.complete` while the cell is empty. Only one stores its result. Elect one producer before starting expensive work, or use `Effect.cached` for shared evaluation.

**Gates are per lifecycle generation, and must complete on every outcome.** A `Deferred` cannot be reopened, so anything restartable — a scheduler generation, a reconnecting client, a readiness signal — mints a fresh one per generation; reusing a completed gate lets the next generation sail through on stale readiness. When a generation ends, *fail* its gate so anyone still waiting on it is woken rather than left hanging, and use `Deferred.fail` for "startup failed" so waiters fail fast rather than time out. A late completion from a retired producer is then detectably ignored (`false`) rather than overwriting state. When the same gate really must reopen, use a [Latch](#latch).

```ts
import { Deferred, Effect, Ref, Schema } from "effect"

class HrisSyncRetired extends Schema.TaggedError<HrisSyncRetired>()("HrisSyncRetired", {
  generation: Schema.Int
}) {}

interface SyncGeneration {
  readonly generation: number
  readonly ready: Deferred.Deferred<void, HrisSyncRetired>
}

// Start the next sync generation: fresh gate, and the retired gate fails its waiters.
const rollOver = Effect.fn("rollOver")(function*(current: Ref.Ref<SyncGeneration>) {
  const ready = yield* Deferred.make<void, HrisSyncRetired>()
  const previous = yield* Ref.getAndUpdate(current, (g) => ({ generation: g.generation + 1, ready }))
  const released = yield* Deferred.fail(previous.ready, new HrisSyncRetired({ generation: previous.generation }))
  // `released` is false when the previous generation had already become ready or failed.
  return { released, ready }
}, Effect.uninterruptible) // do not strand old waiters between swapping and retiring
```

Official guide: [Deferred](https://effect.website/docs/v4/concurrency/deferred) (its intro calls a `Deferred` a subtype of `Effect`; it is not yieldable, and `Deferred.poll` returns an `Effect<Option<Effect<A, E>>>` — `None` while unresolved, `Some` wrapping the completed effect once it is).

**Reach for it when** one fiber must signal a single value or completion to others — bridging callbacks, gating on an approved result, or building single-flight/memoization.

## Latch

`effect/Latch` — stable

A *reusable* open/closed gate. While a `Latch` is closed, `await` (and `whenOpen`) suspend; `open` releases current and future waiters; `release` frees only current waiters; `close` makes future waiters suspend again. Where `Deferred` is one-shot, a `Latch` resets — open it, close it, open it again.

`Latch.isOpen(latch)` (or the instance's `.isOpen()`) is a synchronous, non-mutating status check; use it for observation, never as a substitute for `await` when correctness depends on the gate remaining open. `Latch.isLatch(u)` narrows an unknown value, for example the object a [Supervisor](#supervisor) reports a fiber blocked on.

```ts
import { Effect, Fiber, Latch } from "effect"

const program = Effect.gen(function*() {
  // Start closed: every manager's planner waits at the gate until kickoff.
  const cycleGate = yield* Latch.make(false)

  const planner = yield* Effect.forkChild(
    Effect.gen(function*() {
      yield* cycleGate.await // suspends until the cycle opens
      yield* Effect.log("planner unlocked — entering recommendations")
    })
  )

  yield* Latch.open(cycleGate) // open the merit cycle to everyone
  yield* Fiber.join(planner)   // opening a gate does not wait for the work it releases

  // `whenOpen` gates an arbitrary effect behind the latch.
  yield* Latch.whenOpen(cycleGate, Effect.log("accepting recommendations"))
})
```

Official guide: [Latch](https://effect.website/docs/v4/concurrency/latch) (a gate releases everyone at once; a `Semaphore` admits a bounded number at a time).

**Reach for it when** you need a gate that opens and closes repeatedly. For a one-time signal, use `Deferred` instead.

## ManagedRuntime

`effect/ManagedRuntime` — stable

A reusable runtime built once from a `Layer`. Constructs services lazily on first use, caches them, and exposes plain `runPromise` / `runSync` / `runFork` methods so non-Effect code can execute effects with full dependency injection. Call `dispose()` to release everything the layer acquired. The bridge for embedding Effect inside a world that isn't Effect — Express handlers, React event callbacks, test harnesses, CLI commands. Pay the layer-construction cost once, then call `runtime.runPromise(effect)` repeatedly.

```ts
import { Context, Effect, Layer, ManagedRuntime } from "effect"

// The compensation engine, exposed as a service.
class CompService extends Context.Service<CompService, {
  readonly recommendRaise: (employeeId: string) => Effect.Effect<number>
}>()("app/CompService") {
  static readonly layer = Layer.succeed(this)({
    recommendRaise: (employeeId) => Effect.succeed(employeeId === "emp_142" ? 8_500 : 0)
  })
}

// Build services once; reuse the runtime across many web requests.
const runtime = ManagedRuntime.make(CompService.layer)

// Non-Effect code (e.g. an HTTP handler) can now run effects directly:
async function handler(employeeId: string) {
  return await runtime.runPromise(
    Effect.flatMap(CompService, (comp) => comp.recommendRaise(employeeId))
  )
}

// On shutdown, release the layer's resources (HRIS pool, ledger client, ...).
async function shutdown() {
  await runtime.dispose()
}
```

`ManagedRuntime` also implements `Symbol.asyncDispose`, so TypeScript's `await using runtime = ManagedRuntime.make(layer)` releases the runtime automatically at block exit. Use either that protocol or `dispose()`—never leave a long-lived runtime's layer scope open.

> **Note:** Don't use `ManagedRuntime` when the whole app *is* Effect — use `Layer.launch` + `NodeRuntime.runMain` there. `ManagedRuntime` is for seams where Effect meets imperative or framework-driven code that calls in repeatedly.

**A `ManagedRuntime` is a lifetime-bearing bridge, so every callback follows the same protocol.**

- **Forward the host's cancellation.** Every run method except `runSync` / `runSyncExit` takes `RunOptions`; pass the request's `AbortSignal` as `{ signal }` and an aborted request interrupts the fiber, which in turn aborts the signal handed to your Promise adapters ([section 8 of Core Runtime & Execution](core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks)). Check `signal.aborted` yourself first: the runner consults the signal only after the fiber's first synchronous run.
- **Decide how outcomes cross the boundary.** `runPromise` rejects with the squashed cause; use `runPromiseExit` when the host must tell a typed failure from a defect from a cancellation. Treat only an interruption-only `Cause` as ordinary cancellation: an interrupted run can also contain cleanup defects, which must not be hidden.
- **Stop admitting work before you dispose.** Allow a grace period if requests should finish normally. From the host, `dispose()` interrupts and awaits active managed runs and their cleanup **before** closing the Layer scope. It does not track unrelated root fibers or wait for an SDK that ignores cancellation. Disposal runs uninterruptibly. Overlapping host calls wait for it; a later call releases nothing twice. New runs die with `ManagedRuntime disposed`.
- **Keep disposal in the host.** `runtime.disposeEffect` exposes the operation as an Effect. To avoid deadlock, a disposing fiber and its ancestors do not await themselves, and reentrant calls from managed fibers or disposal finalizers do not wait on the disposal already in progress. Do not keep using a service after initiating shutdown.
- **The first run triggers a shared build fiber.** Cancelling the first request stops its wait, not construction. A failed build is cached: later runs return the same failure without rebuilding, so retry transient failures inside the Layer, or dispose the runtime and make a new one. Hosts that want to fail at boot warm the runtime with `await runtime.context()` (or one `runPromise(Effect.void)`).

```ts
import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect"

declare const AppLayer: Layer.Layer<never>
declare const handleRaiseRequest: (body: unknown) => Effect.Effect<{ readonly raise: number }, "BandViolation">

const runtime = ManagedRuntime.make(AppLayer)
let draining = false

export const onRequest = async (body: unknown, signal: AbortSignal) => {
  if (draining) return { status: 503 as const }
  if (signal.aborted) return { status: 499 as const }
  const exit = await runtime.runPromiseExit(handleRaiseRequest(body), { signal })
  if (Exit.isSuccess(exit)) return { status: 200 as const, body: exit.value }
  if (Cause.hasInterruptsOnly(exit.cause)) return { status: signal.aborted ? 499 : 503 }
  return { status: Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause) ? (500 as const) : (422 as const) }
}

export const onShutdown = async () => {
  draining = true
  await runtime.dispose() // policy here: interrupt immediately, no grace period
}
```

The complete host-side walk-through — request signal to adapter abort, with its tests — is [Recipe: Request Cancellation Through a Host](../recipes/request-cancellation-through-a-host); the embedding recipe is [Recipe: ManagedRuntime at an Imperative Boundary](../recipes/managed-runtime-integration); readiness, draining, and shutdown ordering are in [Owning Lifetimes — Startup, Readiness, and Shutdown](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown). When the host already holds a `Context<R>`, the lighter `Effect.run*With(context)` runners in [section 11 of Core Runtime & Execution](core-runtime-execution#11-running-effects-at-an-owned-edge) avoid a managed runtime altogether.

Official guide: [Runtime](https://effect.website/docs/v4/runtime).

**Reach for it when** embedding Effect into a non-Effect host — framework callbacks, library glue, incremental adoption — and a long-lived, dependency-injected runtime is needed to run effects on demand.

## Pull

`effect/Pull` — stable

The low-level primitive powering streams and channels. A `Pull<A, E, Done, R>` is an `Effect` that, when evaluated, either: produces a value `A`, fails with an ordinary error `E`, or signals end-of-input via `Cause.Done<Done>` in the error channel. Repeatedly evaluating a `Pull` is how a `Stream` is consumed under the hood. Normal completion is encoded as a special failure (`Cause.Done`) so a single effect expresses "here's a chunk," "I errored," and "I'm finished" — carrying a leftover value at the end if needed. The module provides `catchDone`, `filterDone`, `matchEffect` to distinguish these cases.

```ts
import { Cause, Effect, Pull } from "effect"

// Pulling the next page of an employee export out of the HRIS.
declare const nextEmployeePage: Pull.Pull<ReadonlyArray<{ id: string }>, Error>

// Distinguish "more rows", "real error", and "done" in one match.
// onFailure receives the remaining Cause, onDone receives the leftover.
const step = Pull.matchEffect(nextEmployeePage, {
  onSuccess: (page) => Effect.succeed(`loaded ${page.length} employees`),
  onFailure: (cause) => Effect.succeed(`hris error: ${Cause.pretty(cause)}`),
  onDone: () => Effect.succeed("employee export complete")
})
```

The user-facing entry point is `Stream.toPull(stream)`. Keep **both** obtaining the pull and the loop evaluating it inside the same `Effect.scoped`; returning a pull from a closed scope can leave it reading a released resource. Each successful evaluation yields the next non-empty array. `Pull.filterDone` accepts `Cause.Done` alone or alongside interruptions as completion. If a failure or defect accompanies it, only the done markers are removed and the remaining cause is reported. Official guide: [Stream Operations](https://effect.website/docs/v4/stream/operations).

> **Note:** This is plumbing. Work with `Stream`, `Channel`, and `Sink` day to day; drop to `Pull` only when writing a custom stream source or low-level operator and need direct control over the produce/fail/done protocol.

**Reach for it when** implementing a custom `Stream` or `Channel` primitive and needing direct control over the element-by-element pull protocol, including the end-of-input signal. For everyday data flow, stay in `Stream`.

## Version

`effect/Version` — unstable

The `effect` package version string reported in OTLP resources, telemetry headers, and span scopes. Added in 4.0.2.

```ts twoslash
import * as Version from "effect/Version"

// Read the version Effect reports in telemetry.
const v: string = Version.getCurrentVersion() // installed package version

// Override it — useful in a monorepo where the installed version
// should differ from the one surfaced in traces and OTLP resources.
Version.setCurrentVersion("custom-build")
console.log(Version.getCurrentVersion()) // "custom-build"
```

> **Note:** `setCurrentVersion` mutates only this copy of the module. Telemetry layers built before the call retain the version they read at construction time.

**Reach for it when** you need to read or pin the version that Effect reports in OTLP resources and span attributes.

> **Tip:** Effects are descriptions; **fibers** run them; **scopes** decide how long resources live; **exits** and **causes** capture how things ended. Coordinate fibers with **Deferred** (one-time signal) and **Latch** (repeatable gate); supervise dynamic fibers with **FiberHandle/Map/Set**; read time through the **Clock**; bridge to the outside world with **ManagedRuntime**. Wrap foreign code with the constructor that matches its failure convention and forward the **AbortSignal**; give every fiber and resource a named **owner**; call runners only at **owned edges**. Everything else in this handbook builds on these pieces.
