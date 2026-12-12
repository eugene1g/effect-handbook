# HttpApi

Describe groups of endpoints with Schemas, implement their handlers, and derive a typed client and OpenAPI document from the same definition. Renaming an endpoint breaks callers compiled against that definition. Changing a status, tightening a check, or deploying the client and server at different times can still break the wire contract without a type error.

> **Tip:** Keep the API *definition* (`HttpApi`, groups, endpoints, error schemas, middleware interfaces) in a module with **no server code**. The server implements handlers against it; clients derive from it. This lets a frontend import the exact same contract the backend serves, with zero server code crossing the boundary.

> **Official example:** Effect's release-matched [`ai-docs` HttpApi server example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/51_http-server) connects a schema-first contract, handlers, middleware, serving, and a generated client.

![Buffered request: middleware and decoding precede the handler; invalid input normally gets 400, declared errors use their own status, and ordinary defects and success encoding failures default to 500.](/diagrams/httpapi-request-lifecycle.svg)

_For a matched route with a buffered body, middleware can deny the request before decoding. Invalid input normally produces `400` before the handler runs. Declared errors use their own statuses. Once a response stream starts, later failures cannot replace its status._

Examples with local imports illustrate separate modules and variants of the compensation API, not a single file to concatenate. For a self-contained contract, handler and test, see [What each test ring proves](#what-each-test-ring-proves).

## HttpApiEndpoint

`effect/http-api/HttpApiEndpoint` — unstable

One endpoint described as data. `HttpApiEndpoint.get(identifier, path, spec)` (and `post`, `put`, `patch`, `delete`, …) declares a route whose `params`, `query`, `payload`, `success`, and `error` are all Schemas. The `identifier` becomes the handler key and client method name and is exposed as `.identifier`; do not use `.name`, which is the native function name because endpoints are callable function objects. The path string carries `:params`.

The verb decides where `payload` lives — GET uses the query string; POST, PUT, PATCH and QUERY use the body (JSON by default). `query` describes query parameters independently. Arrays accept a single value or repeated keys, so `?tag=equity` decodes to a one-element array.

**Declare the type the handler needs.** By default HttpApi derives HTTP codecs for `params`, `query`, and `headers`. With `params: { id: Schema.Int }`, the client supplies `42`, the URL carries `"42"`, and the handler gets a number. An explicit codec like `Schema.FiniteFromString` also works. `disableCodecs: true` opts out of automatic codec derivation; then your schemas must already encode to the required wire representations.

```ts
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api"
import { CompRecord, EmployeeId, RaiseInput } from "./domain/Comp.ts"
import { EmployeeNotFound } from "./domain/CompErrors.ts"

// GET an employee's comp by id: the path param must DECODE FROM a string.
const getComp = HttpApiEndpoint.get("getComp", "/employees/:id/comp", {
  params: {
    id: Schema.FiniteFromString.pipe(Schema.decodeTo(EmployeeId))
  },
  success: CompRecord,
  // Render this error as a bare 404 with no body.
  error: EmployeeNotFound.pipe(
    HttpApiSchema.asNoContent({ decode: () => new EmployeeNotFound() })
  )
})

// POST a raise: payload is the JSON request body.
const postRaise = HttpApiEndpoint.post("postRaise", "/employees/:id/raise", {
  params: {
    id: Schema.FiniteFromString.pipe(Schema.decodeTo(EmployeeId))
  },
  payload: RaiseInput,
  success: CompRecord
})
```

`HttpApiEndpoint.query` declares an HTTP `QUERY` endpoint: a safe, idempotent read whose `payload` travels in the request body like a `POST`, for searches too large or too structured for a query string. The server, the derived client, and `HttpApiTest` handle it like any other verb; OpenAPI output and CORS need attention, see [OpenApi](#openapi) and [HttpMiddleware](http-server#httpmiddleware).

```ts
import { Schema } from "effect"
import { HttpApiEndpoint } from "effect/http-api"

// Search comp bands with a structured filter in the body: QUERY /comp-bands/search
const searchBands = HttpApiEndpoint.query("searchBands", "/comp-bands/search", {
  payload: Schema.Struct({
    levels: Schema.Array(Schema.String),
    location: Schema.String
  }),
  success: Schema.Array(Schema.Struct({ level: Schema.String, midpoint: Schema.Finite }))
})
```

A literal suffix after a path parameter stays literal: `/merit-cycles/:id:close` binds `id` and keeps `:close` as literal path text. The server router, the derived client and `urlBuilder`, and the OpenAPI path (`/merit-cycles/{id}:close`) all agree on that shape.

A closed `params` schema (a struct without index signatures) must name every `:param` that starts a path segment, including those a group `.prefix()` adds. A missing one is a compile error at the endpoint (`"~missing path params"`) and, for paths the compiler cannot see, an `Error` thrown when the endpoint is built or prefixed (`missing path parameter ":id" in params schema`) — before, the placeholder was silently treated as literal text and the route never matched. Keys are compared on the schema's encoded side, so a renamed key must use the wire name. Omitting `params` entirely is still allowed and leaves the placeholders for a raw handler to read through `HttpRouter.RouteContext`.

> **Warning:** **Put the rule on the contract, not just in the handler.** With `id: Schema.String` and a pattern check hidden in the handler, the derived client cannot check that pattern. Put the [Schema check](../data/schema#schema) on `params` instead. A buffered request that fails decoding normally gets an empty `400`; an unsupported payload `Content-Type` gets `415`. A missing body media type defaults to `application/json`. [Streaming payloads](#streaming-request-payloads) validate as the handler reads.

**Reach for it when** describing a single route's typed inputs and outputs — the atom every HttpApi is built from.

## HttpApiGroup

`effect/http-api/HttpApiGroup` — unstable

Named bundle of related endpoints sharing a path prefix, middleware, and OpenAPI metadata. `HttpApiGroup.make("comp").add(...endpoints)` collects endpoints; `.prefix("/comp")` mounts them; `.middleware(Authorization)` applies middleware to the group; `.annotateMerge(OpenApi.annotations(...))` adds docs. Pass `{ topLevel: true }` to flatten a group's endpoints onto the root of the derived client.

The group normally becomes a client namespace (`client.comp.getComp({ params: { id: 42 } })`); `topLevel` changes that namespace, not the URL. **Order matters:** `.prefix` and `.middleware` transform the endpoints already added, not later additions. The same rule applies to groups on `HttpApi`. Add the members first or a later route can miss both the prefix and the authentication middleware.

```ts
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { Authorization } from "./Authorization.ts"

const getComp = HttpApiEndpoint.get("getComp", "/employees/:id")
const postRaise = HttpApiEndpoint.post("postRaise", "/employees/:id/raise")
const postGrant = HttpApiEndpoint.post("postGrant", "/employees/:id/grants")

// Our CompGroup: read comp, post a raise, record an equity grant.
export class CompGroup extends HttpApiGroup.make("comp")
  .add(getComp, postRaise, postGrant)
  .middleware(Authorization)            // auth for every endpoint in the group
  .prefix("/comp")                      // mount all under /comp
  .annotateMerge(OpenApi.annotations({  // group-level docs
    title: "Compensation",
    description: "Read comp, record raises, and grant equity"
  })) {}

// A top-level group flattens onto the client root: client.health()
export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", { success: HttpApiSchema.NoContent })
) {}
```

**Reach for it when** grouping endpoints that share a prefix or auth, or wanting a clean namespace in the generated client.

## HttpApi

`effect/http-api/HttpApi` — unstable

Root value tying groups into one API. `HttpApi.make("my-api").add(GroupA).add(GroupB)` builds it; `.annotateMerge(OpenApi.annotations(...))` adds top-level docs (title, version, license). This single object is what you serve, generate clients from, and produce OpenAPI specs from.

Keep the shared API free of server-only dependencies. Build the handlers separately, and test the generated document and responses together: a handler can still return a custom HTTP response.

```ts
import { HttpApi, OpenApi } from "effect/http-api"
import { CompGroup } from "./Comp.ts"
import { SystemApi } from "./System.ts"

export class Api extends HttpApi.make("comp-api")
  .add(CompGroup)
  .add(SystemApi)
  .annotateMerge(OpenApi.annotations({ title: "Acme Compensation API" })) {}
```

`HttpApi.ParseOptions` sets the Schema parse options (`onExcessProperty`, `errors`) that the server **and** the derived client use for every codec of an endpoint: path, query, headers, payload, success, errors, and SSE events. Annotate the API, a group, or an endpoint with `.annotate(HttpApi.ParseOptions, options)`. The most specific level wins and replaces the whole object (options are not merged), and without an annotation Schema's defaults apply (`onExcessProperty: "ignore"`). Annotate the API before passing it to `HttpApiBuilder.group` or `HttpApiBuilder.endpoint`.

```ts
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

const RaiseInput = Schema.Struct({ amount: Schema.Finite, effectiveDate: Schema.String })

// Reject unknown request fields (a mistyped `efectiveDate` is a 400, not a silent drop)
// and report every issue instead of the first one.
export class RaisesApi extends HttpApi.make("raises").add(
  HttpApiGroup.make("raises").add(
    HttpApiEndpoint.post("propose", "/raises", { payload: RaiseInput })
  )
).annotate(HttpApi.ParseOptions, { onExcessProperty: "error", errors: "all" }) {}
```

With that annotation a `POST` carrying an extra property gets `400`; without it the property is dropped and the handler runs.

`ParseOptions` is the fallback for six slot-specific annotations: `ParamsParseOptions`, `QueryParseOptions`, `HeadersParseOptions`, `PayloadParseOptions`, `SuccessParseOptions`, and `ErrorParseOptions`. Each one configures only its slot and, when unset, falls back to `ParseOptions`. Header codecs receive **all** request headers, so a blanket `onExcessProperty: "error"` also rejects undeclared ones such as `content-type`. Keep strict body parsing while leaving transport headers alone by overriding just that slot:

```ts
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

const RaiseInput = Schema.Struct({ amount: Schema.Finite, effectiveDate: Schema.String })

export class RaisesApi2 extends HttpApi.make("raises").add(
  HttpApiGroup.make("raises").add(
    HttpApiEndpoint.post("propose", "/raises", { payload: RaiseInput })
  )
)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.HeadersParseOptions, {}) {}
```

`HttpApi.RedactedNames` handles values that are only *sometimes* secret: query parameters and headers you do not want to model as `Redacted`, but that must not appear in traces. Annotate the API, a group, or an endpoint with `.annotate(HttpApi.RedactedNames, { query?, headers?, params? })`. Names are wire names after encoding, matched like `Headers.CurrentRedactedNames` (strings case-insensitively, regular expressions by test), and a string query name also covers bracketed nested keys such as `buildargs[NPM_TOKEN]`. For that endpoint they extend `UrlParams.CurrentRedactedNames` and `Headers.CurrentRedactedNames` in the `HttpApiClient` request span and the `HttpApiBuilder` server span, including failures from middleware and request decoding. The API, group, and endpoint lists are combined; the values sent and decoded are unchanged. `params` lists path parameter names, matched exactly: on the server they become the route's [`redactedParams`](http-server#httprouter), so with `params: ["token"]` the server span and the `HttpMiddleware.logger` line record `/webhooks/:token` as `/webhooks/REDACTED`, and on the client they redact the path in the request span and in `HttpClientError` messages.

You do not need to list values the schema already declares secret: a `params`, `query`, or `headers` field (or a payload field of a bodyless method such as `GET`) whose schema holds a `Redacted` — `Schema.Redacted(Schema.String)`, also inside an optional, union, or array — is redacted in client and server spans and in client errors automatically. When the slot's wire names cannot be known (a key-renaming or non-struct schema holding a `Redacted`), every name in that slot is redacted. `RedactedNames` is for values that are only *sometimes* secret or that you do not want to model as `Redacted`.

```ts
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint } from "effect/http-api"

// A signed export link and a delegation header: keep both out of client and server spans.
export const exportPayroll = HttpApiEndpoint.get("exportPayroll", "/payroll/export", {
  query: { signature: Schema.optional(Schema.String) },
  headers: { "x-delegated-for": Schema.optional(Schema.String) }
}).annotate(HttpApi.RedactedNames, {
  query: ["signature"],
  headers: ["x-delegated-for"]
})
```

Three limits: `HttpApi.addHttpApi` copies the added API's annotations onto its groups like any other annotation, so a group that sets its own `RedactedNames` replaces the API's list instead of extending it — repeat the names on the group; only URL and header span attributes use them, so `user_agent.original` and span error messages are recorded as is; and `HttpApiBuilder.endpoint` returns a handler without a route, so set `redactedParams` yourself on the route you mount it with.

**Reach for it when** assembling groups into the one definition that drives server, client, and docs.

## HttpApiSchema

`effect/http-api/HttpApiSchema` — unstable

Toolkit for describing HTTP-specific facets of a schema: status codes, content types, empty responses, and streaming. `HttpApiSchema.status(code)` pins a status; `NoContent`/`Created`/`Accepted` are ready-made empty responses; `asText({ contentType })` serves a string as text/CSV/etc.; `asNoContent({ decode })` turns an error into a bodyless response; `asMultipart` marks a payload as multipart upload; `StreamUint8Array`/`StreamSse` describe streaming bodies (raw bytes or Server-Sent Events).

**Mental model.** Domain Schemas describe *shape*; `HttpApiSchema` annotations describe *how that shape rides on HTTP*. Pipeable wrappers — `MySchema.pipe(HttpApiSchema.status(201))` — bolt HTTP semantics onto a plain Schema without changing its decoded type.

```ts
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api"
import { CompRecord } from "./domain/Comp.ts"

// Content negotiation: the same roster either as JSON OR as a CSV export.
const exportComp = HttpApiEndpoint.get("exportComp", "/export", {
  payload: { departmentId: Schema.String },
  success: [
    Schema.Array(CompRecord),
    Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/csv" }))
  ]
})

// A streamed bytes response with a pinned status and custom content type
// (e.g. a generated comp-band report).
const download = HttpApiEndpoint.get("download", "/report", {
  success: HttpApiSchema.status(206)(
    HttpApiSchema.StreamUint8Array({ contentType: "application/octet-stream" })
  )
})

// Response headers are part of the contract, visible to handlers and clients.
const PaginatedComp = HttpApiSchema.WithHeaders(
  Schema.Array(CompRecord),
  {
    "x-total-count": Schema.FiniteFromString,
    "x-next-page": Schema.optionalKey(Schema.String)
  }
)

const page = HttpApiSchema.withHeaders({
  body: [] as ReadonlyArray<typeof CompRecord.Type>,
  headers: { "x-total-count": 0 }
})
```

`HttpApiSchema.status` takes a numeric code or a status literal name from [HttpStatus](http-server#httpstatus): `RaiseInput.pipe(HttpApiSchema.status("Created"))` and `HttpApiSchema.status(201)` annotate the same thing, and the name survives code review better than a bare number.

Declaring JSON and CSV alternatives does **not** make the server negotiate `Accept`. The handler chooses which value to return; the client decodes the corresponding variant. Similarly, annotating a byte stream `206` does not implement range handling: a real partial response must select the requested bytes and supply the appropriate range headers (see [HttpStaticServer](http-server#httpstaticserver)).

`WithHeaders(bodySchema, headersSchema)` makes the success/client value a branded `{ body, headers }` pair and works for streaming success bodies too. To preserve a domain error type while encoding selected fields into HTTP headers, use `encodeToWithHeaders({ body, headers }, { decode, encode })`. Explicit `content-type` or `content-length` values override body metadata. Don't nest `WithHeaders`, declare two header variants for the same status, or combine a header variant with a plain one at the same status and content type. Plain JSON variants can share a status if the decoder can distinguish them.

Choose the SSE shape by what callers need:

- `StreamSse({ data: Schema.BigInt })` gives both handler and client a stream of **bigints**, not envelopes. The server encodes `1n` as `data: "1"` followed by a blank line. It omits `event:` because `message` is the default. OpenAPI describes the JSON wire form.
- `StreamSse({ events })` exposes `{ id?, event, data }` for named events and IDs. Use `Schema.optional(Schema.String)` for `id`; an absent key is omitted. `Sse.encoder` strips CR/LF from `id` and `event`, strips NUL from `id`, and splits multiline `data` into `data:` lines.

`keepAlive: "15 seconds"` adds periodic `: keepalive` comments until the stream ends. The event name `"effect/http-api/stream/failure"` is reserved. A mid-stream failure is encoded there as a **Cause**, including defects, not a fresh `500` response. Map failures to public data and keep internal details out of the stream. NDJSON and raw bytes lack this failure event; if completeness matters, include a final count or marker so a clean cut between records is detectable.

For code generators and other tooling that inspects declared response schemas (including those from `HttpApi.reflect`), `HttpApiSchema.getResponseEncodingSchema(schema)` returns the buffered response encoding (defaulting to JSON, and for `WithHeaders` preferring the wrapper's encoding), and `HttpApiSchema.getEncodeToWithHeadersParts(schema)` returns the declared `{ body, headers }` of an `encodeToWithHeaders` schema, or `undefined`. They read declarations, not the installed codecs: no-content schemas also report the JSON default (check `isNoContent` first), streaming and upgrade schemas are outside that contract, and a multipart encoding throws.

`StreamUint8Array` and `StreamNdjson` accept one content type or a list (`contentType: ["application/x-ndjson", "application/jsonl"]`): the first is the default response type, request streams are accepted under every entry, and OpenAPI lists each.

### Streaming request payloads

`HttpApiSchema.StreamUint8Array({ maxBytes? })` and `HttpApiSchema.StreamNdjson({ schema, maxBytes?, maxElementBytes? })` give the handler a lazy body stream. `maxBytes` has **no default**. NDJSON's `maxElementBytes` defaults to 1 MiB per UTF-8 line, excluding its terminator. A declared `Content-Length` above `maxBytes` gets `413` before the handler; otherwise limits (`HttpApiPayloadTooLarge`, `413`) and malformed lines (`HttpApiSchemaError`, `400`) surface **on pull**. These statuses apply if the failure propagates before the response starts.

For a bulk import, row 100 can fail after rows 1–99 have been written. Drain and validate before committing if the operation must be atomic, or make partial progress explicit and resumable. `HttpApiClient` supplies a stream to the transport, `HttpApiTest` passes it through, and OpenAPI marks the body with `x-effect-stream`. Check [Fetch upload support](http-client#fetchhttpclient) on the deployed host. For multipart, `asMultipart` persists files in scope; `asMultipartStream` exposes [parts](http-server#multipart) instead.

```ts
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api"

const Punch = Schema.Struct({ employeeId: Schema.String, at: Schema.String })

// Bulk time-clock import: one JSON object per line, never buffered whole.
export const importPunches = HttpApiEndpoint.post("importPunches", "/punches/import", {
  payload: HttpApiSchema.StreamNdjson({ schema: Punch, maxBytes: "100 MiB" }),
  success: Schema.Struct({ imported: Schema.Number })
})
```

### Upgrades

`HttpApiSchema.Upgrade({ protocol, headers? })` declares a raw HTTP/1.1 upgrade (not WebSocket, which it rejects). Requests without matching `Connection: Upgrade` / `Upgrade` headers get `426 Upgrade Required` before the payload is decoded. The endpoint may declare a buffered payload (not a streaming one), which is read before the `101`, and may list ordinary successes next to the upgrade, for a server that declines. The handler receives an `upgrade` function rather than a socket: `upgrade()`, or `upgrade({ headers })` when `headers` are declared, which yields the `Socket`; returning a success value after calling it is a defect. The client returns `{ headers, socket }` for a `101`, and `HttpApiClient.isUpgraded(result)` tells it apart from an ordinary success. The client closes the connection if the `101` headers fail to decode or the call is interrupted while taking it. Bun and Deno servers support only WebSocket upgrades.

Use an upgrade-capable transport at both ends: `FetchHttpClient` rejects an `Upgrade` request before sending it. Releasing the socket reader's scope closes the connection; releasing just the writer half-closes it. If the underlying client uses `HttpClient.withScope`, that scope must stay open too.

**Migration:** handlers that read `socket` from the request now call `upgrade()`. Hand-built `HttpApiClient.Upgraded` values (for example in client mocks) must include `[HttpApiClient.UpgradedTypeId]: HttpApiClient.UpgradedTypeId`, and third-party `HttpServerRequest` implementations must add `upgradeWith`.

**Reach for it when** an endpoint needs a specific status, non-JSON content type, empty body, file upload, or streaming response.

## HttpApiError

`effect/http-api/HttpApiError` — unstable

Ready-made schema-typed errors for common HTTP failures: `BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity` (422), `RequestTimeout`, `InternalServerError`, and more — each with the correct status code, plus `*NoContent` variants such as `UnprocessableEntityNoContent` for empty-body responses. Add to an endpoint's `error` list and fail with them like any yieldable error.

**Mental model.** Regular `Schema.Error` errors — they decode/encode across the wire, and a derived client gets them in its typed error channel automatically. For domain-specific failures, define your own `Schema.TaggedError` with an `httpApiStatus`.

```ts
import { Effect } from "effect"
import { HttpApiError } from "effect/http-api"

// Inside a handler: fail with a built-in error like any other.
const handler = Effect.gen(function*() {
  const budgetApproved = false
  if (!budgetApproved) {
    return yield* new HttpApiError.Conflict() // 409
  }
  return "ok"
})
```

> **Note:** **Status codes on your own errors.** Define the status on the class: `class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {}, { httpApiStatus: 404 }) {}`. The third options argument is where HttpApi reads the code from.

### Problem Details (RFC 9457)

Problem Details is opt-in; without it, built-in errors and decode failures produce the same responses as before.

- `HttpApiError.Problem<Self>()(tag, { type, status, title }, fields?)` declares a typed problem as a yieldable `Schema.Error` class rendered, documented, and decoded as `application/problem+json`. Its `_tag` stays local (`Effect.catchTag` works without `_tag` on the wire); problems that share a status are told apart by `type`; extension `fields` are validated on both sides and cannot replace `type`, `status`, or `title`. Statuses below 500 are not reported to error reporters.
- `HttpApiSchema.asProblem({ title, type? })` renders a built-in error such as `HttpApiError.NotFound` as a problem (`type` defaults to `about:blank`).
- `HttpApiMiddleware.ProblemDetails`, provided with `HttpApiMiddleware.layerProblemDetails({ includeDetails? })`, renders request decoding failures as a generic `400` `BadRequestProblem` (with per-field `errors` only when `includeDetails: true`) and response encoding failures as a `500` `InternalServerErrorProblem`, and declares both in OpenAPI and the client.

```ts
import { Effect, Layer, Schema } from "effect"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiError,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema
} from "effect/http-api"

class BudgetExceeded extends HttpApiError.Problem<BudgetExceeded>()("BudgetExceeded", {
  type: "https://comp.acme.internal/problems/budget-exceeded",
  status: 409,
  title: "The raise exceeds the remaining merit budget."
}, {
  remaining: Schema.Number
}) {}

const Raises = HttpApiGroup.make("raises").add(
  HttpApiEndpoint.post("approve", "/raises/:id/approve", {
    params: { id: Schema.String },
    success: Schema.Struct({ approved: Schema.Boolean }),
    error: [BudgetExceeded, HttpApiError.NotFound.pipe(HttpApiSchema.asProblem({ title: "Raise not found" }))]
  })
)

const Api = HttpApi.make("comp").add(Raises).middleware(HttpApiMiddleware.ProblemDetails)

const RaisesLive = HttpApiBuilder.group(Api, "raises", (handlers) =>
  handlers.handle("approve", () => Effect.fail(new BudgetExceeded({ remaining: 1200 })))
)

export const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(RaisesLive),
  Layer.provide(HttpApiMiddleware.layerProblemDetails())
)
```

### Status mapping is part of the contract

Omit `success` for an empty `204`. An explicit success schema defaults to `200`, an unannotated error schema to `500`. Use `HttpApiSchema.status` or `httpApiStatus` to change those defaults. Match the **body** too: a JSON `NotFound` and `NotFoundNoContent` both use `404`, but only the latter models an empty response.

| Situation | Status | Produced by |
| --- | --- | --- |
| A path, query, header, or buffered payload value fails its Schema, or a JSON body does not parse | `400`, empty body (a `400` problem with [Problem Details](#problem-details-rfc-9457) opted in) | HttpApi, before the handler runs |
| A body exceeds its configured limit | `413` | body reader or stream consumer; see [streaming payloads](#streaming-request-payloads) |
| The request `Content-Type` matches no declared payload encoding | `415`, plain-text body | HttpApi, before the handler runs |
| No route matches | `404`, empty body | `HttpRouter` |
| Credential absent, malformed, expired, or revoked | `401` | your authentication middleware |
| Authenticated, but this actor may not perform this action on this tenant's resource | `403` | your use case or handler |
| The addressed resource does not exist | `404` | a declared error |
| State or idempotency conflict: duplicate key, stale version, raise already approved | `409` | a declared error |
| Well-formed input that current state rejects: salary outside the level's band | `422` | a declared error |
| A buffered success body or response headers fail encoding | `500`, empty body by default | HttpApi — reported to `ErrorReporter` |
| An ordinary unhandled defect before the response starts | `500`, empty body | default server fallback |
| Interruption alone: client disconnect / server interruption | `499` / `503` | `HttpServerError.causeResponse`; not a guarantee a peer receives it |

- **Only a query that succeeded and returned nothing is "not found".** A timeout, an exhausted pool, a permission error, or a malformed row is an infrastructure fault; rendering it as `404` or `409` makes clients act on a lie. Translate storage failures at the repository ([SqlError](sql#sqlerror)) and let the rest become `500`.
- **Do not `Effect.die` an expected failure to shrink a union.** Convert to a defect only what no caller could act on at this edge — as the [handler example](#httpapibuilder) does for a `BandViolation` that a read cannot produce. A `BandViolation` the UI must display belongs in the endpoint's `error` list.
- **Distinguish request and response schema failures.** `HttpApiSchemaError` for invalid input is ignored by `ErrorReporter`; kinds `Body` and `ResponseHeaders` describe server encoding faults and are reported. `HttpApiMiddleware.layerSchemaErrorTransform` can change their rendering. Encoding a failed handler's error is separate: the declared error schema takes precedence, then an [HttpServerRespondable](http-server#httpserverrespondable) error may render itself; otherwise the encoding failure becomes a defect.
- **Do not serialize arbitrary defects.** The default empty `500` is a fallback, not a sanitizer for custom responses, respondable defects or SSE failure events. Keep private diagnostics in server-side reporting.
- **Interruption is not a failure response.** A disconnect interrupts the request fiber (`499` is for your access log only — nobody receives it); do not catch it, retry it, or count it as an error rate.
- **The implicit `400` is not in the contract until you declare it.** `OpenApi.fromApi` lists only declared statuses, and a derived client sees an undeclared `400` as an `HttpClientError`. Add `HttpApiError.BadRequestNoContent` to `error` wherever inputs are validated; the client then fails with a typed `BadRequest` and the document lists `400`. To answer decode failures with your own body instead, implement a middleware with `HttpApiMiddleware.layerSchemaErrorTransform(service, (schemaError, { endpoint, group }) => ...)`.
- **A public error value is an output surface.** Its encoding determines what reaches clients; logging and reporting can expose additional fields. Keep driver messages, SQL text, stack traces and internal causes out of public schemas.

When a use case fails with a union wider than the endpoint declares, translate it with an exhaustive matcher so that a new member is a compile error rather than a silent `500`:

```ts
import { Data, Effect, Match, Schema } from "effect"

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String },
  { httpApiStatus: 404 }
) {}

class RaiseAlreadyApproved extends Schema.TaggedError<RaiseAlreadyApproved>()(
  "RaiseAlreadyApproved",
  { raiseId: Schema.String },
  { httpApiStatus: 409 }
) {}

// Internal: carries a driver cause, so it is never declared on an endpoint.
class RepositoryError extends Data.TaggedError("RepositoryError")<{
  readonly operation: string
  readonly cause: unknown
}> {}

type ApproveFailure = EmployeeNotFound | RaiseAlreadyApproved | RepositoryError

// No wildcard branch: adding a member to ApproveFailure stops this from compiling.
const toPublicError = Match.type<ApproveFailure>().pipe(
  Match.tagsExhaustive({
    EmployeeNotFound: (error) => Effect.fail(error),
    RaiseAlreadyApproved: (error) => Effect.fail(error),
    // The HTTP edge is the last owner of an infrastructure fault: a sanitized 500,
    // with the full Cause in the server log.
    RepositoryError: (error) => Effect.die(error)
  })
)

declare const approveRaise: (raiseId: string) => Effect.Effect<void, ApproveFailure>

// Effect<void, EmployeeNotFound | RaiseAlreadyApproved>
export const approveRaiseHandler = (raiseId: string) =>
  approveRaise(raiseId).pipe(Effect.catch(toPublicError))
```

**Reach for it when** an endpoint needs a standard HTTP error without hand-rolling the status mapping.

## ProblemDetails

`effect/http/ProblemDetails` — unstable

The RFC 9457 value layer underneath HttpApi's [problem support](#problem-details-rfc-9457), usable from a plain `HttpRouter` too. `ProblemDetails.contentType` is `application/problem+json`, `blankType` is `about:blank`, `ProblemDetails.Schema` is a lenient codec for a problem object (`type`, `status`, `title`, `detail`, `instance`, plus extension members) that follows RFC 9457 when decoding (a missing `type` becomes `about:blank`, wrong-typed standard members are dropped, unknown members are kept as extensions), and `ProblemDetails.toResponse(problem)` builds the `application/problem+json` response with the problem's `status` (or `500` when absent).

```ts
import { Effect } from "effect"
import { HttpRouter, ProblemDetails } from "effect/http"

export const MaintenanceRoute = HttpRouter.add("POST", "/payroll/run", () =>
  Effect.succeed(ProblemDetails.toResponse({
    type: "https://comp.acme.internal/problems/maintenance",
    status: 503,
    title: "Payroll runs are paused for maintenance."
  })))
```

## HttpApiSecurity

`effect/http-api/HttpApiSecurity` — unstable

`HttpApiSecurity.bearer`, `http({ scheme })` for a custom HTTP scheme, `apiKey({ key, in })` (header/query/cookie) and `basic` describe how to extract credentials and document them in OpenAPI. Basic supplies a username and a redacted password; the other schemes supply a `Redacted` credential.

Several schemes in **one** middleware are alternatives: a typed authentication failure tries the next scheme, but a failure from the wrapped handler is propagated, not retried. **Separate** security middlewares wrap one another, so each must allow the request through.

> **Warning:** **A security scheme extracts and documents; it verifies nothing.** When the header, cookie, or query key is absent or malformed, the middleware still runs and receives an *empty* credential (`Redacted.make("")`, or an empty `username`/`password` for `basic`). Rejecting it — and checking signature, expiry, issuer, audience, and revocation — is the middleware's job.

**Reach for it when** protecting endpoints and wanting both runtime credential extraction and accurate security docs from one declaration.

## HttpApiMiddleware

`effect/http-api/HttpApiMiddleware` — unstable

Middleware for the declarative world, defined as a typed service. `HttpApiMiddleware.Service` declares what the middleware `provides` to downstream handlers (e.g. a `CurrentUser` service), what it `requires`, the `error` it can raise, and an optional `security` scheme. The definition lives next to the API (no implementation); the server supplies a `Layer` that implements it; clients supply a `layerClient` to inject credentials.

**Mental model.** Auth-as-a-service. Because middleware can *provide* a service, an auth middleware can decode a bearer token and inject the authenticated user into context — downstream handlers just `yield* CurrentUser`. The provides/requires types are tracked: forgetting to wire a middleware is a compile error, not a runtime failure.

```ts
import { Context, Schema } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import type { Employee } from "../domain/Comp.ts"

// The service the middleware injects for downstream endpoints — the
// authenticated HRBP/manager driving the comp change.
export class CurrentUser extends Context.Service<CurrentUser, Employee>()(
  "comp/Authorization/CurrentUser"
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
  { httpApiStatus: 401 }
) {}

// Definition only — no implementation here.
export class Authorization extends HttpApiMiddleware.Service<Authorization, {
  provides: CurrentUser  // downstream handlers can read CurrentUser
  requires: never
}>()("comp/Authorization", {
  requiredForClient: true,                  // clients must inject credentials too
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized
}) {}
```

The server implements it as a Layer — validates the credential and `provideService`s the context:

```ts
import { Effect, Layer, Redacted } from "effect"
import { Authorization, CurrentUser, Unauthorized } from "./Authorization.ts"
import { Employee, EmployeeId } from "../domain/Comp.ts"

export const AuthorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function*() {
    return Authorization.of({
      bearer: Effect.fn(function*(httpEffect, { credential }) {
        if (Redacted.value(credential) !== "hrbp-token") {
          return yield* new Unauthorized({ message: "Invalid bearer token" })
        }
        // Inject the user for every endpoint that runs after this middleware.
        return yield* Effect.provideService(
          httpEffect,
          CurrentUser,
          new Employee({ id: EmployeeId.make(1), name: "Dana HRBP", level: 6, baseSalary: 0 })
        )
      })
    })
  })
)
```

On the client, `HttpApiMiddleware.layerClientSecurity(Middleware, key, credential)` implements a `requiredForClient` middleware from its own declaration: it runs the `credential` effect for every request and encodes the result the way the security scheme named `key` says — `Authorization: Bearer …`, `Basic …`, or the declared API-key header, query parameter, or cookie — so the client never repeats the scheme's name or location. The credential effect may fail only with the middleware's client error, and its requirements become the layer's. For anything conditional (no credential while signed out, a token refresh first), write `layerClient` yourself and call `HttpApiClient.securityEncode(request, Middleware.security.bearer, token)` to apply the same encoding. Two cautions: browser `fetch` forbids setting a `Cookie` header, so cookie-located keys work only outside browsers, and a custom API-key header name must be added to `Headers.CurrentRedactedNames` to stay out of traces.

```ts
import { Context, Effect, Redacted } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"

class PayrollAuth extends HttpApiMiddleware.Service<PayrollAuth>()("comp/PayrollAuth", {
  requiredForClient: true,
  security: { apiKey: HttpApiSecurity.apiKey({ key: "x-payroll-key", in: "header" }) }
}) {}

class PayrollKey extends Context.Service<PayrollKey, Redacted.Redacted<string>>()("comp/PayrollKey") {}

// Sends `x-payroll-key: <key>` on every request, exactly where the declaration says.
export const PayrollAuthClient = HttpApiMiddleware.layerClientSecurity(PayrollAuth, "apiKey", PayrollKey)
```

### Authentication is not authorization

The `AuthorizationLayer` above compares the token with a literal to keep the wiring visible. A real one answers two questions, with two owners and two statuses. **Authentication** ("who is calling?") belongs to the middleware and fails with `401`. **Authorization** ("may this actor do this, to this resource, in this tenant?") belongs to the use case and fails with `403`. Holding a valid token, reaching a route, or appearing in the OpenAPI document authorizes nothing.

| Step | Owner | Rule |
| --- | --- | --- |
| Extract the credential | `HttpApiSecurity` scheme | Keep it `Redacted`; call `Redacted.value` only inside the verifier. |
| Verify it | middleware, through a verifier service | Signature or opaque-token lookup, expiry, issuer/audience, revocation. An empty or invalid credential is one non-revealing `401`. |
| Provide a principal | middleware (`provides`) | A **narrow, decoded** value — actor id, tenant, permissions — never the raw token or unverified claims. |
| Authorize the operation | use case or handler | Check the concrete actor · action · tenant · resource on every call; fail with a declared `403`. |

```ts
import { Context, Effect, Layer, type Redacted, Schema } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"

// What handlers may know about the caller: verified facts only.
export class CurrentPrincipal extends Context.Service<CurrentPrincipal, {
  readonly actorId: string
  readonly tenantId: string
  readonly permissions: ReadonlySet<string>
}>()("comp/CurrentPrincipal") {}

export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()(
  "Unauthenticated",
  {},
  { httpApiStatus: 401 }
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  {},
  { httpApiStatus: 403 }
) {}

export class Authentication extends HttpApiMiddleware.Service<Authentication, {
  provides: CurrentPrincipal
}>()("comp/Authentication", {
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthenticated
}) {}

// The verifier is a capability: a JWKS check, a session lookup, or a test fake.
export class TokenVerifier extends Context.Service<TokenVerifier, {
  readonly verify: (
    token: Redacted.Redacted<string>
  ) => Effect.Effect<CurrentPrincipal["Service"], Unauthenticated>
}>()("comp/TokenVerifier") {}

export const AuthenticationLive = Layer.effect(
  Authentication,
  Effect.gen(function*() {
    const verifier = yield* TokenVerifier
    return Authentication.of({
      // A missing header arrives here as an empty credential; the verifier must reject it.
      bearer: Effect.fn(function*(httpEffect, { credential }) {
        const principal = yield* verifier.verify(credential)
        return yield* Effect.provideService(httpEffect, CurrentPrincipal, principal)
      })
    })
  })
)

// Authorization runs per operation, against the resource the request names.
export const authorize = Effect.fn("authorize")(function*(action: string, tenantId: string) {
  const principal = yield* CurrentPrincipal
  if (principal.tenantId !== tenantId || !principal.permissions.has(action)) {
    return yield* new Forbidden()
  }
  return principal
})
```

A handler for `POST /tenants/:tenantId/raises/:id/approve` starts with `yield* authorize("raise:approve", params.tenantId)` and declares `Forbidden` in the endpoint's `error`. Once the route matches, a missing credential plus a schema-invalid `:id` gets `401`, not `400`, because **middleware wraps request decoding**. With valid credentials and valid input but the wrong tenant, the handler starts and its first check fails with `403` before the mutation runs.

- **Declare a middleware's error once, on the middleware.** It reaches the derived client's error channel and the OpenAPI responses of every endpoint it covers; repeating it on each endpoint is noise.
- **Never infer authorization** from route possession, a documented security scheme, an unverified claim, a phantom type, or a cast. Audit system actors and "internal" bypass paths the same way as user calls.
- **Test every denial independently**: no credential, bad credential, wrong tenant, missing permission, and the success path each get their own assertion, plus one that a secret canary appears in neither the response body nor the captured log output.
- If the `401` needs a `WWW-Authenticate` challenge, fold the header into the error with `HttpApiSchema.encodeToWithHeaders` (see [HttpApiSchema](#httpapischema)).

**Reach for it when** you need auth (or any cross-cutting concern) that both decodes credentials and provides typed context to handlers, with wiring checked at compile time.

## HttpApiBuilder

`effect/http-api/HttpApiBuilder` — unstable

The server side — where handlers are implemented. `HttpApiBuilder.group(api, "comp", build)` gives a typed `handlers` object whose `.handle("name", impl)` only accepts endpoints in that group, with inputs (`params`, `query`, `payload`) already decoded and return type constrained to the endpoint's `success`/`error`. `HttpApiBuilder.layer(api, { openapiPath })` turns the implemented API into router routes (and optionally publishes the OpenAPI JSON).

`handleRaw` skips **payload decoding only**: middleware and declared params, headers and query still run. Use it when you need the original body, for example to verify a webhook before parsing it. Both `handle` and `handleRaw` can return a custom `HttpServerResponse` instead of a success value. That bypasses the success encoder; you own the status, media type and body, and the derived client will still expect the declared contract.

For a larger group, `handlers.handleAll({ endpointId: handler, ... })` registers an exhaustively typed identifier-keyed object in one call. It avoids a long fluent chain while preserving the same duplicate/missing-handler checks.

```ts
import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../../api/Api.ts"
import { CurrentUser } from "../../api/Authorization.ts"
import { CompService } from "../CompService.ts"

export const CompApiHandlers = HttpApiBuilder.group(
  Api,
  "comp",
  Effect.fn(function*(handlers) {
    const comp = yield* CompService // your comp/HRIS service

    return handlers
      // Inputs are already decoded: `params`, `payload` are typed.
      .handle("getComp", ({ params }) =>
        // EmployeeNotFound is declared on the endpoint, so let it through;
        // anything unexpected becomes a 500.
        comp.getComp(params.id).pipe(
          Effect.catchTag("BandViolation", Effect.die)
        ))
      .handle("postRaise", Effect.fn(function*({ params, payload }) {
        // BandViolation (salary outside the level's band) is a declared error.
        return yield* comp.recordRaise(params.id, payload)
      }))
      .handle("postGrant", ({ payload }) => comp.recordGrant(payload).pipe(Effect.orDie))
      // The Authorization middleware provided CurrentUser — just read it.
      .handle("me", () => CurrentUser)
  })
).pipe(
  Layer.provide([CompService.layer, AuthorizationLayer])
)
```

`HttpApiBuilder.handler(api, groupId, endpointId, f)` defines one endpoint callback outside the `group` builder. It returns `f` unchanged, but infers the request shape, the allowed success and error types, and the callback's service requirements from the endpoint — so large groups can keep one handler per module and still register them with `handlers.handle`.

```ts
import { Effect, Schema } from "effect"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

class CompRecord extends Schema.Class<CompRecord>("CompRecord")({
  employeeId: Schema.String,
  baseSalary: Schema.Finite
}) {}

class Api extends HttpApi.make("comp-api").add(
  HttpApiGroup.make("comp").add(
    HttpApiEndpoint.get("getComp", "/employees/:id/comp", {
      params: { id: Schema.String },
      success: CompRecord
    })
  )
) {}

declare const loadComp: (employeeId: string) => Effect.Effect<CompRecord>

// `params.id` is a string and the result must be a CompRecord — no annotations needed.
export const getComp = HttpApiBuilder.handler(Api, "comp", "getComp", ({ params }) => loadComp(params.id))

export const CompHandlers = HttpApiBuilder.group(Api, "comp", (handlers) => handlers.handle("getComp", getComp))
```

Assemble the server: provide each group's handler Layer to `HttpApiBuilder.layer`, mount docs, and serve.

```ts
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api"
import { createServer } from "node:http"

const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide([CompApiHandlers, SystemApiHandlers])
)
const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })

const ServerLayer = HttpRouter.serve(Layer.mergeAll(ApiRoutes, DocsRoute)).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 }))
)

Layer.launch(ServerLayer).pipe(NodeRuntime.runMain)
```

`HttpApiBuilder.layer` rejects two endpoints with the same method and path, naming both; declare request variants of one operation as a single endpoint with a payload union. An undeclared error that implements `HttpServerRespondable` renders its own response when error-schema encoding fails (oversized multipart streaming uploads answer `413`), while declared error schemas keep precedence.

### Handlers are lazy adapters

A handler translates one decoded request into one use-case call and returns the Effect. Keep everything else out.

- **Return an Effect; never run one.** No `Effect.runPromise`, no `ManagedRuntime`, no nested runtime inside a handler — the request fiber must own the work so that a disconnect or shutdown interrupts it ([HTTP Server](http-server#request-work-stays-in-the-request-fiber) shows the proof).
- **Depend on use-case services, not infrastructure.** A handler that yields `SqlClient` or builds an `HttpClient` has absorbed persistence and tenancy policy that no other entry point (RPC, CLI, workflow) will share.
- **Keep public DTOs separate from persistence models.** The endpoint's `success` schema is a published contract; a table row is not. Map between them in the use case or repository.
- **Translate errors at this edge, exhaustively** ([status mapping](#status-mapping-is-part-of-the-contract)), and authorize before acting ([authentication is not authorization](#authentication-is-not-authorization)).

**Reach for it when** implementing the server for an `HttpApi` — this is the only place handlers live.

## HttpApiClient

`effect/http-api/HttpApiClient` — unstable

Fully typed client derived from your API definition — no codegen. `HttpApiClient.make(Api, { transformClient })` produces an object mirroring your groups and endpoints: `client.comp.getComp({ params: { id } })` returns `Effect<CompRecord, EmployeeNotFound | ...>` with request encoding, middleware, and response decoding handled. Path params, query, and payload go under named keys: `{ params: { id }, payload: { ... } }`. `transformClient` sets the base URL and adds retries by composing the underlying `HttpClient`.

If middleware declares `requiredForClient: true`, supply its client Layer when building the client. Keep the transport's non-2xx responses intact: `HttpClient.filterStatusOk` would fail on `404` before HttpApi can decode it to `EmployeeNotFound`.

> **Warning:** The example uses only reads, but `transformClient` applies the retry policy to **every** method, including writes. Don't call mutations through that policy unless the server deduplicates them and the body can be replayed. For a mixed API, leave retries off the shared client and apply a bounded retry only to replay-safe calls.

```ts
import { Context, Effect, flow, Layer, Schedule } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api"
import { Api } from "./api/Api.ts"
import { Authorization } from "./api/Authorization.ts"

// Client-side implementation of the required Authorization middleware: inject a token.
const AuthorizationClient = HttpApiMiddleware.layerClient(
  Authorization,
  Effect.fn(function*({ next, request }) {
    return yield* next(HttpClientRequest.bearerToken(request, "hrbp-token"))
  })
)

export class ApiClient extends Context.Service<ApiClient, HttpApiClient.ForApi<typeof Api>>()(
  "comp/ApiClient"
) {
  static readonly layer = Layer.effect(
    ApiClient,
    HttpApiClient.make(Api, {
      transformClient: (client) =>
        client.pipe(
          HttpClient.mapRequest(flow(HttpClientRequest.prependUrl("http://localhost:3000"))),
          HttpClient.retryTransient({ schedule: Schedule.exponential(100), times: 3 })
        )
    })
  ).pipe(
    Layer.provide(AuthorizationClient),   // required because requiredForClient: true
    Layer.provide(FetchHttpClient.layer)  // the underlying HttpClient implementation
  )
}

// Calling it is just Effect. Types mirror the API end-to-end.
export const callApi = Effect.gen(function*() {
  const client = yield* ApiClient
  // Path params live under `params`; the result is typed CompRecord.
  const comp = yield* client.comp.getComp({ params: { id: 42 } })
  yield* client.health() // SystemApi was topLevel -> method sits at the root
  return comp
}).pipe(Effect.provide(ApiClient.layer))
```

Options and per-call controls worth knowing:

| Need | Use |
| --- | --- |
| Point the client at a host or base path | `HttpApiClient.make(Api, { baseUrl: "https://hr.acme.internal/api/v2" })` — shorter than a `prependUrl` transform |
| The status or headers as well as the decoded value | pass `responseMode: "decoded-and-response"` (a `[value, response]` tuple) or `"response-only"` in the call's request object; the default is `"decoded-only"` |
| A link or redirect target without executing a request | `HttpApiClient.urlBuilder(Api, { baseUrl })` mirrors the client's shape and returns strings: `urls.comp.getComp({ params, query })`. Params and query are encoded through the endpoint schemas, and a base URL's pathname is kept |
| Stricter or exhaustive decoding of responses | the same [`HttpApi.ParseOptions`](#httpapi) annotation (or its per-slot variants) the server reads also configures the client's request encoders and response decoders |
| Decode a raw response later, for example after `responseMode: "response-only"` | `HttpApiClient.decodeResponse(Api, { group, endpoint })` builds a reusable decoder that applies the endpoint's declared success and error schemas (undeclared statuses fail with a `DecodeError` described as `undeclared status code`); build it once and run it inside the scope that owns the response |
| A larger SSE event budget for one `StreamSse` endpoint | `sseOptions: { maxEventSize }` in that call's request object; the default cap is 10 MiB per pending event |
| A client for one `HttpApiGroup` that no `HttpApi` declares (a shared group, a third-party contract) | `HttpApiClient.fromGroup(Group, { baseUrl?, transformClient?, transformResponse? })` returns the group's methods directly (`client.run()`, not `client.group.run()`); building it requires `HttpClient` and any required client middleware, while its methods need only their schemas' services |
| Credentials for a `requiredForClient` middleware without hand-encoding them | [`HttpApiMiddleware.layerClientSecurity`](#httpapimiddleware), or `HttpApiClient.securityEncode` inside your own `layerClient` |
| Find an endpoint's calls in traces | each call's client span is named after the method and declared path, group prefix included (`GET /comp/employees/:id`), and records that path as `url.template` |

Buffered request values are encoded before dispatch, so a failed check can produce a local `SchemaError` without calling the server. Streaming input is different: encoding an element can fail during upload. For responses the client looks up the declared status first. When there are distinct decoders at that status it selects by normalized `Content-Type`; a single decoder is used without that check.

| Wire result in decoded mode | What the caller sees |
| --- | --- |
| Declared `404`, matching error body | Typed failure such as `EmployeeNotFound` |
| Declared `404`, malformed error body | A cause combining `HttpClientError` (`StatusCodeError`) with the decode failure |
| Undeclared `404` or even undeclared `200` | `HttpClientError` (`DecodeError`, `undeclared status code`) |
| Declared JSON success, malformed JSON or wrong shape | `SchemaError` from the buffered decoder |
| Streaming success | A stream; reading it can still fail after the call succeeds |

`response-only` bypasses status and body decoding; consume or release the body yourself. `decoded-and-response` does not make a second copy of the body. For explicit ownership use `HttpApiClient.makeWith(Api, { httpClient: HttpClient.withScope(client), baseUrl })` and keep the call and body consumption inside the [same scope](http-client#response-lifetimes-and-withscope).

Path parameters equal to `.` or `..` are rejected so they cannot rewrite the request path through URL normalization, and path-parameter regex constraints are not emitted into client URLs or OpenAPI paths.

**Migration:** client spans used to be named after the method alone (`GET`). Update dashboards, alerts, and sampling rules to the `GET /comp/employees/:id` form or to `url.template`, or provide `HttpClient.SpanNameGenerator` with `(request) => request.method` to keep the old names ([HTTP client tracing](http-client#tracing-span-names-and-baggage)).

**Reach for it when** consuming an `HttpApi` from another service or frontend and wanting a typed client derived from the shared contract.

## HttpApiClientError

`effect/http-api/HttpApiClientError` — unstable

`HttpApiClientError.wrap(effect)` replaces `HttpClientError` and `Schema.SchemaError` failures with a serializable `HttpApiClientError { kind, status? }`. Other errors pass through unchanged. `kind` is the HTTP reason tag or `"SchemaError"`. Only an `HttpClientError` carrying a response supplies `status`: a malformed success can become `SchemaError` **without** `200`, while a malformed declared error keeps `StatusCodeError` **with** its status. The encoded wrapper omits URL, headers, body and cause; review the separate domain errors before sending those to a browser.

```ts
import { Effect, Schema } from "effect"
import { HttpApi, HttpApiClient, HttpApiClientError, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

const Api = HttpApi.make("Api").add(
  HttpApiGroup.make("todos").add(HttpApiEndpoint.get("list", "/todos", { success: Schema.Array(Schema.String) }))
)

// Fails with HttpApiClientError only; no request or response details leak.
export const listTodos = Effect.gen(function*() {
  const client = yield* HttpApiClient.make(Api, { baseUrl: "http://todos.internal" })
  return yield* HttpApiClientError.wrap(client.todos.list())
})
```

Keep the full `HttpClientError` where server code logs or retries the failure; wrap at the boundary that serializes it. [`UiHttpApi`](../systems/ui#uihttpapi) applies `wrap` for you.

## OpenApi

`effect/http-api/OpenApi` — unstable

OpenAPI 3.1 generator and annotation toolkit. `OpenApi.fromApi(api)` returns a complete spec object derived from endpoints, schemas, errors, and security. `OpenApi.annotations({ title, version, description, license, ... })` attaches metadata; services (`OpenApi.Title`, `Version`, `Servers`, `Summary`, `Deprecated`, `Exclude`, `Transform`) override anything down to a single parameter. When several security middlewares are stacked on an endpoint, the document requires all of them (one combined security requirement), matching the server; optional parameters and headers are not marked nullable, and `includeAnnotationKey` copies selected custom schema annotations (such as `x-*` vendor extensions) into the output.

OpenAPI describes the declared wire contract, not runtime behavior inferred from handlers. It cannot discover an undeclared status on a custom response. Results are fresh clones even when the compiler cache is hit, so mutating one returned spec does not contaminate a later `fromApi` call.

```ts
import { OpenApi } from "effect/http-api"
import { Api } from "./api/Api.ts"

// The raw spec object — serve it, write it to a file, feed it to codegen tools.
const spec = OpenApi.fromApi(Api)
```

Typically you don't call `fromApi` yourself — passing `openapiPath` to `HttpApiBuilder.layer` publishes it, and Swagger/Scalar layers consume it. Annotate at any level: `HttpApi.make(...).annotateMerge(OpenApi.annotations({ title, version }))` for the whole API, or equivalently on a group or endpoint.

Facts that decide how you use the document:

- **Each model owns its own artifact.** A value Schema knows a shape, so [`Schema.toJsonSchemaDocument`](../data/schema-tooling#jsonschema) yields a *JSON Schema* for config validation, structured-output prompts, or cross-language payload codegen. Methods, paths, parameter locations, statuses, per-endpoint errors, security, and media types live only on the assembled `HttpApi`, so the *OpenAPI* document must come from `OpenApi.fromApi`. Feeding either generator the other model produces a document missing exactly the facts the other owns — and a JSON Schema is not "the OpenAPI".
- **Objects are closed here, open there.** `fromApi` generates object schemas with `onExcessProperty: "error"`, so struct bodies carry `additionalProperties: false`. A bare `Schema.toJsonSchemaDocument` call leaves objects open (`additionalProperties: true`) unless you pass the same option. Decoding is a separate matter: by default the server decodes with Schema's default parse options, so an unknown request property is dropped before the handler sees the payload, not rejected. To make the server enforce what the document advertises, annotate the API with [`HttpApi.ParseOptions`](#httpapi) `{ onExcessProperty: "error" }`.
- **`QUERY` operations sit under an extension.** OpenAPI 3.1 has no `query` field, so `fromApi` emits an [`HttpApiEndpoint.query`](#httpapiendpoint) operation under `paths[path]["x-oai-additionalOperations"].QUERY`. Swagger UI, Scalar, and generators that do not read that extension will not show it; `@effect/openapi-generator` reads both the extension and OpenAPI 3.2's native `query` field.
- **Only identified schemas become components.** A schema with an `identifier` annotation is emitted once under `components.schemas` and referenced by `$ref`; anonymous structs are inlined at each use. A `Schema.Class` named `CompRecord` appears as `CompRecordEncoded`, because the document describes the encoded side. Name the DTOs you want codegen tools to reuse.
- **Path parameters are always required** in OpenAPI. Query parameters and headers use the encoded field's optionality; an optional key is not the same as a required nullable value.
- **Generation is deferred.** The `openapiPath`, Swagger, and Scalar routes build the document on the first request and memoize it, so startup stays cheap — and a generation defect (duplicate `operationId`, conflicting security scheme, invalid component key) surfaces on that first request, not at boot. Call `OpenApi.fromApi(Api)` in a test to move the failure into CI.
- **Overrides apply last.** Endpoint-level `OpenApi.Override` and `OpenApi.Transform` annotations run after schema generation, so a transform sees — and may rewrite — the finished operation, including its generated request and response schemas.
- **Assert semantics, not snapshots.** Check the facts a consumer depends on — path, method, parameter locations, security requirement, media types, each declared status — instead of snapshotting the whole document, whose key order and component layout are not a contract.

Official guide: [Schema to JSON Schema](https://effect.website/docs/v4/schema/json-schema) — how `identifier` annotations become shared definitions (its "Generation Options" section describes an `additionalProperties` option; HttpApi uses `onExcessProperty` instead).

**Reach for it when** you need an OpenAPI document for external consumers, codegen, or API gateways based on your declared endpoints.

## HttpApiSwagger

`effect/http-api/HttpApiSwagger` — unstable

Mounts Swagger UI for your API. `HttpApiSwagger.layer(Api, { path: "/docs" })` serves the interactive Swagger explorer (with a working "Authorize" button if security is declared) at the chosen path, backed by the generated OpenAPI spec. Merge the Layer alongside your API routes.

```ts
import { HttpApiSwagger } from "effect/http-api"
import { Api } from "./api/Api.ts"

const SwaggerRoute = HttpApiSwagger.layer(Api, { path: "/docs" })
```

**Reach for it when** you want the familiar Swagger UI with zero extra wiring.

## HttpApiScalar

`effect/http-api/HttpApiScalar` — unstable

Same idea as Swagger, rendered with [Scalar's](https://github.com/scalar/scalar) modern API reference UI. `HttpApiScalar.layer(Api, { path: "/docs" })` bundles the Scalar script inline; `HttpApiScalar.layerCdn(Api, { path, version })` loads it from a CDN. Both serve the generated OpenAPI spec.

Scalar configuration (the `scalar` option of either layer) supports `authentication.preferredSecurityScheme` (a scheme name, alternatives, nested combinations, or `null`) to choose the initially selected authentication UI. It changes the explorer's preference, not the API's security requirements or the server's credential verification. `agent: { disabled: true }` hides Scalar's Ask AI controls. `customFetch` is a string of browser JavaScript (a function expression) that Scalar uses for documents and test requests; it is written into the page unescaped, so build it only from trusted constants. The bundled script's request examples carry only the headers the document declares, with no implicit `Accept: */*`.

```ts
import { HttpApiScalar } from "effect/http-api"
import { Api } from "./api/Api.ts"

const DocsRoute = HttpApiScalar.layer(Api, { path: "/docs" })
```

**Reach for it when** you want a modern docs page instead of Swagger UI — same effort, nicer result.

## HttpApiTest

`effect/http-api/HttpApiTest` — unstable

In-memory testing — no socket, no port. `HttpApiTest.groups(Api, ["comp"])` wires selected groups' handlers to a generated client through the *real* request encoding, routing, response encoding, and client decoding pipeline, then returns the typed client. Call endpoints exactly as in production and assert on results. Unselected groups get placeholder handlers that fail if called, keeping tests scoped.

Supply the selected groups' handlers, the API's middleware (including required client middleware), platform services and a `Scope`. Each call gets a child request scope. A streamed response keeps it open through body consumption; the client scope closes any unread bodies. Streaming uploads are pulled as the handler reads. The test transport does not simulate a socket disconnect or draining an unread upload.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { Etag, HttpPlatform } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { Api } from "./api/Api.ts"
import { CompApiHandlers } from "./server/Comp/http.ts"

// HttpApiBuilder needs these platform services; FileSystem can be a noop in tests.
const TestServices = Layer.mergeAll(Path.layer, Etag.layerWeak, HttpPlatform.layer).pipe(
  Layer.provideMerge(FileSystem.layerNoop({}))
)

it.layer(TestServices)("Comp API", (it) => {
  it.effect("reads an employee's comp", () =>
    Effect.gen(function*() {
      const client = yield* HttpApiTest.groups(Api, ["comp"]).pipe(
        Effect.provide(CompApiHandlers)
      )
      const comp = yield* client.comp.getComp({ params: { id: 1 } })
      assert.strictEqual(comp.employeeId, 1)
    }))
})
```

`HttpServer.layerServices` is the ready-made equivalent of the `TestServices` Layer above (`Path`, a weak `Etag` generator, `HttpPlatform`, and a no-op `FileSystem`). The harness also runs registered pre-response handlers, so headers and cookies added with `HttpEffect.appendPreResponseHandler` or `HttpApiBuilder.securitySetCookie` are visible on the test response.

### What each test ring proves

| Ring | Drive it with | Proves | Does not prove |
| --- | --- | --- | --- |
| 1. Compile | `tsc` over the API, the complete handler Layers, the derived client, and the root Layer | the contract, handlers, and wiring agree | any runtime behavior |
| 2. Document | targeted assertions on `OpenApi.fromApi(Api)` | published paths, parameters, security, media types, and statuses | that the server behaves that way |
| 3. In process | `HttpApiTest.groups` | codecs, routing, middleware, status mapping, typed errors | arbitrary wire input, sockets, disconnects |
| 4. Raw requests | `HttpRouter.toWebHandler` with a hand-built `Request`; a real listener on port `0` for socket tests | malformed JSON, wrong `Content-Type`, bad headers, invalid params, streaming; only a listener proves disconnect and port release | that the deployed artifact starts |
| 5. Artifact | the built bundle or container, launched as in production | packaging, config, and startup | — |

A direct call to a service method is evidence about that service, not about HTTP. To show *where* validation lives, send an invalid value over the raw wire and assert both the `400` and that the dependency behind the handler was never touched:

```ts
import { assert, it } from "@effect/vitest"
import { Context, Effect, Layer, Ref, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

const EmployeeId = Schema.String.check(Schema.isPattern(/^E-\d{4}$/)).pipe(Schema.brand("EmployeeId"))
const CompRecord = Schema.Struct({ employeeId: EmployeeId, baseSalary: Schema.Finite })

class Api extends HttpApi.make("comp-api").add(
  HttpApiGroup.make("comp").add(
    HttpApiEndpoint.get("getComp", "/employees/:id/comp", {
      params: { id: EmployeeId }, // the rule lives on the contract
      success: CompRecord
    })
  )
) {}

class CompRepository extends Context.Service<CompRepository, {
  readonly find: (id: typeof EmployeeId.Type) => Effect.Effect<typeof CompRecord.Type>
}>()("comp/CompRepository") {}

const CompHandlers = HttpApiBuilder.group(
  Api,
  "comp",
  Effect.fn(function*(handlers) {
    const repository = yield* CompRepository
    return handlers.handle("getComp", ({ params }) => repository.find(params.id))
  })
)

it.effect("an invalid id never reaches the repository", () =>
  Effect.gen(function*() {
    const calls = yield* Ref.make(0)
    const CountingRepository = Layer.succeed(CompRepository)({
      find: (employeeId) =>
        Ref.update(calls, (n) => n + 1).pipe(Effect.as({ employeeId, baseSalary: 180_000 }))
    })
    const Routes = HttpApiBuilder.layer(Api).pipe(
      Layer.provide(CompHandlers),
      Layer.provide(CountingRepository),
      Layer.provide(HttpServer.layerServices)
    )
    // The typed client would reject "nope" while encoding, so speak raw HTTP instead.
    const { dispose, handler } = HttpRouter.toWebHandler(Routes, { disableLogger: true })
    yield* Effect.addFinalizer(() => Effect.promise(dispose))

    const invalid = yield* Effect.promise(() => handler(new Request("http://localhost/employees/nope/comp")))
    assert.strictEqual(invalid.status, 400)
    assert.strictEqual(yield* Ref.get(calls), 0) // validation happened before the handler

    const valid = yield* Effect.promise(() => handler(new Request("http://localhost/employees/E-0042/comp")))
    assert.strictEqual(valid.status, 200)
    assert.strictEqual(yield* Ref.get(calls), 1)
  }))
```

For a secured mutation, cover every declared status, and the tenant and permission denials *independently*; assert over the raw wire that a defect yields a content-free `500` (inside `HttpApiTest` a handler defect surfaces as a defect of the client call, so the rendered response is not visible there); and plant a canary secret to confirm it reaches neither the response body nor the captured log output.

**Reach for it when** testing handlers, schema round-trips, error mapping, or middleware — fast, faithful, without standing up a server.

> **Tip:** Define endpoints with `HttpApiEndpoint`, bundle with `HttpApiGroup`, assemble with `HttpApi`. Use `HttpApiSchema` for wire formats, `HttpApiError` for standard errors and `HttpApiSecurity` with `HttpApiMiddleware` for authentication. Implement with `HttpApiBuilder`, serve via `HttpRouter`, consume with `HttpApiClient`, publish with `OpenApi` + `HttpApiSwagger`/`HttpApiScalar`, and test in memory with `HttpApiTest`.
