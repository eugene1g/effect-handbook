# Persistence

Choose by **what must survive**. `KeyValueStore` stores strings and bytes. `Persistence` stores the typed result of a `Persistable` request, optionally using a `KeyValueStore` as its backend. `PersistedCache` adds an in-memory cache in front of `Persistence`. Jobs use a separate `PersistedQueueStore`: providing `Persistence` does not provide a queue. `RateLimiter` and `CircuitBreaker` each have their own store too. **Every memory layer is volatile**; durability and sharing depend on the backend and its configuration.

> **Warning:** All modules in this chapter live under `effect/persistence/...`. Expect API changes between minor versions. Pin your Effect version and read the changelog before upgrading.

## What each primitive guarantees

Pick the primitive from the guarantee you need, and read the right-hand column before relying on it.

| Primitive | Gives you | Does **not** give you |
| --- | --- | --- |
| `KeyValueStore` | Strings / bytes behind a swappable backend | Atomic read-modify-write, transactions across keys, typed values (add `toSchemaStore`) |
| `Persistence` | Schema-typed `Exit` values with optional TTL in a named store | Freshness: reads can replay an old success or failure |
| `PersistedCache` | Equal keys share a lookup while its pending entry remains in the same in-memory cache | Coordination across instances or after eviction or invalidation |
| `PersistedQueue` | Claim counts, retry delays and dead-lettering; design for repeated delivery | Guaranteed success, exactly-once effects, ordering across retries, or atomicity with your domain tables — except through [the SQL store on a shared client](#using-the-sql-store-as-a-transactional-outbox) |
| `RateLimiter` | Atomic counters; shared across processes with the Redis store | Coordination with the memory store (it is node-local); availability or fairness guarantees from Redis itself |
| `CircuitBreaker` | Keyed Closed / Open / HalfOpen circuits that reject calls to a failing dependency; shared across processes with the Redis store | Retries, timeouts, or waiting — a rejected call fails at once; metrics or spans |
| `Redis` pub/sub | A wake-up signal | Delivery: messages published while a subscriber is away are gone |

## KeyValueStore

`effect/persistence/KeyValueStore` — unstable

`set` accepts a string or `Uint8Array`. Use the corresponding read and update operations consistently for a key:

| View | Read / update | Missing key |
| --- | --- | --- |
| String | `get`, `modify` | `undefined` |
| Bytes | `getUint8Array`, `modifyUint8Array` | `undefined` |
| `KeyValueStore.toSchemaStore(store, schema)` | `get`, `modify` on decoded values | `Option.none()` |

The typed view stores JSON **text** via `Schema.toCodecJson` and `Schema.fromJsonString`. Bad JSON or an incompatible value fails with `SchemaError`, not a miss; backend errors remain `KeyValueStoreError`. Supply any encoding services on writes and decoding services on reads. `makeStringOnly` adapters such as Web Storage encode bytes as Base64. A binary read tries Base64 first and falls back to UTF-8, so a string that happens to be valid Base64 can give unexpected bytes.

`KeyValueStore.prefix(store, p)` is a namespaced view: every key is written as `p + key`, and its `keys`, `size`, `isEmpty`, and `clear` see only keys under `p` — `keys` returns them with `p` removed, and `clear` delegates to `clearPrefix(p)`, leaving the rest of the backing store alone. `keys`, `size`, and `isEmpty` on a view list the whole backing store and filter it, so they cost a full key scan.

`modify` updates an **existing** key: on a miss it returns `undefined` without calling the callback or writing a value. Its default implementation reads and then writes in separate Effects, so concurrent callers can lose updates. The interface does not promise atomic read-modify-write; use a backend transaction or native atomic operation when that guarantee matters.

```ts
import { Effect, Option, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"

// CompBand snapshot: level -> JSON band data (min/mid/max)
class CompBand extends Schema.Class<CompBand>("CompBand")({
  level: Schema.String,
  min: Schema.Finite,
  mid: Schema.Finite,
  max: Schema.Finite
}) {}

const program = Effect.gen(function*() {
  const store = yield* KeyValueStore.KeyValueStore

  // Basic string operations — store a serialised snapshot key
  yield* store.set("snapshot:cycle:2024:L4", '{"min":90000,"mid":110000,"max":130000}')
  const raw = yield* store.get("snapshot:cycle:2024:L4")
  // raw is string | undefined — not an Option
  if (raw !== undefined) {
    console.log("snapshot found:", raw)
  }

  // Initialise once, then update an existing key (single-writer example).
  yield* store.set("snapshot:cycle:2024:L4:version", "0")
  const version = yield* store.modify("snapshot:cycle:2024:L4:version", (v) =>
    String(Number(v) + 1)
  )
  // version is "1" here; a missing key would return undefined, not be created.

  // Namespaced sub-view — prefix all keys automatically
  const bandStore = KeyValueStore.prefix(store, "compband:")
  yield* bandStore.set("L5", '{"level":"L5","min":130000,"mid":155000,"max":180000}')
  // stored in the backing store as "compband:L5"
  console.log("bands:", yield* bandStore.keys) // ["L5"] — only keys under the prefix, prefix removed
  // bandStore.clear would remove only "compband:*" keys, like store.clearPrefix("compband:")

  // Schema-typed store — values encoded/decoded with Schema
  const typedStore = KeyValueStore.toSchemaStore(bandStore, CompBand)
  yield* typedStore.set("L6", new CompBand({ level: "L6", min: 160000, mid: 195000, max: 230000 }))
  const band = yield* typedStore.get("L6") // Option<CompBand>
  if (Option.isSome(band)) {
    console.log("L6 mid-point:", band.value.mid)
  }
})

// Plug in the backend via a layer
const TestLayer = KeyValueStore.layerMemory  // in-process, volatile
// Production alternatives:
// KeyValueStore.layerFileSystem("./data")        — files on disk
// KeyValueStore.layerSql({ table: "kv_store" })  — SQL-backed (needs SqlClient)
// KeyValueStore.layerStorage(() => localStorage) — browser localStorage
```

### Available layers

- **layerMemory** — In-process `Map`. Zero deps, great for tests. Volatile — wiped on restart.
- **layerFileSystem(dir)** — One file per key under `dir` (keys are percent-encoded into file names, so they are only guaranteed distinct on a case-sensitive file system). Needs the `FileSystem` + `Path` services, supplied by a host layer such as `NodeServices.layer` from `@effect/platform-node`. `clear` removes the directory recursively — never point it at a directory shared with other data; [`UserDirectories`](#userdirectories) resolves a per-application directory for it. `remove` of a key that does not exist succeeds, as on the other backends.
- **layerSql(options?)** — SQL table (default: `effect_key_value_store`). Uses PostgreSQL, MySQL, SQL Server or SQLite SQL, not a portable ClickHouse implementation. Table creation runs at Layer construction and a DDL failure is a defect. Check key length and collation on the actual database: case-sensitive `clearPrefix` does not change primary-key equality.
- **layerStorage(evaluate)** — Wraps a lazily-evaluated `Storage`-shaped object (browser `localStorage`, etc.).
- **Browser layers** — `BrowserKeyValueStore.layerLocalStorage`, `layerSessionStorage`, and `layerIndexedDb(options?)` from `@effect/platform-browser`. The IndexedDB layer needs the `IndexedDb` service and is the asynchronous alternative to the synchronous Web Storage layers; IndexedDB can be unavailable in private or restricted browsing contexts, so building the layer can fail with `KeyValueStoreError` (its error channel) when the database cannot be opened — handle it, for example by falling back to `layerMemory`, rather than letting the app die.

The file-system and SQL backends keep a leading U+FEFF (byte-order mark) in a stored string rather than stripping it on read. Use the binary methods for arbitrary bytes.

The core layers implement `keys` and `clearPrefix` natively. A custom store built with `KeyValueStore.make` or `makeStringOnly` must supply `keys`; if it omits `clearPrefix`, the derived one delegates to `clear` for an empty prefix, otherwise lists `keys` and removes the matches one at a time. Do not assume that scan and deletion are atomic.

**Reach for it when** you need lightweight durable string storage without an opinionated client, or when building a custom persistence backend for higher-level modules.

## UserDirectories

`effect/persistence/UserDirectories` — unstable

A service that resolves where a local application (a CLI, a desktop tool, a dev server) keeps its files: `home`, plus `config(appName)`, `data(appName)`, `cache(appName)`, and `state(appName)`, each an `Effect<string, PlatformError>`. It only computes paths; it creates no directory.

An absolute `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_CACHE_HOME` / `XDG_STATE_HOME` wins on every platform (a relative one is ignored), with the application name appended. Otherwise the native location is used: `~/.config`, `~/.local/share`, `~/.cache`, and `~/.local/state` on Linux and other Unix systems; `~/Library/Application Support` (config, data, and state) and `~/Library/Caches` on macOS; `%APPDATA%\<app>` (config and data), `%LOCALAPPDATA%\<app>` (state), and `%LOCALAPPDATA%\<app>\Cache` on Windows. Windows falls back to `AppData\Roaming` or `AppData\Local` under `USERPROFILE` if the corresponding variable is not absolute. Each call reads the current `ConfigProvider`. A missing `HOME` (`USERPROFILE` on Windows) fails with a `NotFound` `PlatformError` only when the requested path needs it.

```ts
import { ConfigProvider, Effect, Layer } from "effect"
import { KeyValueStore, UserDirectories } from "effect/persistence"

// A file-backed store in the application's own config directory,
// e.g. ~/.config/comp-admin/settings on Linux.
const SettingsStore = Layer.unwrap(
  Effect.gen(function*() {
    const dirs = yield* UserDirectories.UserDirectories
    const config = yield* dirs.config("comp-admin")
    // Keep each store in its own subdirectory: layerFileSystem's clear is recursive.
    return KeyValueStore.layerFileSystem(`${config}/settings`)
  })
).pipe(Layer.provide(UserDirectories.layer))

// Resolve for another platform, with a pinned environment, in a test.
const macCache = UserDirectories.make({ platform: "darwin" }).cache("comp-admin").pipe(
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { HOME: "/Users/ada" } })
  )
) // "/Users/ada/Library/Caches/comp-admin"

const _ = [SettingsStore, macCache]
```

`UserDirectories.layer` resolves for the host platform; `layerPlatform(platform)` and `make({ platform })` resolve for `"win32"`, `"darwin"`, `"linux"`, and so on. On macOS and Windows `config` and `data` are the same directory (and macOS `state` joins them), which is the native convention, so give each kind its own subdirectory when one application uses several.

**Reach for it when** a locally installed program needs a conventional place for settings, caches, or history — typically as the directory of `KeyValueStore.layerFileSystem`.

## Persistence

`effect/persistence/Persistence` — unstable

`Persistence.Persistence` creates named stores for schema-typed `Exit` values keyed by `Persistable` requests. Import the `Persistence` namespace from `effect/persistence`; its store type is `Persistence.PersistenceStore`.

`persistence.make({ storeId, timeToLive? })` opens a scoped `PersistenceStore`. There are two failure channels: **reading** can fail, and a **successful read** can return a failed `Exit`. A miss is `undefined`. Yield the returned `Exit` only if you intend to replay that success or failure. Writing with `store.set(request, exit)` does not execute the request.

```ts
import { Effect, Exit, Schema } from "effect"
import {
  Persistence,
  Persistable
} from "effect/persistence"

// A persistable request for fetching a CompBand by level
class BandNotFound extends Schema.TaggedError<BandNotFound>()("BandNotFound", {
  level: Schema.String
}) {}

class CompBand extends Schema.Class<CompBand>("CompBand")({
  level: Schema.String,
  min: Schema.Finite,
  mid: Schema.Finite,
  max: Schema.Finite
}) {}

class GetCompBand extends Persistable.Class<{
  payload: { level: string }
}>()("GetCompBand", {
  primaryKey: (payload) => `compband:${payload.level}`,
  success: CompBand,
  error: BandNotFound
}) {}

const program = Effect.gen(function*() {
  // Obtain the Persistence service and create a named store
  const persistence = yield* Persistence.Persistence
  const store = yield* persistence.make({
    storeId: "comp-bands",
    // Keep successful band data for 1 hour, errors for 5 minutes
    timeToLive: (exit, _req) =>
      Exit.isSuccess(exit) ? "1 hour" : "5 minutes"
  })

  const req = new GetCompBand({ level: "L5" })

  // Check for a persisted result. The operation is an Effect whose success
  // value is Exit | undefined and whose errors include persistence/decoding.
  const cached = yield* store.get(req)
  if (cached !== undefined) {
    // cached is Exit<CompBand, BandNotFound> — yield it to get the value or re-raise the error
    const band = yield* cached
    console.log("persisted band:", band)
    return
  }

  // Miss — fetch from HRIS and persist the result
  const band = new CompBand({ level: "L5", min: 130000, mid: 155000, max: 180000 })
  yield* store.set(req, Exit.succeed(band))
  console.log("fetched and stored:", band)
}).pipe(
  Effect.scoped // PersistenceStore is scoped — released when done
)

// Wire up: memory for dev, Redis or SQL for prod
const layers = Persistence.layerMemory
// Persistence.layerRedis       — needs Redis service
// Persistence.layerSql         — needs SqlClient
// Persistence.layerKvs         — needs KeyValueStore
```

### Backing layers

| Layer | Storage | Requires |
| --- | --- | --- |
| `Persistence.layerMemory` | Process-local map; entries expire by TTL and vanish on restart | — |
| `Persistence.layerKvs` | Any `KeyValueStore` backend, keys `<storeId>:<key>` | `KeyValueStore` |
| `Persistence.layerSql` | One shared `effect_persistence` table, rows partitioned by store id | `SqlClient` |
| `Persistence.layerSqlMultiTable` | One table per store id, named `effect_persistence_<storeId>` | `SqlClient` |
| `Persistence.layerRedis` | Redis keys `<storeId>:<key>` with native expiry | `Redis.Redis` |
| `BrowserPersistence.layerIndexedDb` (`@effect/platform-browser`) | One IndexedDB object store keyed by store id and key (database `effect_persistence` by default); TTL checked on read | — (builds can fail with `PersistenceError`) |

- **Namespace deliberately.** KVS and Redis prefix keys with `<storeId>:` after escaping `%` and `:` in the store id (`my:store` becomes `my%3Astore:`). `store.clear` uses `KeyValueStore.clearPrefix` or a Redis `KEYS` scan. `layerSql` keeps the id in its own column. `layerSqlMultiTable` uses it in a table name; avoid dots, case-only differences and names that collide after truncation. Both SQL backings can die on table setup. Use `Persistence.layer` with a custom `BackingPersistence` for other storage engines.
- **TTL controls writes, not invalidation.** Omitting `timeToLive` sets no expiry. A zero or negative duration skips that write **without removing an older entry**. Call `remove` to invalidate. `setMany` encodes eligible results before writing, but atomicity depends on the backend: KVS writes in parallel and can partially succeed.
- **Version the store id or key when schemas change.** If an old `Exit` no longer decodes, `get` fails with `SchemaError`. `getMany` instead returns `undefined` in that position and forks removal of the incompatible entry. This is not a general fallback for store errors: malformed backing JSON can fail a KVS read with `PersistenceError` before the schema runs.

> **Migration:** the `<storeId>:<key>` layout replaced the 4.0 layout, and old entries are **not migrated or removed**. On `layerKvs` / `layerBackingKvs` every entry written by 4.0 (keyed `<storeId><key>`, with no separator) becomes unreachable: cached results are recomputed, and `Chat.layerPersisted` on a `KeyValueStore` backing loses its stored chat histories. On `layerRedis` / `layerBackingRedis` keys are unchanged unless the store id contains `%` or `:`; entries for those store ids become unreachable. Plan the cold start, and delete the orphaned keys yourself if the space matters.

> **Migration:** `BrowserPersistence.layerIndexedDb` and `layerBackingIndexedDb` have `PersistenceError` in their error channel: a database that cannot be opened is now a typed build failure instead of a defect. Code that annotated these layers with `never` errors must handle or widen the error. Connections close on `versionchange` so another tab can upgrade the database, and a failed `setMany` batch is rolled back.

> **Security note:** the SQL-backed stores bind `getMany` keys as query parameters rather than splicing them into the statement text. Keys come from `PrimaryKey.value(request)`, so this holds even when untrusted input reaches a `Persistable` primary key (including through `PersistedCache` or `RequestResolver.persisted`).

**Reach for it when** you want cross-restart memoization for expensive effectful computations and need the full typed `Exit` (success or failure) to survive a process restart.

## Persistable

`effect/persistence/Persistable` — unstable

`Persistable<A, E>` combines a `PrimaryKey` with success and failure **schemas**. `Persistable.Class` builds an Effect request carrying both schemas at runtime (defaults `Schema.Void` and `Schema.Never`). The request's error type also includes `PersistenceError | SchemaError` by default. Schema encoding and decoding services become request requirements.

`Persistable.serializeExit` and `deserializeExit` use the JSON codec for `Persistable.exitSchema(request)` (`Schema.Exit` including `Schema.Defect`). They serialize the **outcome**, not the request payload. The store indexes it by `PrimaryKey.value(request)` within `storeId`; neither `_tag` nor tenant is added automatically. Include every input that changes the answer, for example `JSON.stringify(["employee", tenantId, id])` for a string tenant and integer id.

```ts
import { PrimaryKey, Schema } from "effect"
import { Persistable } from "effect/persistence"

class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  level: Schema.String,
  baseSalary: Schema.Finite
}) {}

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  id: Schema.Int.check(Schema.isGreaterThan(0))
}) {}

// Persistable.Class combines: Request + PrimaryKey + serialization schemas.
// The primaryKey callback receives the payload fields directly.
class GetEmployee extends Persistable.Class<{
  payload: { id: number }
}>()("GetEmployee", {
  primaryKey: (payload) => `employee:${payload.id}`,
  success: Employee,
  error: EmployeeNotFound
}) {}

// Construct a request
const req = new GetEmployee({ id: 42 })
console.log(PrimaryKey.value(req)) // "employee:42"
console.log(req._tag)                                            // "GetEmployee"

// GetEmployee also works with Effect.request and a RequestResolver.
```

`RequestResolver.persisted(resolver, { storeId, timeToLive?, staleWhileRevalidate? })` needs `Persistence` and a `Scope`. It loads the batch with `getMany` and resolves misses plus entries marked stale. Stale callers receive the old outcome immediately. Only new completions are written back; a resolver failure completes outstanding requests with that failure, **including refreshes**. To avoid replacing stale successes with failures, skip failure writes via `timeToLive`. No refresh completion means no expiry extension. See [RequestResolver](../operations/caching-batching#requestresolver).

**Reach for it when** building a `PersistedCache` or using `RequestResolver.persisted` — schemas must be declared upfront so the persistence layer can serialize results.

## PersistedCache

`effect/persistence/PersistedCache` — unstable

`PersistedCache.make(lookup, options)` needs `Persistence` and a `Scope`. By default it captures the lookup's services at construction; `requireServicesAt: "lookup"` moves that requirement to `get`. Supply services consistently: a hit does not rerun a tenant-dependent lookup.

**Read path:** L1 (`Cache`, keyed by request equality) → L2 (`Persistence`, keyed by store id and primary key) → lookup. On a miss the cache attempts to persist the lookup's `Exit` before returning it to L1. Two different requests that share a primary key can return the same stored answer even if L1 treats them as distinct.

```ts
import { Effect, Schema } from "effect"
import {
  Persistable,
  PersistedCache,
  Persistence
} from "effect/persistence"

// Cache employee lookups across renders.

class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  level: Schema.String,
  baseSalary: Schema.Finite
}) {}

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  id: Schema.Int.check(Schema.isGreaterThan(0))
}) {}

class GetEmployee extends Persistable.Class<{
  payload: { id: number }
}>()("GetEmployee", {
  primaryKey: (payload) => `employee:${payload.id}`,
  success: Employee,
  error: EmployeeNotFound
}) {}

// Simulate an HRIS fetch
declare const fetchEmployeeFromHris: (id: number) => Effect.Effect<Employee, EmployeeNotFound>

const program = Effect.scoped(
  Effect.gen(function*() {
    const empCache = yield* PersistedCache.make(
      // Lookup: called only on a true L1+L2 miss
      (req: GetEmployee) => fetchEmployeeFromHris(req.id),
      {
        storeId: "employees",
        // timeToLive receives (exit, request) — keep successes 1 hour, errors 5 min
        timeToLive: (exit, _req) =>
          exit._tag === "Success" ? "1 hour" : "5 minutes",
        inMemoryCapacity: 512,
        inMemoryTTL: () => "5 minutes"
      }
    )

    // With an empty backing store: L1 miss → L2 miss → calls HRIS
    const emp1 = yield* empCache.get(new GetEmployee({ id: 101 }))
    // Same cache, equal request: L1 hit — no HRIS call
    const emp2 = yield* empCache.get(new GetEmployee({ id: 101 }))
    console.log("same employee:", emp1.id === emp2.id)

    // Invalidate both tiers (e.g. after a salary change)
    yield* empCache.invalidate(new GetEmployee({ id: 101 }))
  })
)

// Provide Persistence — swap for Redis/SQL in production
const layers = Persistence.layerMemory
```

- **Failures include defects.** Even a synchronous throw in the lookup can be persisted. To avoid caching failures, return `Duration.zero` for them in **both** `timeToLive` (required for L2) and `inMemoryTTL` (L1).
- **The clocks are independent.** L1 defaults to 1,024 entries and 10 seconds. An L2 hit with one second left can populate L1 for another ten. `invalidate(key)` removes L2 first, then the local L1 entry; other instances keep their own copies. `cache.inMemory` exposes only L1.
- **An incompatible stored `Exit` counts as a miss.** Only a `SchemaError` on `store.get` triggers this fallback. `PersistenceError` and write failures propagate; even a successful lookup can fail to reach the caller if its result cannot be stored.

**Reach for it when** you want `Cache` semantics with durability — expensive lookups that should survive restarts and be shared across multiple worker processes connected to the same backing store.

## PersistedQueue

`effect/persistence/PersistedQueue` — unstable

`queue.offer(value, options?)` encodes the item with `Schema.toCodecJson` and returns an id. Encoding can fail with `SchemaError`; the store can fail with `PersistedQueueError`. A worker calls `queue.take(handler)` to wait for one decodable item, run the handler and settle the claim according to its `Exit`.

**A retry is a future take, not a loop inside this one.** `take` returns the handler's result or propagates its failure. A failed item waits for another take after the retry delay, or is dead-lettered on the last attempt. Recover expected delivery failures **outside** `take` and keep the worker running. Recovering inside the handler tells the queue to acknowledge the item; repeating only successful takes leaves the worker stopped on its first failure.

The retry policy belongs to the **queue**, not to an individual `take` call:

- `maxAttempts` defaults to `10`. An attempt is counted **when the item is claimed**, so `attempts` in the handler metadata is 1-based ("this is attempt 3") and a handler crash that kills the process still consumes an attempt.
- `retrySchedule` defaults to an exponential delay starting at 1 second and capped at 5 minutes. Its input is the attempt number, and the persisted attempt count *is* the schedule state — the schedule is replayed up to the current attempt on each failure, so delays keep progressing even when consecutive retries run in different processes. Attempt-driven schedules are therefore exact; a wall-clock schedule such as `Schedule.upTo` bounds the *summed* delays, not real elapsed time.
- Exhausting a finite schedule repeats its last delay (zero if it emitted none). Use `maxAttempts`, not the schedule length, to stop retries. Configure all workers for a queue name consistently.
- If schema decoding fails, the queue dead-letters the item immediately and the **same take** waits for another. Evolve schemas compatibly: a deployment can otherwise divert the entire backlog without a single handler failure.

```ts
import { Effect, Layer, Schedule, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"

// Each item in the queue is a pending raise approval request.
const RaiseApprovalSchema = Schema.Struct({
  employeeId: Schema.Int.check(Schema.isGreaterThan(0)),
  managerId: Schema.Int.check(Schema.isGreaterThan(0)),
  currentSalary: Schema.Finite,
  proposedSalary: Schema.Finite,
  meritCycleId: Schema.String
})
type RaiseApproval = Schema.Schema.Type<typeof RaiseApprovalSchema>

const program = Effect.gen(function*() {
  // Obtain a named queue via PersistedQueueFactory (provided by PersistedQueue.layer).
  // The retry policy is part of the queue definition.
  const queue = yield* PersistedQueue.make({
    name: "raise-approvals",
    schema: RaiseApprovalSchema,
    maxAttempts: 5,
    retrySchedule: Schedule.exponential("2 seconds")
  })

  // Producer: retry the same immutable approval with the same id.
  const approval: RaiseApproval = {
    employeeId: 42,
    managerId: 7,
    currentSalary: 120000,
    proposedSalary: 132000,
    meritCycleId: "cycle:2024"
  }
  const id = `raise:${approval.employeeId}:${approval.meritCycleId}`
  yield* queue.offer(approval, { id })
  yield* queue.offer(approval, { id }) // same id returned, no second item

  // Simulate a failed first delivery. The handler failure reaches the caller.
  const first = yield* Effect.exit(queue.take(() => Effect.fail("DeliveryFailed" as const)))
  console.log(first._tag) // Failure
  // With this one item and no other workers, the next take waits about two seconds.
  return yield* queue.take((_item, metadata) => Effect.succeed(metadata.attempts)) // 2
})

// In-memory store: volatile, great for tests.
// layer provides PersistedQueueFactory from PersistedQueueStore.
const StoreLayer = PersistedQueue.layerStoreMemory
const layers = Layer.mergeAll(
  PersistedQueue.layer,
  // Retention: run in ONE instance of a deployment, not on every worker.
  PersistedQueue.layerCleanup({ interval: "1 hour", timeToLive: "30 days" })
).pipe(Layer.provide(StoreLayer))
// Production stores:
// PersistedQueue.layerStoreRedis(redisConfig)
// PersistedQueue.layerStoreSql(sqlConfig)     — migrates on startup
// PersistedQueue.layerStorageSql(sqlConfig)   — no migrations; run layerMigrationsSql at deploy
```

> **Tip:** An omitted id generates a new UUID on each execution. With an explicit id, a duplicate offer **returns the id without comparing or replacing the payload**. By default (`deduplicate: "untilRemoved"`) even completed and failed items reserve it until removed. Match the retention window to the producer's replay horizon. This protects enqueueing, not the domain change or the handler's external effect.

`queue.offer(value, { id, deduplicate: "untilExecuted" })` reserves the id only while its element is pending, processing, or waiting to retry. Once the element completes or fails its final attempt, the next offer of that id enqueues a **new** element behind queued work, with its own `delay` — a "coalesce while queued, run again afterwards" key such as `recompute-band:L5`, not an idempotency key. The mode is chosen per offer and is not stored with the id, so do not mix the two modes on one id. Two consequences to design for:

- An offer that arrives after the handler read its inputs but before the element completes is ignored, so have the handler read current state (or check a version) rather than trust the offered value.
- A re-offered failed id can replace its earlier failure record: the SQL store and Cloudflare's queue keep only the latest failure, while the Redis store keeps every failure in its failed list until `layerCleanup` removes it with `failedTimeToLive` (and an id whose failure was recorded by an older `effect` release stays reserved until then, even for `"untilExecuted"` offers). Inside a SQL transaction the check reads the transaction's snapshot, so under MySQL's default `REPEATABLE READ` an element that finished after the first read still looks in flight and the offer is ignored.

Use `queue.offer(value, { delay: "5 minutes" })` to postpone **first delivery**, independently of the retry schedule and without counting an attempt. The memory, Redis, and SQL stores support this option; a finite positive delay enqueues now but makes the item claimable later. Delivery can lag visibility by the store's polling interval. SQL measures offer and retry delays with the database clock and rounds them up to whole seconds, so an item is never claimable early (MySQL, which stores whole-second timestamps, adds one more second); Redis depends on agreement between producer and worker clocks. Zero, negative, and omitted delays enqueue immediately. An infinite delay stores **nothing**, not even a deduplication record, although the offer returns its ID. An existing custom ID is still deduplicated, not rescheduled by a repeated offer.

`PersistedQueue.layerCleanup` runs immediately, then hourly by default. It removes completed elements after `timeToLive` (default 30 days), and leaves failed elements alone unless you set `failedTimeToLive`. Without that Layer there is no periodic pruning. The experimental `CloudflarePersistedQueue.layer` from `@effect/platform-cloudflare` uses a Durable Object per queue with its own clock and lease alarm; it supports delayed offers but **not** `layerCleanup`.

**SQL schema migrations can run separately from workers.** `layerStoreSql` / `makeStoreSql` apply the queue's versioned migrations (history in `<tableName>_migrations`, table `effect_queue` by default) every time the store starts, so the worker's database role needs DDL privileges, and on PostgreSQL each start takes an `ACCESS EXCLUSIVE` lock on the history table even when nothing is pending. To keep DDL out of the worker, run `PersistedQueue.layerMigrationsSql({ tableName? })` once during deployment with a schema-owner connection (or hand `PersistedQueue.migrationsSql({ tableName? })` to your own `Migrator` with the same history table), then start workers with `layerStorageSql` / `makeStorageSql`. Those take the same `tableName`, `pollInterval`, `lockRefreshInterval`, and `lockExpiration` options but neither migrate nor check the schema; the worker needs only `SELECT`, `INSERT`, `UPDATE`, and `DELETE` on the queue table (plus `USAGE` on its sequence on PostgreSQL). Migration errors in either migrating layer are defects.

```ts
import { Layer } from "effect"
import { PersistedQueue } from "effect/persistence"
import type { SqlClient } from "effect/sql"

// Deploy step, on a schema-owner connection: apply pending queue migrations and exit.
export const MigrateQueues = PersistedQueue.layerMigrationsSql()

// Worker processes, on a least-privilege connection: no DDL, no migration lock.
declare const WorkerSql: Layer.Layer<SqlClient.SqlClient>
export const WorkerQueues = PersistedQueue.layer.pipe(
  Layer.provide(PersistedQueue.layerStorageSql()),
  Layer.provide(WorkerSql)
)
```

A `layerStorageSql` worker builds without touching the schema, so a missing or outdated table is not detected at startup — only by the first queue query — and the deploy step must finish before the rollout.

A custom `PersistedQueueStore` receives each offer's `deduplicate` mode (`undefined` means `"untilRemoved"`), and must store an `"untilExecuted"` re-offer of a completed or failed id as a new element after earlier offers, atomically with respect to concurrent offers of that id. When a take scope fails, check `PersistedQueue.isDeadLetterCause(cause)`: it is `true` when the queue could not decode the stored payload, and the store must then mark the element failed at once, whatever attempts remain.

The SQL and Redis stores refresh a per-claim lock while the handler runs (`lockRefreshInterval`, default 30 seconds). It expires after `lockExpiration` (default 2 minutes for SQL, 90 seconds for Redis); both stores poll every second by default. An **interrupt-only** exit releases the item without charging an attempt if settlement succeeds. A hard kill cannot run that release: after expiry, recovery requeues the item or dead-letters it if the final attempt was spent.

Settlements and lock refreshes are fenced by that acquisition: once a lapsed claim has been recovered and the item claimed again, the old handler's complete, fail, retry, or release changes nothing, so a stalled worker cannot settle a newer claim on the same id. Until another poll recovers the item, a handler whose lock lapsed can still settle or renew it.

> **Migration:** the Redis store's lock format is incompatible with 4.0 workers on the same `prefix` — their settlements are not fenced and can corrupt newer claims. Stop every old worker and wait for its locks to expire (`lockExpiration`) before starting upgraded workers, and keep the existing Redis data rather than flushing it.

### Using the SQL store as a transactional outbox

Build `PersistedQueue.layerStoreSql()` or `layerStorageSql()` on the **same transactional `SqlClient` instance** as the domain repositories. Call `offer` inside `sql.withTransaction` and let its failures escape. The insert joins the transaction; the local wake-up runs via `sql.afterCommit`. Run `take` separately, outside the transaction.

**Guard the business fact as well.** In this PostgreSQL example `raise_approvals` has a primary key on `(employee_id, cycle)`. A second approval fails that insert and rolls back the salary update even after queue cleanup. Without that guard a different salary could commit while the queue silently kept the original event.

```ts
import { Effect, Schema } from "effect"
import { PersistedQueue } from "effect/persistence"
import { SqlClient } from "effect/sql"

const RaiseApproved = Schema.Struct({
  employeeId: Schema.Int,
  cycle: Schema.String,
  newSalary: Schema.Int
})

const approveRaise = Effect.fn("approveRaise")(
  function*(employeeId: number, cycle: string, newSalary: number) {
    const sql = yield* SqlClient.SqlClient
    const events = yield* PersistedQueue.make({ name: "raise-approved", schema: RaiseApproved })
    yield* sql.withTransaction(
      Effect.gen(function*() {
        const rows = yield* sql`update employees set base_salary = ${newSalary} where id = ${employeeId} returning id`
        if (rows.length === 0) return yield* Effect.fail("EmployeeNotFound" as const)
        yield* sql`insert into raise_approvals (employee_id, cycle, new_salary) values (${employeeId}, ${cycle}, ${newSalary})`
        yield* events.offer({ employeeId, cycle, newSalary }, { id: `raise-approved:${cycle}:${employeeId}` })
      })
    )
  }
)
```

To return success on a duplicate request, read the committed approval after rollback and verify the input matches. Reserve this queue id scheme for this producer. Memory and Redis share no transaction with your database: with those stores, write the intent row yourself — see [Recipe: A Transactional Write with an Outbox](../recipes/transactional-write-with-outbox).

### Failure windows and honest guarantees

Start from an invariant ("every accepted raise reaches *delivered* or *dead-letter*") and mark the crash windows on the path `input → durable state → claim → external effect → result persisted → acknowledged`.

| Outcome of an external call | What is known | What to do |
| --- | --- | --- |
| Failed **before** dispatch | Nothing reached the sink | Retry freely. |
| **Known** failure after dispatch | The sink rejected it | Retry only if the rejection is transient; otherwise dead-letter. |
| **Unknown** — timeout, interruption, or crash after dispatch | The sink may have applied it | Never replay a mutation blindly. Reconcile through the sink's idempotency key or status API, or park the item for operator repair. |

- **A lost acknowledgement can repeat a side effect.** If the sink accepted the change but the worker died, the next attempt can send it again. Deduplicate at the sink on the business event id, not an attempt number. A reusable `untilExecuted` key is not an event id.
- **A lock is a lease; the queue fences only itself.** A worker that stalls longer than `lockExpiration` loses its claim while it is still running, and a second worker starts the same item. The store fences its own bookkeeping — the stale worker cannot settle the newer claim — but nothing fences the stale worker's side effects: when a stale owner must not commit, the *sink* has to reject it — a monotonic token, a compare-and-set, or a uniqueness constraint that your protocol creates, persists, and checks.
- **Process death skips finalizers.** Restart behavior must never depend on a release action having run; graceful shutdown should acknowledge only outcomes that are already committed.
- **Keep defects and interruption out of business retry.** A defect is a bug to fix, and interruption is cancellation — neither is evidence that the sink is unavailable.
- **Label each guarantee by its evidence:** proved by the library (attempt counting, dead-lettering), dependent on the adapter (Redis persistence settings, SQL isolation), dependent on the deployment (one cleanup instance, clock skew), or design guidance you must implement (idempotent sinks, fencing).

### Recovery testing and operations

Test recovery in three separate lanes: a deterministic state machine on `layerStoreMemory` with `TestClock`; the real adapter with a kill-and-restart of the worker; and the built artifact. Cover the crash matrix — before the effect · after the sink accepted but before the result is stored · after the result but before the acknowledgement · during a retry delay · after lock expiry with the old owner paused · store outage · mixed old/new item schemas · a corrupt payload · restore from backup. Operator actions (inspect, cancel, redrive, release from dead-letter) change business outcomes, so authorize and audit them, and rehearse a restore rather than trusting that a backup exists. Workflows and cluster delivery add their own replay rules — see [the durability and distribution ladder](../deep-dives/durability-and-distribution-ladder).

**Reach for it when** a background job needs bounded attempts and recovery after worker restarts, and you can use a durable store and an idempotent handler.

## RateLimiter

`effect/persistence/RateLimiter` — unstable

A persistent token-bucket/fixed-window rate limiter. Stores counters in a shared backing store (memory or Redis), so limits apply across fibers and—with Redis—across multiple processes or pods.

`limiter.consume(options)` defaults to one token, `"fixed-window"` and `onExceeded: "fail"`. A rejection fails with `RateLimiterError` and a `RateLimitExceeded` reason; a store error is a different reason. `"delay"` **reserves** capacity and returns a `ConsumeResult` with `delay`, `remaining`, `limit` and `resetAfter`. Wait for `delay`, don't consume again. `RateLimiter.sleep` does both steps in delay mode. `makeWithRateLimiter` wraps an Effect and respects the mode you choose.

```ts
import { Duration, Effect, Layer } from "effect"
import { RateLimiter } from "effect/persistence"

// Cap calls to the HRIS and payroll API to respect their published quotas.
const program = Effect.gen(function*() {
  // Low-level: consume tokens directly
  const limiter = yield* RateLimiter.RateLimiter
  const result = yield* limiter.consume({
    key: "hris-api:read",
    limit: 200,
    window: "1 minute",
    algorithm: "fixed-window",
    onExceeded: "fail",  // typed RateLimiterError when exceeded
    tokens: 1
  })
  console.log(`remaining HRIS quota: ${result.remaining}, resets in: ${result.resetAfter}`)

  // High-level wrapper: automatically sleeps when limit is exceeded ("delay" strategy)
  const withLimiter = yield* RateLimiter.makeWithRateLimiter
  yield* Effect.log("submitting payroll change").pipe(
    withLimiter({
      key: "payroll-api:write",
      limit: 50,
      window: "1 minute",
      algorithm: "token-bucket",
      onExceeded: "delay"
    })
  )

  // A separate quota, using delay mode consistently for this key.
  yield* RateLimiter.sleep(limiter, {
    key: "hris-api:reports",
    limit: 200,
    window: "1 minute",
    algorithm: "fixed-window"
  })
  // Run the report here.

  // Adaptive lane: honor observed 429/Retry-After feedback, then learn a rate.
  const adaptive = yield* limiter.adaptiveConsume({
    key: "payroll-api:adaptive",
    tokens: 1,
    fallbackLimit: 50,
    fallbackWindow: Duration.minutes(1)
  })
  yield* Effect.sleep(adaptive.delay)

  const response = { status: 429, retryAfter: Duration.seconds(30) }
  yield* limiter.adaptiveFeedback({
    key: "payroll-api:adaptive",
    epoch: adaptive.epoch, // correlate feedback with the state used for this request
    tokens: 1,
    status: response.status,
    retryAfter: response.retryAfter
  })
})

// Both the direct consume and the wrapper use this one RateLimiter service.
const layers = RateLimiter.layer.pipe(
  Layer.provide(RateLimiter.layerStoreMemory) // in-process counters (not cross-process), swept every minute
)
// For cross-process:
// RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreRedis(redisConfig)))
```

**Stores.** `layerStoreMemory` keeps counters in the process; each entry expires once its state is indistinguishable from a key never seen (the same TTLs the Redis store sets), and a background sweep scoped to the layer removes expired entries every minute, so an idle store drains to empty. `layerStoreRedis` keeps a key's state under `<prefix><key>`, with token-bucket refill times at `<prefix><key>:refill` and adaptive state at `<prefix><key>:adaptive`; `%` and `:` in the key are percent-encoded, so two different keys never share state.

**Nonpositive limits admit nothing.** A `limit` of `0` or less rejects every positive token request in `"fail"` mode, and returns an infinite `delay` (without touching the store) in `"delay"` mode — so a `sleep` or `makeWithRateLimiter` call on such a key never resumes. Validate limits that come from configuration.

### Algorithms

- **fixed-window** — In `"fail"` mode the first positive admission starts a full window. Later calls do not extend it; the limit can be spent again immediately across the boundary. In `"delay"` mode the counter instead reserves future windows: each token extends the expiry by `window / limit`, and `remaining` can be negative. Do not mix algorithms, budgets or modes on a key.
- **token-bucket** — Tokens refill at whole-token boundaries over the window. This avoids fixed-window resets but still permits bursts up to bucket capacity; it is not a no-burst guarantee. Use it for sustained-rate control with an explicit burst allowance.

Adaptive limiting is a separate feedback API, not another `algorithm` string. Call `adaptiveConsume` before the request, retain its `epoch`, then report the response with `adaptiveFeedback`. The state progresses through `inactive`, `cooldown`, `learning`, and `learned`: a `429` with `Retry-After` starts or extends cooldown, later traffic measures an accepted rate, and learned state schedules future requests accordingly. The in-memory store coordinates only one process; use the Redis store when this learned state must be shared by several workers.

> **Note:** Writing a custom `RateLimiterStore`? `tokenBucket` must return `[remaining, elapsedMillis]` from **one atomic operation** — the tokens left after consuming, and the time since the current refill interval started (at least `0`, less than the refill interval). The limiter derives `delay` and `resetAfter` from both; returning `[remaining, 0]` reproduces the old timing error. Token-bucket timing follows whole-token refill boundaries, and fixed-window `resetAfter` reports the exact remaining window under `onExceeded: "delay"` instead of rounding up to a full window.

**Reach for it when** you need rate limits that work across multiple fibers or processes — protecting external APIs or enforcing per-tenant quotas in a multi-worker deployment.

## CircuitBreaker

`effect/persistence/CircuitBreaker` — experimental

Keyed circuit breakers for calls to an unreliable dependency. One breaker holds one circuit per key (a host, a tenant, an endpoint), and the circuit state lives in a `CircuitBreakerStore`: `layerStoreMemory()` keeps it in the process, `layerStoreRedis(options?)` (or `layerStoreRedisConfig`) shares it between processes through [`Redis`](#redis).

**Closed:** calls run and a trip policy watches their outcomes. **Open:** by default calls fail with `CircuitBreakerError` whose `reason` is `CircuitOpen` (carrying `retryAfter`). **HalfOpen:** after the open duration, the next admitted call probes the dependency. Concurrent calls fail with `CircuitHalfOpen`; a success closes the circuit, a failure reopens it, and an ignored probe frees the slot. The breaker does not sleep until recovery or retry the operation. Place a timeout and any safe retries *inside* it to record one outcome for the whole operation.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Data, Duration, Effect, Exit, Layer, Option, Schedule } from "effect"
import { HttpClient } from "effect/http"
import { CircuitBreaker } from "effect/persistence"

class PayrollError extends Data.TaggedError("PayrollError")<{ readonly status: number }> {}

declare const submitPayrollChange: (employeeId: string) => Effect.Effect<void, PayrollError>

const program = Effect.gen(function*() {
  const breaker = yield* CircuitBreaker.make({
    tripPolicy: CircuitBreaker.consecutive(5), // open after 5 failures in a row
    // Each consecutive opening lasts the schedule's next delay: 1 s, 2 s, 4 s, ...
    // The cap is measured in time spent open; past one minute openings stop growing.
    openDuration: Schedule.exponential("1 second").pipe(Schedule.upTo({ duration: "1 minute" }))
  })

  const submit = (employeeId: string) =>
    submitPayrollChange(employeeId).pipe(
      Effect.timeout("5 seconds"), // inside the breaker: a timeout counts as one failed call
      breaker.execute({
        key: "payroll-api",
        // A 4xx means payroll answered; only server errors and timeouts count against it.
        classify: (exit) =>
          Exit.isSuccess(exit)
            ? CircuitBreaker.success
            : Option.match(Exit.findErrorOption(exit), {
              onNone: () => CircuitBreaker.ignored, // defects are bugs, not outages
              onSome: (error) =>
                error._tag === "PayrollError" && error.status < 500 ? CircuitBreaker.success : CircuitBreaker.failure()
            })
      })
    )

  yield* submit("emp-42").pipe(
    Effect.catchReason("CircuitBreakerError", "CircuitOpen", (reason) =>
      Effect.logWarning(`payroll circuit open; retry in ${Duration.toMillis(reason.retryAfter)} ms`))
  )

  const state = yield* breaker.state("payroll-api") // { _tag: "Closed" | "Open" | "HalfOpen", ... }
  yield* Effect.log(`payroll circuit is ${state._tag}`)
}).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()))

// HTTP: one circuit per request origin, applied after retries so an open circuit skips the retry loop.
const GuardedClient = Effect.gen(function*() {
  const breaker = yield* CircuitBreaker.CircuitBreaker
  const client = yield* HttpClient.HttpClient
  return client.pipe(
    HttpClient.retryTransient({ times: 2 }),
    HttpClient.withCircuitBreaker({ breaker })
  )
})

const BreakerLive = CircuitBreaker.layer({
  tripPolicy: CircuitBreaker.rate({ threshold: 0.5, size: 20 }), // >= 50% of the last 20 calls failed
  openDuration: "30 seconds"
}).pipe(Layer.provide(CircuitBreaker.layerStoreMemory()))

const _ = [program, GuardedClient, BreakerLive]
```

| Option or API | Meaning |
| --- | --- |
| `consecutive(n)` | opens after `n` failures in a row, counted in order of completion; only a success resets the streak |
| `rate({ threshold?, size?, minimumCalls? })` | opens when the failure fraction over the last `size` recorded outcomes reaches `threshold` (defaults `0.5`, `100`, and `minimumCalls = size`) |
| `openDuration` | a duration, or a `Schedule` whose n-th delay is the n-th consecutive opening (last delay repeats on exhaustion); backoff resets once the circuit has stayed closed as long as it was last open |
| `maxOpenDuration` | caps a `failure({ retryAfter })` hint (default one hour); it never caps `openDuration` |
| `onStoreError` | On **admission** store failure, `"allow"` (default) runs the call unrecorded; `"fail"` rejects it with `CircuitBreakerStoreError`. A later failure to record an outcome does not replace the call's result. |
| `classify` | `(exit, { probe }) => Outcome` (or an `Effect` of one) selects `success`, `ignored`, or `failure({ retryAfter? })`. Pure interruption bypasses classification and counts as ignored. Otherwise the default counts any failed exit, including a defect. `probe` is `true` in HalfOpen. If the classifier dies, the breaker records `ignored` and propagates the defect, combining it with any original failure. The write may already have succeeded. |
| `onRejection` (per `execute`) | `"fail"` (default) fails a call the circuit refuses with `CircuitOpen` / `CircuitHalfOpen`; `"allow"` runs the refused call **unrecorded** instead. Admitted calls, the probe included, are recorded either way — so a write that must always run can still feed the circuit that guards the reads sharing its key |
| `state(key)` / `transitions` | read one circuit from the shared store / a stream of this breaker instance's own transitions |

- **One policy per key.** Breakers that share a key and a store share one circuit, and nothing checks that their policies agree; separate them with distinct keys or a Redis `prefix`. `CircuitBreaker.layer(options)` provides one default `CircuitBreaker` service; for several policies, use a `LayerMap` over `CircuitBreaker.layer` with one shared store.
- **It is silent.** It emits no metrics or spans: observe it through `state`, `transitions`, and the typed rejection. Store errors it swallows (a fail-open admit, a failed record, a failed Redis lease renewal) are logged at `References.UnhandledLogLevel`.
- **Redis store details.** Each circuit is one hash at `prefix + key` (default prefix `"circuitbreaker:"`), timed by the Redis server clock, and requires Redis 5 or later. The probe holds a lease (`probeLease`, default 10 seconds) renewed while it runs; if renewals cannot reach Redis, the lease lapses and a second probe can start. Idle keys expire after `idleTimeToLive` (default one hour) and restart Closed.
- **HTTP.** `HttpClient.withCircuitBreaker({ breaker, key?, classify? })` (its `classify` receives `{ probe }` too) keys circuits by request origin and classifies with `HttpClient.circuitBreakerClassifier`: `408`, `500`, `502`, `503`, `504`, transport errors, and timeouts are failures; other responses (including other 4xx) are successes; `429`, encode/decode errors, and defects are ignored. Apply it after `withRateLimiter` and `retryTransient` (which never retries a `CircuitBreakerError`), and give `withRateLimiter` a `times` bound so a long `429` wait cannot hold the probe slot. See [HttpClient](../interfaces/http-client).

**Reach for it when** a dependency that is down should be failed fast and given room to recover, rather than hit by every caller and every retry.

## Redis

`effect/persistence/Redis` — unstable

A thin service wrapper around a Redis client used internally by the other persistence modules. Provides four primitives: `send` for raw Redis commands on the shared connection, `subscribe(channel)` for a scoped pub/sub subscription delivered as a `Queue.Dequeue<RedisMessage, RedisError>`, `eval` for executing typed Lua scripts via `EVALSHA` (with automatic script loading and SHA caching via `SCRIPT LOAD`), and `reserve` for leasing a dedicated pooled connection.

Import the `Redis` namespace from `effect/persistence`; its service tag is `Redis.Redis`. `NodeRedis.layer(options)` / `NodeRedis.layerConfig(...)` from `@effect/platform-node` and the `BunRedis` / `DenoRedis` equivalents provide both that service and their respective platform clients. Node needs `redis` 5.1.0 or newer (below 7). Closing the Node layer destroys the shared client, fails in-flight commands and aborts pending connections. Interrupting a stalled subscription also closes its subscriber connection.

All three accept `Redis.PoolOptions` for `reserve`: `maxConnections` (default 10), `minConnections` (0), `idleTimeout` (60 seconds), and `acquireTimeout` (unbounded by default; on expiry `reserve` fails with `RedisError`). For another client, supply `send`, `subscribe` and `connect` to `Redis.make`, optionally with `pool`.

> **Migration:** `Redis.make` requires a `connect` option that opens one dedicated connection (`{ send, close }`); its `close` must fail any command still in flight on that connection. Hand-written `Redis.Redis` implementations must add `reserve`.

**Blocking commands go on a reserved connection.** `XREAD BLOCK`, `XREADGROUP BLOCK`, `BLPOP`, `BRPOP`, `BLMOVE`, `BLMPOP`, and `WAIT` hold up every command queued behind them on the shared connection. `yield* redis.reserve` leases a connection (`{ send, eval }`) that no other caller shares until the current scope closes; it then returns to the pool, unless a command on it failed, was interrupted, or is still running, in which case it is closed. The built-in reserved connections do not reconnect: a dropped socket fails the in-flight command and the connection leaves the pool.

```ts
import { Effect, Layer } from "effect"
import { Redis } from "effect/persistence"

// Adapter contract, not a specific Redis library. The caller owns the shared client.
interface RawClient {
  call(command: string, ...args: string[]): Promise<unknown>
  // Register on a subscriber connection; wait rejects on a dropped connection.
  subscribe(channel: string, listener: (message: string) => void): Promise<{
    wait: (signal: AbortSignal) => Promise<void>
    unsubscribe: () => Promise<void>
  }>
  // Opens another connection with the same settings.
  duplicate(): Promise<RawClient>
  // Closes the socket, rejecting commands still in flight.
  destroy(): void
}
declare const redisClient: RawClient

const sendWith = (client: RawClient) =>
<A = unknown>(command: string, ...args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: () => client.call(command, ...args) as Promise<A>,
    catch: (e) => new Redis.RedisError({ cause: e })
  })

// Redis.make returns an Effect — provide it with Layer.effect
const RedisLayer = Layer.effect(
  Redis.Redis,
  Redis.make({
    send: sendWith(redisClient),
    // One dedicated connection per reservation; `close` must fail in-flight commands.
    connect: Effect.tryPromise({
      try: () => redisClient.duplicate(),
      catch: (e) => new Redis.RedisError({ cause: e })
    }).pipe(
      Effect.map((connection) => ({
        send: sendWith(connection),
        close: Effect.sync(() => connection.destroy())
      }))
    ),
    pool: { maxConnections: 4, acquireTimeout: "5 seconds" },
    // Scoped subscription: register the listener, unsubscribe when the scope closes,
    // and return an Effect that fails if the subscriber connection later breaks.
    subscribe: (channel, onMessage) =>
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => redisClient.subscribe(channel, (message) => onMessage({ channel, message })),
          catch: (e) => new Redis.RedisError({ cause: e })
        }),
        (subscription) => Effect.promise(() => subscription.unsubscribe())
      ).pipe(Effect.map((subscription) => Effect.tryPromise({
        try: (signal) => subscription.wait(signal),
        catch: (e) => new Redis.RedisError({ cause: e })
      })))
  })
)

// With the Redis layer provided, the persistence modules pick it up:
// Persistence.layerRedis
// RateLimiter.layerStoreRedis(config)
// PersistedQueue.layerStoreRedis(config)

// Lua scripting: Redis.script takes (paramsToArgs, { lua, numberOfKeys })
// Use .withReturnType<R>() to type the return value.
const atomicIncrScript = Redis.script(
  // First arg: maps typed params to the Redis args array
  (key: string, amount: string) => [key, amount],
  {
    lua: `
      local current = redis.call('GET', KEYS[1])
      local next = (tonumber(current) or 0) + tonumber(ARGV[1])
      redis.call('SET', KEYS[1], tostring(next))
      return next
    `,
    numberOfKeys: 1  // constant — or pass a function (key, amount) => number
  }
).withReturnType<number>()

// Example: atomically increment a per-department merit-budget draw-down counter
const program = Effect.gen(function*() {
  const redis = yield* Redis.Redis
  const evalScript = redis.eval(atomicIncrScript)

  // First call: SCRIPT LOAD → EVALSHA. Subsequent calls: EVALSHA directly.
  // On NOSCRIPT error (Redis restart): automatically reloads and retries.
  const newTotal = yield* evalScript("budget:dept:engineering:drawn", "5000")
  console.log("total drawn this cycle:", newTotal)
})

// A blocking read on a leased connection, so other commands are not held up.
const nextApproval = Effect.scoped(
  Effect.gen(function*() {
    const redis = yield* Redis.Redis
    const connection = yield* redis.reserve // returned to the pool when the scope closes
    return yield* connection.send<[string, string] | null>("BLPOP", "approvals:pending", "5")
  })
)
```

`redis.subscribe(channel)` returns a scoped, unbounded dequeue. **Read the dequeue to observe failures**: even setup errors are routed there. Scope closure shuts it down. Node and Deno subscribers reconnect and re-subscribe after connection loss, with gaps; Bun fails the dequeue instead. Use pub/sub as a wake-up signal, not a durable log. Similarly, `BLPOP` above removes an item before processing; use `PersistedQueue` if a worker crash must not discard it.

> **Note:** `Redis.make` caches loaded script SHAs and retries `EVALSHA` once after reloading on `NOSCRIPT`. A lost response to a mutation is different: retrying an increment may apply it twice. `send<A>` and `.withReturnType<A>()` declare result types; neither validates a server response.

**Reach for it when** you want Redis backing for any persistence module, or when you need to run Lua scripts with automatic SHA caching and error handling.
