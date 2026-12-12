# Recipe: Production Observability

Instrument business work once with structured logs, metrics, and spans; select a local JSON logger or the OTLP exporter at the Layer boundary.

## Contract

- **Classification:** Runnable example; complete `observability.ts`.
- **Install:** `pnpm add effect@4.2.1`
- **Run locally:** Node 26+: `OTEL_EXPORTER_OTLP_ENDPOINT= node observability.ts`
- **Run with an OTLP collector:** `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 node observability.ts`
- **Expected local output:** one JSON log event with `"message":"order accepted"` and `"annotations":{"service":"orders","orderId":"ord-42"}`, followed by `{"orderId":"ord-42","status":"accepted"}`. Timestamp and fiber id vary. `spans` is empty: that field holds log timings, not trace ids.
- **Program type:** after the observability Layer is supplied, `Effect<OrderResult, Config.ConfigError, never>`; configuration-provider or string-decoding failures remain typed startup failures. This example does not validate URL syntax.
- **Required Layers:** both branches enable runtime metrics. Local mode replaces the default text logger with `Logger.consoleJson` and retains `Logger.tracerLogger`. OTLP mode keeps the defaults and adds all three exporters plus `FetchHttpClient.layer`; it does not install the JSON console logger.
- **Lifetime and interruption:** on Effect exit, each exporter waits up to `shutdownTimeout` (default 3 seconds) for its final drain. That bounds the wait, not delivery or process exit. `Effect.runPromise` does **not** install signal handlers. For a long-running Node service, use a [signal-aware entrypoint](graceful-entrypoint-and-shutdown) so shutdown can interrupt the fiber and run finalizers.
- **Local collector:** the official [Tracing guide](https://effect.website/docs/v4/observability/tracing) shows a single-container Grafana stack that accepts OTLP on port 4318 and how to find the trace in it. Where that guide and the edition's tagged source disagree, this recipe and the source win.

## Complete file

**Runnable example.**

<!-- effect-example id=production-observability check=run runtime=production-observability -->
```ts
import { Config, Effect, Layer, Logger, Metric } from "effect"
import { FetchHttpClient } from "effect/http"
import { Otlp } from "effect/observability"

interface OrderResult {
  readonly orderId: string
  readonly status: "accepted"
}

const acceptedOrders = Metric.counter("orders_accepted_total", {
  description: "Accepted orders",
  incremental: true
})

const acceptOrder = (orderId: string): Effect.Effect<OrderResult> =>
  Effect.gen(function*() {
    yield* Metric.update(acceptedOrders, 1)
    yield* Effect.logInfo("order accepted")
    return { orderId, status: "accepted" as const }
  }).pipe(
    Effect.withSpan("orders.accept", {
      kind: "server",
      attributes: { "order.id": orderId }
    }),
    Effect.annotateLogs({ service: "orders", orderId })
  )

const Observability = Layer.unwrap(
  Effect.gen(function*() {
    const endpoint = yield* Config.String("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(
      Config.withDefault("")
    )

    if (endpoint === "") {
      // Logger.layer replaces the default logger set, so re-add tracerLogger:
      // it is what turns each log call into an event on the active span.
      return Logger.layer([Logger.consoleJson, Logger.tracerLogger])
    }

    return Otlp.layerJson({
      baseUrl: endpoint,
      resource: {
        serviceName: "orders",
        serviceVersion: "1.0.0",
        attributes: { "deployment.environment": "production" }
      },
      loggerExportInterval: "1 second",
      metricsExportInterval: "10 seconds",
      tracerExportInterval: "1 second",
      // Upper bound for the flush on shutdown, per exporter.
      shutdownTimeout: "3 seconds"
    }).pipe(Layer.provide(FetchHttpClient.layer))
  })
)

const RuntimeLayer = Layer.merge(
  Observability,
  Metric.enableRuntimeMetricsLayer
)

const main: Effect.Effect<OrderResult, Config.ConfigError> = acceptOrder("ord-42").pipe(
  Effect.provide(RuntimeLayer)
)

console.log(JSON.stringify(await Effect.runPromise(main)))
```

## Why these primitives?

The log call, span, and counter stay in `acceptOrder`. The Layer decides where those signals go. `Otlp.layerJson` handles batching, HTTP export, retries, and shutdown without an OpenTelemetry SDK. If your platform needs SDK processors or vendor instrumentation, use the [NodeSdk bridge](../operations/telemetry-export#otelnodesdk) instead.

With a collector, check for a single `orders.accept` span with a log event, a separate log record with the same trace and span ids, and a counter `orders_accepted_total` with value `1` in a fresh process. The final drain can send these even when the program ends before the first export interval. Seeing the console line alone proves none of this.

- **The span name is the operation, the order id is an attribute.** `orders.accept` stays one operation in every backend view. Look for `order.id` on the span and `orderId` in the log annotations. The counter has no order label: each distinct value would add another time series (see [Cardinality](../operations/observability#cardinality-names-and-attribute-sets-are-bounded)).
- **`Logger.layer([...])` replaces the active logger set**, which by default is `Logger.defaultLogger` plus `Logger.tracerLogger`. Listing only `Logger.consoleJson` would silently stop log calls from becoming span events; the local branch therefore lists `tracerLogger` again. The OTLP branch needs no such care because `Otlp.layerJson` adds its logger with `loggerMergeWithExisting: true` by default, which is also why the default text logger keeps printing there.
- **One Layer owns export.** After a send fails despite any retries, that exporter drops its queue and disables itself for 60 seconds. The order result is not a receipt from the collector. Never use telemetry as the audit trail or a readiness signal.
- **A nonempty endpoint enables all three signals here.** The recipe passes it directly to `Otlp.layerJson`; `OTEL_SDK_DISABLED` and the `OTEL_*_EXPORTER` switches do not control that branch. To honor them, use [`Otlp.layerFromConfig()`](../operations/telemetry-export#otlp) with a serializer, a service name, and an explicit `otlp` selection for each wanted signal. Both OTLP APIs read resource configuration; malformed `OTEL_RESOURCE_ATTRIBUTES` can cause a startup defect.

## Before production

- Every metric attribute has a bounded vocabulary and a series ceiling; ids, raw paths, and error text live on spans and logs only.
- Every logged or exported field is on an allow-list; secrets travel as `Redacted` and are never unwrapped into telemetry (see [Privacy](../operations/observability#privacy-allow-list-fields-before-they-are-buffered)).
- Each signal has exactly one export path — no SDK bridge and direct OTLP for the same signal (see [One export path per signal](../operations/telemetry-export#one-export-path-per-signal)).
- The observability Layer is *provided to* the application Layer, not merged beside it, so eager fibers and finalizers log through it (see [Layer order and shutdown](../operations/telemetry-export#layer-order-and-shutdown)).
- Sampling has a named owner, and SLIs come from metrics rather than sampled spans.
- The collector is not part of any readiness check, and the process exits within its termination grace period with the collector down.
- A test asserts on recorded log fields, span structure, and `Metric.value` — see [Verifying telemetry](../operations/telemetry-export#verifying-telemetry).

## Common wrong alternative

Do not scatter vendor SDK calls, `console.log`, `Date.now`, or exporter construction through service methods. Do not create an OTLP Layer per request. Provide one observability graph at the application root, use `Effect.withSpan`/`Effect.fn`, structured log annotations, and Metric operations inside the program, and let the owning Scope flush and close exporters.
