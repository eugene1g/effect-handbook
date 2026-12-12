# Choosing Effect Primitives

Start with the fact you cannot afford to lose. An empty search result is different from a failed search. A queued request is different from a completed job. A successful save is different from a successful refresh. Pick the smallest tool that keeps the distinction your caller needs.

If you don't yet know which table you need, start with the [compact selection order](#a-compact-selection-order). “In-process” means a restart loses the state. `Scope` in the requirements means a caller must supply a lifetime. Official guides track Effect's `main` branch rather than this edition's audited release; where they differ, the tagged source wins.

## Boundary rules before primitives

One shape recurs in every table below: **keep a fact explicit inside the program and collapse it only at the edge that owns the decision.** If the collapse happens earlier, no primitive further down can recover the information.

| Keep explicit inside | Collapse it only at | Owning section |
| --- | --- | --- |
| Absence (`Option`) | a display or protocol edge that owns the fallback | [Fallbacks and boundary exits](../foundations/errors-option-result#fallbacks-and-boundary-exits) |
| Expected failure (`E`) | the caller that can recover, or the boundary translating it to a response | [Folding both channels at a boundary](../foundations/errors-option-result#folding-both-channels-at-a-boundary) |
| Untrusted representation (`unknown`) | ingress: decode once, with that boundary's parse options | [Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy) |
| Requirements (`R`) | the application, module, or test edge that provides them | [Providing one value or building a graph](../foundations/services-context-layers#providing-one-value-or-building-a-graph) |
| Execution (laziness) | a runner at an edge that owns the fiber | [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge) |
| Lifetime (`Scope` in `R`) | the narrowest owner that is still valid | [Write the ownership ledger first](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#write-the-ownership-ledger-first) |
| Secrets (`Redacted`) | the single call that needs the bytes | [Redacted](../foundations/configuration-secrets#redacted) |
| Units of time (`Duration`) | an interop edge that requires a number | [Parsing untrusted durations and interop edges](../concurrency/scheduling-time#parsing-untrusted-durations-and-interop-edges) |

**Not everything needs a primitive.** A deterministic, synchronous transformation with no dependency, expected failure, asynchronous step, interruption, concurrency, or lifetime stays a plain TypeScript function. Details: [Decide what to leave out](../deep-dives/adopting-effect-in-an-existing-codebase#decide-what-to-leave-out).

## Constructor by source convention

Choose the constructor by how the wrapped JavaScript reports failure and when it does its work, not by which one makes `E` smallest. `sync` and `promise` are assertions that the code cannot fail; when it fails anyway the result is a defect.

| You are wrapping | Constructor | A throw or rejection becomes | Avoid it when |
| --- | --- | --- | --- |
| A value you already hold | `Effect.succeed(value)` | not applicable: the argument is evaluated eagerly, while the program is built | the expression does work (`Date.now()`, `counter.next()`, a side effect); use `Effect.sync` |
| Synchronous code that cannot throw | `Effect.sync(() => ...)` | a defect | the code can throw: `JSON.parse`, `new URL`, a synchronous Schema decoder |
| Synchronous code that can throw | `Effect.try({ try, catch })` | the typed error `catch` returns | you would use the bare-thunk form and accept `Cause.UnknownError` without meaning to |
| A Promise that can reject | `Effect.tryPromise({ try: (signal) => ..., catch })` | the typed error `catch` returns | the Promise is already running and you expect retry to start a fresh request |
| A Promise that is not expected to reject | `Effect.promise((signal) => ...)` | a defect | the call touches a network, disk, or SDK; `Effect.promise(() => fetch(url))` moves every outage out of `E` |
| A one-shot callback API | `Effect.callback<A, E>((resume, signal) => ...)` | a registration throw is a defect; report expected failure with `resume(Effect.fail(error))` | the source emits many values; only the first resume counts |
| Building the next effect is itself work | `Effect.suspend(() => effect)` | a defect if the thunk throws | a plain conditional inside `Effect.gen` already defers it |
| An `Option`, `Result`, or nullable value | `Effect.fromOption`, `Effect.fromResult`, `Effect.fromNullishOr` | not applicable | you expected `yield*` to accept the `Option` or `Result` directly; it does not |

If the foreign API supports cancellation, declare `signal` as a normal parameter and forward it. Otherwise interruption can stop the wait without stopping the work. For repeated callbacks, [choose an overflow policy](#overload-semantics-at-a-glance). Details: [Creating effects](../foundations/core-runtime-execution#1-creating-effects), [Cancellable adapters for promises and callbacks](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks).

## Runner by host contract

Choose the runner by the outcome contract the host needs. Reusable code — services, domain functions, libraries — never calls one.

| Runner | Returns | Failure surfaces as | Choose it when | Avoid it when |
| --- | --- | --- | --- | --- |
| `Effect.runSync` / `runSyncExit` | `A` / `Exit<A, E>` | a throw / a failed `Exit`; unfinished work yields an `AsyncFiberError` defect, not cancellation | the effect is known to finish synchronously | anything may suspend; the types cannot tell you |
| `Effect.runPromise` | `Promise<A>` | a rejection with the squashed cause; failure, defect, and interruption are no longer distinct | a JavaScript edge wants value-or-rejection | the host must tell cancellation from failure |
| `Effect.runPromiseExit` | `Promise<Exit<A, E>>` | resolves with a failed `Exit` containing the full `Cause` | an adapter, reporter, or test must inspect all reasons | the host only needs a value or rejection |
| `Effect.runFork` | `Fiber<A, E>`, immediately | `Fiber.await` or an observer | the caller keeps the handle and owns its lifetime | nobody will join, observe, or interrupt the fiber |
| `Effect.runCallback` | an interruptor function | the `onExit` callback | callback-style hosts | a Promise or fiber handle fits |
| Node / Bun / Deno `runMain` | `void` | process teardown chooses an exit code | the process entry point, once | inside application code |
| `ManagedRuntime` | runner methods over one Layer graph | Layer construction can also fail | a non-Effect host calls in repeatedly | one runtime per request, or expecting disposal to drain traffic |

The asynchronous runners accept `{ signal }` to request interruption. Check `signal.aborted` before admission if already-cancelled work must not start: a synchronous prefix can run before the runner checks it. Platform `runMain` owns process signal handling instead. Details: [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge), [ManagedRuntime](../foundations/fibers-scopes-runtimes#managedruntime), [Bridge into a host that is not Effect](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#bridge-into-a-host-that-is-not-effect).

## Option vs Result vs Effect

| What does the caller need? | Choose | What the choice rules out |
| --- | --- | --- |
| A value, if present | `Option<A>` | `None` carries no reason. Don't use it for an outage if “no match” is also possible. |
| An answer already computed, or a reason it failed | `Result<A, E>` | Re-reading a validation result doesn't repeat the check. |
| The full outcome of a run | `Exit<A, E>` | A failed `Exit` carries a `Cause<E>`, not just one `E`. Keep it when inspecting cleanup or cancellation. |
| Work to run, possibly requiring services or a scope | `Effect<A, E, R>` | The description alone does nothing. A retry runs the work again, not a saved answer. |

These choices compose. With `Effect<Option<Employee>, StorageError, Directory>`, `None` means a successful search found nobody. Applying `Effect.option` gives `Some(None)` for that search and outer `None` for a storage failure. Flattening would hide the outage. Use `Effect.result` to keep the typed error as data, or `Effect.exit` when you need the [whole cause](#recovery-operator-by-intent).

Before choosing a channel at all, decide whether the outcome is a *result* or a *failure*: a correct negative answer that every caller treats as ordinary output belongs in `A`, not in `E`. Details: [Designing the error model](../foundations/errors-option-result#designing-the-error-model), [Moving between Option, Result, and Effect](../foundations/errors-option-result#moving-between-option-result-and-effect), [Exit](../foundations/fibers-scopes-runtimes#exit).

Official guides: [Expected Errors](https://effect.website/docs/v4/error-management/expected-errors), [Exit](https://effect.website/docs/v4/data-types/exit).

## Recovery operator by intent

The table assumes no fallback for unmatched cases. An effectful handler or observer adds its own errors and requirements.

| Intent | Operator | What remains in `E` | Avoid it when |
| --- | --- | --- | --- |
| Default only a missing record | `Effect.catchTag("NotFound", …)` | all other variants | every typed error means the same thing; then use `Effect.orElseSucceed` |
| Handle one nested `reason` of a wrapper | `Effect.catchReason` | other reasons and unrelated tags | the error itself has the tag you need |
| Select by a field | `Effect.catchIf` or `Effect.catchFilter` | a boolean predicate leaves `E` intact; a refinement or filter can narrow it | a tag already expresses the policy |
| Translate without recovering | `Effect.mapError` | the new error, applied to every `Fail` | nothing was learned at this layer |
| Reject an unacceptable success | `Effect.filterOrFail` | original errors plus the new error | the check belongs in a Schema at ingress |
| Turn success or typed failure into a response | `Effect.match` or `Effect.matchEffect` | `never` or the handlers' errors | cancellation or defects need their own response; inspect an `Exit` |
| Try different effects in order after typed failure | `Effect.firstSuccessOf` | union of possible errors; the last failure wins if all fail in `E` | the list can be empty (a defect), or the same effect should run under different services (`ExecutionPlan`) |
| Observe without recovering | `Effect.tapError` for the first typed failure, `tapCause` for all reasons | original errors plus observer errors | observation must run even on external cancellation; use `onExit` |
| Recover only from a specific combination of reasons | `Effect.catchCause` and re-fail unrecognized causes with `Effect.failCause` | whatever the handler returns or re-raises | one typed tag suffices |
| Discard a best-effort outcome | `Effect.ignore` | `never`; defects still propagate | losing the failure would conceal a broken operation |
| Treat an impossible failure as a defect | `Effect.orDie` | `never` | the goal is only a tidier error union |

**A typed failure need not be the only reason.** For a cause reaching `catchTag`, `match`, `result` or `retry`:

- `[Fail(A), Fail(B)]`: only `A` is considered. A handler for `B` won't run.
- `[Fail(A), Die(bug)]`: the defect blocks recovery. Ordinary failures become defects too; retry stops.
- `[Fail(A), Interrupt]`: a handler for `A` can replace the entire cause, including the interrupt. Guard the full cause if that would be wrong.

Pending external cancellation can bypass ordinary handlers, even `catchCause` and `exit`. Use `onExit` for cleanup and `Fiber.await` from another fiber to see the final outcome. Details: [Recovery and mixed causes](../foundations/errors-option-result#recovery-and-mixed-causes), [Classifying an error union](../foundations/errors-option-result#classifying-an-error-union).

## Fail fast or accumulate

| Need | Use | Outcome | Avoid it when |
| --- | --- | --- | --- |
| Stop the batch at the first problem | `Effect.all` / `Effect.forEach` (sequential by default) | later items do not start; concurrent siblings are interrupted and their cleanup can add reasons | the caller needs every problem at once |
| Every problem at once, or else every value | `Effect.validate(items, f, { concurrency? })` | `Array<B>`, or fails with `NonEmptyArray<E>` | successes matter even when some items fail |
| Act on both sides | `Effect.partition(items, f, { concurrency? })` | `[successes, failures]`, in that order; `E = never` | a failure should stop the caller |
| One outcome per member, in the input's shape | `Effect.all(effects, { mode: "result" })` | a `Result` per member | a flat list of failures is enough |
| Every Schema issue of one decode | the parse option `errors: "all"` | one `SchemaError` holding every reachable issue | you would read "no issue reported" as "every rule ran" |

A defect in any element still fails the whole call. Accumulate as data rather than as several `Fail` reasons in one `Cause`, because typed handlers inspect only the first one. Details: [Accumulating errors instead of failing fast](../foundations/errors-option-result#accumulating-errors-instead-of-failing-fast), [Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy).

## Providing dependencies by seam

**When is the input known?** Capture the pool when building the service. Read the principal on each request. Keep `Scope` in a method's `R` if the caller borrows a resource. Capturing either request identity or the borrower's lifetime at application startup would give it the wrong owner.

| Need | Choose | What the caller still owns |
| --- | --- | --- |
| Supply a ready fake or principal | `Effect.provideService(Service, value)`; `Effect.provide(context)` for several values | Removes the supplied requirements. No construction or teardown. |
| Include an existing value in a graph | `Layer.succeed` | The original owner still closes it. Rebuilding the Layer does not clone the value. |
| Construct a service with dependencies or cleanup | `Layer.effect` with `Effect.acquireRelease` for each handle | Providing the Layer replaces its outputs in `R` with its inputs. The build supplies the constructor's `Scope`; construction can add errors. |
| Share an application graph | One enclosing `Effect.provide(AppLive)` or a `ManagedRuntime` for many host calls | The enclosing run ends or the host awaits `dispose()`. Only a complete graph satisfies all requirements. |
| Isolate construction | `Layer.fresh` around one branch; `Effect.provide(layer, { local: true })` for the entire provided graph | A new memo map also rebuilds dependencies inside it. Keep shared pools outside. |
| Use a genuinely optional capability | `Effect.serviceOption(Service)` | No new requirement. Handle absence; a `Context.Reference` has a default. |

**Will this open two pools?** A live memo entry is keyed by Layer object, not input configuration. Two sibling `Effect.provide(PoolLive)` calls build two pools unless they can reuse a live ancestor entry. One enclosing build shares the same memoized constructor until its last owning scope closes. Conversely, two tenants can get the *same* client if only its configuration differs. Isolate the varying constructor and test acquisition counts. Details: [Designing a service contract](../foundations/services-context-layers#designing-a-service-contract), [What is shared, and what is rebuilt](../foundations/services-context-layers#what-is-shared-and-what-is-rebuilt), [LayerMap](../foundations/services-context-layers#layermap).

## Fork by owner

Name the owner first; the fork function follows.

| Function | Owner | Interrupted when | Choose it when | Avoid it when |
| --- | --- | --- | --- | --- |
| `Effect.forkChild` | the current fiber | the parent ends, for any reason | a helper can live as long as the parent fiber | an inner scope can release the helper's resources before that fiber ends |
| `Effect.forkScoped` (adds `Scope` to `R`) | the surrounding `Scope` | that scope closes | background work owned by a Layer, a request scope, or a test | the nearest scope closes too early, such as an `Effect.scoped` around the fork itself |
| `Effect.forkIn(effect, scope)` | a `Scope` you were handed | that scope closes | "start it here, own it there" | the current scope is already the right owner |
| `Effect.forkDetach` | nobody | never, unless someone keeps the handle | process-lifetime work with a documented stop path | library and domain code; an unowned detached fiber is a leak |
| `FiberSet` / `FiberMap` / `FiberHandle` | a scoped supervisor | the supervisor's scope closes; `FiberMap` and `FiberHandle` also replace by key or slot | a dynamic population of fibers or a latest-wins policy | you need a concurrency bound or must await old work before starting new work |
| No fork: `Effect.all` / `forEach` / `race` | the combinator | the combinator ends | a finite batch or a race | — |

Ownership is not readiness. The four `Effect.fork*` operations schedule by default; `startImmediately: true` runs only the synchronous prefix inline. If a listener must be ready before the first publish, subscribe first or wait for a `Deferred` reporting startup success or failure. And `forkIn` changes who stops the work, not how long its dependencies live. Details: [Choosing a fork by its owner](../foundations/fibers-scopes-runtimes#choosing-a-fork-by-its-owner), [When a forked fiber starts](../foundations/fibers-scopes-runtimes#when-a-forked-fiber-starts), [Structured concurrency is ownership](../deep-dives/structured-concurrency-through-a-bounded-worker#structured-concurrency-is-ownership).

## Resource lifetime and bracket

| Shape | Lifetime unit | Who closes it | May cleanup fail in `E`? | Choose it when | Avoid it when |
| --- | --- | --- | --- | --- | --- |
| `Effect.acquireUseRelease(acquire, use, release)` | one `use` call | the combinator | yes | the resource lives for exactly one operation and the caller must see a failed release, such as a commit or flush | the handle must outlive `use` |
| `Effect.acquireRelease` + `Effect.scoped` | the scoped region | `Effect.scoped` | no; the finalizer's error type is `never` | several resources share one region and release in reverse order | the value escapes the region; returning it is a use-after-release bug |
| `Effect.acquireRelease` inside `Layer.effect` | the live Layer entry | the Layer build's scope | no | pools, clients, exporters, listeners | you want a separate borrow per request; use the request scope |
| `Effect.ensuring` / `Effect.onExit` / `Effect.onError` | one effect | the combinator | only `onExit` among these | cleanup on every exit, optionally inspecting it (`onExit`), or only on failure, defect or interruption (`onError`) | there is a resource; pair it with its acquisition instead |
| `Effect.addFinalizer` | the current `Scope` | whoever owns that scope | no | registering cleanup from inside a scoped constructor | nothing will discharge the `Scope` it adds to `R` |
| `Stream.unwrap` over a scoped effect, `Stream.scoped` | the stream's consumption | the stream, on completion, failure, interruption, and early stop | no | a cursor, file, or subscription read incrementally | acquiring before the stream and closing "when done" |
| `Pool.get`, `RcRef.get` / `RcMap.get` | a scoped borrow | the borrower releases its claim; the owner controls the resource | no | a connection must stay usable throughout the borrow | the cached entry alone should own cleanup; see [ScopedCache](#cache-vs-scopedcache-vs-resource-vs-requestresolver) |

Give every handle its own bracket, because a release is registered only after its acquisition succeeds. `Scope` left in `R` means nobody owns the lifetime yet. Details: [Interruption & resource safety](../foundations/core-runtime-execution#6-interruption-resource-safety), [When cleanup can fail](../foundations/core-runtime-execution#10-when-cleanup-can-fail), [One bracket per resource](../deep-dives/anatomy-of-a-real-effect-application#one-bracket-per-resource), [Owning resources inside a stream](../concurrency/streaming-channels#6-owning-resources-inside-a-stream).

## Ref vs SynchronizedRef vs SubscriptionRef vs transactions

These are all in-process choices. Keep stored values immutable; a transaction can't roll back mutation of a shared object.

| Transition | Choose | Tradeoff |
| --- | --- | --- |
| Increment a counter or replace a snapshot | `Ref.update` or `Ref.modify` | One pure transition is atomic. A separate `get` then `set` can lose an update. |
| Check and refresh a token without overlapping refreshes | `SynchronizedRef` | Writers wait through the entire effectful transition, including I/O. Readers see the last committed value. |
| Send each observer the current value and subsequent writes | `SubscriptionRef` | Equal writes publish too. Slow subscribers build unbounded backlog; poll instead if a sample suffices. |
| Debit one balance and credit another, or wait for enough funds | `Effect.tx` over `TxRef`s | Conflicts rerun the whole body. `Effect.txRetry` waits for a write to a tracked cell, then rechecks. Keep external writes outside. |

Details: [One transition, one call](../concurrency/state-mutable-references#one-transition-one-call), [Choosing the right state tool](../concurrency/state-mutable-references#choosing-the-right-state-tool), [Failure rolls back; snapshots need one transaction](../concurrency/software-transactional-memory#failure-rolls-back-snapshots-need-one-transaction).

## Who owns UI state?

If React, Vue or Solid already owns the view, start with [Atom and the framework bindings](../systems/reactivity-atom#framework-bindings). Choose [experimental `effect/ui`](../systems/ui#choosing-effect-ui) when Effect should own the component tree as well. Bridge an existing Atom through [UiAtom](../systems/ui#uiatom) with the same registry, rather than synchronizing two copies.

| What must survive? | Owner | Decision test |
| --- | --- | --- |
| A draft through a background refresh | Editor Model | Keep the text **and the revision first edited**. Have the server check that revision; sending the latest query revision can overwrite a colleague's change. |
| A preference through removal of one reader | A [shared provider](../deep-dives/effect-ui-shared-state-and-remote-data#share-a-preference-without-a-global-variable) hosted above the readers | For one parent and child, props and an event may suffice. Use a provider when several branches need the same live value. |
| A server answer shared by two views | A [Query](../systems/ui#query) in an account-scoped cache | Same query name and encoded arguments can hit a warm entry even after replacing the client. [Replace the cache too](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account). |
| A save through removal of the editor | A [Command](../systems/ui#command) issued by a longer-lived screen | Unmount can interrupt a run, not undo a commit. [Retry a failed reread, not a successful save](../deep-dives/effect-ui-shared-state-and-remote-data#read-the-trace-in-two-columns). |
| Selection through Back or a shared link | [Route](../systems/ui#route) | Keep committed search and selection in the URL, not the unsent draft. |

## Deferred vs Latch vs Queue vs PubSub

| Who needs the signal? | Choose | What to check |
| --- | --- | --- |
| All waiters need one startup outcome | `Deferred<A, E>` | Publish an `Exit` with `Deferred.done` or memoize with `complete`. `completeWith` stores an effect each waiter can run separately. |
| Everyone may proceed until you pause them again | `Latch` | Opening lets all waiters through. For one at a time, use a single semaphore permit. |
| One worker per item | `Queue<A, E>` | `end` lets buffered and pending offers drain before `Cause.Done`; `shutdown` abandons work. Join workers to prove completion. |
| Each live observer needs a copy of the notification | `PubSub<A>` | Scope each subscription. With no subscribers, a publish can succeed and disappear; `replay` retains recent history, not durable delivery. |

Details: [Delivery semantics: Queue or PubSub](../concurrency/concurrency-coordination#delivery-semantics-queue-or-pubsub), [Queue lifecycle: who ends it, and what a failure does](../concurrency/concurrency-coordination#queue-lifecycle-who-ends-it-and-what-a-failure-does), [Deferred](../foundations/fibers-scopes-runtimes#deferred), [Latch](../foundations/fibers-scopes-runtimes#latch).

Official guide: [Latch](https://effect.website/docs/v4/concurrency/latch).

## Overload semantics at a glance

Can the producer wait? Compare a **full, open buffer of positive capacity** in the first three rows. `true` means accepted, not processed.

| Policy | Awaited `Queue.offer` / `PubSub.publish` | Synchronous `Queue.offerUnsafe` | Synchronous `PubSub.publishUnsafe` | Choose for |
| --- | --- | --- | --- | --- |
| Suspend (`bounded`) | wait for room; even one slow subscriber can hold up a publisher | `false` | `false` | lossless handoff from a producer that can wait |
| Dropping | `false`; reject the new value | `false` | `false` | optional events where you can count rejections |
| Sliding | `true`; evict the oldest, affecting only lagging subscribers on a bus | `true`, evicts | `false`, **no eviction** | replaceable snapshots such as progress, not deltas |
| Unbounded | no capacity wait | no capacity rejection | no capacity rejection | a backlog already bounded elsewhere |

`Stream.callback` and `Stream.fromEventListener` buffer **without bound** by default. Set `bufferSize`; only `callback` also accepts `strategy`. A synchronous listener cannot suspend. Never drop arbitrary byte fragments: pause the source, await offers from an Effect producer, or fail the import. Forking one waiting fiber per event just moves the backlog. Details: [Make loss observable](../concurrency/concurrency-coordination#make-loss-observable), [Overflow strategies](../concurrency/concurrency-coordination#overflow-strategies-and-the-publish-result), [Back-pressure across push sources](../deep-dives/streaming-ingestion-without-accidental-buffering#back-pressure-across-push-sources).

## Per-call concurrency vs Semaphore vs Pool

| Budget | Choose | What it does not bound |
| --- | --- | --- |
| Four simultaneous calls per request | `{ concurrency: 4 }` on `Effect.forEach`, `Effect.all` or `Stream.mapEffect` | Ten concurrent requests can make 40 calls. These operations default to sequential. |
| Four simultaneous calls across requests | One shared `Semaphore` with four permits; `withPermit` around each call | Waiting fibers, calls per second and other processes. Bound admission too. |
| Four reusable database connections | `Pool` with a scoped `get` for each borrow | Lifetime of callers waiting for a connection. Bound the wait and keep the pool alive through the last borrow. |
| Four requests per time window | [RateLimiter](../tooling/persistence#ratelimiter) with a shared store for a fleet | Simultaneous work. Slow calls may still overlap across windows. |

Never use `concurrency: "unbounded"` merely to make a batch faster. Use it only when the input is already tightly bounded and every downstream system can accept the resulting load. Several library defaults are unbounded and need an explicit number: `RpcServer` handler concurrency, AI tool-call resolution, and `Stream.callback` buffering. Details: [Write the execution policy first](../deep-dives/structured-concurrency-through-a-bounded-worker#write-the-execution-policy-first), [TTL is not a health check](../concurrency/concurrency-coordination#ttl-is-not-a-health-check), [Operational defaults](../interfaces/rpc#operational-defaults), [Tool-call resolution: concurrency and manual dispatch](../systems/ai-language-models#tool-call-resolution-concurrency-and-manual-dispatch).

## Single-flight, cache, or batching

Measure hit ratio, lookup count per request and resolver batch size. Look for repeated keys separately from repeated round trips.

| Waste shape | What the measurement shows | Tool | Why the neighbors do not help |
| --- | --- | --- | --- |
| One expensive effect, no key | the same effect runs once per caller instead of once per freshness window | `Effect.cached`, `Effect.cachedWithTTL`, `Effect.cachedInvalidateWithTTL` | a keyed cache is machinery you do not need |
| Repeat lookup of the same key | lookup count ≈ request count; keys recur | `Cache` with a key, capacity, and TTL | batching shrinks one burst and remembers nothing afterwards |
| Cold stampede on one key | a burst of identical lookups at startup or right after expiry | `Cache.get` joins a pending lookup; use zero TTL to keep no completed result | a hand-written promise map or lock duplicates it |
| N+1 over *different* keys | backend calls scale with rows, one id each | `RequestResolver` + `Effect.request`; `SqlResolver` for SQL | a cache cannot help: remembering one key does nothing for the others |

**Single-flight is not batching.** Three concurrent requests for `[42, 42, 43]` can reach a plain resolver as three entries in one batch. Join by id and settle both entries for 42. To share equal answers, add `RequestResolver.withCache` or use `asCache`. Grouping by tenant splits batches, **not cache keys**: put tenant identity in the request or isolate caches. Details: [Which problem do you have?](../operations/caching-batching#which-problem-do-you-have), [Caching a single Effect](../operations/caching-batching#caching-a-single-effect), [Resolver obligations](../operations/caching-batching#resolver-obligations).

## Cache vs ScopedCache vs Resource vs RequestResolver

| What should be shared? | Choose | Lifetime and failure policy |
| --- | --- | --- |
| Plain answers by key | `Cache` | Capacity bounds entries, not running lookups. Eviction can detach a pending lookup. A fixed TTL applies to failures too; interruption isn't retained. |
| Finalizable entries by key | `ScopedCache` | The cache needs a `Scope`. Expiry is lazy; replacement or invalidation can close a resource during use. `get` isn't a lease. For a scoped borrow use [RcMap](../concurrency/concurrency-coordination#rcmap). |
| One refreshable snapshot | [Resource](../foundations/services-context-layers#resource) | The scope owns the value. `get` can report an initial acquisition failure. A failed refresh preserves the previous result; successful replacement releases the old resource. |
| A backend round trip | `RequestResolver` + `Effect.request` | The resolver instance groups overlapping requests. `runAll` has no service requirement of its own. Each call needs the request's services and adds any errors and requirements of the effect producing its resolver. |

`Cache.make` needs lookup services at construction by default; `requireServicesAt: "lookup"` moves that requirement to the lookup. A hit doesn't consult the next caller's services. If callers retry a cached failure they may never reach the backend: retry **inside** the lookup or use `Cache.makeWith` to give failures a shorter TTL. Details: [Failure and freshness policy](../operations/caching-batching#failure-and-freshness-policy), [Keys are logical values](../operations/caching-batching#keys-are-logical-values).

## Array, Chunk, Iterable vs Stream, Sink, Channel

| Task | Choose | When to move on |
| --- | --- | --- |
| Hand a page of rows to a library | `ReadonlyArray` | For repeated immutable concatenation, consider `Chunk`. Both keep the data in memory. |
| Generate ids as needed | `Iterable` | Iteration is synchronous and may be single-use. No typed failure or services in the protocol. |
| Process rows from a cursor | `Stream` | Pull incrementally, acquire inside the stream, run with `runForEach`. `runCollect` puts everything back in memory. |
| Parse a header and leave the body unread | `Sink` with `Stream.peel` | Keep the remainder inside the scope. For a simple count, use `Stream.runCount` instead. |
| Build a framing protocol | `Channel` | Control what is pulled, emitted and returned at completion. First check for an existing [codec](#wire-codec-json-ndjson-or-schemabinary). |

A stream *chunk* is a non-empty array delivered by a pull, not a `Chunk<A>` collection or a record boundary. One network read can contain half a line or a hundred lines. [Frame the input before batching](../deep-dives/streaming-ingestion-without-accidental-buffering#prove-framing-across-arbitrary-chunks).

Official guides: [Introduction to Streams](https://effect.website/docs/v4/stream/introduction), [Sink introduction](https://effect.website/docs/v4/sink/introduction).

## Stream buffering and batching operators

**Buffer capacity is not batch size.** A buffer for 200 rows can deliver three. Use `Stream.grouped(200)` if each downstream element should be an array, then bound how many arrays can be written at once.

| Need | Choose | What can surprise you |
| --- | --- | --- |
| Let the producer run ahead | `Stream.buffer({ capacity })` | Counts elements, not bytes. Even a downstream `take(1)` can start extra work. [Push sources](#overload-semantics-at-a-glance) need their own limit. |
| Batch a finite file | `Stream.grouped(n)`; `rechunk(n)` to resize internal chunks instead | Both can flush a partial batch **before propagating an upstream failure**. |
| Bound waiting on a live feed | `Stream.groupedWithin(n, duration)` | Starts timing with input. Flushes on size, time or normal end, not on failure. |
| Stop at a byte or cost budget | `Stream.transduce(sink)` or `aggregateWithin` with a schedule | The Sink determines accumulation and leftovers. Decide what happens to one oversized item. |
| Limit simultaneous writes | `Stream.mapEffect(write, { concurrency: 4 })` | Ordered results don't force the commits to occur in order. |
| Limit work per second | `Stream.throttle` per chunk or `Stream.schedule` per element | Throttling shapes by default; `"enforce"` drops whole over-budget chunks. |
| Search after a pause in typing | `Stream.debounce(duration)` | Holds the latest chunk but emits just its last value. Don't debounce a sequence of edits that all matter. |

**Reconnect at a record boundary.** If a connection fails after `1` and its replacement starts with `2\n`, retrying only the bytes can invent the record `12`. Put `Stream.retry` around the reopened source **and** a fresh decoder, retry only transient failures and leave writes downstream. Resume after the last contiguous committed record or deduplicate replays. A restarted stream's first output resets the schedule, so a finite retry count need not bound total reconnects. If silence is failure, use `timeoutOrElse` with a failing fallback; `Stream.timeout` ends normally.

Details: [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures), [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides), [Adapting, leftovers, and repeatable batching](../concurrency/streaming-channels#adapting-leftovers-and-repeatable-batching), [Delivery and transaction semantics](../deep-dives/streaming-ingestion-without-accidental-buffering#delivery-and-transaction-semantics).

## Wire codec: JSON, NDJSON, or SchemaBinary

| Peer and input | Choose | Contract to test |
| --- | --- | --- |
| One public HTTP response | [JSON through a Schema](../data/schema-in-depth#2-serialization-codecs) | The transport delimits a document. For one large array, stream its elements with [JsonArray](../concurrency/streaming-channels#jsonarray). |
| Inspectable records from a file or socket | [Ndjson](../concurrency/streaming-channels#ndjson) | Plain decoding can emit valid lines before `NdjsonError`. `decodeSchema` rejects a **whole parsed chunk** on `SchemaError`. To continue past a bad field, parse first and validate per row. |
| One-way browser notifications | [Sse](../concurrency/streaming-channels#sse) | Event data is text. The decoder signals a numeric `retry:` directive as a `Retry` failure; the caller must reconnect. |
| Binary messages between services | [SchemaBinary](../concurrency/streaming-channels#schemabinary) | Default field ids allow compatible additions. Preserve ids across renames. `fingerprint: true` checks identical encoded layouts and adds hash overhead; use it when peers deploy together. |

**Which limit applies?** The `Ndjson` byte decoder has no default `maxLineBytes` (terminator excluded); the string decoder lacks this option. [HttpApi streaming requests](../interfaces/http-api#streaming-request-payloads) default to 1 MiB per NDJSON element (`maxElementBytes`). [RPC NDJSON](../interfaces/rpc#rpcserialization) uses `maxBufferSize` in decoded string code units, default `16 * 1024 * 1024`. For binary frames, `maxFrameSize` is unset on the raw decoder and defaults to 16 MiB in RPC. Limit the total request separately.

RPC has its own parsers. A malformed NDJSON line hits `NdjsonDecodeError`, not the streaming codec's `NdjsonError`. For binary RPC, the envelope is fingerprinted; `fingerprintPayloads` is off by default so payloads can evolve compatibly.

Changing [cluster runner serialization](../systems/cluster-sharding#transport-options) changes live traffic, not JSON in `SqlMessageStorage`. Test old stored records separately, including [EventLog](../systems/event-log-event-sourcing#eventjournal) payloads encoded with `SchemaBinary`.

## HttpClient vs HttpRouter vs HttpApi vs RPC

| Who sets the contract? | Choose | What remains your responsibility |
| --- | --- | --- |
| A third party specifies HTTP requests and responses | [HttpClient](../interfaces/http-client#three-failure-classes) | Distinguish transport, status and decode errors. Keep [withScope](../interfaces/http-client#response-lifetimes-and-withscope) and the overall timeout around body consumption too. |
| A webhook sender needs a custom response | [HttpRouter](../interfaces/http-server#httprouter) | Decode the request, check the caller and map failures to responses. |
| Public consumers rely on HTTP statuses and OpenAPI | [HttpApi](../interfaces/http-api#status-mapping-is-part-of-the-contract) | Declare the endpoints and implement handlers. Include input errors in the contract; an implicit `400` isn't automatically a typed client error. |
| Two services share typed procedures, possibly over several transports | [RPC](../interfaces/rpc#evolving-a-contract) | Agree on framing and versions. A [lost response](../interfaces/rpc#retried-mutations-need-a-ledger) doesn't tell the client whether the mutation committed. |

The HTTP and RPC families are unstable. Pin matching releases and test across versions before a rolling deployment.

### When the remote contract is GraphQL

Use the experimental [GraphQL client](../interfaces/graphql) against an existing endpoint, not to implement a server. By default, a non-empty `errors` array fails the call. For a dashboard that can still show some panels, pass `{ partial: true }` on a query or mutation. A successful HTTP response still needs non-null, decodable `data` to return `{ data, errors }`. Generate operations with [`@effect/graphql-generator`](../interfaces/graphql#graphql-generator) if `.graphql` documents own the contract.

## Retry vs repeat vs polling vs Workflow

| Why run again? | Choose | What stops it? |
| --- | --- | --- |
| A read failed transiently | `Effect.retry` around the read | Success, a non-retryable [cause](#recovery-operator-by-intent) or policy exhaustion. `retryOrElse` handles exhaustion, not failure of the schedule itself. |
| A successful maintenance job is due again | `Effect.repeat(schedule)` | Failure or schedule completion. On completion you get the schedule output. |
| A request succeeded but the job is still pending | [Poll with `repeat` and `Schedule.passthrough`](../concurrency/scheduling-time#polling-with-repeat-and-passthrough) | Stop on a terminal value or a budget. Use a Stream if the caller needs intermediate observations too. |
| The next attempt must survive deployment | [Activity.retry with a schedule](../systems/workflows-durable-execution#durable-retry-schedules) in a Workflow with persistent storage | Recorded attempt times let replay reconstruct the policy. A retry loop inside `execute` can start over. |

**Three retries can mean four calls.** The first run doesn't count as a recurrence. [Omitting the schedule](../concurrency/scheduling-time#shorthand-options-for-retry-and-repeat) gives zero delay even with `times`. A schedule's elapsed-time check can admit a delay longer than the remaining budget. Put [`Effect.timeout`](../deep-dives/failure-retry-fallback-and-interruption#where-the-timeout-sits-relative-to-retry) inside retry for a per-attempt limit, outside for the overall wait. Neither undoes a remote write.

**Can the wait start over?** By default [DurableClock.sleep](../systems/workflows-durable-execution#durableclock) returns immediately for zero. A positive wait up to and including 60 seconds runs inside an activity; losing the worker midway can restart the full delay. Longer waits schedule a wake-up and suspend. Use `inMemoryThreshold: 0` with a persistent engine if even a short positive wait needs that behavior.

Official guides: [Retrying](https://effect.website/docs/v4/error-management/retrying), [Using schedules](https://effect.website/docs/v4/scheduling/using-schedules), [Schedule cookbook](https://effect.website/docs/v4/scheduling/cookbook).

## Persistence vs EventLog vs Workflow vs Cluster

| What do you need after a crash? | Choose | What you won't get |
| --- | --- | --- |
| The last answer for a request | [Persistence](../tooling/persistence#persistence) for encoded `Exit` values, `PersistedCache` for a local cache in front | No atomic link to the operation producing the answer. |
| A job another worker can claim | [PersistedQueue](../tooling/persistence#persistedqueue) with its own `PersistedQueueStore` | `take` propagates a handler failure. Retry needs a later take; the job can end up dead-lettered. |
| Facts from which to rebuild a projection | [EventLog](../systems/event-log-event-sourcing#eventjournal) with a durable journal | Don't assume handler writes and the journal commit together. Check the backend. |
| Progress on an approval process | [Workflow](../systems/workflows-durable-execution#replay-versioning-and-rollout) | Replay starts the body from the beginning. Recorded activity results are reused; an unrecorded external write can repeat. |
| Routing to the current owner of a budget | [Cluster](../systems/cluster-sharding#messagestorage) sharding and an Entity | Even persisted messages don't save an entity's `Ref`. Store balances separately. |

For restart recovery, verify the actual storage Layer. [`ClusterWorkflowEngine.layer`](../systems/cluster-sharding#clusterworkflowengine) needs **`Sharding` and `MessageStorage`**, not `Persistence`. It uses cluster messages for runs, activity results and wake-ups. A memory store cannot recover them after process loss.

**What if the worker dies after sending the email?** An [outbox](../interfaces/sql#external-effects-after-commit-outbox) commits the business change and the *intent* to send together, not the delivery. Reuse the same key at a recipient that deduplicates, or [reconcile an unknown outcome](../deep-dives/durability-and-distribution-ladder#classify-every-outcome-of-an-external-write) before resending.

## Test tool by claim

Pick the tool by the claim you need to prove; each is evidence for that claim and nothing beyond it.

| Claim under test | Tool | It does not prove |
| --- | --- | --- |
| A delay, timeout, retry spacing, or TTL behaves as specified | `TestClock` inside `it.effect`: fork, adjust, join | that a real driver or OS timer honors the same timing |
| Orchestration, typed failures, interruption, cleanup | `it.effect` plus replacement Layers; assert on `Exit` | the real adapter's behavior |
| `Console.*` output / `Effect.log*` records | `TestConsole` / a capturing test `Logger` | each other |
| Reproducible crypto-service random bytes and UUIDs | A seeded [`SecureRandom`](../tooling/testing-dev-tooling#deterministic-crypto-in-tests) layer beside the host [crypto](../interfaces/cryptography) layers | cryptographic security of the seeded test generator; `Random` operations use a separate seed |
| A rule holds on sampled decoded values | `Arbitrary.schema` via `it.effect.prop` | a universal proof, or rejection of malformed wire input |
| A codec decodes, encodes, and round-trips | `TestSchema` | cross-field rules the schema does not state |
| HTTP codecs, routing, middleware, status mapping | `HttpApiTest.groups` | arbitrary malformed requests, sockets or disconnect behavior |
| RPC handlers, middleware and streaming | `RpcTest.makeClient` | serialization, framing or transport |
| Two views share a read without crossing accounts | [HtmlPlay plus a counter below the Query cache](../deep-dives/effect-ui-shared-state-and-remote-data#choose-a-test-that-can-catch-the-mistake) | real browser focus or layout |
| An adapter works against a real dependency | `layer(L, { excludeTestServices: true })` or `it.live`, with a scoped real fixture | that the packaged entry point starts, serves, and shuts down |
| Durable orchestration and storage *contracts* | `WorkflowEngine.layerMemory`, `Persistence.layerMemory`, `KeyValueStore.layerMemory` | durability across a restart |
| `E` and `R` are exactly what the contract says | `expectTypeOf` under the type checker | any runtime behavior |
| The shipped artifact starts, serves, and stops | launch the built bundle or container | — |

Details: [Testing & Dev Tooling](../tooling/testing-dev-tooling), [In-memory test runtimes shipped with Effect](../tooling/testing-dev-tooling#in-memory-test-runtimes-shipped-with-effect), [Model the proof before writing the test](../deep-dives/testing-an-effect-application#model-the-proof-before-writing-the-test), [The built-artifact lane](../deep-dives/testing-an-effect-application#the-built-artifact-lane).

## Host and runtime ownership

A platform Layer says how a capability is implemented; the host decides who owns the runtime, what cancels work, and whether cleanup is awaited.

| Host | Runner and owner | What cancels work | What it cannot promise | Avoid |
| --- | --- | --- | --- | --- |
| Node / Bun / Deno process | one platform `runMain` at the root; the launched Layer's scope owns everything | SIGINT and SIGTERM interrupt the main fiber; finalizers run before exit | surviving SIGKILL or an expired grace period | `process.exit()` in application code |
| Web-standard handler (serverless, edge) | `HttpRouter.toWebHandler` starts building eagerly; await `ready()` before admission | `request.signal` requests interruption; a streamed body can keep the request scope open | that the host awaits `dispose()` or keeps the isolate alive | leaving response streams unread and uncancelled |
| Request-scoped MCP on a serverless host | `McpServer.layerHttpRequestScoped`; each POST owns its server | the request ending closes its server scope | sessions, subscriptions, or background work past the request | using long-lived `layerHttp` fibers in a request-bound host |
| Foreign framework callback (Express, Hono, UI, plugin API) | one `ManagedRuntime`, created and warmed at boot, disposed by the host's shutdown hook | nothing, unless you forward the host's `AbortSignal` with `{ signal }` and stop admission yourself | a drain: `dispose()` interrupts managed fibers and awaits cleanup before releasing the Layer, rather than letting requests finish normally | a runtime per request |
| Browser page | `BrowserRuntime.runMain` | a non-persisted `pagehide` | completion of asynchronous finalizers or network flushes | relying on a final flush |
| Worker thread or IPC worker | the parent's scope around `Worker.run`; the worker side runs a `WorkerRunner` | the parent scope closing requests shutdown | cleanup beyond the adapter's grace period, or forced termination by the browser adapter | unscoped spawns |
| CLI | `Command.run` handed to the platform `runMain` | as a process | — | a second runner inside a command handler |
| Test | `it.effect` per test, `it.layer` for shared fixtures | closing the test or suite scope, respectively | that `TestClock` controls native timers | claiming host behavior from fakes |

If a host can disappear after replying, hand off work durably **before** replying. A longer-lived fiber in the same process won't suffice. Details: [Choosing a host](../interfaces/platform-runtime-hosts#choosing-a-host), [The host matrix](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#the-host-matrix), [Choose the correct runtime edge](../deep-dives/anatomy-of-a-real-effect-application#choose-the-correct-runtime-edge).

## More choosers on their owning pages

| Decision | Owning section |
| --- | --- |
| Which Schema decode runner, by who consumes the failure | [Decoding and encoding — pick your result style](../data/schema#1-decoding-and-encoding-pick-your-result-style) |
| Optional key, `undefined`, `null`, or `Option` on the wire | [Optional fields, null, and Option](../data/schema-in-depth#6-optional-fields-null-and-option) |
| A setting is required, optional, or defaulted | [Deciding required, optional, and defaulted](../foundations/configuration-secrets#deciding-required-optional-and-defaulted) |
| `Config.withDefault` vs `ConfigProvider.orElse` vs `Config.orElse` | [Absence is not malformed input](../foundations/configuration-secrets#absence-is-not-malformed-input) |
| Log, span, or metric | [Which signal answers which question](../operations/observability#which-signal-answers-which-question) |
| Direct OTLP, the OpenTelemetry SDK bridge, or Prometheus | [One export path per signal](../operations/telemetry-export#one-export-path-per-signal) |
| RPC transport: HTTP, WebSocket or socket, worker, stdio | [RpcServer](../interfaces/rpc#rpcserver) |
| Cluster runner transport and serialization | [Transport options](../systems/cluster-sharding#transport-options) |
| Combining or splitting streams: `merge`, `zip`, `partition`, `broadcast` | [Combining and splitting streams](../concurrency/streaming-channels#4-combining-and-splitting-streams) |
| Stream recovery: `catch*`, `retry`, `timeout`, `timeoutOrElse` | [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures) |
| Workflow finalizer, compensation, or scope finalizer | [Finalizers, compensation, and cancellation](../systems/workflows-durable-execution#finalizers-compensation-and-cancellation) |
| Which durability rung | [A compact selection guide](../deep-dives/durability-and-distribution-ladder#a-compact-selection-guide) |
| Five kinds of order under concurrency | [Five kinds of order](../deep-dives/structured-concurrency-through-a-bounded-worker#five-kinds-of-order) |
| `Match.exhaustive` vs `Match.orElse` | [Closing a matcher](../data/functional-toolkit#closing-a-matcher) |

## A compact selection order

0. Is this outcome a result or a failure? A correct negative answer belongs in `A`; a condition some caller needs its own policy for belongs in `E`; a broken invariant is a defect; a departed caller is interruption.
1. Is this just data? Start with `Option`, `Result`, Array, Chunk, or Iterable. Keep pure, synchronous, dependency-free transformations as plain functions.
2. Is it one lazy operation? Use `Effect<A, E, R>`, model expected failure in `E`, and choose the constructor by the wrapped code's failure convention. Forward the `AbortSignal` when supported.
3. Does it need something? Put it in `R`; provide one value with `provideService`, a graph with a Layer, and the live graph once at the edge.
4. Does it hold something open? Name the owner: one operation (`acquireUseRelease`), a region (`Effect.scoped`), a Layer, or a stream. For a fiber, name the owner before choosing the fork.
5. Is it a sequence that requires asynchronous pulls or cleanup? Choose Stream. Bound every stage and choose batch size separately from buffer capacity.
6. Is state shared? Choose by [what must update together](#ref-vs-synchronizedref-vs-subscriptionref-vs-transactions) or [which screen owns it](#who-owns-ui-state).
7. Is coordination involved? Classify the communication first — current value or events, once or repeatedly, one consumer or all, and the overload policy — then choose Deferred/Latch for signals, Queue for work distribution, PubSub for fan-out, Semaphore for a quota, and Pool for owned reusable resources.
8. Is work repeated? Measure the waste shape: one effect (`Effect.cached`), the same key (`Cache`), or many keys at once (`RequestResolver`).
9. Is the boundary remote? Choose HttpClient for outbound calls, HttpRouter for low-level inbound HTTP, HttpApi for REST contracts, and RPC for typed procedures; then choose the wire codec by who the peer is and how the two sides are deployed.
10. Must state or progress survive restart? [Choose what to persist](#persistence-vs-eventlog-vs-workflow-vs-cluster): a result, a job, facts, or steps. Choose Cluster for placement.
11. Who runs it? One platform `runMain` per process, one `ManagedRuntime` per foreign host, a request scope per Web handler call — and a runner that keeps cancellation distinct when the host can represent it.
12. How will you know? Pick the test tool by the claim, and finish with the [Review Checklists](review-checklists).
