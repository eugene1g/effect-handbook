# Owning Lifetimes — Startup, Readiness, and Shutdown

Every service is three programs: the one that starts it, the one that serves, and the one that stops it. Only the middle one is usually written on purpose. This guide follows one HR-platform service — a raise-approval worker with a payroll database pool, a telemetry exporter, and an intake loop — and makes the other two explicit: who owns each thing, in what order it comes up, what "ready" means, and what a single shutdown looks like on every host.

Use [Core Runtime & Execution](../foundations/core-runtime-execution) for the definitive treatment of runners, fork ownership, `Scope`, and `AbortSignal` mechanics; [Services, Context & Layers](../foundations/services-context-layers) for Layer composition; [Platform & Runtime Hosts](../interfaces/platform-runtime-hosts) for what each host guarantees; and [Testing & Dev Tooling](../tooling/testing-dev-tooling) for `TestClock`. This page is the policy that sits on top of them.

## Three questions for anything that runs

Effect's boundary rule is "keep it explicit inside, collapse it at an edge that owns the decision". Lifetimes are the second recurring shape, and one reading habit covers `Scope` in `R`, the fork variants, Layer sharing, and queue termination alike. For every resource, fiber, and runtime, ask:

1. **Who closes it?** Name the parent fiber, scope, or host shutdown hook. "The process, eventually" is not an owner.
2. **What bounds it?** A capacity when it fans out, a deadline when it waits.
3. **What runs when it loses?** Interruption, a failed sibling, a closed scope — the cleanup path, not the happy path.

A missing answer is a design defect, not a detail to fill in later.

## Write the ownership ledger first

Before any lifecycle code, list every long-lived thing. These are example **production targets**. The runnable simulation below shortens the drain and replaces external resources with log lines.

| Thing | Acquired by | Lifetime | Owner scope | Release, and its bound | Proof after release |
| --- | --- | --- | --- | --- | --- |
| Telemetry exporter | `Telemetry.layer` | application | root Layer scope | flush final batch, 3 s | last batch visible downstream |
| Payroll DB pool | `PayrollDb.layer` | application | root Layer scope | `pool.end()`, 5 s, then logged and ignored | a new query is rejected |
| Intake loop fiber | `ApprovalConsumer` via `forkScoped` | application | that Layer's scope | interrupt and await | no job taken after intake stops |
| Admitted approval jobs | intake loop via `FiberSet.run` | request | the consumer's `FiberSet` | drained 10 s, survivors interrupted | `FiberSet.size` is 0 |
| Export temp file | `makeTempFileScoped` | operation | `Effect.scoped` around the export | deleted on scope close | path does not exist |
| `payroll-cli` child process | `spawner.spawn` | operation | scope around the spawn | `SIGTERM`, `forceKillAfter` 2 s | process group gone |
| Readiness flag | `Readiness` Layer | application | root scope, acquired last | flipped to `"draining"` first | probe answers "not ready" |

Four lifetimes cover almost everything: **operation** (a temp file, a transaction, a subprocess), **request or session** (a subscription, an upload, an admitted job), **application instance** (a pool, a listener, an exporter), and **foreign host instance** (a plugin's `ManagedRuntime`). Choose the narrowest one that is still valid:

- **Do not request-scope something expensive and shareable.** A pool per request is a connection storm. It belongs to the application instance.
- **Do not application-scope request identity.** A shared Layer that captures one request's principal can use it on the next request. Supply identity per request instead.
- **A Layer describes construction; it does not prove the right scope exists.** A Layer provided inside a request handler, and not already built by the enclosing graph, is acquired and released once per request. Where it is provided decides its lifetime.
- **Work that must outlive its request is transferred, never detached.** Hand it to a named, Layer-owned supervisor with a capacity and a shutdown path (shown [below](#bridge-into-a-host-that-is-not-effect)). `forkDetach` "so it survives interruption" produces a fiber that nothing closes, bounds, or observes.

### `Scope` left in `R` means nobody owns it yet

`Effect.acquireRelease` does not pick an owner — it adds `Scope` to the requirements, and the type stays honest until someone discharges it. Each discharge *is* a lifetime decision:

> **Example status — Contextual:** `openPool` and `runPayroll` stand for application code.

```ts
import { Context, Effect, Exit, Layer, Scope } from "effect"

interface Pool {
  readonly close: Effect.Effect<void>
}
declare const openPool: Effect.Effect<Pool>
declare const runPayroll: (pool: Pool) => Effect.Effect<number>

// Unowned: the requirement says an owner is still missing.
const pool: Effect.Effect<Pool, never, Scope.Scope> = Effect.acquireRelease(openPool, (p) => p.close)

// Owner = this operation. The pool closes when the payroll run ends, however it ends.
const oneRun: Effect.Effect<number> = Effect.scoped(Effect.flatMap(pool, runPayroll))

// Owner = the application instance. Layer.effect takes the Scope; the pool lives as long as the graph.
class PayrollPool extends Context.Service<PayrollPool, Pool>()("app/PayrollPool") {
  static layer: Layer.Layer<PayrollPool> = Layer.effect(PayrollPool, pool)
}

// A session may end early, but cannot outlive its enclosing scope.
const session = Effect.gen(function*() {
  const scope = yield* Scope.fork(yield* Effect.scope)
  const sessionPool = yield* Scope.provide(pool, scope)
  return { sessionPool, end: Scope.close(scope, Exit.void) }
})
```

Keep the session's users inside the parent lifetime. `end` reports successful closure; use `Scope.use` if the session is one operation whose own exit should reach finalizers. A bare `Scope.make()` has no parent: if interrupted between opening the pool and returning `end`, nobody would close it.

## Startup is a transaction

A service that is half up is worse than one that is down: it holds connections, passes liveness, and serves errors. Treat startup as all-or-nothing, in this order: stay closed to traffic → acquire in dependency order → probe through the assembled graph → install intake → publish ready last.

**Dependencies build first.** If a later probe fails under `Layer.launch`, the scope closes and releases registered resources before the failure escapes (second test [below](#test-the-lifetime-not-just-the-behavior)). That unwinds allocations, not external writes. A cleanup defect can change the final cause. Shared resources stay live for other owners; concurrent branches have no mutual release order.

If interruption reaches startup before the readiness step, the program skips that step. `Effect.acquireRelease` masks interruption during acquisition and release registration by default. A connection attempt that never returns can therefore stall shutdown. Give the driver its own deadline; don't simply abandon a Promise that could later resolve to a live pool.

> **Example status — Contextual:** `createPool` stands for a driver.

```ts
import { Context, Data, Effect, Layer } from "effect"

class PayrollDbUnreachable extends Data.TaggedError("PayrollDbUnreachable")<{
  readonly cause: unknown
}> {}

interface DriverPool {
  readonly query: (sql: string) => Promise<unknown>
  readonly end: () => Promise<void>
}
declare const createPool: (url: string) => DriverPool

class PayrollDb extends Context.Service<PayrollDb, DriverPool>()("app/PayrollDb") {
  static layer = (url: string) =>
    Layer.effect(
      PayrollDb,
      Effect.gen(function*() {
        const pool = yield* Effect.acquireRelease(
          Effect.sync(() => createPool(url)),
          // No typed failure may escape: log rejection or timeout, then continue.
          (pool) =>
            Effect.tryPromise(() => pool.end()).pipe(
              Effect.timeout("5 seconds"),
              Effect.ignore({ log: true })
            )
        )
        // Probe THROUGH what was just built. Failing here closes the pool and fails the whole graph,
        // before any listener or consumer exists.
        yield* Effect.tryPromise({
          try: () => pool.query("select 1"),
          catch: (cause) => new PayrollDbUnreachable({ cause })
        })
        return pool
      })
    )
}
```

Here `createPool` is assumed synchronous and infallible; a throw would be a defect. Configure a query deadline in the driver. `Effect.timeout` bounds the wait for `end()`, not the life of its underlying Promise: this API accepts no abort signal. `timeoutOption` would turn a timeout into a successful `None`, so `ignore({ log: true })` would miss it.

**One `acquireRelease` per allocation.** The release is attached when `acquire` *succeeds*. An acquire effect that opens a pool and then a lock, and fails on the lock, leaves a pool with no finalizer. Split it in two (the earlier one unwinds when the later one fails) or make the acquire roll back its own partial work. The same rule applies inside a `Layer.effect` body.

## Liveness, readiness, and draining are different questions

| Probe | The question | Answer comes from | May it check dependencies? | Cost of a wrong answer |
| --- | --- | --- | --- | --- |
| Liveness | Should this process be **restarted**? | The event loop answers at all | No — a database blip would restart the whole fleet at once | Restart loops, or a wedged process kept alive |
| Readiness | Should traffic be **routed** here? | `phase === "ready"` | Only indirectly: startup already probed them | Requests sent to a process that cannot serve |
| Draining | Is it finishing, and should it be left alone? | `phase === "draining"` — not ready, still live | No | New work admitted during shutdown, or a drain cut short by a restart |

Model the phase as one value with **exactly two writers**, and make those writers a Layer that is acquired last and released first:

- It becomes `"ready"` only after every dependency, probe, and intake Layer below it has succeeded.
- It becomes `"draining"` before anything else starts to close, so a load balancer stops routing while the listener still answers.
- There is no `"stopped"` value to store: once the root scope has closed, the only reader left is the host, and what it reads is the `Exit`.

Changing a flag does not stop traffic. Have intake reject new requests while not ready, and budget for the load balancer's deregistration interval before closing the listener. A startup flag also does not monitor a worker that fails later. If losing the worker makes the service unusable, supervise its exit and withdraw readiness or fail the main program.

## One shutdown operation

**Closing the root scope is the shutdown.** A second `Scope.close` runs no finalizers and can return while the first close is still pending. If several callers must await completion, share a single shutdown Promise or `Deferred`. Design the order through dependencies — *stop intake → drain in-flight work with a bound → interrupt survivors → release resources*:

- `Layer.provide` and `Layer.provideMerge` build the provided Layer first, so the consumer depends on the pool and therefore stops **before** the pool closes.
- Inside one Layer, finalizers run in reverse registration order: register the survivor-interrupting owner first, the bounded drain second, the intake fiber last.
- Peers inside `Layer.mergeAll` have no promised order between them. If order matters, express it as a dependency.

> **Example status — Runnable:** the complete service, driven through a scope the program owns so the same graph runs unchanged under `NodeRuntime.runMain(Layer.launch(AppLive))`.

```ts
import { Context, Deferred, Effect, FiberSet, Layer, Queue, Ref } from "effect"

const say = (line: string) => Effect.sync(() => console.log(line))

// Application-instance resources: one Layer each, so each has its own finalizer.
class Telemetry extends Context.Service<Telemetry, {
  readonly record: (event: string) => Effect.Effect<void>
}>()("app/Telemetry") {
  static layer = Layer.effect(
    Telemetry,
    Effect.acquireRelease(
      say("telemetry: exporter started").pipe(Effect.as({ record: (_event: string) => Effect.void })),
      () => say("telemetry: final batch flushed")
    )
  )
}

class PayrollDb extends Context.Service<PayrollDb, {
  readonly applyRaise: (approvalId: string) => Effect.Effect<void>
}>()("app/PayrollDb") {
  static layer = Layer.effect(
    PayrollDb,
    Effect.gen(function*() {
      yield* Telemetry
      yield* Effect.acquireRelease(say("db: pool opened"), () => say("db: pool closed"))
      return {
        // "stuck" stands in for a statement that never returns.
        applyRaise: (approvalId) => approvalId === "stuck" ? Effect.never : Effect.void
      }
    })
  ).pipe(Layer.provide(Telemetry.layer))
}

// Lifecycle state: written by readiness acquisition and release.
type Phase = "starting" | "ready" | "draining"

class Lifecycle extends Context.Service<Lifecycle, Ref.Ref<Phase>>()("app/Lifecycle") {
  static layer = Layer.effect(Lifecycle, Ref.make<Phase>("starting"))
}

interface Job {
  readonly id: string
  readonly admitted: Deferred.Deferred<void>
}

class ApprovalInbox extends Context.Service<ApprovalInbox, Queue.Queue<Job>>()("app/ApprovalInbox") {
  static layer = Layer.effect(ApprovalInbox, Queue.bounded<Job>(16))
}

// Intake: the owner of every admitted job.
const ApprovalConsumer = Layer.effectDiscard(
  Effect.gen(function*() {
    const db = yield* PayrollDb
    const inbox = yield* ApprovalInbox

    const handle = (approvalId: string) =>
      db.applyRaise(approvalId).pipe(
        Effect.andThen(say(`job ${approvalId}: applied`)),
        Effect.onInterrupt(() => say(`job ${approvalId}: interrupted, row lock released`))
      )

    // Runs 3rd at shutdown: whatever is still in flight is interrupted, and awaited.
    const inFlight = yield* FiberSet.make()
    // Runs 2nd: admitted work gets a bounded chance to finish.
    yield* Effect.addFinalizer(() =>
      FiberSet.awaitEmpty(inFlight).pipe(
        Effect.timeoutOption("100 millis"),
        Effect.andThen(FiberSet.size(inFlight)),
        Effect.flatMap((left) => say(`consumer: drain finished with ${left} job(s) still in flight`))
      )
    )
    // Runs 1st: intake stops, so the set can only shrink.
    yield* Effect.addFinalizer(() => say("consumer: intake stopped"))
    yield* Effect.forkScoped(Effect.forever(Effect.gen(function*() {
      const job = yield* Queue.take(inbox)
      yield* FiberSet.run(inFlight, handle(job.id))
      yield* Deferred.succeed(job.admitted, undefined)
    })))
    yield* say("consumer: intake scheduled")
  })
)

// Readiness: acquired last, released first.
const Readiness = Layer.effectDiscard(
  Effect.gen(function*() {
    const phase = yield* Lifecycle
    yield* Effect.acquireRelease(
      Ref.set(phase, "ready").pipe(Effect.andThen(say("lifecycle: ready"))),
      () => Ref.set(phase, "draining").pipe(Effect.andThen(say("lifecycle: draining")))
    )
  })
)

const AppLive = Readiness.pipe(
  Layer.provideMerge(ApprovalConsumer),
  Layer.provideMerge(Layer.mergeAll(PayrollDb.layer, ApprovalInbox.layer, Lifecycle.layer))
)

// The scope closes on success, failure or interruption. Only the recording Ref escapes.
const program = Effect.gen(function*() {
  const phase = yield* Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(AppLive)
    const inbox = Context.get(context, ApprovalInbox)
    for (const id of ["apr-1", "apr-2", "stuck"]) {
      const admitted = yield* Deferred.make<void>()
      yield* Queue.offer(inbox, { id, admitted })
      yield* Deferred.await(admitted).pipe(Effect.timeout("5 seconds"))
    }
    yield* say("host: shutdown requested")
    return Context.get(context, Lifecycle)
  }))
  yield* say(`host: stopped, phase = ${yield* Ref.get(phase)}`)
})

await Effect.runPromise(program)
```

```text
telemetry: exporter started
db: pool opened
consumer: intake scheduled
lifecycle: ready
job apr-1: applied
job apr-2: applied
host: shutdown requested
lifecycle: draining
consumer: intake stopped
consumer: drain finished with 1 job(s) still in flight
job stuck: interrupted, row lock released
db: pool closed
telemetry: final batch flushed
host: stopped, phase = draining
```

The handshake proves the stuck job was admitted before shutdown. Its interruption hook runs **before** pool release. The hook stands in for cleanup; no real row lock was tested. `forkScoped` proves ownership, not readiness. Here intake needs no setup and the queue can buffer early offers. For a listener, await the bind result before publishing ready.

Two limits of this three-job simulation matter in production. A bounded inbox limits **queued** jobs, not running fibers: use a [bounded worker](./structured-concurrency-through-a-bounded-worker) for continuous intake. And `FiberSet.awaitEmpty` waits for termination, not success. It does not drain queued jobs or recover a job interrupted between dequeue and registration. For reliable delivery, use durable intake with acknowledgement after successful work — see [The Durability and Distribution Ladder](./durability-and-distribution-ladder).

### Signals, exit codes, and the time budget

Let the platform runner deliver the signal; application code never calls `process.exit()`. `NodeRuntime.runMain` (and the Bun and Deno equivalents) turns SIGINT and SIGTERM into interruption of the main fiber, which closes the root scope. The process exits only after teardown: `0` for success, `130` when the Cause holds only interruptions, otherwise the error's `[Runtime.errorExitCode]` or `1`. A component that ends the program on purpose by interrupting the main fiber can annotate that interruption with `Runtime.InterruptExitCode` to exit with its own code instead of `130` — see [Runtime](../foundations/fibers-scopes-runtimes#runtime); a real signal arriving alongside still yields `130`.

- **Node's runner does not escalate a second signal.** It requests interruption again. SIGKILL bypasses cleanup entirely.
- **Add the bounds up.** Deregistration wait + drain + child `forceKillAfter` + pool close + exporter flush must fit inside the platform's grace period (Kubernetes: `terminationGracePeriodSeconds`, 30 by default) with room to spare.
- **A grace period is not a wall-clock cap.** `NodeHttpServer` normally waits for server close for up to `gracefulShutdownTimeout` (default 20 seconds) before interrupting remaining handlers. `disablePreemptiveShutdown: true` skips that wait. `HttpRouter` routes are interruptible unless added with `uninterruptible: true`, but an effect served directly with `HttpServer.serve` runs uninterruptibly unless wrapped in `Effect.interruptible`. Shutdown can still wait for masked work and finalizers after the timeout.
- **Budget for open connections and processes.** Node sends WebSockets a `1001` (Going Away) close frame on shutdown and destroys upgraded sockets still open after the grace period. Set `forceKillAfter` on child commands to escalate when a child ignores its termination signal — see [ChildProcessSpawner](../interfaces/platform-runtime-hosts#childprocessspawner).
- **In a container, make sure the signal arrives.** A shell-form entrypoint can leave the shell as PID 1 without forwarding SIGTERM. Use the exec form or an init that forwards signals.

The copy-ready entrypoint is [Recipe: A Graceful Node Entrypoint](../recipes/graceful-entrypoint-and-shutdown).

## Bridge into a host that is not Effect

When Express, Hono, a UI framework, or a plugin API owns invocation, give the host one `ManagedRuntime`. The host owns intake and has three responsibilities:

- **Stop admission and allow a bounded drain first.** Host-side `dispose()` interrupts active managed runs and waits for their cleanup **before releasing the Layer**. It does not allow them to finish normally. Overlapping host calls wait for disposal; later calls release nothing twice. New runs die with `ManagedRuntime disposed`.
- **Warm the runtime at boot.** `await runtime.context()` starts construction without accepting requests. The Layer builds once in a separate fiber: cancelling a waiting request doesn't stop it, and failure is cached. On startup failure, dispose and fail boot rather than waiting for another request to retry.
- **Cancellation crosses two hops.** `runtime.runPromise(effect, { signal })` turns the host's abort into interruption; inside, `Effect.tryPromise((signal) => …)` must hand *Effect's* signal to the SDK. An already-aborted signal still runs the Effect's synchronous prefix, so check `signal.aborted` before calling the runtime.

The per-callback protocol — warm, admit, forward, one memoized shutdown — is written out in [Recipe: ManagedRuntime at an Imperative Boundary](../recipes/managed-runtime-integration), and the two hops are proven end to end in [Recipe: Request Cancellation Through a Host](../recipes/request-cancellation-through-a-host).

**Never start an interior detached runner.** An `Effect.runFork(...)` or `forkDetach` inside a service method, written so that "the audit write survives the request", creates a fiber that shutdown cannot interrupt and that keeps using a pool after the Layer released it. Transfer the work to an owner that outlives the request instead:

> **Example status — Contextual:** `deliverAuditEvent` stands for the real delivery.

```ts
import { Context, Effect, Layer, Queue } from "effect"

declare const deliverAuditEvent: (event: string) => Effect.Effect<void>

class AuditOutbox extends Context.Service<AuditOutbox, {
  readonly enqueue: (event: string) => Effect.Effect<void>
}>()("app/AuditOutbox") {
  static layer = Layer.effect(
    AuditOutbox,
    Effect.gen(function*() {
      // What bounds it: a full outbox pushes back on requests instead of growing without limit.
      const pending = yield* Queue.bounded<string>(1_000)
      // Who closes it: this Layer's scope — the application instance, or the ManagedRuntime.
      yield* Effect.forkScoped(
        Effect.forever(Effect.flatMap(Queue.take(pending), deliverAuditEvent))
      )
      return { enqueue: (event) => Effect.asVoid(Queue.offer(pending, event)) }
    })
  )
}
```

`enqueue` acknowledges admission, not delivery. This single worker can be interrupted mid-delivery and its pending queue is in memory. To drain gracefully, stop producers, end intake, and wait for the worker to finish queued events before closing its scope. If an audit event must survive a crash, write a durable outbox record in the same transaction as the business change.

## The host matrix

The business code is the same in every row. What changes is who owns the runtime, when it is disposed, and where cancellation of one unit of work comes from.

| Host | Who owns the runtime | When it is disposed | What cancels one unit of work |
| --- | --- | --- | --- |
| Node, Bun, or Deno server process | The platform `runMain`; the root scope is `Layer.launch(AppLive)` | SIGINT, SIGTERM, or the main Effect ending → scope close → exit code | Adapter-specific: e.g. Node requests interruption on early response close |
| Serverless or Web-standard handler | Module scope: `{ handler, ready, dispose }` from `HttpRouter.toWebHandler`; await `ready()` to fail fast on a build error | Stop admission and finish requests before `dispose()`. The platform may never invoke a shutdown hook | `request.signal` when the host aborts it; interruption still requires interruptible work |
| Foreign framework callback | One `ManagedRuntime`, created at boot | The host's shutdown hook: stop admission → drain → `dispose()`, memoized | The `AbortSignal` you forward as `{ signal }` |
| Browser page | `BrowserRuntime.runMain` for the app | A non-persisted `pagehide` interrupts the main fiber; completion of asynchronous cleanup is not guaranteed | Whatever signal or fiber handle the UI callback holds |
| CLI | The platform `runMain` around `Command.run` | The command finishing, or Ctrl+C | Ctrl+C: interruption, or a typed `QuitError` inside a prompt |
| Worker thread | The parent's scope around `Worker.run` | Parent scope close → close message → grace period of `Worker.CloseTimeout` (five seconds by default) → `terminate()` (Node and Bun adapters) | The parent interrupting `run`; a dead worker fails it with `WorkerError` |
| Test | The scope of `it.effect` or `it.layer` | End of the test or suite | The test's own interruption, and timeouts driven by `TestClock` |

Before choosing a serverless or edge row, get five answers from the platform: are isolates reused, can invocations overlap, what abort or deadline does a request carry, may work continue after the response, and is a shutdown hook awaited? On such a host the module-level graph amortizes acquisition across invocations of a reused isolate, which is the right trade for a pool — but it must not capture request data, must not assume `dispose` runs, and must not keep serving after a failed build. A request-owned scope gives deterministic cleanup and is wrong for anything expensive to create. What each host can and cannot promise is tabulated in [Platform & Runtime Hosts](../interfaces/platform-runtime-hosts#choosing-a-host).

## Test the lifetime, not just the behavior

A lifetime claim is testable, and the oracle is always the same: **live state before close, terminal state after.** Build the graph in a scope the test owns, assert what is up, close the scope, then assert the order and that every acquisition has its release. Use a handshake (`Deferred`) wherever the test must know work is in flight, and `TestClock` wherever it must know a bound — a sleep proves neither.

> **Example status — Runnable in Vitest:** place these three examples in a test file using `@effect/vitest`.

```ts
import { assert, it } from "@effect/vitest"
import { Data, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Ref, Scope } from "effect"
import { TestClock } from "effect/testing"

// A recording resource: the test double for a pool, an exporter, or a listener.
const recorded = (events: Ref.Ref<ReadonlyArray<string>>, name: string) =>
  Layer.effectDiscard(
    Effect.acquireRelease(
      Ref.update(events, (all) => [...all, `+${name}`]),
      () => Ref.update(events, (all) => [...all, `-${name}`])
    )
  )

class ProbeFailed extends Data.TaggedError("ProbeFailed")<{}> {}

it.effect("releases in reverse order and leaks nothing", () =>
  Effect.gen(function*() {
    const events = yield* Ref.make<ReadonlyArray<string>>([])
    const App = recorded(events, "listener").pipe(
      Layer.provide(recorded(events, "pool")),
      Layer.provide(recorded(events, "exporter"))
    )

    const scope = yield* Scope.fork(yield* Effect.scope)
    yield* Layer.buildWithScope(App, scope)
    // Live state BEFORE close: everything is up, nothing has been released.
    assert.deepStrictEqual(yield* Ref.get(events), ["+exporter", "+pool", "+listener"])

    yield* Scope.close(scope, Exit.void)
    // Terminal state AFTER close: dependents first, and every + has its -.
    assert.deepStrictEqual(
      yield* Ref.get(events),
      ["+exporter", "+pool", "+listener", "-listener", "-pool", "-exporter"]
    )
  }))

it.effect("a failed startup releases what it acquired and keeps the first failure", () =>
  Effect.gen(function*() {
    const events = yield* Ref.make<ReadonlyArray<string>>([])
    const Probe = Layer.effectDiscard(Effect.fail(new ProbeFailed()))
    const App = Probe.pipe(Layer.provide(recorded(events, "pool")))

    const exit = yield* Effect.exit(Layer.launch(App))

    assert.deepStrictEqual(exit, Exit.fail(new ProbeFailed()))
    assert.deepStrictEqual(yield* Ref.get(events), ["+pool", "-pool"])
  }))

it.effect("drains for at most the bound, then interrupts survivors before the pool closes", () =>
  Effect.gen(function*() {
    const events = yield* Ref.make<ReadonlyArray<string>>([])
    const started = yield* Deferred.make<void>()

    const stuckJob = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Ref.update(events, (all) => [...all, "job interrupted"]))
    )
    const Worker = Layer.effectDiscard(
      Effect.gen(function*() {
        const inFlight = yield* FiberSet.make()
        yield* Effect.addFinalizer(() =>
          FiberSet.awaitEmpty(inFlight).pipe(Effect.timeoutOption("5 seconds"))
        )
        yield* FiberSet.run(inFlight, stuckJob)
      })
    ).pipe(Layer.provide(recorded(events, "pool")))

    const scope = yield* Scope.fork(yield* Effect.scope)
    yield* Layer.buildWithScope(Worker, scope)
    yield* Deferred.await(started) // a handshake, not a sleep

    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
    yield* TestClock.adjust("4999 millis")
    assert.deepStrictEqual(yield* Ref.get(events), ["+pool"]) // still draining

    yield* TestClock.adjust("1 millis")
    yield* Fiber.join(closing)
    assert.deepStrictEqual(yield* Ref.get(events), ["+pool", "job interrupted", "-pool"])
  }))
```

Give each of these its own test: a request that succeeds, fails with a typed error, dies, or is interrupted; a resource that fails to acquire as the first one and as a later one, after earlier resources are already open; a stop signal that arrives mid-startup; shutdown requested twice, or from two fibers at once; a drain that empties in time and one that runs out its deadline; a failing finalizer followed by finalizers that must still run; and a second instance started once the first has fully shut down.

Recording resources are the cheapest of three fidelities, and each proves less than it seems:

| Fidelity | Proves | Does not prove |
| --- | --- | --- |
| Recording resources (above) | Order, balance, bounds, and that survivors are interrupted | That a real driver, socket, or OS honors the release |
| Real adapters, test-owned scope | The port can be re-bound, the lock re-acquired, the pool rejects use after close | Signal handling, exit codes, packaging |
| Built artifact in a subprocess | Readiness flips, SIGTERM drains, the exit code is `130`, bundled workers still load | Other operating systems — a POSIX signal test says nothing about Windows |

Tests at every level should own and close what they open. If the suite hangs, inspect open handles and blocked fibers before adding force-exit flags.

## Operational checklist

- Every resource, long-lived fiber, and runtime is a row in a ledger with an owner, a bound, a release, and a proof. No row says "the process".
- `Scope` never reaches the entrypoint's `R` by accident; each discharge (`Effect.scoped`, `Layer.effect`, a hand-made scope) is a chosen lifetime.
- One `acquireRelease` per allocation; every finalizer has a bound and a stated policy for its own failure.
- Startup probes through the assembled graph and fails before any intake exists. Readiness is acquired last and released first.
- Liveness never checks dependencies. Readiness is `false` while starting *and* while draining.
- Shutdown is closing one scope: intake stops, in-flight work drains within a deadline, survivors are interrupted and awaited, resources release in reverse.
- Order that matters is a dependency, not a convention between `mergeAll` peers.
- The sum of all shutdown bounds fits inside the platform's grace period; child processes set `forceKillAfter`.
- Signals reach the process (exec-form entrypoint), the platform `runMain` handles them, and application code never calls `process.exit()`.
- A foreign host gets one warmed `ManagedRuntime`, a synchronous admission flag, a forwarded `AbortSignal`, and one memoized stop → drain → dispose.
- No interior `runFork` or `forkDetach`; work that outlives a request is handed to a Layer-owned, bounded supervisor.
- Lifetime tests assert live state before close and terminal state after, use handshakes and `TestClock`, and exit without force flags.
