# HTTP Client

Use `HttpClient` when you need to decide what an upstream response means. A `404` is a successful HTTP exchange: one service might translate it to “not on the roster”, another to a failed lookup. If you own both ends and want to declare those cases once, use [HttpApi](./http-api); to serve requests directly, see [HTTP Server](./http-server).

Build an immutable `HttpClientRequest`, run it through a client, decide which statuses to accept, then consume the `HttpClientResponse` body. These are separate steps: receiving headers does not prove the body is readable, let alone that it matches your Schema.

> **Official example:** Effect's release-matched [`ai-docs` HttpClient example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/50_http-client) builds a typed client service.

## HttpClient

`effect/http/HttpClient` — unstable

A service (`HttpClient.HttpClient`) representing the ability to execute an HTTP request. Acquire from context, decorate with policy, execute requests. Decorators (`mapRequest`, `filterStatusOk`, `retryTransient`, `followRedirects`, `withRateLimiter`) return a *new* client with that behavior baked in — configure once, every call inherits it.

`HttpClientRequest.get(url)` builds a value. `client.get(url)` is shorthand for `client.execute(HttpClientRequest.get(url))`: both return a **lazy Effect**, as does the service accessor `HttpClient.get(url)`. Each execution sends a request. Usually a Layer (`FetchHttpClient.layer` or a host-specific client) supplies the transport; `HttpClient.make` lets you supply your own, for example a test double.

```ts
import { Context, Effect, flow, Layer, Schedule, Schema } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse
} from "effect/http"

// The decoded shape we want callers to receive — an employee record from the HRIS.
class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  baseSalary: Schema.Finite
}) {}

// One wrapper error so callers see a single failure type, not the raw zoo.
class HrisError extends Schema.TaggedError<HrisError>()(
  "HrisError",
  { cause: Schema.Defect() }
) {}

class Hris extends Context.Service<Hris, {
  readonly allEmployees: Effect.Effect<ReadonlyArray<Employee>, HrisError>
  getEmployee(id: number): Effect.Effect<Employee, HrisError>
  recordRaise(raise: Omit<Employee, "id">): Effect.Effect<Employee, HrisError>
}>()("comp/Hris") {
  static readonly layer = Layer.effect(
    Hris,
    Effect.gen(function*() {
      const base = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(flow(
          HttpClientRequest.prependUrl("https://hris.acme.internal"),
          HttpClientRequest.acceptJson
        )),
        HttpClient.timeout("5 seconds"),
        HttpClient.filterStatusOk,
        HttpClient.withScope
      )
      // A lost response does not mean the raise wasn't recorded. Retry reads only.
      const reads = base.pipe(
        HttpClient.retryTransient({
          schedule: Schedule.exponential(100),
          times: 3
        }),
        HttpClient.timeout("20 seconds")
      )

      const allEmployees = reads.get("/employees").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(Employee))),
        Effect.scoped,
        Effect.mapError((cause) => new HrisError({ cause })),
        Effect.withSpan("Hris.allEmployees")
      )

      const getEmployee = Effect.fn("Hris.getEmployee")(function*(id: number) {
        yield* Effect.annotateCurrentSpan({ id })
        return yield* reads.get(`/employees/${id}`, { urlParams: { format: "json" } }).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Employee)),
          Effect.scoped,
          Effect.mapError((cause) => new HrisError({ cause }))
        )
      })

      const recordRaise = Effect.fn("Hris.recordRaise")(function*(
        raise: Omit<Employee, "id">
      ) {
        return yield* HttpClientRequest.post("/raises").pipe(
          HttpClientRequest.bodyJson(raise),
          Effect.flatMap(base.execute),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Employee)),
          Effect.scoped,
          Effect.mapError((cause) => new HrisError({ cause }))
        )
      })

      return Hris.of({ allEmployees, getEmployee, recordRaise })
    })
  ).pipe(
    // Choose the implementation here. Swap to NodeHttpClient/BunHttpClient freely.
    Layer.provide(FetchHttpClient.layer)
  )
}
```

The read client retries a `503` because the status filter turns it into a failure inside the retry loop. It does **not** retry a malformed `200`: the decoder runs outside the loop. Even without a status filter, tracing marks `4xx` and `5xx` client spans as failed; that does not change the Effect's success channel.

| Decorator | What it does |
| --- | --- |
| `mapRequest` / `mapRequestEffect` | Transform every outgoing request (prepend base URL, add auth, set headers). |
| `filterStatusOk` / `filterStatus` | Fail on non-2xx (or when your predicate returns false) with `HttpClientError` wrapping `StatusCodeError`. |
| `retry` / `retryTransient` | Retry on a `Schedule`; `retryTransient` covers transport/timeouts and 408, 429, 500, 502, 503, 504. |
| `followRedirects` | Chase 3xx responses up to a hop limit. |
| `timeout` | Fail a request that has no response within a duration, as an `HttpClientError` the retry decorators treat as transient; see [below](#retries-time-budgets-and-cancellation). |
| `withRateLimiter` | Throttle outgoing requests through a `RateLimiter` — handy to stay under API quotas. `failsWith` chooses how a limiter failure is reported; see below. |
| `withBaggage` | Forward the current W3C baggage as a `baggage` header; see [tracing and baggage](#tracing-span-names-and-baggage). |
| `tap` / `tapRequest` / `tapError` | Observe requests/responses/errors without changing them. |
| `catch` / `catchTag` / `catchTags` | Recover *inside the client*: both overloads of `catch` require the handler to produce another `HttpClientResponse`. To recover to any other value, use `Effect.catch` on the result of `client.execute(request)`. |
| `transformResponse` | Wrap every response Effect, for policies no dedicated decorator covers. |
| `withCookiesRef` | Maintain a cookie jar in a `Ref<ReadonlyArray<Cookie>>`: response cookies are merged per response URL (a cookie replaces only the stored one with the same name, domain, and path), and each request gets the cookies matching the host, path, and scheme of its *final* URL — after later `prependUrl` transforms or an `HttpApiClient` `baseUrl`, and again on every redirect hop when `followRedirects` is applied after it. |
| `withScope` | Tie every request the client sends to the caller's `Scope` for deterministic cancellation; see [below](#response-lifetimes-and-withscope). |
| `withCircuitBreaker` | Stop calling an origin that keeps failing; see [below](#circuit-breaking). Experimental. |

`HttpClient.isTransientError(error)` and `HttpClient.isTransientResponse(response)` are the predicates `retryTransient` uses (timeouts, `TransportError`, and the transient statuses), exported for custom `retry` policies and circuit classifiers.

**Migration:** `withCookiesRef` takes `Ref<ReadonlyArray<Cookies.Cookie>>` instead of `Ref<Cookies>`. Seed it with `Cookies.mergeIntoArray`, or with cookies that set a `domain`; a host-less cookie in the seed is never sent.

`withRateLimiter` can learn limits and reset delays from response headers and automatically retry HTTP 429 responses. Those 429 retries are **unlimited by default**: set `times` to a finite production budget, or `times: 0` to return/fail on the first 429. `responseHeaders` remaps non-standard limit/remaining/reset/retry header names. `disableResponseInspection` disables adaptive updates and header delays, but deliberately does *not* disable the 429 retry loop.

The decorator waits for capacity rather than failing over quota, so a limiter failure is typically a store error. It is reported according to `failsWith`. `"RateLimiterError"` — also the runtime behavior when the option is omitted — fails with the raw `RateLimiterError`; `"HttpClientError"` wraps it in an `HttpClientError` whose reason is a `TransportError` carrying the request and the limiter error as its `cause`, so the client keeps the plain `HttpClient` error type, an outer `retryTransient` retries it, and `circuitBreakerClassifier` counts it as a transport failure.

**Migration:** when `failsWith` is omitted, or the options value's type hides or widens it, the inferred error type now includes **both** `RateLimiterError` and `HttpClientError`, because a type without the field can still describe an object that carries it at runtime. Write `failsWith: "RateLimiterError"` to keep the previous narrow type, or `failsWith: "HttpClientError"` to add only the HTTP error; when the options come from a variable, declare it with `satisfies HttpClient.WithRateLimiter.Options` so the literal survives.

```ts
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { RateLimiter } from "effect/persistence"

export const quotaClient = Effect.gen(function*() {
  const limiter = yield* RateLimiter.RateLimiter
  // HttpClient.With<HttpClientError, never>: limiter failures become transport errors.
  return (yield* HttpClient.HttpClient).pipe(
    HttpClient.withRateLimiter({
      limiter,
      key: "hris",
      limit: 100,
      window: "1 minute",
      times: 3,
      failsWith: "HttpClientError"
    })
  )
})
```

Apply `followRedirects` **before** `filterStatusOk` so it can see redirects. It follows up to ten hops by default; an invalid `Location` or an exhausted limit returns the last `3xx`. The next request uses the resolved `Location` without re-encoding its query. POST becomes GET for 301/302, and non-GET/HEAD becomes GET for 303. Switching to GET drops the body and its headers. Each discarded redirect body is released. On a cross-origin hop Effect strips `authorization`, `proxy-authorization`, `cookie`, and `baggage` — don't assume it strips custom credentials such as `x-api-key`.

> **Warning:** **With `FetchHttpClient` the platform `fetch` follows redirects before Effect ever sees them** (probed on Node 26: a `302` arrives as the final `200`, and `response.url` reports the final URL). `HttpClient.followRedirects` — and any per-hop validation you hang on it — only takes over when the underlying fetch is told not to: provide `FetchHttpClient.RequestInit` with `{ redirect: "manual" }`. In a browser a manual redirect is an opaque response, so hop-by-hop control is a server-side technique.

### Retries, time budgets, and cancellation

`retryTransient` honors a valid `Retry-After` on a response or response-bearing error: integer seconds or an HTTP date, measured against the Effect Clock. Its delay is the **maximum** of the schedule delay and the server's delay, not an additional sleep; malformed headers (negative, fractional, or exponent values such as `1.5` or `1e3`) fall back to the schedule and past dates add no wait. `Headers.parseRetryAfter` / `Headers.retryAfterDelay` expose the same parsing. The header does not make a non-transient response retryable or override the schedule/count limit. `withRateLimiter` also interprets HTTP dates as dates, not seconds.

Because the server's delay wins, a `Retry-After: 3600` would park the caller for an hour. `HttpClient.retryAfterAtMost(max)` is a predicate for `Schedule.while`: it returns `false` when the response (or the response inside an `HttpClientError`) asks for a longer delay than `max`, so the schedule stops *before* sleeping and `retryTransient` returns the last response or fails with the original error. Inputs without a valid header pass, and `max` bounds only the server-requested delay, not the schedule's own backoff or the total retry time.

- **Set an explicit budget.** Transport defaults vary. `HttpClient.timeout("10 seconds")` bounds each attempt when placed *before* `retryTransient` and wraps the retry loop, backoff included, when placed *after* it. Expiry interrupts the request and fails with an `HttpClientError` whose reason is a `TransportError` with a `Cause.TimeoutError` cause, so `retryTransient` can retry it. `HttpClient.transformResponse(Effect.timeout(...))` can also cover preprocessing but adds a bare `Cause.TimeoutError` to the error channel.
- **The budget ends when the response arrives.** The timer starts after request preprocessing and stops when the wrapped client returns a response — for a plain client, when the headers arrive. Response middleware applied *before* `timeout` (a `tap`, a retry) runs inside the budget, including any body it reads; a body read by the caller (`response.json`, `schemaBodyJson`, `response.stream`) is not covered, so give a large or streamed body its own `Effect.timeout`. Under [`withScope`](#response-lifetimes-and-withscope), a timeout that fires after the headers have arrived does not abort the connection; it stays open until the scope closes.
- **Interruption cancels the request, not just the wait.** The client hands the platform an `AbortSignal` and aborts it when the calling fiber is interrupted — by a timeout, a lost race, or a closed scope (probed: the remote server observes the disconnect). Wrapping a non-Effect SDK yourself? Forward the signal `Effect.tryPromise` gives you; see the [request-cancellation recipe](../recipes/request-cancellation-through-a-host).
- **`retryTransient` does not look at the method.** It replays a `POST` as readily as a `GET`. After a timeout or a dropped connection the first attempt may already have been applied, so retry only requests that are replay-safe: reads, or mutations protected by an idempotency key the *server* honors. Derive two clients from one base instead of retrying everything.
- **Bound each retry loop.** Without `times` or a bounded schedule, `retryTransient({})` can retry forever. By default it repeats transient *responses* inside a retry loop for transient *errors*. Each loop has its own counter: with `times: 1`, a `503`, then a transport failure, then a `200` can take three sends. Filter statuses first for a single error budget, or choose `retryOn: "errors-only"` or `"response-only"`. `while` adds retryable errors; it doesn't exclude the built-ins. Give `withRateLimiter`'s 429 loop its own limit.

```ts
import { Effect, flow, Schedule } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

export const makeHrisClients = Effect.gen(function*() {
  const base = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(flow(
      HttpClientRequest.prependUrl("https://hris.acme.internal"),
      HttpClientRequest.acceptJson
    )),
    HttpClient.timeout("5 seconds"), // per attempt
    HttpClient.filterStatusOk
  )

  // Reads are replay-safe: retry transient faults inside a total budget,
  // and give up at once if the server asks for more than 10 seconds.
  const reads = base.pipe(
    HttpClient.retryTransient({
      schedule: Schedule.exponential("100 millis").pipe(
        Schedule.while(HttpClient.retryAfterAtMost("10 seconds"))
      ),
      times: 3
    }),
    HttpClient.timeout("20 seconds") // whole call, backoff included
  )

  // Writes are sent once unless the caller supplies the key the HRIS deduplicates on.
  const writeOnce = base
  const idempotentWrite = (idempotencyKey: string) =>
    base.pipe(
      HttpClient.mapRequest(HttpClientRequest.setHeader("idempotency-key", idempotencyKey)),
      HttpClient.retryTransient({ schedule: Schedule.exponential("200 millis"), times: 2 }),
      HttpClient.timeout("20 seconds")
    )

  return { reads, writeOnce, idempotentWrite } as const
})
```

### Response lifetimes and `withScope`

Without `withScope`, interruption while waiting for headers or reading a body aborts the request, as does finalizing `response.stream` (including early termination). An unread response relies on best-effort garbage collection, or a five-second fallback on runtimes without `FinalizationRegistry`. `HttpClient.withScope(client)` adds `Scope` to the client's requirements and registers cancellation there. **Scope the consumption, not just the acquisition**: returning an unread response from `Effect.scoped` closes its scope before the caller can read it.

- **Ownership follows the execution, not the request value.** Every request the transport sends while the scoped client executes belongs to the scope — each redirect hop, each retry attempt, each request rewritten by middleware — wherever `withScope` sits relative to `followRedirects`, `withCookiesRef`, or `retryTransient`. Running the same request value, or the same response effect, concurrently under different scopes gives each execution its own owner.
- **Closing the scope aborts.** The transport sees an already-aborted signal if the scope was closed before dispatch. Interruption before headers still aborts the request. After headers, the scoped client relies on scope closure to abort any remaining work; it does not keep an already finished body open.
- **Helper requests are captured too.** A request that middleware sends with *another* client while this one executes — a token fetch inside `mapRequestEffect`, say — joins the same scope; with nested `withScope`, the innermost scope owns it. To give such a helper its own lifetime, apply `withScope` to the helper client and run its request in its own `Effect.scoped`.

```ts
import { Effect, Stream } from "effect"
import { HttpClient } from "effect/http"

declare const appendToFile: (chunk: Uint8Array) => Effect.Effect<void>

// The connection stays open while the body streams, and is aborted when the scope closes —
// on success, failure, or interruption.
export const downloadExport = Effect.scoped(
  Effect.gen(function*() {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk, HttpClient.withScope)
    const response = yield* client.get("https://hris.acme.internal/exports/payroll.csv")
    yield* Stream.runForEach(response.stream, appendToFile)
  })
)
```

> **Migration:** `withScope` used to track only the request value passed to it, so redirect hops, retries, and requests rewritten after it could escape the scope. It now owns every request sent during the execution, including requests other clients send from inside its middleware; give those their own scoped client if they must outlive or predate the caller's scope.

### Circuit breaking

`HttpClient.withCircuitBreaker({ breaker, key?, classify? })` guards each request with a [`CircuitBreaker`](../tooling/persistence#circuitbreaker) and adds `CircuitBreakerError` to the client's error channel when a circuit rejects a call. Circuits are keyed by request origin unless `key` says otherwise. The default `HttpClient.circuitBreakerClassifier` counts transport failures, timeouts, and 408/500/502/503/504 as failures (carrying any `Retry-After` hint), ignores 429, and counts every other response as success. The same status rules apply to a `StatusCodeError` from `filterStatusOk`; other errors are ignored. `CircuitBreaker.make` needs a `CircuitBreakerStore` (such as `CircuitBreaker.layerStoreMemory()`) and a `Scope`. Both APIs are experimental.

Apply the breaker **after** retries and rate limiting to count one outcome per call. A `200` with an error in its body still looks successful at this point. To count that failure, detect it inside `transformResponse` before the breaker, fail the Effect and recognize that error in `classify`. Don't consume a one-shot body a second time in the caller.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { CircuitBreaker } from "effect/persistence"

export const guardedClient = Effect.gen(function*() {
  const breaker = yield* CircuitBreaker.make({
    tripPolicy: CircuitBreaker.consecutive(5),
    openDuration: "30 seconds"
  })
  return (yield* HttpClient.HttpClient).pipe(HttpClient.withCircuitBreaker({ breaker }))
})
```

### Tracing, span names, and baggage

By default a dispatched request runs in a client span carrying `http.request.method`, the redacted URL and, when available, the response status. Effect adds W3C `traceparent` and compact B3 `b3` headers. Setting `HttpClient.TracerPropagationEnabled` to `false` keeps the span but skips adding those headers. `Effect.withTracerEnabled(false)`, `Tracer.DisablePropagation` or a matching `HttpClient.TracerDisabledWhen` skips both the span and automatic propagation. These settings don't remove headers supplied by the caller.

`HttpClient.SpanNameGenerator` names the span from the request and `{ template }`. The default is the method alone (`GET`) for an ordinary request, and `GET /users/:id` for a request an [`HttpApiClient`](http-api#httpapiclient) sends for an endpoint, whose span also records the declared path, group prefix included, as `url.template`. Requests that client middleware sends, and redirect hops, carry no template.

**Migration:** `HttpApiClient` spans used to be named after the method only. Dashboards, alerts, and sampling rules that match a span named `GET` must match the new names or `url.template`; to keep the old names, provide `HttpClient.SpanNameGenerator` with `(request) => request.method`.

Baggage propagation is opt-in. `HttpClient.withBaggage` sends the fiber's `HttpTraceContext.CurrentBaggage` as a `baggage` header, keeps a `baggage` header the request already has, and sends none when the baggage is empty; [`HttpMiddleware.baggage`](http-server#httptracecontext) fills that reference from an incoming request. Baggage is application data from the caller, so apply `withBaggage` only to clients that talk inside your trust boundary. `followRedirects` drops it on a cross-origin hop, but `FetchHttpClient`'s built-in redirect handling does not: set `FetchHttpClient.RequestInit` to `{ redirect: "manual" }` and use `followRedirects`, or `{ redirect: "error" }`.

```ts
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/http"

// Keep method-only span names for dashboards built before url.template existed.
export const MethodOnlySpanNames = Layer.succeed(HttpClient.SpanNameGenerator)((request) => request.method)

// Forward the caller's baggage to an internal service, never to a third party.
export const payrollClient = Effect.map(HttpClient.HttpClient, HttpClient.withBaggage)
```

### User-controlled destinations

A URL that comes from a user — a webhook target, an "import payroll file from URL" field, an avatar link — turns your server into a proxy for whoever typed it (server-side request forgery). Treat the destination as untrusted input:

- **Allow-list scheme and port** (`https:` only, `443` or a short list) after parsing with `Url.fromString`; reject userinfo (`user:pass@host`).
- **Resolve the host and reject non-public addresses**: loopback, private ranges, link-local (which includes the `169.254.169.254` cloud metadata endpoint), unique-local IPv6, IPv4-mapped IPv6, multicast, and the unspecified address. `effect/net` has the predicates.
- **Re-validate at every hop.** A public URL can redirect to an internal one, so disable platform redirects (`redirect: "manual"`, see the warning above) and run the same check on each `location` — or do not follow redirects at all. Re-check after DNS resolution too: connect to the address you vetted, or a second lookup can answer differently.
- **Bound everything else**: a short timeout, a response-size cap, no credentials or internal headers on the outgoing request, and a response the caller cannot read verbatim if they should not learn what an internal address answers.

This example rejects selected address classes. Passing it does **not** establish public routability or bind the transport to the checked addresses. Prefer a fixed list of allowed origins where possible.

```ts
import { Effect, Schema } from "effect"
import { NetAddress } from "effect/net"

export class ForbiddenDestination extends Schema.TaggedError<ForbiddenDestination>()(
  "ForbiddenDestination",
  { reason: Schema.String }
) {}

const passesAddressChecks = (ip: NetAddress.IpAddress): boolean =>
  !NetAddress.isUnspecified(ip) &&
  !NetAddress.isLoopback(ip) &&
  !NetAddress.isLinkLocal(ip) && // 169.254.0.0/16 (cloud metadata) and fe80::/10
  !NetAddress.isMulticast(ip) &&
  (NetAddress.isIpv4Address(ip)
    ? !NetAddress.isPrivate(ip) // 10/8, 172.16/12, 192.168/16
    : !NetAddress.isUniqueLocal(ip) && !NetAddress.isIpv4Mapped(ip))

// `resolvedAddresses` comes from your resolver capability (for example `dns.lookup(host, { all: true })`).
export const checkDestination = Effect.fn("checkDestination")(function*(
  url: URL,
  resolvedAddresses: ReadonlyArray<string>
) {
  // URL normalizes an explicit default port (443 for HTTPS) to "".
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return yield* new ForbiddenDestination({ reason: "scheme, port or credentials not allowed" })
  }
  if (resolvedAddresses.length === 0) {
    return yield* new ForbiddenDestination({ reason: "host did not resolve" })
  }
  for (const text of resolvedAddresses) {
    const ip = yield* Effect.fromResult(NetAddress.ipFromString(text)).pipe(
      Effect.mapError(() => new ForbiddenDestination({ reason: "unparseable address" }))
    )
    if (!passesAddressChecks(ip)) {
      return yield* new ForbiddenDestination({ reason: "non-public address" })
    }
  }
  return url
})
```

**Reach for it when** you call any HTTP service and want retries, decoding, tracing, and a clean domain API instead of raw `fetch`.

## FetchHttpClient

`effect/http/FetchHttpClient` — unstable

The `fetch`-backed `HttpClient` implementation. Provide `FetchHttpClient.layer` anywhere a client is needed. Works in browsers, serverless, Node, Bun, and Deno. Swap the underlying `fetch` via `FetchHttpClient.Fetch` (tests or custom agent); set default `RequestInit` options via `FetchHttpClient.RequestInit`. Without an explicit `Fetch`, the client reads `globalThis.fetch` on every request rather than capturing it once, so a fetch mock or instrumentation installed after the layer was built still sees later requests.

```ts
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"

// Ask the browser to include credentials; cookie and CORS rules still apply.
const ClientLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }))
)
```

The client supplies `method`, `body` and abort `signal`, merges `RequestInit.headers` with request headers (request wins), and drops `content-length` so Fetch can compute framing. An `Upgrade` request fails before dispatch with `TransportError`. Browser CORS preflights must allow `b3` and `traceparent` if trace propagation is enabled.

`bodyStream` uses a Web `ReadableStream` with `duplex: "half"`. If the first stream upload's global `Request` capability check fails, the default is `EncodeError` before sending; opt into `FetchHttpClient.StreamBodyFallback` set to `"buffer"` only for bounded uploads. Passing that check does not guarantee delivery: Chrome rejects streaming uploads over HTTP/1.1 with `TransportError`. Browsers wait for the upload to finish before exposing the response.

`HttpClientResponse.toWeb(response)` returns `Some` of the original Web `Response` for a Fetch-backed response (`None` when unavailable). This **hands over** the body without copying it. Read or cancel it once through the Web response, not the Effect wrapper; garbage collection of the wrapper no longer aborts the request. If the request itself streams an upload, finishing or cancelling the handed-off body does not stop that upload. Use `withScope` and keep the scope open through the hand-off and consumption.

**Reach for it when** you want the portable, zero-dependency client — which is most of the time. Use `NodeHttpClient`/`BunHttpClient` only when you need native streaming or connection-pool control.

## HttpClientRequest

`effect/http/HttpClientRequest` — unstable

An immutable request description built with combinators. Start from a verb (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `query`) and pipe on URL pieces, query params, headers, auth, and a body. Nothing executes until a client runs it.

`HttpClientRequest.query(url)` builds an HTTP `QUERY` request: a safe, idempotent read that carries its query in the body, so the search below could use `HttpClientRequest.query("/employees/search")` with the same body builder. Clients have a matching `client.query(url, options)` method and `HttpClient.query` accessor. Many servers, proxies, and caches do not route `QUERY` yet, so confirm support on the whole path before switching from `POST`.

**Mental model.** A value, not an action — stash, clone, and pass around. Factor out reusable request fragments and apply them per-call or, via `HttpClient.mapRequest`, to a whole client.

```ts
import { Effect, Redacted } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const program = Effect.gen(function*() {
  const client = yield* HttpClient.HttpClient

  // Search the HRIS for employees in a given comp band.
  const request = HttpClientRequest.post("/employees/search").pipe(
    HttpClientRequest.prependUrl("https://hris.acme.internal"),
    HttpClientRequest.setUrlParams({ page: 1, limit: 20 }), // numbers are coerced
    HttpClientRequest.bearerToken(Redacted.make("hris-service-token")),
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyJsonUnsafe({ level: 5, departmentId: "ENG" })
  )

  return yield* client.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk)
  )
})
```

> **Tip:** **Body builders.** `bodyJsonUnsafe` (sync, throws on circular data) and `bodyJson` (effectful, safe) for JSON; `bodyText`, `bodyUint8Array`, `bodyUrlParams`, `bodyFormData`/`bodyFormDataRecord` for the rest; `bodyStream` for streaming uploads; `bodyFile` to send a file from disk. For type-checked request bodies, `schemaBodyJson(MySchema)` encodes through a Schema before sending.

Use `updateHeaders(f)` for a whole-map immutable transform and `removeHeader(name)` for one field. `setHeader` replaces a value; `appendHeader(name, value)` joins it to an existing value with `", "` (an empty value changes nothing), for list-valued headers such as `Link`, `Accept`, or `Cache-Control` that several transforms contribute to. Never append `Set-Cookie` or `Cookie` this way. Replacing a request body also synchronizes its `content-type` and `content-length`: metadata supplied by the new body replaces stale values, and an empty or `FormData` body removes both so the platform can derive the right headers.

### Request compression and native connections

`compressBody("gzip" | "deflate", { minSize? })` is an effectful request transform using global `CompressionStream`. The default threshold is 1024 known bytes; unknown-length streams are always compressed. It preserves content type, updates byte-body content length, and removes stream content length. Empty, FormData, raw, below-threshold, and already encoded bodies (even `identity`) are unchanged. Byte-compression failures are defects, not a new typed error channel; stream failures surface while sending.

```ts
import { HttpClientRequest } from "effect/http"

export const compressed = HttpClientRequest.post("https://api.example.com/import").pipe(
  HttpClientRequest.bodyText("employee_id,salary\n".repeat(200)),
  HttpClientRequest.compressBody("gzip")
)
```

For client-wide compression use `HttpClient.mapRequestEffect(HttpClientRequest.compressBody("gzip"))`. Retry preprocessing recompresses each attempt: compress a large replayable body once before `execute` instead. Compression does not make a one-shot stream replayable. Fetch streaming uploads still need runtime support for `duplex: "half"`; Safari/Firefox support must not be assumed.

`NodeHttpClient.makeDispatcherOptions` / `layerDispatcherOptions` accept typed Undici agent options: `connect: { socketPath }` for Unix sockets (or Windows named pipes), and `connect: { ca, cert, key, servername, rejectUnauthorized }` for TLS/mTLS. The scoped dispatcher is destroyed on release. URL origin still supplies the Host header/path for Unix connections. `BunHttpClient.layerOptions` and `DenoHttpClient.layerOptions` give the same typed Unix-socket and TLS settings through each runtime's native fetch options. `NodeHttpClient.layerNodeHttp` encodes `FormData` bodies without loading `undici`. This is native-transport configuration, not portable Fetch behavior. Per-request Undici timeouts override agent header/body timeouts; use `Effect.timeout` for application budgets. Never disable certificate verification as a routine fix for a connection error.

**Reach for it when** a request needs more than a URL, or when you want a reusable request transform.

## HttpClientResponse

`effect/http/HttpClientResponse` — unstable

`schemaBodyJson(schema)` reads the body, parses JSON, and validates against a Schema. By default, failures to read or parse JSON are `HttpClientError`; schema mismatches are `SchemaError`. With a `reviver`, the Schema parses non-empty text itself, so malformed JSON can also be a `SchemaError`. `schemaJson` decodes status + headers + body together. For `204`, use `schemaNoBody` or branch on status: a Fetch-backed response decodes empty text as JSON `null`, and reading a missing body as a stream fails with `EmptyBodyError`.

Treat the body as single-use. `response.json` buffers the whole payload; `HttpIncomingMessage.MaxBodySize` is not a Fetch response limit. For a large download, consume `response.stream` incrementally and enforce your own byte budget before collecting or decoding.

`response.url` is the resolved request URL including query parameters and excluding the hash; after redirects it is the *final* URL, and it is an empty string when the platform cannot tell. Compare its origin with the one you asked for when redirects are allowed; use `UrlParams.redactUrl(response.url)` before logging it rather than leaking signed query parameters or credentials ([URL redaction](./http-server#url-credentials-and-query-redaction)).

`response.cookies` is a [`Cookies`](http-server#cookies) collection parsed from the `Set-Cookie` headers the transport exposes (browser Fetch hides them). Cookies are identified by name, domain, and path, so two `session` cookies set for different paths are both kept: read one with `Cookies.getValue(response.cookies, "session")` (the last one set wins) or `Cookies.toRecord(response.cookies)`, never by indexing `response.cookies.cookies`, which is an array.

RFC 8288 `Link` headers have helpers too. `HttpClientResponse.links(response)` parses the header and resolves every target against `response.url`, the final URL after redirects; `HttpClientResponse.link(response, "next")` returns the first matching relation as an `Option<URL>`, the natural step function for paging through an API with `Stream.paginate`. Both skip links with an `anchor` parameter, which describe a different resource; read those with `Headers.parseLink`.

```ts
import { Effect, Option, Schema, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

const Employee = Schema.Struct({ id: Schema.Int, name: Schema.String })

// Follow rel="next" until the server stops sending one.
export const allEmployees = Effect.gen(function*() {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  return Stream.paginate("https://hris.acme.internal/employees", (url) =>
    Effect.gen(function*() {
      const response = yield* client.get(url)
      const page = yield* HttpClientResponse.schemaBodyJson(Schema.Array(Employee))(response)
      const next = Option.map(HttpClientResponse.link(response, "next"), (next) => next.href)
      return [page, next] as const
    }))
})
```

Every decoder takes parse options as a second argument — `schemaBodyJson(schema, options)`, and `schemaJson` and `schemaNoBody` honor them too — so `{ onExcessProperty: "error" }` makes an unexpected upstream field a `SchemaError` instead of a silent drop, and `{ errors: "all" }` reports every issue. The JSON decoders also accept `reviver`, passed to `JSON.parse`, for upstreams that need one (for example, reading large integers from the source text).

**Mental model.** A response is `status`, `headers`, and an unread body. Decoders bridge to your domain type — decode failures become typed errors, so a malformed payload can't slip through as `any`.

```ts
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"

const Employee = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String
})

const getEmployee = (id: number) =>
  Effect.gen(function*() {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient)
    const response = yield* client.get(`https://hris.acme.internal/employees/${id}`)

    // Branch on the status code, decoding each case differently.
    return yield* HttpClientResponse.matchStatus(response, {
      200: HttpClientResponse.schemaBodyJson(Employee),
      404: () => Effect.succeed(null), // not on the HRIS roster
      orElse: (res) => Effect.fail(new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: res.request,
          response: res,
          description: "Unexpected HRIS response"
        })
      }))
    })
  }).pipe(Effect.scoped) // also release an ignored 404 body
```

**Reach for it when** you need decoded, validated data or status-aware branching from a response.

## HttpClientError

`effect/http/HttpClientError` — unstable

Catch the outer `HttpClientError`, then branch on `reason._tag`. Each reason carries the request; response-side reasons also carry the response. A separate `SchemaError` from decoding is not caught by this branch.

```ts
import { Effect } from "effect"
import { HttpClient } from "effect/http"

const safe = Effect.gen(function*() {
  // filterStatusOk transforms the CLIENT (adding HttpClientError to its channel),
  // so apply it to the client, then make the request.
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
  return yield* client.get("https://hris.acme.internal/employees/42")
}).pipe(
  // v4 wraps failures in a single HttpClientError; discriminate on reason._tag.
  Effect.catchTag("HttpClientError", (e) =>
    e.reason._tag === "StatusCodeError"
      ? Effect.logWarning(`HRIS HTTP ${e.reason.response.status}`)
      : Effect.logError(`HRIS request failed: ${e.reason._tag}`))
)
```

`HttpClient.retryTransient` covers transport/timeouts plus statuses 408, 429, 500, 502, 503, and 504 — these are rarely caught by hand solely to implement retry.

Prefer logging the reason tag and status. `HttpClientError` formats the request as a method and redacted URL and the response as a status, not a dump of their headers or bodies. That is **not** blanket sanitization: unlisted query fields, descriptions and nested causes can contain application data. The original `request` and `response` are still accessible; don't serialize them into logs or client-facing errors.

The URL is redacted with the union of the [`UrlParams.CurrentRedactedNames`](./http-server#url-credentials-and-query-redaction) in effect where the request executed, where the error was created, and where it is rendered. Names provided around a call therefore still apply when the error is logged later by an unrelated fiber, such as a span exporter or a top-level error reporter, and a body-decoding error created from the response carries them too; a fiber with a shorter list can add redaction but never remove it.

### Three failure classes

Keep them distinct all the way to the wrapper error; each one calls for a different response.

| Class | Appears as | What it means | Policy |
| --- | --- | --- | --- |
| Request / transport | `HttpClientError` with `reason._tag` `"InvalidUrlError"`, `"EncodeError"` or `"TransportError"` | invalid request, DNS/connect failure, reset or timeout; fiber interruption itself is not a typed error | fix bad input; retry transient failures only for replay-safe requests, otherwise surface “outcome unknown” |
| Status | `reason._tag === "StatusCodeError"`, e.g. from `filterStatusOk` or a refused `response.upgrade` | a response arrived but did not satisfy the caller's policy | branch on `reason.response.status`; distinguish a permanent `404` from a temporary `503` |
| Decode | `reason._tag` `"DecodeError"` / `"EmptyBodyError"`, or a separate `SchemaError` | body read failed, missing body, bad JSON or wrong shape | distinguish a cut-off transfer from contract drift; retrying won't fix a schema mismatch |

**Check the status before decoding the success schema.** Without `filterStatusOk`, a `404` whose body is `{ "error": "not found" }` is fed to `schemaBodyJson(Employee)` and reported as a *schema* failure — the one class that looks like your bug instead of the peer's answer. Filter first (on the client, or with `HttpClientResponse.filterStatusOk` per response), or branch with `matchStatus` and give each status its own decoder. When you do read an error body, bound it and decode it with its own schema; never echo an upstream error payload to your caller.

**Reach for it when** you need to distinguish network failures, 404s, and Schema mismatches and handle each differently.
