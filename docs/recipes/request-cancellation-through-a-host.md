# Recipe: Request Cancellation Through a Host

When a framework that is not Effect owns the request — Express, Hono, a queue SDK, a plugin API — a client disconnect has to travel **two hops** before any work actually stops: from the host's `AbortSignal` into the Effect fiber, and from that fiber into the Promise-based SDK call at the bottom. This recipe wires both hops through one `ManagedRuntime` and proves each one in its output.

## Contract

- **Classification:** Runnable example; complete `request-cancellation.ts`. No network, no timers longer than 25 ms.
- **Install:** `pnpm add effect@4.2.1`
- **Run:** Node 26+: `node request-cancellation.ts`
- **Before the bridge:** `compBand(employeeId)` is `Effect<string, HrisUnavailable, HrisDirectory>`.
- **At the bridge:** `runtime.runPromiseExit(effect, { signal })` is `Promise<Exit<string, HrisUnavailable>>`. Failures, defects, and interruption arrive as data. This simulation has only one cancellation source, and the mock permit and SDK only log their release.
- **Hop one (host → fiber):** the `signal` run option interrupts the fiber when the host aborts. The asynchronous runners on `ManagedRuntime` and `Effect` accept it; `runSync` and `runSyncExit` do not accept run options.
- **Hop two (fiber → SDK):** `Effect.tryPromise` hands its callback an `AbortSignal` that Effect aborts when the fiber is interrupted. It is a *different* signal from the host's; pass it to the SDK.
- **Required Layers:** `HrisDirectory.layer`, captured once by the `ManagedRuntime`.
- **Lifetime and interruption:** the Layer is acquired on the first request and released by `runtime.dispose()`. The request-scoped permit is released on every exit path, and its finalizer sees the interrupt-only `Exit`. An aborted request leaves the runtime fully usable.

**Expected output (exact):**

```text
layer: HRIS directory acquired
  effect: rate-limit permit taken
  sdk: lookup emp-1042 in flight
host: client disconnected, aborting request 1
  sdk: lookup emp-1042 aborted, socket freed
  effect: rate-limit permit returned (interrupted)
host: request 1 -> 499 client closed request
  effect: rate-limit permit taken
  sdk: lookup emp-2077 in flight
  effect: rate-limit permit returned (success)
host: request 2 -> 200 emp-2077 is in band L5
layer: HRIS directory released
host: runtime disposed
```

## Complete file

**Runnable example.**

<!-- effect-example id=request-cancellation-host check=run runtime=request-cancellation-host -->
```ts
import { Cause, Context, Data, Effect, Exit, Layer, ManagedRuntime } from "effect"

// --- A Promise SDK the application does not own (stands in for fetch or a driver).
// It honors an AbortSignal. `nextLookupInFlight` is a demo latch: it lets the simulated
// client disconnect at a known point instead of after a sleep.
let markInFlight: () => void = () => {}
const nextLookupInFlight = (): Promise<void> =>
  new Promise((resolve) => {
    markInFlight = resolve
  })

const hrisSdk = {
  lookupBand: (employeeId: string, signal: AbortSignal): Promise<string> =>
    new Promise((resolve, reject) => {
      console.log(`  sdk: lookup ${employeeId} in flight`)
      const timer = setTimeout(() => resolve(`${employeeId} is in band L5`), 25)
      signal.addEventListener("abort", () => {
        clearTimeout(timer)
        console.log(`  sdk: lookup ${employeeId} aborted, socket freed`)
        reject(new Error("aborted"))
      }, { once: true })
      markInFlight()
    })
}

// --- The Effect application.
class HrisUnavailable extends Data.TaggedError("HrisUnavailable")<{
  readonly cause: unknown
}> {}

class HrisDirectory extends Context.Service<HrisDirectory, {
  readonly band: (employeeId: string) => Effect.Effect<string, HrisUnavailable>
}>()("app/HrisDirectory") {
  static layer = Layer.effect(
    HrisDirectory,
    Effect.gen(function*() {
      yield* Effect.acquireRelease(
        Effect.sync(() => console.log("layer: HRIS directory acquired")),
        () => Effect.sync(() => console.log("layer: HRIS directory released"))
      )
      return {
        band: (employeeId) =>
          Effect.tryPromise({
            // Hop two: Effect aborts THIS signal when the calling fiber is interrupted.
            try: (signal) => hrisSdk.lookupBand(employeeId, signal),
            catch: (cause) => new HrisUnavailable({ cause })
          })
      }
    })
  )
}

const outcome = (exit: Exit.Exit<unknown, unknown>): string =>
  Exit.isSuccess(exit) ? "success" : Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failure"

const compBand = Effect.fn("compBand")(function*(employeeId: string) {
  const hris = yield* HrisDirectory
  // A request-scoped resource: it must be returned however the request ends.
  yield* Effect.acquireRelease(
    Effect.sync(() => console.log("  effect: rate-limit permit taken")),
    (_, exit) => Effect.sync(() => console.log(`  effect: rate-limit permit returned (${outcome(exit)})`))
  )
  return yield* hris.band(employeeId)
}, Effect.scoped)

// --- The host: plain Promise code, standing in for an HTTP framework.
const runtime = ManagedRuntime.make(HrisDirectory.layer)

interface HostResponse {
  readonly status: number
  readonly body: string
}

const handle = async (employeeId: string, requestSignal: AbortSignal): Promise<HostResponse> => {
  // Hop one: the host's signal interrupts the fiber that runs this request.
  const exit = await runtime.runPromiseExit(compBand(employeeId), { signal: requestSignal })
  if (Exit.isSuccess(exit)) return { status: 200, body: exit.value }
  if (Cause.hasInterruptsOnly(exit.cause)) return { status: 499, body: "client closed request" }
  return { status: 503, body: "HRIS unavailable" }
}

// Request 1: the client disconnects while the HRIS call is in flight.
const first = new AbortController()
const lookupInFlight = nextLookupInFlight()
const firstResponse = handle("emp-1042", first.signal)
await lookupInFlight
console.log("host: client disconnected, aborting request 1")
first.abort()
const one = await firstResponse
console.log(`host: request 1 -> ${one.status} ${one.body}`)

// Request 2: same runtime, nobody aborts.
const two = await handle("emp-2077", new AbortController().signal)
console.log(`host: request 2 -> ${two.status} ${two.body}`)

await runtime.dispose()
console.log("host: runtime disposed")
```

## Why it is shaped this way

**Cancellation is only as good as its weakest hop.** The host knows the client left; the SDK owns the I/O. Here the SDK's abort listener clears the timer synchronously, so the abort line appears before the permit is returned. With a real SDK that line may mean only “cancellation requested”. If the permit bounds real upstream concurrency, wait for cancellation acknowledgement before releasing it.

**Interruption does not identify its source.** `Cause.hasInterruptsOnly` rejects mixed causes such as interruption plus a cleanup defect. It does not distinguish a disconnect from a deadline or runtime shutdown. The demo uses `499` as an internal convention for the simulated disconnect, not a response the departed client receives. Its catch-all `503` is deliberately coarse. In a real host, correlate cancellation with the signal, map only expected failures to service errors, and report mixed causes and defects separately. See the [production-shaped bridge](./managed-runtime-integration#a-production-shaped-bridge).

**One runtime, many requests.** The Layer line prints once and the second request succeeds after the first was interrupted. Interrupting a request fiber closes that request's scope only; the runtime's scope, and everything the Layer acquired, is untouched until `dispose()`.

### The two broken versions

Both come from editing one line of the file above and running it against the complete file's harness:

| Dropped hop | Edit | What request 1 prints instead | What it costs |
| --- | --- | --- | --- |
| Hop one | `runtime.runPromiseExit(compBand(employeeId))` | No `sdk: … aborted` line; `permit returned (success)`; `request 1 -> 200` | The full HRIS call, the permit, and a response body are spent on a client that is gone. |
| Hop two | `try: () => hrisSdk.lookupBand(employeeId, someOtherSignal)` | `permit returned (interrupted)` and `499`, but no `sdk: … aborted` line — the lookup keeps running and settles later with nobody listening | Effect looks cancelled while the socket, pool slot, or upstream rate-limit budget stays occupied. This is the version that survives code review. |

`Effect.tryPromise` and `Effect.promise` create an `AbortController` only when the JavaScript callback's **`length` is nonzero**. Write `(signal) => …`. A defaulted first argument or rest-only callback has length zero, just like `() => fetch(url)`. Without forwarding cancellation, the fiber can stop waiting while the Promise continues in the background.

```ts
import { Effect } from "effect"

declare const lookupBand: (employeeId: string, signal?: AbortSignal) => Promise<string>

// Interruptible all the way down: the SDK sees the abort.
const forwarded = Effect.tryPromise((signal) => lookupBand("emp-1042", signal))

// Interruptible only on the Effect side: the lookup is orphaned, not cancelled.
const orphaned = Effect.tryPromise(() => lookupBand("emp-1042"))
```

The constructor-level mechanics (`Effect.callback`, `Effect.promise`, the run options) are defined in [Core Runtime & Execution](../foundations/core-runtime-execution#effect); this recipe is only the seam.

## Variations

- **The host has no `AbortSignal`.** Node's `http.ServerResponse` (and therefore Express) emits `close` instead. Create one `AbortController` per request, abort it from that listener when `response.writableEnded` is still `false`, and pass `controller.signal` as the run option — the same test Effect's own Node server uses. A host deadline is one more abort source: combine them with `AbortSignal.any([...])`, or keep the deadline inside the Effect with `Effect.timeout` so `TestClock` can drive it.
- **An already-aborted request.** Check `signal.aborted` before calling the runtime. The runner evaluates the fiber first and only checks the signal if the fiber is still running. Synchronous work may already have committed a change or even completed successfully.
- **The SDK's cancel is itself asynchronous.** Use `Effect.callback` and return a cleanup Effect that waits for the driver's acknowledgement. Interruption awaits that cleanup; `Effect.tryPromise` only sends abort. Neither can reverse a write the server already committed.
- **The host wants a rejection, not an `Exit`.** `runPromise` rejects with a squashed value, which need not be an `Error`. If cancellation and faults require different handling, use `runPromiseExit`, classify the cause first, then reject as required by the host. A signal can fire at the same time as a real fault.
- **An Effect-native server needs only hop two.** `NodeHttpServer` interrupts the request fiber when the client closes the connection, and `HttpEffect.toWebHandler` listens to `request.signal`. The interrupt lands only in interruptible code: `HttpRouter` routes and `HttpApi` handlers are interruptible by default, but an app handed directly to `HttpServer.serve` or `toWebHandler` runs uninterruptibly until it has a response, so wrap it in `Effect.interruptible`. This recipe is for hosts that Effect does not own; see [HTTP Server](../interfaces/http-server#httpeffect).
- **Testing the seam.** Three assertions reject the three common mistakes: count Layer acquisitions across many requests (must be 1 — not a runtime per request); count releases after calling `dispose()` twice (must be 1 — disposal happened, and is idempotent); and for cancellation, abort on an "in flight" latch and await a cleanup gate, as the file above does, instead of sleeping after the abort.
- **Shutting the host down.** `runtime.dispose()` interrupts managed request fibers and awaits their cleanup before releasing Layer resources. Stop admitting requests and drain first: [Recipe: ManagedRuntime at an Imperative Boundary](./managed-runtime-integration) has the protocol and [Owning Lifetimes](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown) explains why.
