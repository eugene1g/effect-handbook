# Caching & Batching

Caching reuses an answer; batching combines independent questions into fewer calls. `Cache` stores both successful and failed lookup `Exit` values, while `ScopedCache` also owns entry lifetimes. `Request` and `RequestResolver` let you batch without caching. Equal requests still reach a plain resolver as separate entries.

> **Official example:** The release-matched [`ai-docs` batching example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/05_batching) builds a batched `RequestResolver`.

> **Official guide:** [Batching](https://effect.website/docs/v4/batching). The guides on `effect.website` track development rather than this edition's audited release. See [RequestResolver](#requestresolver) for the exact conditions that form a batch here.

## Which problem do you have?

Repeated work shows up on a dashboard as "too many HRIS calls", but it has several shapes, and each tool fixes exactly one of them. Measure first — hit ratio, lookup count per request, resolver batch size — then pick the smallest tool.

| Waste shape | What the measurement looks like | Tool | Why the neighbors do not help |
| --- | --- | --- | --- |
| **One expensive effect, no key** — load all comp bands, fetch a service token | The same effect runs once per caller instead of once per freshness window | [`Effect.cached` / `cachedWithTTL`](#caching-a-single-effect) | A keyed cache is machinery you do not need |
| **Repeat lookup** — the same key again inside a freshness window | Lookup count ≈ request count; the same keys recur | [`Cache`](#cache): key, capacity, TTL | Batching shrinks one burst; it remembers nothing afterwards |
| **Cold stampede** — many callers, same key, nothing warm yet | A burst of identical lookups at startup or right after expiry | Already solved by `Cache.get`: concurrent misses for one key share a single lookup. No promise map or lock needed | — |
| **N+1** — many *different* keys at once that the backend could answer together | Lookups scale with rows; every backend call carries one id | [`RequestResolver`](#requestresolver) + `Effect.request` | A cache cannot help: remembering `L4` does nothing for `L5` and `L6` |
| **Entries own resources** — a connection per tenant shard | Handles leak or linger after eviction | [`ScopedCache`](#scopedcache) if removal can close the handle; [RcMap](../concurrency/concurrency-coordination#rcmap) if active borrowers must keep it open | `Cache` drops the value without releasing it |
| **Results must survive a restart** | Cold start repeats work another instance already did | `RequestResolver.persisted` or [PersistedCache](../tooling/persistence#persistedcache) | In-memory caches die with the process |

**Single-flight is not batching.** For concurrent requests `L4, L5, L4`, a cache alone starts two cold lookups. A plain batch resolver can make one backend call but must answer three entries. Combine the two with `RequestResolver.withCache` or `RequestResolver.asCache` and a cold batch need only answer `L4` and `L5`. Build the cache or resolver once and share it; allocating one per call defeats both strategies.

For the neighboring choices (`Resource`, `Pool`, `Semaphore`) see [Cache vs ScopedCache vs Resource vs RequestResolver](../reference/choosing-effect-primitives#cache-vs-scopedcache-vs-resource-vs-requestresolver).

If a screen still shows old data after a write, check both layers. Even when a [reactive read](../systems/reactivity-atom#reactivity) or [Effect UI query](../deep-dives/effect-ui-shared-state-and-remote-data) reruns, it may still hit a separate `Cache`. Invalidate the underlying entry before asking the screen to reload.

## Caching a single Effect

`effect/Effect` — stable

`Effect.cached(effect)` has the type `Effect<Effect<A, E, R>>`: running the *outer* effect creates a memo cell and returns a handle; the first evaluation of the *handle* runs the work, and later and concurrent evaluations share that one stored `Exit`.

**Mental model.** A lazy, single-slot, single-flight cache with no key. Construct it once where the owner lives — usually a `Layer` — and hand out the handle.

```ts
import { Context, Effect, Exit, Layer, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {}) {}

declare const loadAllCompBands: Effect.Effect<ReadonlyMap<string, number>, HrisUnavailable>

export class CompBands extends Context.Service<CompBands, {
  readonly all: Effect.Effect<ReadonlyMap<string, number>, HrisUnavailable>
  readonly invalidate: Effect.Effect<void>
}>()("app/CompBands") {
  static readonly layer = Layer.effect(
    CompBands,
    Effect.gen(function*() {
      // Yield the outer effect ONCE; every caller of `all` shares the inner handle.
      const [all, invalidate] = yield* Effect.cachedInvalidateWithTTL(loadAllCompBands, "5 minutes")
      return { all, invalidate }
    })
  )
}

// Exit-based TTL: successes live 5 minutes; failures and interruptions are not retained.
export const makeCompBandsHandle = Effect.cachedWithTTL(
  loadAllCompBands,
  (exit) => Exit.isSuccess(exit) ? "5 minutes" : 0
)
```

| API | Keeps the result | Reset |
| --- | --- | --- |
| `Effect.cached(e)` | For as long as the handle lives | None |
| `Effect.cachedWithTTL(e, ttl)` | For `ttl`, a `Duration.Input` **or** `(exit) => Duration.Input` | Expiry, read from the `Clock` — `TestClock.adjust` controls it in tests |
| `Effect.cachedInvalidateWithTTL(e, ttl)` | For `ttl`, a `Duration.Input` **or** `(exit) => Duration.Input` | Expiry, or the returned `invalidate` effect. Existing waiters still get the in-flight result; new callers start a fresh run, and the old run cannot overwrite it. |

- **Yield the outer effect once and share the handle.** `yield* Effect.cached(load)` at every call site builds a fresh, empty cell each time and caches nothing. The handle still requires `R`, but the caller starting a run supplies the context for everyone who shares its answer. Don't share a single token handle across accounts.
- **Failures are stored — interruptions are not.** With `Effect.cached` or a fixed-TTL `cachedWithTTL`, a transient `HrisUnavailable` is replayed to every caller until expiry, which for `cached` is never. Branch on the `Exit` and return `0` for non-success so the next caller retries. Interrupted computations are never cached: the pending work is interrupted only after every waiting caller has been interrupted (abandonment), and the next caller then starts a fresh computation.
- **`Cache` applies the same abandonment rule**: an interrupted `Cache.get` lookup is never retained; the next caller starts fresh.
- **Reach for [`Cache`](#cache) as soon as there is a key**, and for [`Resource`](../foundations/services-context-layers#resource) when the value needs scheduled refresh or owns a resource.

Official guide: [Caching Effects](https://effect.website/docs/v4/caching/caching-effects).

## Cache

`effect/Cache` — stable

Effectful memoization table with bounded capacity and optional TTL. A lookup effect is provided at construction; the cache handles concurrent requests, LRU eviction, and TTL expiry. When several fibers ask for an absent key at once, the lookup runs once and all of them await its result.

**Mental model.** Each entry holds a lookup fiber. The first `get` on a missing key starts it; later callers join it or read its completed `Exit`. A hit with `get`, `getOption`, or `getSuccess` moves even a pending or failed entry to the end of the eviction order. `has` does not. Capacity bounds entries, **not concurrent work**: eviction or invalidation can detach a pending entry while its waiters still receive the old answer. A new `get` can then start a second lookup.

| Lookup outcome | Stored? | Consequence |
| --- | --- | --- |
| Success | Yes, until its TTL passes or it is evicted | Later `get` calls are hits |
| Typed failure or defect from the returned effect | **Yes, for the same fixed TTL** | Every caller receives the stored failure without a new lookup — protection against a stampede on a failing backend, and a recovery delay if the TTL is long (see [Failure and freshness policy](#failure-and-freshness-policy)) |
| Interruption | No — interrupted results are never cached | Concurrent callers share the lookup; the lookup is interrupted only once every waiting caller has been interrupted (abandonment). A call made while the abandoned computation is still finalizing starts a fresh lookup. Keep lookups safe to interrupt and to repeat |

The TTL starts at lookup completion and uses the `Clock`. A hit does not extend it. Keep `lookup` and `timeToLive` callbacks total: throwing while *constructing* the lookup effect or calculating its TTL defects the call without installing a new completed entry. Use `Effect.fail` for a typed lookup error.

```ts
import { Cache, Effect } from "effect"

// CompBand describes the salary range for a job level (e.g. L3, L4, L5).
// Fetching from the HRIS is slow; cache bands for 30 minutes so every
// render of the org chart hits memory instead of the API.
interface CompBand {
  readonly level: string
  readonly minSalary: number
  readonly midSalary: number
  readonly maxSalary: number
}

const fetchCompBandFromHris = (level: string): Effect.Effect<CompBand, string> =>
  Effect.suspend(() => {
    const bands = new Map<string, CompBand>([
      ["L3", { level: "L3", minSalary: 90_000, midSalary: 105_000, maxSalary: 120_000 }],
      ["L4", { level: "L4", minSalary: 120_000, midSalary: 140_000, maxSalary: 160_000 }],
      ["L5", { level: "L5", minSalary: 160_000, midSalary: 185_000, maxSalary: 210_000 }]
    ])
    const band = bands.get(level)
    return band
      ? Effect.succeed(band)
      : Effect.fail(`No comp band found for level ${level}`)
  })

const program = Effect.gen(function*() {
  const compBandCache = yield* Cache.make<string, CompBand, string>({
    capacity: 50,           // at most 50 levels cached at once
    timeToLive: "30 minutes", // bands re-fetched after 30 min
    lookup: fetchCompBandFromHris
  })

  // First call hits the HRIS; second call is instant (cache hit)
  const l4Band = yield* Cache.get(compBandCache, "L4")
  const l4Again = yield* Cache.get(compBandCache, "L4") // no HRIS hit
  console.log(l4Band, l4Again)

  // Force a fresh HRIS lookup after a comp cycle update
  yield* Cache.refresh(compBandCache, "L4")

  // Invalidate a single level after an out-of-cycle band change
  yield* Cache.invalidate(compBandCache, "L5")

  // Inspect cache state
  const size = yield* Cache.size(compBandCache)
  const keys = yield* Cache.keys(compBandCache)
  console.log(`${size} bands cached, levels:`, [...keys])
})
```

### Keys are logical values

`Cache` stores entries in a `MutableHashMap`, so keys are compared with Effect's `Equal` and `Hash`. That comparison is structural for primitives, plain objects, arrays, dates, and `Data`/`Schema` classes alike: two separately built `{ region: "us", level: "L4" }` values address the same entry. Identity problems therefore come from the *input*, not from object references — `"L4"`, `"l4"`, and `" L4 "` are three keys, and so are `hris.example` and `HRIS.example`.

1. **Normalize where raw input enters** (trim, case-fold, canonical URL, sorted id list), so equal real-world things become equal values before anything looks them up.
2. **Carry the key as a small value class** — `Data.Class` or `Schema.Class` — so the type says "this is a stable identity", there is one constructor to normalize in, and nobody passes a whole employee record as a key.

```ts
import { Cache, Data, Effect } from "effect"

class BandKey extends Data.Class<{ readonly region: string; readonly level: string }> {
  // Use this factory at ingress; `new BandKey(...)` bypasses normalization.
  static fromInput(region: string, level: string): BandKey {
    return new BandKey({ region: region.trim().toLowerCase(), level: level.trim().toUpperCase() })
  }
}

declare const fetchBandMidpoint: (key: BandKey) => Effect.Effect<number>

export const program = Effect.gen(function*() {
  const midpoints = yield* Cache.make({ capacity: 500, timeToLive: "30 minutes", lookup: fetchBandMidpoint })

  yield* Cache.get(midpoints, BandKey.fromInput("US", "l4")) // lookup
  yield* Cache.get(midpoints, BandKey.fromInput(" us ", "L4")) // hit — same logical key
})
```

- **Keep keys small and immutable.** Hashing and equality walk the key's structure, and a key mutated after insertion may never be found again.
- **Symptom of a skipped step:** a low hit ratio and duplicate lookups for keys that look identical in the logs.
- To opt a value *out* of structural comparison, wrap it with `Equal.byReference`.

### Key API surface

| Function | What it does |
| --- | --- |
| `Cache.make({ lookup, capacity, timeToLive? })` | Create a cache. `timeToLive` accepts `Duration.Input` (e.g. a duration string or milliseconds); omitted means no time-based expiry. |
| `Cache.makeWith(lookup, { capacity, timeToLive: (exit, key) => Duration.Input })` | Dynamic TTL — vary per key or per outcome. A zero TTL means "share the in-flight lookup, retain nothing afterwards". |
| `Cache.get(cache, key)` | Get or compute. Concurrent misses share one lookup. |
| `Cache.getOption(cache, key)` | Read without starting a lookup. Returns `None` if absent/expired, awaits an existing pending entry, returns `Some<A>` on success, and fails with the cached lookup error on failure. |
| `Cache.getSuccess(cache, key)` | Non-blocking peek: `Some<A>` only for an entry that has already resolved successfully; `None` for missing, expired, pending, or failed entries. Never fails. |
| `Cache.refresh(cache, key)` | Force and await a new lookup. An existing entry stays readable while valid; a missing key gets a pending entry that `get` can join. Concurrent `refresh` calls are not deduplicated. |
| `Cache.invalidate(cache, key)` | Remove one entry, whatever its outcome. |
| `Cache.invalidateWhen(cache, key, predicate)` | Wait for an existing lookup and remove its entry only if it still owns the key and its *successful* value matches. Returns `false` for a missing entry, failure, or replacement. |
| `Cache.invalidateAll(cache)` | Clear everything. |
| `Cache.set(cache, key, value)` | Manually populate an entry (useful for seeding). |
| `Cache.has(cache, key)` | Check for an unexpired entry without lookup. |
| `Cache.size` / `keys` / `values` / `entries` | Expiry is lazy: `size` counts stored entries, even expired ones. **Consuming** the iterables from `keys`, `values`, or `entries` drops entries expired at the time the effect ran. `values` and `entries` list only successes. |

> **Services are not keys.** By default `Cache.make` requires the lookup services at construction. `requireServicesAt: "lookup"` moves the requirement to `get` and `refresh`. In either mode the starting caller's context overlays the construction context, and a hit does not re-run the lookup with the next caller's services. Include the tenant and other result-changing inputs in the key, or scope the cache to callers allowed to share answers.

### Failure and freshness policy

**A fixed TTL applies to failures too.** If `HrisUnavailable` is cached at 09:00 for thirty minutes and the HRIS recovers at 09:01, a retry at 09:02 still sees the failure unless the entry was removed or replaced. Retrying `Cache.get` can just replay that failure. Retry *inside* `lookup` to share one retry budget, or give failures their own lifetime with `Cache.makeWith`:

```ts
import { Cache, Effect, Exit, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {}) {}

declare const fetchBandMidpoint: (level: string) => Effect.Effect<number, HrisUnavailable>

export const makeMidpointCache = Cache.makeWith(fetchBandMidpoint, {
  capacity: 500,
  // Long for successes, short for failures. The key is available as the second argument.
  timeToLive: (exit) => Exit.isSuccess(exit) ? "30 minutes" : "5 seconds"
})
```

| Failure TTL | Behavior | Choose it when |
| --- | --- | --- |
| Same as success (the `Cache.make` default) | The failure is served for the full TTL | A negative answer is just as stable as a positive one, e.g. a missing level in a published pay scale |
| Short (seconds) | Callers share one failure briefly, then the next caller retries | The backend needs time to recover but callers should see recovery soon |
| Zero | Concurrent callers share the in-flight lookup; the next caller starts a new one | The lookup is cheap, or an outer retry policy already paces the calls |

**TTL is a deadline; invalidation is an event.** When something tells you an entry is wrong *now* — a comp-band update arrived, a retry path just saw a transient failure — call `Cache.invalidate` (any outcome), `Cache.invalidateWhen` (successful values only), or `Cache.refresh` (replace while readers keep the old value). Do not shorten the TTL to approximate an event you could have handled.

> **Refresh is not a write barrier.** A refresh started against an existing entry can repopulate an invalidated key or overwrite a newer `set` when it finishes. A cacheable failure replaces the old success too; zero TTL drops the entry, and interruption does not publish a replacement. Serialize refreshes with writes or key by revision if an older read must never win. For a refresh started on a *missing* key, the pending entry is already in the table: its completion cannot displace a later `set`.

### Testing a cache deterministically

Count lookups with a `Ref`, move time with `TestClock`, and hold a lookup open with a `Deferred` instead of a sleep. The first test checks that expiry is inclusive: at exactly five seconds, the next read retries.

```ts
import { assert, describe, it } from "@effect/vitest"
import { Cache, Deferred, Effect, Exit, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"

describe("band midpoint cache", () => {
  it.effect("retries a failure after its own TTL, keeps a success for the long one", () =>
    Effect.gen(function*() {
      const lookups = yield* Ref.make(0)
      const cache = yield* Cache.makeWith(
        (_level: string) =>
          Ref.updateAndGet(lookups, (n) => n + 1).pipe(
            Effect.flatMap((n) => n === 1 ? Effect.fail("HrisUnavailable" as const) : Effect.succeed(140_000))
          ),
        { capacity: 10, timeToLive: (exit) => Exit.isSuccess(exit) ? "30 minutes" : "5 seconds" }
      )

      assert.isTrue(Exit.isFailure(yield* Effect.exit(Cache.get(cache, "L4"))))
      yield* TestClock.adjust("4 seconds")
      assert.isTrue(Exit.isFailure(yield* Effect.exit(Cache.get(cache, "L4")))) // replayed
      assert.strictEqual(yield* Ref.get(lookups), 1)

      yield* TestClock.adjust("1 second") // failure TTL reached
      assert.strictEqual(yield* Cache.get(cache, "L4"), 140_000)
      yield* TestClock.adjust("29 minutes")
      assert.strictEqual(yield* Cache.get(cache, "L4"), 140_000)
      assert.strictEqual(yield* Ref.get(lookups), 2)
    }))

  it.effect("collapses concurrent cold gets into one lookup", () =>
    Effect.gen(function*() {
      const lookups = yield* Ref.make(0)
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const cache = yield* Cache.make({
        capacity: 10,
        lookup: (_level: string) =>
          Ref.update(lookups, (n) => n + 1).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.as(140_000)
          )
      })

      const callers = yield* Effect.forkChild(
        Effect.all([Cache.get(cache, "L4"), Cache.get(cache, "L4"), Cache.get(cache, "L4")], {
          concurrency: "unbounded"
        })
      )
      yield* Deferred.await(started) // the lookup is running; no caller has a value yet
      assert.strictEqual(yield* Ref.get(lookups), 1)

      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(yield* Fiber.join(callers), [140_000, 140_000, 140_000])
      assert.strictEqual(yield* Ref.get(lookups), 1)
    }))
})
```

`TestClock` is provided by `it.effect`; see [TestClock](../tooling/testing-dev-tooling#testclock) for the clock itself.

**When to use:** effectful computation (HTTP call, expensive decode) hit by many callers with the same keys, where you want deduplication of in-flight requests plus time-bounded staleness.

Official guide: [Cache](https://effect.website/docs/v4/caching/cache) (it shows `timeToLive` as a required option; the API makes it optional and defaults to no expiry).

## ScopedCache

`effect/ScopedCache` — stable

`ScopedCache` gives each lookup its own `Scope`, so `Effect.acquireRelease` inside `lookup` ties cleanup to the entry. Closing the cache's outer scope releases the remaining entries.

**The entry owns the connection, not the reader.** `ScopedCache.get` does not take a lease. Another fiber can evict, replace, or invalidate the connection while your query is running. Use [RcMap](../concurrency/concurrency-coordination#rcmap) for a shared resource that must stay open through each borrower's scope. The example below finishes the query before invalidating the entry.

```ts
import { ScopedCache, Effect, Scope } from "effect"

// A live streaming connection to a payroll-system tenant shard.
interface PayrollShardConn {
  readonly query: (sql: string) => Effect.Effect<unknown[]>
  readonly close: Effect.Effect<void>
}

const openPayrollConn = (
  shardId: string
): Effect.Effect<PayrollShardConn, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const conn: PayrollShardConn = {
        query: (sql) => Effect.succeed([{ shardId, sql }]),
        close: Effect.sync(() => console.log(`closing payroll shard ${shardId}`))
      }
      console.log(`opened payroll shard ${shardId}`)
      return conn
    }),
    (conn) => conn.close
  )

const program = Effect.scoped(
  Effect.gen(function*() {
    // ScopedCache itself needs a Scope — it's scoped!
    const cache = yield* ScopedCache.make<string, PayrollShardConn>({
      capacity: 10,
      timeToLive: "5 minutes",
      lookup: (shardId) => openPayrollConn(shardId)
    })

    // Connection is opened lazily and kept alive while the entry exists
    const conn = yield* ScopedCache.get(cache, "us-west-2")
    const rows = yield* conn.query("SELECT employee_id, gross_pay FROM payroll_run")
    console.log(rows)

    // Invalidating the shard closes its scope → conn.close runs
    yield* ScopedCache.invalidate(cache, "us-west-2")
  })
)
// When the outer Effect.scoped closes, any remaining shard connections are released.
```

> **Warning:** If your value has no resources to release, use `Cache` instead. `ScopedCache` runs scope machinery on every entry. Reach for it only when your lookup calls `Effect.acquireRelease`, opens a socket, or otherwise needs cleanup on eviction.

Use `ScopedCache.makeWith({ lookup, capacity, timeToLive: (exit, key) => ... })` for a [per-outcome TTL](#failure-and-freshness-policy). Unlike `Cache.makeWith`, it takes **one options object**. `requireServicesAt: "lookup"` moves the lookup's service requirements to `get` and `refresh`, but the cache still needs an owning `Scope` at construction. The [key rules](#keys-are-logical-values) are the same as for `Cache`, but cleanup changes the tradeoffs:

- **Expiry is lazy.** Five minutes after acquisition, the connection may still be open. A read that detects expiry, a `keys` / `values` / `entries` scan, eviction, explicit removal, or owner shutdown releases it. `size` does not sweep. Even a zero TTL is not a close timer.
- **Replacement closes the old scope.** A refresh of an existing entry can replace a later `set` or repopulate an invalidated key. Even a failed refresh can replace the old resource with a cached failure; an interrupted refresh closes its new scope instead. `set` installs a value in an empty scope — it does not transfer any existing finalizer. Acquire managed resources in `lookup`.
- **Waiters share a miss.** Interrupting one waiter leaves the lookup running for the others. When the last waiter leaves, the pending entry is detached and the lookup interrupted. A missing-key `refresh` goes through `get` too.
- **Bulk shutdown attempts every release.** `invalidateAll` clears the map before closing scopes concurrently, so a finalizer that repopulates the open cache creates a new entry. Owner shutdown instead marks the cache closed: future `get`, `set`, `refresh` and invalidations interrupt, and a late lookup cannot publish into it. Both shutdown paths propagate combined release defects. Expiry and capacity eviction log cleanup defects at `References.UnhandledLogLevel` rather than failing unrelated readers.

**Lookups are not traced under the caller's span.** An entry is shared by every later caller, so a lookup does not inherit the span active when `get` or `refresh` triggered it; spans created inside the lookup become children of the span that was active when the cache was constructed, if any, and the entry's finalizers do not keep the first caller's span alive. A caller that needs the wait in its own trace wraps the `get` in `Effect.withSpan`, which times the wait without parenting the shared lookup.

**When to use:** the cached value owns a resource whose lifetime can follow entry removal rather than an exact deadline or a caller's scope.

## Request

`effect/Request` — stable

`Request<A, E, R = never>` describes one lookup, not an effect to run. Its fields carry the input; its type records success `A`, error `E`, and the services `R` required from the caller of `Effect.request`. For `Request.Class` the input fields come first, so `R` is the optional **fourth** parameter. The resolver can read those services from `entry.context`.

**Mental model.** A record in a to-do list processed in bulk by a resolver. Multiple fibers each add their own request; when the resolver runs it receives the whole batch and completes each entry exactly once via `entry.completeUnsafe(exit)`.

```ts
import { Request } from "effect"

// Option 1: Request.Class — the idiomatic, typed constructor.
// First type param = field shape, second = success type, third = error type.
class GetEmployeeById extends Request.Class<
  { readonly id: number },
  Employee,
  EmployeeNotFound
> {}

// Option 2: for tagged unions, use Request.TaggedClass.
// The tag is automatically set as _tag; remaining fields come from the shape param.
class GetManagerById extends Request.TaggedClass("GetManagerById")<
  { readonly id: number },
  Manager,
  EmployeeNotFound
> {}

// Constructing requests — fields are passed to the constructor as an object
const req = new GetEmployeeById({ id: 42 })
console.log(req.id) // 42

// Type utilities
type EmployeeSuccess = Request.Success<GetEmployeeById> // Employee
type EmployeeError   = Request.Error<GetEmployeeById>   // EmployeeNotFound
```

Key APIs: Request.Class, Request.TaggedClass, Request.tagged, Request.of, Request.complete, Request.succeed, Request.fail, Request.Success, Request.Error, Request.Services, Request.Result

The completion helpers are Effect-returning counterparts of `entry.completeUnsafe(exit)`, so they drop straight into `Effect.forEach` inside a resolver:

| Helper | Completes the entry with |
| --- | --- |
| `Request.succeed(entry, value)` | A success |
| `Request.fail(entry, error)` | A typed failure |
| `Request.failCause(entry, cause)` | A full `Cause` (defects, interruption) |
| `Request.complete(entry, exit)` | An `Exit` you already hold |
| `Request.completeEffect(entry, effect)` | Runs the effect and completes with its success or typed failure. A defect or interruption escapes the helper; use `Effect.exit` and `Request.complete` to deliver a full `Exit` to just this entry. |

Only the first completion resumes the caller. Complete each entry exactly once: resolver wrappers can still observe later completions.

Requests are structural values: the constructors copy the input's own enumerable string and symbol properties, and `Equal.equals` and `Hash` read those same own enumerable fields (non-enumerable and inherited properties are ignored), whatever order they were supplied in, so two `new GetEmployeeById({ id: 42 })` values are the same key for `RequestResolver.withCache`. The comparison reads fields only, not the class — give requests that share a field shape and a cache a `_tag` (`Request.TaggedClass`).

**When to use:** building a `RequestResolver`. `Request` is the typed declaration of what each resolver call produces; it is rarely used in isolation.

## RequestResolver

`effect/RequestResolver` — stable

Executes batches of `Request` values. The resolver receives pending entries, fetches data (ideally in one backend call), then completes every entry with its own `Exit`. `Effect.request` returns that entry's result to the requesting fiber.

**What actually forms a batch.** `Effect.forEach` and `Effect.all` have no `batching` option. Requests that pass the cache check join a pending batch by **resolver instance** and [grouping key](#resolver-combinators). The window closes when the delay completes or `batchN` fills the batch. The next window can open while the first backend call is still running.

With a plain resolver, the default `Effect.yieldNow` delay, no other callers, and `get` issuing its request immediately, expect:

| Call site | Batches the resolver sees for ids `1, 2, 3` |
| --- | --- |
| `Effect.forEach(ids, get)` (sequential) | `[1]`, `[2]`, `[3]` — each request suspends its fiber until it is answered, so nothing else can join |
| `Effect.forEach(ids, get, { concurrency: 2 })` | `[1, 2]`, `[3]` — the concurrency limit caps the batch size |
| `Effect.forEach(ids, get, { concurrency: "unbounded" })` | `[1, 2, 3]` |

`RequestResolver.setDelay("10 millis")` widens the window for unrelated callers sharing a resolver. The first caller pays the delay unless the batch fills early. Sequential requests in one fiber still cannot overlap.

```ts
import { Context, Effect, Exit, Layer, Request, RequestResolver, Schema } from "effect"

// --- Domain errors --------------------------------------------------------

export class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { id: Schema.Int.check(Schema.isGreaterThan(0)) }
) {}

// --- Domain models --------------------------------------------------------

export class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  level: Schema.String,
  managerId: Schema.Int.check(Schema.isGreaterThan(0))
}) {}

export class Manager extends Schema.Class<Manager>("Manager")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  departmentId: Schema.Int.check(Schema.isGreaterThan(0))
}) {}

// --- Request definitions --------------------------------------------------

class GetEmployeeById extends Request.Class<
  { readonly id: number },
  Employee,
  EmployeeNotFound
> {}

class GetManagerById extends Request.Class<
  { readonly id: number },
  Manager,
  EmployeeNotFound
> {}

// --- Hris service with batched resolvers ----------------------------------
// Building an org chart fires one GetEmployeeById and one GetManagerById per
// node. Without batching that's 2N HRIS calls. With batching it's 2.

export class Hris extends Context.Service<Hris, {
  getEmployeeById(id: number): Effect.Effect<Employee, EmployeeNotFound>
  getManagerById(id: number): Effect.Effect<Manager, EmployeeNotFound>
}>()("app/Hris") {
  static readonly layer = Layer.effect(
    Hris,
    Effect.gen(function*() {
      // Simulate HRIS data store
      const employees = new Map<number, Employee>([
        [1, new Employee({ id: 1, name: "Ada Lovelace", level: "L5", managerId: 10 })],
        [2, new Employee({ id: 2, name: "Alan Turing", level: "L4", managerId: 10 })],
        [3, new Employee({ id: 3, name: "Grace Hopper", level: "L4", managerId: 11 })]
      ])
      const managers = new Map<number, Manager>([
        [10, new Manager({ id: 10, name: "Charles Babbage", departmentId: 1 })],
        [11, new Manager({ id: 11, name: "Emmy Noether", departmentId: 2 })]
      ])

      // One batch call satisfies every fiber waiting for an Employee.
      const employeeResolver = yield* RequestResolver.make<GetEmployeeById>(
        Effect.fn(function*(entries) {
          for (const entry of entries) {
            const emp = employees.get(entry.request.id)
            entry.completeUnsafe(
              emp
                ? Exit.succeed(emp)
                : Exit.fail(new EmployeeNotFound({ id: entry.request.id }))
            )
          }
        })
      ).pipe(
        RequestResolver.setDelay("10 millis"),
        RequestResolver.withSpan("Hris.getEmployeeById.resolver"),
        RequestResolver.withCache({ capacity: 2048 })
      )

      // Separate resolver for Manager lookups — same batching pattern.
      const managerResolver = RequestResolver.make<GetManagerById>(
        Effect.fn(function*(entries) {
          for (const entry of entries) {
            const mgr = managers.get(entry.request.id)
            entry.completeUnsafe(
              mgr
                ? Exit.succeed(mgr)
                : Exit.fail(new EmployeeNotFound({ id: entry.request.id }))
            )
          }
        })
      ).pipe(
        RequestResolver.setDelay("10 millis"),
        RequestResolver.withSpan("Hris.getManagerById.resolver")
      )

      const getEmployeeById = (id: number) =>
        Effect.request(new GetEmployeeById({ id }), employeeResolver).pipe(
          Effect.withSpan("Hris.getEmployeeById", { attributes: { employeeId: id } })
        )

      const getManagerById = (id: number) =>
        Effect.request(new GetManagerById({ id }), managerResolver).pipe(
          Effect.withSpan("Hris.getManagerById", { attributes: { managerId: id } })
        )

      return { getEmployeeById, getManagerById } as const
    })
  )
}

// --- Build an org chart — all lookups collapsed into two batch calls ------

export const buildOrgChart = Effect.gen(function*() {
  const { getEmployeeById, getManagerById } = yield* Hris
  const employeeIds = [1, 2, 3, 1, 2] // duplicates deduplicated by withCache

  // All five GetEmployeeById requests arrive concurrently →
  // resolver sees at most [1, 2, 3] after dedup.
  const employees = yield* Effect.forEach(employeeIds, getEmployeeById, {
    concurrency: "unbounded"
  })

  // Now fetch each unique manager in one batch.
  const managerIds = [...new Set(employees.map((e) => e.managerId))]
  yield* Effect.forEach(managerIds, getManagerById, { concurrency: "unbounded" })
})
```

> **Note:** A resolver cannot require services. `RequestResolver<A>` has no requirements parameter and `runAll` is typed with `R = never`, so a `yield* SomeService` inside `RequestResolver.make` is a type error. Build the resolver where the services are in scope — inside `Layer.effect`, as `Hris.layer` does, closing over the client it needs — and expose only query functions. `Effect.request` also accepts an `Effect<RequestResolver>` as its second argument and propagates that effect's errors and requirements to the caller. Per-caller context stays available as `entry.context`.

### Resolver obligations

A resolver is a small protocol, and part of it is enforced at runtime:

1. **Settle every entry you receive, exactly once** — with `entry.completeUnsafe(exit)` or the [`Request.*` helpers](#request). If `runAll` succeeds and leaves an entry untouched, that caller **dies** with the defect `Effect.request: RequestResolver did not complete request`. The classic trigger is a batch endpoint that silently omits unknown ids.
2. **Join unordered rows by identity, never by position.** Index the rows by id once, then iterate the *entries*. Unless the backend guarantees a result per input in order, positional pairing can hand callers each other's data without any error.
3. **Decide what a missing row means** — a typed failure or a domain "empty" success — and complete the entry with it. Skipping is not a decision (see rule 1).
4. **Deduplicate the backend call yourself.** Base batching collects entries; it does not collapse equal requests, so ids `L4, L5, L4` reach the resolver as three entries. Send the distinct ids to the backend and still complete all three entries. Only [`withCache` / `asCache`](#resolver-combinators) collapse equal requests before they reach the resolver.
5. **Let a failed batch fail.** When `runAll` itself fails with `Request.Error<A>`, every still-pending entry in that batch receives the failure; there is no need to fail entries one by one. Fail individual entries only when the batch call succeeded and *that* row is the problem.

```ts
import { Effect, Request, RequestResolver, Schema } from "effect"

class CompSummaryUnavailable extends Schema.TaggedError<CompSummaryUnavailable>()(
  "CompSummaryUnavailable",
  { employeeId: Schema.String }
) {}

interface CompSummary {
  readonly employeeId: string
  readonly baseSalary: number
}

class GetCompSummary extends Request.Class<
  { readonly tenantId: string; readonly employeeId: string },
  CompSummary,
  CompSummaryUnavailable
> {}

// One payroll API call per tenant; rows come back in any order and may omit unknown ids.
declare const fetchCompSummaries: (
  tenantId: string,
  employeeIds: ReadonlyArray<string>
) => Effect.Effect<ReadonlyArray<CompSummary>, CompSummaryUnavailable>

export const CompSummaryResolver = RequestResolver.makeGrouped<GetCompSummary, string>({
  // The grouping key decides what may share a round trip: one batch per tenant.
  key: (entry) => entry.request.tenantId,
  resolver: Effect.fn("CompSummaryResolver.runAll")(function*(entries, tenantId) {
    // Rule 4: distinct ids only.
    const employeeIds = [...new Set(entries.map((entry) => entry.request.employeeId))]
    // Rule 5: if this fails, every pending entry of the batch fails with the same error.
    const rows = yield* fetchCompSummaries(tenantId, employeeIds)
    // Rule 2: join by identity.
    const byId = new Map(rows.map((row) => [row.employeeId, row]))
    // Rules 1 and 3: iterate ENTRIES (duplicates included) and settle each one.
    yield* Effect.forEach(entries, (entry) => {
      const row = byId.get(entry.request.employeeId)
      return row === undefined
        ? Request.fail(entry, new CompSummaryUnavailable({ employeeId: entry.request.employeeId }))
        : Request.succeed(entry, row)
    }, { discard: true })
  })
})
```

### Resolver combinators

| Combinator | Effect |
| --- | --- |
| `RequestResolver.make(runAll)` | Batched resolver: `runAll(entries, key)` answers a non-empty batch. Default window: one `Effect.yieldNow`. |
| `RequestResolver.makeWith(options)` | Build a custom scheduler with `batchKey`, `delay`, `collectWhile`, `runAll` and optional `preCheck`. If `preCheck` returns `false`, that entry bypasses batching and you own its completion. A custom `batchKey` uses JavaScript `Map` semantics; use `makeGrouped` for structural grouping. |
| `RequestResolver.makeGrouped({ key, resolver })` | Like `make`, with a grouping key computed from each *entry*: `key: (entry) => K`, `resolver: (entries, key) => …`. **The key decides what may share a round trip** — a constant key puts every request in one batch, while keying by tenant, shard, or data source batches within each group and never mixes requests bound for different backends. Keys are compared with `Equal` in the pending batch map and released as soon as their batch stops pending, including after interruption; the resolver does not retain every historical key. `RequestResolver.grouped(f)` adds the same grouping to an existing resolver. |
| `RequestResolver.fromEffect(f)` | No batch endpoint: `f(entry)` runs once per entry, concurrently, and its `Exit` completes that entry. Each entry runs with its own caller's context, never another caller's services. You still get one call site for caching, tracing, and delay. |
| `RequestResolver.fromEffectTagged<Req>()({ Tag: (entries) => … })` | One handler per request `_tag`; each returns an iterable with one result per entry, in order. A handler's typed error, defect, or interruption completes every entry of that tag with it. |
| `RequestResolver.fromFunction(f)` / `fromFunctionBatched(f)` | Pure successes, one per entry or one iterable in entry order. No explicit completions needed. |
| `RequestResolver.setDelay(duration)` | Wait before draining — more entries collected, higher latency on first call. `setDelayEffect` takes an arbitrary effect. |
| `RequestResolver.batchN(n)` | Limit maximum batch size to `n`; a full batch runs immediately instead of waiting out the delay. |
| `RequestResolver.withSpan(name, options?)` | Wrap each batch in an Effect span (default attribute `batchSize`) and link each distinct requesting parent span. `options` may be a function of the entries. |
| `RequestResolver.withCache({ capacity, strategy? })` | Yield a resolver that shares pending and completed results by request equality. Capacity is enforced after batch runs, not as a concurrency limit. `strategy` is `"lru"` (default) or `"fifo"`. **Entries never expire by time and failures are cached like successes** (interrupted results are not), so a transient failure can stay until eviction. |
| `RequestResolver.asCache({ capacity, timeToLive?, requireServicesAt? })` | Yield a `Cache` keyed by requests. Use `Cache.get` instead of `Effect.request` when you need `timeToLive: (exit, request) => Duration.Input`, `invalidate`, or `refresh`. Unlike `Cache.make`, request services default to `"lookup"`. |
| `RequestResolver.persisted({ storeId, timeToLive?, staleWhileRevalidate? })` | Requires `Persistence` and `Scope`, plus [persistable requests](#primarykey). A durable store can survive restarts. `staleWhileRevalidate(exit, request)` selects **existing hits** to return now and refresh, not expired misses. Only refresh results are written back for those hits; a batch failure can replace stale data, while a refresh with no completions leaves the expiry alone. |
| `RequestResolver.race(a, b)` | Race the two `runAll` effects on the same entries. The first completion **per entry** reaches its caller. The new resolver does not inherit the inputs' grouping, delay, batch limits or cache checks. |
| `RequestResolver.around(before, after)` | Bracket each batch run with setup/teardown effects. |

**Cache the answer the caller received.** In a race, A can answer X first but still be working on Y when B answers both. The caller gets A's answer for X, but `withCache` can store B's later answer. If the answers can differ, wrap the race with `asCache` and use `Cache.get` to cache the result of the request.

> **Grouping does not partition the cache.** `withCache` checks structural request equality **before** grouping. Two requests for employee 42 with different tenants only in `entry.context` can share an answer even if you group by tenant. Put the tenant in the request as in `GetCompSummary`, or use a separate cache per tenant. Include it in the [primary key](#primarykey) too if you persist results.

> **Cancellation depends on timing.** A lone request cancelled during the delay leaves the pending batch and `withCache` drops that entry. An equal waiter joining protects the shared request from cancellation. Once `runAll` starts, cancelling a caller does not cancel the dispatched batch. Do not infer that a backend write was undone.

> **Whose context?** `make` and `makeGrouped` run the batch in the first caller's context, not one context per row. Inspect `entry.context` for each caller's data, for example `Context.getOption(entry.context, Tracer.ParentSpan)`. `fromEffect` installs the corresponding context separately for each entry.

### Testing a resolver

Give the fake backend the three behaviors a real one has — shuffled rows, an omitted id, a duplicated request — and assert the four properties of the [resolver obligations](#resolver-obligations): one backend call, distinct ids, results in caller order, every entry settled.

```ts
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Request, RequestResolver } from "effect"

class GetBandMidpoint extends Request.Class<{ readonly level: string }, number, "UnknownLevel"> {}

describe("band midpoint resolver", () => {
  it.effect("one call, distinct ids, caller order, every entry settled", () =>
    Effect.gen(function*() {
      const backendCalls: Array<ReadonlyArray<string>> = []
      const midpoints = new Map([["L5", 185_000], ["L4", 140_000]]) // reversed on purpose; no "L9"

      const resolver = RequestResolver.make<GetBandMidpoint>((entries) =>
        Effect.gen(function*() {
          const levels = [...new Set(entries.map((entry) => entry.request.level))]
          backendCalls.push(levels)
          const rows = [...midpoints].filter(([level]) => levels.includes(level))
          const byLevel = new Map(rows)
          yield* Effect.forEach(entries, (entry) => {
            const midpoint = byLevel.get(entry.request.level)
            return midpoint === undefined
              ? Request.fail(entry, "UnknownLevel" as const)
              : Request.succeed(entry, midpoint)
          }, { discard: true })
        })
      )

      const results = yield* Effect.forEach(
        ["L4", "L5", "L4", "L9"],
        (level) => Effect.exit(Effect.request(new GetBandMidpoint({ level }), resolver)),
        { concurrency: "unbounded" }
      )

      assert.deepStrictEqual(backendCalls, [["L4", "L5", "L9"]]) // one call, duplicates removed
      assert.deepStrictEqual(results, [
        Exit.succeed(140_000),
        Exit.succeed(185_000),
        Exit.succeed(140_000), // the duplicate entry was settled too
        Exit.fail("UnknownLevel" as const) // a typed failure, not the "did not complete request" defect
      ])
    }))
})
```

No clock is involved with the default `Effect.yieldNow` window. A resolver built with `setDelay` sleeps on the `Clock`, so under `it.effect` fork the callers, `TestClock.adjust` past the delay, then join. A delay that completes synchronously, such as `setDelay(0)` under `TestClock`, is safe: the request is registered before the delay starts.

**When to use:** service methods that individual fibers call independently but which support batch APIs underneath (lookups, permission checks, external API calls). The N+1 problem on deeply nested data is the canonical trigger.

## PrimaryKey

`effect/PrimaryKey` — stable

Tiny protocol: define `[PrimaryKey.symbol](): string` on a class or object to advertise a stable string identifier. Effect's persistence layer uses this key to store and retrieve serialized exits.

**A key is not a codec.** The example implements the identity protocol only. A [Persistable](../tooling/persistence#persistable) request also needs success and error schemas. Use `Persistable.Class` to define those together with `primaryKey`. Include a namespace, tenant and schema version when different answers could otherwise share a store key.

```ts
import { PrimaryKey, Request } from "effect"

// Adding PrimaryKey to a request lets the persistence layer
// store the result under a stable key derived from the employee ID.
class GetEmployeeById
  extends Request.TaggedClass("GetEmployeeById")<
    { readonly id: number },
    Employee,
    EmployeeNotFound
  >
  implements PrimaryKey.PrimaryKey
{
  [PrimaryKey.symbol](): string {
    return `employee:${this.id}`
  }
}

const req = new GetEmployeeById({ id: 42 })
console.log(PrimaryKey.value(req))       // "employee:42"
console.log(PrimaryKey.isPrimaryKey(req)) // true
```

**When to use:** building a `Persistable` request or any custom type that needs a stable string key for caching, logging, or deduplication across process restarts.
