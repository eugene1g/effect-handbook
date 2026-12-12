# Exposing an Effect Application over MCP

`McpServer`, `McpProtocol`, `McpSchema`, `McpTest`, `Tool`, and `Toolkit` are all tagged `@stability unstable`, and `McpClient` is `@stability experimental`: pin Effect, and re-check this guide when you upgrade.

The Model Context Protocol (MCP) lets an agent host discover what your application can do and call it: tools to act, resources to read, prompts to start a task. `effect/ai/McpServer` turns a `Toolkit` and a few Layers into a server. It handles JSON-RPC framing, protocol negotiation, JSON Schema generation, argument decoding, and result encoding. Everything that makes the server safe to expose is still yours: who the caller is, which tenant they act for, what they are allowed to change, and what happens when a call arrives twice.

This guide builds that server for a compensation platform. It assumes you already know Effect services and Layers, `HttpRouter`, and `Tool`/`Toolkit`. See the [MCP reference](../systems/mcp#mcpserver) for exact wire outcomes. The snippets compile independently. When assembling them, use the full `Principal` from the OAuth section, combine the `Proposals` operations into one service, and supply your repositories and identity verifier.

**What you will build.** An `acme-comp` MCP server that:

- exposes salary bands, eligible employees, and draft merit proposals as curated tools, a band resource template, and a review prompt;
- runs over stdio for desktop clients and over Streamable HTTP for remote agents, serving the stateless `2026-07-28` revision and the session-based `2025-11-25` revision from one endpoint;
- acts as an OAuth resource server: a public metadata route, a bearer-token middleware that provides a `Principal`, and scope checks inside handlers;
- asks the user to confirm a submission, by elicitation on session clients and by a sealed `InputRequired` round trip on stateless clients;
- reads the caller through request-level dependencies that the compiler will not let you forget;
- collapses retried writes with idempotency keys, reports internal faults, and is tested in-process without opening a socket.

## MCP is a boundary, not your agent loop

An MCP server is an external interface, like an HTTP API. It is not how your own application talks to a model. Inside the process, a model call takes a `Toolkit` directly: `LanguageModel.generateText({ toolkit, ... })` decodes the model's tool calls and runs your handlers (see [Building a Production AI Capability](building-a-production-ai-capability)). Add MCP when another process — a desktop assistant, an IDE, a third-party agent — needs to discover and invoke those capabilities.

The same `Toolkit` value serves both surfaces. Define each tool once with `Tool.make`, implement handlers once with `toolkit.toLayer`, then pass the toolkit to `LanguageModel` in-process and register it with `McpServer.toolkit` for external clients. The handlers do not know which surface called them, which is the point: authorization and tenancy live in the handlers, so both surfaces enforce the same rules.

**What the server owns.** Protocol negotiation per client, `tools/list` / `resources/list` / `prompts/list`, JSON Schema for each tool's parameters and output, decoding arguments through your `Schema`, encoding results, mapping handler outcomes to wire results, list-changed notifications, and completions for resource and prompt parameters.

**What you own.** Authentication, tenant binding, per-tool authorization, confirmation of consequential actions, idempotency, rate limits, request-size limits, and audit records. Protocol negotiation is not authorization.

**What Effect does not ship.** Say this plainly in design reviews so nobody waits for it:

- **No full agent host.** [`McpClient`](../systems/mcp#mcpclient) (experimental) discovers and calls a remote server's tools, prompts, resources, and Agent Skills on `2025-03-26` through `2026-07-28`, and `McpClient.toolkit` hands remote tools to a model. On `2026-07-28` it surfaces a paused tool call as `InputRequiredError` so your code can answer it and call again. It has no OAuth flow, automatic tool retries, session-era sampling, elicitation, roots, or subscriptions. Apply the same policy as for [dynamic and MCP-sourced tools](building-a-production-ai-capability#adjacent-capabilities-same-discipline).
- **No built-in MCP authorization.** Your middleware verifies tokens and issues challenges; your public route serves protected-resource metadata. Effect provides [JWT verification](../interfaces/cryptography#jwt), not the policy for admitting a caller.
- **No Tasks extension helpers.** Long-running work has no built-in task handle. Return a job id from a tool and expose its status as a tool or resource. The server's `extensions` option advertises extension capabilities, but implementing an extension is your code.
- **No full legacy HTTP transport.** `layerHttp` implements the single-endpoint Streamable HTTP topology only: no standalone GET event stream, no event resumption, and no time-based session expiry. Sessions are bounded by count instead: `maxSessions` (default `10_000`) evicts the least recently used idle sessions when a new client initializes, and an evicted session id gets `404`, so session clients must handle re-initialization. Client-initiated session termination is available as an opt-in: pass `allowSessionTermination: true` and DELETE on the session path interrupts active requests and returns `404` for subsequent ones.

## Choose transports and protocol eras

### Streamable HTTP or stdio

Pick the transport by who launches the process.

- **stdio** (`McpServer.layerStdio`) — the client starts your server as a subprocess and speaks newline-delimited JSON-RPC over stdin/stdout. Use it for desktop assistants and IDEs. Bind the trusted local login to an application principal; the OS account alone doesn't grant a tenant or scopes. Route logs to stderr: stdout carries protocol frames only. On EOF, the default `onStdinEnd: "drain"` ends subscriptions, lets accepted requests finish, and exits with code `0` under the default teardown. An unfinished handler can keep it alive. Use `"interrupt"` to flush queued output, close stdout, then interrupt handlers and wait for their finalizers without sending further responses.
- **Streamable HTTP** (`McpServer.layerHttp`) — your server listens and remote clients POST JSON-RPC to one path. Use it for shared, multi-tenant deployments. You must authenticate every request.

`layerHttp` provides `McpServer` and requires `HttpRouter.HttpRouter`, startup services for `registrations`, and whatever those registrations still need per request. Construction can fail with `Cause.IllegalArgumentError` or the registrations' errors. It registers POST at `path` and answers GET, PUT, PATCH, and OPTIONS there with `405`. DELETE also returns `405` unless a session adapter is configured and termination explicitly enabled. Its boundary checks are strict:

- a request that carries an `Origin` header gets `403` unless that exact origin is in `allowedOrigins`; requests without `Origin` (command-line agents, server-to-server calls) pass;
- POST requires `Content-Type: application/json` (`415` otherwise) and an `Accept` header listing both `application/json` and `text/event-stream` with positive quality (`406` otherwise);
- a POST that carries only notifications is answered with `202`.

Origin and media-type rejections and a `404` for an unknown or evicted session id carry JSON-RPC errors. A `405` has an `Allow` header and an empty body. Even with the `2024-11-05` adapter, this is a single endpoint, not the historical two-endpoint HTTP+SSE transport.

Because OPTIONS returns `405`, the endpoint does not answer browser CORS preflights. Most MCP clients are not browsers; if one is, make that decision deliberately in front of the route.

For a serverless host such as Cloudflare Workers, choose `McpServer.layerHttpRequestScoped` instead: every POST owns its server until its response body completes, so no server fiber, timer, or queue consumer survives the request. It only accepts stateless adapters (use `[McpProtocol.v2026_07_28]`), retains tools/resources/prompts/completions and sealed `InputRequired` round trips, and forwards request-local progress/logs. It has no sessions, legacy `elicit`, subscriptions, broadcast list changes, or DELETE termination. Discovery reports `listChanged: false`; `subscriptions/listen` is method-not-found. The dual-era example below deliberately stays on long-lived `layerHttp`; do not swap its transport while retaining the session adapter. A long-lived endpoint may independently opt out of stateless subscriptions with `allowSubscriptions: false`.

### One server, two eras

`protocols` is a non-empty list of adapters. Effect ships five: `McpProtocol.v2024_11_05`, `v2025_03_26`, `v2025_06_18`, and `v2025_11_25`, which are session-based (the client sends `initialize`, the server issues a session), and `v2026_07_28`, which is stateless. One endpoint can serve several eras at once, so old and new clients share a deployment. Two rules apply:

- **Distinct versions, at most one stateless adapter.** Repeating a version or listing two stateless adapters fails the server Layer with `IllegalArgumentError` when it builds.
- **The list is the contract.** A session client that offers an unlisted version on `initialize` is answered with the first session adapter in your list, and the client decides whether to continue. Do not list revisions you have not tested.

### What the stateless era changes

`2026-07-28` removes `initialize` and protocol sessions. Every request carries its protocol version, client capabilities, and optional client identity in `params._meta`. HTTP requires matching `Mcp-Protocol-Version` and `Mcp-Method` headers, plus `Mcp-Name` for tool calls, prompt retrieval, and resource reads (the URI). A client can call `server/discover` to read the server's identity, capabilities, and `instructions`, and receives list-changed notifications through `subscriptions/listen` when the transport can push. Design for these consequences:

- **Context is per request.** `McpSchema.McpRequestContext` is rebuilt for every call. There is no session or `McpSchema.McpServerClient`, so the server cannot send requests back to the client mid-call. Store pending state in a shared database and return an opaque reference, or seal the state in a `requestState` string — see [Human in the loop](#human-in-the-loop).
- **Any replica can answer.** Session-era sessions live in an in-memory map in the process that issued them, so session clients need sticky routing; stateless requests do not.
- **A lost response leaves an unknown outcome.** A client may retry with a new JSON-RPC id. The server cannot tell a retry from a new intent, so writes need idempotency keys derived from the intent, never from that id.
- **Cancellation is a closed stream.** On stateless HTTP, `notifications/cancelled` is accepted and ignored; the client cancels by closing the response stream, which interrupts your handler's fiber. Interruption can land anywhere before your commit, so make writes atomic and idempotent.
- **Logging and progress follow the request.** A per-request log level in `_meta` sets `References.CurrentLogLevel` for the handler, and progress notifications reach the client only for the `progressToken` its request carried, and only until that request completes, is cancelled, or disconnects.
- **Traces follow the client.** A W3C `traceparent` in `params._meta` parents the server's `tools/call <name>` span, so one trace spans the agent and your handlers (see [Tracing](../systems/mcp#tracing)).

### Registrations and request-level services

Pass the capability Layers as `registrations` so they build before the transport reads the first request. Capture shared services such as repositories when building the handlers. Declare the caller as a [request-level dependency](../systems/mcp#request-level-dependencies-middleware-and-visibility): a tool names it in `dependencies`, a resource or prompt handler requires it in its Effect. The Layer carries `McpServer.McpRequest<"Requires", Principal>` until middleware or the transport discharges it. A startup `Layer.succeed(Principal, ...)` cannot. `layerHttp` turns this marker into an `HttpRouter` requirement, so the same bearer-token route middleware that answers `401` supplies the caller. On stdio use MCP middleware. Omitting the provider leaves an unmet requirement.

> **Migration:** 4.0 code provided the transport to the capabilities (`CompCapabilities.pipe(Layer.provide(McpServer.layerHttp(...)))`) and read the caller with `Effect.serviceOption` to keep it out of the toolkit Layer's requirements. Pass `registrations` instead, and declare the caller as a tool `dependency`.

**Entrypoint sketch.** One set of capabilities, two transports. Supply `CompCapabilities` with its startup services already provided, `BearerAuth` with a verifier, and an authorized local principal with the baseline read scope. Both transports share the same identity and protocol list.

```ts
import { NodeHttpServer, NodeRuntime, NodeStdio } from "@effect/platform-node"
import { Context, Effect, Layer, Logger } from "effect"
import { McpProtocol, McpServer } from "effect/ai"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"

class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
  readonly clientId: string
  readonly scopes: ReadonlySet<string>
}>()("acme/Principal") {}

// Toolkit, resources, and prompts — built in "Shape the catalog". Registrations need
// the McpServer service, and their handlers read the caller per request.
declare const CompCapabilities: Layer.Layer<
  never,
  never,
  McpServer.McpServer | McpServer.McpRequest<"Requires", Principal>
>
// Verifies the bearer token for HTTP requests (see "Authorize as an OAuth resource server").
declare const BearerAuth: HttpRouter.Middleware<{
  provides: Principal
  handles: never
  error: never
  requires: never
  layerError: never
  layerRequires: never
}>
// The authenticated local user and a stable client id for this stdio integration.
declare const localPrincipal: Principal["Service"]

const identity = {
  name: "acme-comp",
  version: "1.6.0",
  // Returned by `initialize` and `server/discover`: tell the client how to use the server.
  instructions: "Compensation planning for the caller's tenant. Read bands and employees freely. " +
    "Draft proposals with comp_draft_proposal; nothing is submitted until the user confirms " +
    "comp_submit_proposals.",
  // One stateless revision, one session revision. A session client offering an unlisted
  // version on `initialize` is answered with the first session adapter in this list.
  protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25]
} as const

// Streamable HTTP: one POST endpoint on the router that `HttpRouter.serve` builds. The
// per-request Principal becomes an HttpRouter requirement that BearerAuth satisfies.
export const HttpMcp = McpServer.layerHttp({
  ...identity,
  path: "/mcp",
  // Browser-originated requests must come from these exact origins, or get 403.
  allowedOrigins: ["https://comp.acme.example"],
  registrations: CompCapabilities
}).pipe(Layer.provide(BearerAuth.layer))

// stdio has no HTTP request, so an MCP middleware supplies the Principal for every request.
const LocalUser = McpServer.middleware<{ provides: Principal }>()((effect) =>
  Effect.provideService(effect, Principal, localPrincipal)
)

// stdio: the client launches this process; stdout carries protocol frames only.
export const StdioMcp = McpServer.layerStdio({
  ...identity,
  registrations: CompCapabilities.pipe(Layer.provide(LocalUser.layerGlobal))
}).pipe(
  Layer.provide(NodeStdio.layer),
  Layer.provide(Layer.succeed(Logger.LogToStderr)(true))
)

const HttpServerLive = HttpRouter.serve(HttpMcp).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port: 8080 }))
)

if (process.argv.includes("--stdio")) {
  Layer.launch(StdioMcp).pipe(NodeRuntime.runMain)
} else {
  Layer.launch(HttpServerLive).pipe(NodeRuntime.runMain)
}
```

`HttpMcp` goes straight into `HttpRouter.serve`. Every entrypoint builds its own router in a forked memo map, so a route provided with its own `HttpRouter.layer` inside the argument is never mounted, and a stateful service first built inside the argument is private to that entrypoint (see the [HttpRouter warning](../interfaces/http-server#httprouter)). Provide shared services — database clients, repositories, the token verifier — outside `serve`, as the authorization section does.

## Shape the catalog

### Tool, resource, or prompt

Choose the primitive by who decides to use it.

| Primitive | Chosen by | Use it for | Compensation example |
| --- | --- | --- | --- |
| Tool | The model, during a task | Reads that need arguments, and every write | `comp_get_salary_band`, `comp_draft_proposal` |
| Resource | The host or the user, as context | Addressable, read-only documents | `comp://bands/{jobFamily}/{level}` |
| Prompt | The user, from a menu | A reusable task template that steers the model through your tools | `review-merit-proposals` |

For a model-initiated operation, make it a tool. Check the target host's support before relying on resource or prompt discovery. Never make a write a resource or a prompt.

To teach agents a workflow across several tools — "read the band before drafting, never submit without confirmation" — publish an Agent Skill with [`McpServer.skill`](../systems/mcp#skills): a `SKILL.md` plus supporting files that hosts with the Skills extension discover and load. A skill is guidance, like a description; it never grants permissions, and handlers keep enforcing every rule it states.

### Names, descriptions, and annotations

The model reads names, descriptions, and parameter descriptions to decide what to call. Write them for that reader:

- **One verb per tool, a stable prefix.** `comp_search_employees`, not `employees` or `manage_comp`. The prefix keeps names unique when a host loads several servers.
- **Say what it returns, what it does not do, and what to call next.** "Does not return salary amounts", "nothing is submitted by this call".
- **Describe parameters, bound them, and give an example value.** `Schema.Int.check(Schema.isBetween(...))` both validates and appears in the JSON Schema.
- **Never accept the tenant, the actor, or a role as an argument.** Those come from the verified token. A caller can still send undocumented keys; derive the tenant from `Principal`, never from the raw arguments.

Annotations become MCP tool hints: `Tool.Title` → `title`, `Tool.Readonly` → `readOnlyHint`, `Tool.Destructive` → `destructiveHint`, `Tool.Idempotent` → `idempotentHint`, `Tool.OpenWorld` → `openWorldHint`. The protocol defaults are pessimistic — a tool is assumed destructive and open-world unless you say otherwise — so annotate safe tools explicitly. `Tool.Readonly` alone already lists the tool with `destructiveHint: false`; set `Tool.Destructive` only when a write tool is not destructive. Hints are advisory: a host may use them to decide when to ask the user, but clients are told not to trust them from untrusted servers, and your handler must enforce what the hint claims.

`Tool.Strict` changes validation, not just advertising. A strict tool advertises `additionalProperties: false` and the server rejects undeclared argument keys; a non-strict tool advertises `additionalProperties: true` and drops them. Use strict mode on writes, where a misspelled argument should fail rather than be ignored. Parameters must encode to an object-root JSON Schema (a `Schema.Struct`); use `Tool.EmptyParams` for a tool without parameters.

**Contextual.** `CompData` is the tenant-scoped application port and `Principal` is the service the authorization section's middleware provides; both are declared so the block compiles alone.

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai"

// The verified caller of the current request (see "Authorize as an OAuth resource server").
class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
  readonly scopes: ReadonlySet<string>
}>()("acme/Principal") {}

class BandNotFound extends Schema.TaggedError<BandNotFound>()("BandNotFound", {
  message: Schema.String
}) {}

class InsufficientScope extends Schema.TaggedError<InsufficientScope>()("InsufficientScope", {
  scope: Schema.String,
  message: Schema.String
}) {}

const SalaryBand = Schema.Struct({
  jobFamily: Schema.String,
  level: Schema.String,
  currency: Schema.String,
  min: Schema.Finite,
  mid: Schema.Finite,
  max: Schema.Finite
})

const EmployeeSummary = Schema.Struct({
  employeeId: Schema.String,
  displayName: Schema.String,
  level: Schema.String,
  compaRatio: Schema.Finite.annotate({ description: "Current base pay divided by band midpoint" })
})

const DraftedProposal = Schema.Struct({
  proposalId: Schema.String,
  withinBand: Schema.Boolean,
  warnings: Schema.Array(Schema.String)
})

// Every method takes the tenant first; no query runs without it.
class CompData extends Context.Service<CompData, {
  readonly band: (
    tenantId: string,
    jobFamily: string,
    level: string
  ) => Effect.Effect<typeof SalaryBand.Type, BandNotFound>
  readonly searchEmployees: (
    tenantId: string,
    query: { readonly cycleId: string; readonly managerId?: string | undefined; readonly limit: number }
  ) => Effect.Effect<ReadonlyArray<typeof EmployeeSummary.Type>>
  readonly draftProposal: (
    tenantId: string,
    author: string,
    input: { readonly cycleId: string; readonly employeeId: string; readonly increasePct: number }
  ) => Effect.Effect<typeof DraftedProposal.Type>
}>()("acme/CompData") {}

const GetSalaryBand = Tool.make("comp_get_salary_band", {
  description: "Return min, mid and max base pay for one job family and level in the caller's " +
    "current band table. Call before drafting a proposal to check the target salary.",
  parameters: Schema.Struct({
    jobFamily: Schema.String.annotate({ description: 'Job family code, e.g. "ENG"' }),
    level: Schema.String.annotate({ description: 'Level code, e.g. "L5"' })
  }),
  success: SalaryBand,
  failure: BandNotFound, // declared: the client sees its message as an isError result
  dependencies: [Principal] // request-level: supplied by middleware for every call
})
  .annotate(Tool.Title, "Get salary band")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)

const SearchEmployees = Tool.make("comp_search_employees", {
  description: "List employees eligible in a compensation cycle, optionally for one manager. " +
    "Returns at most `limit` rows (default 25). Does not return salary amounts.",
  parameters: Schema.Struct({
    cycleId: Schema.String.annotate({ description: 'Cycle id, e.g. "FY27-merit"' }),
    managerId: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))
  }),
  success: Schema.Struct({ employees: Schema.Array(EmployeeSummary) }),
  dependencies: [Principal]
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)

const DraftProposal = Tool.make("comp_draft_proposal", {
  description: "Create or replace the caller's draft merit proposal for one employee in an open " +
    "cycle, validated against the band. Nothing is submitted or paid by this call; submission " +
    "happens in comp_submit_proposals after the user confirms.",
  parameters: Schema.Struct({
    cycleId: Schema.String,
    employeeId: Schema.String,
    increasePct: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 25 }))
  }),
  success: DraftedProposal,
  failure: InsufficientScope,
  dependencies: [Principal]
})
  .annotate(Tool.Destructive, false) // replaces only the caller's own draft
  .annotate(Tool.Idempotent, true) // same arguments, same draft
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true) // reject undeclared argument keys
  // Drafting leads to a confirmation step; clients that cannot show a form never see it.
  .annotate(McpSchema.EnabledWhen, ({ capabilities: { elicitation } }) =>
    elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined))

// Declaration order is registration order, and `tools/list` preserves it.
export const CompToolkit = Toolkit.make(GetSalaryBand, SearchEmployees, DraftProposal)

export const CompToolkitHandlers = CompToolkit.toLayer(Effect.gen(function*() {
  const data = yield* CompData
  return CompToolkit.of({
    comp_get_salary_band: Effect.fn("comp_get_salary_band")(function*({ jobFamily, level }) {
      const principal = yield* Principal
      return yield* data.band(principal.tenantId, jobFamily, level)
    }),
    comp_search_employees: Effect.fn("comp_search_employees")(function*({ cycleId, managerId, limit }) {
      const principal = yield* Principal
      const employees = yield* data.searchEmployees(principal.tenantId, {
        cycleId,
        managerId,
        limit: limit ?? 25
      })
      return { employees }
    }),
    comp_draft_proposal: Effect.fn("comp_draft_proposal")(function*(input) {
      const principal = yield* Principal
      if (!principal.scopes.has("comp:write")) {
        return yield* new InsufficientScope({ scope: "comp:write", message: "Drafting needs comp:write; ask the user to re-authorize." })
      }
      return yield* data.draftProposal(principal.tenantId, principal.subject, input)
    })
  })
}))

// The same CompToolkit can be passed to LanguageModel.generateText in-process, where
// the caller provides Principal like any other service. Here it stays a request-level
// requirement of CompTools until the transport's middleware supplies it.
export const CompTools = McpServer.toolkit(CompToolkit).pipe(Layer.provide(CompToolkitHandlers))
```

For `comp_get_salary_band`, a missing band is a declared failure: both target revisions deliver its message in an `isError` result. Missing `level` is invalid input, and a defect in `data.band` is an internal fault. These are three different [tool outcomes](../systems/mcp#mcpserver), even when all three have `isError: true`.

### Hide tools per client with EnabledWhen

`McpSchema.EnabledWhen` is an annotation holding a predicate over `{ protocolVersion, capabilities, clientInfo }`. The server evaluates it for each client: a tool whose predicate is false is left out of that client's `tools/list`, and a direct `tools/call` for it fails as "tool not found". Resources, resource templates, and prompts registered with annotations obey it too (`McpServer.prompt` takes an `annotations` option; for resources use `McpServer.registerResource`, since the `resource` Layer constructor has no `annotations` option).

The draft tool accepts an empty `elicitation: {}` or explicit `form` support but hides itself from URL-only clients. This is a usability check, not authorization: clients declare their own capabilities. For a per-caller catalog, use [`McpServer.visibility`](../systems/mcp#request-level-dependencies-middleware-and-visibility) with the authenticated `Principal`; still check scopes inside the handlers. If a tenant needs an entirely different set of descriptors, consider `McpServer.toolSource` instead of a fixed toolkit.

### Resources and prompts

A resource template turns typed URI parameters into a read; completions help the host fill them in. A prompt is a parameterized message the user picks from a menu. Both run with the same per-request context as tools, so they read the principal the same way.

**Contextual.** The store functions are declared; the API reference for `resource` and `prompt` options is in the [McpServer section](../systems/mcp#mcpserver).

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { McpSchema, McpServer } from "effect/ai"

class Principal extends Context.Service<Principal, { readonly tenantId: string }>()("acme/Principal") {}
declare const bandRowJson: (tenantId: string, jobFamily: string, level: string) => Effect.Effect<string>

const jobFamily = McpSchema.param("jobFamily", Schema.String)
const level = McpSchema.param("level", Schema.String)

// Advertised as the template comp://bands/{jobFamily}/{level}; parameters arrive decoded.
export const BandResource = McpServer.resource`comp://bands/${jobFamily}/${level}`({
  name: "Salary band",
  description: "The caller's current band table row for one job family and level, as JSON.",
  mimeType: "application/json",
  completion: {
    level: (prefix) => Effect.succeed(["L3", "L4", "L5", "L6", "L7"].filter((l) => l.startsWith(prefix)))
  },
  content: Effect.fn("BandResource")(function*(_uri, jobFamily, level) {
    // Reading a service in a resource handler makes it request-level, like a tool dependency.
    const principal = yield* Principal
    return yield* bandRowJson(principal.tenantId, jobFamily, level)
  })
})

export const ReviewPrompt = McpServer.prompt({
  name: "review-merit-proposals",
  title: "Review a manager's merit proposals",
  description: "Walk through the draft proposals in one org unit and flag band and budget exceptions.",
  parameters: {
    cycleId: Schema.String,
    orgUnit: Schema.String.annotate({ description: 'Org unit code, e.g. "ENG-PLATFORM"' })
  },
  // A string becomes one user message; return PromptMessage values for multi-turn templates.
  content: ({ cycleId, orgUnit }) =>
    Effect.succeed(
      `Review every draft merit proposal for ${orgUnit} in cycle ${cycleId}. Use ` +
        `comp_search_employees and comp_get_salary_band, list proposals above band in a table ` +
        `with a recommendation, and do not submit anything.`
    )
})

export const CompContent = Layer.mergeAll(BandResource, ReviewPrompt)
```

Resource and prompt content is data the model will read, so it is untrusted on the way back in: a manager's free-text justification inside a resource can carry instructions aimed at the model. Label such fields as user-authored text in descriptions and keep them out of anything your server interprets.

Serviceful schemas stay serviceful here: resource-template and prompt registration require their parameter decoding services, plus the encoding services of parameters with completions, as ordinary registration-time requirements. Supply these when composing capability Layers. What `content` and completion handlers read is request-level instead. Compilation catching a missing service is a real wiring failure, not a reason to cast away the Layer's requirements.

Merge all capabilities into one Layer — `Layer.mergeAll(CompTools, CompContent, WriteTools, SubmitProposals)`, built in the sections below — and that is the `CompCapabilities` the bootstrap passes as `registrations`. Registration across separate capability Layers follows Layer build order, so if the order of `tools/list` matters to you, put the tools of one surface in one toolkit (`Toolkit.merge` combines toolkits).

## Exposure strategy: curated tools, query tools, code mode

There are three common ways to put an application API in front of an agent. They are not exclusive.

- **Curated tools.** One schema-first tool per domain operation, as above. Behavior is predictable, each tool carries its own authorization and confirmation rules, and descriptions can teach the model the workflow. The cost is catalog size: every operation is a tool the host has to load.
- **Query tools.** A small set of meta-tools — search the schema, validate a query, run a read-only query — over a typed query surface such as a GraphQL schema or a set of SQL views. Reads become flexible with three tools instead of thirty. The guards must live below the model: parse the query, allow exactly one read-only operation, cap depth, cost, and rows, enforce tenant filters and field-level scopes in the resolvers rather than in the query text, and treat user-authored fields in results as untrusted data.
- **Code mode.** The host has the model write a short program against a typed client generated from your tool schemas and runs it in the host's own sandbox, chaining calls without a model turn between each. Nothing changes on your server, except that precise parameter and output schemas pay off more.

**Recommendation.** Curate every write, each with its own scope check, confirmation, and idempotency. Add one read-only query tool only when curated reads stop scaling, and guard it at the parser. Keep the catalog small — tens of tools, not hundreds — in a deterministic order, trim it per client with `EnabledWhen`, and let hosts that support progressive discovery or tool search handle a large catalog on their side. Treat tool names as part of the security model: hosts key allow-lists and remembered approvals on them, so a rename is a breaking, security-relevant change, and a generic name can collide with another server's tool.

## Authorize as an OAuth resource server

A remote MCP server is an OAuth 2.1 protected resource. The authorization server — your identity provider — issues access tokens; your server only verifies them and enforces what they grant. `layerHttp` leaves authentication to the surrounding HTTP server, so you add three pieces:

1. **Protected-resource metadata** (RFC 9728) at `/.well-known/oauth-protected-resource/mcp`, public, naming the resource, its authorization servers, and supported scopes. Clients read it to find where to get a token.
2. **A bearer-token middleware** on the MCP route. No token or a bad token gets `401` with a `WWW-Authenticate: Bearer` challenge that points at the metadata URL; a token without the baseline scope gets `403` with `error="insufficient_scope"` and the needed scope. A valid token becomes a `Principal` service for the rest of the request.
3. **Per-tool scope checks** in handlers, because the HTTP layer sees one endpoint, not which tool the JSON-RPC body calls.

Put token verification behind a service so tests can substitute it. For signed JWT access tokens, [`Jwt.verifyWithKeySet`](../interfaces/cryptography#jwt) verifies the signature with the issuer's configured `Jwks`, then checks claims and decodes your schema. Specify allowed `algorithms`, `issuer`, `audience: RESOURCE`, and `requiredClaims: ["exp"]`: expiry and not-before are checked when present, but expiry is not required by default. Validate tenant, subject, client and scope claims before building `Principal`.

**HTTP composition.** `TokenVerifierLive` and `CompCapabilities` stand in for your application Layers.

```ts
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { McpProtocol, McpServer } from "effect/ai"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { createServer } from "node:http"

const RESOURCE = "https://mcp.acme.example/mcp" // canonical resource URI = required token audience
const METADATA_URL = "https://mcp.acme.example/.well-known/oauth-protected-resource/mcp"

export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()("Unauthenticated", {
  reason: Schema.String
}) {}

// Tenant, subject, client, and scopes come from verified token claims only.
export class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
  readonly clientId: string
  readonly scopes: ReadonlySet<string>
}>()("acme/Principal") {}

export class TokenVerifier extends Context.Service<TokenVerifier, {
  readonly verify: (token: string) => Effect.Effect<Principal["Service"], Unauthenticated>
}>()("acme/TokenVerifier") {}

declare const TokenVerifierLive: Layer.Layer<TokenVerifier> // JOSE library + the issuer's JWKS
declare const CompCapabilities: Layer.Layer<
  never,
  never,
  McpServer.McpServer | McpServer.McpRequest<"Requires", Principal>
>

const challenge = (status: 401 | 403, error?: "invalid_token" | "insufficient_scope", scope?: string) =>
  HttpServerResponse.empty({
    status,
    headers: {
      "www-authenticate": `Bearer realm="mcp"` +
        (error === undefined ? "" : `, error="${error}"`) +
        (scope === undefined ? "" : `, scope="${scope}"`) +
        `, resource_metadata="${METADATA_URL}"`
    }
  })

export const ProtectedResourceMetadata = HttpRouter.add(
  "GET",
  "/.well-known/oauth-protected-resource/mcp",
  HttpServerResponse.jsonUnsafe({
    resource: RESOURCE,
    authorization_servers: ["https://auth.acme.example"],
    scopes_supported: ["comp:read", "comp:write"],
    bearer_methods_supported: ["header"]
  })
)

export const BearerAuth = HttpRouter.middleware<{ provides: Principal }>()(
  Effect.gen(function*() {
    const verifier = yield* TokenVerifier
    return (httpEffect) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const header = request.headers["authorization"]
        if (header === undefined || !/^bearer /i.test(header)) return challenge(401)
        const principal = yield* Effect.option(verifier.verify(header.slice(7)))
        if (Option.isNone(principal)) return challenge(401, "invalid_token")
        // Baseline scope at the edge; per-tool scopes are checked in handlers.
        if (!principal.value.scopes.has("comp:read")) return challenge(403, "insufficient_scope", "comp:read")
        return yield* Effect.provideService(httpEffect, Principal, principal.value)
      })
  })
)

const McpRoutes = McpServer.layerHttp({
  name: "acme-comp",
  version: "1.6.0",
  path: "/mcp",
  protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
  allowedOrigins: ["https://comp.acme.example"],
  // Their request-level Principal becomes an HttpRouter requirement...
  registrations: CompCapabilities
}).pipe(
  // ...which this route middleware satisfies. It wraps the routes registered while this
  // Layer builds: the MCP endpoint. The metadata route is merged beside it and stays public.
  Layer.provide(BearerAuth.layer)
)

HttpRouter.serve(Layer.mergeAll(ProtectedResourceMetadata, McpRoutes)).pipe(
  // Shared services are provided outside the entrypoint, so they are built once.
  Layer.provide(TokenVerifierLive),
  Layer.provide(NodeHttpServer.layer(createServer, { port: 8080 })),
  Layer.launch,
  NodeRuntime.runMain
)
```

The middleware applies to the MCP endpoint because `router.add` reads route middleware from the context in which the route is registered, and `layerHttp` registers its routes while it builds inside `McpRoutes`. Remove `Layer.provide(BearerAuth.layer)` and `McpRoutes` still describes a Layer, but the final launch no longer type-checks: the handlers' `Principal` requirement remains unsatisfied.

### Read the principal inside handlers

The `Principal` provided by the middleware reaches tool, resource, and prompt handlers, which run with the HTTP request's services. Read it as an ordinary service:

- **Declare it as a tool dependency.** `Tool.make(..., { dependencies: [Principal] })` lets the handler `yield* Principal`, and makes it a request-level requirement of the `McpServer.toolkit` Layer rather than a startup one. Resource and prompt handlers declare it by reading it.
- **A Principal in the Layer graph is not a substitute.** Providing one with `Layer.provide` does not discharge the request-level requirement, and if a registration did capture one, the request's own services take precedence on every call. Only middleware supplies the caller.
- **Low-level `addTool` handlers are the exception.** They may require only `McpRequestContext`, so the dual-era gate below reads the principal with `Effect.serviceOption` and dies when it is missing. That deployment fault produces a generic JSON-RPC `-32603` error, not an `isError` tool result. The cause is logged and reported.

**Contextual.** `Proposals` is the tenant-scoped port; the toolkit is merged into `CompCapabilities` like the read tools.

```ts
import { Context, Effect, Layer, Schema } from "effect"
import { McpServer, Tool, Toolkit } from "effect/ai"

export class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
  readonly clientId: string
  readonly scopes: ReadonlySet<string>
}>()("acme/Principal") {}

export class InsufficientScope extends Schema.TaggedError<InsufficientScope>()("InsufficientScope", {
  scope: Schema.String,
  message: Schema.String
}) {}

export const requireScope = (scope: string) =>
  Effect.flatMap(Principal, (principal) =>
    principal.scopes.has(scope)
      ? Effect.succeed(principal)
      : Effect.fail(
        new InsufficientScope({ scope, message: `This tool needs the ${scope} scope; ask the user to re-authorize.` })
      ))

class Proposals extends Context.Service<Proposals, {
  readonly withdraw: (tenantId: string, author: string, proposalId: string) => Effect.Effect<boolean>
}>()("acme/Proposals") {}

const WithdrawProposal = Tool.make("comp_withdraw_proposal", {
  description: "Withdraw one of the caller's draft proposals. Requires the comp:write scope.",
  parameters: Schema.Struct({ proposalId: Schema.String }),
  success: Schema.Struct({ withdrawn: Schema.Boolean }),
  failure: InsufficientScope, // declared, so the model reads the re-authorize hint
  dependencies: [Principal]
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)

const WriteToolkit = Toolkit.make(WithdrawProposal)

export const WriteTools = McpServer.toolkit(WriteToolkit).pipe(
  Layer.provide(WriteToolkit.toLayer(Effect.gen(function*() {
    const proposals = yield* Proposals
    return WriteToolkit.of({
      comp_withdraw_proposal: Effect.fn("comp_withdraw_proposal")(function*({ proposalId }) {
        const principal = yield* requireScope("comp:write")
        // Tenant and author come from the token, never from arguments.
        const withdrawn = yield* proposals.withdraw(principal.tenantId, principal.subject, proposalId)
        return { withdrawn }
      })
    })
  })))
)
```

### Tenants and downstream calls

- **Tenant isolation is a data-layer rule.** Repositories take the tenant as their first argument and filter every query by it; handlers pass `principal.tenantId` and nothing else. A test should show that a principal from tenant A asking for tenant B's employee gets nothing, whatever the arguments say.
- **Do not pass the client's token downstream.** The access token's audience is your MCP server. Calling another API with it (token passthrough) is forbidden: that API cannot tell who it is really serving, and your server becomes a confused deputy. Exchange the token for one scoped to the downstream API, or call it with your own service credentials and pass the principal as data.
- **Audit with the token's identities.** Record `subject`, `clientId`, tenant, tool name, and the idempotency key for every write. `McpRequestContext.clientInfo` is self-reported; use it for diagnostics only.

## Human in the loop

Submitting a cycle's proposals notifies HR and locks them. Ask for confirmation through a trusted host, not a model-supplied `confirm` tool argument. Both protocols deliver **a client response**, not proof a human clicked. The example assumes a host that shows the user the server's question and returns their answer. For untrusted hosts, require a separately verified approval in your own application before committing.

### Session eras: elicit

On session-based revisions (form elicitation needs `2025-06-18` or later), the server can send requests to the client in the middle of a call. `McpServer.elicit({ message, schema })` sends `elicitation/create` with a JSON Schema derived from `schema`, waits, and decodes the accepted content with the same schema. It needs `McpSchema.McpServerClient`, which exists only for initialized session clients.

- **Accept** returns the decoded value. Invalid accepted content or a generated schema outside the supported form subset is a defect, not a decline.
- **Decline** fails with `McpSchema.ElicitationDeclined`. A reverse-request failure, including a client or revision without form elicitation, also ends in `ElicitationDeclined`, with the reason in its `cause`.
- **Cancel** interrupts the handler: the user abandoned the whole operation.

On Streamable HTTP the elicitation request travels on the tool call's event stream and the client answers with a separate POST, so the call stays open while the user decides.

### Stateless era: the InputRequired round trip

`2026-07-28` has no server-to-client requests. Instead, a low-level handler returns `new McpSchema.InputRequired({ inputRequests, requestState })`, or a toolkit handler fails with that declared value. The client handles the requests (`elicitation/create`, `sampling/createMessage`, or `roots/list`), then calls the same tool again with the same arguments, the answers in `inputResponses` keyed as you named them, and your `requestState` string echoed back unchanged. The second call is a new request: it may land on another replica, minutes later. The handler reads `inputResponses` and `requestState` from `McpSchema.McpRequestContext`.

Rules the server enforces for you:

- At least one of `inputRequests` or `requestState` is required.
- If an input request needs a capability the client did not advertise, the call fails with protocol error `-32021` and `data.requiredCapabilities`, and your handler's result is not sent. An empty `elicitation: {}` capability counts as form support.
- A session-era client that receives `InputRequired` gets protocol error `-32602`, so hide such tools from session clients or branch on `protocolVersion`, as the gate below does.
- If the handler fails with `McpSchema.InvalidParams` while continuation fields are present, the client receives JSON-RPC `-32602`; on a first-round call the same failure is reported as an `isError` result.

### Seal requestState

In this design the server keeps no pending record between rounds. A client can replay, alter, or share `requestState`. An HMAC authenticates the original payload, **not** the answer submitted alongside it. It also leaves the payload readable: keep sensitive data server-side and return an opaque reference instead if the client should not see it.

- **Integrity.** HMAC-SHA256 over the encoded payload with a server secret, compared in constant time. The block below uses `node:crypto`; on runtimes without it, `effect/crypto/Mac` (`Mac.hmacSha256`, `Mac.timingSafeEqual`) and `SecureRandom` provide the same primitives as services.
- **Expiry and freshness.** An expiry timestamp and a random nonce inside the sealed payload.
- **Binding.** The tenant, subject, OAuth client id, and a digest of the tool name and decoded arguments, checked again in round 2.
- **Only what round 1 proved.** Store the proposal ids, draft-set revision and total, not a flag that says "approved".

**Runnable.** Provide `RequestState.layer` beside the other shared services. Configure the same high-entropy signing secret on every replica via `Config`. This single-key implementation rejects outstanding tokens on rotation; plan for callers to restart confirmation.

```ts
import { Clock, Config, Context, Effect, Layer, Redacted, Schema } from "effect"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export class InvalidRequestState extends Schema.TaggedError<InvalidRequestState>()("InvalidRequestState", {
  reason: Schema.Literals(["malformed", "signature", "payload", "expired"])
}) {}

// What round 2 is allowed to believe, bound to the caller and the exact arguments.
export const PendingSubmission = Schema.Struct({
  tenantId: Schema.String,
  subject: Schema.String,
  clientId: Schema.String,
  argumentsDigest: Schema.String,
  revision: Schema.String,
  proposalIds: Schema.Array(Schema.String),
  totalIncrease: Schema.Finite
})
export type PendingSubmission = typeof PendingSubmission.Type

const Envelope = Schema.fromJsonString(Schema.Struct({
  v: Schema.Literal(1),
  expiresAt: Schema.Int, // epoch milliseconds
  nonce: Schema.String,
  pending: PendingSubmission
}))

export class RequestState extends Context.Service<RequestState, {
  readonly seal: (pending: PendingSubmission) => Effect.Effect<string>
  readonly open: (token: string) => Effect.Effect<PendingSubmission, InvalidRequestState>
}>()("acme/RequestState") {
  static readonly layer = Layer.effect(RequestState)(Effect.gen(function*() {
    const secret = yield* Config.Redacted("MCP_REQUEST_STATE_SECRET")
    const ttlMillis = 10 * 60 * 1000
    const sign = (body: string) => createHmac("sha256", Redacted.value(secret)).update(body).digest("base64url")

    return RequestState.of({
      seal: Effect.fn("RequestState.seal")(function*(pending: PendingSubmission) {
        const now = yield* Clock.currentTimeMillis
        const json = yield* Schema.encodeEffect(Envelope)({
          v: 1,
          expiresAt: now + ttlMillis,
          nonce: randomBytes(16).toString("base64url"),
          pending
        }).pipe(Effect.orDie)
        const body = Buffer.from(json, "utf8").toString("base64url")
        return `${body}.${sign(body)}`
      }),
      open: Effect.fn("RequestState.open")(function*(token: string) {
        const [body, signature, ...rest] = token.split(".")
        if (body === undefined || signature === undefined || rest.length > 0) {
          return yield* new InvalidRequestState({ reason: "malformed" })
        }
        const expected = Buffer.from(sign(body))
        const actual = Buffer.from(signature)
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
          return yield* new InvalidRequestState({ reason: "signature" })
        }
        const envelope = yield* Schema.decodeUnknownEffect(Envelope)(
          Buffer.from(body, "base64url").toString("utf8")
        ).pipe(Effect.mapError(() => new InvalidRequestState({ reason: "payload" })))
        if ((yield* Clock.currentTimeMillis) >= envelope.expiresAt) {
          return yield* new InvalidRequestState({ reason: "expired" })
        }
        return envelope.pending
      })
    })
  }))
}
```

The random nonce does not stop replay within the expiry window. Make round 2 idempotent so a replay returns the first outcome instead of submitting twice. If replay must fail outright, retain the nonce from `open` and record its consumption atomically with the write.

### One gate for both eras

A toolkit tool can pause too: declare `failure: McpSchema.InputRequired` and fail the handler with it, and `McpServer.toolkit` sends an `input_required` result (see [human input](../systems/mcp#request-context-client-gating-and-human-input)). The gate below instead uses the lower level, the `McpServer.McpServer` service's `addTool`, because it branches by era, composes a hand-built result per outcome, and keeps the principal check out of the tool's typed requirements: a hand-written `McpSchema.Tool` descriptor and a handler that returns `CallToolResult | InputRequired`, may fail only with `InternalError | InvalidParams`, and may require only `McpRequestContext`. In exchange you own everything the toolkit path does for you: decode the arguments, build the result, and map failures.

**Contextual.** Merge `SubmitProposals` into `CompCapabilities`. The transport supplies `McpServer.McpServer`; supply `RequestState` and `Proposals` at startup. Assume the store returns one revision for the whole draft set, changing on every edit, addition or removal, with amounts in whole minor units of a single currency.

```ts
import { Context, Effect, Layer, Option, Schema } from "effect"
import { McpSchema, McpServer } from "effect/ai"
import { createHash } from "node:crypto"

class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
  readonly clientId: string
  readonly scopes: ReadonlySet<string>
}>()("acme/Principal") {}

// A low-level handler may require only McpRequestContext, so read the caller optionally
// and fail closed: a missing Principal means the route was mounted without its middleware.
const currentPrincipal = Effect.serviceOption(Principal).pipe(
  Effect.flatMap(Option.match({
    onNone: () => Effect.die("MCP handler ran without an authenticated Principal"),
    onSome: (principal) => Effect.succeed(principal)
  }))
)

interface PendingSubmission {
  readonly tenantId: string
  readonly subject: string
  readonly clientId: string
  readonly argumentsDigest: string
  readonly revision: string
  readonly proposalIds: ReadonlyArray<string>
  readonly totalIncrease: number
}
class InvalidRequestState extends Schema.TaggedError<InvalidRequestState>()("InvalidRequestState", {
  reason: Schema.String
}) {}
class RequestState extends Context.Service<RequestState, {
  readonly seal: (pending: PendingSubmission) => Effect.Effect<string>
  readonly open: (token: string) => Effect.Effect<PendingSubmission, InvalidRequestState>
}>()("acme/RequestState") {}

class DraftsChanged extends Schema.TaggedError<DraftsChanged>()("DraftsChanged", {}) {}
class Proposals extends Context.Service<Proposals, {
  readonly drafts: (
    tenantId: string,
    author: string,
    cycleId: string
  ) => Effect.Effect<{
    readonly revision: string
    readonly drafts: ReadonlyArray<{ readonly proposalId: string; readonly increase: number }>
  }>
  // Replay a completed key first; otherwise check ownership, revision, ids and total
  // and record both the submission and its keyed result in one transaction.
  readonly submit: (
    tenantId: string,
    proposalIds: ReadonlyArray<string>,
    options: {
      readonly submittedBy: string
      readonly expectedRevision: string
      readonly expectedTotal: number
      readonly idempotencyKey: string
    }
  ) => Effect.Effect<{ readonly batchId: string }, DraftsChanged>
}>()("acme/Proposals") {}

const SubmitArgs = Schema.Struct({ cycleId: Schema.String })
const Confirmation = Schema.Struct({ confirm: Schema.Boolean })
const isConfirmation = Schema.is(Confirmation)
const confirmationJsonSchema = {
  type: "object",
  properties: { confirm: { type: "boolean", title: "Submit these proposals" } },
  required: ["confirm"]
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const textResult = (text: string, isError = false) =>
  new McpSchema.CallToolResult({ content: [{ type: "text", text }], isError })

const SubmitProposalsTool = new McpSchema.Tool({
  name: "comp_submit_proposals",
  title: "Submit merit proposals",
  description: "Submit all of the caller's draft proposals in a cycle for HR approval. Shows the " +
    "user the count and total first and submits only after they confirm. Requires comp:write.",
  inputSchema: {
    type: "object",
    properties: { cycleId: { type: "string" } },
    required: ["cycleId"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
})

export const SubmitProposals = Layer.effectDiscard(Effect.gen(function*() {
  const server = yield* McpServer.McpServer
  const proposals = yield* Proposals
  const requestState = yield* RequestState

  const commit = (principal: Principal["Service"], pending: PendingSubmission) =>
    proposals.submit(principal.tenantId, pending.proposalIds, {
      submittedBy: principal.subject,
      expectedRevision: pending.revision,
      expectedTotal: pending.totalIncrease,
      idempotencyKey: digest([
        principal.tenantId, principal.subject, pending.argumentsDigest, pending.revision, pending.proposalIds
      ])
    }).pipe(
      Effect.map(({ batchId }) =>
        new McpSchema.CallToolResult({
          content: [{ type: "text", text: `Submitted ${pending.proposalIds.length} proposals as ${batchId}.` }],
          structuredContent: { batchId, submitted: pending.proposalIds.length }
        })
      ),
      Effect.catchTag("DraftsChanged", () =>
        Effect.succeed(textResult("Not submitted: the proposals changed after confirmation. Call again.", true)))
    )

  yield* server.addTool({
    tool: SubmitProposalsTool,
    // Clients without form elicitation cannot complete this tool, so they never see it.
    annotations: Context.make(McpSchema.EnabledWhen, ({ capabilities: { elicitation } }) =>
      elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined)),
    handle: Effect.fn("comp_submit_proposals")(function*(payload: unknown) {
      const args = yield* Schema.decodeUnknownEffect(SubmitArgs, { onExcessProperty: "error" })(payload).pipe(
        Effect.mapError(() => new McpSchema.InvalidParams({ message: "Expected { cycleId: string }" }))
      )
      const principal = yield* currentPrincipal
      if (!principal.scopes.has("comp:write")) {
        return textResult("This tool needs the comp:write scope; ask the user to re-authorize.", true)
      }
      const context = yield* McpSchema.McpRequestContext
      const argumentsDigest = digest([SubmitProposalsTool.name, args.cycleId])

      // Round 2 (stateless era): our sealed state and the user's answer came back.
      if (context.requestState !== undefined) {
        const pending = yield* requestState.open(context.requestState).pipe(
          Effect.mapError(() => new McpSchema.InvalidParams({ message: "requestState is invalid or expired" }))
        )
        if (
          pending.tenantId !== principal.tenantId || pending.subject !== principal.subject ||
          pending.clientId !== principal.clientId || pending.argumentsDigest !== argumentsDigest
        ) {
          return yield* new McpSchema.InvalidParams({ message: "requestState does not match this call" })
        }
        const answer = context.inputResponses?.["confirm"]
        const content = answer?.content
        return answer?.action === "accept" && isConfirmation(content) && content.confirm
          ? yield* commit(principal, pending)
          : textResult("Not submitted: the user did not confirm.")
      }

      // Round 1 (both eras): compute exactly what the user is asked to confirm.
      const { revision, drafts } = yield* proposals.drafts(principal.tenantId, principal.subject, args.cycleId)
      if (drafts.length === 0) return textResult(`No draft proposals in ${args.cycleId}.`)
      const pending: PendingSubmission = {
        tenantId: principal.tenantId,
        subject: principal.subject,
        clientId: principal.clientId,
        argumentsDigest,
        revision,
        proposalIds: drafts.map((draft) => draft.proposalId).sort(),
        totalIncrease: drafts.reduce((sum, draft) => sum + draft.increase, 0)
      }
      const message = `Submit ${drafts.length} merit proposals in ${args.cycleId} ` +
        `(total increase ${pending.totalIncrease} USD cents) for HR approval? This locks them.`

      if (context.protocolVersion === "2026-07-28") {
        return new McpSchema.InputRequired({
          inputRequests: {
            confirm: {
              method: "elicitation/create",
              params: { mode: "form", message, requestedSchema: confirmationJsonSchema }
            }
          },
          requestState: yield* requestState.seal(pending)
        })
      }

      // Session era: ask over the open session and wait for the answer.
      const client = yield* Effect.serviceOption(McpSchema.McpServerClient)
      if (Option.isNone(client)) return textResult("This client cannot confirm submissions.", true)
      const confirmed = yield* McpServer.elicit({ message, schema: Confirmation }).pipe(
        Effect.provideService(McpSchema.McpServerClient, client.value),
        Effect.map(({ confirm }) => confirm),
        Effect.catchTag("ElicitationDeclined", () => Effect.succeed(false))
      )
      return confirmed ? yield* commit(principal, pending) : textResult("Not submitted: confirmation not received.")
    })
  })
}))
```

The form shows the cycle, count and total, not each allocation. Two edits of +100 and −100 would leave that total unchanged. That is why the store must check the revision as well as the total. On retry, look up the completed key **before** checking whether the drafts are still open: the first commit already closed them. Sorting the ids keeps the key stable across database row orders. These guarantees depend on the `Proposals.submit` implementation, not MCP.

## Failures, retries, idempotency

**Outcomes.** The [tool outcome table](../systems/mcp#mcpserver) separates protocol errors from tool results. For toolkit calls, distinguish:

- **Declared domain failures** (`failure` on `Tool.make`) are part of the contract. The client receives an `isError: true` result — the error's `message` under `failureMode: "error"` when it is an `Error` with a message, otherwise the payload's JSON encoding through the failure schema. The server neither logs nor reports them. Keep internal detail out. A declared `InputRequired` is a pause, not a domain failure.
- **Invalid input** includes argument decoding failures and `McpSchema.InvalidParams` raised in `"error"` mode even when declared. On both target revisions these produce `isError: true` on the first call, but JSON-RPC `-32602` on a stateless continuation. A declared `InvalidParams` in `"return"` mode is a domain failure instead.
- **Internal faults** — other undeclared failures, defects, results that fail their own `success` schema — produce `isError: true` with a fixed message on every revision. The server logs the cause and reports it to configured `ErrorReporter`s. Interruption propagates instead.

Decode `_meta["website.effect/toolError"]` with `McpSchema.ToolErrorInfo` to distinguish `failure` (with a tag if present), `invalidInput`, and `internal` without parsing text. An `isError` result you assemble yourself has no automatic classification.

In the low-level `addTool` path, the mapping is yours: a handler's `InternalError` message is sent to the client as an `isError` result (classified `internal`) on `2025-11-25` and later, so put only a fixed message in it, and log or report the cause yourself.

**Retries and idempotency.** Clients retry: a stateless client after a dropped stream, any client after a timeout, a model that did not see the first result. Every write tool needs a key that identifies the intent:

- **Natural keys** when the operation has one. Drafting a proposal is "the caller's draft for this employee in this cycle"; doing it twice replaces the same draft, so the tool is idempotent by construction and annotated `Tool.Idempotent`.
- **Client request ids** when two identical calls can be two real intents, such as two equal one-off bonuses. Ask for a `requestId` parameter, scope it by tenant and subject, and store a digest of the arguments with it, so reusing an id with different arguments is a declared conflict rather than a silent replay.
- **Never the JSON-RPC id.** It correlates one request and response, not an intent across retries.

Claim the key and perform the write in one transaction, store the first outcome, and return it for duplicates. If a call is interrupted after the write was dispatched, the outcome is unknown; the client's retry with the same key resolves it instead of writing twice.

**Contextual.** This example isolates the ledger and reporting step. It assumes an already approved bonus and the `requireScope` helper above. A request id alone does not authorize payment.

```ts
import { Context, Effect, ErrorReporter, Layer, Schema } from "effect"
import { McpServer, Tool, Toolkit } from "effect/ai"
import { createHash } from "node:crypto"

class Principal extends Context.Service<Principal, {
  readonly tenantId: string
  readonly subject: string
}>()("acme/Principal") {}
class InsufficientScope extends Schema.TaggedError<InsufficientScope>()("InsufficientScope", {
  scope: Schema.String,
  message: Schema.String
}) {}
declare const requireScope: (scope: string) => Effect.Effect<Principal["Service"], InsufficientScope, Principal>
declare const pageOnCall: (error: Error, details: Readonly<Record<string, unknown>>) => void

class LedgerUnavailable extends Schema.TaggedError<LedgerUnavailable>()("LedgerUnavailable", {}) {}
class RequestIdReused extends Schema.TaggedError<RequestIdReused>()("RequestIdReused", {
  message: Schema.String
}) {}

// Insert-if-absent keyed by intent; a duplicate returns the first outcome.
class AdjustmentLedger extends Context.Service<AdjustmentLedger, {
  readonly recordOnce: (
    key: string,
    argumentsDigest: string,
    adjustment: { readonly tenantId: string; readonly employeeId: string; readonly amount: number }
  ) => Effect.Effect<
    { readonly adjustmentId: string; readonly replayed: boolean },
    RequestIdReused | LedgerUnavailable
  >
}>()("acme/AdjustmentLedger") {}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

const RecordSpotBonus = Tool.make("comp_record_spot_bonus", {
  description: "Record a one-off spot bonus for one employee. Generate a new requestId for each " +
    "intended bonus and reuse it when retrying; a retried requestId never records twice.",
  parameters: Schema.Struct({
    requestId: Schema.String.check(Schema.isMinLength(8)),
    employeeId: Schema.String,
    amount: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))
  }),
  success: Schema.Struct({ adjustmentId: Schema.String, replayed: Schema.Boolean }),
  failure: Schema.Union([RequestIdReused, InsufficientScope]),
  dependencies: [Principal]
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Strict, true)

const BonusToolkit = Toolkit.make(RecordSpotBonus)

export const BonusTools = McpServer.toolkit(BonusToolkit).pipe(
  Layer.provide(BonusToolkit.toLayer(Effect.gen(function*() {
    const ledger = yield* AdjustmentLedger
    return BonusToolkit.of({
      comp_record_spot_bonus: Effect.fn("comp_record_spot_bonus")(function*({ requestId, employeeId, amount }) {
        const principal = yield* requireScope("comp:write")
        const key = digest(["comp_record_spot_bonus", principal.tenantId, principal.subject, requestId])
        return yield* ledger.recordOnce(key, digest({ employeeId, amount }), {
          tenantId: principal.tenantId,
          employeeId,
          amount
        }).pipe(
          // Infrastructure is not part of the tool contract: a defect is logged and
          // reported, and the client sees only the fixed internal-error message.
          Effect.catchTag("LedgerUnavailable", (error) => Effect.die(error))
        )
      })
    })
  })))
)

// Undeclared failures and defects in toolkit handlers reach every configured reporter.
export const Reporting = ErrorReporter.layer([
  ErrorReporter.make(({ error, attributes, severity }) => pageOnCall(error, { ...attributes, severity }))
])

export const ReportedBonusTools = BonusTools.pipe(Layer.provide(Reporting))
```

Reporters are read from the context in which the toolkit is registered, so provide the reporter Layer to the capability Layers (or above them), not inside a handler.

## Test it in-process

`HttpRouter.toWebHandler` builds the server Layer and returns `{ handler, ready, dispose }`, where `handler` turns a Web `Request` into a `Response`. A test can drive the real transport — origin, media-type, and header checks included — without a socket. The stateless era makes this especially simple: every request is self-describing, so there is no session to set up.

**Runnable.** A complete `@effect/vitest` test file.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { HttpRouter } from "effect/http"

const GetSalaryBand = Tool.make("comp_get_salary_band", {
  parameters: Schema.Struct({ jobFamily: Schema.String, level: Schema.String }),
  success: Schema.Struct({ min: Schema.Finite, mid: Schema.Finite, max: Schema.Finite })
}).annotate(Tool.Readonly, true)
const CompToolkit = Toolkit.make(GetSalaryBand)

const ServerUnderTest = McpServer.layerHttp({
  name: "acme-comp",
  version: "test",
  path: "/mcp",
  protocols: [McpProtocol.v2026_07_28],
  registrations: McpServer.toolkit(CompToolkit).pipe(
    Layer.provide(CompToolkit.toLayer({
      comp_get_salary_band: () => Effect.succeed({ min: 150_000, mid: 185_000, max: 220_000 })
    }))
  )
})

const ListToolsReply = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
})
const CallToolReply = Schema.Struct({
  result: Schema.Struct({ isError: Schema.optional(Schema.Boolean), structuredContent: Schema.optional(Schema.Unknown) })
})

// A stateless request carries its version, capabilities, and optional client info in `_meta`,
// and repeats the method (and tool name) in routing headers.
const post = (
  handler: (request: Request) => Promise<Response>,
  body: { readonly id: number; readonly method: string; readonly params: Record<string, unknown> },
  headers: Record<string, string> = {}
) =>
  Effect.promise(async () => {
    const response = await handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": body.method,
          ...headers
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          method: body.method,
          params: {
            ...body.params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "comp-tests", version: "1.0.0" }
            }
          }
        })
      })
    )
    // Accept JSON or SSE. For these finite calls, take the last data frame as the reply.
    const text = await response.text()
    const json = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").filter((line) => line.startsWith("data: ")).at(-1)?.slice(6)
      : text
    return { status: response.status, body: json === undefined || json === "" ? null : JSON.parse(json) as unknown }
  })

it.effect("serves the catalog and calls over stateless HTTP", () =>
  Effect.gen(function*() {
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(ServerUnderTest, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose)
    )

    const listed = yield* post(handler, { id: 1, method: "tools/list", params: {} })
    const tools = yield* Schema.decodeUnknownEffect(ListToolsReply)(listed.body)
    assert.deepStrictEqual(tools.result.tools.map((tool) => tool.name), ["comp_get_salary_band"])

    const call = (id: number, args: Record<string, unknown>) =>
      post(handler, { id, method: "tools/call", params: { name: "comp_get_salary_band", arguments: args } }, {
        "mcp-name": "comp_get_salary_band"
      }).pipe(Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(CallToolReply)(body)))

    const ok = yield* call(2, { jobFamily: "ENG", level: "L5" })
    assert.deepStrictEqual(ok.result.structuredContent, { min: 150_000, mid: 185_000, max: 220_000 })

    // On 2026-07-28, arguments that fail the schema come back as an isError result.
    const invalid = yield* call(3, { jobFamily: "ENG" })
    assert.strictEqual(invalid.result.isError, true)

    // A browser origin that is not allow-listed is refused before any JSON-RPC runs.
    const foreign = yield* post(handler, { id: 4, method: "tools/list", params: {} }, {
      origin: "https://elsewhere.example"
    })
    assert.strictEqual(foreign.status, 403)
  }))
```

When HTTP admission isn't under test, [`McpTest.makeClient(registrations, { protocols })`](../systems/mcp#mcptest) runs the same registrations, middleware, visibility, and JSON-RPC encoding in memory. It initializes session clients and adds metadata per call for stateless clients. On `2026-07-28` its `callTool` fails with `McpSchema.InputRequired` when a handler pauses. Set `clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: { form: {} } })` and supply a fake `Principal` through `McpServer.middleware` (`layerGlobal` for this low-level gate), not a startup service Layer.

Build the rest of the suite on the same harness:

- **Authorization.** Compose the real `BearerAuth` with a fake `TokenVerifier` Layer and assert `401` with a `WWW-Authenticate` header that names the metadata URL, `403 insufficient_scope` for a token without `comp:read`, an `isError` result with the re-authorize hint for a missing per-tool scope, and that the metadata route answers without a token.
- **Tenancy.** Two principals from different tenants; each call returns only its own tenant's rows, whatever the arguments say.
- **The round trip.** Advertise `elicitation: { form: {} }` on both calls. With drafts present, call `comp_submit_proposals` without answers and decode `resultType: "input_required"`. Resume with the returned `requestState` and an accepted answer, then repeat that continuation: expect one batch. Alter the state or change the principal and expect JSON-RPC `-32602`. Change the draft revision without changing the total before committing and expect no submission.
- **Gating versus missing capabilities.** Omit elicitation or advertise only URL mode. `EnabledWhen` hides this tool, so a direct call gets tool-not-found (`-32602`). To test `-32021`, use an **ungated** tool that actually returns an input request the client cannot answer.
- **Middleware coverage.** With `McpTest`, assert that a test middleware which fails with an `McpErrorBase` code reaches the client as that JSON-RPC error, and that a `McpServer.visibility` check hides admin tools from `tools/list` and from direct calls.
- **Session era.** For elicitation tests, initialize a `2025-11-25` session, keep the `Mcp-Session-Id` response header on later requests, read the `elicitation/create` request from the call's event stream, and answer it with a separate POST.
- **Catalog drift.** Snapshot the `tools/list` result — names, descriptions, input and output schemas, hints — and review every diff. A changed tool is a changed contract for every host that remembered it.

Handler logic itself — scope checks, idempotency, tenant filters — is ordinary Effect code; test most of it below the transport with fake services, as in [Testing an Effect Application](testing-an-effect-application).

## Production checklist

- **Protocols.** List only the adapters you test; at most one stateless adapter; session clients need sticky routing, stateless requests do not.
- **Transport boundary.** `allowedOrigins` set to exact origins; logs on stderr for stdio, and `onStdinEnd: "interrupt"` where a vanished client must stop in-flight work; request-size limits and rate limits at the edge; `maxSessions` sized for session clients, which must re-initialize after a `404`; no reliance on GET streams, resumption, or time-based session expiry, which `layerHttp` does not implement.
- **Entrypoint.** Capabilities passed as `registrations`; MCP routes merged with the public metadata route in `HttpRouter.serve`; shared services (database, repositories, token verifier, request-state secret) provided outside it.
- **Authentication.** Public protected-resource metadata; `401` challenges that point at it; tokens verified for signature, issuer, audience equal to your resource URI, and expiry; the principal built from claims only.
- **Authorization.** Baseline scope at the edge, per-tool scopes in handlers, declared `InsufficientScope` failures that tell the model to ask for re-authorization; `Principal` declared as a request-level dependency and supplied only by middleware; a low-level handler that finds none dies.
- **Tenancy.** No tenant, actor, or role parameters; repositories take the tenant first; no token passthrough to downstream APIs.
- **Catalog.** One verb per tool with a stable prefix; descriptions that state returns, limits, and next steps; bounded parameters; hints set explicitly; `Tool.Strict` on writes; `EnabledWhen` to trim per client, never to authorize; a snapshot test of `tools/list`.
- **Confirmation.** Trusted host or independently verified approval. Use `elicit` on supported session revisions and `InputRequired` on the stateless revision. Seal and expire `requestState`, bind it to the principal and arguments, and recheck the draft revision at commit.
- **Idempotency.** Every write keyed by intent (natural key or a scoped client request id), claimed atomically with the write, first outcome replayed; never keyed on the JSON-RPC id.
- **Failures.** Domain outcomes declared; infrastructure failures turned into defects; an `ErrorReporter` provided to the capability Layers; fixed messages in low-level `InternalError`s.
- **Audit.** Subject, client id, tenant, tool, arguments digest, and idempotency key recorded for every write; `clientInfo` treated as self-reported.
- **Tracing.** Dashboards keyed on the OpenTelemetry MCP span names (`tools/call <name>`, named only for registered tools) and `mcp.*` attributes; tool arguments recorded only where traces may hold user data (`Toolkit.RecordToolArguments`).
- **Upgrades.** The server modules are unstable; `McpClient` and `McpClientError` are experimental. Pin Effect and rerun the in-process suite and catalog snapshot on every upgrade.
