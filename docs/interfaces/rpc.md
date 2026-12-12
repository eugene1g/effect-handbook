# RPC

Share an `RpcGroup` when both ends should agree on procedure names, payloads, results, and typed failures. The server supplies handlers; the caller derives a client. The same group can run in memory, over HTTP or a socket, or in a worker, but **the transport determines how results arrive**. An infinite stream works over framed HTTP; with unframed JSON the server waits for the stream to finish before returning anything.

Start with `Rpc` and [RpcGroup](#rpcgroup) for the contract, [RpcServer](#rpcserver) for handlers, and [RpcClient](#rpcclient) for callers. The `layerProtocol*` functions select a transport. For HTTP, sockets, or stdio, choose [RpcSerialization](#rpcserialization) separately. [RpcTest](#rpctest) exercises the same handlers without testing the wire format.

## Rpc

`effect/rpc/Rpc` — unstable

`Rpc.make(tag, options)` describes one procedure, not its implementation. The tag identifies the call. Four schemas describe its `payload` (request), `success` (result), `error` (typed failures), and `defect` (unexpected failures carried in an exit).

`payload` accepts a Schema or bare struct fields (auto-wrapped in `Schema.Struct`). Payload and success default to `Schema.Void`, error to `Schema.Never`, defect to `Schema.Defect()`. Pass `stream: true` for [streaming results](#rpcschema). A subclass names a declaration; `yield*` the derived client's unary call, not the declaration.

Use `rpc.annotate(Rpc.ParseOptions, { onExcessProperty: "error" })` to reject unexpected fields instead of silently dropping them. This annotation governs both peers' codecs, including response chunks and exits. `group.annotateRpcs` applies it to the procedures already in a group. For a common response shape such as a page of results plus a total, `Rpc.custom` builds a constructor that transforms the output schemas.

Type helpers project a group's union of RPCs: `Rpc.ExtractTag<Rpcs, "GetComp">` selects one procedure, `Rpc.ByTag<Rpcs>` is the same union as an object keyed by tag (indexing it with a literal tag avoids testing every member, which keeps type-checking of large groups fast), and `Rpc.SuccessChunk<Rpcs>` is the element type of the streaming members, distributing over a union.

```ts
import { Schema } from "effect"
import { Rpc } from "effect/rpc"

// Your typed, recoverable error — a normal Schema tagged error.
class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  employeeId: Schema.String
}) {}

class Compensation extends Schema.Class<Compensation>("Compensation")({
  employeeId: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  baseSalary: Schema.BigDecimal
}) {}

// A single procedure: payload in, Compensation out, EmployeeNotFound as the typed failure.
const GetComp = Rpc.make("GetComp", {
  payload: { employeeId: Schema.String }, // struct fields are auto-wrapped in Schema.Struct
  success: Compensation,
  error: EmployeeNotFound
})

// Subclass form — gives you a nameable type and a place to hang annotations.
class ProposeRaise extends Rpc.make("ProposeRaise", {
  payload: { employeeId: Schema.String, amount: Schema.BigDecimal },
  success: Compensation
}) {}
```

> **Tip:** `Rpc.fork(effect)` bypasses the server's concurrency limit; `Rpc.uninterruptible(effect)` runs the response in an uninterruptible region. Both work on Effects and Streams. With bare payload fields, `primaryKey: (payload) => string` builds a payload class implementing `PrimaryKey`. Cluster message storage can use this optional key for deduplication; it does not make ordinary RPC calls idempotent.

> **Warning:** **Defects can cross the wire.** Unlike [HttpApi](http-api#status-mapping-is-part-of-the-contract), which answers a defect with an empty `500`, the default Effect RPC protocol can expose an `Error`'s name, message, and cause. Connection-level defects use `Schema.Defect()`, not your procedure's `defect` schema. That schema applies to defects inside a request's `Exit`, including handler defects with `disableFatalDefects: true` (see [operational defaults](#operational-defaults)). Keep secrets out of errors and schema issues. Translate infrastructure failures at the boundary; for untrusted peers, sanitize handler defects in server middleware or combine request-local defects with a schema that encodes no sensitive detail.

**Reach for it when** describing exactly one remote call with inputs, outputs, and failures captured as Schema.

## RpcGroup

`effect/rpc/RpcGroup` — unstable

A collection of `Rpc` definitions keyed by tag, forming the service contract. `RpcGroup.make(...rpcs)` builds it; `.add`, `.merge`, `.omit`, `.prefix`, `.middleware`, and `.annotateRpcs` shape it. Hand this single value to both server and client.

**Mental model.** The group is the interface; `group.toLayer(handlers)` is the implementation. The handlers object is exhaustively type-checked: every tag needs a handler receiving the decoded payload and returning an Effect (or Stream) whose success/error matches that procedure's Schemas. Missing tag or wrong return type fails to compile.

```ts
import { BigDecimal, Context, Effect, Layer, Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  employeeId: Schema.String
}) {}

class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  employeeId: Schema.String,
  requested: Schema.BigDecimal
}) {}

class Compensation extends Schema.Class<Compensation>("Compensation")({
  employeeId: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  baseSalary: Schema.BigDecimal
}) {}

// 1. The contract — three procedures in one group.
export class CompRpc extends RpcGroup.make(
  Rpc.make("GetComp", {
    payload: { employeeId: Schema.String },
    success: Compensation,
    error: EmployeeNotFound
  }),
  Rpc.make("ProposeRaise", {
    payload: { employeeId: Schema.String, amount: Schema.BigDecimal },
    success: Compensation,
    error: Schema.Union([EmployeeNotFound, BudgetExceeded])
  }),
  Rpc.make("ApproveGrant", {
    payload: { employeeId: Schema.String, shares: Schema.Natural },
    success: Schema.Void
  })
) {}

// A service the handlers depend on, like any other Effect service.
class CompService extends Context.Service<CompService>()("app/CompService", {
  make: Effect.succeed({
    find: (employeeId: string) =>
      employeeId === "E-1"
        ? Effect.succeed(new Compensation({ employeeId, level: 4, baseSalary: BigDecimal.fromBigInt(180000n) }))
        : Effect.fail(new EmployeeNotFound({ employeeId })),
    raise: (employeeId: string, amount: BigDecimal.BigDecimal) =>
      Effect.succeed(new Compensation({ employeeId, level: 4, baseSalary: BigDecimal.sum(BigDecimal.fromBigInt(180000n), amount) })),
    grant: (_employeeId: string, _shares: number) => Effect.void
  })
}) {}

// 2. The implementation — exhaustively typed against the group.
export const CompLive = CompRpc.toLayer(
  Effect.gen(function*() {
    const comp = yield* CompService
    return {
      GetComp: ({ employeeId }) => comp.find(employeeId),            // Effect<Compensation, EmployeeNotFound>
      ProposeRaise: ({ employeeId, amount }) => comp.raise(employeeId, amount),
      ApproveGrant: ({ employeeId, shares }) => comp.grant(employeeId, shares) // Effect<void>
    }
  })
).pipe(Layer.provide(Layer.effect(CompService, CompService.make)))
```

Every handler's second argument carries `{ client, requestId, remoteParentSpan, headers, rpc }` — connected client metadata, request id, the caller's span as a `Tracer.ExternalSpan` (or `undefined` when none was propagated), inbound headers, and the RPC definition itself. Server middleware receives the same `remoteParentSpan`; pass it as `parent` to a span you create yourself when the automatic server span is off.

> **Migration:** code that calls a handler or a server middleware function directly — a unit test, a custom dispatcher — must now pass `remoteParentSpan`, `undefined` when no client span context was received.

A handler may also fail with the declared `error` of the server middleware attached to its procedure, without repeating it in the procedure's own `error` schema; the error travels to the client like any middleware failure. A `Deferred` the handler returns can still fail only with the procedure's own error.

> **Migration:** handlers obtained with `group.accessHandler("GetComp")` now carry those middleware errors in their error type. Calling the handler directly does not run the middleware. Use `RpcTest` to exercise the wrapping behavior.

> **Note:** `group.merge(other)` combines contracts; `group.prefix("admin.")` namespaces every tag; `group.middleware(MyMiddleware)` attaches a cross-cutting service to every procedure added so far. For one-off handler wiring: `group.toLayerHandler("GetComp", fn)`.

### Evolving a contract

The group is only part of the wire contract. Version everything a peer can observe: the final tag (after `prefix`), payload/success/error schemas, middleware errors, defect policy, serializer, and framing. Type-checking today's client against today's group says nothing about yesterday's server.

| Change | Compatible? | Do this |
| --- | --- | --- |
| Add a procedure | yes, if old servers never receive it | deploy servers first; an unknown tag is answered with a **defect** (`Unknown request tag: ...`), not a typed error (probed); count these rejections on the server with [`onInvalidRequest`](#operational-defaults) |
| Add an optional payload field with explicit decode semantics (`Schema.optionalKey`, a decoding default) | old requests still decode; old servers may reject or ignore the new field | deploy tolerant servers first; check excess-property policy and binary fingerprints |
| Add a required payload field, tighten a check, rename or remove a field | no | a payload that fails to decode is answered with a defect carrying the formatted schema issue, and the handler never runs (probed) — add a new procedure instead |
| Add a member to `error` or to a success union | no for old clients | an old client cannot decode the new member; ship clients that know it first, then let servers produce it |
| Change a tag, a `prefix`, or what a stable tag *means* | no | introduce `ApproveRaiseV2`, keep the old tag through the rollback window, then remove it |
| Swap `RpcSerialization`, framing, or `fingerprintPayloads` | no | both peers must change together; bridge with a second endpoint |

- **Give every final tag one stable identity.** `RpcGroup.add` and `merge` keep a map keyed by tag, so a duplicate tag silently replaces the earlier definition (probed: merging two groups that both define `GetComp` leaves one, the later). Do not let merge order decide which procedure wins — prefix groups (`group.prefix("comp.")`) or assert uniqueness in a test.
- **Test the skew, not just the head.** Keep a frozen copy of the previous release's group and exercise both mixed pairings (the previous client against the new server, and the new client against the previous server) through a real serializer; [`RpcTest`](#rpctest) cannot see these failures.
- Schema-level techniques for tolerant evolution (optional keys, decoding defaults, unions of versions) are in [Schema](../data/schema#schema).

**Reach for it when** you want a single typed surface the server implements and the client mirrors.

## RpcServer

`effect/rpc/RpcServer` — unstable

`RpcServer.layer(group)` needs `RpcServer.Protocol`, the handlers, server middleware, and `Rpc.ServicesServer<Rpcs>`: services for decoding payloads and encoding successes and errors, including middleware errors. The server tracks in-flight calls, handles acknowledgements and interrupts, and writes replies through the protocol. `RpcServer.layerHttp({ group, path, protocol })` bundles the engine and transport and registers a route on an `HttpRouter`; provide `RpcSerialization` separately. Set `protocol: "http"` for POST requests; the default is WebSocket.

```ts
import { Layer } from "effect"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { HttpRouter } from "effect/http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { createServer } from "node:http"

// Mount the CompRpc group at POST /rpc, over HTTP, framed as ndjson.
const RpcRoute = RpcServer.layerHttp({
  group: CompRpc,
  path: "/rpc",
  protocol: "http" // or "websocket" (the default)
}).pipe(
  Layer.provide(CompLive),                    // your handlers
  Layer.provide(RpcSerialization.layerNdjson) // the wire format
)

// Serve it like any other HTTP app.
const HttpLive = HttpRouter.serve(RpcRoute).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 }))
)

NodeRuntime.runMain(Layer.launch(HttpLive))
```

To supply the protocol yourself, compose `RpcServer.layer(group)` with `layerProtocolHttp` or `layerProtocolWebsocket` (both need a router), `layerProtocolSocketServer` (needs `SocketServer`), `layerProtocolStdio()` (needs `Stdio`), or [`layerProtocolWorkerRunner`](#rpcworker) (needs `WorkerRunnerPlatform`, no `RpcSerialization`). For a Model Context Protocol server use `McpServer.layerStdio` from `effect/ai` — see [Exposing an Effect Application over MCP](../deep-dives/exposing-an-effect-application-over-mcp).

`makeProtocolStdio(options?)` returns a scoped Effect; `layerProtocolStdio(options?)` returns a new Layer. Reuse one layer value to share it in a layer graph. `onStdinEnd` decides what end of input means. With `"drain"` (the default), in-flight requests finish and their responses are written before stdout ends, and normal teardown exits with code `0` rather than `130`. A request that never completes can keep the process alive. With `"interrupt"`, queued output is flushed, stdout ends, and the server stops, interrupting in-flight handlers. Neither mode calls `onDisconnect`.

**Migration:** replace `RpcServer.layerProtocolStdio` with `RpcServer.layerProtocolStdio()` and `RpcServer.makeProtocolStdio` with `RpcServer.makeProtocolStdio()`.

On stdio, use a framed serializer. With `layerNdJsonRpc()`, a malformed line does not stop the server: it answers `-32700 Parse error` for invalid JSON or `-32600 Invalid Request` for values such as `42`, `{}`, `[]`. Blank lines and lines of only spaces or tabs are skipped. An unterminated final line is not a complete frame.

> **Warning:** `layerHttp` and `layerProtocolHttp` register their route on whichever `HttpRouter` is in context when their Layer is built — they don't bring their own router. [`HttpRouter.serve`](http-server#httprouter) always builds its *own* router for each entrypoint, so that route is only reachable when `RpcRoute` (or the layer wrapping it) is built inside `serve`'s argument, as above — there, even an `HttpRouter.layer` the route provides itself resolves to the server's router. Building `RpcRoute` outside `serve` (for example providing it to `serve`'s result) registers it on a different router that `serve` never mounts, so the route silently goes unserved. Mounting it inside an `HttpRouter.toHttpEffect` sub-app makes it reachable only through that sub-app's mount.

Choosing a transport is choosing what you must prove before shipping it:

| Transport | You own | Prove with a real peer |
| --- | --- | --- |
| HTTP (`protocol: "http"`) | body and frame limits, proxy buffering of streamed responses, cookies/CORS/CSRF | an aborted request interrupts the handler; an oversized body is refused; a streamed reply is not buffered whole by the proxy |
| WebSocket / socket | authentication and `Origin` check at upgrade, heartbeat (the client pings and treats a missed pong as a connection failure), idle and maximum connection lifetime, reconnect and re-subscribe, ack-based flow control | disconnect cleans up every in-flight handler; a reconnect does not double-apply a mutation |
| Worker | the initial-message handshake, ownership of transferred buffers, pool bounds, worker death | a crashed worker fails its own calls instead of hanging them, and calls on healthy workers in the pool keep running |
| stdio | strict framing, **stdout reserved for the protocol** (log to stderr), draining stderr, child-process ownership | a stray `console.log` in the server does not corrupt the stream |

### Operational defaults

`RpcServer.layer`, `layerHttp`, and `make` share these options. Several defaults favor throughput over protection; choose each deliberately.

| Option | Default | What it means |
| --- | --- | --- |
| `concurrency` | `"unbounded"` | A number creates one server-wide `Semaphore`. A stream holds a permit while it runs. Decoding and calling the handler function to **construct** its Effect or Stream happen before the permit and middleware checks, so put work inside the returned computation. |
| `Rpc.fork(effect)` in a handler | — | **Skips that semaphore entirely** (probed: with `concurrency: 1`, four plain calls ran one at a time and four forked calls ran all at once). Audit every use; reserve it for cheap control-plane calls (health, cancel) that must not queue behind slow work. |
| `streamBufferSize` (`layerHttp`, `layerProtocolHttp`) | `16` | Capacity of the queue of encoded writes in a framed HTTP response, not a byte limit. `"unbounded"` disables the limit. The server dispatches a batch while the response drains. It collects unframed responses whole, and always reads the entire request body before dispatch, even with framed responses. |
| `disableFatalDefects` | `false` | For ordinary calls a handler defect normally sends a `Defect` rather than a request `Exit`. The derived client fails **all** pending calls, even other POSTs on that client. Socket and worker protocols broadcast this message across their clients; this differs from a pooled worker crashing, which fails its own calls. Set `true` to confine a handler or middleware defect (including a synchronous throw) to its request and encode it with the procedure's `defect` schema. |
| `onRequest` (`make`) | none | `(effect, request) => effect`, wrapping the effect that runs one decoded request: its middleware, its handler, and — when the handler returns its result directly — the response write. It runs inside the request's span (unless tracing is off) and is interrupted with the request. Use it for per-request context such as log annotations or metrics; a handler that succeeds with a `Deferred` leaves the wrapped effect before its reply is sent. |
| `onDisconnect` | none | `(clientId) => Effect<void>`, called per disconnect the `Protocol` reports, after the server has requested interruption of that client's in-flight requests (it does not wait for them). Each call runs in its own fiber; failures are logged, not propagated. Use it instead of taking from `Protocol.disconnects`, which would stop the server from interrupting the disconnected client's work. Not called for a clean end of input or for clients still connected at shutdown. |
| `onInvalidRequest` (`make`, `layer`, `layerHttp`, and the HTTP helpers) | none | `(invalid) => Effect<void>`, called for a request rejected before dispatch — `reason` is `"UnknownTag"`, `"InvalidPayload"`, `"InvalidHeaders"`, or `"InvalidId"` — with the defect `message`, the `clientId`, and the raw, **unvalidated** envelope. Neither `onRequest` nor middleware sees these requests, so this is where to count or log version-skew and probing traffic. It runs on the delivering fiber before the rejection is sent, so a slow callback delays that connection's later messages; its failures are logged and ignored. |
| `disableTracing`, `spanPrefix`, `spanAttributes` | tracing on, no prefix | One span per call named by the RPC method tag (e.g. `GetComp`); `spanPrefix: "RpcServer"` gives `RpcServer.GetComp`. Spans record `rpc.system.name: "effect_rpc"` and `rpc.method`. Socket, WebSocket, stdio, and worker protocols support trace propagation in the Effect envelope. Annotate `Rpc.TracingEnabled` with `"client"`, `"server"`, `"both"` (default), or `"none"`. Skipping a client span by annotation still allows propagation of the caller's span; client-wide `disableTracing: true` turns that off too. |

```ts
import { Effect, Layer, Schema } from "effect"
import { Rpc, RpcGroup, RpcServer } from "effect/rpc"

export class OpsRpc extends RpcGroup.make(
  // A liveness probe called every second: no automatic spans on either side.
  Rpc.make("Heartbeat", { success: Schema.Void }).annotate(Rpc.TracingEnabled, "none"),
  Rpc.make("Drain", { payload: { region: Schema.String }, success: Schema.Void })
) {}

const OpsLive = OpsRpc.toLayer({ Heartbeat: () => Effect.void, Drain: () => Effect.void })

export const OpsServer = RpcServer.layer(OpsRpc, {
  // Unknown tags and undecodable payloads never reach handlers or middleware.
  onInvalidRequest: ({ reason, clientId }) =>
    Effect.logWarning("rejected RPC request", { reason, clientId })
}).pipe(Layer.provide(OpsLive))
```

**Bound the right resource.** `concurrency` limits running handlers, not incoming bytes. Limit HTTP bodies with [`MaxBodySize`](http-server#edge-policy-checklist), binary frames with `maxFrameSize` (bytes), and NDJSON lines with `maxBufferSize` (decoded string code units). Stream acknowledgements pace chunks on Effect sockets, WebSockets, stdio, and workers; HTTP uses transport backpressure instead. Neither JSON-RPC batching nor [RequestResolver batching](../operations/caching-batching) inside a handler limits simultaneous work. Bound connections, queue depth, request lifetimes and shutdown time separately.

When the server receives an `Interrupt` or detects a disconnect, it requests interruption of the corresponding handlers. This is best effort: a peer may vanish without notice, and cancelling one call in a shared HTTP batch does not cancel the POST. `Rpc.uninterruptible(effect)` defers interruption; reserve it for short critical sections. Cancellation is not rollback: a multi-step mutation needs a [transaction](sql#transactions).

A request whose envelope `headers` are malformed is answered with a defect `Exit` for that request (a malformed notification is dropped) instead of failing the HTTP response or the connection.

Response-encoding failures are server failures too: the server records them on the RPC method span rather than silently losing observability after a successful handler. Keep the declared success Schema aligned with the actual value, and distinguish an encoding failure from a domain error or a client disconnect.

**Reach for it when** you are the callee and need to expose handlers over a real transport.

## RpcClient

`effect/rpc/RpcClient` — unstable

`yield* RpcClient.make(group)` builds one method per procedure. Construction requires `Scope`, `RpcClient.Protocol`, and any required client middleware; it has no typed failure. Keep the scope open while making calls and consuming their streams.

**Read a call's type separately.** `client.GetComp({ employeeId })` returns an Effect whose success is the decoded `Compensation` and whose failure is `EmployeeNotFound | RpcClientError`. Middleware adds its declared server and client errors. The call needs `Rpc.ServicesClient` for its procedure: services to **encode** the payload and **decode** the success and errors. For a streaming procedure these requirements appear on the `Stream` instead.

```ts
import { BigDecimal, Effect, Layer } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { FetchHttpClient } from "effect/http"

// Transport: HTTP to the server's /rpc endpoint, ndjson on the wire.
const ProtocolLive = RpcClient.layerProtocolHttp({
  url: "http://localhost:3000/rpc"
}).pipe(
  Layer.provide(RpcSerialization.layerNdjson),
  Layer.provide(FetchHttpClient.layer)
)

const program = Effect.gen(function*() {
  // Derived from CompRpc — fully typed, same contract as the server.
  const client = yield* RpcClient.make(CompRpc)

  const comp = yield* client.GetComp({ employeeId: "E-1" })          // Compensation

  // Propose a raise; the typed errors from the contract are catchable here:
  const raised = yield* client.ProposeRaise({
    employeeId: "E-1",
    amount: BigDecimal.fromBigInt(12000n)
  }).pipe(
    Effect.catchTag("BudgetExceeded", () => Effect.succeed(comp)),     // keep current comp if over budget
    Effect.catchTag("EmployeeNotFound", ({ employeeId }) =>
      Effect.die(`unknown employee ${employeeId}`)
    )
  )

  yield* Effect.log(`base now ${BigDecimal.format(raised.baseSalary)}`)
}).pipe(Effect.scoped, Effect.provide(ProtocolLive))
```

> **Tip:** Pass `{ headers }` on a call or use `RpcClient.withHeaders(effect, headers)` for several calls. These are RPC envelope headers, **not HTTP request headers**. Strict JSON-RPC omits them. Use `layerProtocolHttp({ url, transformClient })` to configure the HTTP request itself. Pass `{ flatten: true }` to `RpcClient.make` for a single `client(tag, payload)` function.

**`discard: true` is not a durable handoff.** On a unary call the success becomes `void` and the procedure's own error drops out of the type. Transport and middleware errors remain. The completion point depends on the protocol:

| Protocol | What success waits for |
| --- | --- |
| Effect socket or `RpcTest` | A successful `Exit` acknowledging entry into the handler after the permit and middleware checks, not the handler's result. Failures before acknowledgement can still fail the call. |
| Effect HTTP | The acknowledgement **and** completion of the HTTP exchange. The server keeps the request open while the handler runs. |
| Worker | The worker protocol removes the discard flag and waits for the handler's `Exit` to release the pool slot. Prefer a normal call if its failure matters. |
| Strict JSON-RPC | A notification without an id: a successful socket write or an HTTP 2xx status, **not** an acknowledgement from the handler. |

`layerProtocolHttp` / `makeProtocolHttp` accept `batch: { window, maxSize? }`. Calls on one client share a POST until the window elapses or the batch fills. One caller's cancellation does not stop the batch; closing the client does. The root span `RpcClient.batch` records `batchSize` and links to caller spans. Avoid batching long streams with latency-sensitive calls: the same HTTP response carries them all.

Over a socket, a failure to write a request or a stream acknowledgement fails the call with an `RpcClientError` carrying the socket error as its reason. On socket and worker protocols, a full stream queue does not block delivery to other calls; socket keepalive traffic can also continue.

**A custom `RpcClient.Protocol` owes every accepted request a reply.** A `Request` that `send` accepts stays pending — holding the request and the caller's context — until a reply names its id: an `Exit`, or a `ClientProtocolError` whose `requestIds` lists it (one without `requestIds` fails every pending request). Only caller interruption, the client closing, or a connection failure releases it otherwise. A delivery-only transport, such as a message queue, writes a void `Exit` for a `discard` request once delivered and fails `send` with an `RpcClientError` for every other request.

With `{ flatten: true }`, `RpcClient.RpcClient.Options` and `RpcClient.RpcClient.Result` name a call's options and result type for wrappers, and a streaming call made with `asQueue: true` dequeues with `Cause.Done` in its error type, as on the object-shaped client.

### Retried mutations need a ledger

Socket heartbeat liveness is time since the last **decoded server frame**, not only the last pong. `pingInterval` defaults to five seconds and `pingTimeout` to that interval. Strict JSON-RPC disables pings. A late scheduler tick sends a ping before declaring silence, avoiding premature timeouts after event-loop stalls. `layerProtocolSocket({ onPingTimeout })` runs that no-error/no-services Effect on an open connection's timeout, before disconnect hooks and in-flight `SocketReadError` failures; hook defects are logged and ignored. This hook is distinct from `onTransientError`, which reports retried connection-open errors.

A transport failure leaves the caller with an **unknown outcome**: the request may never have left, or the handler may have committed just before the connection dropped. A heartbeat timeout fails all in-flight calls on that connection even with `retryTransientErrors` enabled. Reconnecting does not undo a commit. Retrying with `Effect.retry`, `HttpClient.retryTransient` in `transformClient`, or another click can apply the mutation twice. To make retries safe:

- **The caller mints one idempotency key per intent** and reuses it on every retry. A payload id the *server* generates, or a fresh key per attempt, deduplicates nothing.
- **The server records the key and the outcome in the same transaction as the mutation**, and on a repeat returns the recorded outcome instead of running again. An in-memory `Set` loses the ledger on restart and is wrong across replicas.
- **Decide what a key conflict means**: the same key with a *different* payload is a caller bug — fail with a declared conflict error rather than returning the old result.
- **Or state the trade-off**: "at most once, no retry" is a legitimate contract for a mutation, as long as the caller surfaces "outcome unknown" instead of guessing.

```ts
import { Context, Effect, Option, Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"

class RaiseApproval extends Schema.Class<RaiseApproval>("RaiseApproval")({
  raiseId: Schema.String,
  approvedBy: Schema.String
}) {}

class IdempotencyConflict extends Schema.TaggedError<IdempotencyConflict>()("IdempotencyConflict", {
  requestKey: Schema.String
}) {}

export class ApprovalsRpc extends RpcGroup.make(
  Rpc.make("ApproveRaise", {
    // Minted once by the caller for this intent; identical on every retry.
    payload: { requestKey: Schema.String, raiseId: Schema.String },
    success: RaiseApproval,
    error: IdempotencyConflict
  })
) {}

// A durable ledger: both methods run inside the use case's transaction.
class MutationLedger extends Context.Service<MutationLedger, {
  readonly find: (
    requestKey: string
  ) => Effect.Effect<Option.Option<{ readonly raiseId: string; readonly outcome: RaiseApproval }>>
  readonly record: (requestKey: string, raiseId: string, outcome: RaiseApproval) => Effect.Effect<void>
}>()("app/MutationLedger") {}

declare const approveRaise: (raiseId: string) => Effect.Effect<RaiseApproval>
declare const inTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

export const ApprovalsLive = ApprovalsRpc.toLayer(
  Effect.gen(function*() {
    const ledger = yield* MutationLedger
    return {
      ApproveRaise: ({ raiseId, requestKey }) =>
        inTransaction(Effect.gen(function*() {
          const previous = yield* ledger.find(requestKey)
          if (Option.isSome(previous)) {
            return previous.value.raiseId === raiseId
              ? previous.value.outcome // a retry: replay the recorded answer
              : yield* new IdempotencyConflict({ requestKey })
          }
          const outcome = yield* approveRaise(raiseId)
          yield* ledger.record(requestKey, raiseId, outcome) // commits with the mutation, or not at all
          return outcome
        }))
    }
  })
)
```

The sketch assumes the transaction serializes competing uses of a key. A read followed by a write alone lets two callers both see “absent.” Enforce uniqueness in storage, scope keys to the authenticated caller and operation, and make the loser roll back and read the committed outcome. For side effects outside the database, see [SQL transactions](sql#transactions) and the [transactional write with outbox recipe](../recipes/transactional-write-with-outbox).

**Reach for it when** you are the caller and want a typed client derived from the group.

## RpcClientError

`effect/rpc/RpcClientError` — unstable

`RpcClientError` is a **typed failure**. Its `reason` is an HTTP error representation, a socket or worker reason, or `RpcClientDefect` (for example, an empty HTTP response or a malformed JSON frame). Despite its name, `RpcClientDefect` here is data you can catch. In contrast, failing to decode a well-framed `Exit` or `Chunk` against the procedure schema **dies** with a schema error.

Match on `error.reason._tag` to distinguish a dropped socket from a garbled frame. For `HttpError`, `kind` names the underlying `HttpClientError` reason and `message` preserves its message. None of these proves a mutation did not commit; use the [mutation retry ledger](#retried-mutations-need-a-ledger) before replaying a write.

```ts
import { Effect } from "effect"
import { RpcClientError } from "effect/rpc/RpcClientError"

const robust = client.GetComp({ employeeId: "E-1" }).pipe(
  Effect.catchTag("EmployeeNotFound", () => Effect.succeed(null)), // contract error
  // catchIf recovers only the matching failures; everything else stays in the error channel.
  Effect.catchIf(
    (e) => e instanceof RpcClientError && e.reason._tag === "RpcClientDefect",
    (e) => Effect.logError(`protocol problem: ${e.reason.message}`)
  )
)
```

### Keep six failure categories distinguishable

| Category | Where it shows up on the client | Treat it as |
| --- | --- | --- |
| Declared operation or middleware failure | typed error, `Effect.catchTag` | a business outcome |
| Declared stream failure | the `Stream`'s error channel, possibly after some values | a terminal business outcome, not a failed element to skip |
| Request or response schema incompatibility | a **defect** on payload encoding, server decoding or response encoding, or client chunk/exit decoding | check the schemas and deployed versions |
| Client parser failure or missing HTTP reply | `RpcClientError` with `reason._tag === "RpcClientDefect"` | a protocol bug or a mismatched serializer |
| Transport failure | `RpcClientError` whose `reason` is an HTTP client, socket, or worker error | outcome unknown — see [retried mutations](#retried-mutations-need-a-ledger) |
| Handler defect or interruption | a defect, or interruption of the calling fiber | an invariant breach or a cancellation; not retryable, not a user-facing message |

Collapsing these — mapping every failure to one "RPC failed" error, or retrying all of them — throws away the only information that says whether a retry is safe and whose bug it is.

**Reach for it when** you need to react to transport-level failures distinctly from contract business errors.

## RpcMiddleware

`effect/rpc/RpcMiddleware` — unstable

Cross-cutting concerns — auth, logging, rate limiting — modeled as a typed service attached to procedures. `RpcMiddleware.Service<Self, { provides, requires }>()(name, { error })` declares middleware that can fail with a typed `error` and `provides` a service to the handlers behind it.

**Mental model.** Middleware wraps the handler and rewires type-level requirements. If auth middleware `provides: CurrentManager`, any handler under it may `yield* CurrentManager` and the compiler knows that dependency is satisfied. Attach with `.middleware(M)` on an individual `Rpc` or on an `RpcGroup`.

```ts
import { Context, Effect, Schema } from "effect"
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc"

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {}

// The approving manager for this call. No default impl — the middleware supplies it.
class CurrentManager extends Context.Service<CurrentManager, {
  readonly id: string
}>()("app/CurrentManager") {}

// Middleware that authenticates and PROVIDES CurrentManager to downstream handlers.
class Authenticated extends RpcMiddleware.Service<Authenticated, {
  provides: CurrentManager
}>()("app/Authenticated", {
  error: Unauthorized
}) {}

// A protected procedure; CurrentManager is satisfied by the middleware, not the handler.
class WhoApproves extends Rpc.make("WhoApproves", {
  success: Schema.String
}).middleware(Authenticated) {}

const AuthedRpc = RpcGroup.make(WhoApproves)

const AuthedLive = AuthedRpc.toLayer({
  WhoApproves: () => Effect.map(CurrentManager, (m) => m.id) // CurrentManager is in scope
})
```

Provide the server implementation with `Layer.succeed(Authenticated)(...)`. It receives the handler Effect and metadata including `headers` and the decoded `payload`. The last middleware attached wraps the earlier ones. `provides` removes requirements from handlers; `requires` adds requirements the middleware itself uses. Keep side effects inside the returned Effect: the server calls the handler function to build it before running middleware.

Use `RpcMiddleware.layerClient` for outgoing requests. `requiredForClient: true` adds a **type-level** requirement at client construction. A `clientError` in the middleware's type config adds local failures to the call, without putting them in the wire schema.

```ts
import { Effect, Layer } from "effect"

// Server-side implementation: a function that wraps the handler and provides the service.
const AuthedServer = Layer.succeed(Authenticated)(
  Authenticated.of((effect, options) =>
    Effect.provideService(effect, CurrentManager, {
      id: options.headers["x-manager-id"] ?? "unknown"
    })
  )
)
```

> **Warning:** The layer above shows only the wiring. It trusts a caller-supplied `x-manager-id` header and falls back to `"unknown"`, which is acceptable behind a test harness and nowhere else: any client can type any manager id.

### Client middleware attaches; only the server edge enforces

A client middleware (`RpcMiddleware.layerClient`) can attach a credential. It cannot enforce anything, because the peer may not be your client at all. Enforcement happens where the procedure is reachable:

1. **Extract** the credential from an allowed location — and still treat it as untrusted. Headers, connection ids, remote addresses, and forwarded fields are claims, not facts. Trust proxy-supplied identity only when the backend is unreachable except through that proxy.
2. **Verify** it cryptographically or resolve it against a session store; keep it `Redacted` until the verifier needs the bytes. Absent, malformed, expired, or revoked all fail with the *same* declared, non-revealing error.
3. **Provide** a decoded principal through `provides` — never the raw token.
4. **Authorize per procedure** against the concrete actor · action · tenant · resource, with a second declared error. A middleware annotation or a "this group is internal" comment is not an authorization check.

```ts
import { Context, Effect, Layer, Redacted, Schema } from "effect"
import { Headers } from "effect/http"
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc"

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {}
class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {}) {}

class CurrentManager extends Context.Service<CurrentManager, {
  readonly id: string
  readonly canApprove: boolean
}>()("app/CurrentManager") {}

class SessionVerifier extends Context.Service<SessionVerifier, {
  readonly verify: (
    token: Redacted.Redacted<string>
  ) => Effect.Effect<CurrentManager["Service"], Unauthorized>
}>()("app/SessionVerifier") {}

class Authenticated extends RpcMiddleware.Service<Authenticated, {
  provides: CurrentManager
}>()("app/Authenticated", {
  error: Unauthorized,
  requiredForClient: true // RpcClient.make requires the client layer in its context type
}) {}

// Server edge: verify, then provide. No credential, no handler.
export const AuthenticatedLive = Layer.effect(
  Authenticated,
  Effect.gen(function*() {
    const verifier = yield* SessionVerifier
    return Authenticated.of((effect, { headers }) =>
      Effect.gen(function*() {
        const header = headers["authorization"]
        if (header === undefined || !header.startsWith("Bearer ")) {
          return yield* new Unauthorized()
        }
        const manager = yield* verifier.verify(Redacted.make(header.slice("Bearer ".length)))
        return yield* Effect.provideService(effect, CurrentManager, manager)
      })
    )
  })
)

// Client side: attach only. The token comes from a service, not a mutable global.
class SessionToken extends Context.Service<SessionToken, Redacted.Redacted<string>>()(
  "app/SessionToken"
) {}

export const AuthenticatedClient = RpcMiddleware.layerClient(Authenticated, ({ next, request }) =>
  Effect.flatMap(SessionToken, (token) =>
    next({
      ...request,
      headers: Headers.set(request.headers, "authorization", `Bearer ${Redacted.value(token)}`)
    })))

export const Approvals = RpcGroup.make(
  Rpc.make("ApproveRaise", {
    payload: { raiseId: Schema.String },
    success: Schema.String,
    error: Forbidden
  })
).middleware(Authenticated)

export const ApprovalsLive = Approvals.toLayer({
  ApproveRaise: Effect.fn(function*({ raiseId }) {
    const manager = yield* CurrentManager
    if (!manager.canApprove) return yield* new Forbidden() // authorization, per procedure
    return `${manager.id} approved ${raiseId}`
  })
})
```

Probed through `RpcTest`: a valid manager token succeeds, a valid token without the permission fails with `Forbidden`, and an unknown token fails with `Unauthorized` before the handler runs. For per-call credentials on a shared client, prefer `RpcClient.withHeaders(effect, headers)` — it is fiber-scoped, so concurrent calls for different users cannot see each other's headers.

For browsers, the HTTP edge in front of the RPC route still needs a CORS allow-list and, with cookie authentication, a CSRF defense ([edge policy checklist](http-server#edge-policy-checklist)). CORS does not apply to WebSocket upgrades: validate `Origin` and authenticate during the upgrade, before any RPC message is accepted.

**Reach for it when** a concern spans many procedures and should both gate the call and hand the handler a derived service.

## RpcSchema

`effect/rpc/RpcSchema` — unstable

One request, zero or more nonempty `Chunk` messages, then one terminal `Exit`. `RpcSchema.Stream(item, error)` marks a streaming success; the server encodes **items**, not a serialized `Stream` object. A successful terminal exit carries `void`. A typed failure ends the stream, possibly after several chunks. To report a rejected row and continue, model it as a member of the item schema instead.

`Rpc.make(tag, { success: A, error: E, stream: true })` moves both schemas into `RpcSchema.Stream(A, E)` and sets the outer `errorSchema` to `Schema.Never`. The explicit form can also declare a separate procedure error. The final exit admits stream, procedure, and server middleware errors. `RpcSchema.isStreamSchema(rpc.successSchema)` tests the marker.

```ts
import { Effect, Schema, Stream } from "effect"
import { Rpc, RpcGroup, RpcTest } from "effect/rpc"

const Directory = RpcGroup.make(Rpc.make("Employees", {
  payload: { department: Schema.String },
  success: Schema.String,
  error: Schema.Literal("UnknownDepartment"),
  stream: true
}))

const DirectoryLive = Directory.toLayer({
  Employees: ({ department }) => department === "HR"
    ? Stream.make("E-1", "E-2", "E-3")
    : Stream.fail("UnknownDepartment" as const)
})

export const firstTwo = Effect.gen(function*() {
  const client = yield* RpcTest.makeClient(Directory)
  // No yield* on Employees: the call is already a Stream.
  return yield* client.Employees({ department: "HR" }).pipe(
    Stream.take(2),
    Stream.runCollect
  ) // ["E-1", "E-2"]
}).pipe(Effect.scoped, Effect.provide(DirectoryLive))
```

- **Handler:** return a `Stream` directly, or an **Effect that produces** a `Queue.Dequeue`, not a bare queue or an Effect of a Stream. The server drains the queue in a scope; `Cause.Done` means normal completion.
- **Caller:** consume the `Stream`, or pass `{ asQueue: true }` to acquire a scoped dequeue. Acquisition has error `never`; the dequeue carries call failures and `Cause.Done`. The client queue holds 16 **items** by default (`streamBufferSize` on the call). On ack-paced protocols, the client acknowledges a chunk when its values have entered the queue, not when your code finishes processing them. HTTP uses transport backpressure instead.

**Lifetime:** closing the consumer scope stops acknowledgements for dropped chunks and attempts cancellation. `RpcSchema.ClientAbort` marks server interruptions caused by an incoming `Interrupt`. If the request writer is interrupted, the local stream or queue ends with that interruption. A browser that vanishes may never send an interrupt, so bound long streams on the server too. Reconnecting does not replay missed items; resumption needs a cursor and retention policy. Work that must outlive the call belongs in a [workflow](../systems/workflows-durable-execution).

**Reach for it when** a procedure produces a sequence of values rather than a single result.

## RpcSerialization

`effect/rpc/RpcSerialization` — unstable

`RpcSerialization` describes how to encode and frame messages for HTTP, socket, and stdio protocols. Provide matching layers on both ends. The built-in [worker protocol](#rpcworker) and [test client](#rpctest) do not read this service.

**Mental model.** The contract decides what travels; serialization decides how it's encoded. Framed formats (NDJSON, SchemaBinary) can stream multiple messages over a long-lived connection; unframed JSON suits one-shot HTTP request/response.

Serialization is **schema-aware**: each `RpcSerialization` carries a `codecFor(schema)` that builds the codec for the payload, chunk, exit, and defect holes inside the protocol envelope. JSON formats return `Schema.toCodecJson`; `layerSchemaBinary` encodes those holes as bytes compiled from the RPC's own schemas. A custom serialization must therefore supply `codecFor` as well as framing.

- **layerJson** — Plain JSON. Unframed — best for one-request-per-HTTP-call.

- **layerNdjson** — Newline-delimited JSON. Framed; ideal for streaming and sockets. Its content type is `application/x-ndjson`; empty LF/CRLF lines and lines of only spaces or tabs are skipped, and any other malformed line fails with `NdjsonDecodeError` instead of being dropped. A transport that must keep reading past a bad line (the stdio servers do) passes `onDecodeError` to the parser's `makeUnsafe` and receives each bad frame's error while the valid frames still decode.

- **layerNdjsonWith({ maxBufferSize })** — Bounds each line and any incomplete tail in **decoded JavaScript string code units**, not wire bytes. The default is `16 * 1024 * 1024`; `"unbounded"` disables it. Exceeding the limit throws `MaxBufferSizeExceeded`. Apply a separate byte limit to HTTP bodies.

- **layerSchemaBinary({ maxFrameSize?, fingerprintPayloads? })** — Compact binary frames derived from the RPC schemas (see [SchemaBinary](../concurrency/streaming-channels#schemabinary)). Envelopes are fingerprinted; payload fingerprints are **off** by default so peers can evolve payload schemas compatibly. The parser defaults to a 16 MiB maximum per frame. Platform cluster layers (`NodeClusterSocket`, `NodeClusterHttp`, and their Bun/Deno equivalents) default to `serialization: "binary"`, with `serialization: "ndjson"` as the explicit alternative.

- **layerJsonRpc() / layerNdJsonRpc()** — JSON-RPC envelopes, unframed or newline-delimited respectively. String and numeric ids including `""` and `0` are echoed. By default these include Effect extensions: headers, trace context, discard flags, streamed chunks, control messages, and encoded causes. A batch can emit stream chunks before the final responses. `controlMessages: false` stops interpreting incoming `@effect/rpc/*` methods as controls; it does **not** switch off all extensions.

**Plain JSON-RPC 2.0 peers:** set `strict: true` (as MCP does). Design payloads that encode as objects or arrays; the serializer omits nullish `params` and does not validate your payload shape for you. Requests omit Effect metadata; discarded calls become notifications. No stream chunks or control messages are written. Failures use the first typed error with an integer `code` and string `message` (plus optional `data`), otherwise `-32603 Internal error`, without an Effect cause. Protocol defects use `id: null`; see [stdio](#rpcserver) for parse and invalid-request replies.

```ts
import { RpcSerialization } from "effect/rpc"

// JSON for a simple HTTP comp endpoint:
const wireJson = RpcSerialization.layerJson
// Binary for a chatty socket (e.g. streaming a payroll batch):
const wireBinary = RpcSerialization.layerSchemaBinary()
// Tighter frames when both peers always deploy the same schema definition:
const wireBinaryStrict = RpcSerialization.layerSchemaBinary({
  fingerprintPayloads: true,
  maxFrameSize: 4 * 1024 * 1024
})
// JSON-RPC 2.0 for cross-language interop:
const wireJsonRpc = RpcSerialization.layerJsonRpc({ strict: true })
```

> **Warning:** `layerSchemaBinary()` is the binary wire format; it compiles the codec for every payload, chunk, exit, and defect hole directly from the RPC group's own schemas, so it needs no runtime schema registry or format-specific dependency. Nothing negotiates the format, though: changing it is a two-sided deploy, and two binary formats (or a binary and a text format) are not wire-compatible with each other. A rolling upgrade across that boundary needs a format both versions speak — NDJSON, or a second endpoint — as the bridge. Rehearse it in staging: this handbook has not verified mixed-version NDJSON interoperability.

**Migration:** the request envelope gained a `discard` field, which changes the SchemaBinary envelope fingerprint. Upgrade every SchemaBinary peer (including cluster runners using `serialization: "binary"`) together; mixed versions do not share an envelope fingerprint. JSON-based serializations carry no fingerprint.

Use framing on byte streams such as TCP and stdio: a single read may contain half a message or several. Keep a finite bound on an unterminated frame (`maxBufferSize`, `maxFrameSize`).

**Reach for it when** you need to choose or change the on-the-wire encoding — for size, streaming framing, or interop.

## OpenRpc

`effect/rpc/OpenRpc` — unstable

Publishes an RPC group as an [OpenRPC](https://spec.open-rpc.org/) 1.3.2 document, the JSON-RPC counterpart of [`OpenApi.fromApi`](http-api#openapi). `OpenRpc.fromRpcGroup(group, { info, servers? })` reads only the contract: it needs no handlers, no server, and no transport, and it installs no `rpc.discover` method — serve or commit the returned value yourself. It describes the canonical JSON encoding, which is what `RpcSerialization.layerJsonRpc` / `layerNdJsonRpc` put on the wire.

**Key API shape.**

- **Methods** come from the final composed group: one per tag (after `prefix`), including the errors contributed by middleware. An object payload becomes `paramStructure: "by-name"` with one descriptor per field (required first); a tuple payload becomes `"by-position"`; a payload-less procedure has no params. A scalar payload, or a schema that cannot be lowered to Draft 7 JSON Schema, throws with the method name in the message — call it in a test so the failure lands in CI.
- **Schemas** are Draft 7, with identified schemas shared under `components.schemas`. Structured payloads also get `x-effect-params-schema`, the complete encoded payload schema for shapes descriptors cannot express. A void result or a stream's terminal completion is `{ type: "null" }`.
- **Errors**: a JSON-RPC error entry is derived only from error members with a literal `code` and `message` (the fields the JSON-RPC serializer sends); other errors are left out unless an `OpenRpc.Errors` annotation lists them, which replaces derivation.
- **Streams** carry `x-effect-stream` (item, chunk, error, and cause schemas plus the `@effect/rpc/Ack` and `@effect/rpc/Interrupt` control methods). It documents Effect's protocol; a generic OpenRPC client does not speak it.
- **Annotations**: `Summary`, `Description`, `Tags`, `Examples`, `Deprecated`, `ExternalDocs`, and `Errors` are `Context.Service` keys for `.annotate` on an `Rpc` or an `RpcGroup`; `OpenRpc.annotations({ ... })` builds a context of several for `annotateMerge`. Group values are defaults, a method's value replaces them (lists are not merged), and `false` or `[]` on a method deliberately overrides a group default. Field-level `title`, `description`, and `deprecated` schema annotations become descriptor metadata.
- **Types**: `OpenRPCSpec`, `OpenRPCMethod`, `OpenRPCContentDescriptor`, `OpenRPCError`, and the other `OpenRPC*` interfaces model the document, so post-processing stays typed.

```ts
import { Schema } from "effect"
import { OpenRpc, Rpc, RpcGroup } from "effect/rpc"

export const CompContract = RpcGroup.make(
  Rpc.make("GetComp", {
    payload: { employeeId: Schema.String },
    success: Schema.Struct({ employeeId: Schema.String, baseSalary: Schema.Finite }),
    // A literal code and message become the method's documented JSON-RPC error.
    error: Schema.Struct({ code: Schema.Literal(-32004), message: Schema.Literal("Employee not found") })
  }).annotate(OpenRpc.Summary, "Read one employee's compensation"),
  Rpc.make("StreamDepartment", {
    payload: { departmentId: Schema.String },
    success: Schema.Struct({ employeeId: Schema.String }),
    stream: true // documented with x-effect-stream; the result descriptor is null
  })
).annotate(OpenRpc.Tags, [{ name: "comp" }]) // a group default every method inherits

export const document = OpenRpc.fromRpcGroup(CompContract, {
  info: { title: "Comp RPC", version: "1.0.0" },
  servers: [{ name: "production", url: "https://comp.acme.internal/rpc" }]
})
// document.methods[0].errors => [{ code: -32004, message: "Employee not found" }]
```

Generation is best-effort in the same way as OpenAPI: custom predicates and approximated constraints are documented loosely, and Effect decoding stays the authority. Assert the facts a consumer relies on — method names, parameter structure, required params, error codes — rather than snapshotting the document.

**Reach for it when** non-Effect peers call the group over JSON-RPC and need a machine-readable contract for discovery, client generation, or review.

## RpcMessage

`effect/rpc/RpcMessage` — unstable

The protocol envelope types — messages that flow between client and server once payloads are wrapped for transport. Client-to-server: `Request`, `Ack`, `Interrupt`, `Eof`, `Ping`. Server-to-client: response exits, stream chunks, defects, `Pong`. Also defines branded `RequestId`.

`Ack` paces a chunk and `Interrupt` cancels a request. `Eof` ends **client input**, not one response stream: the server can still finish pending requests. Each stream ends with its own `Exit`. An encoded request id is a string or number; `RpcMessage.RequestId` brands it without conversion.

The encoded protocol also admits server-originated requests. `isNotification` means no reply, unlike an Effect `discard` request. Check `supportsNotifications`: unframed HTTP drops server notifications. The ordinary derived `RpcClient.make` does not dispatch incoming `Request` messages to handlers; for a subscription through that client, use a streaming procedure.

A response `Exit`'s encoded `Interrupt` cause carries `fiberId: number | null | undefined` — a serializer or custom protocol that round-trips an interrupted exit must accept a `null` fiber id, not just a number.

Key APIs: Request, Ack, Interrupt, Eof, Ping, ResponseChunk, ResponseExit, RequestId

**Reach for it when** implementing a bespoke `Protocol` or reasoning about acks, interrupts, and stream framing at the wire level.

## RpcWorker

`effect/rpc/RpcWorker` — unstable

Glue for running an RPC group over a Worker. Pair `RpcClient.layerProtocolWorker` on the main thread with `RpcServer.layerProtocolWorkerRunner` inside the worker to make a typed group drive a typed worker pool — same contract as HTTP, different pipe.

**Mental model.** Instead of HTTP, messages travel via `postMessage` (with transferables for zero-copy buffers). `RpcWorker` adds the `InitialMessage` service — one schema-encoded value the client hands the worker on startup (config, connection string) before normal requests flow.

```ts
import { Effect, Schema } from "effect"
import { RpcWorker } from "effect/rpc"

// Client side: provide a one-shot initial message to every spawned worker.
const initLayer = RpcWorker.layerInitialMessage(
  Schema.Struct({ hrisUrl: Schema.String }),
  Effect.succeed({ hrisUrl: "postgres://localhost/hris" })
)

// Worker side: read and decode that initial message before serving requests.
const readInit = RpcWorker.initialMessage(
  Schema.Struct({ hrisUrl: Schema.String })
)
```

**No `RpcSerialization` layer.** `RpcClient.layerProtocolWorker` needs `WorkerPlatform | Spawner`, and `RpcServer.layerProtocolWorkerRunner` needs `WorkerRunnerPlatform`; both layers can fail with `WorkerError`. They use `Schema.toCodecJson` for the schema fields and pass the envelope to the worker adapter, not through `JSON.stringify` or SchemaBinary. For thread workers, use [transferables](platform-runtime-hosts#transferable) to move ownership or [shared memory](platform-runtime-hosts#sharedmemory) to keep a live view on both sides.

Supply `initLayer` **to the client protocol layer**. `layerInitialMessage` converts encoding failure to a defect. `readInit` needs the server `Protocol` and any decoding services. Bad input fails with `Schema.SchemaError`; a protocol returning `None` gives `NoSuchElementError`. The worker runner instead waits for the first message tagged `InitialMessage`, so a missing sender can leave initialization waiting indefinitely.

**Reach for it when** you want a typed RPC contract to drive a Worker pool, not a network service.

## RpcTest

`effect/rpc/RpcTest` — unstable

In-memory harness that wires a derived client straight to handlers — no transport, no serializer, no HTTP server. `RpcTest.makeClient(group)` connects client and server through the no-serialization path; requests, responses, stream chunks, acks, interrupts, headers, and middleware all flow through the real machinery without bytes on a wire.

Provide the handler layer, server middleware and required client middleware inside a scope. The test client's methods do not add `RpcClientError`. A test can prove that the handler returns the expected domain value without proving the value can be encoded.

```ts
import { BigDecimal, Effect } from "effect"
import { RpcTest } from "effect/rpc"

const test = Effect.gen(function*() {
  // Client talks straight to CompLive handlers — no network involved.
  const client = yield* RpcTest.makeClient(CompRpc)

  const raised = yield* client.ProposeRaise({
    employeeId: "E-1",
    amount: BigDecimal.fromBigInt(12000n)
  })
  // assert BigDecimal.equals(raised.baseSalary, BigDecimal.fromBigInt(192000n))

  const missing = yield* client.GetComp({ employeeId: "E-999" }).pipe(Effect.flip)
  // missing is a typed EmployeeNotFound, exactly as a real client would see
}).pipe(Effect.scoped, Effect.provide(CompLive))
```

`RpcTest.makeClient(group, { disableFatalDefects: true })` mirrors the server option, so a handler defect fails only its own request instead of every pending call on the test client. `spanPrefix` and `spanAttributes` apply to both the in-memory client and server spans (probed: `spanPrefix: "Test"` names both `Test.Drain`), so a tracing assertion can tell test calls apart, and a procedure annotated with `Rpc.TracingEnabled` behaves as it would in production.

**What it proves, and what it does not.** `RpcTest.makeClient` runs the real request machinery — handlers, middleware, typed exits, stream chunks, acks, interruption — and the client still validates each payload against the procedure's schema when it builds the request. It skips serialization and transport entirely, so it proves nothing about the encoded form, framing, a serializer mismatch, version skew, frame limits, or what a disconnect does. Cover those in a second ring with a real serializer and listener (an `RpcServer.layerHttp` route on port `0`, see [HTTP Server](http-server#own-the-listener-acquire-late-bind-port-0-prove-release)), and add hostile protocol cases that a typed client can never produce: a frame split across chunks, several frames in one chunk, an unknown tag, an oversized or never-terminated frame, deeply nested JSON, and prototype-pollution-shaped keys (`__proto__`, `constructor`).

**Reach for it when** you want fast, deterministic tests of a whole group's behaviour without standing up a server.

## Utils

`effect/rpc/Utils` — unstable

Plumbing for transport authors. `withRun` and `withRunClient` build protocol services that expose a stable `send`/`write` handle before the receive loop starts, buffering early messages (with their `Context`) and replaying them once `run` installs the real receiver. The built-in HTTP/socket/worker protocols are built with these.

**Reach for it when** writing a custom `RpcClient.Protocol`/`RpcServer.Protocol` and needing correct buffering during connection setup — otherwise never call it directly.

> **Tip:** For HTTP, pair `RpcServer.layerHttp({ group, path, protocol: "http" })` with `RpcClient.layerProtocolHttp({ url })` and the same serializer. Omitting `protocol` selects WebSocket on the server; pair that with `RpcClient.layerProtocolSocket()` and a WebSocket `Socket` instead.
