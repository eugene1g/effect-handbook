# Telemetry Export

Getting logs, spans, and metrics out of the process. Instrumentation stays in business code ([Observability](observability)); export is a Layer chosen once per process. This page covers choosing and owning an export path, Effect's native OTLP exporters, the OTLP proxy for browser telemetry, Prometheus, the Effect DevTools, and the bridge to the OpenTelemetry Node and Web SDKs.

## Choosing and owning an export path

Instrumentation lives in business code; export is a Layer decision made once per process. The decisions below are about ownership — which component exports each signal, in what order it starts, who samples, and how long shutdown may wait.

### One export path per signal

| Path | Choose it when | Know before you ship |
| --- | --- | --- |
| Direct OTLP — [`Otlp`](#otlp) / `OtlpTracer` / `OtlpLogger` / `OtlpMetrics` | You want a small, dependency-free stack that posts straight to a collector | Unstable module. Retry and shutdown flush are best effort, not delivery (see [OtlpExporter](#otlpexporter)) |
| OpenTelemetry SDK bridge — [`NodeSdk` / `WebSdk`](#otelnodesdk) | A platform team owns span processors, vendor exporters, samplers, or auto-instrumentation | Keep OpenTelemetry package versions aligned, and register auto-instrumentation before importing the modules it patches |
| Prometheus pull — [`PrometheusMetrics`](#prometheusmetrics) | Infrastructure already scrapes `/metrics` | Metrics only. Restrict who can reach the endpoint, and do not treat a `200` from it as health |

**Export each signal through exactly one path.** With the SDK bridge and a direct OTLP layer both installed, logs and metrics are reported twice (both loggers sit in the logger set, and both exporters read the same registry), while for traces only one `Tracer` can be current, so one path silently replaces the other. Mixing paths *across* signals (OTLP traces, Prometheus metrics) is fine.

**Install one exporter graph in the application scope** — not per request, not inside a workflow, and not inside a library. A per-request exporter pays connection setup and a shutdown flush on every call, and a library that installs its own competes with the application's.

### Layer order and shutdown

Build the root so that telemetry exists before anything that logs, traces, or forks:

1. Transport and resource prerequisites (`FetchHttpClient.layer`, `OtlpSerialization`, resource attributes).
2. Tracer, logger, and metric export Layers.
3. Application Layers, including any that fork background fibers at construction — a fiber forked before the tracer and logger are installed keeps the context it was forked with.

`App.pipe(Layer.provide(ObservabilityLayer))` (or `provideMerge`) gives exactly this order: the provided Layer is built first and released last, so fibers forked while `App` is constructed — and the logs written by `App`'s finalizers — go through the installed logger and tracer. On shutdown the sequence runs in reverse: stop admitting work, let application finalizers run while exporters still work, flush, finalize exporters, then release the HTTP client they post through.

> **Warning:** `Layer.merge(App, ObservabilityLayer)` builds the two side by side. `App` is then constructed *without* the telemetry references in its context: logs from its eager fibers and finalizers bypass the merged logger, and the exporter may be released before `App` is. Merge is for independent Layers; telemetry is a dependency, so provide it.

- **Every flush needs a deadline**, or a dead collector holds the process open. The OTLP layers bound their scope-close flush with `shutdownTimeout` (default 3 seconds per exporter); a hand-rolled exporter should wrap its release in `Effect.timeoutOption`, and so should a manual `Flusher.flush`.
- **Only a host that awaits shutdown can promise a completed flush.** On `pagehide` in a browser or a serverless freeze, assert only that a best-effort flush *started*.
- Before production, review: package stability (`@stability unstable` modules such as `effect/observability`), flush and shutdown behavior, sampling, redaction, and label limits.

### Sampling has one owner per path

| Path | Who decides whether a span is recorded |
| --- | --- |
| Core tracer | `sampled` is `options.sampled` if given; otherwise `false` under an unsampled parent; otherwise the span's level compared with `Tracer.MinimumTraceLevel` (default `"All"`). There is no probabilistic sampler in core |
| Direct `OtlpTracer` | Never exports a span the core tracer left unsampled. Without a `sampler` option it exports every sampled span; with `sampler: { ratio, parentBased? }` (`tracerSampler` on `Otlp.layer*`, `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` on `layerFromConfig`) it keeps `ratio` of traces, decided from the trace id, and by default a child follows its parent's flag |
| `@effect/opentelemetry` bridge | A span created with `sampled: false` is never recorded, whatever the SDK sampler says; it still propagates a valid trace context. Otherwise the configured OpenTelemetry sampler decides |
| Prometheus | No sampling — metrics are aggregates |

- **A trace-level threshold is a filter, not a sampler**: it drops whole classes of spans, not a percentage.
- **Tail sampling in a collector can only keep traces that reached it**; it cannot recover what a head sampler dropped.
- **Never compute SLIs from sampled spans.** Rates, error ratios, and latency objectives come from unsampled metrics.
- Write down the head decision, parent-based behavior, tail rules, and how errors and slow traces are treated — and monitor the effective sampling rate.

### Verifying telemetry

Work up this ladder; each rung catches what the previous one cannot:

1. **Recording Layers in unit tests.** A capturing `Logger.make`, a `Tracer.make` that records spans, and a fresh `Metric.MetricRegistry` let a test assert fields, annotation inheritance, parent and link structure, span exit status, and that each span ends exactly once.
2. **Privacy and cardinality tests on encoded output.** Feed canary secrets and adversarial attribute keys through the real formatter and assert they are absent or masked, and that the series count stays under its ceiling.
3. **Real exporter or scrape integration.** Decode the OTLP body or parse the Prometheus exposition; asserting that "an HTTP call happened" proves nothing about content.
4. **Propagation across real HTTP and queue boundaries**, including malformed headers and unsampled parents.
5. **Outage behavior**: a `429`, a slow collector, an exporter in its disabled window — the application keeps serving.
6. **Shutdown of the built artifact** with the collector absent and slow: the process exits within its deadline.
7. **Operational proof**: a cost and cardinality budget, an SLO query run against synthetic traffic, and an alert that actually routes.

A topology fixture should acquire telemetry before a Layer that forks an eager fiber and assert that the fiber records through the intended logger and tracer.

The first rung needs nothing but core modules:

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Logger, Metric, References } from "effect"

const approvals = Metric.counter("raise_approvals_total", { incremental: true })

const approveRaise = (cycleId: string) =>
  Effect.gen(function*() {
    yield* Metric.update(approvals, 1)
    yield* Effect.logInfo("raise approved")
  }).pipe(Effect.annotateLogs({ cycleId }))

it.effect("records one approval with its fields", () =>
  Effect.gen(function*() {
    const records: Array<{ readonly message: unknown; readonly annotations: Record<string, unknown> }> = []
    const recording = Logger.make<unknown, void>((options) => {
      records.push({
        message: options.message,
        annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) }
      })
    })

    const count = yield* Effect.gen(function*() {
      yield* approveRaise("2026-merit")
      return (yield* Metric.value(approvals)).count // read inside the same registry
    }).pipe(
      Effect.provide(Logger.layer([recording])),
      // A fresh registry: counts from other tests cannot leak in.
      Effect.provideService(Metric.MetricRegistry, new Map())
    )

    assert.strictEqual(count, 1)
    assert.deepStrictEqual(records, [
      { message: ["raise approved"], annotations: { cycleId: "2026-merit" } }
    ])
  }))
```

## Otlp

`effect/observability/Otlp` — unstable

All-in-one OTLP layer. Wires `OtlpLogger`, `OtlpMetrics`, and `OtlpTracer` from a single config, posting to `/v1/logs`, `/v1/metrics`, and `/v1/traces` under a shared `baseUrl`.

**Mental model.** `Otlp.layerJson({ baseUrl, resource })` activates full observability. Bundles serialization, batching, retry-on-429, and graceful flush at shutdown. Requires `HttpClient`. Every `Otlp.layer*` constructor provides the one `OtlpExporter.Flusher` shared by all three signals, so `Layer.Layer<OtlpExporter.Flusher, never, HttpClient>` is its type and a single `flush` drains logs, metrics, and traces — for example before a serverless instance is suspended. Per-signal export intervals: `loggerExportInterval`, `metricsExportInterval`, `tracerExportInterval`.

```ts
import { NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Otlp } from "effect/observability"

// layerJson bakes in JSON serialization — no OtlpSerialization dep needed.
export const ObservabilityLayer = Otlp.layerJson({
  baseUrl: "http://localhost:4318",
  resource: {
    serviceName: "comp-service",
    serviceVersion: "2.0.0",
    attributes: { "deployment.environment": "production" }
  },
  // Optional per-signal tuning:
  // loggerExportInterval: "2 seconds",
  // metricsExportInterval: "30 seconds",
  // tracerExportInterval: "5 seconds",
  // metricsTemporality: "delta"
}).pipe(Layer.provide(FetchHttpClient.layer))

Layer.launch(Main.pipe(Layer.provide(ObservabilityLayer))).pipe(
  NodeRuntime.runMain
)
```

Prefer `layerJson` for most projects. Use `layerProtobuf` when the collector requires protobuf encoding. Use the lower-level `layer` when providing `OtlpSerialization` yourself.

Options beyond the ones shown:

| Option | Default | Effect |
| --- | --- | --- |
| `shutdownTimeout` | `"3 seconds"` per exporter | Upper bound on the flush that runs when the Layer's scope closes. With a dead collector the process exits after this long instead of hanging; raise it only if the host's termination grace period allows |
| `loggerMergeWithExisting` | `true` | Keeps the loggers already installed (so console output and `tracerLogger` span events survive). Set `false` to make OTLP the only log sink |
| `loggerExcludeLogSpans` | `false` | Omits `Effect.withLogSpan` timings from exported records |
| `maxBatchSize` | `1000` (logs and traces) | Queue length that starts an export before the interval, and the most items one export request carries |
| `maxQueueSize` | `2048` (or `maxBatchSize` if larger) | Upper bound on log records or spans waiting to be sent, not counting batches already in flight. Items arriving at a full queue are dropped |
| `onDrop` | none | Synchronous callback with the number of items dropped by a full queue — count them on a separate metric |
| `concurrency` | `4` | Export requests (retries included) in flight at once for logs and traces, or `"unbounded"`. Metrics always export one snapshot at a time |
| `tracerSampler` | none | `{ ratio, parentBased? }` passed to `OtlpTracer` as `sampler` (see [Sampling has one owner per path](#sampling-has-one-owner-per-path)) |
| `headers` | none | Extra request headers on every export, for example collector authentication |
| `compression` | `"none"` | Opt into `"gzip"` for JSON or protobuf; uses `HttpClientRequest.compressBody`'s default 1 KB minimum body size, so small batches remain uncompressed |

Default export intervals are 1 second for logs, 5 seconds for traces, and 10 seconds for metrics. `Otlp.layerFromConfig` reads the endpoint, headers, schedule, queue size, and timeouts from the standard `OTEL_*` environment variables instead (an `OTEL_EXPORTER_OTLP_TIMEOUT` value becomes the `shutdownTimeout`; `OTEL_BSP_MAX_QUEUE_SIZE` / `OTEL_BLRP_MAX_QUEUE_SIZE` become `maxQueueSize`), and accepts `concurrency` and `onDrop` in code. **A signal is exported only when an endpoint is set *and* its `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, or `OTEL_LOGS_EXPORTER` variable includes `otlp`** — unlike the OpenTelemetry SDK, these variables have no default, so an endpoint alone exports nothing. `OTEL_SDK_DISABLED=true` disables every signal. The layer still provides the `Flusher` when nothing is enabled; `flush` is then a no-op.

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
OTEL_TRACES_EXPORTER=otlp
OTEL_METRICS_EXPORTER=otlp
OTEL_LOGS_EXPORTER=otlp
```

**Reach for it when** you want a single layer for logs + metrics + traces with zero boilerplate. Recommended starting point for new projects.

## OtlpLogger

`effect/observability/OtlpLogger` — unstable

An Effect `Logger` that serializes log records as OTLP log records and ships them via HTTP. Includes log level, message, annotations, cause, fiber id, and current trace/span ids; inside a span with propagation disabled (`Tracer.DisablePropagation`, or tracing turned off) it uses the nearest propagating ancestor span's ids, or none. Batches are flushed on scope finalization to prevent log loss on graceful shutdown.

```ts
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpLogger, OtlpSerialization } from "effect/observability"

// Ship comp-service structured logs (with employeeId/cycleId annotations) to
// a local OTLP collector. OtlpLogger.layer merges with existing loggers by default.
export const CompServiceLogLayer = OtlpLogger.layer({
  url: "http://localhost:4318/v1/logs",
  resource: { serviceName: "comp-service" },
  exportInterval: "1 second",
  // excludeLogSpans: true  — omit withLogSpan metadata from records
}).pipe(
  Layer.provide(OtlpSerialization.layerJson),
  Layer.provide(FetchHttpClient.layer)
)
```

Use `OtlpLogger.layerFromConfig()` to read endpoint URL and headers from `OTEL_EXPORTER_OTLP_*` environment variables; it exports only when `OTEL_LOGS_EXPORTER` includes `otlp`. All built-in signal exporters also accept `compression: "gzip" | "none"`; config-based layers read `OTEL_EXPORTER_OTLP_COMPRESSION`, with `OTEL_EXPORTER_OTLP_LOGS_COMPRESSION`, `OTEL_EXPORTER_OTLP_METRICS_COMPRESSION`, and `OTEL_EXPORTER_OTLP_TRACES_COMPRESSION` taking precedence for their signal. Batches are compressed once before HTTP retries, not on each retry; compression failures follow the same temporary-disable path as transport failures.

**Reach for it when** exporting only logs, or assembling a custom observability stack per signal.

## OtlpMetrics

`effect/observability/OtlpMetrics` — unstable

Periodically reads the Effect metric registry and posts snapshots to an OTLP metrics endpoint. Supports `"cumulative"` and `"delta"` aggregation temporality.

A `Metric.summary` is exported as one OTLP `Summary` metric named by its id (quantiles, count, and sum together), always cumulative regardless of `temporality`. Each metric's OTLP unit comes from its `unit` attribute (or the `time_unit` attribute that `Metric.timer` sets): `nanoseconds`, `microseconds`, `milliseconds`, `seconds`, and `bytes` are mapped to the UCUM units `ns`, `us`, `ms`, `s`, and `By`, other values pass through unchanged, and a metric with neither attribute exports an empty unit, not the dimensionless `"1"` — set `unit: "1"` on ratios and counts a backend should treat as dimensionless. Dashboards that matched separate `<id>_quantiles`, `<id>_count`, or `<id>_sum` series need updating.

Delta histograms omit `min` and `max` after the initial export: the registry's cumulative extrema cannot describe a later delta interval.

```ts
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpMetrics, OtlpSerialization } from "effect/observability"

// Export merit-cycle throughput counters and budget gauges every 30 seconds.
export const MeritMetricsLayer = OtlpMetrics.layer({
  url: "http://localhost:4318/v1/metrics",
  resource: { serviceName: "comp-service" },
  exportInterval: "30 seconds",
  temporality: "delta"  // or "cumulative"
}).pipe(
  Layer.provide(OtlpSerialization.layerJson),
  Layer.provide(FetchHttpClient.layer)
)
```

**Reach for it when** using metrics only, or assembling a custom per-signal stack.

## OtlpTracer

`effect/observability/OtlpTracer` — unstable

Replaces the Effect runtime's `Tracer` with one that batches and exports finished spans over OTLP/HTTP. Spans include trace and span IDs, parent links, attributes, events, timing, kind, and status — `ERROR` for a failure or defect, otherwise `Unset`, including on success (see [What ends up on a span](observability#what-ends-up-on-a-span)).

```ts
import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpSerialization, OtlpTracer } from "effect/observability"

// Export merit-calculation spans to a staging collector using protobuf encoding.
export const CompTracingLayer = OtlpTracer.layer({
  url: "http://localhost:4318/v1/traces",
  resource: {
    serviceName: "comp-service",
    serviceVersion: "1.0.0",
    attributes: { "deployment.environment": "staging" }
  },
  exportInterval: "5 seconds",
  maxBatchSize: 512
}).pipe(
  Layer.provide(OtlpSerialization.layerProtobuf), // protobuf encoding
  Layer.provide(FetchHttpClient.layer)
)
```

Pass `sampler: { ratio: 0.1 }` to keep a tenth of traces, decided from the trace id so every span of a trace gets the same answer; with the default `parentBased: true`, a span with a parent follows the parent's sampled flag and only roots use `ratio`. The sampler only drops spans — one the core tracer left unsampled is never exported. `layerFromConfig` sets it from `OTEL_TRACES_SAMPLER` (`always_on`, `always_off`, `traceidratio`, and their `parentbased_` forms; any other value fails the layer) and `OTEL_TRACES_SAMPLER_ARG` (0 to 1, default 1).

**Reach for it when** exporting traces only, or composing a custom per-signal observability stack.

## OtlpExporter

`effect/observability/OtlpExporter` — unstable

Shared batch-export engine used internally by `OtlpLogger`, `OtlpMetrics`, and `OtlpTracer`. Queues items up to `maxQueueSize`, sends first-in-first-out batches of at most `maxBatchSize` with up to `concurrency` requests in flight, retries transient errors, honors HTTP 429 `Retry-After`, temporarily disables export after repeated failures (60 s backoff), and drains on scope close. Typically not used directly.

For an explicit graceful-shutdown checkpoint, acquire `OtlpExporter.Flusher` — the `Otlp.layer*` constructors already provide it; per-signal layers need the shared `OtlpExporter.layerFlusher` provided once beside them — and run `flusher.flush`; it drains every registered signal exporter concurrently and cannot fail. For each exporter it waits until every export already in flight when it was called has settled and every item accepted before the call has been sent (or discarded by a failed export); items pushed during the flush may ride along but are not waited for. Interrupting `flush` only stops the wait — in-flight exports and queued items are not cancelled. There is no built-in timeout, so wrap it in `Effect.timeoutOption` when shutdown has a deadline. Registration is scoped; an exporter inside its disabled window starts no new export but `flush` still awaits any export of it already in flight.

Delivery semantics, so nobody mistakes export for a guarantee:

- **The queue is bounded.** Once `maxQueueSize` items are waiting, new log records and spans are dropped and reported to `onDrop`; batches already in flight do not count toward the limit.
- **The scope-close flush is bounded** by the exporter's `shutdownTimeout` (3 seconds unless configured); whatever is still queued or in flight after that is dropped, and in-flight requests are interrupted.
- **A `Retry-After` on `429` is honoured when it is whole non-negative seconds or an HTTP date**; anything else (`1.5`, `-5`, `Infinity`) is ignored and the fixed delay applies.
- **A failed export is dropped, not queued.** Transient HTTP failures are retried a few times; if the export still fails, the queue is cleared, the exporter disables itself for 60 seconds, and everything pushed during that window is discarded.
- **The exporter announces that failure as a `Warning` log** ("Disabling exporter for 60 seconds", with the cause), visible at the default `Info` minimum. That log can itself be exported, so still watch export health through a second path.
- The exporter's own HTTP calls run with tracing disabled and without trace-header propagation, so exporting does not generate more spans to export.
- **An idle log or trace exporter keeps no timer pending.** Its interval starts with the first buffered record and stops once an export empties the buffer, so a Node program kept alive only by an idle `OtlpLogger` or `OtlpTracer` exits. The metrics exporter is different: it exports on every interval, empty or not, so its timer runs for as long as its Layer is alive. An infinite `exportInterval` starts no timer at all; export then happens only when a batch fills, on `flush`, or at shutdown.

**Reach for it when** implementing a custom OTLP signal type that needs the same batching, retry, and graceful-shutdown behaviour as the built-in exporters.

## OtlpResource

`effect/observability/OtlpResource` — unstable

Builds the OTLP `Resource` object (service name, version, arbitrary attributes) attached to every exported signal. `OtlpResource.make({ serviceName, serviceVersion, attributes })` returns a `Resource`; `fromConfig` reads from a config record. Helpers `entriesToAttributes` and `unknownToAttributeValue` convert JS values to OTLP `KeyValue`/`AnyValue`; an integer outside the signed 64-bit range becomes a `doubleValue` (numbers) or `stringValue` (bigints) so collectors do not reject the batch, and `NaN`/`Infinity` are no longer written as `null` by `OtlpSerialization.layerJson`. `fromConfig` trims and percent-decodes `OTEL_RESOURCE_ATTRIBUTES` keys and values, keeps an entry with an empty value as `""`, skips entries without `=` or with an empty key, and lets the last repeated key win; invalid percent-encoding is a defect.

**Reach for it when** building a custom OTLP exporter that needs standard resource metadata, or inspecting how Effect maps JS values to OTLP attribute types.

## OtlpSerialization

`effect/observability/OtlpSerialization` — unstable

A `Context.Service` class with three methods — `traces(data)`, `metrics(data)`, `logs(data)` — that convert in-memory OTLP data structures to `HttpBody` instances. Two implementations: `OtlpSerialization.layerJson` (JSON, default) and `OtlpSerialization.layerProtobuf` (binary protobuf, `application/x-protobuf`).

For custom OTLP payloads, the in-memory interfaces use `schemaUrl` on resource/scope records, and the JSON layer serializes those objects directly: it does **not** rename that property to `schemaURL`. Protobuf writes the numbered schema-URL field from `schemaUrl`. If a collector requires a different JSON spelling, supply an explicit custom `OtlpSerialization` rather than assuming a rewrite. Exported 64-bit trace ids are left-padded to 128 bits, consistently with outgoing `traceparent` headers. `layerJson` writes `bytesValue` attribute data — a `Uint8Array` or a Node `Buffer` — as the base64 string OTLP/JSON expects; `layerProtobuf` writes log-record trace and span ids supplied as a `Uint8Array` as those raw bytes, and omits `startTimeUnixNano` from a metric data point that has none instead of throwing.

```ts
import { OtlpSerialization } from "effect/observability"

// JSON — zero extra deps, works everywhere.
export const JsonSerialization = OtlpSerialization.layerJson

// Protobuf — smaller on the wire, required by some collectors.
export const ProtobufSerialization = OtlpSerialization.layerProtobuf
```

**Reach for it when** choosing or swapping serialization format, or writing a custom signal exporter in the same service graph.

## OtlpProxy

`effect/observability/OtlpProxy` — unstable

Forwards browser OTLP exports through your own HTTP server, so vendor credentials stay on the server and the browser exports to its own origin. `OtlpProxy.layer({ baseUrl, headers?, prefix?, signals?, urls?, maxBodySize?, timeout? })` mounts `POST <prefix>/v1/traces`, `/v1/logs`, and `/v1/metrics` on the `HttpRouter` in context and requires an `HttpClient`; `layerFromConfig` reads each upstream from `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` and headers from the matching `*_HEADERS` (a signal without an endpoint gets no route); `make` returns the three handlers for mounting elsewhere, such as an `HttpApi` endpoint.

- **The payload passes through untouched.** Only `application/json` and `application/x-protobuf` are accepted (`415` otherwise); bodies are buffered up to `maxBodySize` (the `HttpIncomingMessage.MaxBodySize` reference, else 10 MiB; `413` beyond it) and not decoded.
- **The client cannot steer the upstream.** The upstream URL comes only from configuration — the request path and query never reach it — only `content-type` and `content-encoding` are forwarded, and configured `headers` are applied last.
- **Back-off survives the hop.** The upstream status and body come back with only `content-type` and `retry-after`; transport failures return `502`, timeouts (`timeout`, default 10 seconds) `504`. The proxy does not retry or batch, and its own upstream call is untraced.
- **It is an open credentialed endpoint.** Anyone who can reach the routes sends telemetry with your credentials: compose authentication, CORS, and rate limiting around it. The proxy routes are traced like any other route unless you exclude them with `HttpMiddleware.TracerDisabledWhen` or `HttpMiddleware.layerTracerDisabledForUrls`.

```ts
import { Layer } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { Otlp, OtlpProxy } from "effect/observability"

// Server: POST /otlp/v1/{traces,logs,metrics} forwarded with the vendor key.
export const OtlpProxyRoutes = OtlpProxy.layer({
  baseUrl: "https://otlp.vendor.example",
  headers: { authorization: "Bearer server-side-key" },
  prefix: "/otlp"
}).pipe(Layer.provide(FetchHttpClient.layer))

export const ServerRoutes = HttpRouter.serve(OtlpProxyRoutes)

// Browser: export to the page's own origin; no credentials in the bundle.
export const BrowserTelemetry = Otlp.layerJson({
  baseUrl: "/otlp",
  resource: { serviceName: "comp-planning-ui" }
}).pipe(Layer.provide(FetchHttpClient.layer))
```

**Reach for it when** a browser or other untrusted client must export OTLP to a vendor or collector that needs credentials or another origin.

## PrometheusMetrics

`effect/observability/PrometheusMetrics` — unstable

Renders the Effect metric registry in Prometheus exposition format (text/plain version 0.0.4). `PrometheusMetrics.format()` returns `Effect<string>`; `PrometheusMetrics.layerHttp()` registers a `GET /metrics` route on the `HttpRouter` service in context.

```ts
import { Effect, Metric } from "effect"
import { PrometheusMetrics } from "effect/observability"
import { HttpRouter } from "effect/http"
import { Layer } from "effect"

// Standalone: format on demand — for a debug dump or a custom scrape route.
const printMeritMetrics = Effect.gen(function*() {
  const text = yield* PrometheusMetrics.format({ prefix: "comp" })
  yield* Effect.log(text)
})

// HTTP route: Prometheus scrapes this to collect merit-cycle throughput metrics.
// PrometheusMetrics.layerHttp requires HttpRouter in context; provide HttpRouter.layer.
const MetricsLayer = PrometheusMetrics.layerHttp({ prefix: "comp", path: "/metrics" }).pipe(
  Layer.provide(HttpRouter.layer)
)
```

> **Tip:** Prometheus naming conventions expect `snake_case`. If Effect metrics use camelCase names, pass a `metricNameMapper` to `format` or `layerHttp`: `metricNameMapper: (n) => n.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()`.

- **Restrict who can reach `/metrics`**: metric names and attribute values describe the business, so serve the route on an internal listener or behind authentication.
- **A `200` from `/metrics` is not health.** It proves the HTTP server answers, nothing about the database or HRIS; keep it out of readiness checks.
- Prometheus has no sampling and no per-request detail — every attribute combination is a stored series, so the [cardinality rules](observability#cardinality-names-and-attribute-sets-are-bounded) apply in full.

**Reach for it when** running a Prometheus-compatible stack (Prometheus + Grafana, Victoria Metrics, etc.) and want metrics scraped via a pull endpoint.

> **Tip:** **New project?** Use `effect/observability/Otlp*`. No peer dependencies, works in Node, Bun, Deno, and browsers, purpose-built for Effect's data model. A single `Otlp.layerJson({ baseUrl, resource })` covers logs, metrics, and traces.
> **Existing OpenTelemetry SDK in the picture?** Use `@effect/opentelemetry`. It bridges Effect tracing/logging/metrics into the OTel API/SDK so existing `SpanProcessor`, `MetricReader`, and `LogRecordProcessor` pipelines keep working. The bridge is load-order sensitive for auto-instrumentation — read the NodeSdk docs carefully.
> You can also mix them: use `OtlpTracer` for lightweight span export while keeping `@effect/opentelemetry`'s `NodeSdk` for an existing metrics reader.

## DevTools

`effect/devtools/DevTools` — unstable

Application-side entry point for connecting to the Effect DevTools desktop app. `DevTools.layer(url?)` opens a WebSocket to `ws://localhost:34437` (or a custom URL) and mirrors spans and metric snapshots to the DevTools process. Zero configuration required for local development. The client sends a `Ping` as soon as it connects, retries a failed or dropped connection every second (logging failures at `Debug`), so the DevTools app may start after the program, and on shutdown stops pending connections while still flushing telemetry queued on a healthy one. Spans that have already ended send no further events.

**Mental model.** DevTools is a development-only OTLP exporter that streams to a local GUI instead of a collector. Add `DevTools.layer()` alongside your `ObservabilityLayer` in development. Gate on `NODE_ENV` or remove in production.

```ts
import { NodeRuntime } from "@effect/platform-node"
import { Config, Layer } from "effect"
import { DevTools } from "effect/devtools"

const DevToolsLayer = Layer.unwrap(
  Config.String("NODE_ENV").pipe(
    Config.withDefault("development"),
    Config.map((env) =>
      env === "development"
        ? DevTools.layer()               // connects to ws://localhost:34437
        : Layer.empty
    )
  )
)

Layer.launch(Main.pipe(Layer.provide(DevToolsLayer))).pipe(
  NodeRuntime.runMain
)
```

`DevTools.layerWebSocket(url)` requires an explicit `Socket.WebSocketConstructor` in context. `DevTools.layerSocket` is the lowest-level variant accepting any `Socket.Socket`.

**Reach for it when** visually inspecting fiber topology, span trees, and live gauge values during development without setting up a collector.

## DevToolsClient

`effect/devtools/DevToolsClient` — unstable

Low-level socket protocol layer underneath `DevTools`. Drives the NDJSON duplex channel, queues `Ping` heartbeats, sends span starts/events/completions, responds to `MetricsRequest` messages by snapshotting the metric registry, and exposes `DevToolsClient.layerTracer` which installs a tracer that wraps the existing tracer and forwards events to the socket.

**Reach for it when** building a custom DevTools integration or embedding the DevTools protocol into a different transport (e.g. TCP socket, Unix pipe).

## DevToolsServer

`effect/devtools/DevToolsServer` — unstable

Server-side half of the DevTools protocol. `DevToolsServer.run` accepts a `Client` (a socket connection from a connected Effect application) and drives the conversation: receives span and metric data, sends metric snapshot requests and pong responses. Used by the Effect DevTools desktop app itself; not typically used in application code.

## DevToolsSchema

`effect/devtools/DevToolsSchema` — unstable

Schema definitions for the DevTools wire protocol — `Span`, `SpanEvent`, `Ping`/`Pong`, `MetricsRequest`, `MetricsSnapshot`, and the `Request`/`Response` discriminated unions. Both client and server use these schemas to encode/decode NDJSON frames over the WebSocket.

## OtelNodeSdk

`@effect/opentelemetry — import * as NodeSdk from "@effect/opentelemetry/NodeSdk"` — @effect/opentelemetry

Bridge between Effect and the official OpenTelemetry Node.js SDK. `NodeSdk.layer(config)` accepts a lazy config factory (or an Effect) returning a `Configuration` object, and installs tracing (`spanProcessor`), metrics (`metricReader`), and logging (`logRecordProcessor`) based on which are present. Always provides `Resource.Resource`, reading from `OTEL_*` environment variables plus any explicit resource metadata.

**Mental model.** `NodeSdk` is not a replacement for OTLP exporters — it plugs Effect signals into the OTel SDK's own export pipeline. Your OTel SDK setup (exporters, batch processors, propagators) works as usual; `NodeSdk.layer` is the glue that routes `Effect.withSpan`, `Metric.counter`, and `Effect.log` into it.

```ts
import { NodeRuntime } from "@effect/platform-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from "@opentelemetry/sdk-trace"
import { Layer } from "effect"
import * as NodeSdk from "@effect/opentelemetry/NodeSdk"

declare const Main: Layer.Layer<never>

// Wire comp-service tracing into OTel's BatchSpanProcessor → OTLP exporter.
// NodeSdk.layer takes a lazy factory: () => Configuration
const OtelLayer = NodeSdk.layer(() => ({
  resource: {
    serviceName: "comp-service",
    serviceVersion: "1.0.0"
  },
  // SDK 3.x processors take an options object, including their batch settings.
  spanProcessor: new BatchSpanProcessor({
    exporter: new OTLPTraceExporter({ url: "http://localhost:4318/v1/traces" }),
    maxQueueSize: 2048
  }),
  // Sampler and span limits are configured in code, not through OTEL_* variables.
  tracerConfig: {
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0.1) }),
    spanLimits: { attributeCountLimit: 64 }
  }
  // Add metricReader / logRecordProcessor to enable metrics / log export too.
}))

Layer.launch(Main.pipe(Layer.provide(OtelLayer))).pipe(
  NodeRuntime.runMain
)
```

> **Warning:** If using `@opentelemetry/auto-instrumentations-node`, register it *before* importing any modules to be patched. Node.js instrumentations hook module loading, so registration must come first in the entry point.

- **The bridge targets the OpenTelemetry JS SDK 3.x.** Its optional peers are `@opentelemetry/api` (1.10 or later) and `@opentelemetry/sdk-trace`, `resources`, `sdk-logs`, and `sdk-metrics` (all 3.x); `@opentelemetry/semantic-conventions` (1.33 or later, below 2) is a required peer. A package manager will not add them, or an exporter, for you — install the ones you import, and pick exporter releases built for SDK 3.x.
- **`NodeSdk` and `WebSdk` are subpath imports only.** The package root re-exports `OtelLogger`, `OtelMetrics`, `OtelTracer`, and `Resource`. A root import evaluates all four, so it fails at startup with `ERR_MODULE_NOT_FOUND` unless `@opentelemetry/api`, `sdk-logs`, `sdk-metrics`, `resources`, and `semantic-conventions` are installed — even though the code type-checks. Install them, or import only the module you use by path: `import * as OtelTracer from "@effect/opentelemetry/OtelTracer"`. The package requires Node.js 22.19.0 or later.
- **`tracerConfig` is `TracerProviderOptions` from `@opentelemetry/sdk-trace`** (minus `resource`), and `loggerProviderConfig` is `LoggerProviderOptions` from `@opentelemetry/sdk-logs`. `NodeSdk` no longer reads `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG`, or the `OTEL_SPAN_*` / `OTEL_ATTRIBUTE_*` limits, and `BatchSpanProcessor` no longer reads `OTEL_BSP_*`: pass sampler, span limits, and batch settings in code as above. `Resource` still reads `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`.
- **For a first look without a collector**, use `new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })` from `@opentelemetry/sdk-trace`; finished spans print to stdout. Any OpenTelemetry `SpanProcessor`, including a vendor's, fits the same `spanProcessor` slot.
- **Do not also install `OtlpTracer` for traces** once the bridge owns them (see [One export path per signal](#one-export-path-per-signal)); with the bridge, sampling belongs to the OpenTelemetry sampler.

> **Migration:** `@effect/opentelemetry` supports only OpenTelemetry JS SDK 3.x; stay on the previous minor of `@effect/opentelemetry` if you need SDK 2.x. Replace `@opentelemetry/sdk-trace-base`, `sdk-trace-node`, and `sdk-trace-web` with `@opentelemetry/sdk-trace` and import processors, exporters, and samplers from it; `new BatchSpanProcessor(exporter)` becomes `new BatchSpanProcessor({ exporter })` (likewise `SimpleSpanProcessor`); import `SeverityNumber` from `@opentelemetry/api` (`@opentelemetry/api-logs` is no longer a peer); move sampler and span-limit environment variables into `tracerConfig`.

> **Migration:** `import { NodeSdk } from "@effect/opentelemetry"` and `import { WebSdk } from "@effect/opentelemetry"` no longer compile; use `import * as NodeSdk from "@effect/opentelemetry/NodeSdk"` and `import * as WebSdk from "@effect/opentelemetry/WebSdk"`.

**Reach for it when** your platform team manages an OTel SDK setup, you need OTel-native auto-instrumentation (HTTP, gRPC, DB drivers), or integrating with a service that uses `@opentelemetry/sdk-node`.

## OtelWebSdk

`@effect/opentelemetry — import * as WebSdk from "@effect/opentelemetry/WebSdk"` — @effect/opentelemetry

Browser equivalent of `NodeSdk`. Structurally identical API — pass `spanProcessor`, `metricReader`, `logRecordProcessor` — with two differences: `resource` (with `serviceName`) is required, and the resource is not read from `OTEL_*` environment variables. Both build the same platform-neutral `TracerProvider` from `@opentelemetry/sdk-trace`, which resolves its browser or Node internals through the package's own conditional imports.

```ts
import * as WebSdk from "@effect/opentelemetry/WebSdk"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace"

const OtelLayer = WebSdk.layer(() => ({
  resource: { serviceName: "comp-planning-ui" },
  spanProcessor: new BatchSpanProcessor({
    exporter: new OTLPTraceExporter({ url: "/otlp/v1/traces" })
  })
}))
```

**Reach for it when** running Effect in a browser and bridging into an existing OTel web SDK setup.

## OtelTracer

`@effect/opentelemetry — import { OtelTracer } from "@effect/opentelemetry"` — @effect/opentelemetry

Effect↔OTel tracer bridge. `OtelTracer.layer` installs an Effect `Tracer` that creates `OtelSpan` instances backed by the active OTel `TracerProvider`. Exposes `OtelTracer`, `OtelTracerProvider`, `OtelTraceFlags`, `OtelTraceState` services, and `currentOtelSpan` to retrieve the live OTel span from fiber context. When an Effect span ends, the bridge sets `ERROR` only for a failure or defect; on success or interruption it leaves the status alone, so a status you set on the span from `currentOtelSpan` is what gets exported (otherwise `Unset`).

An Effect span with `sampled: false` (an unsampled parent, `Tracer.MinimumTraceLevel`, or an explicit option) is not handed to the SDK tracer at all: the bridge creates a non-recording span that keeps the parent's trace id (or a fresh one) and propagates with the sampled flag cleared, so `AlwaysOnSampler` cannot resurrect it and downstream services see a consistent decision.

**Reach for it when** composing Effect's span model with OTel-native span APIs (e.g. setting OTel-specific span status or accessing the raw OTel `Span` for a library that requires it).

## OtelMetrics

`@effect/opentelemetry — import { OtelMetrics } from "@effect/opentelemetry"` — @effect/opentelemetry

Bridges Effect's metric registry into an OTel `MetricReader`. `OtelMetrics.layer(evaluate, options?)` accepts a lazy factory returning a `MetricReader` or non-empty array of readers and registers a `MetricProducer` that converts Effect metric snapshots to OTel metric data on each collection cycle. Supports cumulative and delta temporality via the `temporality` option. The metric descriptors it produces carry no `type` or `advice` fields, because SDK 3.x removed them from the descriptor.

```ts
import { OtelMetrics } from "@effect/opentelemetry"
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus"

// Expose merit-cycle metrics via Prometheus scrape endpoint through OTel SDK.
const MetricsLayer = OtelMetrics.layer(() => new PrometheusExporter({ port: 9464 }))
```

**Reach for it when** you have an existing OTel metric reader (Prometheus, OTLP push) managed by your platform team and want Effect's built-in metrics to flow into it.

## OtelLogger

`@effect/opentelemetry — import { OtelLogger } from "@effect/opentelemetry"` — @effect/opentelemetry

An Effect `Logger` that forwards log records to an OTel `LoggerProvider`. `OtelLogger.layer({ mergeWithExisting })` installs it alongside or instead of the default logger. `OtelLogger.layerLoggerProvider(processor, config?)` builds and scopes the OTel `LoggerProvider` from one or more `LogRecordProcessor`s; `config` is `LoggerProviderOptions` from `@opentelemetry/sdk-logs` (minus `resource`) plus `shutdownTimeout`. Log severities use `SeverityNumber` from `@opentelemetry/api`.

Log records receive the current Effect span's OpenTelemetry span context, so the backend can link logs to their traces without copying trace ids into application annotations. This is correlation, not an audit-delivery guarantee.

**Reach for it when** Effect logs (including structured annotations) need to flow through an existing OTel logging pipeline, e.g. a `BatchLogRecordProcessor` shipping to a vendor.

## OtelResource

`@effect/opentelemetry — import { Resource } from "@effect/opentelemetry"` — @effect/opentelemetry

Provides the OTel `Resource` service used by all `@effect/opentelemetry` modules. `Resource.layer({ serviceName, serviceVersion, attributes })` builds from explicit config; `Resource.layerFromEnv(additionalAttributes?)` merges additional attributes with `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` (read with `Config.Record`, so a structured config value works too; keys and values are percent-decoded, and a variable with invalid encoding is discarded with a warning); `Resource.layerEmpty` provides a minimal no-attribute resource. `NodeSdk.layer` and `WebSdk.layer` manage this automatically — only needed directly when composing individual OTel bridge layers.

```ts
import { OtelTracer, Resource } from "@effect/opentelemetry"
import { Layer } from "effect"

// Manually compose: Resource (from env) → TracerProvider → Effect Tracer.
// Resource.layerFromEnv merges OTEL_SERVICE_NAME/OTEL_RESOURCE_ATTRIBUTES env vars
// with any additional attributes passed as a plain Record<string, unknown>.
const CustomTracingLayer = OtelTracer.layer.pipe(
  Layer.provide(OtelTracer.layerGlobalProvider),
  Layer.provide(Resource.layerFromEnv({
    "service.name": "comp-service",
    "service.version": "1.0.0"
  }))
)
```

**Reach for it when** composing individual `@effect/opentelemetry` bridge layers manually rather than using `NodeSdk` / `WebSdk`.
