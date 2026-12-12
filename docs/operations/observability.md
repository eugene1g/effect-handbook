# Observability

_Effect ships structured logging, spans, and metrics as first-class runtime citizens. The export layer is separate — use a local collector for development, an OTLP endpoint for production, or skip export in tests._

This page covers instrumentation. Getting signals out of the process — OTLP, Prometheus, DevTools, and the OpenTelemetry SDK bridge — is on [Telemetry Export](telemetry-export).

> **Official examples:** Effect's release-matched [`ai-docs` observability examples](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/08_observability) cover production logging and OTLP tracing.

## Designing signals

Instrumentation is a design decision before it is an API call: every signal costs storage, exposes data, and needs an owner. Start from the question an operator will ask, pick the signal that answers it, and write its contract down before adding code.

### Which signal answers which question

| Signal | Answers | Does not answer |
| --- | --- | --- |
| Log (`Effect.log*`) | What happened to this one payroll run, request, or employee record? | Numeric trends, alert thresholds, or a tamper-proof audit trail |
| Span (`Effect.withSpan`, `Effect.fn`) | Where did this request spend its time, and which step failed? | Fleet totals, readiness, or proof that a write committed |
| Metric (`Metric.*`) | How many, how fast, how full — across all requests? | The story of one request |

**Start with rate, errors, duration, saturation, and one domain outcome** (for example approved raises per merit cycle), because those cover most alerts; add a signal only when a dashboard or alert names it.

Write one line per signal before shipping it: the question or alert it serves · a stable, bounded name · type, unit, and expected range · the allow-listed attributes and their series ceiling · how it correlates with other signals · privacy class and retention · volume budget · behavior under pressure (drop, truncate, aggregate) · owner. If no one can name the question a signal answers, it only adds spend and leaks data.

### Cardinality: names and attribute sets are bounded

- **A span name identifies an operation type, never an instance**, because backends group and index by name: `hris.fetchCompBand`, not `hris.fetchCompBand E-1042`. Employee ids, cycle ids, and normalized routes go in span `attributes`.
- **Every distinct combination of metric attribute values is a separate time series** that the backend stores, queries, and bills for. Label by bounded vocabularies — outcome, status class, error tag, department, job level — and never by employee, request, session, or message id, raw URL or path, SQL text, error message, or free-form tenant input.
- **High-cardinality detail belongs in logs and span attributes**, which are per-event records rather than aggregated series.
- **`Metric.frequency` needs a finite vocabulary too**, because its state keeps one count per distinct string it has seen.
- **Hashing an identifier does not reduce cardinality**; it only obscures the value.
- **Bound labels before updating the registry.** Mapping unknown departments to `other` at export time is too late: each value already has a series in memory. Count overflow on a separate bounded metric.

### Privacy: allow-list fields before they are buffered

- **Default-deny whole objects**: config records, headers, cookies, request and response bodies, SQL and its parameters, connection strings, employee records, prompts and model output. Build each telemetry record from fresh, named fields — never spread an untrusted object and try to redact it afterwards.
- **Classify every field** (public, internal, personal, credential, regulated) and apply drop, redact, truncate, or hash *before* the value reaches a logger queue or an exporter buffer; after that point it already sits in a production data store.
- **Sanitize keys as well as values** when attribute names derive from input, and bound string length, attribute/event/link counts, and nesting depth.
- **`Redacted` protects a value only while it stays wrapped** (see [Keeping secrets masked in log payloads](#keeping-secrets-masked-in-log-payloads)); once code calls `Redacted.value` and logs the result, nothing downstream can mask it.
- Logs and traces are production data: they need access control, retention, and deletion rules like any other store that holds compensation data.

### Telemetry is not readiness, liveness, or an audit log

| Concern | Question | Decided by |
| --- | --- | --- |
| Liveness | Should the host restart this process? | The process supervisor or probe |
| Readiness | Can this instance accept the work it promises? | The dependencies that work needs (database, HRIS) — never the collector |
| Telemetry | What happened over time, and why? | The exporter, best effort |

- **Keep an optional collector out of readiness checks**, because a collector outage would otherwise mark every instance unready at once and turn a telemetry problem into an outage. Decide fail-open or fail-closed per signal at startup; fail-open is the usual answer.
- **Absence of spans or logs is not absence of traffic** — sampling, a disabled exporter, or a dropped batch all produce silence.
- **Direct OTLP export is best effort**: transient failures get limited retries; a full queue drops new records without an attempt (see [OtlpExporter](telemetry-export#otlpexporter)). A regulated audit trail needs a durable, transactional store, not a log level.
- **Watch the exporter through a second path** (a scraped gauge, a local log line) so a failing exporter can still report its own drops and last-success age.

The lifetime side of this — startup order, drain, and shutdown deadlines — is covered in [Owning lifetimes: startup, readiness, and shutdown](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown), and the observability review items live in [Review checklists](../reference/review-checklists).

## Logger

`effect/Logger` — stable

A `Logger<Message, Output>` receives a message, level, cause, fiber, and timestamp. For each event that passes the [minimum level](#loglevel), the runtime calls the installed loggers **synchronously, in set order, on the logging fiber**. A slow logger delays the caller; a thrown exception becomes a defect and can prevent later loggers from seeing the event.

**Mental model.** `Effect.log*` emits an event; `Logger.layer` installs its destinations in `Logger.CurrentLoggers`. A `Logger.make` callback reads annotations and log spans from the fiber. Returning an Effect from that callback does not run it; use `Logger.batched` for asynchronous I/O.

**Severity is not outcome.** An `Effect.logError` call can sit inside an effect that goes on to succeed, and a failing effect may log nothing, so alerts and tests should key "failed" off the `Exit` or the span status, never off the log level.

### The built-in loggers

- **defaultLogger** — The text logger every program starts with: `[time] LEVEL (#fiber) logSpan=12ms: message` followed by the annotations, written through the `Console` service.
- **tracerLogger** — Records each log call as an event on the active span (message as the event name; annotations, `effect.fiberId`, `effect.logLevel`, and `effect.cause` as attributes). It is the second member of the default logger set, which is why logs show up inside traces without any setup.
- **consolePretty()** — Opt-in development output. Options: `colors` (`"auto"` or a boolean — pass `false` for CI), `mode` (`"auto"`, `"tty"`, or `"browser"`), and `formatDate`. There is no `stderr` option — route TTY output to `console.error` instead with `Layer.succeed(Logger.LogToStderr, true)`. To pin one renderer regardless of detection use `Logger.consolePrettyTty` or `Logger.consolePrettyBrowser`.
- **consoleJson / formatJson** — One JSON object per line. For log aggregation pipelines (Datadog, Loki, CloudWatch).
- **consoleLogFmt / formatLogFmt** — logfmt (`key=value` pairs). Compact, grep-friendly, popular in Go/Kubernetes ecosystems; level names are uppercase.
- **consoleStructured / formatStructured** — Plain JS object per event. For in-memory inspection and custom transforms.
- **formatSimple** — Compact quoted `key=value` text; level names are uppercase (`INFO`, `WARN`, `ERROR`).
- **batched(logger, { window, flush })** — Collects entries for a time window then calls `flush` with the batch. Returns `Effect<Logger, never, Scope>`.
- **toFile(logger, path, options?)** — Pipes a string logger to a file. Requires `FileSystem` (`NodeFileSystem.layer` on Node.js). Returns `Effect<Logger, PlatformError, Scope | FileSystem>`. Options are `flag` (default `"a+"`, append), `mode`, and `batchWindow` (default 1 second). Output is always batched through `Logger.batched`. Opening the file can fail with `PlatformError`; later typed write errors are ignored. A crash can lose buffered and in-flight lines; the window is not a durability guarantee.

Official guide: [PlatformLogger](https://effect.website/docs/v4/platform/platformlogger) (there is no `PlatformLogger` module — the API is `Logger.toFile`, and the guide's "written as they arrive" remark does not match it: output is always batched, 1 second by default).

### Installing and swapping loggers

```ts
import { Config, Effect, Layer, Logger, References } from "effect"
import { NodeFileSystem } from "@effect/platform-node"

// Logger.layer REPLACES the active logger set. The default set is
// { Logger.defaultLogger, Logger.tracerLogger }, so list tracerLogger again
// to keep log calls attached to the active span as span events.
export const JsonLoggerLayer = Logger.layer([Logger.consoleJson, Logger.tracerLogger])

// Raise the minimum level — Debug/Info calls become no-ops below "Warn".
export const WarnLevelLayer = Layer.succeed(References.MinimumLogLevel, "Warn")

// File logger added NEXT TO the loggers already installed (mergeWithExisting).
// Logger.toFile is dual — first arg is the string-producing logger, second is the path.
export const FileLoggerLayer = Logger.layer(
  [Logger.toFile(Logger.formatLogFmt, "/var/log/comp-service.log", { batchWindow: "250 millis" })],
  { mergeWithExisting: true }
).pipe(Layer.provide(NodeFileSystem.layer))

// Batched remote logger — flush a whole batch at once.
// Logger.batched is dual: (logger, options) or curried. It requires Scope.
export const RemoteLoggerLayer = Logger.layer(
  [
    Logger.batched(Logger.formatStructured, {
      window: "2 seconds",
      flush: Effect.fn(function*(batch) {
        // send batch to your log aggregator here
        yield* Effect.log(`flushing ${batch.length} entries`)
      })
    })
  ],
  { mergeWithExisting: true }
)

// Pick logger based on NODE_ENV.
export const AppLoggerLayer = Layer.unwrap(
  Effect.gen(function*() {
    const env = yield* Config.String("NODE_ENV").pipe(Config.withDefault("development"))
    return env === "production"
      ? JsonLoggerLayer.pipe(Layer.provideMerge(WarnLevelLayer))
      : Logger.layer([Logger.consolePretty(), Logger.tracerLogger])
  })
)
```

`Logger.layer(loggers, { mergeWithExisting })` decides between replacing and extending the set, and the choice has visible consequences:

| Call | Resulting logger set | Consequence |
| --- | --- | --- |
| `Logger.layer([Logger.consoleJson])` | JSON only | The default text output is gone **and log calls stop becoming span events**, because `tracerLogger` was replaced too |
| `Logger.layer([Logger.consoleJson, Logger.tracerLogger])` | JSON + span events | A format swap that keeps log-to-span correlation |
| `Logger.layer([sink], { mergeWithExisting: true })` | Existing set + `sink` | Adding a second distinct console logger prints twice; adding the same logger object twice does not |
| `Logger.layer([])` | Empty | Silences logging, for example in a test Layer |

> **Warning:** Console, logfmt, and file output do not carry trace or span ids, so once `tracerLogger` is dropped nothing ties a log line to its span. `OtlpLogger` and `OtelLogger` attach the active `traceId`/`spanId` to each exported record, and both merge with the existing set by default (`mergeWithExisting: true`).

- **Bound the I/O itself.** `Logger.batched` sleeps for a window, runs a nonempty flush uninterruptibly, then sleeps again. New records accumulate without a size limit even during a slow flush. Closing the scope waits for any in-flight flush and drains the remaining buffer. A stuck write can therefore block shutdown; use a client with a deadline or a [bounded exporter](telemetry-export#otlpexporter).
- **A file logger needs an owner for rotation and disk-full behavior**, because `toFile` ignores write errors once the file is open.

### Logging practice

| Level | Use for |
| --- | --- |
| `Debug` / `Trace` | Diagnosis; dropped by the default `Info` minimum |
| `Info` | Low-volume milestones: cycle opened, payroll run committed |
| `Warn` | Degradation that was recovered: retry succeeded, fallback band used |
| `Error` | An operation failed and someone should look; an expected rejection (raise above band) is a domain result, not automatically an error |
| `Fatal` | The process is about to end |

- **Keep the event text stable and put searchable fields in annotations** — `Effect.logInfo("raise approved").pipe(Effect.annotateLogs({ cycleId }))`. A second argument to `logInfo` is part of the message array, not an annotation.
- **Attach request or job annotations once at ingress** (`Effect.annotateLogs` around the handler); child effects and forked fibers inherit them.
- **Log a failure once, where recovery or translation is decided**, not at every layer it passes through.

### Structured log calls and annotations — merit-cycle run

```ts
import { Effect } from "effect"

// Annotate every log line inside a merit-calculation run with structured context.
// Effect.annotateLogs injects key/value pairs into every log event emitted by the
// wrapped effect. Effect.withLogSpan adds an elapsed-ms field named "merit-run".
const runMeritCycle = (cycleId: string) =>
  Effect.gen(function*() {
    yield* Effect.logDebug("loading employee comp band")
    yield* Effect.logInfo("calculating merit increase")
    yield* Effect.logWarning("employee near band ceiling")
  }).pipe(
    Effect.withSpan("MeritCycle.run"),
    Effect.annotateLogs({ service: "comp-service", reviewCycle: cycleId }),
    Effect.withLogSpan("merit-run")
  )
```

At the default minimum this emits two events, not three. `withLogSpan` gives each one an elapsed time in log formats that support it; `withSpan` creates the tracing span. Neither replaces the other.

Nested annotation scopes combine: an inner `Effect.annotateLogs` extends the enclosing fields (its value wins when a key repeats), and the outer set is restored when the inner effect ends. That is what lets a test assert on fields instead of scraping message text.

`Effect.annotateLogs` wraps one effect. `Effect.annotateLogsScoped` is a statement instead: it updates the current fiber's annotations and registers restoration with the surrounding `Scope`. Newly forked fibers inherit that context; it does not rewrite the context of other fibers sharing the scope. It adds `Scope` to the requirements.

```ts
import { Effect } from "effect"

export const runPayrollExport = (payrollRunId: string) =>
  Effect.scoped(
    Effect.gen(function*() {
      yield* Effect.logInfo("export requested") // no payrollRunId yet
      yield* Effect.annotateLogsScoped({ payrollRunId })
      yield* Effect.logInfo("export started") // carries payrollRunId
      yield* Effect.logInfo("export finished") // carries payrollRunId
    })
  ) // annotation removed when the scope closes
```

### Keeping secrets masked in log payloads

**Omit secrets from telemetry.** Keep them wrapped in `Redacted` as a backstop against accidental logging. For example, `Logger.consoleJson` masks the wrapped values below in both message and annotations. That is a property of the rendering path, not a guarantee that every sink receives sanitized data.

```ts
import { Effect, Redacted } from "effect"

export const rotatePayrollToken = (employeeId: string, token: Redacted.Redacted<string>) =>
  Effect.logInfo("payroll token rotated", { employeeId, token }).pipe(
    Effect.annotateLogs({ service: "comp-service", apiKey: token })
  )
// Logger.consoleJson prints, among its other fields:
//   "message": ["payroll token rotated", { "employeeId": "E-1", "token": "<redacted>" }]
//   "annotations": { "service": "comp-service", "apiKey": "<redacted>" }
```

> **Warning:** The mask lasts only while the value stays wrapped. `Redacted.value(token)` inside a log call, a template string, or a span attribute emits the secret, and no logger can undo that. A custom logger also receives the original `Redacted` object, so it must not unwrap it either.

See [Redacted](../foundations/configuration-secrets#redacted) for construction and [`Config.Redacted`](../foundations/configuration-secrets#config) for loading secrets already wrapped.

### Custom loggers — redacting PII

```ts
import { Logger, References } from "effect"

// A restricted sink for payroll events. Never copy arbitrary objects or error text.
const payrollLogger = Logger.make<unknown, void>(({ fiber, logLevel, date }) => {
  const { outcome } = fiber.getRef(References.CurrentLogAnnotations)
  const safeOutcome = outcome === "approved" || outcome === "rejected" ? outcome : "other"
  console.log(JSON.stringify({ time: date.toISOString(), logLevel, outcome: safeOutcome }))
})

export const PayrollLogs = Logger.layer([payrollLogger])
```

This sink drops the entire message and cause, not just fields named `employeeId`. A regex over top-level strings would miss nested objects. **A logger cannot redact for another logger**: merging this with the defaults would still send the original event to the console and active span. Apply the [allow-list](#privacy-allow-list-fields-before-they-are-buffered) before calling `Effect.log*`.

**Reach for it when** swapping log format, adding a file sink, shipping logs to a remote aggregator, or adding a redaction backstop on top of Effect's structured log events.

Official guide: [Logging](https://effect.website/docs/v4/observability/logging) (its "Built-in Loggers" subsection headings — `stringLogger`, `jsonLogger`, and so on — are names this module does not export; its code samples use the correct `Logger.format*` / `Logger.console*` names).

## LogLevel

`effect/LogLevel` — stable

`LogLevel` is the union `"All" | "Fatal" | "Error" | "Warn" | "Info" | "Debug" | "Trace" | "None"`, plus helpers `LogLevel.Order`, `isGreaterThan`, `isEnabled`, and ordinal comparison. The runtime compares each event's level against `References.MinimumLogLevel` before dispatching to any logger.

**Mental model.** Levels form a linear severity scale. `"All"` is below every real level (lets everything through). `"None"` is above every real level (silences everything). Events *below* the minimum are dropped before any logger sees them.

```ts
import { Effect, Layer, References } from "effect"

// Silence all Debug/Trace logs during a merit-cycle batch run to reduce noise.
const quietMeritRun = runMeritBatch.pipe(
  Effect.provide(Layer.succeed(References.MinimumLogLevel, "Info"))
)

// Completely disable logging inside a tight payroll-calculation hot path.
const silentPayrollCalc = calculateAllRaises.pipe(
  Effect.provide(Layer.succeed(References.MinimumLogLevel, "None"))
)

// Read the current minimum level from the fiber context.
const checkLevel = Effect.gen(function*() {
  const min = yield* References.MinimumLogLevel
  yield* Effect.log(`comp-service minimum log level: ${min}`)
})
```

### Scoping and configuring the minimum level

The default minimum is `"Info"`, so `Effect.logDebug` and `Effect.logTrace` are dropped until something lowers it. Arguments are still evaluated: check `yield* LogLevel.isEnabled("Debug")` before building an expensive diagnostic. Set a baseline at the application root and override it around one operation.

```ts
import { Config, Effect, Layer, References } from "effect"

// Provide at the root: LOG_LEVEL=Debug node main.ts. Config.LogLevel accepts the LogLevel literals.
export const LogLevelLive = Layer.unwrap(
  Effect.gen(function*() {
    const level = yield* Config.LogLevel("LOG_LEVEL").pipe(Config.withDefault("Info"))
    return Layer.succeed(References.MinimumLogLevel, level)
  })
)

declare const recalculateBand: (employeeId: string) => Effect.Effect<void>

// One operation: Debug logging for a single employee while everything else stays at Info.
export const debugOneEmployee = (employeeId: string) =>
  recalculateBand(employeeId).pipe(
    Effect.provideService(References.MinimumLogLevel, "Debug")
  )
```

- **The override is isolated to the wrapped effect and the fibers it forks.** Two concurrent operations with different levels do not affect each other, and the level reverts when the wrapped effect ends — a property a mutable global flag cannot give you, and what makes per-request debug logging practical.
- **Prefer `Effect.provideService` over `Effect.provide(Layer.succeed(...))` for a single effect**; it sets the same reference without building a Layer.
- **Do not model log level, tracing switches, or similar knobs as a custom service.** Services are for capabilities the application provides; a setting with a sensible default is a [Reference](../foundations/services-context-layers#references).

**Reach for it when** adjusting log verbosity for a specific scope, comparing levels programmatically, or setting a global minimum via config.

## Console

`effect/Console` — stable

`Console.log`, `Console.error`, and `Console.warn` return `Effect<void>`. `Console.group` and `Console.time` also require `Scope`: closing it calls `groupEnd` or `timeEnd`. The underlying `Console.Console` reference holds **synchronous** methods returning `void`, not Effects. Swapping the service does not intercept `globalThis.console`.

**Mental model.** Use `Console.*` for raw, unstructured side-effect output (debug dumps, CLI feedback). For production structured logging use `Effect.log*` + a `Logger`.

```ts
import { Console, Effect } from "effect"
import { TestConsole } from "effect/testing"

// Local development only, with synthetic data.
const dumpEmployeeComp = (employeeId: string, baseSalary: number, band: { min: number; max: number }) =>
  Effect.gen(function*() {
    yield* Console.log(`comp snapshot for ${employeeId}`)
    yield* Effect.scoped(Effect.gen(function*() {
      yield* Console.group({ label: "band details", collapsed: true })
      yield* Console.table([
        { field: "baseSalary", value: baseSalary },
        { field: "bandMin", value: band.min },
        { field: "bandMax", value: band.max }
      ])
    }))
    if (baseSalary > band.max) {
      yield* Console.error("salary exceeds band ceiling — review required")
    }
  })

// Capture the warning and read it before leaving the test console's context.
const captured = dumpEmployeeComp("E-1", 110, { min: 70, max: 100 }).pipe(
  Effect.andThen(TestConsole.errorLines),
  Effect.provide(TestConsole.layer)
) // succeeds with ["salary exceeds band ceiling — review required"]
```

**Reach for it when** you need testable console output or mix Effect with raw console calls in a CLI tool.

## Formatter

`effect/Formatter` — stable

`format(input)` applies a value's `Redactable` representation before pretty-printing cycles, `BigInt`, typed arrays, class instances, and more. For an `Error`, it appends any defined `cause`, even `0`, `false`, `""`, or `null` (`Error: band lookup failed (cause: 0)`). Also available: `formatDate`, `formatPath`, `formatPropertyKey`.

**Mental model.** Use `format` for display and `formatJson` for JSON logs, not as a reversible codec. `formatJson` redacts before `toJSON`, writes a `bigint` as a string with an `n` suffix, omits circular object properties, and returns the string `"null"` for an unsupported root such as `undefined`. `Logger.formatJson` uses it; the default text logger passes message objects directly to the `Console` service.

```ts
import { Formatter } from "effect"

// Pretty-print a merit recommendation object (handles BigInt salaries, nested objects)
const rec = { employeeId: "E-001", newSalary: 145_000n, meritPct: 0.05 }
console.log(Formatter.format(rec))
// => '{"employeeId":"E-001","newSalary":145000n,"meritPct":0.05}'

// formatJson safely preserves bigint's printed identity as a JSON string.
console.log(Formatter.formatJson({ baseSalary: 130_000n, grantDate: "2025-01-15" }))
// => '{"baseSalary":"130000n","grantDate":"2025-01-15"}'
```

**Reach for it when** building a custom logger that needs to render Effect values consistently with the default logger, or for cycle-safe pretty-printing outside a logging context.

## Tracer

`effect/Tracer` — stable

The `Tracer` service creates `Span` objects for traced operations. A span describes a name, parent, `SpanKind`, attributes, links, events, start/end time (as `bigint` nanoseconds), and whether it was sampled.

**Mental model.** `Effect.withSpan("name")` runs an effect inside a span and ends it on exit. By default it inherits the nearest propagating parent in fiber context (`Tracer.ParentSpan`). Pass `root: true` to ignore the ambient parent, or `parent` to select one explicitly. The default `Tracer.Tracer` reference creates in-memory `NativeSpan` values without exporting them.

**The span tree is not the fiber tree.** Forking a fiber inherits the current parent span but does not create a span. Use `Effect.withSpan`, `Effect.fn("name")`, or `Layer.withSpan` for operations an operator cares about (load band → fetch rating → compute raise). Use [FiberSet and friends](../foundations/fibers-scopes-runtimes#fiberset) when the question is "which fibers are alive".

**The `@effect/opentelemetry` bridge can inherit an active OpenTelemetry span**, for example from an auto-instrumented HTTP framework. It does so only without an Effect parent and without `root: true`. The native `OtlpTracer` does not read the OTel context API; bridge explicitly with `Tracer.externalSpan` / `Effect.withParentSpan`.

### Core tracing APIs — wrapping a merit-calculation run

<!-- effect-example id=observability.merit-tracing check=contextual -->
```ts
import { Effect, Tracer } from "effect"

// Wrap a merit calculation in a span so the entire run is visible in traces.
const calculateMeritIncrease = (employeeId: string, cycleId: string) =>
  Effect.gen(function*() {
    yield* Effect.annotateCurrentSpan({
      "employee.id": employeeId,
      "merit.cycleId": cycleId
    })

    // Each sub-step gets its own child span.
    const band = yield* fetchCompBand(employeeId).pipe(
      Effect.withSpan("hris.fetchCompBand", {
        attributes: { "db.table": "comp_bands", "employee.id": employeeId },
        kind: "client"
      })
    )

    const rating = yield* fetchPerformanceRating(employeeId, cycleId).pipe(
      Effect.withSpan("review.fetchRating", { kind: "client" })
    )

    return yield* computeRaise(band, rating)
  }).pipe(
    Effect.withSpan("merit.calculateIncrease")
  )

// Mark the nightly payroll export as a trace root so it starts a fresh trace,
// not a child of whatever triggered it.
const nightlyPayrollExport = runPayrollExport.pipe(
  Effect.withSpan("payroll.nightlyExport", { root: true })
)

// These custom webhook fields have already been validated by the adapter.
const bridgedSpan = Tracer.externalSpan({
  traceId: webhookHeaders["x-trace-id"],
  spanId: webhookHeaders["x-span-id"],
  sampled: true
})
const handleHrisWebhook = processHrisEvent.pipe(
  Effect.withSpan("hris.webhook", { parent: bridgedSpan })
)
```

**An external span only identifies a parent or link; nothing records on it.** Above, `processHrisEvent` runs inside the local `hris.webhook` span, whose parent is the external one. Code run under `Effect.withParentSpan(bridgedSpan)` without a span of its own is different: there `Effect.currentSpan` fails, `Effect.annotateCurrentSpan` does nothing, and `Logger.tracerLogger` records no event. Open a local span with `Effect.withSpan` beneath the external parent to get one that records.

**Keep identifiers out of span names.** `"merit.calculateIncrease"` stays one operation in every backend view, while the employee and cycle ids above travel as attributes; a name such as `` `merit.calculate ${employeeId}` `` would create one operation per employee (see [Cardinality](#cardinality-names-and-attribute-sets-are-bounded)). Span attributes are still exported data, so the [privacy allow-list](#privacy-allow-list-fields-before-they-are-buffered) applies to them too.

### What ends up on a span

The runtime and the exporters record several things without any code from you, so there is no need to mirror them by hand:

| Recorded automatically | Source |
| --- | --- |
| Each enabled `Effect.log*` call on a recording span becomes an event: name = rendered message, attributes = log annotations + `effect.fiberId` + `effect.logLevel`, plus `effect.cause` for a nonempty cause | `Logger.tracerLogger` — only while it is in the logger set (see [Installing and swapping loggers](#installing-and-swapping-loggers)) |
| The span ends with the wrapped effect's `Exit` (`SpanStatus` = `Ended` with `exit`) on success, failure, **and interruption** | `Effect.withSpan` / named `Effect.fn` |
| Success → status `Unset`, never `OK`; with `@effect/opentelemetry`, a status you set directly on the OpenTelemetry span is kept | `OtlpTracer` and `@effect/opentelemetry` |
| Failure or defect → status ERROR with the first error's message, plus one `exception` event per error (type, message, stack trace); a failure with no error to report, such as an empty `Cause`, leaves the status `Unset` | `OtlpTracer` and `@effect/opentelemetry` |
| Interruption only → status `Unset` with attribute `effect.fiber.interrupted: true` (no error event) | `OtlpTracer` and `@effect/opentelemetry` |

`status != ERROR` includes interruptions, so it does **not** count successful business outcomes. Count those directly. To mark a span `OK` explicitly under `@effect/opentelemetry`, call `setStatus` on the span from `OtelTracer.currentOtelSpan`.

> **Migration:** Exported spans from `OtlpTracer` and `OtelTracer` used to carry status `OK` on success. Review rules that match `status = OK`; use `status != ERROR` only if you want all non-error spans.

**A span is frozen once it ends.** Later `end`, `attribute`, `event`, and `addLinks` calls are ignored, so logs and `Effect.annotateCurrentSpan` from a fiber that outlives its span (one forked with `Effect.forkDetach`, say) do not modify it, `OtlpTracer` never exports a span twice, and the DevTools tracer sends nothing more for it. Attach such work to its own span. Interrupting a fiber inside `Effect.withSpan` or `Effect.fn` records the interruption once.

**Parentage does not propagate failure.** An enclosing span fails if its own effect fails. A failed lookup can therefore sit inside a successful request span if a fallback recovered, or if the request forked the lookup without joining it. A span is not proof of commit or cleanup.

### Span and correlation rules

- **Span stable operations**: a normalized route, a use case, a transaction, a queue publish or consume, an external call.
- **Parentage expresses causality.** For batch and fan-in work use `links` rather than inventing a parent — `RequestResolver.withSpan` does exactly this for [batched requests](./caching-batching#requestresolver).
- **Fiber context reaches forked fibers, not serialized boundaries.** A queue carrying plain data does not copy the producer's span into an existing consumer. Carry trace headers explicitly (`HttpTraceContext.toHeaders` / `fromHeaders`, see [HttpTraceContext](../interfaces/http-server#httptracecontext)) and install the decoded parent with `Effect.withParentSpan`. Inject trace headers only toward destinations you trust.
- **A malformed trace header need not fail the request.** `HttpTraceContext.fromHeaders` tries `traceparent`, `b3`, then `X-B3-*`, returning `Option.none()` only if none parses. Uppercase hex ids and malformed W3C flags are ignored. The result already contains an external span when successful; preserve its sampled flag.
- **Path-only errors are not path-only spans.** The `HttpServerError` message synthesized by `HttpMiddleware.tracer` for a `5xx` omits the query. The stored request URL and span attributes such as `url.query` can still contain values not covered by `UrlParams.CurrentRedactedNames` or route redaction. Check the actual exported fields.
- **Correlate logs through the active trace**; keep a separate request or job id only when operators need one that survives sampling.
- **Expected business rejections, cancellations, defects, and transport failures need not share one error status** — decide which of them page someone.
- **Close a streaming span however the stream stops** (it drains, fails, or is interrupted) by wrapping the entire stream effect rather than only the success path.

### Effect.fn traces automatically

```ts
import { Effect } from "effect"

// Effect.fn("label") creates a span each time the returned Effect runs.
// This is the idiomatic way to add tracing to service methods.
const applyMeritIncrease = Effect.fn("CompService.applyMeritIncrease")(
  function*(employeeId: string, increaseAmount: bigint) {
    yield* Effect.annotateCurrentSpan({
      "employee.id": employeeId,
      "merit.amount": Number(increaseAmount)
    })
    yield* Effect.sleep("30 millis") // simulated HRIS write
  }
)
```

`Effect.fn` captures the call site's stack frame on every invocation so failures point at the caller. On a hot path where that cost matters, pass `{ captureStackTrace: false }` as the options argument (`Effect.fn("name", { captureStackTrace: false })(...)`): the definition location and, for a named function, the span are kept.

### Span links — fan-in across approval steps

```ts
import { Effect, Tracer } from "effect"

// After all approvers sign off on raise recommendations, link their spans.
const finalizeApprovalChain = (priorApprovalSpan: Tracer.AnySpan) =>
  Effect.annotateCurrentSpan({ "approval.step": "vp-review" }).pipe(
    Effect.withSpan("approvalChain.finalize", {
      links: [{ span: priorApprovalSpan, attributes: { "link.type": "prior-approval" } }]
    })
  )
```

**Reach for it when** implementing a custom tracer backend, bridging an external trace context, or tuning sampling. For day-to-day use, `Effect.withSpan` and `Effect.fn` suffice.

Official guide: [Tracing](https://effect.website/docs/v4/observability/tracing) (annotated span dumps and a one-container local Grafana stack). For the SDK bridge, install the [runtime peers of your chosen entry point](telemetry-export#otelnodesdk), including those it imports indirectly.

## Metric

`effect/Metric` — stable

Define counters, gauges, histograms, summaries, and frequency maps as values; update them anywhere; read or export state. **Within a registry, the key is type, id, description, and merged attributes.** Changing just the description splits the series. Conversely, bucket boundaries and counter options are not part of the key: the first use creates the state. Share one definition instead of relying on conflicting definitions with the same key.

**Mental model.** Metrics are pull-based: declare them, update as side-effects, then an exporter (Prometheus scrape, OTLP push, DevTools request) reads the registry at its own cadence. No push-on-update hot path by default — the registry is an in-memory map.

The registry is itself a `Context.Reference`, `Metric.MetricRegistry` (a `Map`; its type is exported as `Metric.MetricRegistry`). Every context that does not override it shares one default map, which is what makes metrics feel global. Provide a fresh map — `Effect.provideService(Metric.MetricRegistry, new Map())` — to isolate a test or an embedded program: the same metric value then reads and updates the active registry, and each registry keeps its own state.

Series can also be removed: `Metric.remove(metric)` (unstable) deletes the series for the current `Metric.CurrentMetricAttributes` from the active registry, and `Metric.registerUnsafe(metric, context, state)` registers a series whose value is read at snapshot time and returns a handle with `remove()`. Use them for per-resource series (one per pool, per entity) so they disappear with the resource; the OTLP and OpenTelemetry exporters drop delta state for series that are no longer registered.

### The five metric types

| Type | Input | Use for |
| --- | --- | --- |
| `Metric.counter` | `number \| bigint` | Accumulated deltas: employees processed, errors, retries. `{ incremental: true }` silently ignores negative updates; by default a counter may go down and OTLP export preserves the negative delta. |
| `Metric.gauge` | `number \| bigint` | Instantaneous values: budget remaining, active review workflows |
| `Metric.histogram` | `number` | Distributions with pre-defined buckets: merit-calc latency, raise amounts |
| `Metric.timer` | `Duration` | A histogram of durations in milliseconds, tagged `time_unit: milliseconds`, with exponential default boundaries — the natural target of `Effect.trackDuration` |
| `Metric.summary` | `number` | Quantiles use the most recent `maxSize` observations within `maxAge`; count, sum, min, and max remain cumulative. Quantiles cannot be merged across instances — prefer a histogram for fleet-wide latency. Quantiles outside `[0, 1]`, including `NaN`, throw on first use. |
| `Metric.frequency` | `string` | String occurrence counts over a **finite** vocabulary: performance ratings, approval outcomes. The `occurrences` map returned by `Metric.value` / `Metric.snapshot` is a copy, so it does not change as later updates arrive |

**`Metric.update` and `Metric.modify` differ only where it matters most.** For a counter both add the input. For a gauge, `update` *sets* the level and `modify` *adds* a delta — so budget drawdown and in-flight counts use `modify`, while "current queue depth as just measured" uses `update`.

Specify per metric, next to its definition: name, description, unit, where it is updated, expected range, attributes and their series ceiling, bucket boundaries, and the query that reads it.

```ts
import { Duration, Effect, Metric } from "effect"

// Counter — total employees processed in a merit cycle.
const employeesProcessed = Metric.counter("merit_employees_processed_total", {
  incremental: true,
  description: "Total employees processed in merit cycles"
})

// Initialize with Metric.update at cycle start; the default is 0n.
const meritBudgetRemaining = Metric.gauge("merit_budget_remaining_usd_cents", {
  description: "Remaining merit budget pool in USD cents",
  bigint: true
})

// Histogram — distribution of individual raise amounts.
const raiseAmountUsd = Metric.histogram("merit_raise_amount_usd", {
  description: "Distribution of approved raise amounts in USD",
  boundaries: Metric.linearBoundaries({ start: 0, width: 1000, count: 20 })
  // normalized boundaries: $1000, $2000, ..., $18000, Infinity
})

// Summary — rolling-window merit-calculation latency quantiles.
const calcLatency = Metric.summary("merit_calc_latency_ms", {
  maxAge: Duration.minutes(5),
  maxSize: 1000,
  quantiles: [0.5, 0.9, 0.99]
})

// Frequency — count each PerformanceRating value across a cycle.
const ratingFrequency = Metric.frequency("merit_performance_ratings")

const processMeritRecommendation = Effect.fn("merit.processRecommendation")(
  function*(employeeId: string, raiseCents: bigint, rating: string) {
    // ... apply raise logic ...
    yield* Effect.sleep("30 millis")

    yield* Metric.update(employeesProcessed, 1)
    yield* Metric.modify(meritBudgetRemaining, -raiseCents)    // subtract from the current gauge
    yield* Metric.update(raiseAmountUsd, Number(raiseCents) / 100)
    yield* Metric.update(ratingFrequency, rating)
  },
  // Time the whole call with the runtime's monotonic clock instead of reading the clock twice.
  // trackDuration records on success, failure, and interruption alike.
  Effect.trackDuration(calcLatency, Duration.toMillis)
)
```

### Tracking effects with metrics

`Effect.track*` attaches a metric to an effect as an aspect, so the update cannot be forgotten on one branch and the effect's type does not change.

| Aspect | Feeds the metric with | Fires on |
| --- | --- | --- |
| `Effect.trackSuccesses(metric, f?)` | The success value, or `f(value)` | Success |
| `Effect.trackErrors(metric, f?)` | The first typed error, or `f(error)` | A cause containing a `Fail` |
| `Effect.trackDefects(metric, f?)` | The first defect, or `f(defect)` | A cause containing a `Die` |
| `Effect.trackDuration(metric, f?)` | The elapsed `Duration` (monotonic clock), or `f(duration)` | Every exit, interruption included |
| `Effect.track(metric, f?)` | The whole `Exit`, or `f(exit)` | Every exit |

With a mapper, the mapper's parameter type bounds what it can be attached to: `Effect.track(metric, f)` and `Effect.trackErrors(metric, f)` reject an effect whose error type `f` does not accept, so a mapper written for one error union cannot silently be reused on a wider one.

```ts
import { Effect, Metric, Schema } from "effect"

class BandLookupFailed extends Schema.TaggedError<BandLookupFailed>()("BandLookupFailed", {
  reason: Schema.Literals(["timeout", "not-found"])
}) {}

declare const approveRaise: (employeeId: string) => Effect.Effect<{ readonly amountUsd: number }, BandLookupFailed>

// withConstantInput turns "count one" into a metric that ignores what it is fed.
const approved = Metric.counter("raise_approvals_total", { incremental: true }).pipe(
  Metric.withConstantInput(1)
)
const approvalFailures = Metric.frequency("raise_approval_failures") // keyed by a bounded reason
const approvalLatency = Metric.timer("raise_approval_duration")

export const approveRaiseInstrumented = (employeeId: string) =>
  approveRaise(employeeId).pipe(
    Effect.trackSuccesses(approved),
    Effect.trackErrors(approvalFailures, (error) => error.reason),
    Effect.trackDuration(approvalLatency)
  ) // still Effect<{ amountUsd: number }, BandLookupFailed>
```

### Gauges that follow a lifetime

**Decrement an in-flight gauge in a finalizer.** Code after `yield* work` runs on success only. `Effect.tap` plus `Effect.tapError` covers success and typed failure but misses defects and interruption, including cancellation by a timeout or shutdown.

```ts
import { Effect, Metric } from "effect"

const activeMeritCalculations = Metric.gauge("merit_calculations_active", {
  description: "Merit calculations currently in flight"
})

export const trackedAsActive = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Metric.modify(activeMeritCalculations, 1),
    () => work,
    () => Metric.modify(activeMeritCalculations, -1)
  )
```

| Restore strategy | Success | Typed failure | Defect or interruption alone |
| --- | --- | --- | --- |
| Statement after `yield* work` | restored | **leaks** | **leaks** |
| `Effect.tap` + `Effect.tapError` | restored | restored | **leaks** |
| `Effect.acquireUseRelease` | restored | restored | restored |

`Effect.acquireUseRelease` protects the increment and installation of the decrement together. Incrementing first and then wrapping only `work` with `Effect.ensuring` leaves a narrow interruption window. For resources that live until a scope closes, use `Effect.acquireRelease` instead.

### Tagging metrics at call sites — per-department breakdown

```ts
import { Effect, Metric } from "effect"

const employeesProcessed = Metric.counter("merit_employees_processed_total", {
  incremental: true,
  description: "Total employees processed in merit cycles"
})

// withAttributes wraps the metric without changing its base definition.
const recordEmployee = (departmentId: "sales" | "support") =>
  Metric.update(
    Metric.withAttributes(employeesProcessed, { department: departmentId, cycleYear: "2025" }),
    1
  )
```

> **Warning:** `department` and `cycleYear` are safe labels because both have a small, known set of values. `employeeId` here would create one time series per employee — tens of thousands of series that no dashboard reads. Put the employee id on the span or the log line instead (see [Cardinality](#cardinality-names-and-attribute-sets-are-bounded)).

Attributes can also be set for a whole region. `Metric.CurrentMetricAttributes` is a `Context.Reference`; providing it tags every metric updated inside the wrapped effect — the metric counterpart of `Effect.annotateLogs`. `Metric.value(metric)` returns the typed state (`count`, `value`, buckets, quantiles, or `occurrences`), which is how a test asserts on metrics without an exporter.

```ts
import { Effect, Metric } from "effect"

const raisesApplied = Metric.counter("raises_applied_total", { incremental: true })

declare const applyRaises: Effect.Effect<void>

export const applyRaisesForRegion = (region: "amer" | "emea" | "apac") =>
  Effect.gen(function*() {
    yield* applyRaises
    yield* Metric.update(raisesApplied, 1)
    // Read inside the same region: this is the { region } series.
    return (yield* Metric.value(raisesApplied)).count
  }).pipe(Effect.provideService(Metric.CurrentMetricAttributes, { region }))
```

- **A read is not a rollup.** `Metric.value` outside the region reads the untagged series, creating it if absent. Use `Metric.snapshot` to inspect all registered series. `Metric.withAttributes` overrides contextual values, which override attributes on the base metric.
- **Attribute order does not matter**: `{ a, b }` and `{ b, a }` address the same series.
- **Keep the region vocabulary bounded** for the same reason as call-site attributes — a `tenant` attribute is only safe when the tenant list is small and controlled.

### Runtime metrics

<!-- effect-example id=observability.runtime-metrics check=contextual -->
```ts
import { Effect, Metric } from "effect"

// Count child fibers started, active, succeeded, and failed.
// Provide this layer at the top of your program.
const program = mainEffect.pipe(
  Effect.provide(Metric.enableRuntimeMetricsLayer)
)
```

Runtime metrics are off by default. The Layer records `child_fibers_started`, `child_fibers_active`, `child_fiber_successes`, and `child_fiber_failures` (including interruption), **not duration**. A program that forks no child fibers need not create any of these series. Use `Metric.enableRuntimeMetrics` / `Metric.disableRuntimeMetrics` around a single effect, and `Effect.trackDuration` for operation latency.

**Reach for it when** tracking throughput, budget drawdown, raise distributions, or any numeric signal. Pair with `OtlpMetrics` or `PrometheusMetrics` to export.

Official guide: [Metrics](https://effect.website/docs/v4/observability/metrics).
