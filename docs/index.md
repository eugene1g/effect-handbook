# The Effect 4 Handbook — A Guided Tour of Effect v4

Effect makes three parts of a program visible in its type: **what it returns, how it can fail, and what it needs to run**. Start with a small program, look up a specific API, or follow a design decision through a working example.

| I want to… | Start here |
| --- | --- |
| Understand an Effect type | [Trace an employee lookup](#the-through-line-one-type) from three type parameters to one. |
| Run my first program | [Install Effect](foundations/getting-started) and [build a small approval worker](foundations/getting-started#first-session-route-a-small-approval-worker). |
| Choose between two APIs | [Choose a primitive](reference/choosing-effect-primitives) by the guarantee you need. |
| Fix a symptom | [Troubleshoot](troubleshooting/troubleshooting-and-anti-patterns) before changing the types. |
| See how the pieces fit | Pick a [deep dive](deep-dives/). For a client app, [build an Effect UI ticket editor](deep-dives/effect-ui-shared-state-and-remote-data) and test what happens when two people edit the same ticket. |
| Give a coding agent the right reference | [Match the installed version](reference/agent-guide#match-the-edition-to-the-installed-effect-version), then fetch one Markdown page or a tested example. |

## Orientation

### Version and validation scope

Audited **2026-12-12** against published `effect@4.2.1`, tag [`effect@4.2.1`](https://github.com/Effect-TS/effect/tree/effect%404.2.1), commit [`97bb35b0`](https://github.com/Effect-TS/effect/commit/97bb35b0d030a3423dd7ddb3517adfe7a1e4592b) (released 2026-12-06). The audit covers the concise chapters and deep dives, 149 root namespaces, 309 namespaces in 26 public `effect/<area>` families, and the public surfaces of 44 packages.

**Read the label above a TypeScript example.** A fragment may need a service or type from the surrounding application. Valid programs pass strict TypeScript 7.0.2 and Effect `@effect/tsgo` 0.74.2 diagnostics. Look for **Runtime assertion** (`run` in the inventory) when you need an example with an asserted outcome. [Example labels](reference/agent-guide#reading-the-example-inventory) distinguish these from sketches and intentional errors.

Edition URLs identify `major.minor`. The site footer and Markdown headers give the exact audited patch. When your installed version differs, check its types and implementation before copying a version-sensitive example.

### Stability and support

The [Effect 4.x support policy](https://github.com/Effect-TS/effect/tree/effect%404.2.1) promises at least three years of bug and security fixes, with bug fixes for one year and security fixes for two years after the next major release. Upgrade `effect` and its runtime adapters together. Tools such as `@effect/tsgo` and `@effect/dprint` have separate version lines.

**Check the individual API before you upgrade.** A module badge is a starting point. For example, these three functions come from the same `Effect` namespace:

| JSDoc tag | Example | First release that may break the API |
| --- | --- | --- |
| `@stability stable` | `Effect.map` | Major |
| `@stability unstable` | `Effect.withExecutionPlan` | Minor |
| `@stability experimental` | `Effect.withSupervisor` | Patch |

Unstable describes compatibility. It says nothing about the quality of the implementation. Some tools and generated bindings have no individual tags. Check their package contracts rather than assuming stability. See [more examples by family](foundations/getting-started#stable-and-unstable-modules) and [Release History](reference/release-history) for changes that affect callers.

### Official upstream companions

The GitHub links below point at the audited release. The website guides track `main`. If they disagree, check the implementation and types in the package you installed.

| Official Effect resource | Best use |
| --- | --- |
| [Effect v4 guides](https://effect.website/docs/v4/getting-started) | Longer explanations of errors, requirements, resources, concurrency, streams, schedules and Schema. |
| [API reference](https://effect.website/docs/v4/api) | Look up an export, its overloads and its JSDoc examples. |
| [Onboarding track](https://effect.website/docs/v4/onboarding) and [Installation](https://effect.website/docs/v4/getting-started/installation) | The motivational on-ramp and setup steps; the handbook's short version is [Getting Started](foundations/getting-started). |
| [`AGENTS.md` and `ai-docs/`](https://github.com/Effect-TS/effect/blob/effect%404.2.1/LLMS.md) shipped inside the `effect` package | The maintainers' own coding conventions for agents (also published as `LLMS.md`), with topic-organized executable examples under `node_modules/effect/ai-docs/src`. See [Coding conventions for agents](#coding-conventions-for-agents) below for how this handbook relates to it. |
| [Migration guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/MIGRATION.md) | The official v3 → v4 guide: import and API rename maps, services, causes, error handling, forking, layers, scopes, and the Schema v4 migration. |
| [Arbitrary guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/packages/effect/ARBITRARY.md) | The long-form reference for the native property-testing engine. |
| [Comprehensive Schema guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/packages/effect/SCHEMA.md) | The long-form reference for codecs, validation, transformations, serialization, tooling, errors, integrations, and migration. |

### The through-line: one type

Read `Effect.Effect<A, E, R>` from left to right. This lookup returns an employee, can report a missing employee, and needs the HR service. Supplying the service removes a requirement. Handling the missing record removes a failure. Neither operation runs the lookup.

<!-- effect-example id=effect.type-signature check=run runtime=employee-level -->
```ts
import { Context, Effect, Layer, Schema } from "effect"

type Employee = { readonly id: string; readonly level: string }
class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  id: Schema.String
}) {}

class Hris extends Context.Service<Hris, {
  readonly find: (id: string) => Effect.Effect<Employee, EmployeeNotFound>
}>()("comp/Hris") {
  static readonly demo = Layer.succeed(Hris, Hris.of({
    find: (id) => id === "42"
      ? Effect.succeed({ id, level: "L4" })
      : Effect.fail(new EmployeeNotFound({ id }))
  }))
}

const lookup = (id: string): Effect.Effect<Employee, EmployeeNotFound, Hris> =>
  Hris.use((hr) => hr.find(id))
const level = (id: string): Effect.Effect<string> => lookup(id).pipe(
  Effect.map((employee) => employee.level),
  Effect.catchTag("EmployeeNotFound", () => Effect.succeed("unknown")),
  Effect.provide(Hris.demo)
)

console.log(await Effect.runPromise(level("42"))) // L4
console.log(await Effect.runPromise(level("17"))) // unknown
```

`Effect.Effect<string>` abbreviates `Effect.Effect<string, never, never>`. No typed failure or required service remains. The program can still die from a defect or be interrupted. [Cause](foundations/fibers-scopes-runtimes#cause) records those outcomes too. [Layer](foundations/services-context-layers#layer) describes how to build services such as `Hris`.

Official guides: [The Effect Type](https://effect.website/docs/v4/getting-started/the-effect-type), [Why Effect?](https://effect.website/docs/v4/getting-started/why-effect).

### The house style

Use `Effect.gen` for a sequence of steps. Give a reusable operation a name with `Effect.fn("name")` when you want a tracing span. Here the caller gets `BudgetExceeded` in the error channel and the success path stays linear.

```ts
import { Effect, Schema } from "effect"

// Errors are schema-defined, tagged classes — serializable and pattern-matchable.
class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()("BudgetExceeded", {
  remaining: Schema.Finite,
  requested: Schema.Finite
}) {}

// Effect.fn("name") = a traced, generator-based function returning an Effect.
export const drawFromMeritBudget = Effect.fn("drawFromMeritBudget")(
  function*(remaining: number, raise: number) {
    if (raise > remaining) {
      // `return yield*` makes termination explicit to TypeScript.
      return yield* new BudgetExceeded({ remaining, requested: raise })
    }
    yield* Effect.log(`Approving raise of ${raise}`)
    return remaining - raise
  }
)
```

**Dual APIs.** Most Effect functions ship two overloads with identical behavior: *data-last* (`Effect.map(f)` returns a function that expects the value, built for `.pipe(...)` chains) and *data-first* (`Effect.map(self, f)`, convenient for a single step). Rule of thumb: one step, data-first; several steps, `.pipe` with data-last. [`Function.dual`](data/functional-toolkit#function) builds the same pair for your own functions.

Official guides: [Guidelines](https://effect.website/docs/v4/code-style/guidelines), [Do notation vs generators](https://effect.website/docs/v4/code-style/do), [Dual APIs](https://effect.website/docs/v4/code-style/dual).

### Coding conventions for agents

The `effect` package ships its maintainers' conventions as `AGENTS.md` (the same text as the repository's `LLMS.md`), and this handbook follows them. The rules that matter most when generating code:

- **Generators over combinator chains.** Write inline logic with `Effect.gen`; write reusable functions with `Effect.fn("name")` when a tracing span is useful and `Effect.fnUntraced` when it is not (library internals, hot paths). Do not write a function whose only body is `return Effect.gen(...)`. Attach extra behaviour as trailing arguments to `Effect.fn` rather than `.pipe` on its result.
- **Return when you fail.** Inside a generator, write `return yield* new SomeError(...)` so TypeScript knows the function does not continue.
- Model expected failures with `Schema.TaggedError`. Recover specific tags with `Effect.catchTag` / `Effect.catchTags` and all typed failures with `Effect.catch`. For variants under one tag, use a tagged `reason` field and `Effect.catchReason`.
- **Behaviour lives in services.** Define a service with `Context.Service<Self, Interface>()("package/path/Name")`, attach its implementation as a static `layer`, and build it with `Service.of({...})`. Use `Context.Reference` for values with a default (configuration, feature flags).
- **Validate with `Schema`, never by hand.** Untrusted input is decoded with a schema; domain models are `Schema.Class`es. For runtime type guards on `unknown`, use the `Predicate` module instead of writing `isString`-style helpers.
- **Time goes through `DateTime` and `Clock`**, not `Date.now()`, so it is testable.
- Run at the edge. `NodeRuntime.runMain` runs the main Effect, which can be `Layer.launch(appLayer)` for a long-lived service. Use `ManagedRuntime` when a host framework calls in.
- **Observability is built in.** Prefer the lightweight `Otlp` modules from `effect/observability` in new projects; use `@effect/opentelemetry` when joining an existing OpenTelemetry setup.

Run [Effect diagnostics](foundations/getting-started#effect-diagnostics-in-the-editor-and-in-ci) to catch dropped Effects and missing services. For version-sensitive details, check the installed package and its `ai-docs` examples.

### The lay of the land

`effect` — core package

Start with the contract in `effect`. Add an adapter when you know the host, database or provider. For example, a repository can require `SqlClient.SqlClient` from `effect/sql` and run against PostgreSQL in production and PGlite in tests.

| Task | Packages to look at |
| --- | --- |
| [Run on a host](interfaces/platform-runtime-hosts#platform-packages) | `@effect/platform-node`, `@effect/platform-bun`, `@effect/platform-deno` or `@effect/platform-browser`. `@effect/platform-cloudflare` targets Durable Objects. |
| [Connect a database](interfaces/sql#the-driver-packages) | `@effect/sql-pg`, `@effect/sql-pglite` and the other SQL drivers. |
| [Choose a model](systems/ai-language-models) or [connect a chat platform](systems/chat) | `@effect/ai-*` for providers, including `@effect/ai-cloudflare` for decisions. `@effect/chat-*` for messaging services such as Slack. |
| [Keep an existing frontend](systems/reactivity-atom) or [own the UI tree](systems/ui) | `@effect/atom-react`, `@effect/atom-solid` or `@effect/atom-vue` for framework bindings. `effect/ui/html` for the web, `@effect/ui-native` or `@effect/ui-opentui` for other hosts. |
| [Export telemetry](operations/telemetry-export) | `effect/observability` for direct OTLP export or `@effect/opentelemetry` for SDK integration. |
| [Test and generate code](tooling/testing-dev-tooling) | `@effect/vitest`, `@effect/doctest`, `@effect/openapi-generator` and `@effect/graphql-generator`. |

**Import style.** `import { Queue } from "effect"` and `import * as Queue from "effect/Queue"` expose the same module. Use the family path for `import { HttpClient } from "effect/http"` or the direct subpath `effect/http/HttpClient`. Some integrations have only a subpath, such as `effect/ui/html/HtmlServerVite`. See [Import forms](foundations/getting-started#import-forms).

### How to use this handbook

Use the edition switcher to match your installed `major.minor`. Search with ⌘K or Ctrl+K if you know the name (`Semaphore`, `TxRef`, `HttpApi`). If you know only the task, start with the [cheat sheet](reference/cheat-sheet-index).

For programmatic access, `versions.json` lists editions, `llms.txt` routes tasks to Markdown sections, and `effect-4-modules.md` lists indexed imports. [Using the Handbook from an Agent](reference/agent-guide) includes a drop-in `AGENTS.md` block.
