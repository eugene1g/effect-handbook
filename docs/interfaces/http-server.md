# HTTP Server

**Mental shift:** a router is a Layer, a handler is an Effect, and middleware is a function from one app-effect to another. Build routes as Layers, merge them, serve with a platform-specific server Layer. Most production apps use the separate [HttpApi topic](http-api); this layer is right for webhooks, health checks, file exports, and anything without a schema contract.

## FindMyWay

`effect/http/FindMyWay` — unstable

The mutable radix-tree engine under `HttpRouter`. `make<A>()` creates a router; `on(methods, path, handler)` and `all(path, handler)` register values; `find(method, url)` returns the handler plus decoded path and search parameters, while `has` only tests a route. Options control trailing/duplicate slash handling, case sensitivity, and maximum parameter length; `useSemicolonDelimiter` (default `true`) ends the path at the first `;`, and `decodeStaticPath` (default `true`) percent-decodes the whole path before matching.

The defaults normalize: `/Employees//42/` reaches `/employees/:id`, and so does `/%65mployees/42`. When a proxy or gateway authorizes by path prefix, that normalization can route a request the proxy saw as a different path. `FindMyWay.strictConfig` turns it all off (case-sensitive, no trailing- or duplicate-slash folding, `;` as an ordinary character, static text matched as received); spread it to override single fields, and pass it as `HttpRouter.serve(app, { routerConfig: FindMyWay.strictConfig })`. Parameter values are still decoded, so a rule like "block `/files/secret`" can still be reached as `/files/%73ecret` through a `/files/:name` route — enforce such rules on decoded values.

```ts
import { FindMyWay } from "effect/http"

const router = FindMyWay.make<string>({ ignoreTrailingSlash: true })
router.on("GET", "/employees/:id", "getEmployee")

const match = router.find("GET", "/employees/e-42?include=manager")
// { handler: "getEmployee", params: { id: "e-42" },
//   searchParams: { include: "manager" } }
```

Use it when implementing a router adapter or a specialized dispatch table. Application routes should normally use `HttpRouter` or `HttpApi` so handlers, services, and schemas remain integrated.

## HttpEffect

`effect/http/HttpEffect` — unstable

The adapter boundary between an Effect HTTP application and a host. `toWebHandler(app)` produces a Web `(Request) => Promise<Response>` handler; `toWebHandlerLayer(layer)` builds the dependency Layer **immediately** when the handler is created and returns `{ handler, ready, dispose }`. A request that arrives mid-build waits for it; if the build fails, every request rejects with the build error instead of surfacing an unhandled rejection. `ready()` returns a promise that resolves once the handler is installed and rejects with the build error, so a host can await initialization (and fail its startup) before it accepts traffic; `toWebHandlerLayerWith` and `HttpRouter.toWebHandler` return the same `ready`. Eager construction moves cold-start cost to module load and makes a misconfigured deployment fail its first health check rather than its first user. `fromWebHandler` adapts an existing Web handler back into the current Effect request. The lower-level `toHandled` owns request scopes, applies middleware and pre-response hooks (including hooks registered by a middleware that answers without running the app, as `HttpMiddleware.rateLimit` does for a rejected request), and converts failures into responses — on a handler failure, the request `Scope` still closes with the original cause, so a scope finalizer or middleware can tell a failed request from a successful one even after it's been turned into a response.

```ts
import { Effect } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"

const app = Effect.gen(function*() {
  const request = yield* HttpServerRequest.HttpServerRequest
  return HttpServerResponse.text(`${request.method} ${request.url}`)
})

export const handler = HttpEffect.toWebHandler(app)
```

For a layer-backed handler, retain the returned `dispose` function and await it during test/process teardown; calling it again returns the same promise. Pre-response handlers and `HttpMiddleware.withLoggerDisabled` apply to exactly one server request, and `HttpEffect.appendPreResponseHandlerUnsafe` takes the fiber context rather than the request. Advanced streaming adapters use `scopeTransferToStream` so a request scope remains alive until the response body finishes: the scope then closes with the body stream's exit, but only once *both* the body has ended and the request has finished, including middleware and tracing, so request finalizers never run before a middleware or span that still uses request resources. `scopeDisableClose` turns off only the close at the end of the request; whoever disabled it must close the scope on every path. Misuse can leak resources, so high-level server code should let the supplied host adapter manage both.

**The app runs uninterruptibly unless it opts in.** `toHandled`, and therefore `toWebHandler`, `HttpServer.serve`, and the Node, Bun, and Deno adapters, run the app, its middleware, and the response send in an uninterruptible region. A client disconnect, an aborted `request.signal`, or a server shutdown requests interruption immediately, but it takes effect only once the app has produced its response — unless the app makes itself interruptible. `HttpRouter` routes (and therefore every `HttpApi` handler) are interruptible unless added with `uninterruptible: true`; a bare app passed to `HttpEffect.toWebHandler` or `HttpServer.serve` needs `Effect.interruptible(app)`.

Aborting after headers have returned interrupts the transferred response-body scope, even if nobody keeps pulling the body, so its resources are released; request abort listeners are removed when the request fiber ends. This is cancellation, not rollback of work already committed.

## HttpIncomingMessage

`effect/http/HttpIncomingMessage` — unstable

The shared body/headers model implemented by server requests and client responses: `headers`, optional `remoteAddress`, and effectful `json`, `text`, `urlParamsBody`, `arrayBuffer`, and byte `stream` accessors. `schemaBodyJson`, `schemaBodyUrlParams`, and `schemaHeaders` decode either side through `Schema`; the underlying body error is unioned with `SchemaError`.

`HttpIncomingMessage.MaxBodySize` is the fiber-scoped limit for collected bodies. `inspect` renders an incoming message without exposing sensitive headers. Prefer the more specific `HttpServerRequest` and `HttpClientResponse` helpers in ordinary handlers; use this interface for code that intentionally accepts either.

## HttpPlatform

`effect/http/HttpPlatform` — unstable

The host service behind local-file/Web-File responses and compression. Node, Bun, Deno, and Web layers implement `platform`, `fileResponse`, `fileWebResponse`, and a compressor supporting `gzip`, `deflate`, `br`, and optionally `zstd`. Most application code calls `HttpServerResponse.file` or `HttpMiddleware.compression` rather than this service directly.

A file response's `Content-Type` is, in order: the `contentType` option or an explicit `content-type` header, then a non-empty `File.type` (Web files), then a type inferred from the file extension — a `.csv` file with no explicit content type answers `text/csv` on the core and Node layers. `HttpServerResponse.file` has no `contentLength` option; the length always comes from the file and the requested range.

```ts
import { HttpMiddleware } from "effect/http"

const compressLargeResponses = HttpMiddleware.compression({
  algorithms: ["br", "gzip"],
  minSize: 2_048
})
```

Compression negotiates `Accept-Encoding`, adds `Vary`, and skips statuses/bodies that must not be transformed, already encoded responses, `Cache-Control: no-transform`, and small or non-compressible payloads. It preserves the response `Content-Type` for file, raw, stream, and byte-array bodies — including a header you set after constructing the body. Do not enable both Effect and Deno automatic compression. Opt secret-plus-attacker-controlled responses out because compressed length can leak information (BREACH-style attacks).

## HttpStaticServer

`effect/http/HttpStaticServer` — unstable

A safe static-file application built over `FileSystem`, `Path`, and `HttpPlatform`. `make({ root, index?, spa?, cacheControl?, mimeTypes? })` returns an HTTP app; `layer({ ..., prefix? })` mounts GET routes in `HttpRouter`. It confines paths below the configured root, resolves directory indexes, derives MIME types, supports byte ranges and 206/416 responses, and handles conditional requests: `If-Match` / `If-Unmodified-Since` failures answer `412` before cache validation and ranges, ETag/last-modified matches answer `304` (keeping `Content-Location`, `Date`, `Expires`, and `Vary`; `If-None-Match` is parsed as a list of quoted entity tags, so a tag that itself contains a comma still matches), and HTTP dates are read as UTC. A directory URL without a trailing slash is redirected with `301` to the slash form (query and router prefix preserved), so clients that do not follow redirects must request the canonical URL.

```ts
import { HttpStaticServer } from "effect/http"

const Assets = HttpStaticServer.layer({
  root: "./public",
  prefix: "/assets",
  cacheControl: "public, max-age=3600"
})
```

A `Range` header is honored only on `GET` and only for a single `bytes=` range (open-ended `bytes=500-` and suffix `bytes=-500` forms included). A malformed or multi-range header falls back to the full `200` response; a start at or beyond the file size gets `416` with `Content-Range: bytes */<size>`; and offsets are parsed as exact integers, so ranges stay correct past `Number.MAX_SAFE_INTEGER`.

Set `spa: true` for eligible navigation requests to fall back to the index; it does not indiscriminately rewrite every missing asset. Provide the host aggregate/HTTP platform layers at the application edge.

## HttpTraceContext

`effect/http/HttpTraceContext` — unstable

HTTP trace propagation interop. `toHeaders(span)` emits W3C `traceparent` and compact B3. `fromHeaders(headers)` safely tries W3C, compact B3, then multi-header B3 and returns `Option<Tracer.ExternalSpan>`; `w3c`, `b3`, and `xb3` are individual decoders.

Parsing is strict: trace and span IDs must be lowercase hex in `traceparent`, `b3`, and `X-B3-*`, and `traceparent` flags must be two lowercase hex digits; anything else returns `Option.none()` (probed: an uppercase `traceparent` starts a new trace instead of continuing it). Effect's normal HTTP client/server tracing already uses these helpers. Reach for them only when injecting context into, or extracting it from, a non-Effect HTTP library.

W3C baggage — key/value context such as a tenant or feature flag that travels with a trace — is opt-in and separate from the span. `HttpTraceContext.CurrentBaggage` is a `Context.Reference` holding a `ReadonlyMap<string, { value, properties? }>` (empty by default, so reading it adds no requirement). `HttpMiddleware.baggage` sets it from the request's `baggage` header and leaves it alone when the header is absent; [`HttpClient.withBaggage`](http-client#tracing-span-names-and-baggage) forwards it. `baggageFromHeader` / `baggageToHeader` convert by hand: decoding skips malformed members, percent-decodes values (invalid UTF-8 becomes U+FFFD), and keeps the last value of a duplicate key. Baggage is whatever the caller sent: never use it for authorization, and validate anything you act on.

```ts
import { Effect } from "effect"
import { HttpMiddleware, HttpServerResponse, HttpTraceContext } from "effect/http"

export const whoIsCalling = Effect.gen(function*() {
  const baggage = yield* HttpTraceContext.CurrentBaggage
  return HttpServerResponse.text(baggage.get("tenant")?.value ?? "unknown") // a label, not an identity
}).pipe(HttpMiddleware.baggage)
```

## MultipartParser

`effect/http/MultipartParser` — unstable

The callback-driven incremental `multipart/form-data` parser used by platform adapters. `make(config)` returns `{ write(chunk), end() }`; callbacks receive field values, file chunks (ending with `null`), completion, or structured errors. Limits cover parts, total bytes, per-part bytes, and field bytes. Helpers include `defaultIsFile` and charset-aware `decodeField`.

Errors distinguish invalid boundaries/dispositions, malformed headers, a reached limit, and an unexpected end. Exceeding the part-count, part-size, or field-size limit stops parsing and terminates every active file callback with failure; an unexpected end-of-body also terminates active files instead of leaving consumers hung. High-level applications should use `Multipart` and `HttpServerRequest`; `MultipartParser`, plus its public `HeadersParser` and `Search` submodules, is for host adapters and custom streaming sinks.

## HttpRouter

`effect/http/HttpRouter` — unstable

Request router expressed as Layers. `HttpRouter.add(method, path, handler)` produces a Layer for one route; `HttpRouter.addAll([...])` contributes many. Merge them like any other Layers and pass to `HttpRouter.serve` (real server) or `HttpRouter.toWebHandler` (Fetch-style handler for serverless). Path params, prefixes, CORS, and middleware all compose at this level.

**Mental model.** Each route is a Layer that registers itself on an `HttpRouter`. Route dependencies flow through Layer composition — no global app object; the router *is* the wiring.

The method is `"*"` or one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, and `QUERY` — the safe, idempotent HTTP method that carries its query in the request body (read it with `request.json` or a schema body decoder, as for `POST`). `HttpRouter.route` accepts any `HttpMethod`.

`HttpRouter.addAll(routes, { prefix: "/internal" })` mounts a batch under a prefix. Inside a prefixed route `request.url` has the prefix removed (`request.originalUrl` keeps it), and `router.prefixed("/v1").prefixed("/comp")` nests outer-first, serving `/v1/comp/...`.

Prefix removal counts matched URL segments, including parameterized prefixes, rather than slicing by the pattern's character length. Slash normalization preserves the query string. Prefer `HttpRouter.params` and `ParsedSearchParams` over reparsing `request.url` with assumptions about the original mount path.

For typed route middleware, `HttpRouter.middleware` tracks services it provides, errors it handles, errors it may add, and requirements that remain. Its `.layer` supplies both provided request services and handlers for the declared `handles` errors. Global middleware errors remain visible in the error channel returned by `HttpRouter.toHttpEffect`; they are not silently erased.

`HttpRouter.toHttpEffect(appLayer)` turns a route Layer into one app-effect with its **own** router, which also stands in for `HttpRouter.layer` inside that app. Mount it under a route of an outer app (for example `router.add("*", "/admin/*", guard(adminApp))`) and its routes and middleware are reachable only through that mount, even when it is built inside `serve` or `toWebHandler`; its router reads `RouterConfig` from where `toHttpEffect` runs, not from the outer server's `routerConfig`.

**Migration:** sub-app routes used to register on the outer server's router as a side effect, so they also answered without passing the guard of the route that mounts them; that leak is gone, so register any route that must be reachable directly on the outer app. `HttpRouter.serve` likewise always builds its own router instead of reusing an `HttpRouter.layer` built outside it, and its `routerConfig` option now always applies.

A wildcard route `/files/*` also serves the bare prefix `/files`, unless `/files` has its own route, which takes precedence whatever the registration order. Path parameters are recorded as sent in server spans and logs; mark secret ones with `redactedParams` — `HttpRouter.add("GET", "/hooks/:id/:secret", handler, { redactedParams: ["secret"] })` (`"*"` names the wildcard) — and `HttpMiddleware.tracer` and `logger` record `/hooks/123/REDACTED` instead. Requests that never match the route (404s, CORS preflights answered by global middleware) and the `request` on errors the handler raises keep the path as sent.

> **Warning:** **Every entrypoint builds its own router in a forked layer memo map.** `HttpRouter.serve(appLayer)` always builds a *new* `HttpRouter`, even when `HttpRouter.layer` was already built outside it, so a route registered on a router built outside `serve` — for example a route layer provided to `serve`'s result instead of passed in its argument — is never mounted (probed: `404`). Inside `appLayer`, `HttpRouter.layer` resolves to the server's own router, so a route layer that provides `HttpRouter.layer` itself is still served. Pass routes in the argument of `serve` (as in the example below). The same rule governs every entrypoint — `serve`, `toWebHandler`, `toHttpEffect` — so **layers first built inside one entrypoint are private to it**: a stateful service built there is not shared with a sibling entrypoint or the surrounding application, and building the same service inside two entrypoints can construct it twice depending on build order. Provide services that must be shared outside an entrypoint higher up, outside `serve`'s argument, so every entrypoint's forked memo map reuses the already-built instance instead of rebuilding it. This also governs composing RPC over HTTP: put the RPC protocol and its handler layer in the app passed to `serve`, for example `HttpRouter.serve(RpcLayer.pipe(Layer.provideMerge(RpcServer.layerProtocolHttp({ path: "/rpc" }))))`, not behind a separately-provided router.

```ts
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { createServer } from "node:http"

// A handler is just an Effect that yields an HttpServerResponse.
const HealthRoute = HttpRouter.add(
  "GET",
  "/health",
  Effect.succeed(HttpServerResponse.text("comp-service ok"))
)

// Handlers can be functions of the request, and can require services.
const PayrollWebhookRoute = HttpRouter.add(
  "POST",
  "/webhooks/payroll",
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const body = yield* request.text
    return HttpServerResponse.text(body)
  })
)

// Path params come from HttpRouter.params.
const EmployeeRoute = HttpRouter.add(
  "GET",
  "/employees/:id",
  Effect.gen(function*() {
    const { id } = yield* HttpRouter.params
    return yield* HttpServerResponse.json({ id })
  })
)

// Merge routes, add CORS, and serve. serve() returns a Layer you launch.
const AllRoutes = Layer.mergeAll(
  HealthRoute,
  PayrollWebhookRoute,
  EmployeeRoute,
  HttpRouter.cors()
)

const ServerLayer = HttpRouter.serve(AllRoutes).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 }))
)

Layer.launch(ServerLayer).pipe(NodeRuntime.runMain)
```

> **Note:** **Serverless, same routes.** Swap to `HttpRouter.toWebHandler(AllRoutes.pipe(Layer.provide(HttpServer.layerServices)))` for `{ handler, ready, dispose }` — a `(Request) => Promise<Response>` for Cloudflare Workers, Vercel, Deno, or tests, plus `ready()` to await the layer build before taking traffic. Route definitions unchanged.

**Reach for it when** you want hand-rolled routes — webhooks, health endpoints, file exports — without a full schema-described API.

## HttpServer

`effect/http/HttpServer` — unstable

Abstract server service plus the functions that run an HTTP app. `HttpServer.serve(handler)` binds an app-effect to the bound socket; `HttpServer.logAddress`/`withLogAddress` log the listen address; `HttpServer.layerServices` supplies platform-neutral services to a handler. Provide a concrete server Layer — `NodeHttpServer.layer(createServer, { port })` or the Bun equivalent.

The service's `address` field is a [`NetAddress.SocketAddress`](platform-runtime-hosts#netaddress) — an `InetAddress` (IP plus port) or a `UnixPathAddress`, replacing the old `TcpAddress | UnixAddress` pair. Narrow it with `NetAddress.isInetAddress` before reading `port`, or render it with `HttpServer.formatAddress(address)`. `NodeHttpServer.layerTest` binds port `0` and supplies an `HttpClient` already prefixed with the assigned address. On Bun and Deno, a listen address that cannot be converted fails the Layer with `ServeError`. On Node, Bun, and Deno, a request that arrives while the listener is bound but no app is being served yet is answered `503 Service Unavailable` with `Cache-Control: no-store` and an advisory `Retry-After: 1`, rather than being left hanging (Node) or answered with a `404` a cache or health check could mistake for a missing route.

The Node, Bun, and Deno servers take `websocket: { highWaterMark }`, the bytes of inbound WebSocket messages that may wait for a reader pull. Node pauses the connection at that mark (64 KiB by default). Bun and Deno cannot pause a server WebSocket and buffer **without limit** by default; with a `highWaterMark`, an overflow closes the socket with code `1008` (messages already queued stay readable), so a client flooding a slow handler is disconnected instead of growing server memory. Set it, together with a per-message size limit, on any directly exposed Bun or Deno server.

### Request work stays in the request fiber

Every request runs in a fiber the server owns, inside a request `Scope`. When the client goes away before the response has finished, the host adapter interrupts that fiber (Node marks the interrupt as a client abort; for a request that had not started responding, the logger records `499`), so finalizers run and downstream calls are cancelled. The interrupt lands only where the handler is interruptible: `HttpRouter` routes and `HttpApi` handlers are by default, while a bare app given to `HttpServer.serve` runs uninterruptibly until it has produced its response unless wrapped in `Effect.interruptible` (see [HttpEffect](#httpeffect); probed with `toWebHandler`: the plain app ran to completion and answered `200`, the interruptible one stopped and answered `499`). The guarantee also holds only while the work is *in* the fiber:

| Escape | What is lost |
| --- | --- |
| `Effect.runPromise(...)` or a second runtime inside a handler | the inner run has no parent; a disconnect cannot reach it |
| `Effect.forkDetach`, or a fork into a longer-lived scope | the work outlives the request on purpose — fine for a durable hand-off, a leak otherwise |
| `await`-ing a promise that ignores the `AbortSignal` passed by `Effect.tryPromise` | the fiber is interrupted but the I/O keeps running |

A streaming response keeps the request `Scope` open until the body ends, which is also what makes disconnect cancellation *provable*: a completed response, or an Effect you interrupt by hand, says nothing about sockets. The proof needs the response to be open when the client leaves.

```ts
import { NodeHttpServer } from "@effect/platform-node"
import { Deferred, Effect, Exit, Layer, Schedule, Stream } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import { NetAddress } from "effect/net"
import * as Http from "node:http"

export const disconnectInterruptsTheHandler = Effect.gen(function*() {
  const acquired = yield* Deferred.make<void>()
  const released = yield* Deferred.make<"completed" | "interrupted" | "failed">()

  const PayrollExport = HttpRouter.add(
    "GET",
    "/payroll/export",
    Effect.gen(function*() {
      // Request-scoped finalizer: records HOW the request ended.
      yield* Effect.addFinalizer((exit) =>
        Deferred.succeed(
          released,
          Exit.isSuccess(exit) ? "completed" : Exit.hasInterrupts(exit) ? "interrupted" : "failed"
        )
      )
      yield* Deferred.succeed(acquired, undefined)
      const rows = Stream.fromSchedule(Schedule.spaced("20 millis")).pipe(
        Stream.map((n) => new TextEncoder().encode(`row ${n}\n`))
      )
      return HttpServerResponse.stream(rows) // never ends on its own
    })
  )

  const ServerLive = HttpRouter.serve(PayrollExport, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layer(Http.createServer, { port: 0, host: "127.0.0.1" }))
  )

  return yield* Effect.gen(function*() {
    const { address } = yield* HttpServer.HttpServer
    if (!NetAddress.isInetAddress(address)) return yield* Effect.die("expected a TCP listener")

    // A raw client: read the first chunk, then drop the connection.
    const request = Http.get({ host: "127.0.0.1", port: address.port, path: "/payroll/export" }, (response) => {
      response.once("data", () => request.destroy())
    })
    request.on("error", () => {})

    yield* Deferred.await(acquired)
    return yield* Deferred.await(released) // "interrupted"
  }).pipe(Effect.provide(ServerLive))
})
```

Run the normal-completion case as a separate test (a finite stream, a client that reads to the end) and assert the inverse: `"completed"`, one acquisition, one release. For the same guarantee across a non-Effect host, see the [request-cancellation recipe](../recipes/request-cancellation-through-a-host).

### Own the listener: acquire late, bind port 0, prove release

- **Allocate during Layer acquisition, never at module evaluation.** A module-level `createServer()`, `Ref`, or counter is shared by every build of the Layer, so two tests (or two tenants) silently share state. Pass the *constructor* (`NodeHttpServer.layer(createServer, options)`), and create mutable state inside `Layer.effect`.
- **Let the OS pick the port in tests** (listen on `0`, then take the real port from `HttpServer.address`), because a hard-coded port breaks as soon as test files run in parallel.
- **Prove release at the OS level.** Build the server Layer into a `Scope` you hold, show that binding a plain `node:net` server to the same host and port fails with `EADDRINUSE`, close the `Scope`, and show that the same bind now succeeds. A finalizer flag, or a bind to a *different* ephemeral port, is not evidence that the listener is gone.
- **A constructor that returns a live server and requires `Scope` must not close that `Scope` itself** — the caller owns the lifetime.
- **Shutdown is graceful by default on Node, Bun, and Deno.** Closing the serve scope stops accepting connections and gives in-flight requests up to `gracefulShutdownTimeout` (20 seconds unless set) to finish; a request still running after that is interrupted and answered with `503` (probed on Node). An uninterruptible handler is not cut short: shutdown waits for it to finish even after the timeout. On Node, connected WebSockets are sent a `1001` (Going Away) close frame as soon as shutdown starts, other upgraded connections are ended, and any still open when the timeout expires are destroyed; Bun likewise force-closes the connections left at the timeout, so an unread request body cannot hold shutdown open. `disablePreemptiveShutdown: true` removes the grace period, and on Node then destroys upgraded connections right after closing them, so a close frame may not reach the peer — prefer a short timeout when clients need it. Size your orchestrator's termination grace period above the timeout, and see [owning lifetimes, startup, readiness, and shutdown](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown) and the [graceful entrypoint recipe](../recipes/graceful-entrypoint-and-shutdown).

`NodeHttpServer.make` / `layer` / `layerConfig` also accept `Http2.createServer` and `Http2.createSecureServer` (including `allowHTTP1`): HTTP/2 requests hide pseudo-headers, `toURL` uses `:scheme` and `:authority`, and connection-specific response headers are dropped. `NodeHttpServerRequest.toIncomingMessage` / `toServerResponse` then return a union of the HTTP/1 and HTTP/2 objects, so narrow before using HTTP/1-only members. Request headers are converted to `Headers`, so `Headers.CurrentRedactedNames` applies when they are logged.

**Reach for it when** wiring the actual listener, choosing a port, or swapping Node vs Bun by replacing one Layer.

## HttpServerRequest

`effect/http/HttpServerRequest` — unstable

Incoming request available as a service inside any handler (`yield* HttpServerRequest.HttpServerRequest`). Exposes URL, method, headers, cookies, and body — plus `schema*` helpers that decode parts through a Schema, failing into the error channel on bad input.

**Mental model.** `schemaBodyJson`, `schemaHeaders`, `schemaCookies`, `schemaSearchParams`, `schemaBodyForm`, and `schemaBodyUrlParams` each take a Schema and return typed data — the same philosophy as client response decoders, pointed inward.

```ts
import { Effect, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

const RaiseRequest = Schema.Struct({
  employeeId: Schema.Int.check(Schema.isGreaterThan(0)),
  newBaseSalary: Schema.Finite
})

const RaiseRoute = HttpRouter.add(
  "POST",
  "/raises",
  Effect.gen(function*() {
    // Decode + validate the JSON body. Bad input -> typed SchemaError.
    // schemaBodyJson reads the request from context; it is not curried over it.
    const raise = yield* HttpServerRequest.schemaBodyJson(RaiseRequest)
    return yield* HttpServerResponse.json({ recorded: raise.employeeId }, { status: 201 })
  })
)
```

`request.stream` of a request without a body is an empty stream rather than a failure, on the core request and on Node, Bun, and Deno alike, so a streaming handler needs no special case for a bodyless `POST`. Buffered reads (`text`, `json`, `arrayBuffer`, `urlParamsBody`) honor [`HttpIncomingMessage.MaxBodySize`](#edge-policy-checklist) on every adapter, including requests built with `HttpServerRequest.fromClientRequest`.

Connection details: `remoteAddress` (replaced by trusted proxy middleware), `peerAddress` (always the transport peer), and `protocol` (`"http" | "https" | undefined`, set by trusted proxy middleware and read by `toURL`). `request.upgrade` takes over the raw connection, and `request.upgradeWith({ headers })` does the same while adding headers to the `101` response (WebSocket upgrades fail when headers are given); custom `HttpServerRequest` implementations must provide both.

**Reach for it when** a handler needs the body, headers, query string, or cookies validated rather than stringly-typed.

## HttpServerResponse

`effect/http/HttpServerResponse` — unstable

Response builder. Constructors: `text`, `json`, `html`/`htmlStream`, `uint8Array`, `stream`, `file`/`fileWeb`, `redirect`, `empty`, `raw`. Pipeable modifiers: `setStatus`, `setHeader(s)`, cookie family. `schemaJson(schema)` encodes a domain value through a Schema into a JSON response — the symmetric partner of the request decoders. `fromWeb(response)` adapts a Web `Response` (for example from a proxied `fetch`), exposing its body as an Effect stream that request finalizers wait for; `fromWeb(response, { raw: true })` hands the original `ReadableStream` to the runtime instead, so the response's reader owns its cancellation and the request scope may close before the body is read. Either way `content-length` is kept, so drop it from a copy when `fetch` already decompressed the body.

**Mental model.** An immutable value assembled with pipes, just like a client request.

`HttpServerResponse.toWeb` — and the Bun and Deno adapters — send no body for statuses `204`, `205`, and `304`, or when asked for a bodyless (`HEAD`) response, even if one was constructed; a raw `ReadableStream` body is cancelled instead of leaking. `HttpServerResponse.omitsBody(response)` exposes the same predicate to custom adapters. Dropping the body of a raw Web `Response` keeps that `Response`'s headers and `Set-Cookie` values; a `204`, `205`, or `304` keeps the outer status and status text, while `HEAD` keeps the raw `Response`'s. Cookies set on the outer response are appended to the native `Set-Cookie` headers instead of replacing them.

`setBody` keeps `content-type` and `content-length` aligned with the replacement body and removes stale values when it has no corresponding metadata. Because pipes apply in order, put an explicit `setHeader` after the body constructor when that header must override body-derived metadata. Later `setStatus`, `removeHeader`, and cookie modifiers keep an explicit `content-type` or `content-length` instead of resetting it to the body's values (probed). `appendHeader(name, value)` adds to a list-valued header such as `Vary` or `Link` (`Headers.formatLink` builds the value) instead of replacing it; never use it for `Set-Cookie`.

The cookie modifiers (`setCookie`, `expireCookie`, `setCookies`, and their `Unsafe` forms) replace an existing cookie only when its name, domain, **and** path match, so expire a cookie with the same `domain` and `path` it was set with — `expireCookie("session")` after setting `session` with `path: "/"` sends both cookies. `removeCookie(name)` drops every cookie with that name, whatever its domain and path.

For a raw Web `Response`, `toWeb` returns it unchanged when there are no outer headers/cookies to merge. Otherwise it merges into a copy, so immutable headers (such as a fetched response's) work and the original response is not mutated. Outer headers replace matching native headers; cookies append. Its optional `signal` interrupts Effect-backed stream bodies on abort.

```ts
import { Effect } from "effect"
import { HttpServerResponse } from "effect/http"

// A JSON response with a custom status, header, and a Set-Cookie.
const response = HttpServerResponse.json({ ok: true }, { status: 201 }).pipe(
  Effect.map((res) =>
    res.pipe(
      HttpServerResponse.setHeader("x-request-id", "abc-123"),
      HttpServerResponse.setCookieUnsafe("session", "tok", { httpOnly: true, path: "/" })
    )
  )
)

// schemaJson encodes a value THROUGH a schema (the encode direction).
import { Schema } from "effect"
const Employee = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String
})
const employeeResponse = HttpServerResponse.schemaJson(Employee)({ id: 1, name: "Ada Lovelace" })
```

**Reach for it when** producing any response, especially with a schema-encoded body or cookie/header control.

## HttpMiddleware

`effect/http/HttpMiddleware` — unstable

Middleware as a plain function: takes the "rest of the app" (an `Effect` producing a response) and returns a new one. Built-ins: `logger` (applied automatically by `HttpRouter.serve` unless disabled), `tracer`, `cors`, `xForwardedHeaders`, `searchParamsParser`, `compression`, `decompression`, [`rateLimit`](#rate-limiting-requests), and [`baggage`](#httptracecontext). Define custom middleware with `HttpMiddleware.make`.

`HttpMiddleware.xForwardedHeaders({ trustedProxies })` takes a list of `IpNetwork`s or a predicate on the peer's `NetAddress.IpAddress`, and applies `X-Forwarded-*` only when the connecting peer is trusted. It reads `X-Forwarded-For` from the right, skipping trusted hops, so a client-spoofed leftmost entry is ignored; `X-Forwarded-Host` / `X-Forwarded-Proto` are used only when they line up one-to-one with it, replacing `host` and setting `request.protocol`. `request.peerAddress` keeps the transport peer after `remoteAddress` is replaced, and `HttpServerRequest.toURL` reads `request.protocol` rather than the raw header. **Migration:** the bare `HttpMiddleware.xForwardedHeaders` value became this function; pass your proxy networks explicitly.

```ts
import { HttpMiddleware } from "effect/http"
import { IpNetwork } from "effect/net"

export const behindLoadBalancer = HttpMiddleware.xForwardedHeaders({
  trustedProxies: [IpNetwork.fromStringUnsafe("10.0.0.0/8")]
})
```

The `tracer` middleware redacts the URL in the failure it records for a `5xx`, and also redacts the query and header names an `HttpApi` endpoint declares with [`HttpApi.RedactedNames`](http-api#httpapi) in that request's span, and `compression` ignores empty `Accept-Encoding` members such as `gzip,`. To modify the response, register via `HttpRouter.middleware` (the `serve`-level option runs around the whole chain but can't change the final response).

### Decompressing incoming bodies

`HttpMiddleware.decompression({ maxDecompressedSize? })` lazily decompresses `gzip` and zlib-format `deflate` through global `DecompressionStream`; raw deflate is not accepted. Stacked encodings are undone in reverse order and `identity` members ignored. Unsupported codings return `415` with `Accept-Encoding: gzip, deflate` without running the app.

The replacement request's body accessors (including `stream` and multipart) see decompressed bytes, and its headers omit `Content-Encoding` and `Content-Length`. Malformed data fails the body read with `RequestParseError` (multipart: `MultipartError`, reason `Parse`). The size limit applies to decompressed bytes through **every** accessor: explicit `maxDecompressedSize`, otherwise `HttpIncomingMessage.MaxBodySize`, otherwise 10 MiB. Exceeding it fails with `RequestParseError` (multipart: reason `BodyTooLarge`). Keep ingress compressed-byte limits too: neither bound substitutes for the other.

`request.source` remains compressed. `HttpServerRequest.toWeb` returns that original source when it is already a Web Request; on Node it builds from the decompressed view. Do not pass the source to a downstream parser expecting the replacement headers/body. This is independent of [response compression](#httpplatform).

```ts
import { Clock, Effect } from "effect"
import { HttpMiddleware, HttpServerResponse } from "effect/http"

// A timing middleware that adds a header to every comp-service response.
// `app` is the rest of the chain; we run it and decorate the result.
const withTiming = HttpMiddleware.make((app) =>
  Effect.gen(function*() {
    const start = yield* Clock.currentTimeMillis // never new Date() / Date.now()
    const response = yield* app
    const elapsed = (yield* Clock.currentTimeMillis) - start
    return HttpServerResponse.setHeader(response, "x-response-time", `${elapsed}ms`)
  })
)
```

> **Warning:** The built-in `logger` middleware is on by default via `HttpRouter.serve`. Pass `{ disableLogger: true }` to `serve`, or layer `HttpRouter.disableLogger`, to opt out. It logs the method, the path *without* its query string (with a matched route's [`redactedParams`](#httprouter) replaced by `REDACTED`), and the status; a failed request also logs its `Cause`, so keep secrets `Redacted` rather than relying on the logger to hide them.

> **Warning:** **`HttpRouter.cors()` with no options answers `Access-Control-Allow-Origin: *`.** Pass an allow-list for anything that is not a public, credential-free API. With a predicate or two or more `allowedOrigins`, the request's `Origin` is echoed only when it is allowed (a predicate is called only for requests that carry an `Origin` header; a request without one gets no allow-origin header), and `Vary: Origin` is always sent — merged with any `Vary` the response or compression already set — so a shared cache cannot serve one origin's answer to another. A single allowed origin is sent as a constant, also with `Vary: Origin`. With `allowedHeaders` left empty, a preflight reflects whatever `Access-Control-Request-Headers` the browser asked for. `allowedMethods` defaults to `GET`, `HEAD`, `PUT`, `PATCH`, `POST`, and `DELETE`; a browser only sends a cross-origin `QUERY` request after you add `"QUERY"` to that list. `maxAge: 0` is sent as `Access-Control-Max-Age: 0`, telling browsers not to cache the preflight; omit `maxAge` to leave the header out.

```ts
import { HttpRouter } from "effect/http"

export const Cors = HttpRouter.cors({
  allowedOrigins: ["https://hr.acme.example", "https://admin.acme.example"],
  allowedMethods: ["GET", "POST"],
  allowedHeaders: ["authorization", "content-type"],
  credentials: true,
  maxAge: 600
})
```

### Rate limiting requests

`HttpMiddleware.rateLimit({ limiter, limit, window, key, algorithm?, tokens?, exceededResponse? })` spends `tokens` (default `1`) from a [`RateLimiter`](../tooling/persistence#ratelimiter) under the key `key(request)` returns before running the app. Over quota, the app is skipped and the request gets an empty `429`, or whatever `exceededResponse(exceeded, request)` builds — it may also fail, for example with a declared `429` error inside an `HttpApiMiddleware`. Every response, including one rendered from an error, carries `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` (seconds, rounded up); a rejection also carries `Retry-After` with the wait until the request would be allowed (probed). With several `rateLimit` rules on one route, the headers describe the rule with the fewest remaining tokens.

- **`key` is the whole store key.** Prefix it per rule (`login:`, `export:`), or two rules share one counter.
- **Store and `key` failures are not answered with a `429`.** They stay in the error channel (`RateLimiterError`, or your key's error), so decide what an unavailable store means: fail closed with a `503`, or open.
- **Key on an identity you trust.** `request.peerAddress` is the transport peer; behind a proxy use the `remoteAddress` that [`xForwardedHeaders`](#httpmiddleware) derives from trusted hops, or an authenticated principal.

```ts
import { Effect, Option } from "effect"
import { HttpMiddleware, HttpRouter, HttpServerResponse } from "effect/http"
import { RateLimiter } from "effect/persistence"

// 20 login attempts per minute per client address, on the routes this layer covers.
export const LoginRateLimit = HttpRouter.middleware(Effect.gen(function*() {
  const limiter = yield* RateLimiter.RateLimiter
  return HttpMiddleware.rateLimit({
    limiter,
    limit: 20,
    window: "1 minute",
    key: (request) => `login:${Option.getOrElse(request.remoteAddress, () => "unknown")}`,
    exceededResponse: () => HttpServerResponse.text("Too many attempts", { status: 429 })
  })
}))
```

### Edge policy checklist

Several server limits are **unbounded until you set them**. Decide each one explicitly; "whatever the default is" is not a policy.

| Concern | Default | Set it with |
| --- | --- | --- |
| Collected request body (`text`, `json`, `arrayBuffer`, buffered multipart total) | **no limit** | `HttpIncomingMessage.MaxBodySize` (a `ByteSize`), provided as a Layer or per route; an over-limit buffered or decompressed body fails with a `BodyTooLarge` `RequestParseError` answered `413` (probed on Node, which drains the body so the response reaches the client; Bun, Deno, and `toWebHandler` enforce it too) |
| Multipart part count / file size | **no limit** | `Multipart.MaxParts`, `Multipart.MaxFileSize`, or per endpoint with `HttpApiSchema.asMultipart({ maxParts, maxFileSize, maxTotalSize })` |
| Multipart text field size | 10 MiB | `Multipart.MaxFieldSize` |
| Path parameter length, trailing-slash, case, `;`, and percent-decoding rules | normalizing router defaults | `HttpRouter.serve(app, { routerConfig })`, or `FindMyWay.strictConfig` for literal matching |
| Requests per client or principal | **no limit** | [`HttpMiddleware.rateLimit`](#rate-limiting-requests) |
| Inbound WebSocket buffer | 64 KiB on Node; **no limit** on Bun and Deno | `websocket: { highWaterMark }` on the server Layer |
| CORS origins | `*` | `HttpRouter.cors({ allowedOrigins, credentials })` |
| Headers hidden from logs and spans | `authorization`, `cookie`, `set-cookie`, `x-api-key` | `Headers.CurrentRedactedNames` |
| Graceful shutdown window (Node, Bun, Deno) | 20 seconds | `gracefulShutdownTimeout` on the server Layer |

Beyond what the library models, write down: header-size, connection-count, and keep-alive limits on the host (`node:http` server options, or the proxy in front); connect, header, idle, total, and drain timeouts (`Effect.timeout` per route for the total; the rest belong to the host or proxy); response size and streaming limits for exports; TLS termination; and **proxy trust** — `HttpMiddleware.xForwardedHeaders({ trustedProxies })` (see [HttpMiddleware](#httpmiddleware)) applies forwarded headers only for connections from proxies you name.

For cookie-authenticated browsers: set `httpOnly`, `secure`, an explicit `sameSite`, and a narrow `path`; and because CORS does not stop a cross-site form post, protect every state-changing route with a CSRF defense (a same-site cookie policy plus an `Origin` check or a per-session token). WebSocket upgrades are not covered by CORS at all — check `Origin` in the upgrade handler.

For uploads: treat the client's filename and MIME type as untrusted labels (derive the type with [Mime](#mime), generate your own storage name), bound concurrent uploads, and let the request `Scope` own temporary files — `schemaBodyForm` persists files into a scoped temp directory that is removed when the request ends, so copy what you keep before responding. Fixture rules for tests that use real listeners, ports, and temp directories are in [Testing an Effect application](../deep-dives/testing-an-effect-application).

**Reach for it when** you need cross-cutting behavior — auth, timing, request IDs, CORS — without repeating it per handler.

## HttpBody

`effect/http/HttpBody` — unstable

Unified body representation shared by client requests and server responses. The higher-level constructors (e.g. `HttpServerResponse.json`, `HttpClientRequest.bodyText`) usually build these for you, but the module provides explicit control: `HttpBody.text`, `json`/`jsonUnsafe`, `jsonSchema` (encode through a Schema), `uint8Array`, `urlParams`, `formData`/`formDataRecord`, `stream`, `file`. Construction failures surface as `HttpBodyError`, which `HttpBody.isHttpBodyError` guards an unknown error down to.

**Reach for it when** building a body by hand — streaming batches, multipart uploads, or schema-encoded JSON — rather than via a verb helper.

## Headers

`effect/http/Headers` — unstable

Immutable, case-insensitive header map with redaction support. `Headers.fromInput` builds one — from a record (array values are joined with `", "`) or from an iterable of pairs, where repeated names are likewise joined rather than the last one winning (do not forward a joined `set-cookie` as one header; read `response.cookies` instead); pure operations: `get`/`set`/`merge`/`remove`. `redact` (and the `CurrentRedactedNames` reference) strips sensitive headers like `authorization` from logs and traces automatically.

```ts
import { Headers } from "effect/http"

const headers = Headers.set(
  Headers.fromInput({ "content-type": "application/json" }),
  "authorization",
  "Bearer hris-service-token"
)
// Redact sensitive names before logging.
const safeForLogs = Headers.redact(headers, ["authorization"])
```

`Headers.CurrentRedactedNames` defaults to `authorization`, `cookie`, `set-cookie`, and `x-api-key`. String patterns match header names case-insensitively and regular expressions (including global or sticky ones) are tested against the name. The list governs what `HttpMiddleware.logger` redacts in log output. Header capture on **server spans** is opt-in: `HttpMiddleware.TracerHeaderFilter` controls which header names are added as `http.request.header.*` / `http.response.header.*` span attributes — the default records no headers. When you do enable capture, `CurrentRedactedNames` still applies and redacted headers are recorded as `"<redacted>"`. Add your own secrets-bearing names (`x-hris-signature`, a session header) once, at the server edge:

```ts
import { Layer } from "effect"
import { Headers } from "effect/http"

export const RedactedHeaders = Layer.succeed(Headers.CurrentRedactedNames)([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-hris-signature",
  /^x-internal-/
])
```

`Content-Length` values are parsed strictly across the HTTP modules: a malformed or unsafe value is ignored rather than coerced into a number.

Typed date and `Retry-After` values: `Headers.parseHttpDate` / `formatHttpDate` read all three RFC 9110 date forms as UTC and write IMF-fixdate; `Headers.parseRetryAfter` accepts whole non-negative seconds or an HTTP date and returns a `RetryAfter` (a `Duration` or a `DateTime.Utc`), and `Headers.retryAfterDelay(value, now)` never returns a negative delay. Parse failures are `HeaderParseError`. `Schema.DateTimeUtcFromHttpDate` and `Schema.RetryAfterFromString` expose the same parsing for `HttpApi` headers.

`Headers.append(headers, name, value)` adds to a list-valued header (joined with `", "`; an empty value is a no-op) where `set` would replace it; do not use it for `Set-Cookie`. RFC 8288 `Link` values have a typed form, `Headers.Link` (`{ target, rel, params }`): `Headers.parseLink` reads a header leniently and never fails (relation types and parameter names are lowercased, `title*`-style extended parameters are decoded, and parsing stops at the first malformed link, keeping those before it), and `Headers.formatLink(links)` writes one, quoting and encoding as needed. `Schema.LinkHeaderFromString` is the same pair as a schema for `HttpApi` and `schemaHeaders` codecs. On the client, [`HttpClientResponse.link`](http-client#httpclientresponse) resolves targets for you.

```ts
import { Headers, HttpServerResponse } from "effect/http"

// Pagination links for page 2 of the employee roster.
export const withPagination = HttpServerResponse.appendHeader(
  "link",
  Headers.formatLink([
    { target: "/employees?page=3", rel: ["next"] },
    { target: "/employees?page=1", rel: ["prev"] }
  ])
)
```

**Reach for it when** you manipulate headers directly, or need redaction to keep credentials out of logs.

## Cookies

`effect/http/Cookies` — unstable

Immutable cookie collection plus a `Cookie` type with all attributes (`httpOnly`, `secure`, `sameSite`, `maxAge`, `path`, `domain`). Parse a request's `Cookie` header with `parseHeader` (a name-to-value record, which is also what `request.cookies` holds); `fromSetCookie` parses one or more response `Set-Cookie` header values into a collection. Build with `set`/`setUnsafe` and expire with `expireCookie`.

A cookie is identified by its **name, domain, and path**, as browsers do. `cookies.cookies` is a `ReadonlyArray<Cookie>` in the order cookies were last set; adding a cookie replaces only the one with the same name, domain (leading dot and case ignored), and path, and a cookie without a path is distinct from one with `path: "/"`. Read by name with `Cookies.get` / `Cookies.getValue` (an `Option`; the cookie set last wins when several share the name) or `Cookies.toRecord`; `Cookies.remove(name)` drops every cookie with that name.

**Migration:** `cookies.cookies` used to be a record keyed by name. Replace `cookies.cookies[name]` with `Cookies.get(cookies, name)` or `Cookies.getValue(cookies, name)`; `name in cookies.cookies`, `Object.hasOwn`, `Object.keys`, and `Object.entries` now see array indices, not names, so test membership with `Option.isSome(Cookies.get(cookies, name))` and enumerate `Cookies.toRecord(cookies)`. The isomorphic encoding of `Schema.Cookies` is an array too. To override or expire a cookie, pass the same `domain` and `path` it was set with; a mismatch now adds a second cookie instead of replacing the first.

```ts
import { Cookies } from "effect/http"

const session = Cookies.setUnsafe(Cookies.empty, "session", "tok", { path: "/", httpOnly: true })

// Wrong: no path, so this is a different cookie and both are sent.
export const stillLoggedIn = Cookies.expireCookieUnsafe(session, "session")
// Right: same name, domain, and path replaces the original.
export const loggedOut = Cookies.expireCookieUnsafe(session, "session", { path: "/" })

Cookies.getValue(loggedOut, "session") // Option.some("")
```

The safe constructors validate the cookie name, value, domain, and path and return `CookiesError`; reserve `*Unsafe` forms for already-trusted values. The error's tag is `"CookiesError"`, so recover with `Effect.catchTag("CookiesError", ...)` and branch on `error.reason._tag` (`InvalidCookieName`, `InvalidCookieValue`, `InvalidCookieDomain`, `InvalidCookiePath`, …); `Cookies.isCookiesError` guards an unknown error down to this type. `fromSetCookie` skips any `Set-Cookie` header whose name is not a valid RFC 6265 token instead of storing it. On the server use `HttpServerResponse.setCookie`; on the client, a `Ref<ReadonlyArray<Cookies.Cookie>>` wired via [`HttpClient.withCookiesRef`](http-client#httpclient) gives a persistent session.

For a client-side jar, `Cookies.mergeIntoArray(stored, url, cookies, now)` stores response cookies scoped to the response URL, and `Cookies.toRequestCookieHeader(stored, url, now)` selects the unexpired cookies matching a request's host, path, and scheme; `HttpClient.withCookiesRef` is built on both. Parsing follows RFC 6265: spaces around a name and value are trimmed, and a malformed `Max-Age` is ignored rather than read by numeric prefix.

**Reach for it when** setting auth/session cookies on responses or maintaining a cookie jar across client calls.

## HttpMethod

`effect/http/HttpMethod` — unstable

Type-level vocabulary for HTTP verbs: the `HttpMethod` union, the `all` set, `isHttpMethod` guard, and `hasBody` (false for GET, HEAD, OPTIONS, and TRACE, true for POST, PUT, DELETE, PATCH, QUERY, and any other string; given an `HttpMethod` it narrows to `HttpMethod.WithBody`, given a plain `string` it returns a `boolean`). `QUERY` is also in `all`, and `HttpClient`, `HttpRouter`, and `HttpApiEndpoint` each have a `query` constructor or accept the method.

A received request's `method` (`HttpServerRequest.method`, `HttpClientRequest.method`, since a client request converted from a Web or server request can carry any method, and forwarded methods such as AI HTTP error details) is typed as `string`, because clients can send extension methods such as `PROPFIND`. **Migration:** an exhaustive `switch` on `request.method` needs a `default` branch, or narrow first with `HttpMethod.isHttpMethod`.

```ts
import { Effect } from "effect"
import { HttpMethod, HttpServerRequest, HttpServerResponse } from "effect/http"

export const describe = Effect.gen(function*() {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (!HttpMethod.isHttpMethod(request.method)) {
    return HttpServerResponse.empty({ status: 501 })
  }
  return HttpServerResponse.text(HttpMethod.hasBody(request.method) ? "has body" : "no body")
})
```

**Reach for it when** branching on request method or validating a method string.

## Url

`effect/http/Url` — unstable

Safe, immutable helpers over the native `URL`. `Url.fromString` parses (returns a `Result` — bad URL is a value, not a throw); `Url.make(url, params, hash)` constructs a URL while appending `UrlParams` and returns a typed `UrlError`; `mutate` applies a mutation to a copy; pipeable setters (`setHostname`, `setPathname`, `setProtocol`, `setUrlParams`, …) edit without mutation. URL construction lives here — the old `UrlParams.makeUrl` entry point is gone.

```ts
import { Url } from "effect/http"

const url = new URL("https://hris.acme.internal/employees")
// mutate copies first, so the original is untouched.
const updated = Url.mutate(url, (u) => {
  u.pathname = "/v2/employees"
  u.searchParams.set("page", "1")
})
```

**Reach for it when** parsing or transforming URLs with immutability and parse errors as values.

## UrlParams

`effect/http/UrlParams` — unstable

Immutable, order-preserving query-string model with correct repeated-key handling. Build with `make`/`fromInput`, read with `getAll`/`getFirst`/`getLast`, edit with `set`/`append`/`remove`. Accepts coercible inputs — numbers, booleans, bigints. The schemas for these HTTP data types live in `effect/Schema`: `Schema.UrlParams`, `Schema.RecordFromUrlParams`, and `Schema.JsonFromUrlParamsField(field, { reviver? })`, which round-trips a JSON-encoded query param through a Schema (the former `UrlParams.schemaJsonField`, `schemaRecord`, and `UrlParamsSchema`). `Schema.Headers`, `Schema.Cookie`, `Schema.Cookies`, and `Schema.RecordFromCookies` moved the same way.

### URL credentials and query redaction

`UrlParams.CurrentRedactedNames` governs inspection, HTTP spans, and HTTP error URLs. Defaults are `X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, `AWSAccessKeyId`, `Signature`, `sig`, and `X-Goog-Signature`; a custom list **replaces** them, so retain the defaults when adding names. Values can themselves be `Redacted` strings: inspection hides those independently of the name list, while the actual request sends their unwrapped values. Redaction changes diagnostics, not the wire request.

`UrlParams.redactUrl(url, names?)` also hides URL userinfo (username/password), independent of query-name patterns. Use it for diagnostic URLs rather than logging `UrlParams.toString`, a raw URL, or an application-created error message. Fragments and arbitrary path secrets are not an application secret scrubber; avoid putting credentials there. Header redaction uses a separate [Headers reference](#headers).

```ts
import { UrlParams } from "effect/http"

// Filter the employee roster by several departments at once.
const params = UrlParams.fromInput({ dept: ["ENG", "SALES"], page: 2 }).pipe(
  UrlParams.append("dept", "OPS")
)
UrlParams.getAll(params, "dept") // ["ENG", "SALES", "OPS"]
UrlParams.toString(params) // "dept=ENG&dept=SALES&page=2&dept=OPS"
```

**Reach for it when** building or parsing query strings, especially with repeated keys or typed values.

## Multipart

`effect/http/Multipart` — unstable

Streaming `multipart/form-data` parsing. Distinguishes `Field` (text) from `File` parts; can persist uploads to disk (`PersistedFile`). Exposes Schemas (`FilesSchema`, `SingleFileSchema`, `PersistedFileSchema`) for typed decoding. Safety limits — `MaxParts`, `MaxFileSize`, `MaxFieldSize`, `FieldMimeTypes` — are `Context.Reference`s tunable per route; only `MaxFieldSize` has a finite default (see the [edge policy checklist](#edge-policy-checklist)). Failures: `MultipartError`, which `Multipart.isMultipartError` guards an unknown error down to. `Multipart.isPart` accepts every branded part including `PersistedFile`; `Multipart.isStreamPart` is true only for a text `Field` or a streamed `File`, which is the guard a streaming consumer wants. A request body that fails while a file part is streaming fails that file's stream instead of leaving its consumer waiting, and persisting a file passes a `MultipartError` from the body through unchanged instead of re-wrapping it as an `InternalError` reason. Parts are emitted to the consumer as soon as they're parsed rather than held back until more input arrives, so a slow part behind a fast one doesn't stall the ones already decoded.

**Mental model.** An upload is a stream of parts, not a blob. Typically used via `HttpServerRequest.schemaBodyForm(schema)` or `schemaBodyMultipart(schema)` — Multipart + Schema handle parsing and validation together.

```ts
import { Effect, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse, Multipart } from "effect/http"

// Decode a merit-cycle upload: a label field plus a CSV of recommendations.
const MeritUploadForm = Schema.Struct({
  cycle: Schema.String,
  file: Multipart.SingleFileSchema // a persisted file on disk
})

const UploadRoute = HttpRouter.add(
  "POST",
  "/merit-cycles/upload",
  Effect.gen(function*() {
    // schemaBodyForm reads the request from context; it is not curried over it.
    const form = yield* HttpServerRequest.schemaBodyForm(MeritUploadForm)
    return yield* HttpServerResponse.json({ cycle: form.cycle, path: form.file.path })
  })
)
```

**Reach for it when** accepting file uploads or mixed form posts — stream, size-limit, and decode into typed values.

## HttpServerError

`effect/http/HttpServerError` — unstable

Server tagged error family: `RequestParseError` (schema decode failed), `RouteNotFound`, `InternalError`, `ResponseError`, `ServeError` (listener couldn't bind). The framework maps these to sensible status codes (parse error → 400, an over-limit body → 413, missing route → 404); `causeResponse` turns a failure cause into a response. Error messages include only the request method and path, never query values or URL credentials, so they are safe in span errors and logs; the full request is still on the error.

**Reach for it when** you want to override how parse or not-found failures are rendered, or react to a bind failure on startup.

## HttpServerRespondable

`effect/http/HttpServerRespondable` — unstable

Interface that lets any value describe how it becomes a response. Implement the `HttpServerRespondable` symbol on a class (e.g. a tagged error) and the router converts it to an `HttpServerResponse` automatically — a handler can fail with a domain error and have it rendered without a manual mapping step. `toResponse`/`toResponseOrElse` perform the conversion. Two plain failures get a default too: a `Schema.SchemaError` (such as one from `HttpServerRequest.schemaBodyJson`) is answered `400`, and a `Cause.NoSuchElementError` `404`. Both are treated as client errors, so the server does not report them to an `ErrorReporter`: they describe a bad request, not a server fault.

**Reach for it when** you want domain errors or DTOs to render themselves as responses instead of per-error response code.

## Etag

`effect/http/Etag` — unstable

ETag generation for caching and conditional requests. `Etag.Generator` service produces strong or weak tags from file info; provide `Etag.layer` (strong) or `Etag.layerWeak` (weak) and the static-file machinery uses it to support `If-None-Match` and 304 responses.

**Reach for it when** serving files or cacheable resources and wanting conditional-request support without hand-rolling hashes.

## Template

`effect/http/Template` — unstable

Effectful tagged-template literal for building HTML (or any string) where interpolations can themselves be Effects, `Option`s, or Streams. `Template.make` resolves embedded effects (concurrently) and produces `Effect<string>`; `Template.stream` produces `Stream<string>` for progressive rendering. Pair with `HttpServerResponse.html`/`htmlStream` for streaming server-side rendering.

```ts
import { Effect } from "effect"
import { HttpServerResponse, Template } from "effect/http"

// Render a comp summary page, resolving the employee name async inside the markup.
const renderCompPage = (employeeName: Effect.Effect<string>) =>
  Effect.gen(function*() {
    const html = yield* Template.make`<h1>Comp plan for ${employeeName}</h1>`
    return HttpServerResponse.html(html)
  })
```

**Reach for it when** rendering HTML server-side with async data and streaming composing naturally inside the markup.

## HttpStatus

`effect/http/HttpStatus` — unstable

The single source of truth that maps readable status **names** to numeric codes. `HttpStatus.fromLiteral("Conflict")` returns the literal type `409`, and `HttpStatus.Literal` is the union of known names (`"OK"`, `"Created"`, `"NoContent"`, `"UnprocessableEntity"`, …). `HttpApiSchema.status` consumes it, so an endpoint annotation can say `HttpApiSchema.status("Conflict")` instead of a bare `409`.

```ts
import { HttpStatus } from "effect/http"

const conflict = HttpStatus.fromLiteral("Conflict")               // 409
const unprocessable = HttpStatus.fromLiteral("UnprocessableEntity") // 422

// Accept a status by name in your own helpers without a second lookup table.
const describe = (status: HttpStatus.Literal) => `${status} → ${HttpStatus.fromLiteral(status)}`
```

**Reach for it when** a status code is part of a contract or a log line and a name reads better than a number.

## Mime

`effect/http/Mime` — unstable

MIME lookup backed by a vendored standard registry (the `mime` runtime dependency was removed). Three pure functions, each returning an `Option`: `Mime.getType(pathOrExtension)`, `Mime.getExtension(type)`, and `Mime.getAllExtensions(type)`. Lookups are case-insensitive on the extension, and type parameters and whitespace are normalized, so `"application/json; charset=utf-8"` resolves to `json`. The lookup tables are built lazily on first call rather than at module evaluation, so importing this module without calling a lookup lets bundlers drop the tables and the MIME data they index.

```ts
import { Option } from "effect"
import { Mime } from "effect/http"

Mime.getType("reports/q4.CSV")                          // Option.some("text/csv")
Mime.getType("LICENSE")                                 // Option.none() — no extension to go on
Mime.getExtension("application/json; charset=utf-8")    // Option.some("json")
Mime.getAllExtensions("image/jpeg")                     // Option.some(Set { "jpg", "jpeg", "jpe" })

// Never trust a client-supplied content type for a download: derive it from the stored name.
const contentTypeFor = (fileName: string) =>
  Option.getOrElse(Mime.getType(fileName), () => "application/octet-stream")
```

**Reach for it when** choosing a `Content-Type` for a file response or validating an upload's extension against its declared type.
