# Getting Started

Run a raise proposal twice: first it succeeds, then it fails with a named error. The [first-session exercises](#first-session-route-a-small-approval-worker) turn that program into a worker you can test and shut down. Already have a strict TypeScript project with Effect 4? Skip to [the program](#a-first-complete-program).

> **Official guides:** [Installation](https://effect.website/docs/v4/getting-started/installation) (asks for Node.js 22.18+; the release-matched README states Node.js 22.19+ as the general minimum), [Importing Effect](https://effect.website/docs/v4/getting-started/importing-effect), [The Effect Type](https://effect.website/docs/v4/getting-started/the-effect-type), [Creating Effects](https://effect.website/docs/v4/getting-started/creating-effects), [Running Effects](https://effect.website/docs/v4/getting-started/running-effects) (it names the `runFork` result `RuntimeFiber`; the type is `Fiber`), [Using Generators](https://effect.website/docs/v4/getting-started/using-generators), [Building Pipelines](https://effect.website/docs/v4/getting-started/building-pipelines) (it calls `Option` and `Result` yieldable inside `Effect.gen`; they are not — use `Effect.fromOption` and `Effect.fromResult`), [Devtools](https://effect.website/docs/v4/getting-started/devtools). These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

## Install Effect 4

For a new project, start in an empty directory with Node.js and pnpm installed. `--save-exact` keeps both runtime packages on the same release even if you regenerate the lockfile. In an existing project, skip `pnpm init`.

```sh
pnpm init
pnpm add --save-exact effect@4.2.1 @effect/platform-node@4.2.1
pnpm add -D typescript@7 @types/node@26
mkdir src
```

**Keep application `effect` and `@effect/*` integration packages on one release.** These packages are released together. Pin matching versions for the platform, SQL, provider, UI, and testing adapters: each is built and tested against that release, and subsystem families under `effect/<area>` may change between minor releases. Developer tools such as `@effect/tsgo` have their own version line. Check for a single copy with `pnpm why effect` (or `npm ls effect`) after every install; the Effect language service reports a second copy as `duplicatePackage`.

| Install when you need | Package |
| --- | --- |
| The core, plus every `effect/<area>` family (HTTP, RPC, SQL client, CLI, AI, JOSE, cluster, workflow, …) | `effect` — no runtime dependencies |
| A process entrypoint, file system, HTTP server or client for a host | `@effect/platform-node`, `@effect/platform-bun`, `@effect/platform-deno`, `@effect/platform-browser` |
| A SQL driver | `@effect/sql-pg`, `@effect/sql-pglite`, `@effect/sql-sqlite-node`, and the other `@effect/sql-*` packages |
| A language-model provider | `@effect/ai-openai`, `@effect/ai-anthropic`, `@effect/ai-openrouter`, `@effect/ai-openai-compat`, `@effect/ai-amazon-bedrock` |
| OpenTelemetry SDK export, UI bindings, test helpers | `@effect/opentelemetry`, `@effect/atom-react` (also `-solid`, `-vue`), `@effect/vitest` |

Do not install `@effect/platform`, `@effect/cli`, `@effect/rpc`, `@effect/sql`, `@effect/cluster`, `@effect/workflow`, `@effect/ai`, or `@effect/experimental`: they have no Effect 4 release, and their modules ship inside `effect` under `effect/<area>` paths such as `effect/http`, `effect/rpc`, and `effect/sql`.

## Runtime and compiler requirements

The example setup uses Node.js 26. Match `@types/node` to your own Node.js major if it differs. The library's minimums and the handbook's validation tools are different:

| | Required by Effect (release-matched README and package metadata) | Used to validate this handbook |
| --- | --- | --- |
| TypeScript | 5.9 or newer; TypeScript 7 recommended | 7.0.2 |
| Node.js | 22.19 or newer (the README's general minimum; `@effect/platform-node`, `@effect/platform-node-shared`, and `@effect/opentelemetry` declare `engines.node >=22.19.0`); on Deno, `@effect/platform-deno` declares `engines.deno >=2.9.3` | 26, which runs `.ts` entrypoints directly |
| Test runner | `@effect/vitest` and `@effect/doctest` require Vitest 5; `@effect/atom-react` requires React 19 | Vitest 5.1.2 |
| Type checking | `strict: true` | `strict` plus the flags below |
| Module format | ESM only: the packages are `"type": "module"` with no CommonJS build | `module: NodeNext` |

Set `"type": "module"` in your own `package.json`, then start from this `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2025",
    "lib": ["ES2025"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "moduleDetection": "force",
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "rewriteRelativeImportExtensions": true,
    "skipLibCheck": true,
    "types": ["node"],
    "plugins": [{ "name": "@effect/language-service" }]
  }
}
```

| Setting | Status | Why it matters for Effect code |
| --- | --- | --- |
| `strict` | **required** | Without it, `E` and `R` inference degrades and `null` flows through unchecked. |
| `target` / `lib`: `ES2025` | handbook choice | `target` controls emitted syntax; `lib` describes the APIs TypeScript assumes exist. Neither adds missing APIs to your runtime. Use settings your oldest host supports; add `"DOM"` to `lib` for browser code. |
| `exactOptionalPropertyTypes` | recommended; on in the Effect repository and in this handbook | Keeps "key absent" and "key present with `undefined`" distinct, which is the difference between `Schema.optionalKey` and `Schema.optional`. |
| `module` / `moduleResolution`: `NodeNext` | recommended for Node | This honors the package `exports` map for subpaths such as `effect/http`. Behind a bundler, use `module: "Preserve"` and `moduleResolution: "Bundler"`. |
| `verbatimModuleSyntax`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions` | recommended; on in the Effect repository | Source stays runnable by a type-stripping runtime: type-only imports are written `import type`, and enums, namespaces, and constructor parameter properties are rejected. |
| `noUncheckedIndexedAccess` | handbook choice | Array and record lookups produce `T \| undefined`, which pairs naturally with `Option.fromNullishOr`. |
| `plugins: @effect/language-service` | recommended | Configures the Effect tooling; stock `tsc` alone does not run it. See [Effect diagnostics in the editor and in CI](#effect-diagnostics-in-the-editor-and-in-ci). |

## A first complete program

Save this as `src/main.ts`. The inputs are fixed for now: a salary and a raise expressed as a fraction (`0.04` means 4%). The function describes the decision; only the last line starts the program.

```ts
import { NodeRuntime } from "@effect/platform-node"
import { Effect, Schema } from "effect"

class RaiseOutOfBand extends Schema.TaggedError<RaiseOutOfBand>()("RaiseOutOfBand", {
  percent: Schema.Finite,
  maximum: Schema.Finite
}) {}

// An Effect-returning function: traced, and typed as
// (salary, percent) => Effect<number, RaiseOutOfBand>
const proposeRaise = Effect.fn("proposeRaise")(function*(salary: number, percent: number) {
  if (percent > 0.15) {
    return yield* new RaiseOutOfBand({ percent, maximum: 0.15 })
  }
  yield* Effect.logInfo(`raise of ${percent * 100}% accepted`)
  return Math.round(salary * (1 + percent))
})

// Inline composition. Nothing has run yet: `program` is a description.
const program = Effect.gen(function*() {
  const next = yield* proposeRaise(120_000, 0.04)
  yield* Effect.logInfo(`new salary: ${next}`)
})

NodeRuntime.runMain(program)
```

Check the types, then run the file. Node strips the types; it does **not** check them. The timestamps and fiber id in the logs can vary.

```text
$ pnpm exec tsc --noEmit
$ node src/main.ts
[20:40:57.787] INFO (#2): raise of 4% accepted
[20:40:57.788] INFO (#2): new salary: 124800
```

Change `0.04` to `0.4` and run it again. The process logs `RaiseOutOfBand` with a stack pointing at `proposeRaise`, then exits with code `1`. Neither `INFO` line runs: the failure stops the function **and** the generator that yielded it. The inferred type of `program` is `Effect.Effect<void, RaiseOutOfBand, never>`: there is no return value to use, one expected error to handle, and no service left to provide.

`NodeRuntime.runMain` starts the main fiber and keeps Node alive while it waits. `SIGINT` or `SIGTERM` requests interruption so finalizers can run. By default success maps to `0`, unannotated interruption alone to `130`, and other failures to `1` unless the error specifies another code. A pending Promise by itself does not keep Node alive.

Four reading rules carry into every other page:

- **An Effect defers work, not JavaScript arguments.** `Effect.succeed(Date.now())` captures one timestamp while building the program. `Effect.sync(() => Date.now())` reads it on each run; `Clock.currentTimeMillis` also lets a test control the clock.
- **`yield*` sequences; `return` ends the generator.** `return yield* Effect.succeed(1)` succeeds with `1`. In `return yield* new RaiseOutOfBand(...)` it is the *yielded error* that fails, and `return` tells TypeScript that the branch ends there.
- **`E = never` means "no modeled failure is left", not "cannot go wrong".** Defects and interruption exist regardless of the error type.
- **Run at an edge you own.** Reusable code returns Effects; only an entrypoint, a host adapter, or a test calls a runner.

| Edge | Runner | On failure |
| --- | --- | --- |
| Process entrypoint | `NodeRuntime.runMain` (`BunRuntime`, `DenoRuntime` in their packages) | logs, sets the exit code |
| JavaScript caller that wants a Promise | `Effect.runPromise` | rejects with a single value, losing the distinction between typed failure, defect and interruption |
| Caller that must branch on the outcome | `Effect.runPromiseExit`, `Effect.runSyncExit` | resolves with an `Exit`, or returns it directly for synchronous work |
| Provably synchronous effect | `Effect.runSync` | throws, including when the effect turns out to be asynchronous |
| Caller that keeps and owns the fiber | `Effect.runFork` | returns a `Fiber`; someone must join, observe, or interrupt it |
| A host that calls in repeatedly (web framework, UI) | one `ManagedRuntime` | per runner, as above; dispose it on shutdown |

Details: [Effect](core-runtime-execution#effect), [Runtime](fibers-scopes-runtimes#runtime), and [ManagedRuntime](fibers-scopes-runtimes#managedruntime). `BrowserRuntime.runMain` is the browser equivalent; see [Platform & Runtime Hosts](../interfaces/platform-runtime-hosts).

## Import forms

```ts
// Barrel: every root module as a namespace. The handbook uses this form.
import { Effect, Layer, Schema } from "effect"

// Subpath: one module per import. Same module instance as the barrel export.
import * as Option from "effect/Option"

// Area families have their own barrels and per-module subpaths.
import { HttpClient } from "effect/http"
import * as HttpClientRequest from "effect/http/HttpClientRequest"

// Test services live under their own entry point.
import { TestClock } from "effect/testing"
```

- **Read the label as an import path.** `effect/Queue` names one module, also available as `Queue` from `effect`. `effect/sql` names a family: import `{ SqlClient }` there, or `* as SqlClient` from `effect/sql/SqlClient`. The family doesn't re-export every subpath. For example, import `* as MigratorFileSystem` from `effect/sql/MigratorFileSystem`.
- **Tree-shaking depends on the bundler.** The package marks the `SchemaJITCompiler/enable` entry as side-effectful. A bundler can drop other unused modules. When a bundler or test runner handles the barrel poorly, switch to subpath imports. Integrations such as `effect/ui/html/HtmlServerVite` have a dedicated entry point and no barrel export.
- **`effect/internal/*` and `*/index` subpaths are blocked by the `exports` map.** If an import needs them, the API is not public.
- **Many combinators are dual.** `Effect.map(effect, f)` and `effect.pipe(Effect.map(f))` are the same operation; use the first for one step and `.pipe` for several.

## Stable and unstable modules

Stability is a per-API contract declared with a JSDoc tag, not an import path. The handbook's badge summarizes a module; check the individual export too. For example, `Effect` is stable, `Effect.withExecutionPlan` is unstable and `Effect.withSupervisor` is experimental.

| Badge | Promise | What carries it |
| --- | --- | --- |
| stable (`@stability stable`) | semantic versioning: breaking changes only in a major release | most of the root barrel — `Effect`, `Layer`, `Schema`, `Stream`, `Config`, the data structures, most `Tx*` transactional modules — plus `TestClock` from `effect/testing` and the text codecs under `effect/encoding` (`Base64`, `Base64Url`, `Hex`, `EncodingError`) |
| unstable (`@stability unstable`) | **may break in a minor release** | families such as `effect/http`, `effect/rpc`, `effect/sql`, `effect/ai` and `effect/workflow`; root modules including `FileSystem`, `Path`, `ExecutionPlan` and `LayerMap`; `TestConsole`, `TestSchema` and `TestTerminal`; many provider and driver APIs |
| experimental (`@stability experimental`) | may break in a **patch** release | `effect/graphql`, `effect/protobuf`, and `effect/ui`; the root `Supervisor` and `FiberDiagnostics` modules; the `Xml` and `Zip` codecs in `effect/encoding`; `Host`, `Dns`, and `AddressResolver` in `effect/net`; the related host and DNS schemas in `Schema` |

"Unstable" describes the API contract, not the quality. **Pin exact versions, read the release notes before every upgrade, and keep leaf area imports behind a small service you own** so a rename touches one file.

## Effect diagnostics in the editor and in CI

Remove the `yield*` before a log call. The program can still type-check, but that line constructs an Effect and throws it away. `@effect/tsgo` diagnoses mistakes like this, bare `yield`, and duplicate packages. The [direct compiler wrappers](../tooling/testing-dev-tooling#effect-language-service-effect-tsgo) work without a separate compiler install. Patching `tsc` requires a compatible native TypeScript installation.

With the plugin entry above, run the two checks separately without modifying your TypeScript installation:

```sh
pnpm add -D @effect/tsgo
pnpm exec tsc --noEmit
pnpm exec effect-tsgo diagnostics --project tsconfig.json --strict
```

`--strict` makes warnings fail the diagnostics check. The handbook sets `"diagnosticSeverity": { "unstableApiUsage": "off" }` in the plugin options because it deliberately teaches unstable APIs. Keep the warning if you want to review those uses. For guided editor setup use `npx @effect/tsgo setup`; `effect-tsgo patch` is an alternative when other tools must launch `tsc` itself with Effect diagnostics.

The official guidance for working with coding agents makes the same point from the other side: the tighter the feedback loop, the better the generated code, so install the language service first, and keep the installed `effect` source (and its bundled `AGENTS.md` and `ai-docs/`) within the agent's reach rather than relying on remembered API shapes. [Testing & Dev Tooling](../tooling/testing-dev-tooling) covers the tooling in depth.

## First-session route: a small approval worker

Start with the program above. A job is one call to `proposeRaise`; the worker should continue after a rejected proposal, but stop on a bug. Keep the same two inputs throughout: `0.04` and `0.4` on a salary of `120_000`. Use an in-memory fake and counters, not a real payroll connection. These five exercises are self-checks; the linked recipes are patterns to adapt, not successive files to paste together.

1. **Model errors.** Read [Designing the error model](errors-option-result#designing-the-error-model), then [Effect error handling](errors-option-result#effect-error-handling).

   **Exercise:** Loop over `[0.4, 0.04]` inside `program`. Wrap `proposeRaise` with `Effect.catchTag("RaiseOutOfBand", () => Effect.succeed("needs review"))` **inside** the loop. Log each result. Then simulate a bug by adding `if (percent === 0.4) return yield* Effect.die(new Error("bug"))` before the limit check in `proposeRaise`.

   **Done when:** The worker reports `"needs review"`, then `124800`. With the bug it stops before job two. A handler around the entire batch cannot resume the loop where it failed.

2. **Define and test a service.** Read [Designing a service contract](services-context-layers#designing-a-service-contract), then the service recipe's [Complete file](../recipes/service-and-layers#complete-file) and [Variations](../recipes/service-and-layers#variations).

   **Exercise:** Put approval behind a service whose method retains step 1's expected error. Substitute a recording fake and assert the submitted proposal and result.

   **Done when:** The assertion depends on a call recorded only by the fake; the same worker runs unchanged with either implementation.

3. **Own resources.** Read [Scope](fibers-scopes-runtimes#scope), then the bounded worker's [Complete file](../recipes/resource-safe-bounded-worker#complete-file).

   **Exercise:** Give each job its own `Effect.scoped` region and count acquisitions and releases. For cancellation, have the fake signal that it started, then wait on `Effect.never`. Interrupt the job's fiber after that signal; inspect its `Exit` with `Fiber.await`.

   **Done when:** Each acquired handle is released once, including on rejection and interruption. For clean cancellation the exit is a `Failure` and `Cause.hasInterruptsOnly(exit.cause)` is true. A defect in cleanup should fail that check.

4. **Compose Layers.** Read [Resourceful services](services-context-layers#resourceful-services), then [Reading and composing the graph](services-context-layers#reading-and-composing-the-graph).

   **Exercise:** Give the approval service a counted app-lifetime client, distinct from the per-job handle. Wire client → service → worker, and provide the graph once at the edge.

   **Done when:** The runnable worker has no remaining service requirements; two jobs share one client acquisition, and that client closes once when the owning scope ends.

5. **Run and shut down.** Read the graceful entrypoint's [Complete file](../recipes/graceful-entrypoint-and-shutdown#complete-file) and [Why these primitives?](../recipes/graceful-entrypoint-and-shutdown#why-these-primitives).

   **Exercise:** Host the worker as scoped background work in an application Layer, launch it with the platform runner, and send SIGINT or SIGTERM during a job.

   **Done when:** The active job releases its handle, the app-lifetime client closes, and the process exits without leaving the worker running.

Keep the first pass small: no network, database, or readiness endpoint. Once these checks are clear, add a bounded retry policy using [Typed Retry with TestClock: Assert the shape of the policy](../recipes/retry-with-test-clock#assert-the-shape-of-the-policy), or extend shutdown with [Adding readiness and a bounded drain](../recipes/graceful-entrypoint-and-shutdown#adding-readiness-and-a-bounded-drain).

## Where next

| You want to | Go to |
| --- | --- |
| Understand `Effect`, fibers, scopes, and runners | [Core Runtime & Execution](core-runtime-execution) |
| Model failures, absence, and recoverable results | [Errors, Option & Result](errors-option-result) |
| Inject dependencies and own resource lifetimes | [Services, Context & Layers](services-context-layers), then [Recipe: A Service with Live and Test Layers](../recipes/service-and-layers) |
| Read environment variables and secrets | [Configuration & Secrets](configuration-secrets) |
| Validate and transform data at a boundary | [Schema](../data/schema) |
| Pick between similar primitives | [Choosing Effect Primitives](../reference/choosing-effect-primitives) |
| See the whole application shape | [Anatomy of a Real Effect Application](../deep-dives/anatomy-of-a-real-effect-application) |
| Bring Effect into a Promise-based codebase | [Adopting Effect in an Existing TypeScript Codebase](../deep-dives/adopting-effect-in-an-existing-codebase) |
| Write a production entrypoint | [Recipe: A Graceful Node Entrypoint](../recipes/graceful-entrypoint-and-shutdown) |
| Test with virtual time and replaceable services | [Testing & Dev Tooling](../tooling/testing-dev-tooling) and [Testing an Effect Application](../deep-dives/testing-an-effect-application) |
| Diagnose a confusing type error or a hang | [Troubleshooting & Anti-Patterns](../troubleshooting/troubleshooting-and-anti-patterns) |
| Review a change before it ships | [Review Checklists](../reference/review-checklists) |
