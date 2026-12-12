# Reactivity & Atom

Use [Reactivity — From Atoms to Mastery](../deep-dives/reactivity-from-atoms-to-mastery) to build a service-backed React feature. For an interface built with Effect's own components and queries, see [Effect UI: Shared State and Remote Data](../deep-dives/effect-ui-shared-state-and-remote-data).

An **Atom** describes a value; an **AtomRegistry** holds its live state. When two reads unexpectedly share data, or a write fails to update a screen, check which identity you are using:

| Question | What determines the answer? |
| --- | --- |
| Which atom definition does a factory return? | `Atom.family` compares arguments with Effect `Hash` and `Equal`. Use immutable inputs. |
| Which live value do I read? | Registry + atom object, **or registry + serialization key** for a serializable atom. A reused key can alias two different queries even without SSR. |
| Did the value change? | `Object.is` by default; `Atom.withEquality` overrides it. A standalone `AtomRef` uses `Equal.equals`. |
| Which reads does a mutation affect? | Registered [Reactivity](#reactivity) keys in the same service instance. They do not identify cached values. |

## Atom

`effect/reactivity/Atom` — unstable

An `Atom<A>` is not a value — it's a recipe with a `read` function the registry runs, plus metadata for caching, laziness, and refresh. `Atom.make` is overloaded: pass a plain value for a writable cell, a function of `get` for a derived/computed atom, or an `Effect`/`Stream` for an atom whose value is an `AsyncResult`.

In a derived read, `get(other)` tracks a dependency; `get.once(other)` takes a snapshot. For an async input, `get.result(other)` returns an Effect and tracks the result, while `get.resultOnce(other)` waits without leaving a dependency. In `Atom.fn` the narrower `FnContext` already samples inputs: `get(other)` does not repeat a save when that input changes.

```ts
import { Effect } from "effect"
import { Atom } from "effect/reactivity"

// 1. Writable state — pass a plain value. Atom.make(x) returns Writable<x>.
// A planner-controlled proposed raise, in percent.
const proposedRaisePct = Atom.make(4)

// 2. Derived / computed — a function of `get`. Re-reads only when the raise changes.
// New salary as a multiplier of the current base (base read elsewhere).
const raiseMultiplier = Atom.make((get) => 1 + get(proposedRaisePct) / 100)

// 3. Effect-backed — value becomes AsyncResult<EquityGrant, HrisUnavailable>.
const equityGrant = Atom.make(
  Effect.gen(function*() {
    return yield* fetchEquityGrant("emp_1042")
  })
)

// 4. Derived effectful — depends on another atom AND runs an Effect.
// Re-fetch the comp summary whenever the proposed raise changes.
const compSummary = Atom.make((get) =>
  Effect.gen(function*() {
    const pct = get(proposedRaisePct) // tracked dependency
    return yield* computeCompSummary("emp_1042", pct)
  })
)
```

For an action, `Atom.fn` returns an `AtomResultFn<Arg, A, E>`: write an argument, read an `AsyncResult`. `Atom.Reset` restores the initial state. `Atom.Interrupt` interrupts the default in-flight run and reports an interruption `Failure`. Neither undoes an external write. `Atom.fnSync` reads as `Option<A>` (`None` before a call, `Some` after), or as `A` if seeded.

```ts
import { Effect } from "effect"
import { Atom } from "effect/reactivity"

interface RaiseRecommendation {
  readonly employeeId: string
  readonly newSalary: number
}
declare const recordRaise: (rec: RaiseRecommendation) => Effect.Effect<void>

// By default a new write replaces the in-flight run.
const submitRaise = Atom.fn((rec: RaiseRecommendation) => recordRaise(rec))
// registry.set(submitRaise, rec)            -> waiting if asynchronous, then a result
// registry.set(submitRaise, Atom.Reset)     -> back to Initial
// registry.set(submitRaise, Atom.Interrupt) -> cancel the in-flight write
```

**Overlapping calls still share one result.** With `{ concurrent: true }`, an Effect action forks separate work and joins the running calls. If A is pending and B succeeds immediately, the atom can still be waiting and ultimately expose A's value or failure. Interrupting the join is not cancellation of every detached call. Serialize submissions if each caller needs its own acknowledgement.

| Need | Use |
| --- | --- |
| A projection or a different write type | `Atom.map` transforms the read value; `mapResult` maps successes including retained ones. `Atom.writable(read, write)` defines a custom write. `withEquality` keeps the **old value** on an equal comparison, not just the old render. `withLabel` helps identify it. |
| A family of detail screens | Define `Atom.family((id) => ...)` once. The factory holds weak references to definitions where supported, strong ones otherwise. The registry separately controls how long each value survives. |
| A bridge to existing state | `Atom.subscriptionRef` lifts a `SubscriptionRef`; writes fork an update, so a contended write can wait for the lock. `Atom.pull(stream)` pulls a chunk on read and more on writes, accumulating by default. |
| Fewer updates | `Atom.batch(fn)` coalesces synchronous writes, including work queued during commit; it does not roll back writes on throw. `debounce(duration)` delays publication of changes. |
| Revalidation | `withRefresh(duration)` schedules a refresh on build. `swr({ staleTime })` instead checks age when the wrapper builds; it is **not a timer**. It queues stale work after the read and skips it if disposed or fresh by then. `registry.refresh` forces a refresh regardless of age. |
| Temporary UI | `withFallback(fallback)` shows the fallback marked `waiting` while the primary is `Initial`, not on failure. For writable primaries, writes and refreshes go to the primary. `optimistic` / `optimisticFn` show provisional state before refresh or rollback. |
| Persistence or browser state | `kvs` uses a schema and `KeyValueStore`. `searchParam` preserves the URL hash and drops pending debounced writes on Back/Forward. `refreshOnWindowFocus` reacts to a return to visibility; no `window` means no events. `withServerValue`, `withServerValueInitial` and `getServerValue` control server snapshots. |

**A stream atom is a snapshot, not an event log.** `Atom.make(stream)` and `runtime.atom(stream)` publish the last item of each chunk with `waiting: true` and settle on completion. An empty run fails with `Cause.NoSuchElementError`, retaining an earlier success as `previousSuccess`. Consume the stream directly if every element matters.

**Where services come from.** `Atom.runtime(layer)` returns an `AtomRuntime`, itself an atom exposing the layer build as an `AsyncResult` of `Context`. Its `atom`, `fn`, `pull` and `subscriptionRef` constructors can use that layer's services. The default `Layer.MemoMap` is registry-scoped. `Atom.context({ memoMap })` with a concrete memo map deliberately shares acquisitions across registries; an atom that creates a new memo map can isolate them. Replacing `runtime.layer` through registry initial values keeps the `Reactivity` and global layers, so invalidation still works in tests. Scope cleanup defects are reported at `References.UnhandledLogLevel` through the runtime's logger; interruption-only cleanup is not logged.

```ts
import { Effect } from "effect"
import { Atom } from "effect/reactivity"

// The built Layer is shared by live/retained runtime atoms in this registry.
// If the final consumer is disposed, a later read may acquire it again.
const runtime = Atom.runtime(CompService.layer)

// This effect can `yield* CompService` — the runtime provides it.
const roster = runtime.atom(
  Effect.gen(function*() {
    const comp = yield* CompService
    return yield* comp.listEmployees("dept_eng")
  })
)
```

**Reach for it when** you have application state — local, derived, or fetched — that something needs to react to.

## AtomRegistry

`effect/reactivity/AtomRegistry` — unstable

An `AtomRegistry` holds current values in nodes, tracks dependencies, runs refreshes and disposes unused nodes. Reuse one registry for readers that should share state. Use a fresh registry per test, server request or account session; dispose it when that owner ends.

```ts
import { Atom, AtomRegistry } from "effect/reactivity"

const proposedRaisePct = Atom.make(4)
const raiseMultiplier = Atom.make((get) => 1 + get(proposedRaisePct) / 100)

const registry = AtomRegistry.make()

registry.get(proposedRaisePct)   // 4
registry.set(proposedRaisePct, 6)
registry.get(raiseMultiplier)    // 1.06 — first read uses the current raise

// Subscribe imperatively; returns an unsubscribe fn.
const cancel = registry.subscribe(raiseMultiplier, (m) => console.log("multiplier =", m))
registry.set(proposedRaisePct, 8) // logs: multiplier = 1.08
cancel()

// `mount` keeps an atom alive (and running, for effectful atoms) for a lifetime.
const unmount = registry.mount(proposedRaisePct)
unmount()
registry.dispose()
```

`subscribe(atom, f)` calls `f` on the atom's next change; pass `{ immediate: true }` to also receive the current value at once. Either way, subscribing builds the atom (running its read function, and starting an effectful atom), so the listener hears later changes even when nothing has read the atom yet. The same holds for `get.subscribe`, `get.stream` with `withoutInitialValue`, and `useAtomSubscribe` in `@effect/atom-react`.

**Reading is not mounting.** A bare `get` starts work but does not keep it alive. Once a node has no listeners or dependents, the registry schedules removal. `Atom.keepAlive` opts out until reset or disposal. `Atom.setIdleTTL(atom, "30 seconds")` delays removal; finite timeouts are grouped by `timeoutResolution`, not exact deadlines. `defaultIdleTTL` is in milliseconds. Use `registry.mount` / its returned unmount function, or `AtomRegistry.mount(registry, atom)` in a `Scope`, to own the lifetime explicitly.

**Laziness is separate.** A mounted node or one with an observed dependent rebuilds on invalidation. A retained but unobserved lazy node can wait for its next read. `Atom.setLazy(false)` makes it rebuild eagerly while live, not live longer. `Atom.transform` forwards refreshes and writes to its source but gives the wrapper zero idle TTL. For a retained reactive read, apply `withReactivity`, then serialization if needed, then `setIdleTTL`, then `swr`.

**Which result?** `AtomRegistry.getResult(registry, atom)` waits past `Initial` but otherwise returns the current success or fails with the current cause, **even during refresh**. Pass `{ suspendOnWaiting: true }` to wait for a non-waiting result. This does not start a refresh or wait for one that is merely scheduled. `toStream` emits the current state and changes; `toStreamResult` skips `Initial`, suppresses consecutive equal successes and fails on a `Failure`.

**As a service.** `AtomRegistry.layer` provides a scope-owned registry; `layerOptions` and `make` accept `initialValues`, `scheduleTask`, `timeoutResolution` and `defaultIdleTTL`. `registry.has(atom)` or `registry.has(serializationKey)` checks for staged or initialized state without evaluating it. It does not establish freshness.

**Reach for it when** you need to read or write atoms outside a component — in tests, in an Effect, at the SSR boundary — or to scope a self-contained bundle of reactive state to a subtree.

## AtomRef

`effect/reactivity/AtomRef` — unstable

A standalone observable cell — read, set, `map`, `subscribe` — that does *not* go through a registry. `AtomRef.make(value)` gives a mutable ref; `.prop("field")` derives a child ref focused on one property of an object (or index of an array), and writing the child writes back through the parent immutably. `AtomRef.collection(items)` manages a reactive list of item refs with `push`/`insertAt`/`remove`.

`set` skips `Equal.equals` values: replacing a plain object with a structurally equal copy notifies nobody. Updating one field notifies the parent and subscribers to the changed projection, not unrelated fields. Keep a stable ref and replace data rather than mutating it in place.

```ts
import { AtomRef } from "effect/reactivity"

// A single editable raise recommendation form.
const draft = AtomRef.make({ employeeId: "emp_1042", raisePct: 4, note: "" })

const raisePct = draft.prop("raisePct") // AtomRef<number> focused on .raisePct
raisePct.set(6)                          // updates draft to { ..., raisePct: 6 }
draft.value                              // { employeeId: "emp_1042", raisePct: 6, note: "" }

const cancel = raisePct.subscribe((p) => console.log("raise ->", p))
raisePct.update((p) => p + 1)            // logs: raise -> 7
cancel()
```

> **Note:** Don't confuse `AtomRef` with a handle to an atom's value. It is its own cell type, used standalone. The bridge in the other direction is `Atom.subscriptionRef`, which lifts a `SubscriptionRef` into a registry-managed atom. In React, `useAtomRef(ref)` subscribes a component straight to an `AtomRef`.

**Reach for it when** you want surgical, per-field observable state with minimal machinery and no need for the registry's dependency tracking.

## AsyncResult

`effect/reactivity/AsyncResult` — unstable

The state of an asynchronous value. An `AsyncResult<A, E>` is one of three tags — `Initial` (no value yet), `Success` (carries `value` + `timestamp`), `Failure` (carries a `Cause<E>` on `.cause`, plus a `previousSuccess`) — and *every* state also carries a `waiting` boolean. The `waiting` flag lets you keep showing the last value while a refresh, retry, or revalidation is in flight instead of flashing back to a spinner.

Mental model: `Exit` plus "I might still be loading," designed for rendering. Every effectful atom (`Atom.make(effect)`, `Atom.fn`, query atoms) produces one. You almost never construct these by hand — you *match* on them.

```ts
import { AsyncResult } from "effect/reactivity"

declare const result: AsyncResult.AsyncResult<CompSummary, HrisUnavailable>

// Three-way match — initial vs failure vs success.
// onFailure receives the Failure, whose `.cause` is a Cause<HrisUnavailable>.
const view = AsyncResult.match(result, {
  onInitial: () => "Loading comp…",
  onFailure: (f) => `Error: ${f.cause}`,
  onSuccess: (s) => `${s.value.employeeName}: $${s.value.proposedBase}`
})

// The UI-grade matcher: treats `waiting` (and Initial) as one "loading-ish"
// case, and splits Failure into your typed error vs an unexpected defect.
const ui = AsyncResult.matchWithWaiting(result, {
  onWaiting: (r) => ({ status: "loading", stale: AsyncResult.value(r) }),
  onError: (e) => ({ status: "error", error: e }),       // e is HrisUnavailable
  onDefect: (d) => ({ status: "crash", defect: d }),
  onSuccess: (s) => ({ status: "ready", data: s.value })
})
```

- **Showing data is not proof of success.** `AsyncResult.value(r)` returns an `Option<A>`: on failure it falls back to `previousSuccess`, including a seed or `get.setSelf` value exposed before an asynchronous failure. Keep an error indicator next to stale data. Use `isSuccess`, `isFailure` or `isInitial` to narrow; `isWaiting` and `isInterrupted` return booleans.
- **Waiting is not age.** `matchWithWaiting` handles `Initial` and all waiting states first. Otherwise it and `matchWithError` pick a typed error if present and send a squashed non-error cause (including interruption) to `onDefect`. `AsyncResult.builder` can handle interruption separately with `onInterrupt`.
- **Equality is not freshness.** `Equal.equals` compares the tag, `waiting`, and success value or failure cause, ignoring success timestamps and `previousSuccess`. Installing this as an atom comparator can hide a newer timestamp. The default atom comparator is `Object.is`.

`AsyncResult.all` combines records or iterables (and plain values) into one result. The first non-success determines the result; an all-success result is waiting if any input success is waiting. When that first non-success is a failure, `previousSuccess` is rebuilt in the **combined record or tuple shape**, using each input's current or previous value. If any input has no value, the combined previous success is absent. Never render a single failed input's old value as though it were the whole combined view.

**Reach for it when** — any atom backed by an Effect or Stream gives you one; render its four states (loading, stale-while-revalidating, error, success) cleanly.

## AtomHttpApi

`effect/reactivity/AtomHttpApi` — unstable

The bridge from a typed `HttpApi` client to ready-made atoms. `AtomHttpApi.Service<Self>()(id, { api, httpClient })` builds a `Context.Service` that wraps the generated client and exposes two atom factories: `.query(group, endpoint, request)` returns a read atom of `AsyncResult<Success, Error>`, and `.mutation(group, endpoint)` returns an `AtomResultFn` you write to fire the call. It owns its own `Atom.runtime`, so the HTTP client layer is provided automatically.

The query family compares the group, endpoint, params, query, payload, headers, response mode, SSE options, reactivity keys, normalized durations (`timeToLive`, `staleTime`) and serialization key. A decoded-only query with a nonempty `serializationKey` also gets a **registry key** of `AtomHttpApi:<group>:<endpoint>:<serializationKey>`. That string omits the service id, request fields and headers. Use a stable, non-secret key that distinguishes different clients, accounts and inputs sharing a registry, or the first node can answer both queries.

```ts
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { FetchHttpClient } from "effect/http"
import { AtomHttpApi } from "effect/reactivity"

const CompSummary = Schema.Struct({
  employeeId: Schema.Int,
  baseSalary: Schema.Finite,
  level: Schema.String
})

const CompApi = HttpApi.make("comp").add(
  HttpApiGroup.make("comp").add(
    HttpApiEndpoint.get("getCompSummary", "/employees/:id/comp", {
      params: { id: Schema.FiniteFromString },
      success: CompSummary
    })
  )
)

// One service = the client + atom factories, with its HTTP client layer baked in.
class CompClient extends AtomHttpApi.Service<CompClient>()("app/CompClient", {
  api: CompApi,
  httpClient: FetchHttpClient.layer,
  baseUrl: "https://hr.internal/api"
}) {}

// This API declares no endpoint/middleware errors, so the typed result is
// AsyncResult<CompSummary, never>. Transport and decoding failures are defects.
const summary1042 = CompClient.query("comp", "getCompSummary", {
  params: { id: 1042 },
  serializationKey: "comp:1042" // makes it hydratable
})
```

Query atoms preserve endpoint and middleware errors in the typed error channel. The client catches transport and response-decoding failures of the **request itself** and converts them to defects, so render those through the `Cause`/`onDefect` path. A declared write endpoint would be exposed with `CompClient.mutation(group, endpoint)`; this read-only example deliberately does not invent one.

**Result types follow the generated client.** The success type of a query or mutation atom is exactly what the generated `HttpApiClient` method returns for that endpoint and `responseMode`, including the non-JSON shapes:

| Endpoint / mode | Atom success value | Where failures show up |
| --- | --- | --- |
| Ordinary endpoint, `"decoded-only"` (the query default) | the decoded success type | endpoint + middleware errors typed; transport/decoding as defects |
| `responseMode: "decoded-and-response"` / `"response-only"` | a `[decoded, HttpClientResponse]` tuple, or the `HttpClientResponse` alone | same; `"response-only"` drops the endpoint's error type |
| Server-sent events (`HttpApiSchema.StreamSse`) | a `Stream` of event values | **in the stream's error channel**: the declared stream error plus `HttpClientError`, `Schema.SchemaError`, `Sse.Retry`, and `Sse.SseError` |
| NDJSON (`HttpApiSchema.StreamNdjson`) | a `Stream` of decoded records | `HttpClientError` and `Schema.SchemaError` in the stream's error channel |
| Binary stream (`HttpApiSchema.StreamUint8Array`) | a `Stream` of `Uint8Array` | `HttpClientError` in the stream's error channel |
| Protocol upgrade (`HttpApiSchema.Upgrade`) | `HttpApiClient.Upgraded` with headers and a socket; narrow with `HttpApiClient.isUpgraded` if ordinary successes are possible | handle subsequent socket operations separately |
| Header-wrapped success (`HttpApiSchema.WithHeaders`) | the value together with its decoded headers | as for an ordinary endpoint |

- **`timeToLive` controls retention, not freshness.** A retained, valid query can be reused on remount even without `staleTime`. After disposal the next read starts over. `0` (or `0n`) opts out of idle retention, a finite duration delays disposal, and infinity keeps the node alive. Omission leaves the atom's own policy in place: a plain query inherits `defaultIdleTTL`, but a `withReactivity` wrapper has zero idle TTL. Specify retention explicitly when it matters.
- **`staleTime` adds a check, not polling.** With `timeToLive: "5 minutes"` and `staleTime: "30 seconds"`, remounting after the `Atom.swr` wrapper was removed can reuse the retained source. A ten-second-old success needs no request; a thirty-second-old success is shown while a refresh is queued. Age is measured from the success timestamp, not unmount. With a serialization key too, the source uses `skipInitialRun` so a fresh hydrated success avoids a duplicate fetch.
- **`reactivityKeys` connect writes to reads.** A successful mutation invalidates the keys supplied with that write. A live query with matching keys refreshes even while fresh. Success means the *client effect* succeeded: in `"response-only"` mode the response status has not been decoded as an endpoint error, and a returned stream has not yet been consumed. Choose decoded domain results when invalidation must depend on domain success.
- **Per-call SSE decoding options.** A request may carry `sseOptions` (native `Sse.DecodeOptions`); they are part of the query key, so two queries that differ only in `sseOptions` are distinct atoms.
- **Mutations are shared within a service.** The same group, endpoint and response mode return one mutation atom, not one per payload. Use distinct service ids to isolate identically named mutations across clients.
- **Literal and union `responseMode` values infer** the corresponding success types.
- **Top-level groups work.** Endpoints of an `HttpApiGroup` declared with `topLevel: true` are dispatched on the client root rather than under a group property; you still pass the group identifier to `query` / `mutation`.
- **Only `"decoded-only"` queries use `serializationKey` for hydration.** Do not serialize live streams or sockets. Other modes still include the option in the family key.

**Reach for it when** you have an `HttpApi` and want its endpoints as cache-aware, hydratable, auto-invalidating query/mutation atoms.

## AtomRpc

`effect/reactivity/AtomRpc` — unstable

Same as `AtomHttpApi` but for an `RpcGroup`. `AtomRpc.Service<Self>()(id, { group, protocol })` builds a service over a flattened RPC client with the same `.query(tag, payload, options)` and `.mutation(tag)` factories. If an RPC's success is an `RpcSchema.Stream`, its query returns a *pull atom* (`Atom.PullResult`) — write to it to pull the next batch and accumulate streamed results.

Query family keys include the tag, payload, normalized headers, reactivity keys, durations and serialization key. Non-stream queries with a nonempty `serializationKey` share nodes by `AtomRpc:<tag>:<serializationKey>`, **not** by service id or payload. Include all result-changing dimensions in that identity. Streaming queries do not hydrate. Mutations are shared per service and tag; supply `reactivityKeys` with each write.

```ts
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { AtomRpc } from "effect/reactivity"

const CompRpcs = RpcGroup.make(
  Rpc.make("getVestedEquity", {
    payload: { employeeId: Schema.String },
    success: Schema.Struct({
      employeeId: Schema.String,
      vestedShares: Schema.Natural,
      grantDate: Schema.String
    })
  })
)

class CompRpcClient extends AtomRpc.Service<CompRpcClient>()("app/CompRpcClient", {
  group: CompRpcs,
  protocol: ProtocolLive // your RpcClient.Protocol transport layer
}) {}

// Query atom: AsyncResult<{ employeeId, vestedShares, grantDate }, RpcClientError | ...>.
const vested = CompRpcClient.query(
  "getVestedEquity",
  { employeeId: "emp_1042" },
  { serializationKey: "vested:1042" }
)

// Mutation atom, with key-based invalidation on success:
// const grant = CompRpcClient.mutation("recordEquityGrant")
// registry.set(grant, { payload: { employeeId: "emp_1042", shares: 1200 }, reactivityKeys: ["equity"] })
```

**Error and retention rules.**

- **Typed failures** include the RPC error, `RpcClientError`, and declared and client-side middleware errors. A streaming `PullResult` adds the stream error and `Cause.NoSuchElementError` for empty input. Protocol-layer acquisition failure becomes a defect (`Layer.orDie`); the standard RPC client also treats schema failures encoding payloads or decoding exits and chunks as defects.
- **The service's `query` and `mutation` methods infer payloads and results by tag**, including tag unions and procedures with middleware requirements. Provide the protocol and required client services through the `protocol` layer.
- **The atom types have names.** `AtomRpc.Query<R>` and `AtomRpc.Mutation<R>` are the types `query` and `mutation` return for an RPC `R` (they distribute over a union), so an exported atom can be annotated as `AtomRpc.Query<Rpc.ExtractTag<RpcGroup.Rpcs<typeof CompRpcs>, "getVestedEquity">>`. Selecting an RPC by tag no longer tests every RPC of the group, which keeps type-checking fast for large groups.
- **`timeToLive` follows [AtomHttpApi](#atomhttpapi)**, including the zero idle TTL of a reactivity wrapper unless you set retention explicitly.
- **`staleTime` works as in `AtomHttpApi`** for non-stream RPCs (stale-while-revalidate, and `skipInitialRun` when hydrated); streaming pull queries ignore it.
- **Mutations cannot target streaming RPCs** (the type is `never`); use `query` and pull. A separate `runtime.fn` returning a `Stream` can invalidate static keys on normal stream end, not on failure, interruption or replacement.

**Reach for it when** your backend speaks Effect RPC and you want the frontend to consume it as atoms — including streaming procedures surfaced as incremental pull atoms.

## Hydration

`effect/reactivity/Hydration` — unstable

`Hydration.dehydrate(registry)` visits serializable **nodes still in the registry**, not every atom definition. Keep the desired queries mounted through the snapshot. Decoded-only HTTP and non-stream RPC queries opt in with a serialization key; decoded-only HTTP and unary RPC **mutation** atoms are marked serializable automatically. Review the whole packet, including failures and retained values, before sending it to a browser.

`encodeInitialAs: "ignore"` (default) skips `Initial`; `"value-only"` includes it. Transfer JSON through an escaped framework channel, never raw interpolation into a `<script>`. `"promise"` attaches a live `resultPromise` to initial entries and requires a promise-aware transport. `Hydration.hydrate` seeds another registry; **seeding alone does not prevent a refetch**.

```ts
import { Hydration } from "effect/reactivity"

// On the server, after rendering with a registry that ran your comp query atoms:
const packet = Hydration.dehydrate(serverRegistry)
// JSON-serialize `packet` into the page…

// On the client, before first render:
Hydration.hydrate(clientRegistry, packet)
```

- **Seeded atoms still run by default.** A hydrated (or `Atom.initialValue`-seeded) effect or stream atom builds on first read or mount and runs its effect, because the dependencies it reads are only known once it has run. Pass `skipInitialRun: true` to `Atom.serializable({ key, schema, skipInitialRun })` or `Atom.initialValue(atom, value, { skipInitialRun: true })` to keep the seeded value until the atom is refreshed or a dependency changes; `get(...)` calls in the factory and `withReactivity` keys are still tracked, and an `Initial` seed never skips the run. A seed that is still *waiting* — a hydrated in-flight result — does not skip the run either: the client runs the effect so the result arrives, even with `skipInitialRun`.
- **Only some results have ordering protection.** For an existing node, `hydrate` does not replace a non-`Initial` `AsyncResult` with `Initial`, or a `Success` with an older `Success` (compared by the results' timestamps). Plain values and failures lack this protection. The packet's `dehydratedAt` is not consulted. Accepted changes notify subscribers immediately, subject to atom equality.
- **Decode failures fall back to client computation.** If hydration data fails schema decoding, or a streamed initial result cannot be encoded, the atom computes on the client instead of throwing or waiting forever.
- **`Atom.Serializable` encodes to and decodes from `Schema.Json`**, matching the JSON codec `Atom.serializable` uses at runtime. Code that reads the encoded value directly may need to narrow it.

**One bad atom does not abort the packet.** If a serializable atom's current value cannot be encoded by its schema (a `SchemaError`), `dehydrate` skips that atom and encodes the rest; any other exception still propagates. The skipped atom simply refetches on the client, so treat a missing key as "not hydrated", not as an error — and log encode failures in development, because the usual cause is a schema that does not cover the atom's whole value.

For custom serializable atoms, the codec covers the atom's complete value. In particular, an effectful atom needs an `AsyncResult.Schema(...)`, not just its success schema; the release-matched [comprehensive upstream Schema guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/packages/effect/SCHEMA.md) covers codecs and serialization in depth.

**Reach for it when** you do SSR or static rendering and want fetched atom state to survive the trip to the browser instead of refetching on mount.

## Reactivity

`effect/reactivity/Reactivity` — unstable

`Reactivity` connects successful writes to interested reads without caching values. The **service instance** takes keys first: `r.mutation(keys, effect)`, `r.query(keys, effect)`, `r.stream(keys, effect)`. The **module functions** take the effect first or pipe it in: `Reactivity.mutation(effect, keys)` or `effect.pipe(Reactivity.mutation(keys))`. Provide `Reactivity.layer` once to both sides.

For atoms, mount `runtime.atom(read).pipe(runtime.factory.withReactivity(keys))` and write to `runtime.fn(save, { reactivityKeys: keys })` in the same registry. An invalidation notifies current registrations; it is not replayed to future mounts and does not evict an independent `Cache`. The mutation does not wait for a successful refetch.

```ts
import { Effect } from "effect"
import { Reactivity } from "effect/reactivity"

const recordRaise = (rec: RaiseRecommendation) =>
  Effect.gen(function*() {
    const reactivity = yield* Reactivity.Reactivity
    // run the write, and on success invalidate everything keyed "comp".
    return yield* reactivity.mutation(["comp"], db.insertRaise(rec))
  })
```

- **`Reactivity.Reactivity` is both the Context key and the branded service type.** There is no `Reactivity.Service` alias; annotate a dependency as `Reactivity.Reactivity`, and build a custom instance with `Reactivity.make` (it adds the `[Reactivity.TypeId]` brand) rather than an object literal.
- **Match the intended rows.** `{ employee: [42] }` expands to both `employee` and `employee:42`. Register the list on `["employee"]` and that row on `["employee:42"]`; using the record for every row subscription would refresh all rows. Strings, numbers, bigints and booleans match by string form; other values use a hash, not a second equality check.
- **`query` and `stream` run once immediately when started.** The scoped queue or stream receives successes. While a run is active, repeated invalidations queue at most one rerun. Failure ends the subscription, including pending work; handle recoverable errors inside the read if it should keep listening. This is not the lifetime of an atom, which can refresh again after a failure.
- **Batching is not rollback.** `r.withBatch(effect)` runs each matching handler once on exit, even if a later step fails. `invalidateUnsafe` bypasses batching. With `SqlClient.makeWithTransaction`, effectful invalidations through the transaction's context instead wait for outermost commit, run individually and are dropped on rollback. An instance captured outside the transaction does not defer.
- **Keys can be typed.** Augment `Reactivity.Keys` (`declare module "effect/reactivity/Reactivity" { interface Keys { readonly employee: number } }`) and the public reactivity APIs — `Reactivity.mutation` / `query` / `invalidate`, `Atom` reactivity options, `AtomHttpApi`, `AtomRpc`, `SqlClient.reactive`, and `EventLog.groupReactivity` — reject undeclared key names and mismatched ids. With no keys declared, any keys are accepted. Methods on the `Reactivity` service instance still accept any key, for keys known only at runtime.

**Reach for it when** you need key-based invalidation outside the atom layer (e.g. a SQL repo), or to understand what `reactivityKeys` are doing.

## Framework bindings

React apps use Atom with `@effect/atom-react`. In `effect/ui`, bridge existing atoms via [`UiAtom.share` or `UiAtom.family`](ui#uiatom) with the same registry. Prefer a component Model, provider or Query for state owned entirely by the component tree.

The core above is framework-agnostic. Each binding (1) provides an `AtomRegistry` through the framework's context and (2) exposes hooks/primitives that subscribe a component to that registry.

- **pkg @effect/atom-react** — React hooks + `RegistryProvider`. Peers: `react >=19.0.0 <20.0.0` and `scheduler >=0.25.0 <0.29.0`. `useAtomValue(atom)` reads, `useAtom(writable)` returns `[value, set]`, and `useAtomSet` / `useAtomRefresh` / `useAtomMount` mount without rendering the value. `HydrationBoundary` applies dehydrated state; `ScopedAtom.make` creates subtree-local atoms. The provider's `initialValues` accepts `[atom, value, { skipInitialRun }]` tuples. If an atom initializer writes another atom during a React snapshot read, React subscriber **notifications**, not the writes, are deferred.

- **pkg @effect/atom-solid** — The Solid 2 binding (`solid-js` ^2.0.0; Solid 1 is not supported). `useAtomValue(() => atom)` returns an accessor and `useAtom(() => writable)` an accessor/setter tuple; read an `AsyncResult` atom with `useAtomValue` and match on the result. Supply a registry with `<RegistryContext value={registry}>` or `<RegistryProvider>`. **Migration:** `useAtomResource` was removed, and `<RegistryContext.Provider value={registry}>` becomes `<RegistryContext value={registry}>`. `RegistryProvider` may leave `defaultIdleTTL` undefined, matching React: unused atoms are then cleaned up immediately instead of lingering for a provider-imposed TTL.

- **pkg @effect/atom-vue** — The Vue binding. `useAtomValue(() => atom)` returns a readonly `Ref`, while `useAtom(() => writable)` returns a readonly `Ref` plus a setter through Vue's provide/inject registry.

In every binding, `promise` and `promiseExit` setters observe the atom's *next settled* result, not a result tied to that write. `promise` rejects on failure; `promiseExit` resolves with the `Exit`. Serialize writes when each caller needs its own result.

## @effect/atom-react in practice

`@effect/atom-react` — pkg

React reads the nearest `RegistryContext`. `RegistryProvider` creates one registry per provider instance, reads options only at creation, keeps it live while hidden by React `Activity`, and schedules disposal 500 ms after unmount. A new provider instance gets a new registry. The provider imposes no idle TTL unless configured; the shared fallback registry has a 400 ms default. Do not use that fallback for per-request SSR state.

Mental model: the hooks are the only React-specific code. `useAtomValue` subscribes and re-renders on change; `useAtom` adds a setter; `useAtomSuspense` throws a promise while the result is `Initial` so a `<Suspense>` boundary shows the fallback (and throws the squashed cause for an error boundary unless you pass `includeFailure`).

```tsx
import { RegistryProvider, useAtomValue, useAtom } from "@effect/atom-react"
import { Atom } from "effect/reactivity"

// A writable atom for a proposed raise %, and a derived preview of the new base.
const proposedRaisePct = Atom.make(4)
const newBasePreview = Atom.make((get) => Math.round(120000 * (1 + get(proposedRaisePct) / 100)))

function RaiseSlider() {
  const [pct, setPct] = useAtom(proposedRaisePct) // [value, setter]
  const newBase = useAtomValue(newBasePreview)    // read-only, re-renders on change
  return (
    <label>
      Raise {pct}% → new base ${newBase.toLocaleString()}
      <input
        type="range" min={0} max={20} value={pct}
        onChange={(e) => setPct(e.target.valueAsNumber)}
      />
    </label>
  )
}

export function App() {
  return (
    <RegistryProvider>
      <RaiseSlider />
    </RegistryProvider>
  )
}
```

### End-to-end: effectful atom → AsyncResult → React

The component reads an `AsyncResult` with `useAtomValue`. `matchWithWaiting` lets it distinguish an empty first load from refreshing an existing summary. The endpoint declares no typed errors, so request failures here reach `onDefect` rather than `onError`.

```tsx
import { Option } from "effect"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"

// `CompClient` is the AtomHttpApi.Service from the AtomHttpApi section above.
const summary1042 = CompClient.query("comp", "getCompSummary", {
  params: { id: 1042 },
  serializationKey: "comp:1042"
})

function CompSummaryCard() {
  const result = useAtomValue(summary1042) // AsyncResult<CompSummary, never>

  return AsyncResult.matchWithWaiting(result, {
    // Initial or revalidating: keep showing the last good summary if we have it.
    onWaiting: (r) =>
      Option.match(AsyncResult.value(r), {
        onNone: () => <p>Loading compensation…</p>,
        onSome: (s) => (
          <p aria-busy="true">Refreshing employee {s.employeeId}: ${s.baseSalary.toLocaleString()}</p>
        )
      }),
    onError: (e) => <p role="alert">Declared endpoint error: {String(e)}</p>,
    onDefect: (d) => <p role="alert">Unexpected defect: {String(d)}</p>,
    onSuccess: (s) => (
      <div>
        <h3>Employee {s.value.employeeId}</h3>
        <p>Base salary: ${s.value.baseSalary.toLocaleString()}</p>
        <p>Level: {s.value.level}</p>
      </div>
    )
  })
}
```

> **Tip:** Prefer Suspense over manual matching? `const s = useAtomSuspense(summary1042)` returns the `Success` directly and suspends while `Initial` — wrap the component in `<Suspense fallback>` and an error boundary. For SSR, render on the server with a registry, `Hydration.dehydrate` it, ship the packet, and feed it to `<HydrationBoundary state={packet}>` on the client.

**Reach for it when** building UI: `useAtom` for local writable state, `useAtomValue` + `matchWithWaiting` (or `useAtomSuspense`) for fetched data, `useAtomSet` for mutations, and `RegistryProvider`/`HydrationBoundary` at the edges.
