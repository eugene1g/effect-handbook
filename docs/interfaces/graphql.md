# GraphQL

Typed operations for consuming a GraphQL API, not a GraphQL server framework. All seven `effect/graphql` modules are **experimental**: pin matching packages and re-audit on every upgrade. Prefer [HttpApi](./http-api) for an Effect-owned HTTP contract, and [RPC](./rpc) for an Effect-to-Effect procedure protocol.

## GraphQL

`effect/graphql/GraphQL` — experimental

`query`, `mutation`, and `subscription` describe a named document, variables, and a result Schema. Variables are encoded before sending; results are decoded before returning, so transformed scalars retain distinct decoded and wire types. The constructors do not validate a handwritten GraphQL document against a server schema: use the generator for that check. `Variables`, `Result`, `Error`, and `Services` project an operation's types. `enumLiterals` and `otherTypename` support generated enum and abstract-type schemas.

```ts
// This example deliberately uses the experimental GraphQL client family.
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Layer, Schema } from "effect"
import { GraphQL, GraphQLClient, GraphQLGroup, GraphQLProtocol } from "effect/graphql"
import { FetchHttpClient } from "effect/http"

const Viewer = GraphQL.query("Viewer", {
  document: "query Viewer { viewer { login } }",
  result: Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) })
})

export const viewer = Effect.gen(function*() {
  const client = yield* GraphQLClient.make(GraphQLGroup.make(Viewer))
  return yield* client.Viewer()
}).pipe(
  Effect.provide(
    GraphQLProtocol.layerHttp({ url: "https://api.example.com/graphql" }).pipe(
      Layer.provide(FetchHttpClient.layer)
    )
  )
)
```

**Reach for it when** defining a typed operation by hand or inspecting generated operation types.

## GraphQLGroup

`effect/graphql/GraphQLGroup` — experimental

`make(...operations)` collects operations; `merge(...groups)` assembles a client surface. Method names come from operation names. Attach `.middleware(Service)` to an operation or a group. Group middleware run outside operation middleware, in attachment order within each level. Keep names unique when combining documents.

**Reach for it when** exposing only the operations an application capability needs.

## GraphQLClient

`effect/graphql/GraphQLClient` — experimental

`make(group)` acquires the protocol and middleware implementations and produces one typed method per operation. Queries and mutations return Effects; subscriptions return Streams. Per-call headers and context let callers supply request-local data without capturing it at client construction.

By default, a non-empty GraphQL `errors` array fails the call even alongside usable `data`. For a query or mutation, pass `{ partial: true }` as the **second** argument, e.g. `client.Viewer(undefined, { partial: true })` without variables. This returns `{ data, errors }` **only** if `data` is present, non-null and decodes. For example, `{ viewer: null }` can decode with a nullable `viewer` schema but not with the one above. If a non-null field failure propagates all the way to `data: null`, even partial mode fails with `ResponseError` when errors are present. A non-2xx HTTP response always fails.

`pages(method, { variables, connection })` lazily fetches forward cursor pages; `items` flattens their `nodes`. The method must declare a nullable string `after` variable, omitted from the supplied initial variables, and the selected connection must include `pageInfo`. `items` additionally needs `nodes`. A cap on pages limits requests, while a cap on items may fetch a whole last page. Retrying the entire Stream starts again from the beginning, not the last failed page.

Subscriptions reconnect after retryable failures. `defaultSubscriptionRetry` starts at 500 ms, multiplies by 1.5 and caps the backoff at 5 seconds, **then** takes the longer of that delay and `retryAfter`. There is no default attempt limit. Pass a bounded `subscriptionRetry` schedule to `make` if the consumer should eventually see the failure. A retry starts a new subscription; it does not replay missed events. Queries and mutations do not inherit this policy, and a failed mutation may already have committed.

`makeTest` and `layerTest` accept typed operation handlers for application tests without a transport. They bypass encoding, decoding, and middleware; they do not prove server validation, HTTP behavior, authentication, or subscription reconnection. Test those boundaries with a real protocol and controlled HTTP/socket responses instead.

**Reach for it when** executing operations, paging connections, or replacing a GraphQL dependency in a use-case test.

## GraphQLClientError

`effect/graphql/GraphQLClientError` — experimental

Catch the outer `GraphQLClientError`, then inspect `reason._tag`:

| Reason | Boundary that failed |
| --- | --- |
| `EncodeError` | Variables could not be encoded; nothing sent. |
| `DecodeError` | A result did not match its Schema, or `data` was null or absent without errors on a successful exchange (even `{}` on HTTP 200). |
| `ResponseError` | GraphQL errors, retaining raw data and error paths — including on a non-2xx response, even with `data` and `{ partial: true }`. |
| `TransportError` | HTTP/socket/protocol failure, including unreadable responses and non-2xx responses without GraphQL errors. |
| `PaginationError` | Invalid or non-progressing cursor pagination. |

The wrapper exposes `isRetryable`, `retryAfter`, response `headers`, and `status` when available. `GraphQLError` preserves extra JSON fields, including provider-specific error types. For example, `503 { "data": null }` is a retryable `TransportError`, while a `503` with GraphQL errors is a `ResponseError`. Let the protocol inspect non-2xx bodies: applying `HttpClient.filterStatusOk` underneath it can hide those errors. A provider can also report an exhausted budget in a GraphQL error with HTTP 200; inspect its rate-limit headers. Never retry mutations solely on `isRetryable`.

**Reach for it when** distinguishing schema defects, transport failures, provider errors, and rate limits.

## GraphQLMiddleware

`effect/graphql/GraphQLMiddleware` — experimental

Define a `Service` and provide its implementation as a Layer. Implementations have `execute` and `subscribe`; `mapRequest` transforms requests for both. Middleware can require request-local services and add its own typed errors to calls. It sees raw execution results from `next`, including GraphQL errors, before client result decoding; transport failures fail `next` instead. This is client middleware: adding a bearer token is not verifying it on the server.

**Reach for it when** attaching credentials, recording rate-limit headers, or applying replay-safe per-operation policy.

## GraphQLProtocol

`effect/graphql/GraphQLProtocol` — experimental

`layerHttp({ url })` uses an `HttpClient` and defaults to JSON POST for queries and mutations. `queryMethod: "GET"` puts the query and variables in the URL; a long URL is **not** retried as POST. Mutations and aliased batches still use POST. HTTP subscriptions POST with `Accept: text/event-stream`; `next` carries results and `complete` ends the stream. EOF without `complete` is a retryable `TransportError`.

`layerWebSocket` uses `graphql-transport-ws`, not `subscriptions-transport-ws`. Provide a host `Socket.WebSocketConstructor`. A lazy connection multiplexes operations and ignores per-call HTTP headers and URL params. `connectionParams` runs per **connection**, not per operation: use separate connections for different identities, not one shared socket with a different bearer header on each call.

The HTTP `url` may also be a function evaluated per request with the call's services, or an `Effect<string>`. This supports per-tenant endpoints without constructing one global client per tenant. That overload uses HTTP/SSE only: combining HTTP with `subscriptions.webSocket` requires a static string URL. Resolver batching partitions by the resolved URL; it must not combine calls to different endpoints. A URL partition is not an authorization partition: still key batching by every request-local identity the middleware reads.

**Reach for it when** choosing HTTP/SSE versus WebSocket or routing calls to request-dependent endpoints.

## GraphQLResolver

`effect/graphql/GraphQLResolver` — experimental

`request(resolver)` turns a resolver into a lookup function participating in Effect request batching. `path` selects the result list and `typename` narrows abstract results. Choose by the server's ordering contract:

- `ordered` requires one slot per key in input order. A GraphQL error at `nodes[2].name` can fail just lookup 2 if the rest of the list decodes. An unmatched error path fails the batch, as does a length mismatch (`DecodeError`).
- `findById` matches by key using `Equal` and `Hash`, regardless of order. Any GraphQL error fails the batch because a result index cannot be reliably mapped to an input key.

Missing keys, null entries and typename mismatches can fail individual lookups with `NoSuchElementError`. For both resolvers a sibling `pageInfo.hasNextPage: true` fails the batch with `DecodeError` rather than reporting unreturned items as missing. Select `pageInfo` and keep `RequestResolver.batchN` within the page size. Limits apply independently per resolved URL and `batchKey`; the URL is resolved in the calling fiber.

`aliased` combines generated document templates into one request, renaming variables and root fields, then decodes each slice with its operation Schema. Equal encoded variables share a slice; the default cap is ten slices. Handwritten document strings lack the generator's rename metadata. Pathless errors fail all slices; non-null propagation can also destroy shared data. Middleware sees the batched `request.query`, so persisted-document allowlists or signatures must account for the rewritten document.

When middleware requires a per-call service, supply the required `batchKey` derived from that service so different users or tenants cannot share a call. Context References with defaults do not appear in the requirement channel: do not assume this type check discovers every hidden identity dependency.

**Reach for it when** replacing N+1 GraphQL calls with bounded, identity-aware request batches.

## GraphQL generator

`@effect/graphql-generator/Config` — experimental

**pkg @effect/graphql-generator** — provides the `graphqlgen` CLI and public tool modules through subpath exports; there is no package-root entry point. `bin`, `main`, and `internal/*` are not public imports. Pin it with `effect` and its `@effect/platform-node` peer to the same release.

```ts
// The generator configuration API is intentionally experimental too.
// @effect-diagnostics experimentalApiUsage:off
import { defineConfig } from "@effect/graphql-generator/Config"

export default defineConfig({
  schema: "./schema.graphql",
  documents: ["src/**/*.graphql"],
  scalars: { DateTime: "effect/Schema#DateTimeUtcFromString" },
  importExtension: ".ts"
})
```

Run `graphqlgen`, `graphqlgen --watch`, or `graphqlgen --check` (CI, no writes); `--config` selects a different config. One config targets one SDL or introspection schema. The CLI imports TypeScript configuration directly, so on Node (22.19+, the `@effect/platform-node` peer's minimum) keep the config to erasable syntax, or use Bun/Deno. Document globs are relative to the config and reject absolute patterns.

For programmatic tooling, import `generate` from `@effect/graphql-generator/Generator`. `generate(config, { cwd })` needs `FileSystem` and `Path` and returns generated files, stale-file deletions and diagnostics **in memory**. Handle both channels: `ConfigError` or `PlatformError` can fail the Effect; error diagnostics in a successful result leave its file and deletion lists empty. The caller owns all writes.

The generator validates documents and writes sibling `.graphql.ts` / `.gql.ts` modules plus a shared schema module. Generated exports include operations, a group, fragment schemas, and named decoded interfaces. Object selections, ordinary input objects, and object fragments use a `Schema.Struct` const with a same-named interface, rather than the earlier Opaque class shape; abstract unions and one-of inputs retain their specialized forms. Recursive input objects (filters with `and` / `or`) are generated rather than reported as unsupported. Use exported interfaces in explicit annotations when structural editor hovers become large.

Built-in `Int` is 32-bit, `Float` finite, and `ID` string. `DateTime` defaults to a UTC DateTime codec and `URI` to string; unmapped custom scalars fall back to `Schema.Json` with a warning. Scalar mappings name an exported Schema codec (`module#export`): generation does not prove that module exists, so compile the output too.

Commit generated files, exclude them from formatting, and gate drift with `--check`. Successful generation removes only orphan document outputs carrying the matching generated header, not arbitrary files or the shared module. Watch mode installs watchers before its initial generation, preserves last-good output on errors, and does not reload modules imported by the config: restart after changing those modules.

**Reach for it when** consuming an existing schema with many operations, fragments, custom scalars, subscriptions, or aliased batching.

Pinned implementation and examples: [GraphQL source](https://github.com/Effect-TS/effect/tree/effect%404.2.1/packages/effect/src/graphql), [client tests](https://github.com/Effect-TS/effect/tree/effect%404.2.1/packages/effect/test/graphql), and [generator](https://github.com/Effect-TS/effect/tree/effect%404.2.1/packages/tools/graphql-generator).
