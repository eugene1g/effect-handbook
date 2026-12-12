# MCP Servers

`effect/ai` ships a Model Context Protocol implementation: the wire schemas, the protocol adapters for every supported MCP revision, `McpServer`, which exposes your Effect services as tools, resources, prompts, and Agent Skills over stdio or streamable HTTP, an experimental `McpClient` for calling other MCP servers, and `McpTest` for testing a server in memory. Tools reuse the same `Tool` and `Toolkit` definitions as [AI & Language Models](ai-language-models). For an end-to-end walkthrough, read the [MCP deep dive](../deep-dives/exposing-an-effect-application-over-mcp).

## McpSchema

`effect/ai/McpSchema` — unstable

The complete Model Context Protocol (MCP) wire format as Effect `Schema`s and `Rpc` definitions: requests/results, resources and resource templates, prompts, completions, capabilities, and JSON-RPC error codes. The typed contract `McpServer` is built on.

Commonly used helpers: `McpSchema.param(name, schema)` declares typed parameters inside resource URI templates; `Role`, `Annotations`, and error types are also referenced directly. The heavier protocol machinery (Initialize, ListResources, CallTool, notifications) is consumed by the server runtime and by `McpClient`.

The Skills extension adds `McpSchema.Skill` (a `skills/list` / `skills/get` entry: the `SKILL.md` URI, its frontmatter, and either a manifest of `SkillResource` entries — `uri`, `sha256:` `digest`, `size` — or `"dynamic"`) and `McpSchema.SkillFrontmatter`, the Agent Skills frontmatter fields (`name`, `description`, optional `license`, `compatibility`, string-valued `metadata`, `allowed-tools`, plus any extra keys).

JSON-valued fields — `_meta`, `structuredContent`, capability records, and similar — are checked only one level deep when decoding and are typed as `unknown` or `Readonly<Record<string, unknown>>`, so narrow them before use. `McpServer` still rejects a tool result that is not JSON when it serializes a `2026-07-28` response. JSON-RPC errors on the wire carry only `code`, `message`, and optional `data`.

`McpSchema.InputRequired` is a schema class (constructing one with neither `inputRequests` nor `requestState` throws) and `McpSchema.McpInputRequest` is a schema for its `elicitation/create`, `sampling/createMessage`, and `roots/list` requests, so a toolkit tool can declare `failure: McpSchema.InputRequired` (see [human input](#request-context-client-gating-and-human-input)). `McpSchema.ToolErrorInfo` decodes the classification `McpServer` writes into an error result's `_meta[McpSchema.TOOL_ERROR_META_KEY]` (`"website.effect/toolError"`): `{ kind: "failure", tag? }` for a declared failure (with its `_tag`), `{ kind: "invalidInput" }` for arguments that did not decode, or `{ kind: "internal" }` for a server-side fault.

```ts
import { Schema } from "effect"
import { McpSchema } from "effect/ai"

// A typed URI-template parameter — e.g. the employee id in an HRIS resource.
const employeeIdParam = McpSchema.param("employeeId", Schema.String)

// Error codes and typed errors are provided too, e.g. for custom handlers.
McpSchema.INVALID_PARAMS_ERROR_CODE // -32602
```

**Reach for it when** building or extending an MCP server and needing the protocol's typed building blocks — especially `param` for resource URI templates.

## McpProtocol

`effect/ai/McpProtocol` — unstable

The versioned protocol adapter registry used by `McpServer`. It ships five adapters — `McpProtocol.v2024_11_05`, `v2025_03_26`, `v2025_06_18`, `v2025_11_25`, and `v2026_07_28` — each binding the matching client/server RPC groups and transport rules. The `2025-11-25` adapter adds sampling with tools, form- and URL-based elicitation (including identified object schemas), and `McpSchema.Icon` metadata (source URI, MIME type, sizes, light/dark theme) for server info, resources, resource templates, prompts, and tools. Server transports require a non-empty `protocols` list so negotiation is explicit rather than silently assuming whichever MCP revision a client sends.

**`2026-07-28` is stateless.** It drops `initialize` and protocol-level sessions: each request carries its own protocol version and client metadata, a client can call `server/discover` to read the server's identity, capabilities, and instructions, and change notifications are delivered through `subscriptions/listen` when the transport can push. It works over both stdio and Streamable HTTP, and it can share a `protocols` list with the session-based revisions, so one server can serve old and new clients; a server accepts at most one stateless revision. Adapters now describe their transport rules through a `runtime` descriptor (`McpProtocol.StatefulRuntimeDescriptor` / `StatelessRuntimeDescriptor`) instead of the former `transport` field, which matters only if you wrote your own adapter.

```ts
import { McpProtocol, McpServer } from "effect/ai"

// Session-based clients negotiate 2025-11-25; stateless clients use 2026-07-28.
const StdioMcp = McpServer.layerStdio({
  name: "Comp Server",
  version: "1.0.0",
  protocols: [McpProtocol.v2025_11_25, McpProtocol.v2026_07_28]
})
```

**Session negotiation.** `initialize` selects the offered version from the body or falls back to the first **session** adapter, even if a stateless adapter comes first. A stateless-only server does not support `initialize`. Duplicate versions fail Layer construction with `IllegalArgumentError`. An unversioned stdio `ping` can precede `initialize` on a session-capable server. Only `2025-03-26` accepts JSON-RPC batches, not for initialization.

**Streamable HTTP admission.** An `Origin` must match `allowedOrigins` exactly (`403` otherwise); no `Origin` is fine. POST requires `Content-Type: application/json` (`415` otherwise) and `Accept` listing both `application/json` and `text/event-stream` with positive quality (`406` otherwise). These rejections carry JSON-RPC errors. For routing, distinguish:

- **Session:** send `initialize` without `MCP-Session-Id`; its `MCP-Protocol-Version` header does not override the body. Echo the returned session id on later POSTs (`400` if missing, `404` if unknown). An omitted version header then defaults to the negotiated version.
- **Stateless:** put `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`; `io.modelcontextprotocol/clientInfo` is optional. Send matching `MCP-Protocol-Version` and `Mcp-Method` headers, plus `Mcp-Name` for `tools/call`, `prompts/get` (name), and `resources/read` (URI). A mismatch gets `400`; an unknown method gets `404`. `McpServer.decodeNameHeader(value)` decodes the routing name, including base64-wrapped values, or returns `undefined` for malformed input.

Tool input schemas keep their `$defs` on every revision, including `2024-11-05` and `2025-03-26`, so nested `$ref`s resolve.

**Reach for it when** constructing an MCP transport or deciding which protocol revisions a server is willing to negotiate.

## McpServer

`effect/ai/McpServer` — unstable

A batteries-included framework for building MCP servers — the protocol that lets editors and AI clients (Claude Desktop, IDEs) discover tools, resources, and prompts. Handles JSON-RPC plumbing; capabilities are registered as Layers and a transport is chosen.

`McpServer.toolkit(toolkit)` exposes a `Toolkit` as MCP tools; `McpServer.resource({ uri, ... })` exposes a static resource and `` McpServer.resource`uri/${param}`({...}) `` a template with optional completion. `McpServer.prompt({...})` exposes a parameterized prompt, with an optional human-readable `title` beside the `name` (also accepted by `registerPrompt`). Merge these registration Layers and pass them as `registrations` so they build before the server reads its first request. Choose `layerStdio` for desktop clients, `layerHttp` on an `HttpRouter` for a long-lived service, [layerHttpRequestScoped](#request-scoped-http-and-typed-requirements) for serverless hosts, or `layer` over a caller-provided `RpcServer.Protocol`. All accept optional `instructions` returned in initialization and discovery responses.

> **Migration:** In 4.0 the transport was provided to the registrations (`Registrations.pipe(Layer.provide(McpServer.layerStdio({ ... })))`). Pass them as `registrations` instead. Services that tool, resource, and prompt handlers read are now request-level, and only `layerHttp` / `layerHttpRequestScoped` called with `registrations` turn them into `HttpRouter` requirements; see [Request-level dependencies](#request-level-dependencies-middleware-and-visibility).

```ts
import { Effect, Layer, Logger, Schema } from "effect"
import { NodeRuntime, NodeStdio } from "@effect/platform-node"
import { McpProtocol, McpSchema, McpServer } from "effect/ai"

const employeeIdParam = McpSchema.param("employeeId", Schema.String)

// A resource template: hris://employee/<employeeId>, with id completion.
const EmployeeCard = McpServer.resource`hris://employee/${employeeIdParam}`({
  name: "Employee Card",
  completion: { employeeId: (_) => Effect.succeed(["emp-4821", "emp-5099"]) },
  content: Effect.fn(function*(_uri, employeeId) {
    return `Employee ${employeeId}: level 4, base 185000, rating "exceeds"`
  })
})

// A parameterized prompt the client can invoke.
const RaisePrompt = McpServer.prompt({
  name: "RaiseRationale",
  title: "Raise rationale",
  description: "Draft a within-band raise rationale for an employee",
  parameters: { employeeId: Schema.String },
  completion: { employeeId: () => Effect.succeed(["emp-4821", "emp-5099"]) },
  content: ({ employeeId }) =>
    Effect.succeed(`Write a merit-increase rationale for ${employeeId}, staying within band.`)
})

// Pass the merged registrations to the stdio server, and launch.
const ServerLayer = McpServer.layerStdio({
  name: "Comp Server",
  version: "1.0.0",
  instructions: "Read employee cards before drafting; never propose an out-of-band raise.",
  protocols: [McpProtocol.v2025_06_18],
  registrations: Layer.mergeAll(EmployeeCard, RaisePrompt)
}).pipe(
  Layer.provide(NodeStdio.layer),
  Layer.provide(Layer.succeed(Logger.LogToStderr)(true))
)

Layer.launch(ServerLayer).pipe(NodeRuntime.runMain)
```

> **Tip:** Define a `Toolkit` once — say your `CompToolkit` with `LookupCompBand` — and you can both call it from a `LanguageModel` *and* expose it to external clients via `McpServer.toolkit(CompToolkit)`. Same handlers, two surfaces.

**What an MCP client sees from a toolkit tool.**

On success, `isError` is `false`. By default the result's JSON encoding becomes a text block. A schema whose JSON Schema root is `type: "string"` (including `Schema.Date`, encoded as an ISO string) returns plain text without JSON quotes; an absent-only schema (`Schema.Void`, `Schema.Undefined`) returns empty `content`. Neither advertises `outputSchema` or returns `structuredContent`. For other results:

| Revision | `outputSchema` and `structuredContent` |
| --- | --- |
| `2024-11-05`, `2025-03-26` | Neither field. Read `content`. |
| `2025-06-18`, `2025-11-25` | Object-root schemas and JSON object values only. Wrap a list in `Schema.Struct({ rows: Schema.Array(Row) })` to make it portable. |
| `2026-07-28` | Also supports non-object schemas and encoded values, including arrays, numbers, booleans, and `null`. |

| Handler outcome | Wire result | Logged and reported to `ErrorReporter` |
| --- | --- | --- |
| Argument decoding fails, or the handler raises `McpSchema.InvalidParams` (even if declared in the default `"error"` mode) | Through `2025-06-18`: JSON-RPC `-32602`. From `2025-11-25`: `isError: true`, `kind: "invalidInput"`. Both carry the combined validation issues or the handler's message. A continued `2026-07-28` call gets `-32602` instead. | no |
| Declared `failure`, `failureMode: "error"`, value is an `Error` instance | `isError: true` with that error's `message` — an empty message falls back to the failure's encoded value, so a bare tagged error is still legible | no |
| Declared `failure`, `failureMode: "error"`, any other value | `isError: true` with the failure's JSON encoding (its schema's JSON codec, so `bigint`, `Map`, or `Option` values survive) as text | no |
| Declared `failure`, `failureMode: "return"` | `isError: true` with the failure payload's JSON encoding as text | no |
| Declared `failure: McpSchema.InputRequired`, either mode | `2026-07-28`: an `input_required` result. Session revisions: a JSON-RPC `-32602` error | no |
| Other undeclared failures (including undeclared `AiError`), defects, or toolkit result encoding failures | **Every revision:** `isError: true` with a fixed internal-error message, `kind: "internal"`. Interruption propagates instead. | yes |

Toolkit error results have no `structuredContent`. Decode `_meta["website.effect/toolError"]` with `McpSchema.ToolErrorInfo` for `failure` (declared, with a tag if present), `invalidInput`, or `internal`. A declared `InvalidParams` in `"return"` mode is an ordinary `failure`, not `invalidInput`. Both failure modes expose the message or payload to the caller; keep private detail out. Provide an [ErrorReporter](../operations/observability) for internal faults.

**Low-level handlers differ.** A result an `addTool` or tool-source handler marks `isError` itself isn't automatically classified. A typed `InternalError` **keeps its own message**: JSON-RPC `-32603` through `2025-06-18`, `isError: true` with `kind: "internal"` thereafter. A defect instead gets logged, reported and returned as JSON-RPC `-32603` with a generic message.

Arguments are decoded with the parameter schema's **JSON codec**, so a `Schema.Date` parameter accepts an ISO string. With `Tool.Strict` set to `true`, a struct advertises `additionalProperties: false` and rejects undeclared keys; by default it advertises `true` and ignores them. Top-level `$ref`s are inlined for both input and output. Only inputs must have an object root: a different root causes a defect at registration. A `Tool.dynamic` with raw JSON Schema advertises that schema but doesn't validate arguments against it; asking for strict mode defects at registration. Use an Effect schema to enforce it.

> **Migration:** A toolkit tool whose success JSON Schema has `type: "string"` at the root — `success: Schema.String`, say — no longer advertises an `outputSchema` or returns `structuredContent` on any revision. It returns one plain-text block by default. This rule checks the schema, not whether a particular value of a union happens to be a string. `2026-07-28` clients that called such a tool with a decoding `schema` must drop it and read `content`. Wrap the string in a `Schema.Struct` when clients need a typed structured result.

**Content.** A tool's `toModelOutput` — or the parts a handler sets with [`HandlerContext.modelOutput`](ai-language-models#tool) — replaces successful `content`, preserving `structuredContent` where supported. Text parts become text blocks, image files image blocks, audio files audio blocks from `2025-03-26`, `http(s)` URLs `resource_link` blocks from `2025-06-18`, and anything a revision cannot carry is sent as text. For full control, `McpServer.toolkit(toolkit, { content: { tool_name: (success) => blocks } })` (also on `registerToolkit`) maps the decoded success value to native MCP content blocks; a mapped tool advertises no `outputSchema`, its calls return no `structuredContent`, failures bypass the mapper, and you must emit only blocks the negotiated revision supports. The registration consumes only the final toolkit result, not preliminary outputs.

- **Server identity can carry icons.** All server constructors accept `description`, `websiteUrl`, and `icons: ReadonlyArray<McpSchema.Icon>` (`src`, optional `mimeType`, `sizes`, `theme`). The `McpSchema.Resource`, `ResourceTemplate`, `Prompt`, and `Tool` schemas have the same optional `icons` field for entries registered through the lower-level `McpServer` registry service.
- **Resource reads report their MIME type.** A resource registered with `mimeType` whose handler returns a string or `Uint8Array` carries that `mimeType` in its `resources/read` contents, not only in `resources/list`, so MCP Apps hosts can render `text/html;profile=mcp-app` UI resources.
- **Lists are a single page.** `tools/list`, `resources/list`, `resources/templates/list`, and `prompts/list` return everything in one page and never issue a cursor; a request that supplies a `cursor` (even `""`) fails with `InvalidParams`.
- **Prompt and resource callbacks receive decoded values.** `McpServer.prompt` / `registerPrompt` pass `content` the *decoded* type of each `parameters` schema, and resource templates resolve over both stdio and Streamable HTTP.
- **A non-recursive tool schema root is sent once.** `tools/list` inlines it without also publishing it under `$defs`, so a custom `toJsonSchema` `$ref` into the root's own definition (such as `#/$defs/Note/properties/title` when `Note` is the tool schema) no longer resolves; point such references at the inline schema instead.
- **Each `layerStdio` builds its own protocol.** Several stdio servers can sit in one layer graph as long as each is given its own `Stdio`; they still share the memoized `McpServer` registry. When stdin closes, the default `onStdinEnd: "drain"` lets accepted requests finish, ends open `subscriptions/listen` streams, and exits with code `0` under the default teardown (as `NodeRuntime.runMain` uses) rather than the `130` of an external interrupt — so a handler that never completes keeps the process alive. `onStdinEnd: "interrupt"` flushes queued output, closes stdout, and then interrupts active requests (tool handlers included), waiting for their finalizers without sending further responses. Requests interrupted because the server is stopping get no reply, not a JSON-RPC `Internal error`.
- **Stdio framing is forgiving.** A blank or whitespace-only line is skipped, a malformed line gets a JSON-RPC `-32700` parse error, and a JSON value that is not a JSON-RPC message gets `-32600 Invalid Request`; the server keeps handling the other lines.
- **HTTP sessions are bounded.** `layerHttp`'s `maxSessions` (default `10_000`; `"unbounded"` disables eviction) caps session-era sessions held in memory: at capacity, `initialize` evicts the least recently used **idle** sessions, and their ids then get `404`, so the client must re-initialize. A session with an in-flight POST is never evicted, so the count can briefly exceed the limit; later initializations trim it. A number that is not a positive safe integer fails the Layer with `IllegalArgumentError`.
- **Effect RPC control messages are off.** MCP servers use the JSON-RPC serialization with `controlMessages: false`, so `@effect/rpc/*` notifications from an MCP client neither stop a stdio server nor make it write `@effect/rpc/Pong` to stdout.
- **Tool annotation titles survive `tools/list`.** On the `2025-06-18` and `2025-11-25` protocol revisions, a tool's annotation `title` is reported in `tools/list` responses alongside its top-level `title` and behavioral hints.
- **Custom `extensions` are advertised, not implemented.** All server constructors accept `extensions`, a record keyed `vendor/name` with JSON settings, reported in the server capabilities of `initialize` and `server/discover`. `2026-07-28` discovery lists only object-valued settings. Implement custom behavior yourself; [Skills](#skills) has built-in support.
- **Progress belongs to its request.** A progress notification queued by a handler is dropped once its request completes, is cancelled, or its client disconnects, so a late `progress` never reaches a client after the result; progress sent outside any request is delivered as before.
- **Stateful clients only hear about changes after they initialize.** List-change notifications for registrations made before a session client's `initialize` was handled are not sent to it, over stdio, HTTP sessions, and custom transports.
- **Tool hints are advisory.** The toolkit defaults to `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, and `openWorldHint: true`. `Tool.Readonly` set to `true` also sets `destructiveHint: false` unless `Tool.Destructive` explicitly overrides it. `Tool.Meta` supplies descriptor `_meta`, not per-call result metadata.
- **Wrapping the server.** `McpServer.McpServer` can be wrapped with object spread or `Object.create` to intercept `addTool` or `addToolSource` (toolkit and tool-source registration go through them); global middleware, skills, and transports keep working on the wrapped service.
- **Cache hints for stateless clients.** All server constructors accept `cacheHints` such as `{ tools: { ttl: "1 minute", cacheScope: "private" } }`. Keys: `discover`, `tools`, `resources`, `resourceTemplates`, `prompts`, and `skills` (for `skills/list`, `skills/get`, and `resources/directory/read`). On `2026-07-28`, omitted keys and every `resources/read` result keep `{ ttlMs: 0, cacheScope: "private" }`; earlier revisions omit hints. `ttl` takes a `Duration.Input` whose milliseconds, rounded down, must be a nonnegative safe integer. Invalid hints, including scopes other than `"private"`, fail construction with `IllegalArgumentError`. The server still checks visibility on each request. A client caching lists must separate users, and a positive TTL can leave it showing stale entries.

### Request-scoped HTTP and typed requirements

Use `McpServer.layerHttpRequestScoped` on serverless hosts where execution must belong to an HTTP request. Each POST owns its server fibers, timers, and queue consumers until its response body completes. It accepts only stateless adapters such as `McpProtocol.v2026_07_28`; an untyped session-era adapter fails Layer construction with `IllegalArgumentError`. Tools, resources, prompts, completions, `InputRequired` round trips, and the request's own progress/log notifications work. Sessions, legacy reverse requests (`elicit`), broadcast list changes, subscriptions, and DELETE session termination do not: discovery reports `listChanged: false`, `subscriptions/listen` is method-not-found, and DELETE returns `405`. The same origin and media-type admission rules as `layerHttp` apply. This is an execution-lifetime boundary, not an authorization or request-size limit.

Keep `layerHttp` for long-lived hosts with session-era clients or subscriptions. Both HTTP variants share the registration registry across POSTs. Only `layerHttp` also shares the running RPC server and takes these options:

- `allowSubscriptions: false` disables stateless subscriptions without disabling request-local progress/logs or legacy protocols.
- `allowSessionTermination: true` with a session adapter enables DELETE with `MCP-Session-Id` (`204`, active requests interrupted, subsequent use `404`). Otherwise DELETE returns `405`. Authenticate the route: possession of the id alone suffices for the transport.

```ts
import { McpProtocol, McpServer } from "effect/ai"

export const RequestScopedMcp = McpServer.layerHttpRequestScoped({
  name: "Comp Server",
  version: "1.0.0",
  path: "/mcp",
  protocols: [McpProtocol.v2026_07_28]
})
```

Resource templates require their parameter schemas' **decoding services**, plus the encoding services of parameters that have a completion handler, when they are registered; prompts likewise require parameter decoding services and the encoding services of completed parameters. Provide those schema services when composing the registration Layer. A schema that transforms using a service does not become service-free merely because it is embedded in a URI template or prompt. Services that the `content` and completion handlers themselves read are request-level instead (next section).

### Request-level dependencies, middleware, and visibility

Keep the caller a **request-level dependency**. A tool declares it with `dependencies` (or `Tool.addDependency`); resource, prompt, and completion handlers declare it by reading it. The registration Layer carries `McpServer.McpRequest<"Requires", S>` until middleware or the transport discharges it. `Layer.provide(Layer.succeed(S, value))` cannot satisfy that marker. By contrast, a repository read while building `toolkit.toLayer` and captured in a closure is a startup dependency. Schema services are registration-time requirements unless also declared as request dependencies.

- **The transport discharges what it supplies** (`McpServer.ProvidedServices`): every transport supplies `Scope`, the HTTP transports supply `HttpServerRequest`, and `McpServerClient` is supplied only when every adapter in a literal `protocols` tuple is session-based. Mixing in `v2026_07_28`, or widening the tuple to `ProtocolAdapter[]`, leaves `McpServerClient` for middleware to provide.
- **`layerHttp` and `layerHttpRequestScoped` turn every other marker into an `HttpRouter.Request` requirement**, so an `HttpRouter.middleware<{ provides: Principal }>` provided to the transport Layer satisfies a tool that declares `dependencies: [Principal]` — and its own `401` responses keep working. On stdio and custom transports, use MCP middleware.
- **`McpServer.middleware<{ provides: S }>()(fn)`** creates MCP middleware: `fn(effect, { method, target, payload, requestContext, headers, sessionId })` wraps each `tools/call`, `resources/read`, `prompts/get`, and `completion/complete`, and provides `S` with `Effect.provideService`. `headers` are empty on stdio, custom transports, and in-process calls. Provide `mw.layer` to the registrations it should wrap, or use `mw.layerGlobal` (or `{ global: true }`) for every request on the server; global middleware runs outside local middleware, and middleware provided both ways runs once. A middleware that itself needs `S` per request gets it from one combined outside it: `a.combine(b)` runs `b` outside `a`. A low-level `McpServer.McpServer.addTool` registration only sees local middleware when it passes `services`, so wrap such tools with global middleware.
- **Skills are covered too.** Middleware also wraps `skills/get` (its `target` is the skill's `SKILL.md` URI); `skills/list` and `resources/directory/read` are list requests, checked once per skill. A hidden skill is left out of both lists and `skills/get` fails as not registered; its files are ordinary resources under their own URIs.
- **Middleware failures are protocol errors.** Fail with an `McpSchema.McpErrorBase` value — a `Schema.Error` spreading `McpErrorBase.fields`, typically with a code from `-32000` to `-32019` — and the client receives a JSON-RPC error with that `code`, `message`, and `data`, never a tool result. Any numeric code is sent as is, so pick custom codes from the implementation-defined range. Defects are logged, reported to the `ErrorReporter`, and sent as `InternalError`. Middleware never runs for `initialize`.
- **Request services win.** A service a registration captured with `Layer.provide` is only a default that the request's own context overrides, on every transport. To read construction-time services in a resource or prompt, read them in `Layer.unwrap` and close over them.
- **`McpServer.visibility(check)`** is middleware whose check returns a boolean per request: a hidden registration is left out of list results, and calling, reading, getting, or completing it fails exactly as if it were not registered — on `2026-07-28` HTTP a hidden tool is reported as unknown before its `x-mcp-header` parameters are checked, so a header mismatch cannot reveal it. On list requests the middleware outside the innermost visibility runs once per registration, with an `undefined` `payload`, and a failing check fails the whole list rather than hiding anything. No `list_changed` notification is sent when visibility changes. Unlike `EnabledWhen`, visibility runs your middleware and so can depend on the authenticated caller.
- **`McpServer.toolSource({ list, call, owns? })`** (Layer) and `registerToolSource` (Effect) resolve tools per request instead of at registration — a per-tenant catalog, tools proxied from another system. `list` runs on every `tools/list` (nothing is cached) and returns `McpSchema.Tool` descriptors; `call(name, arguments)` returns `CallToolResult | InputRequired` and fails with `InternalError`, `InvalidParams`, or `Cause.NoSuchElementError` for a tool it does not know (reported as not found). `owns(name)` picks the names the source handles (all by default). Registered tools always win over sourced ones, even when hidden, and each name comes from the first source that owns it. Services `list` and `call` read are request-level, like a handler's. Non-visibility middleware runs once around `list` with `target: ""`; visibility checks then filter each returned tool by name. The server has no schema for a sourced tool at call time, so it validates neither arguments nor `2026-07-28` parameter headers: the source must decode its own input.

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai"

class CurrentUser extends Context.Service<CurrentUser, {
  readonly id: string
  readonly isAdmin: boolean
}>()("acme/CurrentUser") {}

class Unauthorized extends Schema.Error<Unauthorized>("Unauthorized")({
  ...McpSchema.McpErrorBase.fields,
  _tag: Schema.tag("Unauthorized"),
  code: Schema.tag(-32001)
}) {}

declare const verify: (token: string) => Effect.Effect<CurrentUser["Service"], Unauthorized>

// Runs around every call, read, get, and completion of the registrations it is provided to.
const Auth = McpServer.middleware<{ provides: CurrentUser }>()((effect, { headers }) => {
  const token = headers["authorization"]
  return token === undefined
    ? Effect.fail(new Unauthorized({ message: "Missing credentials" }))
    : Effect.flatMap(verify(token), (user) => Effect.provideService(effect, CurrentUser, user))
})
const AdminOnly = McpServer.visibility(() => Effect.map(CurrentUser, (user) => user.isAdmin))

const ReadTools = Toolkit.make(
  Tool.make("comp_whoami", { success: Schema.String, dependencies: [CurrentUser] })
)
const AdminTools = Toolkit.make(
  Tool.make("comp_reset_cycle", { success: Schema.String, dependencies: [CurrentUser] })
)

export const Registrations = Layer.mergeAll(
  McpServer.toolkit(ReadTools).pipe(
    Layer.provide(Auth.layer),
    Layer.provide(ReadTools.toLayer({ comp_whoami: () => Effect.map(CurrentUser, (user) => user.id) }))
  ),
  McpServer.toolkit(AdminTools).pipe(
    // `Auth` runs outside the check, so the check can read CurrentUser.
    Layer.provide(AdminOnly.combine(Auth).layer),
    Layer.provide(AdminTools.toLayer({ comp_reset_cycle: () => Effect.succeed("reset") }))
  )
)
```

### Request context, client gating, and human input

- **`McpSchema.McpRequestContext`** is provided to every tool handler, resource `content`, and prompt `content`: transport-assigned `clientId`, selected `protocolVersion`, `clientCapabilities`, optional `clientInfo` and `requestMetadata`, and, on a continued `2026-07-28` call, `inputResponses` and `requestState`. Read it with `yield* McpSchema.McpRequestContext` or `McpSchema.McpRequestContext.useSync(f)`; `McpServer.clientCapabilities` reads just the capabilities. A toolkit tool declares it with `dependencies: [McpSchema.McpRequestContext]`, and `McpServer.toolkit` leaves it out of the Layer's requirements because each call supplies it. None of this authenticates the caller.
- **`McpSchema.McpServerClient`** exists only for initialized session-era clients. Its scoped `getClient` returns a reverse client for `listRoots`, `createMessage`, and `elicit`, with typed `McpReverseOperationUnsupported` and `McpReverseOperationError` failures. `2026-07-28` requests never have it.
- **`McpSchema.EnabledWhen`** is an annotation holding a predicate over `{ protocolVersion, capabilities, clientInfo }`: `.annotate(McpSchema.EnabledWhen, predicate)` on a `Tool`, or `annotations: Context.make(McpSchema.EnabledWhen, predicate)` on `addTool`, `prompt`, and `registerResource`. A false predicate removes the entry from that client's list, and a direct call fails as not found. It trims the catalog per client; it does not authorize.
- **`McpServer.elicit({ message, schema })`** returns `Effect<S["Type"], McpSchema.ElicitationDeclined, McpServerClient | S["DecodingServices"]>`. It sends a form-mode `elicitation/create` and decodes the accepted content. A decline or failed reverse request (including unsupported form elicitation) fails with `ElicitationDeclined`; a cancel interrupts the handler. A schema outside the form subset or accepted content that fails decoding is a defect. Declare `McpServerClient` for a session-only transport. With a stateless adapter in the list, use `Effect.serviceOption(McpSchema.McpServerClient)` as in the [dual-era gate](../deep-dives/exposing-an-effect-application-over-mcp#one-gate-for-both-eras).

```ts
import { Effect, Schema } from "effect"
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai"

declare const applyBandTable: (tableId: string) => Effect.Effect<void>
const Confirm = Schema.Struct({ confirm: Schema.Boolean })

const ApplyBandTable = Tool.make("comp_apply_band_table", {
  parameters: Schema.Struct({ tableId: Schema.String }),
  success: Schema.Struct({ applied: Schema.Boolean }),
  dependencies: [McpSchema.McpServerClient] // supplied per call to session clients
}).annotate(McpSchema.EnabledWhen, ({ protocolVersion, capabilities: { elicitation } }) =>
  protocolVersion === "2025-06-18" ? elicitation !== undefined :
    protocolVersion === "2025-11-25" && elicitation !== undefined &&
      (elicitation.form !== undefined || elicitation.url === undefined))

const BandToolkit = Toolkit.make(ApplyBandTable)
export const BandHandlers = BandToolkit.toLayer({
  comp_apply_band_table: Effect.fn("comp_apply_band_table")(function*({ tableId }) {
    const message = `Apply band table ${tableId} to every open cycle?`
    const { confirm } = yield* McpServer.elicit({ message, schema: Confirm }).pipe(
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed({ confirm: false }))
    )
    if (confirm) yield* applyBandTable(tableId)
    return { applied: confirm }
  })
})
```

- **`McpSchema.InputRequired`** is the stateless way to ask for input. A toolkit tool declares `failure: McpSchema.InputRequired` (in either failure mode) and its handler fails with `new McpSchema.InputRequired({ ... })`; `McpServer.toolkit` turns that into an `input_required` result, while the tool keeps its typed parameters and success schema. For a hand-written descriptor, register on the `McpServer.McpServer` service with `addTool`: a `McpSchema.Tool` (`inputSchema` must have an object root) and a `handle(payload)` that receives the raw arguments and returns `CallToolResult | InputRequired`, failing only with `McpSchema.InternalError | McpSchema.InvalidParams` and requiring only `McpRequestContext`. `new McpSchema.InputRequired({ inputRequests, requestState })` needs at least one of the two; each keyed request is `elicitation/create`, `sampling/createMessage`, or `roots/list`. The client calls again with the same arguments, the answers in `inputResponses` under your keys, and `requestState` echoed unchanged. A missing client capability fails the call with protocol error `-32021` and `data.requiredCapabilities`; a session-era client that receives `InputRequired` gets a protocol error; `InvalidParams` on a continued call becomes JSON-RPC `-32602`. `requestState` returns from the client, so seal it (HMAC, expiry, caller binding) before trusting it.

> **Migration:** Toolkit tools can now pause for input, so a tool written with `addTool` only to return `InputRequired` can move to a `Tool` with `failure: McpSchema.InputRequired`. `InputRequired` is now a `Schema.TaggedClass` rather than a `Data.TaggedClass`: its constructor validates the request shape and throws on invalid input.

The next two snippets show only the protocol exchange. An answer can arrive without a prior call and is not proof of human consent. Before a real write, authorize the caller, verify the pending operation and use a trusted approval channel; see [Human in the loop](../deep-dives/exposing-an-effect-application-over-mcp#human-in-the-loop).

```ts
import { Effect, Schema } from "effect"
import { McpSchema, Tool, Toolkit } from "effect/ai"

declare const lockCycle: (cycleId: string) => Effect.Effect<void>
const requestedSchema = { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] }
const Accepted = Schema.Struct({ action: Schema.Literal("accept"), content: Schema.Struct({ confirm: Schema.Literal(true) }) })

const LockCycle = Tool.make("comp_lock_cycle", {
  parameters: Schema.Struct({ cycleId: Schema.String }),
  success: Schema.Struct({ locked: Schema.Boolean }),
  failure: McpSchema.InputRequired, // returned to the client as an input_required result
  dependencies: [McpSchema.McpRequestContext]
}).annotate(McpSchema.EnabledWhen, (client) => client.protocolVersion === "2026-07-28")

const LockToolkit = Toolkit.make(LockCycle)
export const LockHandlers = LockToolkit.toLayer({
  comp_lock_cycle: Effect.fn("comp_lock_cycle")(function*({ cycleId }) {
    const answer = (yield* McpSchema.McpRequestContext).inputResponses?.["confirm"]
    if (answer === undefined) {
      const message = `Lock ${cycleId}? Managers can no longer edit proposals.`
      return yield* Effect.fail(new McpSchema.InputRequired({
        inputRequests: { confirm: { method: "elicitation/create", params: { mode: "form", message, requestedSchema } } }
      }))
    }
    if (!Schema.is(Accepted)(answer)) return { locked: false }
    yield* lockCycle(cycleId)
    return { locked: true }
  })
})
```

The same pause with a hand-written descriptor:

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { McpSchema, McpServer } from "effect/ai"

declare const lockCycle: Effect.Effect<void>
const requestedSchema = { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] }
const isConfirmed = Schema.is(Schema.Struct({
  action: Schema.Literal("accept"),
  content: Schema.Struct({ confirm: Schema.Literal(true) })
}))
const text = (text: string) => new McpSchema.CallToolResult({ content: [{ type: "text", text }] })

export const LockCycle = Layer.effectDiscard(McpServer.McpServer.use((server) =>
  server.addTool({
    tool: new McpSchema.Tool({ name: "comp_lock_cycle", inputSchema: { type: "object" } }),
    annotations: Context.make(McpSchema.EnabledWhen, (client) => client.protocolVersion === "2026-07-28"),
    handle: () =>
      Effect.gen(function*() {
        const answer = (yield* McpSchema.McpRequestContext).inputResponses?.["confirm"]
        if (answer === undefined) {
          const message = "Lock FY27-merit? Managers can no longer edit proposals."
          return new McpSchema.InputRequired({
            inputRequests: { confirm: { method: "elicitation/create", params: { mode: "form", message, requestedSchema } } }
          })
        }
        if (!isConfirmed(answer)) return text("Not locked.")
        yield* lockCycle
        return text("Locked.")
      })
  })
))
```

- **Authenticate by wrapping the HTTP layer.** `layerHttp` does not authenticate. Provide typed route middleware to it — `McpServer.layerHttp({ ..., registrations }).pipe(Layer.provide(BearerAuth.layer))`, where `BearerAuth = HttpRouter.middleware<{ provides: Principal }>()(...)` — and its routes are wrapped, because `router.add` applies the route middleware found where a route is registered; routes merged beside it (a public metadata route) are not. Declare `Principal` as a tool `dependency` (or read it in a resource or prompt handler): `layerHttp` turns that request-level requirement into the `HttpRouter` requirement `BearerAuth.layer` satisfies, so a composition that forgets the middleware does not compile. A low-level `addTool` handler may require only `McpRequestContext`, so it reads the principal with `Effect.serviceOption` and fails closed.

### Skills

`McpServer.skill({ uri, files, annotations? })` (a registration Layer) and `McpServer.registerSkill(options)` (its Effect form) publish an [Agent Skill](https://agentskills.io/) under the MCP Skills extension (SEP-2640). `uri` addresses the skill's `SKILL.md`, normally `skill://<path>/SKILL.md`; its last directory segment is the skill's name and must equal the frontmatter `name`. `files` (`McpServer.SkillOptions`) maps paths relative to the skill root to `McpServer.SkillFile` values — a string, a `Uint8Array`, or `{ content, mimeType? }` (otherwise the MIME type comes from the extension) — and must include `SKILL.md`. Both also accept a [`Skill.Skill`](ai-language-models#skill) value with the remaining options — `McpServer.skill(skill, { uri, annotations? })` — and publish its `Skill.toFiles` rendering.

- **What clients get.** Every file is a resource served verbatim; the bytes are copied at registration. `skills/list` and `skills/get` return each skill with its parsed frontmatter and a manifest of every file's SHA-256 digest and size, and `resources/directory/read` browses the skill namespace. The server declares the `io.modelcontextprotocol/skills` extension once a skill is registered, on every supported protocol revision.
- **Validation at build time.** The Layer fails with `IllegalArgumentError` for a name that does not match the URI, a `SKILL.md` without YAML frontmatter, frontmatter that is not a valid `McpSchema.SkillFrontmatter` (for example a non-string `metadata` value), a file path that leaves the skill, more than 512 files or 16 MiB, a skill directory that contains or lies inside another skill's, or a file URI already registered as a resource. Registering a resource at a skill file's URI afterwards is a defect.
- **Quote ambiguous YAML.** Clients may parse frontmatter as YAML 1.1, which turns `yes` or `1.0` into a boolean or number; quote such strings.
- Digests use `crypto.subtle`, so the runtime must provide WebCrypto.

```ts
import { Layer } from "effect"
import { McpProtocol, McpServer } from "effect/ai"

const MeritCycleSkill = McpServer.skill({
  uri: "skill://comp/merit-cycle/SKILL.md",
  files: {
    "SKILL.md": `---
name: merit-cycle
description: Draft and review merit proposals with the comp tools
---

Read references/bands.md before proposing any increase.
`,
    "references/bands.md": "Proposals above the band maximum need an HRBP exception.\n"
  }
})

export const SkillsServer = McpServer.layerHttp({
  name: "Comp Server",
  version: "1.0.0",
  path: "/mcp",
  protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
  registrations: Layer.mergeAll(MeritCycleSkill)
})
```

A skill tells an agent how to use your tools; it grants nothing. Hosts must ignore `allowed-tools` and similar permission-widening frontmatter unless the user approved it, and your handlers still authorize every call.

### Tracing

Every request runs in a server span that follows the OpenTelemetry MCP semantic conventions; `RpcServer` tracing is off for MCP.

- **Names.** `{method} {target}` for `tools/call` and `prompts/get` of a **registered** tool or prompt (for example `tools/call comp_get_salary_band`), otherwise the bare method, so an unknown name a caller sends never reaches telemetry. Resource URIs stay out of span names.
- **Attributes.** `mcp.method.name`, `mcp.protocol.version`, `jsonrpc.request.id`, `mcp.session.id` (HTTP sessions), `network.transport` (`tcp` or `pipe`), `gen_ai.operation.name: "execute_tool"` and `gen_ai.tool.name` for tool calls, `gen_ai.prompt.name`, and `mcp.resource.uri` for reads and subscriptions of registered **static** resources (never a URI matched by a template). These target attributes, and `gen_ai.tool.call.arguments` (only when `Toolkit.RecordToolArguments` is `true`), are recorded only for registered targets; tools from a [tool source](#request-level-dependencies-middleware-and-visibility) are not registered, so their calls get the bare method.
- **Parenting.** A W3C `traceparent` in `params._meta` becomes the span's parent, so a client's trace continues into the server; the transport span (the HTTP server span) is then linked rather than parenting it. `_meta` claims other than `traceparent` are ignored.
- **Status.** A tool result with `isError: true` sets `error.type: "tool_error"`. A JSON-RPC error sets `rpc.status_code`; request errors (parse error, invalid request, method not found, invalid params, resource not found) leave the span successful, while server errors also set `error.type` to the code.

> **Migration:** MCP spans are no longer named `McpServer.*` and no longer carry `rpc.*` attributes other than `rpc.status_code`. Update dashboards, sampling rules, and alerts to the names and attributes above.

For the full architecture — protocol eras, catalog design, OAuth resource-server middleware, sealed `requestState`, a dual-era confirmation gate, idempotency, and in-process tests — read [Exposing an Effect Application over MCP](../deep-dives/exposing-an-effect-application-over-mcp).

**Reach for it when** you want capabilities usable from Claude Desktop, an IDE, or any MCP client — without writing JSON-RPC by hand.

## McpClient

`effect/ai/McpClient` — experimental

A scoped client for **calling another MCP server** over stdio or Streamable HTTP. Pass one `protocol` adapter: `2025-03-26`, `2025-06-18`, `2025-11-25`, or `2026-07-28`. The client checks that the server supports that revision rather than switching versions. Inspect `client.protocolVersion`, `capabilities`, `serverInfo`, and `instructions`; use `listTools`, `listPrompts`, `listResources`, `callTool`, `getPrompt`, `readResource`, the Skills extension, or adapt remote tools to a `Toolkit`. There is no resource-template listing, completion, logging control, subscription, or OAuth flow. Server requests other than `ping` get method-not-found, so session-era elicitation, sampling, and roots are unavailable. On `2026-07-28` you can answer a paused tool call; an `input_required` result of another method fails with reason `UnsupportedError`.

- **Layers own the connection.** `McpClient.layerHttp({ name, version, protocol, url, headers? })` needs an `HttpClient`. On scope close it attempts DELETE for a live session id (five-second timeout, errors ignored). This is not guaranteed cleanup: `McpServer.layerHttp` declines DELETE by default. `McpClient.layerStdio({ name, version, protocol, command })` uses `ChildProcessSpawner` (for example `NodeServices.layer`); on close it ends stdin and waits up to five seconds, then escalates to `SIGTERM` and after five more seconds `SIGKILL` if needed. Without a Layer, provide a `McpClient.Transport` from `McpClient.http` / `McpClient.stdio` to `McpClient.make` inside `Effect.scoped`. Keep even a derived toolkit's calls inside the connection scope.
- **`callTool` takes a discovered descriptor**, not a name, because on `2026-07-28` HTTP its `x-mcp-header` annotations decide which arguments are mirrored into headers. Without `schema` it returns the whole `McpSchema.CallToolResult`, including `isError: true` results — the caller decides. With `schema` it decodes `structuredContent` (the schema's decoding services become requirements) and a tool-reported error fails with reason `ToolError`, which keeps the result. `2025-03-26` has no structured results, so a `schema` there decodes `undefined`, and a tool that returns plain text (an Effect toolkit tool with a string success schema, for one) has no `structuredContent` to decode: read its `content` instead. Remote input schemas are metadata only; arguments are not validated against them.
- **Paused calls (`2026-07-28`).** Declare what the client can collect with `capabilities: { elicitation?: { form?, url? }, sampling?: { context?, tools? }, roots? }` on the client options (earlier revisions reject them with `ConfigurationError`). A tool call that returns `input_required` fails with reason `InputRequiredError`, whose `result` holds `inputRequests` and `requestState`. Gather the answers (or forward them: `new McpSchema.InputRequired(reason.result)` passes the pause on to your own client) and call again with the same tool and arguments plus `inputResponses` keyed as requested and the unchanged `requestState`. Sending continuation fields on an earlier revision fails with `ConfigurationError`.
- **Cache hints.** `listToolsWithCacheHint(options?)` returns `{ tools, cacheHint }`, where `cacheHint` (`McpClient.ListCacheHint`) aggregates every page of a `2026-07-28` listing: the smallest `ttlMs`, and `cacheScope: "public"` only when every page was public. It is `undefined` on earlier revisions or when the server has no tools capability. The client caches nothing itself.
- **Deadlines and limits.** Initialization and each discovery scan get separate deadlines (`timeout`, default 60 seconds), not a fresh timeout per page. `callTool`, `getPrompt`, `readResource`, `getSkill`, and `readSkillResource` are unbounded unless given `{ timeout }`. Discovery follows cursors and fails with `LimitError` on a repeated cursor or exceeding 100 pages or 10,000 items by default. Override with `discoveryLimits: { maxPages, maxItems }` or per scan with `{ limits }` (nonnegative safe integers, otherwise `ConfigurationError`). A missing capability makes the corresponding list empty and retrieval fail with `UnsupportedError`. Messages over `maxMessageBytes` (default 16 MiB) are rejected both ways.
- **Retry boundary.** Only stateless initialization retries `server/discover` once when the unsupported-version error names the requested version as both requested and supported. Tool calls are not retried. A `TimeoutError` says nothing about whether a write committed. Discovery skips tools requiring Tasks and, on stateless HTTP, tools with unsupported `x-mcp-header` annotations.
- **`McpClient.toolkit(client, prefix?)`** snapshots the remote tools as a `Toolkit.WithHandler` that `LanguageModel` accepts, non-strict, with `McpClientError` as each tool's `failureMode: "error"` failure. Results become text; binary content and tool-reported errors fail the handler. Build a new toolkit to see server changes. Treat these tools like any [externally sourced tool](ai-language-models): they run code you do not control.
- **`McpClient.toolkit(client, options)`** configures that binding. `tools` binds an **approved snapshot** of descriptors instead of discovering; it pins what the model sees, not the remote implementation. Names including `prefix` must be unique and match `^[a-zA-Z0-9_-]{1,64}$` or binding fails with `ConfigurationError`. `resultMode: "complete"` returns the whole `CallToolResult` and sends its content to the model as text and file parts; `failureMode: "return"` hands `McpClientError` failures (transport errors included, and `ToolError` with the failed result) back to the model. `timeout` bounds each call. `trustAnnotations: true` copies the server's hints into `Tool.Readonly` / `Destructive` / `Idempotent` / `OpenWorld` / `Title` but never sets approval. `transformTool(tool, descriptor)` derives each tool before binding — `setNeedsApproval`, `annotate`, `addDependency` — keeping its name, schemas, and failure mode. Each tool is a `McpClient.RemoteTool<ResultMode, FailureMode, Requirements>` annotated with its `McpClient.ToolDescriptor`, which is server-provided and untrusted.
- **Skills.** Pass `extensions: { skills: true }` to declare the extension; without it the skill methods fail with `ConfigurationError`. `listSkills()` returns every `McpSchema.Skill` (none when the server does not declare the extension; an invalid entry fails the listing unless `onInvalidSkill` collects it), `getSkill({ uri })` fetches one by its `SKILL.md` URI, and `readResourceDirectory({ uri })` lists a skill directory when the server declares `directoryRead`. Read skill files with `readSkillResource({ skill, uri })`, not `readResource`: it reads only files in the skill's manifest (or directory, for a `"dynamic"` skill) and fails with `ValidationError` unless the bytes match the listed digest and size and a `SKILL.md`'s frontmatter equals the listed one. Only `name` and `description` are checked on received frontmatter; decode with `McpSchema.SkillFrontmatter` for the rest, and never let `allowed-tools` widen permissions without user approval.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Layer, Schema } from "effect"
import { LanguageModel, McpClient, McpProtocol, type McpSchema } from "effect/ai"
import { FetchHttpClient } from "effect/http"

const ReportsMcp = McpClient.layerHttp({
  name: "comp-assistant",
  version: "1.0.0",
  protocol: McpProtocol.v2026_07_28,
  url: "https://reports.acme.example/mcp",
  headers: { authorization: "Bearer <service token>" }
}).pipe(Layer.provide(FetchHttpClient.layer))

const Headcount = Schema.Struct({ count: Schema.Number })

// A reviewed snapshot of the server's tools; anything else stays unbound.
declare const approvedTools: ReadonlyArray<McpSchema.Tool>

export const askReports = Effect.gen(function*() {
  const client = yield* McpClient.McpClient
  const toolkit = yield* McpClient.toolkit(client, {
    prefix: "reports__",
    tools: approvedTools,
    timeout: "10 seconds",
    // Our local policy, not the server's readOnlyHint, decides when approval is needed.
    transformTool: (tool, descriptor) =>
      descriptor.name === "headcount" ? tool : tool.setNeedsApproval(true)
  })
  // Use the handlers before Effect.provide releases the connection.
  return yield* LanguageModel.generateText({ prompt: "Get the Engineering headcount.", toolkit, concurrency: 2 })
}).pipe(Effect.provide(ReportsMcp))

export const headcount = (orgUnit: string) =>
  Effect.gen(function*() {
    const client = yield* McpClient.McpClient
    const tools = yield* client.listTools()
    const tool = tools.find((t) => t.name === "headcount")
    if (tool === undefined) return yield* Effect.die("reports server has no headcount tool")
    // Decodes structuredContent; a tool-reported error fails with reason ToolError.
    return yield* client.callTool({ tool, arguments: { orgUnit }, schema: Headcount }, { timeout: "5 seconds" })
  }).pipe(Effect.provide(ReportsMcp))
```

Static credentials fit in `headers`; for rotating tokens, wrap the `HttpClient` with `HttpClient.mapRequestEffect`.

**Reach for it when** your Effect program must consume tools, prompts, or resources that another process publishes over MCP.

## McpClientError

`effect/ai/McpClientError` — experimental

Every `McpClient` failure is one `McpClientError` (`_tag: "McpClientError"`) whose `reason` says what happened: `TransportError`, `ProtocolError` (JSON-RPC `code`, `data`), `HttpError` (`status`, `wwwAuthenticate`, `retryAfter`, and any JSON-RPC error in the body), `ClosedError` (`sessionExpired`), `TimeoutError` (`operation`), `LimitError`, `UnsupportedError`, `ValidationError`, `ConfigurationError`, `ToolError` (the tool's `result`), and `InputRequiredError` (a paused `2026-07-28` call's `inputRequests` and `requestState`). The error's `message` and `cause` come from its reason. `isMcpClientError` and `isMcpClientErrorReason` are the guards.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Schema } from "effect"
import type { McpClient, McpSchema } from "effect/ai"

const Report = Schema.Struct({ count: Schema.Number })

export const readOrDefer = (client: McpClient.McpClient, tool: McpSchema.Tool) =>
  client.callTool({ tool, arguments: { reportId: "q3" }, schema: Report }, { timeout: "2 seconds" }).pipe(
    Effect.map((report) => ({ status: "ready" as const, report })),
    Effect.catchReason("McpClientError", "TimeoutError", () => Effect.succeed({ status: "deferred" as const }))
  )
```

An HTTP `404` after a session id was issued makes that transport unusable (`ClosedError` with `sessionExpired: true`). Rebuild the client to initialize a fresh session; retrying against the old client cannot restore it. A stateless HTTP `404` is an `HttpError` instead.

**Reach for it when** recovering from specific remote-MCP failures: `Effect.catchReason` / `catchReasons` select reasons, `Effect.catchTag("McpClientError", ...)` handles them all.

## McpTest

`effect/ai/McpTest` — unstable

`McpTest.makeClient(registrations, { protocols, protocolVersion?, clientInfo?, clientCapabilities? })` builds `McpServer.layer` over an in-memory `RpcServer.Protocol` and returns a typed client in the surrounding `Scope`. It defaults to the first adapter, runs the `initialize` handshake only for session revisions, and adds metadata per request for `2026-07-28`. Pass a schema **instance** for `clientCapabilities`, for example `new McpSchema.ClientCapabilities({ elicitation: { form: {} } })`. Optional `name`, `version`, `instructions`, and `extensions` describe the server.

- `ping`, `listTools`, `callTool`, `listResources`, `listResourceTemplates`, `readResource`, `subscribe`/`unsubscribe`, `listPrompts`, `getPrompt`, `complete`, and `setLevel` exercise JSON-RPC encoding, routing, middleware, and visibility. Protocol errors fail with `McpSchema.McpError`; a tool result with `isError: true` still succeeds as an Effect.
- On `2026-07-28`, a paused `callTool` or `getPrompt` fails with `McpSchema.InputRequired`, carrying `inputRequests` and `requestState`. Resume by calling again with `inputResponses` and the unchanged `requestState`. On session revisions that error is absent from the type.
- Notifications arrive on `client.notifications`. Server-to-client requests (elicitation, sampling, roots) get method-not-found, so test `elicit` over a session transport. To check HTTP admission and routing headers, use `HttpRouter.toWebHandler` as in the [deep dive](../deep-dives/exposing-an-effect-application-over-mcp#test-it-in-process).

The transport supplies `Scope` and `McpRequestContext` (and `McpServerClient` when every adapter is session-based); other request-level dependencies need test middleware, exactly as on stdio. Providing the service directly does not compile.

```ts
import { assert, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema } from "effect"
import { McpProtocol, McpServer, McpTest, Tool, Toolkit } from "effect/ai"

class CurrentUser extends Context.Service<CurrentUser, { readonly id: string }>()("acme/CurrentUser") {}

const WhoAmI = Tool.make("comp_whoami", { success: Schema.String, dependencies: [CurrentUser] })
const Tools = Toolkit.make(WhoAmI)
const AsTestUser = McpServer.middleware<{ provides: CurrentUser }>()((effect) =>
  Effect.provideService(effect, CurrentUser, { id: "test-user" })
)

const Registrations = McpServer.toolkit(Tools).pipe(
  Layer.provide(AsTestUser.layer),
  Layer.provide(Tools.toLayer({ comp_whoami: () => Effect.map(CurrentUser, (user) => user.id) }))
)

it.effect("calls a tool over the JSON-RPC wire encoding", () =>
  Effect.gen(function*() {
    const client = yield* McpTest.makeClient(Registrations, { protocols: [McpProtocol.v2025_11_25] })
    const listed = yield* client.listTools()
    assert.deepStrictEqual(listed.tools.map((tool) => tool.name), ["comp_whoami"])
    const result = yield* client.callTool({ name: "comp_whoami", arguments: {} })
    assert.deepStrictEqual(result.content, [{ type: "text", text: "test-user" }])
  }).pipe(Effect.scoped))
```

**Reach for it when** testing registrations, middleware, visibility, and the wire shape of results without opening a socket; reach for `HttpRouter.toWebHandler` when the HTTP admission rules themselves are under test.
