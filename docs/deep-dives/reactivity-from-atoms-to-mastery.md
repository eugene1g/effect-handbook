# Reactivity — From Atoms to Mastery

Suppose two screens show the same Todos list. After a save, both should refresh. If one screen closes, the other should keep its data. If a second user opens the app, they should not inherit the first user's list. This guide builds that feature from the registry up, then tests it without rendering a component.

The reactivity APIs are tagged `@stability unstable`, so pin compatible package versions and re-audit before upgrading.

For a compact module-by-module API reference, use [Reactivity & Atom](../systems/reactivity-atom). For an app written in Effect's own component system rather than React, see [Effect UI: Shared State and Remote Data](../deep-dives/effect-ui-shared-state-and-remote-data).

**Choose a path:** start with the [mental model](#orientation-mental-model), jump to [read/write invalidation](#reactivity-atom), focus on [SSR hydration](#hydration-ssr) or [React bindings](#atomreact-react-bindings), or go straight to the [complete Todos feature](#mastery-capstone).

## Orientation & mental model

Follow one list read through four layers:

1. **Effect** — `api.list` describes one read. Running it twice can mean two requests.
2. **Atom** — `runtime.atom(api.list)` describes the state of that read. A second atom can derive a filtered list from it.
3. **Registry** — `AtomRegistry` runs the read, holds its latest result, tracks dependents and releases unused nodes. Two views observing the same atom in one registry share a read, not two requests.
4. **View** — React hooks, Solid accessors and Vue composables subscribe to nodes. Hydration transfers selected values to a different registry, not the subscriptions or running fibers.

Two kinds of change travel through this system. Changing the filter recomputes the visible rows locally. Adding a todo changes the *backend*, not the value in the registry. That needs a signal to rerun `api.list`.

### The cast of characters

| Module | What it is | Lives in |
| --- | --- | --- |
| `Reactivity` | Key-based pub/sub invalidation service. The wiring that says "this write affects these reads." | `effect/reactivity` |
| `Atom` | A description of one reactive value — static, derived, Effect-backed, or Stream-backed. | `effect/reactivity` |
| `AtomRegistry` | The runtime store that holds atom state, deps, subscriptions, and lifecycle. | `effect/reactivity` |
| `AsyncResult` | `Initial \| Success \| Failure` (+ `waiting`) — the shape every async atom yields. | `effect/reactivity` |
| `AtomRef` | Standalone synchronous observable cells (no registry). Fine-grained local mutable state. | `effect/reactivity` |
| `Hydration` | `dehydrate`/`hydrate` serializable atoms for SSR. | `effect/reactivity` |
| `AtomHttpApi` | Typed HttpApi clients exposed as query and mutation atoms. | `effect/reactivity` |
| `AtomRpc` | Typed unary and streaming RPC clients exposed as atoms. | `effect/reactivity` |
| `AtomReact` | React hooks, provider, Suspense, and hydration boundary. | `@effect/atom-react` |

### Imports you'll use everywhere

**import surface**

```ts
// These six foundational namespaces are under the core package. The same
// barrel also exports AtomHttpApi and AtomRpc integrations.
import {
  Atom,
  AtomRef,
  AtomRegistry,
  AsyncResult,
  Reactivity,
  Hydration,
} from "effect/reactivity"

// The React bindings ("AtomReact") are a sibling package:
import {
  RegistryProvider,
  useAtom,
  useAtomValue,
  useAtomSet,
  useAtomSuspense,
  HydrationBoundary,
} from "@effect/atom-react"
```

Define shared atoms once at module scope. A registry owns their state; a hook only connects a view to that registry.

## Reactivity — the foundation

Start at the bottom. `Reactivity` is a tiny service that does one thing: connect *writes* to dependent *reads* by key. It stores **no values** itself — it just remembers "who cares about key K" and fires them when K is invalidated.

Everything *key-reactive* in this layer bottoms out here: atoms that auto-refresh on a mutation, SQL queries that refetch after an insert, and typed-client invalidation. Ordinary writable/derived atom dependencies are tracked separately by `AtomRegistry`'s graph.

### The service surface

**Reactivity.ts**

```ts
import type { Effect, Queue, Scope, Stream } from "effect"

// Reactivity is a Context.Service. Its methods (paraphrased):
interface ReactivityService {
  // imperative register/fire (no Effect, no scope):
  registerUnsafe(keys: Keys, handler: () => void): () => void  // returns unregister
  invalidateUnsafe(keys: Keys): void

  // effectful equivalents:
  invalidate(keys: Keys): Effect.Effect<void>
  mutation<A, E, R>(keys: Keys, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>  // invalidate AFTER success
  query<A, E, R>(keys: Keys, effect: Effect.Effect<A, E, R>): Effect.Effect<Queue.Dequeue<A, E>, never, R | Scope.Scope>
  stream<A, E, R>(keys: Keys, effect: Effect.Effect<A, E, R>): Stream.Stream<A, E, Exclude<R, Scope.Scope>>
  withBatch<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>  // coalesce invalidations
}

// Keys are either a flat array, or a record of "table -> ids":
type Keys = ReadonlyArray<unknown> | Readonly<Record<string, ReadonlyArray<unknown>>>
//   ["todos"]                 -> coarse, whole-collection key
//   { todos: [id1, id2] }     -> fires the "todos" key AND "todos:id1", "todos:id2"
```

`Reactivity.Reactivity` is both the Context key and the branded service type; `ReactivityService` above is only a sketch. Get an instance from `Reactivity.layer` or `Reactivity.make`. Instance methods take keys first. Module functions take the effect first, as in `Reactivity.query(listTodos, ["todos"])`, or accept it through a pipe.

### The whole idea in one program

**register + invalidate**

```ts
import { Effect } from "effect"
import { Reactivity } from "effect/reactivity"

const program = Effect.gen(function* () {
  const reactivity = yield* Reactivity.Reactivity

  // someone reading the "users" collection registers interest:
  const unregister = reactivity.registerUnsafe(["users"], () => {
    console.log("users changed — re-run my read")
  })

  // ...elsewhere, a write happens and announces it:
  reactivity.invalidateUnsafe(["users"]) // -> logs "users changed — re-run my read"

  unregister()
})

program.pipe(Effect.provide(Reactivity.layer), Effect.runFork)
```

### Mutations and queries

`mutation` invalidates its keys *only on success*. `query` starts a read immediately, then reruns it on matching invalidations. Consume its queue inside the owning `Scope`, or use `Reactivity.stream` for the same behavior with stream-managed cleanup. Provide the same service instance to reads and writes; there is no replay for late subscribers.

**mutation + query (pipeable accessors)**

```ts
import { Effect, Queue } from "effect"
import { Reactivity } from "effect/reactivity"

// a write that invalidates ["todos"] after it succeeds:
const addTodo = (text: string) =>
  Reactivity.mutation(insertTodo(text), ["todos"])
//  Effect<Todo, E, Reactivity | DbR>

// a live read keyed on ["todos"]:
const watchTodos = Effect.gen(function* () {
  const queue = yield* Reactivity.query(listTodos, ["todos"])
  while (true) {
    const todos = yield* Queue.take(queue) // initial value, then every refresh
    console.log("todos now:", todos.length)
  }
}) // requires Reactivity + Scope

// run a batch of writes, fire each invalidation once at the end:
const importMany = Reactivity.Reactivity.pipe(
  Effect.flatMap((r) => r.withBatch(Effect.all([addTodo("a"), addTodo("b")])))
)
```

Three details affect what `watchTodos` sees:

- **Two writes, one signal.** `withBatch` collects effectful invalidations and calls each matching handler once on exit, including on failure. If `a` succeeds and `b` fails, the read still refreshes for `a`. This is not a transaction. `invalidateUnsafe` bypasses the batch.
- **Three signals during a slow read, one pending rerun.** A queue consumer sees successful reads, not a history of every intermediate write. If a read fails, the queue fails and pending and future reruns stop. To stay subscribed through expected failures, turn those errors into values inside the read.
- **Keys are not cache keys.** `1`, `1n` and `"1"` all name the same signal. Strings, numbers, bigints and booleans use their string form; other values use `Hash.hash` with no second equality check. Prefer explicit namespaced keys. An invalidation does not remove entries from a separate [`Cache`](../operations/caching-batching#cache).

## Atom — reactive values

An `Atom<A>` is a description of one reactive value. Three flavours to start: a writable *state cell*, a *derived* computation, and (next chapters) Effect/Stream-backed atoms.

**Atom.ts — the basics**

```ts
import { Atom } from "effect/reactivity"

// 1. A writable state cell — like useState, but defined ONCE at module scope:
const count = Atom.make(0)                       // Atom.Writable<number>

// 2. A derived atom. The `get` function reads other atoms and, by reading them,
//    declares them as dependencies. Changing one invalidates the result:
const double = Atom.make((get) => get(count) * 2) // Atom<number>

// 3. Derived atoms compose — depend on as many atoms as you like:
const summary = Atom.make((get) => `count=${get(count)} double=${get(double)}`)
```

A derived atom tracks the parents that it actually reads. If the filter switches branches, the next build drops dependencies it no longer reads. An observed result rebuilds on invalidation; an unobserved lazy result can wait for the next read.

### The `get` context is richer than it looks

The `get` passed to a read function is an `AtomContext`. Choose whether changing an input should repeat the work. Editing text should update a preview, not save the draft again:

**AtomContext powers**

```ts
import { Effect } from "effect"
import { Atom } from "effect/reactivity"

const draft = Atom.make("")
const preview = Atom.make((get) => get(draft).trim())
const limit = Atom.make(Effect.succeed(100))
const remaining = Atom.make((get) => {
  const length = get(preview).length
  return Effect.map(get.result(limit), (max) => max - length)
})

declare const save: (text: string) => Effect.Effect<void, Error>
const submit = Atom.fn((_: void, get) => save(get(preview)))
```

- **Track or sample.** In a derived read, `get(other)` tracks, `get.once(other)` samples. An `Atom.fn` action receives a narrower `FnContext`: `get(other)` already samples and `get.result` behaves like `get.resultOnce`.
- **Await another result.** In a derived read, `get.result(limit)` tracks `limit`: while `Initial` it suspends and the next change rebuilds the reader. A failure propagates its cause. A waiting success is usable unless you pass `{ suspendOnWaiting: true }`. `resultOnce` waits without leaving a dependency. `some` / `someOnce` do the same for `Option` until `Some`.
- **Own a subscription.** `get.mount` and `get.subscribe` clean up when this build is invalidated or disposed. For an external event source, push values with `get.setSelf` and pass its unsubscribe function to `get.addFinalizer`. Schedule `get.refreshSelf()` from a later event, not unconditionally inside the read: that can recurse.
- **Write from an action.** `get.setResult(action, input)` writes *immediately* and returns an Effect waiting for the next settled result. Just constructing that Effect in a derived read can repeat a write every time the read rebuilds.

### Lifecycle flags (preview)

Every atom carries `lazy` and `keepAlive` metadata, tunable with copy-combinators. We'll use them properly once the registry is in play:

**combinators (copy-on-write)**

```ts
import { Atom } from "effect/reactivity"

const a = Atom.make(0).pipe(Atom.keepAlive)               // never auto-disposed
const b = Atom.make(0).pipe(Atom.setIdleTTL("30 seconds")) // dispose 30s after last use
const c = Atom.make(0).pipe(Atom.withLabel("myCounter"))   // debug label
const d = Atom.make((get) => get(a)).pipe(Atom.map((n) => n + 1)) // map a value
const e = Atom.make({ x: 0, y: 0 }).pipe(
  Atom.withEquality<{ x: number; y: number }>(
    (left, right) => left.x === right.x && left.y === right.y,
  )
)
```

`Atom.withEquality` replaces `Object.is`. If you set `e` to a new `{ x: 0, y: 0 }`, the registry keeps the *old object* and skips notifying listeners and invalidating dependents. Without the comparator the new reference counts as a change. Replace objects immutably; mutating the same object in place erases the old value before either comparison can help.

## AtomRegistry — the runtime

The registry is where atoms come alive. It stores each atom's current value in a *node*, wires up the dependency graph, runs Effects, notifies subscribers, and garbage-collects atoms nobody is using.

**AtomRegistry.ts — read / write / subscribe**

```ts
import { Atom, AtomRegistry } from "effect/reactivity"

const count = Atom.make(0)
const double = Atom.make((get) => get(count) * 2)

const registry = AtomRegistry.make()

registry.get(double)            // 0   — computed on demand
registry.set(count, 5)
registry.get(double)            // 10  — recomputed because `count` changed

// subscribe returns an unsubscribe function; immediate delivery is opt-in:
const cancel = registry.subscribe(
  double,
  (v) => console.log("double =", v),
  { immediate: true },
)
registry.set(count, 10)         // logs "double = 20"
cancel()

// other writes:
registry.update(count, (n) => n + 1)
registry.modify(count, (n) => [`was ${n}`, n + 1]) // [returnValue, nextValue]
registry.refresh(double)        // invalidate; no listeners, so rebuild on next read
registry.dispose()
```

Without `immediate`, `subscribe` still builds the atom, so a derived or effectful atom that nothing has read yet starts computing and the listener hears its next change. `get.subscribe`, `get.stream` with `withoutInitialValue`, and React's `useAtomSubscribe` behave the same way.

### Lifecycle & garbage collection

**Laziness controls recomputation; retention controls removal.** An observed node (a listener, mount or observed dependent) rebuilds on invalidation. `Atom.setLazy(false)` also makes an unobserved live node rebuild eagerly; it does not keep that node alive. Conversely `keepAlive` prevents idle removal but does not make a lazy node eager.

**GC behaviour (from the test suite)**

```ts
import { Atom, AtomRegistry } from "effect/reactivity"

const counter = Atom.make(0)
const r = AtomRegistry.make()

r.set(counter, 1)
r.get(counter)                  // 1
await new Promise((res) => setTimeout(res)) // one idle tick passes
r.get(counter)                  // 0  ← node was disposed, rebuilt from initial!

const release = r.mount(counter)
r.set(counter, 2)
await new Promise((res) => setTimeout(res))
r.get(counter)                  // 2 — the mount still owns the node
release()
r.dispose()
```

With no listeners or dependent nodes, an ordinary atom is eligible for scheduled cleanup. A bare `get` does not pin it while you await other work. Mount through that work or use `Atom.mount` in a `Scope`. A finite `setIdleTTL` keeps data **and its resources** around for reuse; deadlines are grouped by `timeoutResolution`. `autoDispose` undoes `keepAlive`. Neither retention policy survives registry disposal.

### The Node

`registry.getNodes()` exposes each node's `parents`, `children`, `listeners` and `currentState()` (`"uninitialized" | "stale" | "valid" | "removed"`). Reading `value()` can rebuild it. **Stale here means invalidated, not old:** a valid node can contain a day-old result. Nodes are addressed by atom object, except for serializable atoms, which share a node by string key even without SSR.

### Registry as a Layer + the service accessors

The registry is also a `Context.Service`, so you can read/write atoms from inside ordinary Effects. `Atom.get`, `Atom.set`, `Atom.refresh`, `Atom.getResult` etc. all require the `AtomRegistry` service:

**registry as a service**

```ts
import { Effect } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"

const count = Atom.make(0)

const program = Effect.gen(function* () {
  yield* Atom.set(count, 42)
  return yield* Atom.get(count)            // requires AtomRegistry
})

program.pipe(
  Effect.provide(AtomRegistry.layer),      // a fresh registry, disposed with the scope
  Effect.runPromise,
)
```

`AtomRegistry.make` and `AtomRegistry.layerOptions` accept `initialValues`, `scheduleTask`, `timeoutResolution` and `defaultIdleTTL`. `Atom.getResult` waits past `Initial` but can return old data during a refresh. To wait for a refresh **already in progress**, use `{ suspendOnWaiting: true }`. It cannot wait for a refresh that hasn't started yet.

> **Takeaway:** One registry = one isolated world of state. Make one per server request (SSR), one per React tree (the provider), one per test. Atoms are shared definitions; registries are the instances.

## AsyncResult — async state

The moment an atom is backed by an `Effect` or `Stream`, its value is an `AsyncResult<A, E>`. This is the data type that makes loading/error/stale UI states first-class.

**AsyncResult.ts — the shape**

```ts
import type { AsyncResult } from "effect/reactivity"

// The exact exported union has three variants, and every one carries `waiting`:
type State<A, E = never> = AsyncResult.AsyncResult<A, E>
// AsyncResult.Initial<A, E>  — no result yet, idle or loading
// AsyncResult.Success<A, E>  — { value, timestamp, waiting }
// AsyncResult.Failure<A, E>  — { cause, previousSuccess, waiting }

// `waiting` is orthogonal to the variant: a Success can be `waiting: true`
// (you have data AND a refresh is in-flight) — that's stale-while-revalidate baked in.
```

During an asynchronous refresh the previous success can stay visible with `waiting: true`. If the refresh fails, `AsyncResult.value(result)` can still return that data via `Failure.previousSuccess`. Display the failure alongside it. A visible value does not mean the last request succeeded, and `waiting: false` does not mean the value is fresh.

### Constructors & guards

**constructing / inspecting**

```ts
import { AsyncResult } from "effect/reactivity"

const r = AsyncResult.success<number, Error>(42)
const fallback = 0

AsyncResult.initial<number, Error>()        // Initial
AsyncResult.success(42)                       // Success(42)
AsyncResult.fail(new Error("boom"))           // Failure(typed error)
AsyncResult.waiting(AsyncResult.success(42))  // Success(42), waiting: true

AsyncResult.isInitial(r); AsyncResult.isSuccess(r); AsyncResult.isFailure(r)
AsyncResult.isWaiting(r)                       // true for any waiting variant

AsyncResult.value(r)                           // Option<A>
AsyncResult.getOrElse(r, () => fallback)
AsyncResult.map(r, (a) => a + 1)               // map success channel
AsyncResult.flatMap(r, (a) => AsyncResult.success(a * 2))
```

`isInitial`, `isSuccess` and `isFailure` narrow the variant. `isWaiting` and `isInterrupted` return plain booleans. `Equal.equals` compares the variant, `waiting`, and value or cause, not the success timestamp or retained `previousSuccess`. Using that equality as an atom comparator can suppress an update to the very timestamp you use for freshness.

### Rendering: `match`, `matchWithWaiting`, and the fluent `builder`

`match` switches on the tag. `matchWithWaiting` sends `Initial` and every waiting variant to `onWaiting` first; for settled failures it looks for a typed error and otherwise passes the squashed cause (even interruption) to `onDefect`.

**matchers**

```ts
import { Data } from "effect"
import { AsyncResult } from "effect/reactivity"

class LoadError extends Data.TaggedError("LoadError")<{}> {}
const result: AsyncResult.AsyncResult<ReadonlyArray<number>, LoadError> =
  AsyncResult.success([])

// exhaustive 3-way
const label = AsyncResult.match(result, {
  onInitial: () => "idle",
  onFailure: (f) => `failed`,
  onSuccess: (s) => `value: ${s.value}`,
})

// UI-shaped: loading vs typed error vs defect vs success
const ui = AsyncResult.matchWithWaiting(result, {
  onWaiting: (r) => AsyncResult.isSuccess(r) ? `Refreshing ${r.value.length} rows…` : "Loading…",
  onError:   (e) => `Error: ${e.message}`,   // your typed E
  onDefect:  (d) => `Unexpected: ${d}`,      // squashed non-error cause
  onSuccess: (s) => `Loaded ${s.value.length} rows`,
})
```

The `builder` is a type-tracked fluent renderer: the compiler only exposes `.exhaustive()` once every possible case is handled, and it has tag-aware helpers like `.onErrorTag`:

**AsyncResult.builder**

```ts
import { Data } from "effect"
import { AsyncResult } from "effect/reactivity"

class NotFoundError extends Data.TaggedError("NotFoundError")<{ id: string }> {}
class PermissionError extends Data.TaggedError("PermissionError")<{}> {}
declare const result: AsyncResult.AsyncResult<ReadonlyArray<number>, NotFoundError | PermissionError>

const rendered = AsyncResult.builder(result)
  .onWaiting(() => "Loading…")
  .onInitial(() => "—")
  .onErrorTag("NotFoundError", (e) => `Missing ${e.id}`) // narrow by _tag
  .onError((e) => `Error: ${e}`)
  .onDefect((d) => `Crash: ${d}`)
  .onInterrupt(() => "Cancelled")
  .onSuccess((value) => `Got ${value.length}`)
  .exhaustive()
```

The builder uses the first match. Put `onSuccess` before `onWaiting` if an existing value should stay visible while revalidating. `onWaiting` alone does not cover an idle `Initial`.

### Combining several results

When the first non-success input is a failure, `AsyncResult.all` rebuilds its `previousSuccess` in the **combined** tuple or record shape, using every input's current or previous value. If any input has no value, there is no combined previous success. This matters when rendering stale combined screens after one request fails: the stale value must still contain all fields, not only the failing request's value.

**AsyncResult.all**

```ts
import { AsyncResult } from "effect/reactivity"

const userResult = AsyncResult.success({ id: 1 })
const settingsResult = AsyncResult.success({ theme: "dark" })
const prefsResult = AsyncResult.success({ compact: true })

// First non-success short-circuits; if all succeed you get a Success of the tuple/record,
// marked `waiting` if any input was waiting:
const combined = AsyncResult.all([userResult, settingsResult] as const)
const named = AsyncResult.all({ user: userResult, prefs: prefsResult })
```

`all` combines snapshots; it does not start requests or wait for pending work. An `Initial` before a `Failure` makes the combined result `Initial`, so inspect individual results when showing partial errors. Combined successes get a new timestamp, not the oldest input's timestamp. Check freshness on the sources before combining them.

## Effectful atoms & Runtime

Now the payoff for being Effect-native. Back an atom with an `Effect` and it manages the fiber, scope, interruption, and result for you. Back it with a `Layer` via the default `Atom.runtime` factory and your atoms can use real services.

### Effect- and Stream-backed atoms

**Atom.make(effect)**

```ts
import { Data, Effect, Schema } from "effect"
import { Atom } from "effect/reactivity"

const User = Schema.Struct({ id: Schema.Int })
class FetchError extends Data.TaggedError("FetchError")<{ cause: unknown }> {}
const fetchUser = (url: string) => Effect.tryPromise({
  try: async (signal): Promise<unknown> => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  },
  catch: (cause) => new FetchError({ cause }),
}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(User)))
const anonymousUser = { id: 0 }
const userId = Atom.make(1)

// The typed failures distinguish request / JSON errors from SchemaError.
const me = Atom.make(fetchUser("/api/me"))

// Show a placeholder during loading. This still runs the request.
const meSeeded = Atom.make(fetchUser("/api/me"), { initialValue: anonymousUser })

// Depend on other atoms inside the effect — re-fetches when `userId` changes:
const profile = Atom.make((get) =>
  fetchUser(`/api/users/${get(userId)}`)
)
```

The registry interrupts the old run when the build is invalidated or disposed. Forwarding `signal` lets `fetch` abort too. The profile atom above can show **user 1 while user 2 loads** because the same node retains its previous success. Check the id before rendering or use a [family](#atom-family-parameterised-atoms) for one node per user. At an account boundary, change registries.

`Atom.make(stream)` publishes the **last item in each chunk** with `waiting: true`, then settles on completion. An empty run fails with `Cause.NoSuchElementError` even if an earlier run succeeded; that earlier value can survive in `previousSuccess`. Consume the stream directly if you need every event.

### `Atom.runtime` — atoms that use services

Most real data access needs dependencies (an API client, a DB, config). `Atom.runtime(layer)` builds a runtime and hands you `.atom`, `.fn`, `.pull`, and `.subscriptionRef` constructors whose effects can require that layer's services. The default factory's `Layer.MemoMap` is itself an atom: derived runtimes share services inside one `AtomRegistry`, while separate registries remain isolated for SSR and tests. Use `Atom.context({ memoMap })` only when you intentionally need custom or cross-registry memoization. If Layers are new, first read [Services, Context & Layers](../foundations/services-context-layers).

**service + runtime (mirrors the test idiom)**

```ts
import { Clock, Context, Effect, Layer } from "effect"
import { Atom } from "effect/reactivity"

interface Todo { id: number; text: string; done: boolean }

// An Effect 4 service:
class Api extends Context.Service<Api, {
  readonly list: Effect.Effect<ReadonlyArray<Todo>>
  readonly add: (text: string) => Effect.Effect<Todo>
  readonly getById: (id: number) => Effect.Effect<Todo>
  readonly toggle: (id: number) => Effect.Effect<Todo>
  readonly prices: Effect.Effect<ReadonlyArray<number>>
}>()("app/Api") {}

const ApiLive = Layer.effect(
  Api,
  Effect.gen(function* () {
    return Api.of({
      list: Effect.succeed([]),
      add: Effect.fn(function*(text: string) {
        const id = yield* Clock.currentTimeMillis
        return { id, text, done: false }
      }),
      getById: (id) => Effect.succeed({ id, text: `Todo ${id}`, done: false }),
      toggle: (id) => Effect.succeed({ id, text: `Todo ${id}`, done: true }),
      prices: Effect.succeed([]),
    })
  }),
)

// Build the runtime atom ONCE from the layer:
const runtime = Atom.runtime(ApiLive)

// Derive an effectful atom that needs the Api service:
const todos = runtime.atom(Api.use((api) => api.list))
//    ^ Atom<AsyncResult<ReadonlyArray<Todo>, never>>
```

This stub demonstrates service access only: `list` always returns an empty array. The next snippets assume this `Api`, `runtime` and a live `registry`. The [capstone](#mastery-capstone) replaces the stub with a working store. A memo map shares *live acquisitions*, not permanent singletons: if all consumers are disposed, a later read can build the service again.

### `Atom.fn` — action / mutation atoms

A `fn` atom is a *writable* atom whose write value is the function argument. Writing an arg kicks off the Effect; reading the atom gives you the live `AsyncResult`. This is your "mutation" primitive — form submits, button actions, etc.

**Atom.fn**

```ts
import { Effect } from "effect"
import { Atom } from "effect/reactivity"

const searchEffect = (query: string) => Effect.succeed(query)

const addTodo = runtime.fn((text: string) => Api.use((api) => api.add(text)))
//    ^ AtomResultFn<string, Todo, never>   (a Writable<AsyncResult<Todo>, string | Reset | Interrupt>)

// drive it from a registry (or from the React hooks covered below):
registry.set(addTodo, "Buy milk")     // runs the effect; async work exposes waiting, then Success
registry.get(addTodo)                 // AsyncResult<Todo>
registry.set(addTodo, Atom.Reset)     // back to Initial
registry.set(addTodo, Atom.Interrupt) // interrupt the in-flight fiber

// Atom.fn options: initialValue, concurrent (don't cancel previous run)
// runtime.fn additionally supports static reactivityKeys.
const search = Atom.fn((q: string) => searchEffect(q), { concurrent: true })
```

Asynchronous executions expose a waiting state before completion. A synchronous effect can complete directly as `Success`. The last two writes above illustrate **alternatives**: `Atom.Reset` restores the initial state, while `Atom.Interrupt` reports an interruption failure. After a reset there's no run left to cancel. Neither rolls back a server write. Keep the action mounted through asynchronous work, or await it with `AtomRegistry.getResult(registry, addTodo, { suspendOnWaiting: true })` after writing.

**Overlapping submissions share one result.** By default the next write replaces the in-flight run. For Effect actions, `concurrent: true` forks detached work and joins the calls still running. If A is pending and B succeeds immediately, the atom can stay waiting and ultimately report A's value or failure. Interrupting the join doesn't cancel every detached call. For typeahead, keep the default replacement behavior; for independent saves, serialize them or give each its own action atom.

`Atom.fnSync` returns an `Option<A>` (`None` before a call) or a plain `A` if seeded.

### `Atom.pull` — streaming & pagination

**Atom.pull**

```ts
import { Stream } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"

const feed = Atom.pull(Stream.make(1, 2))
const registry = AtomRegistry.make()
const release = registry.mount(feed)   // pulls the first chunk
registry.get(feed)                    // Success({ items: [1, 2], done: false })
registry.set(feed, undefined)         // pull again to observe end-of-stream
registry.get(feed)                    // Success({ items: [1, 2], done: true })
release()
registry.dispose()
```

Success contains `Array.NonEmptyArray<Item>`, so an empty stream fails with `Cause.NoSuchElementError`. By default each chunk extends `items`; `done` becomes true on the pull that observes the end, not the last data chunk. With `{ disableAccumulation: true }` each success contains only that chunk and the terminal pull fails with `NoSuchElementError` because there is no accumulated array. For an async source disable “Load more” while waiting or done. A chunk is not necessarily one backend page.

### `Atom.family` — parameterised atoms

**Atom.family**

```ts
import { Atom } from "effect/reactivity"

// Memoised factory: the SAME atom instance for the same arg (WeakRef-GC'd).
// Essential — never call runtime.atom(...) inline in render with a new arg each time.
const todoById = Atom.family((id: number) =>
  runtime.atom(Api.use((api) => api.getById(id)))
)
registry.get(todoById(1)) // stable atom for id=1
```

The family compares arguments with Effect `Hash` and `Equal`: separately allocated `{ id: 1 }` arguments match too. Include the tenant and other result-changing inputs, and don't mutate a key. With `WeakRef` and `FinalizationRegistry`, the family can release an unreferenced definition; otherwise it holds strong references. Neither policy preserves the value after the registry drops the node.

### The combinator toolbox

Some helpers wrap an existing atom; `kvs` and `searchParam` create new writable sources.

| Combinator | Purpose |
| --- | --- |
| `map` / `mapResult` | Transform the value (or the success channel of an `AsyncResult` atom). |
| `swr({ staleTime, revalidateOnFocus, focusSignal })` | Stale-while-revalidate; focus refresh requires an explicit signal. |
| `debounce(duration)` | Publish source changes only after they settle. |
| `withRefresh(duration)` | Schedule one timeout per build, cancelled on disposal. Not a fixed-rate interval: an unchanged source may not cause another build. |
| `optimistic` / `optimisticFn` | Show a provisional value, refresh the source on success and fall back to the latest source value on failure. This does not undo remote writes. |
| `withFallback(fallbackAtom)` | Show a fallback result (marked `waiting`) while the primary is still `Initial`. If the primary is writable, writes and refreshes go to the **primary**. |
| `kvs({ runtime, key, schema, defaultValue })` | Persist an atom to a `KeyValueStore` (e.g. localStorage). |
| `searchParam(name, { schema })` | Two-way bind an atom to a URL query parameter. |
| `refreshOnWindowFocus` | Refresh when `visibilitychange` reports a visible document. |

**combinators in practice**

```ts
import { Schema } from "effect"
import { Atom } from "effect/reactivity"

const prices = runtime.atom(Api.use((a) => a.prices)).pipe(
  Atom.swr({
    staleTime: "10 seconds",
    revalidateOnFocus: true,
    focusSignal: Atom.windowFocusSignal,
  }),
  Atom.withLabel("prices"),
)

const page = Atom.searchParam("page", { schema: Schema.FiniteFromString }) // Option<number>, ?page=3
const draft = Atom.make("").pipe(Atom.serializable({ key: "draft", schema: Schema.String }))
```

**`swr` checks age, not a timer.** Leaving `prices` on screen for ten seconds does not start a request. The wrapper checks on build and on the supplied focus signal. It compares `Date.now()` with the last success timestamp, including `previousSuccess` after a failure. At ten seconds or more the result is stale. A failure without a prior success is stale immediately; `Initial` and waiting results are left alone. A stale read returns now and queues a refresh, skipped if disposed or fresh by then.

**Order matters on remount.** To keep prices for a minute, insert `Atom.setIdleTTL("1 minute")` **before** `Atom.swr`. Keep the source, let the wrapper be removed, and the next mount checks the source again. With no retention, the source can be gone and require a new request regardless of age. `revalidateOnMount: false` skips the initial stale check, not the first load of an empty source. `revalidateOnFocus: "always"` forces a refresh even when fresh. Without `window`, `windowFocusSignal` never fires.

`Atom.serializable` gives the draft a shared registry key and hydration codec, not persistent storage. For local persistence, create a runtime from `@effect/platform-browser`'s `BrowserKeyValueStore.layerLocalStorage` and pass it to `Atom.kvs` with a schema, key and default value. Use `mode: "async"` for an `AsyncResult` instead of a synchronous value.

## AtomRef — local mutable state

A different tool for a different job. `AtomRef` is a standalone, synchronous, observable cell — **no registry involved**. Reach for it for high-frequency, fine-grained local state: form fields, cursor positions, editor buffers.

**AtomRef.ts**

```ts
import { AtomRef } from "effect/reactivity"

const form = AtomRef.make({ name: "", email: "" })

const unsub = form.subscribe((v) => console.log("form:", v))
form.update((f) => ({ ...f, name: "Ada" }))   // notifies subscribers
form.set({ name: "Ada", email: "a@x.dev" })
form.value                                      // current value, read synchronously
unsub()
```

### Property lenses & derived refs

The superpower is `prop`: a typed lens into one field that is itself a fully reactive `AtomRef`. Subscribers to a prop ref only fire when *that field* changes (equality-gated) — fine-grained updates without re-rendering the whole form.

**prop lenses, map, collection**

```ts
import { AtomRef } from "effect/reactivity"

const form = AtomRef.make({ name: "", email: "" })

const name = form.prop("name")     // AtomRef<string> backed by form.name
name.set("Grace")                   // updates form.name AND notifies both refs
name.value                          // "Grace"

const upper = name.map((n) => n.toUpperCase())  // ReadonlyRef<string>, derived

// reactive collections of item refs:
const todos = AtomRef.collection([{ text: "a" }, { text: "b" }])
todos.push({ text: "c" })
todos.toArray()                     // raw values
todos.subscribe((refs) => {/* fires on insert/remove/item change */})
```

Unlike a default registry atom, `AtomRef.set` suppresses structurally equal plain objects via `Equal.equals`. A `map` or `prop` subscriber compares just the projected value. Replace data immutably and prefer `prop` for stable fields: deleting an optional property does not emit a deletion through its lens. A collection notifies subscribers with the same mutable array of refs; use `toArray()` for an array snapshot.

|  | `Atom` | `AtomRef` |
| --- | --- | --- |
| Runtime | Needs an `AtomRegistry` | Standalone, none |
| Model | Lazy dependency graph, async-capable | Eager synchronous cell |
| Async | Effects/Streams → `AsyncResult` | Synchronous values only |
| Best for | App/query/derived state, data fetching | Fast local UI state, form fields, lenses |

> **Takeaway:** Use `Atom` for the reactive graph; drop to `AtomRef` when you want imperative, allocation-light, per-field reactivity that never touches the registry. In React they pair via `useAtomRef` / `useAtomRefPropValue`.

## Reactivity ⇄ Atom

A mutation changes data outside the atom graph. Connect it to a query with a shared `Reactivity` instance, matching keys and a live registration. Merely defining a query does not register it.

### Two halves: `withReactivity` on reads, `reactivityKeys` on writes

**auto-invalidation loop**

<!-- effect-example id=reactivity.atom-invalidation-wiring check=contextual -->
```ts
import { Effect } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"

// READ side: a query atom that refreshes whenever ["todos"] is invalidated.
const todos = runtime.atom(Api.use((a) => a.list)).pipe(
  Atom.withReactivity(["todos"])
)

// WRITE side: a mutation that invalidates ["todos"] on success.
const addTodo = runtime.fn(
  (text: string) => Api.use((a) => a.add(text)),
  { reactivityKeys: ["todos"] }
)

const release = registry.mount(todos) // initial read and registration
try {
  registry.set(addTodo, "Walk dog")
  await Effect.runPromise(AtomRegistry.getResult(registry, addTodo, { suspendOnWaiting: true }))
  // A successful write triggers a second list read, even with a fresh result.
  await Effect.runPromise(AtomRegistry.getResult(registry, todos, { suspendOnWaiting: true }))
} finally {
  release()
}
```

`withReactivity` registers a handler that refreshes the source atom, and unregisters it when the wrapper's build ends. A retained wrapper can keep refreshing even without a view. A successful save only **triggers** a read: that read can still fail. Unlike a failed `Reactivity.query` queue, a failed atom can refresh again on a later signal. A `runtime.fn` returning a stream invalidates its static keys on normal completion, not on each chunk, failure, interruption or replacement.

### Collection plus row-level invalidation

**record keys**

```ts
import { Atom, Reactivity } from "effect/reactivity"

// A per-item query listens only to its exact row key:
const todoById = Atom.family((id: number) =>
  runtime.atom(Api.use((a) => a.getById(id))).pipe(
    Atom.withReactivity([`todos:${id}`])
  )
)

// The record form invalidates BOTH "todos" and "todos:<id>". A list listening
// on ["todos"] and the matching detail both refresh; unrelated details do not.
const toggle = runtime.fn(
  (id: number) => Reactivity.mutation(
    Api.use((a) => a.toggle(id)),
    { todos: [id] },
  ),
)
```

Do not register a detail query with `{ todos: [id] }` unless you want *every* detail to refresh after a change to any row. Record keys include the shared `todos` key. The matching handler still runs just once per invalidation even if both expanded keys match.

> **Caution:** The runtime `.fn` option `reactivityKeys` is static. For keys computed from an argument, wrap the effect with `Reactivity.mutation` as above. Reads use `Atom.withReactivity(keys)` with the default factory or `runtime.factory.withReactivity(keys)` with a custom factory; runtime `.atom` has no `reactivityKeys` option.

For a retained query, apply `withReactivity` first, then serialization if needed, then `setIdleTTL`, then `swr`. The reactivity wrapper defaults to zero idle TTL; putting the TTL only on the underlying read can leave a cached value with **no listener** while the view is away.

## Hydration — SSR

Render with a registry dedicated to one request. Mount the data you want to transfer, wait for any required results, and take the snapshot before releasing the nodes. Dispose the registry after the response, including any streaming work, finishes.

### 1\. Mark atoms serializable

**Atom.serializable**

```ts
import { Schema } from "effect"
import { Atom } from "effect/reactivity"

// Attach a stable key + a Schema codec. Only serializable atoms are dehydrated.
const username = Atom.make("").pipe(
  Atom.serializable({ key: "username", schema: Schema.String })
)
// The schema must encode/decode the atom's VALUE type (here: string).
// For async atoms, you provide a codec for their AsyncResult value.
```

Choose a stable, non-secret key unique to this value and codec **within the registry**. It identifies live nodes as well as packet entries. Reusing a key for two definitions can make the second read the first's value and refresh its source. For an async atom the codec covers the entire result: `AsyncResult.Schema({ success: UserSchema, error: UserErrorSchema })`.

### 2\. Dehydrate on the server, hydrate on the client

Here `window.__ATOMS__` stands for data installed by the framework's escaped serialization channel. **Never** interpolate raw JSON into a `<script>`. Review all serialized state, including failures and previous values, for data the browser should not receive.

**Hydration.ts**

```ts
import { Hydration } from "effect/reactivity"

// --- server: after rendering into a per-request registry ---
const snapshot = Hydration.dehydrate(serverRegistry) // Initial results are ignored
// serialize `snapshot` into the HTML (e.g. window.__ATOMS__ = ...)

// --- client: preload BEFORE the atoms are first read ---
Hydration.hydrate(clientRegistry, window.__ATOMS__)
//  encoded values are loaded by key via registry.setSerializable(...)
```

- **What travels?** `encodeInitialAs: "ignore"` skips `Initial` by default. `"value-only"` includes it. `"promise"` attaches a live `resultPromise` requiring a promise-aware transport, not JSON. `Hydration.toValues` exposes the concrete entry shape. A `SchemaError` encoding one value skips that entry, not the whole packet; an unusable seed can fall back to local computation.
- **Which version wins?** `hydrate` stages entries by key and applies them immediately to existing nodes. For those nodes, `Initial` cannot replace a non-initial result, and an older success cannot replace a newer success. The comparison uses success timestamps, **not** `dehydratedAt`. Plain values and failures have no such ordering protection; take care with late responses.
- **Will the request run again?** Yes by default. `Atom.serializable({ key, schema, skipInitialRun: true })` or an `Atom.initialValue` with that option can skip an effect or stream's first run for a *settled* seed, including a failure. `Initial` or waiting seeds must run. The factory still builds, so `get(...)` in the factory tracks inputs, but reads inside a skipped Effect can't establish dependencies. `withReactivity` preserves the initial-value target and still registers keys.

For the codec model behind this boundary, use the handbook's concise [Schema topic](../data/schema), then Effect's release-matched [comprehensive Schema guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/packages/effect/SCHEMA.md) for the long-form treatment.

### Deterministic server reads

Some atoms must read differently on the server (no `window`, no `Date.now()` drift). Override their server-side read:

**withServerValue**

```ts
import { Atom } from "effect/reactivity"

const startedAt = Atom.make(() => Date.now()).pipe(
  Atom.withServerValue(() => 0) // stable on the server -> no hydration mismatch
)
// For async atoms: Atom.withServerValueInitial keeps them Initial(waiting) on the server.
// Read with Atom.getServerValue(atom, registry) when rendering server-side.
```

`withServerValue` changes the server snapshot, not ordinary `registry.get` or the contents of a hydration packet. `registry.has(atom)` lets the server check for seeded or initialized state without first starting a missing query.

## AtomReact — React bindings

`@effect/atom-react` connects components to the nearest `RegistryContext`. The concise [Reactivity & Atom topic](../systems/reactivity-atom#framework-bindings) lists the Solid and Vue equivalents.

### Provider + the two everyday hooks

**counter.tsx**

```tsx
import { RegistryProvider, useAtom, useAtomValue } from "@effect/atom-react"
import { Atom } from "effect/reactivity"

const count = Atom.make(0)
const double = Atom.make((get) => get(count) * 2)

function Counter() {
  const [n, setN] = useAtom(count)          // value + setter (setter takes value or updater)
  const d = useAtomValue(double)            // read-only subscription
  return <button onClick={() => setN((x) => x + 1)}>{n} (×2 = {d})</button>
}

export function App() {
  return (
    <RegistryProvider>                       {/* one registry for this subtree */}
      <Counter />
    </RegistryProvider>
  )
}
```

Add a second `<Counter />` under the same provider and both buttons update together. With separate providers they count independently. `RegistryProvider` reads options when it creates the registry. It schedules disposal 500 ms after unmount; a *new* provider instance still gets a new registry. The fallback registry outside providers is shared and has a 400 ms default idle TTL. Avoid it for request-local state.

### The hook family

| Hook | Use |
| --- | --- |
| `useAtomValue(atom, selector?)` | Subscribe to the atom, optionally select a slice of its snapshot. |
| `useAtom(atom, { mode? })` | `[value, setter]` for a writable atom. |
| `useAtomSet(atom, { mode? })` | Setter only (no re-render on value). `mode: "promise" \| "promiseExit"` for mutations. |
| `useAtomInitialValues(values)` | Seed once per atom object per registry, not on each render or change of props. |
| `useAtomMount(atom)` | Keep an atom alive for the component's lifetime. |
| `useAtomRefresh(atom)` | Mount and return a `refresh()` callback. |
| `useAtomSuspense(atom, opts)` | Suspend on `Initial` and optionally other waiting states. |
| `useAtomSubscribe(atom, f)` | Run a side-effect on change without rendering the value. |
| `useAtomRef(ref)` | Subscribe to a standalone `AtomRef`. |
| `useAtomRefProp(ref, prop)` | Memoize and return a writable property ref. |
| `useAtomRefPropValue(ref, prop)` | Subscribe directly to one property value. |

### Async data with Suspense + mutations

Suspense waits for `Initial`. It returns a waiting `Success` unless you pass `suspendOnWaiting: true`. A failure throws `Cause.squash(cause)` to an error boundary unless you request `includeFailure: true`. Mutation promise rejections in event handlers are different: handle them explicitly, or use `promiseExit` as in the capstone.

**todos.tsx**

<!-- effect-example id=reactivity.react-suspense-mutations check=contextual -->
```tsx
import { Suspense } from "react"
import { useAtomSuspense, useAtomSet, useAtomValue } from "@effect/atom-react"
import { AsyncResult, Atom } from "effect/reactivity"

function TodoList() {
  // suspends until the atom leaves Initial; throws the squashed cause/error on failure
  const result = useAtomSuspense(todos)        // result: AsyncResult.Success<Todo[]>
  return <ul>{result.value.map((t) => <li key={t.id}>{t.text}</li>)}</ul>
}

function AddTodo() {
  const add = useAtomSet(addTodo)
  const result = useAtomValue(addTodo)
  return <button disabled={result.waiting} onClick={() => add("New task")}>
    {AsyncResult.isFailure(result) ? "Retry add" : "Add"}
  </button>
}

// Read just a slice with a stable selector (no re-render unless it changes):
const todoCount = (r: Atom.Type<typeof todos>) =>
  AsyncResult.isSuccess(r) ? r.value.length : 0

function TodoCount() {
  const n = useAtomValue(todos, todoCount)
  return <span>{n} todos</span>
}

function Screen() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <TodoList /><AddTodo /><TodoCount />
    </Suspense>
  )
}
```

`useAtomValue(todos, todoCount)` subscribes to `todos`, not a new mapped atom. React compares the selected snapshot with `Object.is`. Adding a row changes the count; toggling one doesn't. Returning `{ count: n }` on each source change would give React a different object even if `n` didn't change. A stable selector also preserves the hook's memoized selection for an unchanged source.

### Subtree-scoped atoms & SSR hydration

**ScopedAtom + HydrationBoundary**

```tsx
import { HydrationBoundary, useAtomValue } from "@effect/atom-react"
import * as ScopedAtom from "@effect/atom-react/ScopedAtom"
import { Atom } from "effect/reactivity"

// Each <Provider> instance owns its OWN atom — different subtrees don't share state:
const Counter = ScopedAtom.make(() => Atom.make(0))
function View() {
  const atom = Counter.use()
  return <span>{useAtomValue(atom)}</span>
}
// Render with: <Counter.Provider><View /></Counter.Provider>

// SSR: feed dehydrated state into the nearest registry before children read.
function Page({ dehydrated }: { dehydrated: any }) {
  return (
    <HydrationBoundary state={dehydrated}>
      <TodoList />
    </HydrationBoundary>
  )
}
```

`HydrationBoundary` hydrates new atoms during render but defers updates to existing nodes until after commit. `useSyncExternalStore` readers use `Atom.getServerValue` for the server snapshot. Late Suspense readers can reuse that snapshot while other readers remain subscribed. A derived atom first read only in a late boundary can still mismatch if its inputs have already changed. Keep server and initial client inputs consistent; a boundary is not a substitute for request isolation.

## Typed HttpApi and RPC atoms

`AtomHttpApi` and `AtomRpc` connect Effect's typed clients to the same registry, runtime, reactivity, retention, and hydration machinery. They are the high-level path when your data source already has an [HttpApi](../interfaces/http-api) or [RPC](../interfaces/rpc) contract.

```ts
import { AtomHttpApi, AtomRpc } from "effect/reactivity"

// Given an HttpApi contract `Api` and an HTTP client layer `HttpClientLive`:
const Http = AtomHttpApi.Service()("app/Http", {
  api: Api,
  httpClient: HttpClientLive,
})
const user = Http.query("users", "getUser", {
  params: { id: 1 },
  reactivityKeys: { users: [1] },
  timeToLive: "30 seconds",
  serializationKey: "1",
})
const saveUser = Http.mutation("users", "saveUser")

// Given an RpcGroup `Rpcs` and client protocol layer `RpcProtocol`:
const RpcClient = AtomRpc.Service()("app/Rpc", {
  group: Rpcs,
  protocol: RpcProtocol,
})
const profile = RpcClient.query("getProfile", { id: 1 }, {
  reactivityKeys: { profiles: [1] },
  timeToLive: "30 seconds",
  serializationKey: "1",
})
const saveProfile = RpcClient.mutation("saveProfile")
```

Keep three choices separate:

- **Sharing.** The query family compares the entire request and options. But a decoded-only HTTP or unary RPC query with a nonempty `serializationKey` uses a *string* key for its live registry node. HTTP prefixes it with the group and endpoint, RPC with the tag. Neither includes the service id, account or request data. `"1"` above assumes one client and account per operation per registry. Namespace the key or use separate registries when that isn't true.
- **Invalidation.** These record subscriptions intentionally refresh on any change to their collection. For row-specific updates use `["users:1"]` on the read and `{ users: [1] }` on the write. Pass `reactivityKeys` with each mutation request, not when creating the mutation atom. Writes to the same operation and mode share action state.
- **Freshness.** These queries remain available for about thirty idle seconds, with no age check. Add `staleTime` to get `Atom.swr` on HTTP and non-stream RPC queries, including `skipInitialRun` when serialized. Streaming RPC queries ignore `staleTime` and serialization: write `undefined` to the pull atom to request another chunk. They cannot be mutations.

### What the typed atoms promise about results and errors

The generated atoms expose the typed client's result. Check the response mode before deciding where to handle a failure.

| Question | `AtomHttpApi` | `AtomRpc` |
| --- | --- | --- |
| What is the success type? | Decoded value, `[value, response]`, raw response, header-wrapped value, upgraded socket and headers, or a `Stream` for SSE, NDJSON and binary endpoints. | Unary RPC success, or `{ items, done }` for a pull query. |
| What is in the typed error? | Endpoint and middleware errors, including client-side middleware errors. `"response-only"` drops the endpoint error: a non-2xx response can still count as success and trigger invalidation. | RPC error, `RpcClientError`, and declared and client-side middleware errors. Pull adds the stream's error and `Cause.NoSuchElementError`. |
| Where do transport and decode failures go? | Request transport and decoding failures are defects. Returned streams have [their own error channels](../systems/reactivity-atom#atomhttpapi). | Transport errors can surface as `RpcClientError`; protocol layer acquisition and standard client schema failures encoding payloads or decoding exits and chunks are defects. |
| How long is an unused query kept? | `timeToLive: 0` disables idle retention on the plain query or its `reactivityKeys` wrapper. A finite duration delays disposal; infinity keeps it alive. Omitted: registry default for a plain query, zero for the wrapper. | Same. |

The wrapper owns the invalidation listener. A registry with `defaultIdleTTL` can retain the underlying query after the wrapper is gone. A write during that gap can leave a stale result for the next mount. Keep the wrapper alive for the reuse period or explicitly refresh the query on return.

Two consequences for UI code. A component that reads an SSE query gets `Success` as soon as the stream *exists*; the interesting failures happen later, inside the stream, so the consumer (`Stream.catch`, or an atom built from that stream) must handle them. And a session-expiry middleware on an RPC shows up in the atom's error union, so an exhaustive `AsyncResult.builder(...).onErrorTag(...)` chain stops compiling until you add the case, which is the point.

`AtomHttpApi` also accepts per-call `sseOptions` (native SSE decode options; they are part of the query's family key) and dispatches endpoints of a `topLevel` group on the client root while you still address them by group identifier.

## Mastery — capstone

Try the feature with `?filter=active`. Add a todo and toggle it: the row should disappear because the save triggers a list read and the derived view filters out completed rows. The store below lives in a service acquisition, not a module global. It resets when that service is released. For durable data replace its layer, not the components.

### The atoms (define once, framework-agnostic)

**todos/atoms.ts**

<!-- effect-example id=reactivity.todo-atoms check=compile -->
```ts
import { Cause, Context, Effect, Layer, Schema } from "effect"
import { AsyncResult, Atom } from "effect/reactivity"

interface Todo { readonly id: number; readonly text: string; readonly done: boolean }

export class TodoApi extends Context.Service<TodoApi, {
  readonly list: Effect.Effect<ReadonlyArray<Todo>>
  readonly add: (text: string) => Effect.Effect<Todo>
  readonly toggle: (id: number) => Effect.Effect<Todo, Cause.NoSuchElementError>
}>()("app/TodoApi") {}

const TodoApiLive = Layer.sync(TodoApi, () => {
  let rows: ReadonlyArray<Todo> = []
  return TodoApi.of({
    list: Effect.sync(() => rows),
    add: (text) => Effect.sync(() => {
      const row = { id: rows.length + 1, text, done: false }
      rows = [...rows, row]
      return row
    }),
    toggle: (id) => Effect.suspend(() => {
      const row = rows.find((t) => t.id === id)
      if (!row) return Effect.fail(new Cause.NoSuchElementError())
      const updated = { ...row, done: !row.done }
      rows = rows.map((t) => t.id === id ? updated : t)
      return Effect.succeed(updated)
    }),
  })
})

// 1) one runtime for the whole feature (services shared within each registry)
export const runtime = Atom.runtime(TodoApiLive)

// 2) Keep the registered source for one idle minute; check age on remount.
export const todosAtom = runtime.atom(TodoApi.use((a) => a.list)).pipe(
  Atom.withReactivity(["todos"]),
  Atom.setIdleTTL("1 minute"),
  Atom.swr({ staleTime: "15 seconds" }),
  Atom.withLabel("todos"),
)

// 3) MUTATIONS: invalidate ["todos"] on success -> the query refetches itself
export const addTodo = runtime.fn(
  (text: string) => TodoApi.use((a) => a.add(text)),
  { reactivityKeys: ["todos"] },
)
export const toggleTodo = runtime.fn(
  (id: number) => TodoApi.use((a) => a.toggle(id)),
  { reactivityKeys: ["todos"] },
)

// 4) ancillary state: filter in the URL, draft marked for SSR hydration
export const filter = Atom.searchParam("filter") // ?filter=active
export const draft = Atom.make("").pipe(Atom.serializable({ key: "todos:draft", schema: Schema.String }))

// 5) DERIVED view model — recomputes when todos or filter change
export const visibleTodos = Atom.make((get) => {
  const f = get(filter)
  return AsyncResult.map(get(todosAtom), (todos) =>
    f === "active" ? todos.filter((todo) => !todo.done)
      : f === "done" ? todos.filter((todo) => todo.done)
      : todos
  )
})
```

`list` reads the current array each time it runs. `Effect.succeed(rows)` would capture the original empty array forever, even with correct invalidation. Every write replaces the array so older snapshots remain unchanged. A matching write refreshes the mounted list even five seconds after the last success: the fifteen-second freshness check applies to remounts, not explicit invalidation.

The shared draft is eligible for hydration, not automatically persisted. For a private local form buffer, omit serialization and consider `AtomRef`. `searchParam` reads an empty string without `window`; for SSR seed the filter from the request URL if it affects the initial markup.

### The UI (thin — all logic lives in atoms)

**todos/TodoApp.tsx**

<!-- effect-example id=reactivity.todo-app-ui check=contextual -->
```tsx
import { Suspense } from "react"
import { Exit } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RegistryProvider, useAtomSuspense, useAtom } from "@effect/atom-react"
import { visibleTodos, addTodo, toggleTodo, draft } from "./atoms.ts"

function List() {
  const result = useAtomSuspense(visibleTodos)     // suspends while Initial
  const [change, toggle] = useAtom(toggleTodo)
  return (
    <>
      {AsyncResult.isFailure(change) && <p role="alert">Could not update the todo.</p>}
      <ul aria-busy={result.waiting}>
        {result.value.map((t) => (
          <li key={t.id}>
            <button aria-pressed={t.done} disabled={change.waiting} onClick={() => toggle(t.id)}>
              {t.done ? "✓" : "○"} {t.text}
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function Composer() {
  const [text, setText] = useAtom(draft)
  const [saving, add] = useAtom(addTodo, { mode: "promiseExit" })
  return (
    <form onSubmit={async (e) => {
      e.preventDefault()
      if (saving.waiting || !text.trim()) return
      const exit = await add(text.trim())
      if (Exit.isSuccess(exit)) setText((current) => current === text ? "" : current)
    }}>
      <input aria-label="New todo" value={text} onChange={(e) => setText(e.target.value)} />
      <button disabled={saving.waiting || !text.trim()}>Add</button>
      {AsyncResult.isFailure(saving) && <p role="alert">Could not add the todo.</p>}
    </form>
  )
}

export function TodoApp() {
  return (
    <RegistryProvider>
      <Composer />
      <Suspense fallback={<p>Loading todos…</p>}><List /></Suspense>
    </RegistryProvider>
  )
}
```

The form allows editing during a save but clears only the submitted draft. `promiseExit` resolves with an `Exit`, while `promise` rejects on failure. Both observe the **next settled state of that atom**, not an acknowledgement specific to the write. This example has one composer and disables repeat saves while waiting. Coordinate submissions across components if more than one writes to `addTodo`.

### Testing — just a registry, no React

Mount the list before the mutation and assert what the *reader* sees, not just what the write returned. `it.effect` supplies the scope for `Atom.mount`; the registry layer disposes the nodes at the end of each test. See [Testing & Dev Tooling](../tooling/testing-dev-tooling).

**todos/atoms.test.ts**

<!-- effect-example id=reactivity.registry-testing check=contextual -->
```ts
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { AtomRegistry, Atom } from "effect/reactivity"
import { addTodo, runtime, TodoApi, todosAtom, toggleTodo } from "./atoms.ts"

it.effect("refreshes the mounted list after each successful write", () =>
  Effect.gen(function* () {
    const settled = { suspendOnWaiting: true }
    yield* Atom.mount(todosAtom)
    expect(yield* Atom.getResult(todosAtom, settled)).toEqual([])

    yield* Atom.set(addTodo, "Walk dog")
    const added = yield* Atom.getResult(addTodo, settled)
    expect(yield* Atom.getResult(todosAtom, settled)).toEqual([added])

    yield* Atom.set(toggleTodo, added.id)
    yield* Atom.getResult(toggleTodo, settled)
    expect(yield* Atom.getResult(todosAtom, settled)).toEqual([{ ...added, done: true }])
  }).pipe(Effect.provide(AtomRegistry.layer)))

const fixture = { id: 42, text: "Already saved", done: true }
const TodoApiTest = Layer.succeed(TodoApi, TodoApi.of({
  list: Effect.succeed([fixture]),
  add: () => Effect.die("unexpected add"),
  toggle: () => Effect.die("unexpected toggle"),
}))

it.effect("substitutes a test service without changing the atoms", () =>
  Effect.gen(function* () {
    expect(yield* Atom.getResult(todosAtom)).toEqual([fixture])
  }).pipe(Effect.provide(AtomRegistry.layerOptions({
    initialValues: [Atom.initialValue(runtime.layer, TodoApiTest)],
  }))))
```

### Performance & correctness checklist

-   **Define atoms at module scope.** Never call `Atom.make`/`runtime.atom` inside render with fresh args — use `Atom.family` for parameterised atoms.
-   **Separate freshness from lifetime.** Retain the source, not the `swr` wrapper. A retained query can also retain a subscription, connection or layer.
-   **Select narrowly.** `useAtomValue(atom, selector)` subscribes to the source; select stable values for React's `Object.is` comparison. An atom's custom comparator can suppress a change before React sees it.
-   **Use `AtomRef` for purely local hot state.** Form keystrokes and cursor moves that do not need graph dependencies, sharing, or hydration fit its prop lenses; use an `Atom` when that state deliberately participates in those capabilities.
-   **Batch the right work.** `Atom.batch(() => { … })` coalesces synchronous graph updates, not async writes. The Reactivity service's `r.withBatch(effect)` combines key invalidations, not database commits. `Atom.debounce` delays publication.
-   **Test both sides of a write.** Assert the read is mounted, a matching mutation refreshes it and an unrelated one does not. Save success alone proves none of those things.
-   **Mind error boundaries.** `useAtomSuspense` throws `Cause.squash(cause)` on failure unless you pass `includeFailure: true`.
-   **One registry per owner.** Dispose it when the request, client session or test ends. Keep serialization keys unique within it. Transfer only the values the browser should see.
