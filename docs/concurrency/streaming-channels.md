# Streaming & Channels

Use `Stream` to produce and transform a sequence, `Sink` to package a reusable consumer, and `Channel` when you need to control the input, output, failure and completion protocols separately. For a one-off consumer, start with a `Stream.run*` function.

> **Official examples:** Effect's release-matched [`ai-docs` Stream examples](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/03_stream) cover creation, transformation, consumption, and NDJSON encoding.
>
> **Official guides:** [Introduction to Streams](https://effect.website/docs/v4/stream/introduction), [Sink introduction](https://effect.website/docs/v4/sink/introduction); section-specific guides are linked where they apply. These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

![Diagram: pull sources produce on demand; push sources feed a buffer with a capacity and overflow strategy; operators sit between sources and the sink](/diagrams/stream-backpressure.svg)

_A consumer drives demand, but a pull can deliver a whole chunk. A push source needs a buffer between itself and that demand, with an explicit capacity and overflow strategy._

## Stream

`effect/Stream` — stable

`Stream<A, E, R>` is a lazy, possibly infinite sequence of `A`s that can fail with `E` and needs services `R`. A pull yields a **chunk** (`NonEmptyReadonlyArray<A>`), fails, or signals normal completion. `map` sees one **element** at a time; `mapArray` sees the whole chunk. `Stream.chunks` exposes those arrays as elements for inspection. For `Stream<Uint8Array>`, a pull can therefore deliver **several** byte arrays. Back-pressure limits how far cooperative producers run ahead, not how large each pull is.

### 1. Creating streams

| Source type | Constructor |
|---|---|
| In-memory data | `fromIterable` / `fromArray` / `make`; `fromArrays` emits one chunk per non-empty array |
| One effect, one constant, one failure | `fromEffect` / `succeed` / `fail` (also `failCause`, `die`, `empty`, `never`) |
| Effect that returns a collection | `fromIterableEffect` — "call the repository, then stream the rows" |
| Effect that returns a stream | `unwrap` — also the way to [own a resource](#6-owning-resources-inside-a-stream) |
| Repeat one effect, or a whole stream | `fromEffectRepeat` / `forever` / `repeat(schedule)` |
| Effectful, scheduled polling | `fromEffectSchedule` |
| Cursor-based API pagination | `paginate` |
| Async iterator | `fromAsyncIterable` |
| DOM event / callback | `fromEventListener` / `callback` |
| Concurrency primitives | `fromQueue` / `fromPubSub` (subscribe on run) / `fromSubscription` (already subscribed) |
| Web `ReadableStream` | `fromReadableStream` |
| Node.js `Readable` | `NodeStream.fromReadable` from `@effect/platform-node` |
| Schedule outputs | `fromSchedule` |
| Manual seed-and-step | `unfold` |
| Counters / timers | `range` / `iterate` / `tick` |

**Async iterator cancellation has a host boundary.** `fromAsyncIterable` calls the iterator's `return()` on early scope closure. If `next()` is still pending, it does not await that return: an async generator's own `finally` may not run until the pending pull settles. `Stream.timeout` / `timeoutOrElse` can therefore finish without hanging on an unresolved pull, but cannot force an arbitrary JavaScript Promise to settle. Make the iterator's underlying I/O independently abortable when cleanup must be prompt.

```ts
import { Array, Cause, Clock, Effect, Option, Queue, Schedule, Schema, Stream } from "effect"

// In-memory headcount snapshot — the simplest constructor.
const levels = Stream.fromIterable<string>(["IC3", "IC4", "IC5", "M1", "M2"])
const bandLiterals = Stream.make("IC3", "IC4", "IC5") // Stream<"IC3" | "IC4" | "IC5">

// Poll the HRIS health endpoint on a schedule.
// (v4 name: fromEffectSchedule, NOT repeatEffectWith.)
const hrisHeartbeat = Stream.fromEffectSchedule(
  Clock.currentTimeMillis.pipe(
    Effect.map((ts) => ({ status: "ok", ts }))
  ),
  Schedule.spaced("30 seconds")
)

// Walk the HRIS's cursor-paginated /employees endpoint.
// paginate(initialCursor, f) where f returns [thisPage, Option<nextCursor>].
const allEmployees = Stream.paginate(
  0, // start at page 0
  Effect.fn(function*(page: number) {
    yield* Effect.sleep("50 millis") // simulate network round-trip
    const rows = Array.range(0, 99).map((i) => ({
      id: `emp_${page * 100 + i}`,
      name: `Employee ${page * 100 + i}`,
      level: "IC4"
    }))
    const next = page < 10 ? Option.some(page + 1) : Option.none()
    return [rows, next] as const
  })
)

// Any callback/event API: the Queue is the whole protocol — offer values,
// end it to finish, fail it to fail the stream.
class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {
  cause: Schema.Defect()
}) {}

const PayrollEvent = Schema.Struct({ runId: Schema.String, status: Schema.String })
const decodePayrollEvent = Schema.decodeUnknownOption(Schema.fromJsonString(PayrollEvent))

// Bridge a WebSocket that streams live payroll-run events into a typed Stream.
const payrollEvents = Stream.callback<typeof PayrollEvent.Type, HrisUnavailable>(
  Effect.fn(function*(queue) {
    const ws = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocket("wss://hris.example.com/payroll-events")),
      (socket) => Effect.sync(() => socket.close())
    )
    const onMessage = (e: MessageEvent) => {
      // This dashboard ignores malformed events as well as tolerating eviction.
      const event = decodePayrollEvent(e.data)
      // A listener cannot wait, so it cannot use the suspending Queue.offer.
      if (Option.isSome(event)) Queue.offerUnsafe(queue, event.value)
    }
    const onClose = () => Queue.endUnsafe(queue) // buffered events drain, then the stream ends
    const onError = (cause: Event) =>
      Queue.failCauseUnsafe(queue, Cause.fail(new HrisUnavailable({ cause })))
    // The callback effect runs in the stream's scope: this release runs when the
    // consumer finishes, fails, stops early, or is interrupted.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        ws.addEventListener("message", onMessage)
        ws.addEventListener("close", onClose)
        ws.addEventListener("error", onError)
      }),
      () =>
        Effect.sync(() => {
          ws.removeEventListener("message", onMessage)
          ws.removeEventListener("close", onClose)
          ws.removeEventListener("error", onError)
        })
    )
  }),
  // Lossy dashboard only: keep the newest 256 events across all runs.
  // A run's last update can be evicted too; refresh from a snapshot if needed.
  { bufferSize: 256, strategy: "sliding" }
)
```

> **Warning:** `Stream.callback` (and `Stream.fromEventListener`, which is built on it) buffers **without bound** unless you pass `bufferSize`: a fast emitter plus a slow consumer grows the heap silently. The strategy defaults to `"suspend"`, but suspension only helps a producer that can `yield* Queue.offer(...)`. A synchronous listener calls `Queue.offerUnsafe`, which never waits and returns a `boolean` instead.

| `strategy` | `offerUnsafe` on a full, open buffer of positive capacity | What is lost |
|---|---|---|
| `"suspend"` (default) | returns `false`; the value is not enqueued | the **newest** value — silently, unless the listener checks the `boolean` |
| `"dropping"` | returns `false`; the value is not enqueued | the newest value — the stated policy |
| `"sliding"` | returns `true`; evicts the oldest buffered value | the **oldest** value |

Counting `false` detects rejected offers, **not** sliding evictions. For lossless delivery, pause the source or have the producer await `Queue.offer` on a bounded queue. Forking a new waiting fiber per event simply moves the backlog. `fromEventListener` accepts `bufferSize` but no strategy, so a full buffer drops new events; `{ once: true }` ends the stream after the first event. See [Concurrency & Coordination](./concurrency-coordination#queue).

**`unfold` vs `paginate`.** The `unfold` step is always effectful and returns `[element, nextState]`, or `undefined` to stop — exactly one element per step. `paginate` returns a whole page plus `Option<nextState>` and still emits the last page when the next state is `None`, which is why it fits page-shaped APIs. There is no `unfoldEffect` or `paginateEffect`.

**Ending a repeated effect.** `Stream.fromEffectRepeat(effect)` re-runs an effect forever, one element per run. Fail it with `Cause.done()` to end the stream *normally* — the way to drain an imperative iterator or cursor without carrying `unfold` state (see [Pull](../foundations/fibers-scopes-runtimes#pull) for the `Done` signal).

```ts
import { Cause, Effect, Stream } from "effect"

// Single-use iterator with no cleanup needs: one next() per pull.
const drainIterator = <A>(iterator: Iterator<A>): Stream.Stream<A> =>
  Stream.fromEffectRepeat(
    Effect.suspend(() => {
      const next = iterator.next()
      return next.done ? Cause.done() : Effect.succeed(next.value)
    })
  )
```

Official guide: [Creating Streams](https://effect.website/docs/v4/stream/creating) (its callback example passes no buffer options, and its "void" heading is not an API — use `Stream.succeed(undefined)`).

### 2. Transforming streams

| Need | Operators | Semantics that decide the choice |
|---|---|---|
| Per element, pure | `map` / `as` / `filter` / `filterMap` | `as(value)` replaces every element with a constant. `filterMap` takes a `Filter` (returns a `Result`), not an `Option`-returning function. |
| Per element, effectful | `mapEffect` / `tap` | `mapEffect` accepts `{ concurrency, unordered }`; ordered output is the default. |
| Per chunk | `mapArray` / `mapArrayEffect` | Transform a non-empty input array into a non-empty output array. For explicit batch sizes, `rechunk` first. |
| Fan out per element | `flatMap` / `switchMap` / `flattenIterable` | `flatMap` consumes inner streams sequentially by default. `switchMap` interrupts the previous inner stream by default; with concurrency `n`, a new stream replaces the oldest active one when all slots are taken. `flattenIterable` flattens groups back into elements. |
| Carry state | `scan` / `mapAccum` (`scanEffect`, `mapAccumEffect`) | `scan(() => initial, f)` emits the seed even for empty input, then each new state. `mapAccum(() => initial, (state, a) => [next, outputs])` emits zero or more values per input; `{ onHalt }` can emit pending state on upstream completion **or failure**. Bound the state and the outputs per chunk. |
| Limit output | `take` / `takeWhile` / `takeUntil` / `takeRight` / `haltWhen` / `interruptWhen` | `takeWhile` excludes the first element that fails the predicate. `takeUntil` includes the match unless `{ excludeLast: true }`. `takeRight(n)` needs the end, so buffers the last `n` and never emits on an infinite source. `haltWhen(effect)` stops before the next pull; `interruptWhen(effect)` also interrupts a pending pull. |
| Batch | `grouped(n)` / `groupedWithin(n, duration)` / `rechunk(n)` | `rechunk` resizes internal chunks; `grouped` makes each resized chunk an element. Both emit a partial chunk at the end **and before propagating an upstream failure**. `groupedWithin` flushes on size, elapsed time or normal completion, not on failure. |
| Rate control | `throttle` / `debounce(duration)` / `schedule(schedule)` | `throttle` charges `cost(chunk)` per **chunk**. `"shape"` (default) delays; `"enforce"` drops the whole over-budget chunk. The bucket starts with `units` and can refill to `units + burst`. `debounce` emits the latest value after a quiet period or on completion. `schedule` steps a `Schedule` per element. |
| Keyed sub-streams | `groupByKey(f)` / `groupBy` | Emit `[key, Stream]` pairs. Each key owns a queue (`bufferSize`, default 4096 elements). `idleTimeToLive` retires idle groups, not groups with pending offers. An early-stopping consumer shuts down its queue. Upstream failure ends open groups and fails the outer stream. |
| Dedupe | `changes` | Drops consecutive elements that are `Equal.equals`. |
| Runs of equal keys | `groupAdjacentBy(f)` | Emits `[key, NonEmptyArray]` per consecutive run using `Equal.equals`. A later run with the same key is separate. The open run can grow without bound; it is emitted before an upstream error. |
| Text framing | `decodeText` / `splitLines` / `encodeText` | `decodeText` decodes incrementally, so a multi-byte character may straddle chunks; on normal completion an incomplete trailing character becomes U+FFFD (`Channel.decodeText(encoding, { fatal: true })` turns it into a defect instead). `splitLines` accepts `\n`, `\r\n`, and a lone `\r`, and carries an incomplete line to the next pull. |
| Shape the output | `drain` / `intersperse` | `drain` keeps a stream's effects but emits nothing, so it can be `merge`d in as a background side-stream. `intersperse` inserts a separator between elements. |

```ts
import { Effect, Stream } from "effect"

interface Employee {
  readonly id: string
  readonly level: string
  readonly baseSalary: number
  readonly active: boolean
}

interface CompBand {
  readonly level: string
  readonly min: number
  readonly mid: number
  readonly max: number
}

declare const lookupCompBand: (level: string) => Effect.Effect<CompBand>

// Pace requests BEFORE starting the lookup, then batch the enriched rows.
const payrollBatch = (employees: Stream.Stream<Employee>) =>
  employees.pipe(
    Stream.filter((e) => e.active),
    Stream.rechunk(1), // one employee per token, not one whole source chunk
    Stream.throttle({
      cost: () => 1,
      units: 100, // initial burst of 100, then refill at 100 per second
      duration: "1 second",
      strategy: "shape"
    }),
    Stream.mapEffect(
      Effect.fn("enrichWithBand")(function*(e) {
        const band = yield* lookupCompBand(e.level)
        const inBand = e.baseSalary >= band.min && e.baseSalary <= band.max
        return { ...e, band, flagged: !inBand }
      }),
      { concurrency: 8 }
    ),
    // batch into arrays of up to 200 for a bulk DB upsert
    Stream.grouped(200)
  )
```

> **Tip:** `mapEffect`, `flatMap`, and `mergeAll` all accept numeric or `"unbounded"` concurrency, but only `mapEffect` has `unordered`. Concurrent `flatMap` and `mergeAll` interleave **chunks** from their inner streams; `bufferSize` controls the output queue, not ordering. Closing the run interrupts in-flight fibers. Neither interruption nor `switchMap` retracts already emitted values or committed writes.

**Ordered does not mean serialized.** Ordered `mapEffect` with `concurrency: 8` can run up to eight effects at once and only *emits* in input order. A slow head element holds back finished successors. Choose `unordered: true` when downstream does not care; use sequential execution when writes themselves must be ordered.

**Drain live groups concurrently.** With two long-lived keys, a sequential `flatMap` can wait for the first group to end while the second queue fills and blocks the source. Allow a consumer per active key and bound the key space itself. A finite concurrency limit below the number of active groups can stall the same way.

**Batch by size or time on live sources.** A partial `grouped(n)` batch can wait indefinitely. `groupedWithin(n, duration)` uses `aggregateWithin(Sink.take(n), Schedule.spaced(duration))`: the clock starts with a batch's first input, not while idle between batches. For a custom `Sink` and schedule use `Stream.aggregateWithin`; an exhausted schedule can still drain already-pulled leftovers without further upstream reads.

```ts
import { Stream } from "effect"

declare const auditEvents: Stream.Stream<{ readonly id: string }>

// Flush at 200 events or after 2 seconds of accumulation, whichever is first.
const auditBatches = auditEvents.pipe(Stream.groupedWithin(200, "2 seconds"))
```

Official guide: [Stream operations](https://effect.website/docs/v4/stream/operations). For `mergeWith`-style logic use `Stream.merge` over mapped inputs. For switching use `Stream.switchMap`, not a `switch` option on `Stream.flatMap`.

### 3. Running streams

| Runner | Behavior |
|---|---|
| `runCollect` | Gathers all elements into an array (bounded streams only). |
| `runDrain` | Executes for effects, discards output. |
| `runForEach` | Runs an effect per element. `runForEachArray` runs it once per pulled chunk. |
| `runForEachWhile` | Runs an `Effect<boolean>` per element and stops on the first `false`. For an early-exit fold use `Stream.run(Sink.reduceWhile(...))` or `Stream.run(Sink.fold(...))`. |
| `runFold` | Reduces to one value; the initial state is a thunk. `runFoldEffect` for an effectful step. |
| `runHead` / `runLast` / `runCount` / `runSum` | Head and last return an `Option` (`None` for empty input). Only `runHead` stops early. |
| `mkString` / `mkUint8Array` / `mkArrayBuffer` | Concatenate a text or byte stream into one value — a full materialization, like `runCollect`. |
| `run(sink)` | Hands the stream to an arbitrary `Sink`. |

```ts
import { Effect, Sink, Stream } from "effect"

interface RaiseRecommendation {
  readonly employeeId: string
  readonly newSalary: number
  readonly approved: boolean
}

declare const recommendations: Stream.Stream<RaiseRecommendation> // small, replayable snapshot

// Four independent runs, not four views of one pass.
const program = Effect.gen(function*() {
  // collect — bounded only; use for small review batches
  const allRaises = yield* Stream.runCollect(recommendations)

  // drain — run for side effects, discard output
  yield* recommendations.pipe(
    Stream.tap((r) => Effect.logInfo(`processing raise for ${r.employeeId}`)),
    Stream.runDrain
  )

  // Fold approved new salaries, not the difference from previous salaries.
  const totalNewSalary = yield* recommendations.pipe(
    Stream.filter((r) => r.approved),
    Stream.runFold(() => 0, (acc, r) => acc + r.newSalary)
  )

  // run into a Sink — the general escape hatch
  const approvedCount = yield* recommendations.pipe(
    Stream.filter((r) => r.approved),
    Stream.run(Sink.count)
  )

  return { totalRaises: allRaises.length, totalNewSalary, approvedCount }
})
```

**Limit demand, not the result.** On a six-row cursor that reads one row per pull, `take(2)` before `runCollect` performs 2 reads. Collecting and then calling `slice(0, 2)` performs all 7 (six rows plus the read that discovers the end), and would never finish on an infinite stream. The cursor closes once either way, so test the read count too.

```ts
import { Effect, Stream } from "effect"

declare const employeeIds: Stream.Stream<string> // live HRIS feed: never ends on its own
declare const loadProfile: (id: string) => Effect.Effect<{ readonly id: string }>

// Demand-limited: ten ids pass `take`, so exactly ten profiles are loaded.
const firstTen = employeeIds.pipe(
  Stream.take(10),
  Stream.mapEffect(loadProfile, { concurrency: 4 }),
  Stream.runCollect
)

// Extra lookups may already have started when result ten arrives.
// Interrupting their fibers cannot retract requests the HRIS has seen.
const overshoots = employeeIds.pipe(
  Stream.mapEffect(loadProfile, { concurrency: 4 }),
  Stream.take(10),
  Stream.runCollect
)
```

**Demand is per chunk.** Without `chunkSize`, `Stream.fromIterable` emits an entire non-empty array in one pull. For other iterables it reads up to 4096 items per pull. Even `take(2)` can advance an iterator by a whole chunk. Pass `{ chunkSize }` or use `unfold` when each read is expensive. `take` treats `NaN` and non-positive counts as zero. `takeUntil`, `takeWhile` and `runForEachWhile` must inspect the deciding element, so check a projected total *before* doing a budgeted write.

**Limit bytes, not array count.** `Stream.limitBytes(limit, onLimitReached)` (unstable) counts cumulative bytes (`ByteSize.Input`). It drops the entire `Uint8Array` that would exceed the limit and switches to `onLimitReached()`. For arrays of 3 and 4 bytes and a limit of 5, only the first 3 bytes pass. Use `() => Stream.fail(...)` for a typed failure or `() => Stream.empty` for silent truncation.

**Host interop.** `Stream.fromReadableStream` / `toReadableStream` bridge WHATWG streams; `toAsyncIterable` supports `for await`. In Node, `NodeStream.fromReadable({ evaluate, onError, closeOnDone? })` opens lazily and destroys the readable by default. `chunkSize` limits values returned per pull (default 4096), not bytes per read; `readSize` goes to Node's `read(size)`. See [Platform & Runtime Hosts](../interfaces/platform-runtime-hosts).

Official guide: [Consuming Streams](https://effect.website/docs/v4/stream/consuming-streams).

### 4. Combining and splitting streams

| Goal | Operator | Termination and ordering |
|---|---|---|
| One after the other | `concat` / `flatten` (stream of streams) | The right side does not start until the left ends. |
| Keep the first source to emit | `race` / `raceAll` | The first **value** wins, not an early end or failure while a competitor can still emit. The winner's later failures propagate. |
| Both at once | `merge(that, { haltStrategy })` / `mergeAll({ concurrency, bufferSize })` | `merge` interleaves chunks while preserving each side's order. Failure on either side fails the merge. Normal completion waits for `"both"` by default. With an infinite ticker, select the **finite** side (`"left"` or `"right"`) or stop on `"either"`. |
| Pair positionally | `zip` / `zipWith` | Ends with the shorter side, so the faster side is back-pressured to the slower one. |
| Pair with the latest | `zipLatest` / `zipLatestWith` / `zipLatestAll` | Wait for one value from each input, then emit on every new **element**, even within a chunk. An empty input ends the combination. A completed non-empty input contributes its last value while others continue. |
| Pair with neighbors | `zipWithIndex` / `zipWithPrevious` / `zipWithNext` | The neighbor is an `Option`; no manual counter or `mapAccum` needed. |
| Alternate deterministically | `interleave` | Unlike `merge`, the order does not depend on timing. |
| Every combination | `cross` | Re-runs the right stream once per left element — expensive if the right side does I/O. |
| Two branches by a rule | `partition(filter)` / `partitionEffect(filter)` | Returns a scoped `Effect` of two queue-backed streams. Both yield `[passes, fails]` (the passing branch first) and take a `capacity` option: default 16 for `partition`, 4096 for `partitionEffect`. Swapped names still type-check when both branches share a type, so double-check the destructuring order against the tuple position, not the variable name. A consumer that stops early shuts down its queue so the other branch and the source are not left hanging. |
| Same elements to several consumers | `broadcastN({ n, capacity })` / `broadcast` / `share` | These scoped effects share a source via `PubSub`. `broadcastN` subscribes all `n` branches **before** starting. `broadcast` starts the producer immediately; late subscribers can miss a prefix (`replay` retains recent chunks). `share` starts on first use and releases on last unsubscribe by default; `idleTimeToLive` can delay release within the owning scope. |

```ts
import { Effect, Filter, Stream } from "effect"

interface RaiseRequest {
  readonly employeeId: string
  readonly percent: number
}

declare const requests: Stream.Stream<RaiseRequest> // finite: one merit cycle
declare const approve: (request: RaiseRequest) => Effect.Effect<void>
declare const escalate: (request: RaiseRequest) => Effect.Effect<void>

// A progress ticker must not keep the merged stream alive after the data ends.
const withProgressTicks = Stream.merge(
  requests.pipe(Stream.map((request) => ({ _tag: "Request" as const, request }))),
  Stream.tick("5 seconds").pipe(Stream.map(() => ({ _tag: "Tick" as const }))),
  { haltStrategy: "left" }
)

const withinPolicy = Filter.fromPredicate((request: RaiseRequest) => request.percent <= 10)

const triage = Effect.scoped(
  Effect.gen(function*() {
    // The passing branch comes first: [passes, fails].
    const [inPolicy, overPolicy] = yield* Stream.partition(requests, withinPolicy, { capacity: 64 })
    // Both halves are bounded queues fed by one source: drain them concurrently,
    // or the branch nobody reads fills up and stalls the other one too.
    yield* Effect.all(
      [Stream.runForEach(inPolicy, approve), Stream.runForEach(overPolicy, escalate)],
      { concurrency: 2, discard: true }
    )
  })
)
```

**Use when** one pipeline must feed two policies (`partition`) or two subscribers (`broadcastN`). With bounded, suspending delivery, drain **all** branches concurrently: one unread subscription can stall the others. For fan-out across fibers that outlive one pipeline, use a [`PubSub`](./concurrency-coordination#pubsub) directly.

### 5. Handling stream failures

A stream failure is **terminal for the failed region**. Recovery never resumes the broken source: it *appends a different stream* after the elements that were already delivered, so a non-idempotent consumer has already seen them.

| Operator | Recovers from | Notes |
|---|---|---|
| `catch` | every typed failure | Removes `E`; the handler returns the fallback stream. |
| `catchTag` / `catchTags` | tagged failures by `_tag` | Other failures stay in `E`. `catchTags` rejects keys that are not tags of `E`, as `Effect.catchTags` does. |
| `catchReason` / `catchReasons` | a tagged error's nested tagged `reason` | Handlers receive both the reason and the narrowed outer error. Use `unwrapReason` instead when you want to discard the wrapper. |
| `catchIf` / `catchFilter` | failures selected by a predicate, refinement, or `Filter` | Optional trailing `orElse` for the rest, as on `Effect.catchIf`. |
| `catchCause` / `catchCauseFilter` | the full `Cause`, defects included | Use when defects must be handled too. |
| `catchDefect` | a cause containing a defect | A typed failure or interruption alone does not trigger it. |
| `orElseSucceed` / `orElseIfEmpty` | any typed failure / an empty stream | Append one element computed from the error, or switch streams when nothing was emitted. |
| `mapError` / `mapBoth` / `orDie` | — | Translate the error (`mapBoth({ onElement, onError })` maps elements too), or turn it into a defect. |
| `onError` / `tapError` / `tapErrorTag` / `tapCause` / `tapDefect` | — | `onError` takes a cleanup effect with no typed failure. A tap that succeeds preserves the failure; a failing tap can replace it. |
| `result` | typed failures | Wraps successes in `Result` and emits a terminal `Result` failure instead of failing. It does **not** resume the failed source. |
| `unwrapReason(tag)` | — | Replaces a tagged error with its nested `reason`, so `catchTag` can target each reason, as `Effect.unwrapReason` does. |
| `retry(schedule)` | typed failures the schedule accepts | Re-runs the **entire upstream region**. With no output, `upTo({ times: 5 })` allows five retries (six attempts including the initial run). The first output of a restarted stream resets the schedule: a source that emits then fails each time can retry forever. |
| `timeout(duration)` | — | **Ends the stream with no error** when one pull waits longer than `duration`. |
| `timeoutOrElse({ duration, orElse })` | — | Switches to `orElse()` instead: `Stream.fail(...)` makes silence a typed failure; any other stream is a fallback source. |

```ts
import { Effect, Schedule, Schema, Stream } from "effect"

class FeedUnavailable extends Schema.TaggedError<FeedUnavailable>()("FeedUnavailable", {
  reason: Schema.String
}) {}

class HeartbeatLost extends Schema.TaggedError<HeartbeatLost>()("HeartbeatLost", {}) {}

interface Approval {
  readonly employeeId: string
  readonly approved: boolean
}

declare const liveApprovals: Stream.Stream<Approval, FeedUnavailable>
declare const cachedApprovals: Stream.Stream<Approval>

const resilientApprovals = liveApprovals.pipe(
  // Silence is a failure for this feed, not a normal end.
  Stream.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Stream.fail(new HeartbeatLost())
  }),
  // Observe and re-raise; onError never recovers.
  Stream.onError((cause) => Effect.logWarning("live approvals failed", cause)),
  // Reconnect: re-runs everything above, including the socket acquisition.
  Stream.retry(Schedule.exponential("1 second").pipe(Schedule.jittered, Schedule.upTo({ times: 5 }))),
  // Still failing: append the cache. Approvals already emitted stay emitted.
  Stream.catchTag("FeedUnavailable", () => cachedApprovals)
)
// Stream<Approval, HeartbeatLost>
```

> **Warning:** `Stream.timeout` does not behave like `Effect.timeout`. It is `timeoutOrElse` with `Stream.empty` as the fallback, so downstream cannot tell "the source finished" from "the source went quiet". The deadline is an **idle timeout per pull**, not a total budget — a feed that emits every 30 ms runs forever under `timeout("50 millis")` — and the fallback stream itself is not timed.

**Retry a restartable unit.** Reopen a byte source **and its decoder** together; otherwise the decoder can join a partial line from one connection to the first bytes of the next. Retry only transient failures. Keep writes outside that region, but still deduplicate replays or resume from a committed offset. See the [streaming deep dive](../deep-dives/streaming-ingestion-without-accidental-buffering#delivery-and-transaction-semantics) and [`Schedule`](./scheduling-time#schedule).

**Recover per element inside its effect.** `Stream.mapEffect((row) => Effect.result(write(row)))` continues past typed write errors. `Stream.result` *after* `mapEffect` cannot. Typed recovery (including `retry`) also leaves a mixed cause containing a defect unhandled.

Official guide: [Error handling in streams](https://effect.website/docs/v4/stream/error-handling) (its "timeoutFail", "timeoutFailCause", and "timeoutTo" headings are stale names; the code under them uses `Stream.timeoutOrElse`).

### 6. Owning resources inside a stream

A file handle, database cursor or subscription must remain open through the last use and close on completion, failure, interruption **and early stop**. If the stream owns it, acquire it inside the run rather than manually closing it after a successful read. If the caller owns it, the caller's scope must cover consumption. There is no `Stream.acquireRelease`; compose `Effect.acquireRelease` with one of these:

| Tool | Shape | Scope lifetime |
|---|---|---|
| `Stream.unwrap(effect)` | an `Effect` that returns a `Stream` | Supplies the acquisition effect's `Scope` from the stream run. The returned stream's own requirements remain. |
| `Stream.scoped(stream)` | a stream whose stages need `Scope` | Supplies a child `Scope` service until the wrapped stream ends or its run closes. Does not relocate finalizers already registered on the run itself. |
| `Stream.ensuring(finalizer)` / `Stream.onExit(f)` | no resource, just cleanup | Run on exit, including early stop. A successful `take` can report `Success` without exhausting the source. Do **not** assume the acquired resource is already closed; put work that must follow `close` in the release effect itself. |

```ts
import { Cause, Effect, Option, Schema, Stream } from "effect"

class ExportUnavailable extends Schema.TaggedError<ExportUnavailable>()("ExportUnavailable", {
  path: Schema.String
}) {}

interface PayrollExportCursor {
  // One read per pull. The reader itself is lazy: None means end of export.
  readonly nextRow: Effect.Effect<Option.Option<string>, ExportUnavailable>
  readonly close: Effect.Effect<void>
}

declare const openPayrollExport: (
  path: string
) => Effect.Effect<PayrollExportCursor, ExportUnavailable>

// The cursor opens on the first pull and closes exactly once: on completion,
// on failure, on interruption, and when a consumer stops early with take(n).
const payrollExportRows = (path: string): Stream.Stream<string, ExportUnavailable> =>
  Stream.unwrap(
    Effect.acquireRelease(openPayrollExport(path), (cursor) => cursor.close).pipe(
      Effect.map((cursor) =>
        Stream.fromEffectRepeat(
          Effect.flatMap(
            cursor.nextRow,
            Option.match({ onNone: () => Cause.done(), onSome: (row) => Effect.succeed(row) })
          )
        )
      )
    )
  ).pipe(Stream.ensuring(Effect.logInfo("payroll export stream finished")))

// Stream.scoped: wrap EVERY stage that uses the handle.
declare const openCursor: Effect.Effect<PayrollExportCursor, ExportUnavailable>
declare const readAll: (cursor: PayrollExportCursor) => Stream.Stream<string, ExportUnavailable>

const scopedRows = Stream.scoped(
  Stream.fromEffect(Effect.acquireRelease(openCursor, (cursor) => cursor.close)).pipe(
    Stream.flatMap(readAll)
  )
)
```

> **Warning:** `Stream.scoped(Stream.fromEffect(acquire)).pipe(Stream.flatMap(readAll))` wraps only the one-element stream. A sequential `flatMap` can hide the problem. With `{ concurrency: 2 }`, the outer stream can finish and close the handle while the inner stream still needs it.

Two more rules. **The reader must itself be lazy**: a "stream" over an array produced by reading the whole file only disguises the all-at-once read. **Treat explicit completion as end-of-stream**, not one successful pull, and never reuse a possible element (or `undefined`) as an internal "done" sentinel — end with `Cause.done()`, `Option.none()`, or the constructor's own protocol. To prove the contract, assert the release flag rather than the values; the [streaming deep dive](../deep-dives/streaming-ingestion-without-accidental-buffering) has the three tests.

Official guide: [Resourceful streams](https://effect.website/docs/v4/stream/resourceful-streams).

### 7. Where buffering hides

Budget for **each stage's** capacity times the largest retained unit, **plus** current chunks, active work, blocked offers and host buffers. A queue slot can hold a 10-byte number string or a 10 MiB byte array. A count limit alone is not a byte limit.

| Stage | What it retains | Default | How to bound it |
|---|---|---|---|
| `Stream.callback`, `Stream.fromEventListener` | values pushed but not yet pulled | **unbounded** | `bufferSize` (+ `strategy` on `callback`) |
| `Stream.fromQueue`, `Stream.fromPubSub` | whatever the queue or subscription holds | the capacity it was built with | construct it `bounded` / `dropping` / `sliding`; see [Queue](./concurrency-coordination#queue) |
| `Stream.buffer({ capacity })` | up to `capacity` **elements**, plus what is in flight on either side | required; `"unbounded"` must be spelled out | finite `capacity`; `"suspend"` (default) back-pressures, `"dropping"` / `"sliding"` lose data |
| `Stream.bufferArray({ capacity })` | up to `capacity` **chunks** | required | bound is `capacity × max chunk size` |
| `mapEffect(f, { concurrency })` | concurrent calls, their results and the current input chunk | sequential | limit concurrent calls and the size of each input and result |
| `flatMap` / `mergeAll` with `concurrency` above 1 | running inner streams plus an output queue | `bufferSize: 16` **chunks**; sequential `flatMap` has no merge queue | finite `concurrency`, `bufferSize` and chunk size |
| `grouped(n)`, `groupedWithin(n, d)` | up to `n` elements per batch; a pull can supply many batches | size required | choose `n` from the destination's bulk limit |
| `groupByKey` / `groupBy` | one queue per key **and an unbounded queue of new groups** | 4096 elements per key, no idle expiry | bound keys, drain groups, set `bufferSize` and `idleTimeToLive` |
| `partition` / `partitionEffect` | two queues | 16 / 4096 | `capacity` |
| `broadcast`, `broadcastN`, `share` | a `PubSub` of **chunks**, plus optional replay | `capacity` required | finite capacity with `"suspend"` back-pressures against the slowest subscriber |
| `takeRight(n)`, `debounce`, `zipLatest` | last `n` elements / latest chunk / latest value per input | — | bound element and chunk sizes |
| `runCollect`, `Sink.collect()`, `mkString`, `mkUint8Array` | everything | — | only on sources you know are small; otherwise fold, `take`, or a bounded `Sink` |
| Framing decoders | incomplete lines, events or frames plus complete values from the current pull | `splitLines`, `Ndjson`, `SchemaBinary`: no limit; `Sse`: 10 × 2²⁰ pending code units | `maxLineBytes` (NDJSON bytes), `maxEventSize`, `maxFrameSize`; cap total input separately |
| Source chunk size | one pulled chunk | `fromIterable`: entire array, otherwise 4096 elements; `FileSystem.stream`: 64 KiB | the source's `chunkSize` option |

**Buffer capacity is not batch size.** `Stream.buffer({ capacity: 3 })` sets queue depth. A downstream `Sink.forEachArray` or `runForEachArray` gets whatever was queued, not necessarily three elements. `mapEffect` itself emits singleton chunks. When the destination needs batches of `n`, put `Stream.grouped(n)` (arrays as elements) or `Stream.rechunk(n)` (chunk size) immediately before the consumer.

**`buffer` also runs ahead of demand.** `source.pipe(Stream.buffer({ capacity: 64 }), Stream.take(1))` may read many elements before cancellation. `take(1)` before the buffer limits demand to the first non-empty chunk. Neither arrangement shrinks a chunk already allocated by the source.

The end-to-end version of this inventory, with a memory equation and tests, is [Streaming Ingestion Without Accidental Buffering](../deep-dives/streaming-ingestion-without-accidental-buffering).

**Use when** you need back-pressured, incrementally-produced data with typed errors and bounded concurrency; choose bounded-state operators when constant-memory behavior matters.

## Sink

`effect/Sink` — stable

`Sink<A, In, L, E, R>` consumes elements of type `In`, may fail with `E`, needs `R`, and produces a result `A` plus an optional non-empty array of leftover elements of type `L`. The leftover slot lets a second sink pick up where the first stopped.

Key APIs: `Sink.sum`, `Sink.count`, `Sink.head()`, `Sink.last()`, `Sink.take(n)`, `Sink.fold`, `Sink.reduce`, `Sink.forEach`, `Sink.drain`. The collect-all sink is `Sink.collect()` (function call, not `Sink.collectAll`).

| Group | Sinks | Notes |
|---|---|---|
| Consume everything | `collect()`, `count`, `sum`, `last()`, `drain`, `reduce`, `reduceArray`, `forEach`, `forEachArray`, `timed` | `forEachArray` runs once per *pulled chunk*, whatever size that is. `timed` drains and returns the elapsed `Duration`. |
| Stop early | `head()`, `take(n)`, `takeWhile`, `takeUntil`, `find`, `every`, `some`, `forEachWhile` | All but `forEachWhile` report leftovers (`L = In`). `takeWhile` and `takeUntil` can collect without bound if their stopping condition never occurs. |
| Stop a fold | `fold`, `foldUntil`, `reduceWhile`, `reduceWhileEffect` | `fold(initial, continueWhile, step)` checks *after* each effectful step. `reduceWhile` (pure) and `reduceWhileEffect` also check the initial state, so they can stop without pulling. `foldUntil(initial, max, step)` limits the input count. |
| No input needed | `succeed`, `fail`, `die`, `never` | Finish (or not) without pulling. |
| Adapt | `map` / `mapEffect` (result), `mapInput` / `mapInputEffect` / `mapInputArray` (input), `mapError`, `mapEnd`, `ignoreLeftover`, `flatMap`, `orElse` | `mapInput` is what makes a generic sink reusable across element types. |

```ts
import { Effect, Sink, Stream } from "effect"

interface MeritRecommendation {
  readonly employeeId: string
  readonly currentSalary: number
  readonly recommendedSalary: number
}

// Built-in folds run with Stream.run.
const recCount = Stream.make(
  { employeeId: "e1", currentSalary: 100_000, recommendedSalary: 105_000 },
  { employeeId: "e2", currentSalary: 120_000, recommendedSalary: 126_000 }
).pipe(Stream.run(Sink.count)) // Effect<number> = 2

const firstRec = Stream.make(
  { employeeId: "e1", currentSalary: 100_000, recommendedSalary: 105_000 }
).pipe(Stream.run(Sink.head<MeritRecommendation>())) // Effect<Option<MeritRecommendation>>

// A custom Sink: compute the arithmetic mean merit percentage in one pass.
// Sink.reduceArray folds whole pulled arrays into state — efficient batch-at-a-time.
const averageIncreasePct = Sink.reduceArray<
  { totalPct: number; n: number },
  MeritRecommendation
>(
  () => ({ totalPct: 0, n: 0 }),
  (acc, batch) => {
    let { totalPct, n } = acc
    for (const r of batch) {
      totalPct += (r.recommendedSalary - r.currentSalary) / r.currentSalary
      n += 1
    }
    return { totalPct, n }
  }
).pipe(Sink.map(({ totalPct, n }) => (n === 0 ? 0 : (totalPct / n) * 100)))

// Run: average merit increase percentage across all recommendations.
const avgIncrease = Stream.make(
  { employeeId: "e1", currentSalary: 100_000, recommendedSalary: 105_000 },
  { employeeId: "e2", currentSalary: 120_000, recommendedSalary: 126_000 }
).pipe(Stream.run(averageIncreasePct)) // Effect<number> ≈ 5.0

// Sinks can do effects — forEach turns a per-element effect into a Sink.
const auditLog = Sink.forEach((r: MeritRecommendation) =>
  Effect.logInfo(`merit rec: ${r.employeeId} -> ${r.recommendedSalary}`)
)
const _audit = Stream.make(
  { employeeId: "e1", currentSalary: 100_000, recommendedSalary: 105_000 }
).pipe(Stream.run(auditLog))
```

### Adapting, leftovers, and repeatable batching

**A sink's error handlers see only the sink's own failures.** In `Stream.run`, `Stream.peel`, and `Stream.aggregate` / `aggregateWithin`, an upstream stream failure reaches the caller unchanged: `Sink.mapError`, `Sink.catch`, `Sink.catchCause`, and `Sink.orElse` do not remap or recover it, and `Sink.onExit` observes it as an interruption of the sink. Handle source failures on the stream (`Stream.catch*`, `Stream.retry`) before it reaches the sink.

**`Sink.mapInput` adapts the input; `Sink.map` adapts the result.** Write the aggregation once over a primitive and reuse it across streams of different shapes.

**Leftovers are the rest of the chunk already pulled — not the rest of the stream.** A sink finishes with an `End` tuple `[result, leftover?]`. `Sink.mapEnd` can read and rewrite both halves, `Sink.ignoreLeftover` narrows `L` to `never`, and `Sink.flatMap` hands the first sink's leftovers to the second, so "parse a header, then fold the body" composes. Because leftovers depend on chunking, `Sink.take(3)` over `Stream.make(1, 2, 3, 4, 5)` (one chunk) leaves `[4, 5]`, but over chunks `[1, 2]`, `[3, 4]`, `[5]` it leaves `[4]`. Ignoring leftovers never pulls more input.

`Stream.run` returns only the result. `Stream.pipeThrough(sink)` emits **only** the leftovers. `Stream.peel(sink)` returns a scoped effect yielding the result and a stream of **both** the leftovers and the unread input: `[4, 5]` in either example. Consume the remainder in that scope.

`Sink.takeUntil(predicate)` and `takeUntilEffect` include the matching element. `Sink.takeWhile(predicate)` consumes but excludes the first element that fails the test. In both cases leftovers start **after** that element.

**`Stream.transduce(sink)` re-applies a sink as an operator.** `Stream.run(sink)` applies it once; `transduce` runs it repeatedly, feeds each run's leftovers into the next, and emits every result — this is why `L` exists. `transduce(Sink.take(n))` is fixed-size batching; a `Sink.fold` whose predicate looks at accumulated cost gives **weighted** batching (there is no `Sink.foldWeighted`). Two edges: the element that crosses the limit is already in the batch, and an empty trailing result can be emitted when the input ends on a batch boundary, so filter empties.

```ts
import { Effect, Sink, Stream } from "effect"

interface Raise {
  readonly employeeId: string
  readonly delta: number
}

// One generic sink, adapted to a domain record.
const totalRaiseDelta = Sink.sum.pipe(Sink.mapInput((raise: Raise) => raise.delta))

// Header row first, then count the body: flatMap passes the leftovers along.
const headerThenRowCount = Sink.take<string>(1).pipe(
  Sink.flatMap(([header]) => Sink.count.pipe(Sink.map((rows) => ({ header, rows }))))
)

// Flush at 1 MiB of UTF-8 row payload or 1,000 rows (even empty rows).
// The last row can overshoot; framing bytes are not counted.
const encoder = new TextEncoder()
const weighted = Sink.fold<{ rows: Array<string>; bytes: number }, string>(
  () => ({ rows: [], bytes: 0 }), // fresh mutable state for each batch
  (state) => state.bytes < 1_048_576 && state.rows.length < 1_000,
  (state, row) => Effect.sync(() => {
    state.rows.push(row)
    state.bytes += encoder.encode(row).byteLength
    return state
  })
).pipe(Sink.map((state) => state.rows))

declare const exportRows: Stream.Stream<string>

const byteWeightedBatches = exportRows.pipe(
  Stream.transduce(weighted),
  Stream.filter((batch) => batch.length > 0)
)
```

**`Sink.forEachArray` does not create batches.** It receives whatever arrays the stream happens to pull, and neither it nor `Stream.buffer({ capacity })` sets a batch size — see [Where buffering hides](#7-where-buffering-hides). Put `Stream.rechunk(n)` (or `Stream.grouped(n)` with `runForEach`) directly before it when the destination needs batches of `n`.

`Sink.fromWritableStream({ evaluate, onError })` waits for a WHATWG writer to be ready before each write. Normal completion closes the writer unless `closeOnDone: false`; failure or interruption attempts to abort it. The writer lock is released either way.

Official guides: [Creating sinks](https://effect.website/docs/v4/sink/creating), [Sink operations](https://effect.website/docs/v4/sink/operations), [Leftovers](https://effect.website/docs/v4/sink/leftovers) (its `[4, 5]` leftover depends on the input chunking).

**Use when** the consumption logic is itself a reusable, composable unit — domain aggregations or writers that should be swappable independently of the stream feeding them.

## Channel

`effect/Channel` — stable

`Channel<OutElem, OutErr, OutDone, InElem, InErr, InDone, Env>` emits `OutElem`, may fail with `OutErr`, finishes with `OutDone`, and needs services `Env`. Its upstream supplies `InElem`, may fail with `InErr` and finishes with `InDone`. A `Stream` wraps a channel emitting **non-empty arrays**; `Sink.toChannel` consumes such arrays and finishes with the sink's result and leftovers.

Channels **pipe** (output of one becomes input of the next), **sequence**, and **concatenate**.

```ts
import { Channel } from "effect"

// The shape, annotated. Most params default sensibly — a plain source is just
// Channel<A>.
type EmployeeSource = Channel.Channel<{ id: string; level: string }>
// outputs employee objects, never fails, done = void

type GrantCodec = Channel.Channel<
  { employeeId: string; shares: number },  // OutElem — decoded grant objects
  Error,                                    // OutErr  — how emission can fail
  void,                                     // OutDone — terminal value when done
  Uint8Array,                               // InElem  — raw bytes from upstream
  Error,                                    // InErr   — how upstream can fail
  unknown,                                  // InDone  — upstream's terminal value
  never                                     // Env     — required services
>

// Run a source channel directly when you don't need Stream operators.
const drained = Channel.runDrain(Channel.fromArray([{ id: "e1", level: "IC4" }]))

// Efficiently concatenate a channel of byte chunks into one Uint8Array.
// Unlike repeated pairwise concatenation, collection is linear.
const bytes = Channel.mkUint8Array(
  Channel.fromArray([
    [new Uint8Array([1, 2])],
    [new Uint8Array([3, 4])]
  ] as const)
)
```

**`Channel.runDrain` returns the channel's done value** (`Effect<OutDone, OutErr, Env>`); there is no separate `Channel.runDone`. `Channel.catchDefect` replaces a defective channel, not just the element that threw. A typed failure or interruption alone does not trigger it.

`Channel.fromReadableStream`, `fromWritableStream` and `fromTransformStream` adapt Web Streams with an `onError` mapper for I/O failures. The readable adapter cancels the reader and releases the lock on finalization; `releaseLockOnEnd: true` only releases the lock. A rejected cancel hook is a defect.

> **Note:** `Stream.pipeThroughChannel(codec)` gives the codec the upstream error channel as well as the chunks. Use `Stream.pipeThroughChannelOrFail` to bypass the codec's error handling for upstream failures and preserve them alongside codec failures.

**Use when** authoring a new stream/sink operator, writing a stateful byte codec, or implementing a genuinely bidirectional protocol. For normal data flow, stay in `Stream`.

## ChannelSchema

`effect/ChannelSchema` — unstable

Adapter layer that attaches a `Schema` to a channel boundary. `ChannelSchema.encode(schema)()` converts typed values to the schema's encoded form; `ChannelSchema.decode(schema, parseOptions?)()` validates the inverse, and takes optional `SchemaAST.ParseOptions` such as `{ onExcessProperty: "error" }` (as does `decodeUnknown`). `duplex` wraps a bidirectional channel so callers see typed I/O while the inner channel speaks the wire format.

Schema services become channel requirements. `decode` expects the schema's encoded type; `decodeUnknown` accepts `unknown`. Both validate a **whole non-empty array**: one invalid value fails that chunk with `SchemaError`, without emitting its valid siblings. `Ndjson.decodeSchema` uses `decodeUnknown`; `Sse.decodeDataSchema` uses `decode`. `SchemaBinary` instead compiles a binary layout from the schema.

```ts
import { ChannelSchema, Schema, Stream } from "effect"

// A typed EquityGrant that comes in over the wire in encoded form.
const EquityGrant = Schema.Struct({
  employeeId: Schema.String,
  shares: Schema.Natural,
  grantDate: Schema.String,
  strikePrice: Schema.Finite
})

// A channel that validates+decodes encoded EquityGrant chunks into typed grants.
// Note the thunk: decode(schema) returns a function you call () to specialize
// the input-error / done type params.
const decodeGrants = ChannelSchema.decode(EquityGrant)()

// Splice it into a stream of already-parsed JSON values to get typed, validated
// grants (SchemaError lands in the stream's error channel).
declare const rawGrants: Stream.Stream<{ employeeId: string; shares: number; grantDate: string; strikePrice: number }>
const grants = rawGrants.pipe(Stream.pipeThroughChannel(decodeGrants))
```

**Use when** building a custom typed codec over a channel boundary. For standard wire formats, prefer the `*.decodeSchema` helpers which wire this up automatically.

## Take

`effect/Take` — stable

`Take<A, E, Done>` is a reified single-pull result: either a `NonEmptyReadonlyArray<A>` (a batch), or an `Exit` that is a failure (`E`) or successful completion carrying `Done`. Used to store or transport "what the stream produced in one step" — e.g. bridging a stream through a `Queue` or `PubSub`.

`Take.toPull` converts it back into a live pull step. Paired with `Stream.toPubSubTake` / `fromPubSubTake` and `Stream.flattenTake` to ferry chunks-plus-termination across concurrency primitives intact.

```ts
import { Effect, Exit, Take } from "effect"

// A Take carries one pull's worth of news about a merit-cycle approval stream.
// It's a NonEmptyReadonlyArray when values arrive, or an Exit when the stream ends/fails.
const approvals: Take.Take<{ employeeId: string; approved: boolean }> =
  [{ employeeId: "e1", approved: true }, { employeeId: "e2", approved: false }]

const failed: Take.Take<never, string> = Exit.fail("ReviewServiceUnavailable")
const ended: Take.Take<never> = Exit.succeed(undefined) // stream completed

// Interpret a stored Take as a live pull step.
const step = Take.toPull(approvals)
// Pull<NonEmptyReadonlyArray<{ employeeId: string; approved: boolean }>, never, void>
const _ = Effect.runSync(step)
// [{ employeeId: "e1", approved: true }, { employeeId: "e2", approved: false }]
```

**Use when** routing a stream's output through a `Queue` or `PubSub` and the end/error signal must be preserved alongside values, or when implementing custom buffering.

**Wire codecs: streaming bytes ↔ typed values.**

Use `Stream.pipeThroughChannel` with the streaming codecs from `effect/encoding`. Choose by framing: `Ndjson` for one JSON value per line, `JsonArray` for a single document, `Sse` for text events, `Csv` for rows. Each has plain and schema-aware variants. `Xml` streams events, `SchemaBinary` uses binary frames, and `Tar` / `Zip` stream entries. The protobuf and configuration modules below are synchronous, **not** channels.

## Ndjson

`effect/encoding/Ndjson` — unstable

`Ndjson.decodeString()` splits text into lines and parses each as JSON. `Ndjson.decode()` splits raw bytes, decodes each line as strict UTF-8 and skips a leading BOM. Both accept `\n`, `\r\n`, bare `\r` and a final line without a terminator. The encoders append `\n` after every record, combining the records of a chunk into one output string or byte array.

**Framing and validation fail differently.** The plain decoder emits parsed lines before a bad line, then fails with `NdjsonError` (`kind: "Unpack"`, `reason: "InvalidJson"`, `"InvalidUtf8"` or `"LineTooLarge"`). `unterminated` flags an error parsing or decoding the final unterminated line, not a size violation. JSON serialization failures have `kind: "Pack"`. `decodeSchema` and `decodeSchemaString` then validate parsed chunks: a `SchemaError` rejects the **whole** chunk. To handle schema errors per row, `mapEffect` over the plain decoder's output instead. See [the row 251 example](../deep-dives/streaming-ingestion-without-accidental-buffering#treat-failure-policy-as-part-of-the-import-contract).

```ts
import { DateTime, Schema, Stream } from "effect"
import { Ndjson } from "effect/encoding"

// An equity-grant record exported by the EquityLedger as NDJSON.
class EquityGrant extends Schema.Class<EquityGrant>("EquityGrant")({
  employeeId: Schema.String,
  grantDate: Schema.DateTimeUtcFromString,
  shares: Schema.Natural,
  strikePrice: Schema.Finite
}) {}

// Decode a raw NDJSON export of equity grants → validated EquityGrant objects.
const decodeGrants = Stream.make(
  `{"employeeId":"e1","grantDate":"2023-01-15T00:00:00Z","shares":1000,"strikePrice":42.50}\n` +
    `{"employeeId":"e2","grantDate":"2024-03-01T00:00:00Z","shares":500,"strikePrice":61.00}\n`
).pipe(
  Stream.pipeThroughChannel(Ndjson.decodeSchemaString(EquityGrant)()),
  Stream.runCollect
)

// Decode, keep grants of at least 750 shares, then re-encode to NDJSON.
const largeGrants = Stream.make(
  `{"employeeId":"e1","grantDate":"2023-01-15T00:00:00Z","shares":1000,"strikePrice":42.50}\n` +
    `{"employeeId":"e2","grantDate":"2024-03-01T00:00:00Z","shares":500,"strikePrice":61.00}\n`
).pipe(
  Stream.pipeThroughChannel(Ndjson.decodeSchemaString(EquityGrant)()),
  Stream.filter((g) => g.shares >= 750),
  Stream.pipeThroughChannel(Ndjson.encodeSchemaString(EquityGrant)()),
  Stream.runCollect
)

// Build a grant to round-trip through the encoder (DateTime.makeUnsafe accepts ISO strings).
const sampleGrant = new EquityGrant({
  employeeId: "e3",
  grantDate: DateTime.makeUnsafe("2025-06-01T00:00:00Z"),
  shares: 2000,
  strikePrice: 75.00
})
```

> **Warning:** Blank lines raise `NdjsonError` by default. Pass `{ ignoreEmptyLines: true }` to any decoder (`decode`, `decodeString`, `decodeSchema`, `decodeSchemaString`, and the duplex variants) to skip them; a line holding only spaces or tabs counts as blank. Handle failures with `Stream.catchTag("NdjsonError", ...)`.

Both text lines and UTF-8 code points may straddle incoming chunks: the decoder buffers either boundary correctly. You do not need to align network chunks to newlines or character boundaries.

> **Warning:** Lines are unbounded by default. Pass `maxLineBytes` to `decode`, `decodeSchema`, `duplex` or `duplexSchema` for untrusted bytes. It counts bytes **excluding** the line terminator and fails as soon as the limit is crossed. The string decoders have no such option. `Stream.limitBytes` upstream of text decoding limits the **total** byte stream, not individual lines.

**Use when** consuming or producing a streaming JSON HTTP body, tailing a JSON log file, or processing bulk exports line by line.

## Sse

`effect/encoding/Sse` — unstable

`Sse.decode()` parses Server-Sent Events **text** into `Event` values. `Sse.decodeDataSchema(schema)` JSON-decodes `data` while preserving the event name and ID. `Sse.decodeSchema(schema, options?, parseOptions?)` validates the whole `{ event, data, id? }` envelope instead. These return channels directly, without a second `()`.

A `retry:` value consisting of decimal digits signals a `Retry` failure with a `duration` and `lastEventId`. Buffered events are emitted first. The decoder does not reconnect for you. In the other direction, `Sse.encode()` renders events as wire text and converts an upstream `Retry` into a retry directive followed by normal completion.

```ts
import { Schema, Stream } from "effect"
import { Sse } from "effect/encoding"

// Parse a raw SSE stream of merit-cycle approval events.
const approvalEvents = Stream.make(
  "event: approved\ndata: {\"employeeId\":\"e1\",\"newSalary\":110000}\n\n",
  "event: rejected\ndata: {\"employeeId\":\"e2\",\"newSalary\":105000}\n\n"
).pipe(
  Stream.pipeThroughChannel(Sse.decode()),
  // This finite example ends rather than reconnecting on Retry.
  Stream.catchTag("Retry", () => Stream.empty),
  Stream.runCollect
)

// JSON-decode just the `data` field against a schema, keep id/event metadata.
// This models live approval decisions streamed from the ReviewService.
const ApprovalDecision = Schema.Struct({
  employeeId: Schema.String,
  newSalary: Schema.Finite
})

const meritApprovals = Stream.make(
  `data: {"employeeId":"e1","newSalary":110000}\n\n`,
  `data: {"employeeId":"e2","newSalary":120000}\n\n`
).pipe(
  // decodeDataSchema decodes the `data` field and preserves the SSE envelope
  Stream.pipeThroughChannel(Sse.decodeDataSchema(ApprovalDecision)),
  // e.data is typed as { employeeId: string, newSalary: number }
  Stream.filter((e) => e.data.newSalary > 100_000),
  Stream.runCollect
)
```

An omitted or empty `event:` field decodes as the standard event type `"message"`. `Sse.decodeSchema` omits the `id` key when an event carries no ID, so declare it as `Schema.optional(Schema.String)`: a `Schema.UndefinedOr(Schema.String)` field fails with a missing-key error. Under `{ onExcessProperty: "error" }`, the schema must also declare `event` (it is always present) and `id` whenever the stream sends IDs, including IDs inherited from an earlier event.

```ts
import { Schema, Stream } from "effect"
import { Sse } from "effect/encoding"

// A strict envelope schema: every key the decoder can produce is declared.
const PayrollRunEvent = Schema.Struct({
  event: Schema.String,               // "message" when the server sends no `event:`
  id: Schema.optional(Schema.String), // absent IDs are omitted, not `undefined`
  data: Schema.String
})

declare const payrollRunFeed: Stream.Stream<string>

const runEvents = payrollRunFeed.pipe(
  Stream.pipeThroughChannel(
    Sse.decodeSchema(PayrollRunEvent, undefined, { onExcessProperty: "error" })
  )
)
```

**`maxEventSize` limits pending text, not every completed event.** After feeding each input string the parser checks the incomplete line plus accumulated data against `maxEventSize` (default `10 * 1024 * 1024` UTF-16 code units). A large event completed in one string can pass this check; bound inputs and validate payload sizes separately. Overflow fails with `SseError` (`EventTooLarge`) after already completed events. Generated [`HttpApiClient`](../interfaces/http-api#httpapiclient) methods accept the decode options per call as `sseOptions`.

Line endings may be `\n`, `\r\n` or `\r`. Encoding splits all three into separate `data:` lines, strips CR and LF from `event` and `id`, and strips NUL from `id`. A blank line dispatches the event; EOF alone does not. A named event with **no `data:` line** is dropped unless `dispatchEmptyNamedEvents: true` (for example, graphql-sse's `event: complete\n\n`). An explicit empty `data:` line already dispatches an empty payload.

**Use when** consuming an SSE endpoint for live typed events with built-in reconnect signalling.

## Csv

`effect/encoding/Csv` — unstable

Streaming CSV over text (`decodeString` / `encodeString`) or UTF-8 bytes (`decode` / `encode`). Cells are strings, not inferred numbers. Quotes allow delimiters, line breaks and doubled quotes. Decoders accept LF, CRLF and CR and strip a leading BOM. The byte decoder replaces invalid UTF-8 with U+FFFD. `ignoreEmptyLines` skips zero-length records, not whitespace-only rows.

With `{ headers: true }`, the first record names the fields. Duplicate names and width mismatches fail with `CsvError` (`kind: "Header"`, one-based `record` and `line`); malformed quoting is `"Syntax"` with a `column`. Completed records, even from that same chunk, precede the error. `maxRecordSize` limits a record to `1024 * 1024` UTF-16 code units by default (`"RecordSize"` on overflow; `Infinity` disables it). The delimiter defaults to `","` and must be one code unit other than a quote, CR or LF. Invalid options throw at channel creation.

`decodeSchemaString(schema)(options?, parseOptions?)` and `encodeSchemaString(schema)(options?)` wrap the schema in `Schema.toCodecStringTree` by default, so columns can be `Schema.Number`, `Schema.Boolean`, or `Schema.Date`; with header records, an empty cell for an optional property decodes as a missing key — for a union schema, according to the optional fields of the member being tried. Pass `disableCodecs: true` to use the schema exactly as given. The encoder writes `"\r\n"` after every record unless `newline: "\n"`, takes `columns` from a struct's encoded keys, and writes them as the first record with `headers: true`.

```ts
import { Effect, Schema, Stream } from "effect"
import { Csv } from "effect/encoding"

const PayrollRow = Schema.Struct({
  employeeId: Schema.String,
  salary: Schema.Number,
  active: Schema.Boolean
})

const export_ = "employeeId,salary,active\r\ne1,110000,true\r\ne2,95000,false\r\n"

// Text → typed rows. Cell conversion comes from Schema.toCodecStringTree.
const rows = Stream.make(export_).pipe(
  Stream.pipeThroughChannel(Csv.decodeSchemaString(PayrollRow)({ headers: true })),
  Stream.runCollect
)
// [{ employeeId: "e1", salary: 110000, active: true }, { employeeId: "e2", salary: 95000, active: false }]

// Typed rows → CSV text with a header record.
const csv = Stream.make({ employeeId: "e3", salary: 120000, active: true }).pipe(
  Stream.pipeThroughChannel(Csv.encodeSchemaString(PayrollRow)({ headers: true })),
  Stream.mkString
)
// "employeeId,salary,active\r\ne3,120000,true\r\n"

const program = Effect.all([rows, csv])
```

The schema decoder validates a whole chunk of parsed records together. A `Schema.SchemaError` path starts at the one-based record number, so `[2]["salary"]` names the first data row after the header. Unsupported cell schemas such as nested structs can throw when constructing the channel.

**Use when** importing or exporting spreadsheets and bulk HR/payroll files without buffering the whole file.

## JsonArray

`effect/encoding/JsonArray` — unstable

Streams the elements of **one** JSON array — the root, or the array an RFC 6901 `pointer` selects inside an envelope such as `{"items":[...],"total":n}` — without buffering the whole document. Each element is buffered only until complete, then `JSON.parse`d; the rest of the document is validated and discarded. Use `Ndjson` instead when the producer writes one value per line. (It is unrelated to `Schema.JsonArray`, the type of a JSON array value.) The encoders write a stream of values as one array; an empty stream encodes as `[]`.

```ts
import { Schema, Stream } from "effect"
import { JsonArray } from "effect/encoding"

const Employee = Schema.Struct({ id: Schema.String })

// Chunks may split an element anywhere; `pointer` selects the nested array.
const employees = Stream.fromArrays([`{"total":2,"items":[{"id":"e1"},{"i`], [`d":"e2"}]}`]).pipe(
  Stream.pipeThroughChannel(JsonArray.decodeSchemaString(Employee)({ pointer: "/items" })),
  Stream.runCollect
)
// [{ id: "e1" }, { id: "e2" }]

const body = Stream.make({ id: "e1" }, { id: "e2" }).pipe(
  Stream.pipeThroughChannel(JsonArray.encodeString()),
  Stream.mkString
)
// '[{"id":"e1"},{"id":"e2"}]'
```

`JsonArrayError` has `kind: "Syntax"`, `"Limit"`, `"Pointer"` (missing or non-array target) or `"Encode"`. Decode offsets count UTF-16 code units. The byte decoder replaces invalid UTF-8 with U+FFFD. `maxDepth` (default 1000) and `maxElementSize` (default `16 * 1024 * 1024` code units) also apply to skipped values, which are buffered for validation. Invalid options throw at channel creation.

Unlike the NDJSON line parser, the array scanner can lose earlier elements of a **failing pull**: `Stream.make("[1,", "bad]")` supplies both strings together, so the syntax error prevents delivery of `1`. Already emitted chunks are not rolled back. Reading only a prefix does not validate the rest of the document.

**Use when** a large HTTP response or file is one JSON document and its items should be processed one at a time.

## Xml

`effect/encoding/Xml` — experimental

Streaming XML 1.0 over text (`decodeString` / `encodeString`) or UTF-8 bytes (`decode` / `encode`). Decoders emit `Xml.Event`s (`Declaration`, `Doctype`, `StartElement`, `EndElement`, `Text`, `Comment`, `ProcessingInstruction`) and check well-formedness. `Xml.elements(path)` collects every element at a root-anchored path (`"*"` matches any name) into a small `{ name, attributes, children }` tree, so a large feed or export is processed one record at a time. After decoding with `namespaces: "strict"`, collected elements keep their inherited namespace bindings: `Xml.attribute(element, namespaceUri, localName)` reads an attribute by namespace (an `Option`), and `Xml.resolveQName(element, value)` resolves a prefixed name inside a value such as `xsi:type`. Both throw on elements decoded without strict namespaces.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Stream } from "effect"
import { Xml } from "effect/encoding"

const feed = `<feed><entry id="1"><title>Q1 &amp; Q2</title></entry><entry id="2"><title>Q3</title></entry></feed>`

const entries = Stream.make(feed).pipe(
  Stream.pipeThroughChannel(Xml.decodeString()),
  Stream.pipeThroughChannel(Xml.elements(["feed", "entry"])),
  Stream.runCollect
)
// [{ name: "entry", attributes: { id: "1" }, children: [{ name: "title", attributes: {}, children: ["Q1 & Q2"] }] }, ...]
```

The decoder never reads external resources, expands entities declared in a DOCTYPE or validates against a DTD. Such an entity reference fails with `XmlError` (`kind: "Unsupported"`); invalid UTF-8 fails with `"Syntax"`. Other kinds are `"Limit"` and `"InvalidEvent"`. Decoder errors carry one-based `line` and `column`. `{ positions: true }` adds the location of each opening `<` to `StartElement` events; encoders ignore these fields.

`maxDepth` defaults to 1024. `maxTokenSize` (default `10 * 1024 * 1024`) and `elements`' `maxElementSize` (default `16 * 1024 * 1024`) count UTF-16 code units, not heap bytes. The latter counts names, attributes and text, not namespace metadata or tree overhead. Match individual records rather than the whole root.

**Namespaces.** Pass `{ namespaces: "strict" }` to `decode` / `decodeString` to check the document against Namespaces in XML 1.0 (a violation is a `Syntax` error) and add the resolved `namespace` URI and `localName` to every `StartElement` / `EndElement`. With those events, an `Xml.elements` path segment may use Clark notation: `{uri}local` matches that namespace and local name, `{*}local` the local name in any namespace or none, and `{}local` no namespace. Plain segments still match names as written, prefixes included, and a Clark segment without strict decoding fails with `InvalidEvent`. Collected elements keep `namespace` and `localName`. `Xml.toEvents(element)` turns a collected (or hand-built) `Element` back into events for `encode` / `encodeString`; a collected subtree does not carry `xmlns` declarations inherited from its ancestors, so restate the bindings when writing it elsewhere.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Stream } from "effect"
import { Xml } from "effect/encoding"

const ns = "http://www.w3.org/2005/Atom"
const atom = `<feed xmlns="${ns}"><entry><title>Q3 review</title></entry><entry>Q4</entry></feed>`

// Match by URI. This feed uses a single inherited default namespace.
const entries = Stream.make(atom).pipe(
  Stream.pipeThroughChannel(Xml.decodeString({ namespaces: "strict" })),
  Stream.pipeThroughChannel(Xml.elements([`{${ns}}feed`, `{${ns}}entry`])),
  // One encoder per document: a single encoder would reject the second root.
  Stream.mapEffect((entry) =>
    Stream.fromIterable(Xml.toEvents({ ...entry, attributes: { ...entry.attributes, xmlns: ns } })).pipe(
      Stream.pipeThroughChannel(Xml.encodeString()),
      Stream.mkString
    )
  ),
  Stream.runCollect
)
// Two documents, beginning with '<entry xmlns="http://www.w3.org/2005/Atom"><title>Q3 review</title></entry>'
```

**Use when** consuming RSS/Atom feeds, sitemaps, SOAP-era exports, or other XML too large to parse in one piece.

## SchemaBinary

`effect/encoding/SchemaBinary` — unstable

A compact binary codec **derived from a Schema**. It replaced MessagePack (`Msgpack`, `RpcSerialization.layerMsgPack` and the `msgpackr` dependency were removed). EventLog uses it for persistence and remote messages; cluster socket layers default to it unless NDJSON is selected.

`SchemaBinary.toCodec` compiles the *encoded* side of the schema and caches the codec by schema identity and wire mode. One encode/decode handles one frame. There are two wire modes:

- **Default** — tolerant of compatible schema evolution. Struct fields are identified by a hashed field id, so peers may add optional fields independently. Pin an id with `SchemaBinary.fieldId(n)` to survive a property rename or to resolve a hash collision.
- **`{ fingerprint: true }`** — positional layout plus an 8-byte layout hash. Peers need identical **encoded layouts**, not identical TypeScript definitions. A fingerprint mismatch fails decoding. The hash itself costs space, so small frames need not shrink.

```ts
import { Schema, Stream } from "effect"
import { SchemaBinary } from "effect/encoding"

// Payroll-run telemetry frame: compact binary between internal services.
const PayrollFrame = Schema.Struct({
  // fieldId pins the wire identity, so renaming `runId` later stays compatible.
  runId: Schema.String.pipe(SchemaBinary.fieldId(1)),
  employeeId: Schema.String,
  grossPay: Schema.Finite,
  netPay: Schema.Finite
})

// One value ↔ one frame: toCodec is an ordinary Schema codec to Uint8Array.
const codec = SchemaBinary.toCodec(PayrollFrame)
const oneFrame = Schema.encodeUnknownSync(codec)({
  runId: "run_2025_06",
  employeeId: "e1",
  grossPay: 8333.33,
  netPay: 6100
})
const roundTripped = Schema.decodeUnknownSync(codec)(oneFrame)

// Streams: encode typed frames to bytes for inter-service transport.
const packed = Stream.make(
  { runId: "run_2025_06", employeeId: "e1", grossPay: 8333.33, netPay: 6100.00 },
  { runId: "run_2025_06", employeeId: "e2", grossPay: 10000.00, netPay: 7300.00 }
).pipe(
  Stream.pipeThroughChannel(SchemaBinary.encode(PayrollFrame)()),
  Stream.runCollect // Array<Uint8Array>
)

// Decode incoming bytes back into typed records. Frames may be split across
// chunks or concatenated within one; bound the buffered frame for untrusted peers.
declare const binaryFrames: Stream.Stream<Uint8Array<ArrayBuffer>>
const payrollFrameCount = binaryFrames.pipe(
  Stream.pipeThroughChannel(SchemaBinary.decode(PayrollFrame, { maxFrameSize: 1024 * 1024 })()),
  Stream.runCount // count frames without collecting the entire connection
)
```

**Fixed-width integers.** Numbers and bigints use variable-length encodings by default, so small values stay small. `SchemaBinary.int32` and `uint32` (decoding to `number`) and `int64` and `uint64` (decoding to `bigint`) opt a field into four- or eight-byte little-endian integers, which is smaller for values that regularly need many varint bytes, such as hashes and full-range ids. They reject non-integers and out-of-range values instead of wrapping them. Switching an existing field between these schemas, `Schema.Int`, and `Schema.Number` changes its wire encoding: in the default mode the peer may silently decode a different value, while fingerprint mode rejects the mismatched layout.

```ts
import { Schema } from "effect"
import { SchemaBinary } from "effect/encoding"

const AuditRecord = Schema.Struct({
  contentHash: SchemaBinary.uint32,  // always four bytes on the wire
  sequence: SchemaBinary.uint64,     // a bigint in memory, eight bytes on the wire
  employeeId: Schema.String
})

const auditCodec = SchemaBinary.toCodec(AuditRecord)
const frame = Schema.encodeUnknownSync(auditCodec)({ contentHash: 0xdeadbeef, sequence: 42n, employeeId: "e1" })
```

**Decode limits and errors.** The channels report invalid values and malformed frames as `Schema.SchemaError`, in addition to upstream errors. Invalid layout configuration such as `fieldId(0)` can throw at construction. The decoder emits values completed before a bad frame and rejects an incomplete frame at EOF. `maxFrameSize` limits the declared frame payload on **decode only** and is unset by default. It does not limit how many frames arrive together. `SchemaBinary.duplex({ inputSchema, outputSchema })` wraps a bidirectional byte channel.

**Ownership.** Encoded frames can be views into a larger shared buffer. Use `bytes.slice()` for independent ownership, for example before transferring an `ArrayBuffer`. Keep input byte arrays unchanged until encoding finishes. `SchemaBinary.encoder(schema, { dictionary: true })` and a matching `SchemaBinary.parser` can share a string dictionary across frames. Both ends must opt in, the binary layer must be able to validate the schema on its own (otherwise construction throws), and frames now depend on earlier frames in order.

> **Warning:** Because the layout comes from the schema, the schema *is* the wire contract. In the default mode, evolve it compatibly (add optional fields, pin ids before renaming). In fingerprint mode, deploy both peers together. Data persisted by a pre-SchemaBinary EventLog journal is MessagePack and is not readable by the SchemaBinary codec.

**Use when** you need a compact, schema-validated binary frame format over a socket, worker, or file where human readability is not required and both ends share Effect schemas. Prefer `Ndjson` when the other side is not an Effect program or when frames must be inspectable.

**Protocol Buffers.** `effect/protobuf` reads and writes protobuf without generated code or `Schema`. The low-level reader and writer can throw. Registry construction and descriptor-based message encoding and decoding return a `Result`. All are synchronous and experimental.

## ProtobufWriter

`effect/protobuf/ProtobufWriter` — experimental

A chainable writer of the wire format. `ProtobufWriter.make()` returns a writer whose methods each return it: `tag(fieldNumber, wireType)` followed by a value writer — `int32`, `uint32`, `sint32`, the 64-bit variants (taking a `bigint`, an integer `number`, or a decimal string), `bool`, `fixed32`/`fixed64`, `float`, `double`, `string`, `bytes`, or `raw` for pre-encoded bytes. `fork()` / `join()` bracket a nested length-delimited message. `finish()` returns the bytes and resets the writer for the next message. `tag` throws a `RangeError` for a field number outside 1–536870911 or a wire type outside 0–5; `ProtobufWriter.WireType` names the six wire types.

Tags are checked, **values are not**. For example, `int32(1.5)` writes `1`, and out-of-range integers can wrap. Use `ProtobufMessage.encode` to reject invalid field values.

## ProtobufReader

`effect/protobuf/ProtobufReader` — experimental

The matching reader. `ProtobufReader.make(bytes)` borrows the bytes without copying (mutating them changes later reads). Loop `while (!reader.isDone())`, read a `tag()`, split it with `ProtobufReader.fieldNumber(tag)` / `wireType(tag)`, then read the value or `skip(tag)` a field you do not handle. `delimited()` reads a length prefix and returns a child reader bounded to that payload while advancing the parent past it — the way to read a nested message. `string()` rejects invalid UTF-8 unless `{ validateUtf8: false }`. Malformed input throws a `ProtobufReaderError` carrying the byte `offset`.

`bytes()` copies a length-delimited payload. `bytesView()` shares the input buffer. Check **both** field number and wire type before interpreting a payload.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { ProtobufReader, ProtobufWriter } from "effect/protobuf"

// message RaiseApproved { string employee_id = 1; int32 percent = 2; }
const bytes = ProtobufWriter.make()
  .tag(1, ProtobufWriter.WireType.Len).string("e-42")
  .tag(2, ProtobufWriter.WireType.Varint).int32(6)
  .finish()

const readRaise = (input: Uint8Array) => {
  const reader = ProtobufReader.make(input)
  let employeeId = ""
  let percent = 0
  while (!reader.isDone()) {
    const tag = reader.tag()
    const field = ProtobufReader.fieldNumber(tag)
    const wire = ProtobufReader.wireType(tag)
    if (field === 1 && wire === ProtobufReader.WireType.Len) {
      employeeId = reader.string()
    } else if (field === 2 && wire === ProtobufReader.WireType.Varint) {
      percent = reader.int32()
    } else {
      reader.skip(tag)
    }
  }
  return { employeeId, percent }
}

readRaise(bytes) // { employeeId: "e-42", percent: 6 }
```

## ProtobufDescriptor

`effect/protobuf/ProtobufDescriptor` — experimental

Resolves `FileDescriptorProto` values into a `Registry` that looks up messages, enums, services, and extensions by full name (`registry.getMessage("hr.v1.RaiseApproved")`). `ProtobufDescriptor.make(files)` takes the descriptor objects directly; `ProtobufDescriptor.fromFileDescriptorSet(bytes)` decodes the binary set that `protoc --descriptor_set_out` or `buf build` writes. Both return `Result<Registry, ProtobufDescriptorError>` and fail on missing dependencies or types, unsupported editions, and invalid layouts (duplicate names or numbers, bad map keys). proto2, proto3, and editions 2023, 2024, and 2026 are resolved, including field presence and `jstype` for 64-bit fields (`bigint` by default). Resolution is not a substitute for `protoc`'s validation of `.proto` source.

## ProtobufDescriptorProto

`effect/protobuf/ProtobufDescriptorProto` — experimental

The TypeScript types for Google's `descriptor.proto` — `FileDescriptorProto`, `DescriptorProto`, `FieldDescriptorProto`, and the rest, with snake_case names as in the schema — plus their resolved descriptors (`ProtobufDescriptorProto.FileDescriptorSet`, `descriptorFile`) for decoding descriptor bytes with `ProtobufMessage`. The wire itself uses field numbers. `ProtobufDescriptor` re-exports these types, so most code never imports this module directly.

## ProtobufMessage

`effect/protobuf/ProtobufMessage` — experimental

`ProtobufMessage.decode(descriptor, options?)` returns `(bytes) => Result<Message, ProtobufMessageError>`. Fields use their original names. Implicit-presence fields get zero values when absent; absent explicit-presence fields are omitted. A set oneof holds `{ _tag, value }`, tagged by the selected field name. Repeated fields become arrays, maps become string-keyed records and bytes are copied. For 64-bit integers prefer `bigint` to `JS_NUMBER` beyond the safe integer range.

`encode(descriptor, options?)` returns `(message) => Result<Uint8Array, ProtobufMessageError>`. It checks types, numeric ranges, closed enums, oneofs and required fields. Errors have a `path`; `maxDepth` defaults to 100. Decoding **preserves** unknown closed-enum numbers as unknown fields, but encoding rejects them as field values.

`ProtobufMessage.unknownFields` stores unrecognized wire fields and extensions. `getExtension` / `setExtension` access extensions. Known fields are written in number order, then unknown bytes: this is **not** a byte-for-byte round trip. Set `readUnknownFields: false` or `writeUnknownFields: false` to discard or omit them.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Result } from "effect"
import { ProtobufDescriptor, ProtobufMessage } from "effect/protobuf"

// raise.proto: package hr.v1; message RaiseApproved { string employee_id = 1; int32 percent = 2; }
const registry = Result.getOrThrow(ProtobufDescriptor.make([{
  name: "raise.proto",
  package: "hr.v1",
  syntax: "proto3",
  message_type: [{
    name: "RaiseApproved",
    field: [
      { name: "employee_id", number: 1, label: 1, type: 9 }, // optional string
      { name: "percent", number: 2, label: 1, type: 5 }      // optional int32
    ]
  }]
}]))

const RaiseApproved = registry.getMessage("hr.v1.RaiseApproved")!
const encodeRaise = ProtobufMessage.encode(RaiseApproved)
const decodeRaise = ProtobufMessage.decode(RaiseApproved)

const wire = encodeRaise({ employee_id: "e-42", percent: 6 }) // Result<Uint8Array, ProtobufMessageError>
const back = Result.flatMap(wire, decodeRaise)               // Result.succeed({ employee_id: "e-42", percent: 6 })
const rejected = Result.isFailure(encodeRaise({ employee_id: "e-42", percent: 1.5 })) // true: not an int32
```

The decoded `Message` is untyped (`{ readonly [key: string]: unknown }`); validate it with `Schema` before it reaches domain code. **Use when** you exchange protobuf messages with non-Effect services or read `.proto`-described data and have descriptors at runtime; prefer `SchemaBinary` when both ends are Effect programs that share schemas.

**Archive formats.** `Tar` and `Zip` are channels from bytes to entries (`{ header, body }`, where `body` is a `Stream<Uint8Array>`) and back. Neither touches the file system, and both share the same consumption rules.

> **Warning:** Read each decoded body in a **sequential** `Stream.mapEffect` before pulling the next entry. Running the same body again continues where you stopped; it does not rewind. Advancing skips the remaining bytes and invalidates the old body (`kind: "BodyConsumed"`). Closing the entry stream invalidates all bodies, so don't collect entries first or insert `buffer` or concurrent work before the reads.

Validate paths and link targets before writing to disk: they can be absolute or contain `..`, and an earlier symlink can redirect a later write. Both decoders drain and discard trailing input after the archive marker to preserve upstream completion. Bound the input separately from the expanded bodies.

## Tar

`effect/encoding/Tar` — unstable

`Tar.decode()` reads v7, USTAR, PAX extended headers (including global headers), GNU long names and links, and base-256 numbers; GNU sparse entries fail with an `Unsupported` `TarError`. `Tar.encode()` writes USTAR, adding a PAX header only for what USTAR cannot hold, and streams bodies without buffering them. Build entries with `Tar.file(path, content)`, `Tar.fileStream(path, size, body)` (note that `size` comes before the body), `Tar.directory`, `Tar.symlink`, and `Tar.hardlink`; unset options default to fixed modes, uid/gid `0`, and an epoch mtime, so archives are reproducible. It does not compress. The archive ends with the two zero blocks that mark end-of-archive; to produce one archive in several fragments, encode every fragment but the last with `Tar.encode({ omitEndOfArchive: true })` and the final one with `Tar.encode()`, then concatenate the bytes.

```ts
import { Effect, Stream } from "effect"
import { Tar } from "effect/encoding"

const archive = Stream.make(
  Tar.directory("reports/"),
  Tar.file("reports/q1.csv", "employeeId,salary\ne1,110000\n")
).pipe(Stream.pipeThroughChannel(Tar.encode()))

// Read each body inside mapEffect, while the entry stream is still running.
const listing = archive.pipe(
  Stream.pipeThroughChannel(Tar.decode()),
  Stream.mapEffect((entry) =>
    entry.body.pipe(
      Stream.runFold(() => 0, (total, part) => total + part.byteLength),
      Effect.map((bytes) => ({ path: entry.header.path, type: entry.header.type, bytes }))
    )
  ),
  Stream.runCollect
)
// [{ path: "reports/", type: "Directory", bytes: 0 }, { path: "reports/q1.csv", type: "File", bytes: 28 }]
```

A body that produces any byte count other than `header.size` fails encoding with a `SizeMismatch` `TarError`, so a streamed entry's size must be known up front. Other `TarError` kinds are `InvalidHeader`, `Truncated`, `Unsupported`, and `BodyConsumed`.

## Zip

`effect/encoding/Zip` — experimental

Streaming zip with stored and deflated entries and ZIP64 when sizes, offsets, or counts need it. `Zip.decode()` reads entries in archive order from their local headers — so an archive can be decoded as it arrives — and checks every body against its CRC-32 and sizes; it never reads the central directory, so `mode`, comments, and entries only the central directory lists are not reported. `Zip.encode()` writes each entry as it arrives and the central directory at the end. Build entries with `Zip.file(path, content, { method? })` (in memory, default `"Deflate"`; use `"Store"` for already-compressed content), `Zip.fileStream(path, body, options?)`, and `Zip.directory(path)`. Compression uses the runtime's `CompressionStream("deflate-raw")`. Encryption, other methods, and split archives are not supported.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Stream } from "effect"
import { Zip } from "effect/encoding"

const archive = Stream.make(
  Zip.directory("reports"), // a trailing "/" is added
  Zip.file("reports/q1.csv", "employeeId,salary\ne1,110000\n")
).pipe(Stream.pipeThroughChannel(Zip.encode()))

const listing = archive.pipe(
  Stream.pipeThroughChannel(Zip.decode()),
  Stream.mapEffect((entry) =>
    entry.body.pipe(
      Stream.runFold(() => 0, (total, part) => total + part.byteLength),
      Effect.map((bytes) => `${entry.header.path} (${entry.header.method}): ${bytes} bytes`)
    )
  ),
  Stream.runCollect
)
// ["reports/ (Store): 0 bytes", "reports/q1.csv (Deflate): 28 bytes"]
```

A stored `fileStream` requires `size`; for deflated streams it is optional and checked. When encoding, a deflated body with declared size up to 64 KiB is collected for compression. Central-directory metadata grows with the number of entries. A missing or failing compressor is a defect, not a `ZipError`; `Store` does not require it.

For untrusted archives, check `header.size` when present and limit actual decompressed bytes per entry and across the archive. Stop at an oversized entry rather than advancing: skipping still inflates the remainder. `ZipError` kinds are `InvalidHeader`, `InvalidData`, `Truncated`, `Checksum`, `SizeMismatch`, `Unsupported` and `BodyConsumed`. A full decode checks local entries, **not** whether the central directory agrees.

**Configuration formats.** The remaining parsers (`Ini`, `Toml`, `Yaml`, `Json5`, `Jsonc`) are synchronous, non-streaming functions that decode human-authored configuration text into unknown data. `Toml`, `Yaml`, `Json5`, and `Jsonc` return a `Result` with an `EncodingError`; `Ini` returns the value directly. Schema-decode their results before trusting them at an application boundary.

## Ini

`effect/encoding/Ini` — unstable

A small, dependency-free INI decoder used by the CLI configuration-file primitive. `Ini.parse(text)` returns a null-prototype record: dotted section names become nested records, `key[]` repetitions become arrays, and `true`, `false`, and `null` become scalars. Other values — including numbers — remain strings. Repeated sections merge, but a section whose name matches an earlier top-level key or array replaces that value with the section's record (even when the section is empty).

```ts
import { Ini } from "effect/encoding"

const config = Ini.parse(`
enabled=true
region[]=eu-west-1
region[]=eu-south-2

[database.pool]
size=10
`)
// { enabled: true, region: ["eu-west-1", "eu-south-2"],
//   database: { pool: { size: "10" } } }
```

Use for conventional INI configuration input. Parse is synchronous and deliberately returns `unknown` values; decode the result with `Schema` before using it as application config.

## Toml

`effect/encoding/Toml` — unstable

A focused TOML 1.1 parser (a superset of TOML 1.0) covering tables, dotted keys, arrays and inline tables — including multiline inline tables with comments and trailing commas — arrays of tables, multiline strings with the `\e` and `\xHH` escapes, numeric formats, and TOML date/time forms. `Toml.parse(text)` does not throw: it returns `Result<Record<string, unknown>, EncodingError>`, failing with an [`EncodingError`](../data/functional-toolkit#encodingerror) (`module: "Toml"`, `kind: "Decode"`, and a message carrying the line and column) for invalid input. Tables are null-prototype records. Offset date-times become JavaScript `Date`s; local dates and times remain strings, and a time written without seconds is normalized to `:00`, so `13:37` parses as `"13:37:00"`. The parser rejects what TOML forbids: duplicate keys and tables, extending an inline table or a statically defined array, out-of-range dates and times such as `1979-02-30` or `24:00:00`, integers outside JavaScript's safe range, raw control characters (including a bare carriage return), and non-scalar Unicode escapes.

```ts
import { Effect, Result } from "effect"
import { Toml } from "effect/encoding"

const parsed = Toml.parse(`
title = "Merit service"
ports = [8000, 8001]
[database]
enabled = true
credentials = { user = "service", roles = ["reader", "writer"] }
`)

if (Result.isSuccess(parsed)) {
  console.log(parsed.success.title) // "Merit service"
}

// Inside an effect, lift the Result: a failure becomes the typed EncodingError.
const loadConfig = (text: string) =>
  Effect.gen(function*() {
    const config = yield* Effect.fromResult(Toml.parse(text))
    return config
  })
```

> **Migration:** `Toml.parse` used to throw `SyntaxError`. Code that wrapped it in `try`/`catch` or `Effect.try` now receives a `Result` instead; branch on it, or lift it with `Effect.fromResult` to fail the effect with the `EncodingError`.

Use when the CLI or another trusted boundary accepts TOML. Validate the parsed record with `Schema` before trusting it.

## Yaml

`effect/encoding/Yaml` — unstable

A focused YAML 1.2 parser and printer for configuration. `Yaml.parse(text)` returns `Result<unknown, EncodingError>` (`module: "Yaml"`); `Yaml.parseAll(text)` parses a document stream separated by `---` / `...` into one value per document, with anchors scoped to each document. Plain scalars resolve with the **YAML 1.2 core schema**: `true` / `True` / `TRUE`, `null` / `~`, and decimal, `0o` octal, `0x` hex, and `.inf` / `.nan` numbers are typed, while YAML 1.1 spellings such as `yes`, `on`, `1_000`, and dates stay strings. The core tags `!!str`, `!!int`, `!!float`, `!!bool`, `!!null`, `!!seq`, and `!!map` are honored; any other tag fails. It supports block and flow collections (flow collections may span lines), compact nested sequences (`- - value`), quoted, multiline, and block scalars, anchors and aliases on values, and YAML 1.1 merge keys: an unquoted `<<` key merges a mapping, or a sequence of mappings, into the enclosing mapping, with explicit keys winning over merged ones and earlier merge sources over later ones; quote it (`"<<"`) to keep an ordinary key.

It fails instead of guessing: duplicate keys, invalid indentation, unknown aliases, a plain (unquoted) scalar with a colon followed by a space or the end of the value (`description: Use when: deploy`), explicit keys (`? key`), anchors or tags on keys, directives other than `%YAML 1.2` (which must be followed by `---`), and a second document passed to `parse`. Nesting is limited to 1000 collection levels and merges to 100,000 copied keys per document. Colons without a following space, as in `url: http://x.com` or `time: 12:30`, still parse as plain text.

```ts
import { Effect, Result } from "effect"
import { Yaml } from "effect/encoding"

const config = Yaml.parse(`
name: merit-service
enabled: true
legacyFlag: yes     # a string under the YAML 1.2 core schema, not a boolean
ports: [3000, 3001]
`)
// Result.succeed({ name: "merit-service", enabled: true, legacyFlag: "yes", ports: [3000, 3001] })

// Quote any value that contains ": " — unquoted, this fails with an EncodingError.
Result.isFailure(Yaml.parse(`description: Use when: a manager disputes a rating`)) // true

// A merge key reuses shared settings; the explicit `size` wins over the merged one.
const environments = Yaml.parse(`
defaults: &defaults
  region: eu-west-1
  size: 1
production:
  <<: *defaults
  size: 3
`)

// Several documents need parseAll; inside an effect, lift the Result.
const loadManifests = (text: string) => Effect.fromResult(Yaml.parseAll(text))

// Printing: block style, strings quoted whenever parsing would read them back differently.
Yaml.stringify({ name: "merit", version: "1", when: "yes" })
// Result.succeed('name: merit\nversion: "1"\nwhen: "yes"\n')
```

`Yaml.stringify(value, { indent? })` and `Yaml.stringifyAll(values)` print JSON-like values (`null`, booleans, numbers, strings, arrays, plain objects) as block-style YAML that `parse` reads back unchanged, applying `toJSON` and omitting `undefined` properties like `JSON.stringify`; bigints, functions, class instances without `toJSON`, and cycles fail with an `EncodingError` naming the value's path. Comments and formatting are not retained.

> **Migration:** `Yaml.parse` used to return `unknown` and throw `SyntaxError`; it now returns a `Result`, so lift it with `Effect.fromResult` or branch on it. Scalar resolution follows the YAML 1.2 core schema, so values a YAML 1.1 reader typed — `yes`/`no`/`on`/`off`, `1_000` — now stay strings; quote values and keys whose literal text must be preserved. Unsupported tags, key properties, ambiguous collection syntax, other directives, and multi-document input now fail instead of being misread; use `Yaml.parseAll` for document streams. Only spaces and tabs count as YAML white space, so a no-break space (U+00A0) is kept as content: `a:\u00a01` is the string `"a:\u00a01"`, not a mapping.

Numbers use JavaScript `number` semantics. Unlike `Toml.parse`, this parser can silently round integers outside the safe range. Quote long identifiers and decode them as strings; schema validation after parsing cannot recover lost digits.

## Json5

`effect/encoding/Json5` — unstable

A dependency-free [JSON5](https://spec.json5.org/) parser for hand-edited configuration. `Json5.parse(text)` returns `Result<unknown, EncodingError>`, failing with an [`EncodingError`](../data/functional-toolkit#encodingerror) (`module: "Json5"`, `kind: "Decode"`) whose message gives the line and column but never repeats the input. Beyond JSON it accepts comments, trailing commas, unquoted identifier keys, single-quoted strings, hexadecimal numbers, `Infinity`, and `NaN`. A duplicate key keeps its last value, and a `__proto__` key becomes an ordinary own property instead of replacing the prototype. There is no reviver argument.

```ts
import { Effect, Result } from "effect"
import { Json5 } from "effect/encoding"

const parsed = Json5.parse(`{
  // reviewers per cycle
  service: 'merit-review',
  ports: [8000, 8001,],
}`)

if (Result.isSuccess(parsed)) {
  console.log(parsed.success) // { service: "merit-review", ports: [8000, 8001] }
}

Result.isFailure(Json5.parse("{ port: }")) // true: "Invalid JSON5 at line 1, column 9"

// Inside an effect, lift the Result so the EncodingError lands in the error channel.
const loadConfig = (text: string) => Effect.fromResult(Json5.parse(text))
```

## Jsonc

`effect/encoding/Jsonc` — unstable

JSON with comments, the format of `tsconfig.json` and editor settings files. `Jsonc.parse(text)` returns `Result<unknown, EncodingError>` (`module: "Jsonc"`) and accepts exactly what `JSON.parse` accepts once line and block comments are removed, plus one leading BOM. Unlike JSON5 it rejects trailing commas and every other extension, and duplicate keys and `__proto__` follow `JSON.parse`. Error positions are one-based lines and columns in UTF-16 code units, and the message does not include the input.

```ts
import { Result } from "effect"
import { Jsonc } from "effect/encoding"

Jsonc.parse(`{ "strict": true /* required */ } // trailing comment`) // Result.succeed({ strict: true })
Result.isFailure(Jsonc.parse(`{ "strict": true, }`))              // true: trailing commas are not JSONC
```

Use `Json5` when people write the file by hand and expect JavaScript-like syntax, `Jsonc` when the file must stay readable by `JSON.parse`-based tools after comments are stripped. Both return `unknown`: decode the result with `Schema` before using it as application config.
