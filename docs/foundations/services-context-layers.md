# Services, Context & Layers

The `R` in `Effect<A, E, R>` names the services the program still needs. **Context** holds their implementations; a **Layer** describes how to build and release them. The ordinary runners require `R = never` at compile time. There is no runtime wait for missing services: bypass the types and a missing lookup dies.

> **Official examples:** Effect's release-matched [`ai-docs` service examples](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/01_effect/03_services) cover `Context.Service`, `Context.Reference`, Layer composition, and dynamically constructed Layers.

> **Official guides:** [Managing Services](https://effect.website/docs/v4/requirements-management/services). These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

![Diagram: Layers build dependencies first (Config, Database, Repository, HttpServer), the program runs with the services, and teardown releases them in reverse order](/diagrams/layer-build-teardown.svg)

_Dependencies build first and outlive their consumers. A shared pool closes after its last user releases it; independent branches have no relative teardown order._

## Context

`effect/Context` — stable

A type-safe, immutable map from service tags to implementations. Declare services with `Context.Service` to get the tag, the accessor, and a default layer attachment point; the type system tracks requirements in `R`.

**Mental model.** A `Map<Tag, Impl>` whose keys are tracked at the type level, so requirements accumulate in `R` until provided.

`Context.add` shadows an earlier binding without mutating the original context. `Context.merge(left, right)` prefers the right binding on a collision. `Context.get` also resolves a `Context.Reference`'s default.

Most additions use a small overlay instead of copying the whole map. A new key beyond the depth limit (8 by default) triggers a rebase; repeated lookups into the base can also flatten an overlay. `Context.makeUnsafe(map, { maxDepth })` tunes this tradeoff and **retains** the supplied `Map`, so do not mutate it afterwards. `add`, `pick`, `omit`, and `merge` preserve the depth setting; `mergeAll` uses the default.

```ts
import { Context, Effect, Layer, Schema } from "effect"

// Define a tagged error for HRIS connectivity failures.
class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {
  reason: Schema.String
}) {}

// The canonical v4 service: a class extending Context.Service.
class Hris extends Context.Service<Hris, {
  readonly getEmployee: (id: string) => Effect.Effect<
    { id: string; name: string; level: number; baseSalary: bigint; departmentId: string },
    HrisUnavailable
  >
  readonly listDepartmentEmployees: (departmentId: string) => Effect.Effect<
    ReadonlyArray<{ id: string; name: string; level: number }>,
    HrisUnavailable
  >
}>()("hr/Hris") {
  // Hang the implementation on a static layer.
  static readonly layer = Layer.effect(Hris, Effect.gen(function*() {
    yield* Effect.log("connecting to HRIS")
    return Hris.of({
      getEmployee: (id) =>
        Effect.succeed({ id, name: "Alice Nguyen", level: 4, baseSalary: 145000n, departmentId: "eng" }),
      listDepartmentEmployees: (departmentId) =>
        Effect.succeed([{ id: "e1", name: "Alice Nguyen", level: 4 }])
    })
  }))
}

// Consume it: `yield* Hris` reads it from context; R now includes Hris.
const getEngineeringHeadcount = Effect.gen(function*() {
  const hris = yield* Hris
  const employees = yield* hris.listDepartmentEmployees("eng")
  return employees.length
})
```

Use when defining any injectable capability.

> **Note:** The string key (`"hr/Hris"`) is the runtime identity: two classes that share a key resolve to the same context entry, so keep keys unique across the application and its libraries — a `package/Name` prefix is the usual convention.

**A service missing at run time is a defect, not a typed error.** The type system normally prevents it, but casts, `Context.getUnsafe`, and hand-built contexts can still reach a lookup with no entry; it throws a `Context.ServiceNotFoundError`, which inside an Effect becomes a `Die`. Recognize it with `Context.isServiceNotFoundError(defect)` and read the missing service's string key from `.key` instead of parsing the message — useful in a test harness or a startup reporter that names the unwired service.

### Reading a service

`yield* Service` inside `Effect.gen` is the default. Every service class also carries two static accessors for single calls: `Service.use(f)` resolves the service and runs an effect-returning callback, and `Service.useSync(f)` does the same for a pure projection. All three forms add the service to `R`.

```ts
import { Context, Effect } from "effect"

class CompBands extends Context.Service<CompBands, {
  readonly bandFor: (level: number) => Effect.Effect<{ readonly min: bigint; readonly max: bigint }>
  readonly currency: string
}>()("hr/CompBands") {}

// Effect<{ min; max }, never, CompBands>
const levelFourBand = CompBands.use((bands) => bands.bandFor(4))

// Effect<string, never, CompBands>
const currency = CompBands.useSync((bands) => bands.currency)

// Recover the implementation type for helper signatures and test doubles.
type CompBandsShape = Context.Service.Shape<typeof CompBands>
declare const auditBands: (bands: CompBandsShape) => Effect.Effect<void>
```

Use `use` for one-liners and adapters such as `runtime.runPromise(CompBands.use(...))`; inside a larger generator, `yield*` reads better and resolves the service once.

### Designing a service contract

The service shape is the part of a capability that every caller, fake, and future implementation must agree on. Decide it before writing a Layer.

- **Name the service for a business capability and its methods with domain verbs** — `RaiseApprovals.submit` tells a reviewer what may happen; `Manager.execute` or generic CRUD hides it.
- **Every method returns an `Effect` whose `E` lists the expected failures, and no method throws** — a `throw` inside a method body becomes a defect, so an upstream `Effect.catchTag` never sees it. Fakes obey the same rule (`Effect.fail(new HrisUnavailable(...))`, not `throw`); otherwise tests exercise a different failure channel than production.
- **Prefer `R = never` for self-contained operations.** Capture construction inputs such as a shared `PayrollClient` in the Layer so callers and tests need not provide them. Keep a genuine **call-time** requirement visible: a method lending a connection to the caller can require `Scope`, and a method reading the current principal must not capture one request's identity when building an application-wide service.
- **Do not leak the implementation through parameters or fields** — no transaction handle, SQL client, logger, mutable state, or concrete class in the shape. If callers must pass one, the boundary is in the wrong place.
- **One service per capability, not per method** — split when consumers use unrelated halves or implementations vary independently, not to make mocking easier.

Before adding a boundary, ask: which capability is this, which decisions hide behind it, would two honest implementations obey one contract, is substitution valuable (test, tenant, vendor), and does it point dependencies the right way? If most answers are "no", a plain function is enough.

```ts
import { Context, Effect, Layer, Schema } from "effect"

class PayrollRejected extends Schema.TaggedError<PayrollRejected>()("PayrollRejected", {
  employeeId: Schema.String
}) {}

class PayrollClient extends Context.Service<PayrollClient, {
  readonly post: (employeeId: string, amount: bigint) => Effect.Effect<void, PayrollRejected>
}>()("hr/PayrollClient") {}

class AuditLog extends Context.Service<AuditLog, {
  readonly record: (entry: string) => Effect.Effect<void>
}>()("hr/AuditLog") {}

// Leaky shape — every caller of `apply` would have to provide PayrollClient:
//   readonly apply: (...) => Effect.Effect<void, PayrollRejected, PayrollClient>

class RaiseApprovals extends Context.Service<RaiseApprovals, {
  // Business input, business failure, R = never.
  readonly apply: (employeeId: string, amount: bigint) => Effect.Effect<void, PayrollRejected>
}>()("hr/RaiseApprovals") {
  static readonly layer = Layer.effect(RaiseApprovals, Effect.gen(function*() {
    // Construction dependencies are captured once, here.
    const payroll = yield* PayrollClient
    const audit = yield* AuditLog
    return RaiseApprovals.of({
      apply: Effect.fn("RaiseApprovals.apply")(function*(employeeId: string, amount: bigint) {
        yield* payroll.post(employeeId, amount)
        yield* audit.record(`raise applied for ${employeeId}`)
      })
    })
  }))
}

// The Layer's inputs list what construction needs; the method's type does not.
const checked: Layer.Layer<RaiseApprovals, never, PayrollClient | AuditLog> = RaiseApprovals.layer
```

Review question: does any public method make its caller provide something only the implementation needs? If so, move that dependency into the Layer constructor.

### Providing one value or building a graph

Pick the cheapest seam that fits the implementation. **Move to a Layer as soon as the implementation needs state, configuration, an effectful constructor, other services, or a lifetime.**

| Seam | Use it when | Effect on `R` |
| --- | --- | --- |
| `Effect.provideService(Service, value)` | The implementation already exists as a value: a focused unit-test fake, a script, a per-request value set by middleware. | Removes exactly one identifier per call, so the type shows what is still unwired. |
| `Effect.provide(context)` | Several ready values travel together; build the bundle with `Context.make(A, a).pipe(Context.add(B, b))`. | Removes every key in the `Context`. |
| A test Layer (`Layer.succeed`, `Layer.effect`, `Layer.mock`) | The fake needs state, a constructor effect, or one shared instance for a whole test. | Removes the Layer's outputs and adds its inputs. |
| The live graph | The application edge: one composed Layer, provided once. | Closes `R` to `never`. |

```ts
import { Context, Effect, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {
  reason: Schema.String
}) {}

class Directory extends Context.Service<Directory, {
  readonly managerOf: (employeeId: string) => Effect.Effect<string, HrisUnavailable>
}>()("hr/Directory") {}

class Notifier extends Context.Service<Notifier, {
  readonly notify: (employeeId: string, message: string) => Effect.Effect<void>
}>()("hr/Notifier") {}

const notifyManager = Effect.fn("notifyManager")(function*(employeeId: string) {
  const directory = yield* Directory
  const notifier = yield* Notifier
  const manager = yield* directory.managerOf(employeeId)
  yield* notifier.notify(manager, `raise pending for ${employeeId}`)
})

// One value at a time: R shrinks from Directory | Notifier to Notifier to never.
const withDirectory = notifyManager("e42").pipe(
  Effect.provideService(Directory, Directory.of({ managerOf: () => Effect.succeed("m7") }))
)
const closed = withDirectory.pipe(
  Effect.provideService(Notifier, Notifier.of({ notify: () => Effect.void }))
)

// A failing fake still uses the typed channel.
const hrisDown = Directory.of({
  managerOf: () => Effect.fail(new HrisUnavailable({ reason: "maintenance window" }))
})

// Several ready values as one Context.
const fakes = Context.make(Directory, hrisDown).pipe(
  Context.add(Notifier, Notifier.of({ notify: () => Effect.void }))
)
const closedWithContext = Effect.provide(notifyManager("e42"), fakes)
```

**Provide live implementations at application or module edges, and fakes at test edges.** An `Effect.provide(PayrollClient.layer)` or `Effect.provideService(PayrollClient, liveClient)` buried inside a reusable function makes `R` look clean while hard-wiring production I/O. Tests silently reach the network and callers cannot substitute a recorder. The Layer form can also repeat construction on every call (see [What is shared, and what is rebuilt](#what-is-shared-and-what-is-rebuilt)).

### Optional services

`Effect.serviceOption(Service)` returns `Effect<Option<Shape>>` and does **not** add the service to `R`. Use it for a capability the host may or may not install — a plugin or telemetry hook — and handle both branches. With a [`Context.Reference`](#references) it returns `Some` even when only the default exists. The compiler will not remind anyone to install an optional service, so use an ordinary required lookup for a mandatory audit trail.

```ts
import { Context, Effect, Option } from "effect"

class AuditSink extends Context.Service<AuditSink, {
  readonly write: (event: string) => Effect.Effect<void>
}>()("hr/AuditSink") {}

// Effect<void, never, never> — AuditSink is not a requirement.
const recordApproval = Effect.gen(function*() {
  const sink = yield* Effect.serviceOption(AuditSink)
  if (Option.isSome(sink)) {
    yield* sink.value.write("raise-approved")
  }
})
```

### Declaring the constructor with `make`

`Context.Service<Self>()("key", { make })` infers the shape from the `make` effect and exposes it as a static, so the usual pair of Layers is one line each. Upstream code and the rest of this handbook use both styles; they produce the same kind of key.

```ts
import { Context, Effect, FileSystem, Layer } from "effect"

class OfferLetterTemplates extends Context.Service<OfferLetterTemplates>()("hr/OfferLetterTemplates", {
  make: Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      load: (name: string) => fs.readFileString(`templates/${name}.html`)
    } as const
  })
}) {
  // Layer<OfferLetterTemplates, never, FileSystem> — dependencies still open.
  static readonly layerNoDeps = Layer.effect(this, this.make)
}
```

`layerNoDeps` means **no dependencies wired in**, not “requires nothing”: here `FileSystem` is still an input. Reserve `layer` for the variant with its unambiguous production dependencies provided. (The official guides call the first one `layerWithoutDependencies`; it is a naming convention, not an API.) Prefer the explicit shape parameter, as in `Hris` above, when the contract should be reviewed separately from any implementation.

> **Note:** A few unstable library services — `LanguageModel`, `EmbeddingModel`, `Chat`, and `Reactivity` — have branded shapes that carry a `[TypeId]` field. Build custom implementations and fakes with the module's own constructors (for example `LanguageModel.make`) rather than an object literal, so the brand is present.

## Layer

`effect/Layer` — stable

A recipe that builds one or more services (possibly from other services) with acquisition and release. Layers are *memoized* and composed into a single dependency graph.

**Mental model.** A constructor with a lifecycle. `Layer.effect(Tag, build)` builds a service from an effect; if `build` uses `acquireRelease`, the layer manages cleanup. Wire layers with:

| Combinator | Use it to |
| --- | --- |
| `Layer.effect` / `succeed` / `sync` | Build a service from an effect / a ready value / a thunk. |
| `Layer.provide(dep)` | Satisfy a layer's dependencies — **without** re-exposing them to the rest of the app. |
| `Layer.provideMerge(dep)` | Same, but ALSO keep `dep` in the output (expose it upward). |
| `Layer.merge` / `mergeAll` | Combine independent layers side by side. |
| `Layer.unwrap` | Build a layer dynamically from an `Effect`/`Config`. |
| `Layer.effectDiscard` | Run a background/side-effecting layer with no service output. |
| `Layer.launch` | Turn a layer into a long-running program (your app entry point). |
| `Layer.tap` / `tapError` / `tapCause` | Observe a successful build (receives the built `Context`) or a failed one, without changing what the layer provides. |
| `Layer.catch` / `catchTag` / `catchCause` / `orDie` | Recover construction with a fallback layer, or turn a startup failure into a defect. |
| `Layer.fresh` | Build a private copy of a layer and its dependencies, outside the shared memo map. |
| `Layer.build` | Build a layer into a `Context` value for inspection or manual wiring. The result requires `Scope`, and the built services live only until that scope closes — use the `Context` inside the same `Effect.scoped` region. |
| `Layer.withSpan(name, options?)` | Trace a layer: the span starts with construction and ends when the layer's scope closes; `onEnd` receives the span and the scope's `Exit`. The usual span options apply in both call forms, including `captureStackTrace` (`false`, or a lazy stack string that points at your call site). |

Read a layer type as `Layer<Provides, ConstructionError, Requires>`. A composed application layer should end with `Requires = never`.

Memoization is by **Layer object identity within a build/MemoMap**. Reuse one named layer value when two branches must share one pool or resource; reconstructing an equivalent layer expression creates a different identity. `merge` / `mergeAll` build independent branches concurrently and share any repeated dependency value. `Layer.fresh(layer)` deliberately opts out and builds a separate instance.

For tests, `Layer.mock(Service, partial)` lets you provide only the effectful methods a test uses; an omitted Effect/Stream/Channel method dies with `UnimplementedError`, while ordinary non-effect fields remain required. Layer construction failures can be handled before wiring with `catchTag`, `catchCause`, or `orDie`. The advanced `makeMemoMap`, `forkMemoMap`, and `buildWithMemoMap` APIs support dynamic runtimes: a child memo map can reuse parent entries while keeping its new allocations isolated. `Layer.forkMemoMap(parent, { fresh: [layer] })` (also `forkMemoMapUnsafe` and `Layer.CurrentMemoMap.forkOrCreate(context, { fresh })`) lists layers the child must build again instead of reusing from the parent; each is then memoized in the child.

```ts
import { Config, Effect, Layer } from "effect"

// CompService depends on Hris and a config-driven PayrollClient.
// Provide Hris beneath CompService; PayrollClient is wired separately.
// The app only sees CompService + ReviewService in its R.
const AppLayer = Layer.mergeAll(
  CompService.layer.pipe(Layer.provide(Hris.layer)),
  ReviewService.layer.pipe(Layer.provide(Hris.layer))
)

// Layer.unwrap: choose which HRIS layer to build based on config.
const HrisLayer = Layer.unwrap(
  Effect.gen(function*() {
    const useSandbox = yield* Config.Boolean("HRIS_SANDBOX").pipe(Config.withDefault(false))
    return useSandbox ? Hris.layerSandbox : Hris.layer
  })
)

// Run the compensation-planning server as the application entry point.
const main = Layer.launch(CompPlanningServer.pipe(Layer.provide(AppLayer)))
```

`HrisLayer` above illustrates a separate choice. To actually honor `HRIS_SANDBOX`, provide that same `HrisLayer` value to both branches instead of `Hris.layer`. Defining a Layer does not install it.

Official guides: [Managing Layers](https://effect.website/docs/v4/requirements-management/layers) (it uses the name `layerWithoutDependencies`), [Layer Memoization](https://effect.website/docs/v4/requirements-management/layer-memoization) (its "providing locally" section describes only the sibling case; nested reuse and `{ local: true }` are covered below).

### Resourceful services

A service that owns a connection, pool, subscription, or background fiber is built with `Layer.effect(Service, Effect.gen(...))` whose constructor yields `Effect.acquireRelease(open, close)`. `acquireRelease` requires `Scope`, and `Layer.effect` returns `Layer<I, E, Exclude<R, Scope>>`: the layer build owns that scope, so callers depend on the capability while the Layer owns the client's lifetime.

```ts
import { Config, Context, Effect, Layer, Redacted, Schema } from "effect"

class PayrollUnavailable extends Schema.TaggedError<PayrollUnavailable>()("PayrollUnavailable", {
  reason: Schema.String
}) {}

interface PayrollConnection {
  readonly submit: (runId: string, signal: AbortSignal) => Promise<void>
  readonly close: () => Promise<void>
}
declare const connectPayroll: (url: URL, token: string) => Promise<PayrollConnection>

class PayrollGateway extends Context.Service<PayrollGateway, {
  readonly submitRun: (runId: string) => Effect.Effect<void, PayrollUnavailable>
}>()("hr/PayrollGateway") {
  // Layer<PayrollGateway, PayrollUnavailable | ConfigError> — no Scope in the inputs.
  static readonly layer = Layer.effect(PayrollGateway, Effect.gen(function*() {
    const url = yield* Config.URL("PAYROLL_URL")
    const token = yield* Config.Redacted("PAYROLL_TOKEN")
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => connectPayroll(url, Redacted.value(token)),
        catch: () => new PayrollUnavailable({ reason: "connection failed" })
      }),
      (open) => Effect.promise(() => open.close())
    )
    return PayrollGateway.of({
      submitRun: (runId) =>
        Effect.tryPromise({
          try: (signal) => connection.submit(runId, signal),
          catch: () => new PayrollUnavailable({ reason: "submission failed" })
        })
    })
  }))
}
```

- **Construction and use fail separately.** `connectPayroll` failing prevents the Layer from building; a rejected `submit` fails just that call. The adapter forwards cancellation to `submit` and avoids copying potentially sensitive driver messages into errors. A rejected `close()` is a defect here.
- **Bracket each allocation separately.** By default `acquireRelease` masks interruption through acquisition and finalizer registration. The driver must bound connection and close times and clean up any partial allocation if connection fails: there is no handle to release until acquisition succeeds.
- **`Layer.succeed` packages a finished value, so it cannot express teardown.** Anything that must be closed needs an owner, typically `Layer.effect` with a scoped constructor.
- **There is no `Layer.scoped`.** `Layer.effect` already handles a `Scope` requirement.
- **Match the resource's lifetime to the Layer's owner.** A client built anew for each request can turn a traffic spike into a connection spike even with perfect cleanup. App-lifetime resources belong in the application graph; per-key resources belong in a [`LayerMap`](#layermap).

### What is shared, and what is rebuilt

A **memo map** shares a memoized Layer's in-flight build and its result. Entries are reference-counted: when the last scope using one closes, the entry is removed and the layer's finalizers run. Ask: “Do both requests reach the same live entry for the same Layer object?” The **input context is not part of the key**: supplying two different configurations to the same client Layer in one graph can give both branches the first client's settings. Use a distinct constructor Layer per configuration or isolate the varying part with `Layer.fresh`.

By default `Effect.provide(layer)` builds with a memo map **forked from the fiber's current one** — the map installed by an enclosing Layer build — or with a new map when there is none. A fork reads its parent's entries and writes only to itself. These are the acquisition counts for a memoized constructor such as `Layer.effect`:

| Situation | Builds of `PoolLive` | Why |
| --- | --- | --- |
| One build reaches the same layer value through several branches (`merge`, `provide`, `provideMerge`, or `Effect.provide([A, B])`) | 1 | One memo map, one identity. |
| Two equivalent layer *expressions* (a layer-returning function called twice, an inline `Layer.effect(...)` repeated) | 2 | Different identities. |
| Two sibling `Effect.provide(PoolLive)` calls — sequential or concurrent — with no live ancestor entry for `PoolLive` | 2 | Each call writes to its own fork. Siblings never see each other's entries, but both can reuse an ancestor's pool if present. |
| `Effect.provide(PoolLive)` nested inside a region whose enclosing build already built `PoolLive`: an outer `Effect.provide`, a `ManagedRuntime`, or a chained `.pipe(Effect.provide(A), Effect.provide(B))` | 1 | The inner build finds the live entry in the parent map — even when the outer graph kept the pool private with `Layer.provide`. |
| The same nested provide with `{ local: true }` | 2 | A brand-new memo map: the whole provided graph, dependencies included, is rebuilt and then released when that effect ends. |
| `Layer.fresh(layer)` inside a build | one more | The wrapped layer is built with a new memo map, so it and its dependencies are private to that branch. |
| One *composed* layer value (the result of `Layer.provide`, `provideMerge`, `merge`, or `mergeAll`) referenced from several parents | 1 | Composed layers are memoized by identity like any other layer value, so the composition — including any `Layer.fresh` inside it — runs once per memo map. Write the composition once and reuse the value; calling a function that recomposes it each time creates new identities. |

```ts
import { Context, Effect, Layer } from "effect"

class PayrollPool extends Context.Service<PayrollPool, { readonly id: number }>()("hr/PayrollPool") {}

let opened = 0
const PayrollPoolLive = Layer.effect(
  PayrollPool,
  Effect.acquireRelease(
    Effect.sync(() => ({ id: ++opened })),
    () => Effect.log("pool closed")
  )
)
const poolId = PayrollPool.useSync((pool) => pool.id)

// Siblings: two builds, two pools — [1, 2] if run first.
const siblings = Effect.all([
  Effect.provide(poolId, PayrollPoolLive),
  Effect.provide(poolId, PayrollPoolLive)
])

// Both reuse the enclosing pool — [3, 3] if run after siblings.
const nested = siblings.pipe(Effect.provide(PayrollPoolLive))

// Deliberate isolation: a private pool, released when this effect ends.
const isolated = Effect.provide(poolId, PayrollPoolLive, { local: true })
```

- **Provide the application graph once, at the edge** (or build one [`ManagedRuntime`](fibers-scopes-runtimes#managedruntime)). Without a live ancestor entry, a per-handler `Effect.provide(DbLive)` opens a pool per request.
- **Rebuilding is not cloning.** Even `Layer.fresh(Layer.succeed(Store)(existingMap))` returns `existingMap`. Allocate mutable state inside `Layer.sync` or `Layer.effect` if a new build must start empty.
- **Sharing is the resource-safety default.** Without it every dependent service would open its own client and register its own finalizer: a connection storm under load and more to unwind on failure.
- **A build that is interrupted still completes its memo-map entry.** Every requester already waiting on that layer value — including the one that triggered the build — receives the same interrupted `Exit` instead of hanging, and the shared entry is released once the owning scope closes.
- **`{ local: true }` and `Layer.fresh` are for required isolation** — per-tenant, per-test, or per-transaction resources. Never reach for them to silence a type error; they duplicate pools, caches, and subscriptions.
- **Test build-frequency claims.** Count acquisitions and assert `1` for a shared node and `n` only where isolation is intended. When you write "built once", name the scope and the memo map that make it true.

The `Effect.provide` API documentation says layers are "shared between provide calls" by default; that sentence describes the nested case in the table, not siblings. For dynamic runtimes, `Layer.makeMemoMap`, `Layer.forkMemoMap`, and `Layer.buildWithMemoMap` expose the same mechanism directly, and `ManagedRuntime.make(layer, { memoMap })` lets several runtimes share one map.

### Reading and composing the graph

Before composing, inventory each Layer: what it **provides**, what it **requires**, how often it should be **built**, and whether it is stateful, expensive, scoped, or deliberately fresh. Then apply one combinator at a time and restate the edge: required before, consumed by this step, still required, exposed.

| Step | Provides | Still requires |
| --- | --- | --- |
| `RaiseApprovals.layer` | `RaiseApprovals` | `PayrollClient`, `AuditLog` |
| `.pipe(Layer.provide(PayrollClient.layer))` | `RaiseApprovals` | `AuditLog`, plus whatever `PayrollClient.layer` requires |
| `.pipe(Layer.provideMerge(AuditLog.layer))` | `RaiseApprovals`, `AuditLog` | what `PayrollClient.layer` and `AuditLog.layer` require |

- **Keep feature graphs honestly open and close them only at the composition root.** A feature module exports a Layer that still requires the database or HTTP client; the root supplies them once.
- **Do not permute combinators until the compiler is quiet.** That can hide an output another branch needs or build an unintended topology. Read the remaining `Requires` and wire exactly that.
- **`Layer.merge` does not feed siblings.** A layer that must see another's output — including a `ConfigProvider`, logger, or tracer override — takes it through `Layer.provide` / `provideMerge`, not by sitting next to it.
- **Name feature Layers** (`const CompensationLive = ...`) so inferred types and error messages stay readable, and so the value has one identity to share.

### Observing and recovering construction

Layer construction is where startup failures surface: missing configuration, an unreachable database, a rejected credential. `Layer.tap` and `Layer.tapError` can log those moments without changing the output services. A fallible observer adds its own errors and requirements; the observer can run once per use even when the underlying acquisition is shared. Count acquisitions **inside** the constructor, not in a `tap` on the Layer. `Layer.catch`, `catchTag`, and `catchCause` swap in a fallback layer; `Layer.orDie` declares the failure unrecoverable.

```ts
import { Context, Effect, Layer, Schema } from "effect"

class BandCatalogUnavailable extends Schema.TaggedError<BandCatalogUnavailable>()("BandCatalogUnavailable", {
  reason: Schema.String
}) {}

class BandCatalog extends Context.Service<BandCatalog, {
  readonly source: "remote" | "bundled-snapshot"
}>()("hr/BandCatalog") {}

declare const BandCatalogRemote: Layer.Layer<BandCatalog, BandCatalogUnavailable>
declare const BandCatalogSnapshot: Layer.Layer<BandCatalog>

// Layer<BandCatalog, never, never>
const BandCatalogLive = BandCatalogRemote.pipe(
  Layer.tapError((error) => Effect.logWarning("band catalog unreachable; serving bundled snapshot", error)),
  Layer.catchTag("BandCatalogUnavailable", () => BandCatalogSnapshot),
  Layer.tap((context) => Effect.logInfo(`band catalog ready: ${Context.get(context, BandCatalog).source}`))
)
```

A `tapError` / `tapCause` observer must accept the layer's complete error type; a callback typed for one member of the union does not compile. Make a fallback an explicit, logged decision like the one above — never recover from a configuration error by silently switching to fake infrastructure (see [Configuration & Secrets](configuration-secrets#deciding-required-optional-and-defaulted)).

### Test layers and substitution

The service-side rules are short; the strategy (stub, fake, recording fake, failure layer, contract suite) lives in [Testing & Dev Tooling](../tooling/testing-dev-tooling) and [Testing an Effect Application](../deep-dives/testing-an-effect-application).

- **A test implementation honors the production contract**, not just the happy value: same typed failures, same ordering and uniqueness guarantees the callers rely on. An always-succeeding fake cannot protect failure handling.
- **Keep fake state per test and observable through the fake itself** (a recorded-calls `Ref`, a probe service) rather than module-level variables shared across tests.
- **Prove the substitution.** A test Layer that is declared but never provided is a false green: assert on something only the fake can produce (a recorded call, a sentinel value), or make the live implementation unreachable in the fixture.
- **Remember that defaults hide missing wiring.** `ConfigProvider`, `Clock`, and the other [default services](#references) never appear in `R`, so forgetting to install a test override compiles and silently uses the real one.

## LayerMap

`effect/LayerMap` — unstable

A service that lazily builds, caches, and tears down layers keyed by a value. By default the last borrower closing its scope releases the entry immediately. Set `idleTimeToLive` to keep it between requests.

**Mental model.** A `Map<Key, Layer>` with reference-counting and TTL: request key `k`, get its services; when `k` is idle long enough, its resources are finalized.

<!-- effect-example id=layer-map.department-service check=contextual -->
```ts
import { Effect, Layer, LayerMap } from "effect"

// One compensation-data layer per department, idle-collected after 5 minutes.
// CompData holds the department's comp bands and merit budget loaded from the HRIS.
class DeptCompData extends LayerMap.Service<DeptCompData>()("hr/DeptCompData", {
  lookup: (departmentId: string) =>
    Layer.fresh(CompBandLayer).pipe(Layer.provide(configForDepartment(departmentId))),
  idleTimeToLive: "5 minutes"
}) {}

// Borrow once so lookup and validation use the same entry even across invalidation.
const processMeritRaise = (employeeId: string, departmentId: string) =>
  lookupEmployee(employeeId).pipe(
    Effect.flatMap(validateAgainstBand),
    Effect.provide(DeptCompData.get(departmentId))
  )
```

Use when you need dynamic, per-key dependency graphs — multi-tenant apps, per-shard connections, or any resource set not known up front.

| Member | Behavior |
| --- | --- |
| `get(key)` | A Layer for that key's services; builds on first use and shares the entry while it is borrowed or within `idleTimeToLive`. |
| `contextEffect(key)` | The same entry as a scoped `Context` value, for manual wiring. |
| `contextEffectOption(key)` | Retains the entry **only if it is already cached** and returns `Option.none()` otherwise — no build is started, and an in-flight build is awaited. Use it for "flush this tenant's resources if they exist" paths. |
| `invalidate(key)` | Drops the entry; current borrowers keep their context until their scopes close. |
| `preloadKeys` / `preload: true` (`layers` form) | Builds selected entries at startup and exposes lookup failures in the construction error type. A zero idle TTL (the default) skips preload for that key. `get`, `contextEffect`, and `contextEffectOption` can fail with the lookup error; `invalidate` has no typed error. |

**The key isolates the cache entry, not every Layer inside it.** All keys use a single memo map forked from the creation context. Without `Layer.fresh` above, the second department could reuse the first department's live `CompBandLayer`, despite providing different config. The fresh constructor runs once per entry, not once per borrower. Provide `DeptCompData.layer` around the application, not separately around each call. Keep genuinely shared services, such as an HTTP client, outside the fresh subgraph.

## LayerRef

`effect/LayerRef` — unstable

The unkeyed counterpart to `LayerMap`: a reference-counted cache for one layer-built context. `LayerRef.make(layer)` builds on the first scoped borrow. `invalidate` retires the current entry; existing borrowers keep it until they release it. New acquisitions fork the memo map captured at creation, so dependencies already built by that parent can still be shared. Do not also build the very Layer you want to rotate in that parent.

- `refresh` invalidates **before** trying a new borrow. If that build fails, new callers do not fall back to the retired entry.
- `preload: true` runs a refresh during creation. A `true` or possibly-true `preload` puts the build error in the constructor's error type; the default `false` defers it to borrowing.
- Both `preload` and `refresh` release their temporary borrow. Without `idleTimeToLive`, a successful build with no other borrowers closes immediately. Give it a TTL to keep the new instance warm.
- `invalidationSchedule` schedules invalidation, or a refresh when preloading is enabled.

```ts
import { Context, Effect, Layer, LayerRef } from "effect"

class CompBands extends Context.Service<CompBands, {
  readonly version: string
}>()("handbook/CompBands") {}

declare const loadVersion: () => string
const CompBandsLive = Layer.sync(CompBands, () => ({ version: loadVersion() }))

const program = Effect.scoped(Effect.gen(function*() {
  const bandsRef = yield* LayerRef.make(CompBandsLive, {
    idleTimeToLive: "5 minutes",
    preload: true
  })

  const readVersion = Effect.gen(function*() {
    return (yield* CompBands).version
  })

  const before = yield* Effect.provide(readVersion, bandsRef.get)
  yield* bandsRef.refresh
  const after = yield* Effect.provide(readVersion, bandsRef.get)
  return [before, after] as const
}))
```

For application wiring, `LayerRef.Service` creates a named service with static `.layer`, `.get`, `.contextEffect`, `.invalidate`, and `.refresh` helpers. Use `LayerRef` for one database pool, credential set, or catalog that must be shared yet rotated; use `LayerMap` when the same pattern is keyed by tenant or shard, and `Resource` when callers only need a value rather than a whole service context.

## References

`effect/References` — stable

The registry of built-in, fiber-scoped runtime settings: log annotations and levels, tracer flags/annotations/links, active loggers, and unhandled-error reporting. They are implemented as `Context.Reference`s — values with defaults that flow down the fiber tree and can be locally overridden. Scheduler-yield controls live in [`Scheduler`](fibers-scopes-runtimes#scheduler).

**Mental model.** Dynamically-scoped configuration. Unlike a service (which must be provided), a reference always has a default; an override applies only to the wrapped effect and its child fibers.

```ts
import { Context, Effect, References } from "effect"

// Use a stable fallback, not a clock read cached on first lookup.
const CurrentReviewCycle = Context.Reference<{
  readonly cycleId: string
  readonly year: number
  readonly phase: "planning" | "approval"
}>("hr/CurrentReviewCycle", {
  defaultValue: () => ({ cycleId: "default", year: 2025, phase: "planning" })
})

const annotateMeritLog = Effect.gen(function*() {
  const cycle = yield* CurrentReviewCycle     // uses default unless overridden
  yield* Effect.log(`merit run for cycle=${cycle.cycleId} phase=${cycle.phase}`)
})

// Override for a specific review cycle when driving the annual merit run.
const runAnnualMeritCycle = annotateMeritLog.pipe(
  Effect.provideService(CurrentReviewCycle, { cycleId: "2025-Q4", year: 2025, phase: "approval" })
)

// Concurrency is explicit: pass a number or "unbounded" to the operation.
declare const employeeIds: ReadonlyArray<string>
declare const fetchEmployee: (id: string) => Effect.Effect<{ readonly id: string }>
const fetchPayrollBatch = Effect.forEach(employeeIds, fetchEmployee, { concurrency: 5 })

// A real built-in reference: suppress logs below Warning for this subtree.
const quietBatch = Effect.provideService(
  fetchPayrollBatch,
  References.MinimumLogLevel,
  "Warn"
)
```

**The default is lazy and cached on the reference, not recomputed for each fiber.** A mutable default would be shared by unrelated requests. Install a fresh value at the request boundary instead. Forked fibers inherit the override; restoring the parent does not revoke a value a child already inherited. Put operation-specific concurrency on `Effect.forEach`, `Effect.all`, stream combinators, and the other APIs that expose a `concurrency` option.

### Default services

Five everyday capabilities are `Context.Reference`s with live defaults. That is why reading the clock, printing, drawing random numbers, loading a `Config`, or opening a span leaves `R` as `never` — and why a missing test override is never a type error.

| Reference key | Default | Replace it with | More |
| --- | --- | --- | --- |
| `Clock.Clock` | System clock | `TestClock.layer()` from `effect/testing` | [Clock](fibers-scopes-runtimes#clock), [TestClock](../tooling/testing-dev-tooling#testclock) |
| `ConfigProvider.ConfigProvider` | `ConfigProvider.fromEnv()` | `ConfigProvider.layer(ConfigProvider.fromUnknown({...}))` | [ConfigProvider](configuration-secrets#configprovider) |
| `Console.Console` | The global `console` | `TestConsole.layer` from `effect/testing` | [Console](../operations/observability#console), [TestConsole](../tooling/testing-dev-tooling#testconsole) |
| `Random.Random` | `Math.random` | `Random.withSeed(seed)` for a reproducible sequence | [Random](../concurrency/scheduling-time#random) |
| `Tracer.Tracer` | In-memory native tracer that exports nothing | An exporter layer such as OTLP | [Tracer](../operations/observability#tracer) |

For one effect, override a reference with `Effect.provideService(Ref, value)` or transform it with `Effect.updateService(Ref, f)`. `Effect.updateServiceScoped(Ref, f)` changes the calling fiber's value and registers cleanup in the current `Scope`. On close it restores the original only if the current value is still `===` the installed value. Use `{ reset: (original, updated, current) => … }` to reconcile intervening changes.

A Layer override reaches its dependents, not its `Layer.merge` siblings. To affect the final program too, keep the override in the output with `Layer.provideMerge` or supply it around the whole program.

Official guide: [Default Services](https://effect.website/docs/v4/requirements-management/default-services).

## Resource

`effect/Resource` — stable

A scoped value that can **refresh itself**. `Resource.auto(acquire, schedule)` acquires immediately, then refreshes on each recurrence of the schedule. `Resource.get` reads the stored result. `Resource.manual` provides the same caching with explicit refreshes.

**Mental model.** A `Ref` whose contents are produced by an effect and rebuilt on a timer.

<!-- effect-example id=resource.auto-refresh check=contextual -->
```ts
import { Context, Effect, Layer, Resource, Schedule } from "effect"

// The application Layer owns the refresh fiber, not each request.
class BandCatalog extends Context.Service<BandCatalog>()("hr/BandCatalog", {
  make: Effect.gen(function*() {
    const bands = yield* Resource.auto(fetchCompBandsFromHris, Schedule.spaced("1 hour"))
    const snapshot = Resource.get(bands)
    yield* snapshot // fail startup if no initial catalog is available
    return { snapshot }
  })
}) {
  static readonly layer = Layer.effect(this, this.make)
}

// Each execution reads the current snapshot; it does not start another refresh loop.
const readBands = BandCatalog.use((catalog) => catalog.snapshot)
```

Use when a value must be kept current in the background — OAuth tokens, rotating signing keys, periodically-reloaded data snapshots.

**Failure semantics.** Construction stores the initial `Exit`, even a failure. `get` replays that failure until a refresh succeeds, so check `get` before publishing readiness if the first snapshot is mandatory. A failed manual `Resource.refresh` fails that call without replacing the stored result. `Resource.auto` ignores refresh failures and continues on the next recurrence. Instrument `acquire` if stale data must trigger an alert.

**A read is not a lease.** Replacement releases the old acquisition even if code still holds a value from `get`. Use this for immutable snapshots. For a pool or client that must remain open for earlier borrowers during rotation, use [`LayerRef`](#layerref).
