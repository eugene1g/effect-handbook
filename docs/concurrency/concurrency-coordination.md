# Concurrency & Coordination

Effect's coordination primitives let fibers share permits, queues, broadcasts, pooled resources, and replaceable scoped values without abandoning typed errors or structured concurrency. Start with `Semaphore`, `Queue`, or `PubSub`; use the partitioned, reference-counted, and scoped variants when ownership or lifecycle becomes the harder part.

> **Official guides:** the Semaphore, Queue, and PubSub guides are linked from the matching sections below. These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

Fork variants and fiber ownership live in [Fibers, Scopes & Runtimes](../foundations/fibers-scopes-runtimes#fiber); stream-level buffering and backpressure live in [Streaming & Channels](./streaming-channels#stream). This page covers what happens *between* fibers: who waits, who is told "no", and what is lost.

## Semaphore

`effect/Semaphore` — stable

A counting semaphore limits **simultaneous work**, not requests per second. Five permits can admit hundreds of short calls in a second; use a [RateLimiter](../tooling/persistence#ratelimiter) for a time-based quota. `sem.resize(n)` changes the total without revoking permits already held.

`sem.withPermits(n)(effect)` waits for n permits, runs the effect, and releases them on success, failure, or interruption. `sem.withPermit(effect)` takes one permit; it gives mutual exclusion only if the semaphore has one permit. Blocking acquisitions serve the first queued request that fits. A smaller request can overtake a larger one that cannot yet fit. Non-blocking `withPermitsIfAvailable` and `takeIfAvailable` check the free count directly, without respecting the waiter queue.

For a lower-level protocol, `take(n)` manually acquires permits and `release(n)` returns them; `takeIfAvailable(n)` returns `false` immediately without acquiring when the count is unavailable. Prefer the bracketed `with*` helpers unless ownership genuinely spans multiple operations, because manual acquisition must be released on every exit. When the permits should live as long as a `Scope` — a lease held across several steps of a scoped workflow — use `Semaphore.takeScoped(sem, n)` (or `sem.takeScoped(n)`): it waits interruptibly, then takes the permits and registers their release on the scope in one uninterruptible step, so acquired permits are always returned when the scope closes.

```ts
import { Effect, Semaphore } from "effect"

// This HRIS client may have at most 5 outstanding requests.
const program = Effect.gen(function*() {
  const sem = yield* Semaphore.make(5)

  // sem.withPermit(task) acquires 1 permit, runs the task, then releases.
  const fetchEmployee = (id: string) =>
    sem.withPermit(Effect.gen(function*() {
      yield* Effect.log(`fetching employee ${id} from HRIS`)
      // ... real HRIS HTTP call here
      return { id, name: "Alice Example", level: 6 }
    }))

  // Fire 20 lookups at once; at most 5 hit the HRIS simultaneously.
  const ids = Array.from({ length: 20 }, (_, i) => `emp-${i}`)
  const employees = yield* Effect.all(ids.map(fetchEmployee), { concurrency: "unbounded" })
  yield* Effect.log(`loaded ${employees.length} employees`)
})
```

Two placement rules decide whether a semaphore enforces anything:

- **Share one semaphore value among every caller that participates in the limit.** A semaphore constructed inside the job gives each job its own permits and limits nothing; build it once in a Layer or the wiring code and pass it down.
- **Wrap the scarce call only.** Parsing, validation, and mapping that happen before or after the HRIS request do not consume the quota, so holding a permit across them lowers throughput without protecting anything.

> **Note:** The collection above bounds the number of callers at 20. Over a large input, `concurrency: "unbounded"` can leave a fiber waiting for every call beyond the first five. Bound the traversal too, or use a `Stream` for an incremental source. The semaphore limits the work inside it, not the number of callers waiting outside.

For the non-blocking variant:

```ts
import { Effect, Option, Semaphore } from "effect"

// Try to push a real-time payroll recalculation — skip if the slot is taken.
const tryRecalculate = (sem: Semaphore.Semaphore, employeeId: string) =>
  sem.withPermitsIfAvailable(1)(
    Effect.log(`recalculating payroll for ${employeeId}`)
  )

const program = Effect.gen(function*() {
  const sem = yield* Semaphore.make(1)
  const result = yield* tryRecalculate(sem, "emp-42")
  // Option.Some(void) if a permit was free; Option.None if the slot was busy
  yield* Effect.log(Option.isSome(result) ? "recalculated" : "skipped — already running")
})
```

**Tracing the wait, not the work.** `Semaphore.withPermitsTraced(sem, permits, spanName, options?)` returns a wrapper like `withPermits` that also records a child span named `spanName` — but only when the acquisition has to queue. The span ends as soon as the permits are acquired (or the wait is interrupted) and never wraps the guarded effect, so a trace shows contention separately from the work. Pass the semaphore returned by `Semaphore.make` / `makeUnsafe`, not a wrapper object that forwards its methods: tracing observes the semaphore's own wait queue.

```ts
import { Effect, Semaphore } from "effect"

declare const hrisLimit: Semaphore.Semaphore
declare const callHris: (id: string) => Effect.Effect<{ readonly id: string }>

// "hris.permit-wait" appears in the trace only for calls that had to queue.
const fetchEmployee = Effect.fn("fetchEmployee")((id: string) =>
  callHris(id).pipe(Semaphore.withPermitsTraced(hrisLimit, 1, "hris.permit-wait"))
)
```

`Semaphore.isSemaphore(u)` narrows an unknown value, for example the object a [Supervisor](../foundations/fibers-scopes-runtimes#supervisor) reports a fiber blocked on.

Use when you need global concurrency limiting — "at most N concurrent fibers" — across many fibers sharing one semaphore.

Official guide: [Semaphore](https://effect.website/docs/v4/concurrency/semaphore).

## PartitionedSemaphore

`effect/PartitionedSemaphore` — unstable

A semaphore with a shared permit pool where waiters are grouped by a partition key. Released permits are distributed to waiting partitions in round-robin order (not global FIFO), preventing any one busy partition from starving others. A waiter that needs several permits is completed before the rotation moves on, so multi-permit waiters in different partitions cannot deadlock by each holding part of what they need.

`PartitionedSemaphore.make<K>({ permits })` sets the shared capacity; `K` is the key type. `take`, `withPermit`, and `withPermits` take a key first; `release` and `withPermitsIfAvailable` do not. Validate capacity as a positive integer: `NaN` and positive infinity bypass limiting. Asking for more than a finite total with a blocking operation can stall the entire rotation.

```ts
import { Effect, PartitionedSemaphore } from "effect"

// 10 shared HRIS API permits split fairly across department IDs.
const program = Effect.gen(function*() {
  const sem = yield* PartitionedSemaphore.make<string>({ permits: 10 })

  // sem.withPermit(key) acquires 1 permit for that partition key.
  const fetchPayrollForDept = (deptId: string, work: Effect.Effect<void>) =>
    sem.withPermit(deptId)(work)

  // All three fit immediately. Rotation matters only when requests queue.
  yield* Effect.all([
    fetchPayrollForDept("engineering", Effect.log("eng: bulk adjustment")),
    fetchPayrollForDept("engineering", Effect.log("eng: another adjustment")),
    fetchPayrollForDept("facilities",  Effect.log("fac: quick adjustment"))
  ], { concurrency: "unbounded" })
})
```

`sem.withPermits(key, n)(effect)` acquires n permits for a key. `withPermitsIfAvailable` remains available for non-blocking checks against the shared pool without a partition key. `PartitionedSemaphore.isPartitionedSemaphore(u)` narrows an unknown value.

> **Note:** The key buys fairness, not isolation. Every partition draws from the same `permits` total, so one tenant can still hold all ten permits while nobody else is waiting. When each tenant needs its own independent ceiling, keep one plain `Semaphore` per key instead.

Use when a shared resource has multiple independent consumer categories and fairness across groups (not a single FIFO line) is required.

## Queue

`effect/Queue` — stable

A fiber-safe FIFO queue for passing values from producers to consumers. Takers compete: removing an item gives it to **one** taker, not every taker. There is no acknowledgment or automatic redelivery if that taker fails.

**Decide what happens when the queue is full before you pick a constructor.** Overflow behavior is part of the queue's contract, not a tuning knob:

| Constructor | When full | What the producer observes | What is lost | Choose when |
| --- | --- | --- | --- | --- |
| `Queue.bounded(n)` | `offer` suspends until a consumer frees a slot | The producing fiber waits; `offer` then returns `true` | Nothing | Every value must be processed and the producer is an Effect that can wait |
| `Queue.dropping(n)` | The new value is rejected | `offer` returns `false`; `offerAll` returns the rejected remainder | The newest values | Shedding load is an accepted policy and you count what was shed |
| `Queue.sliding(n)` | The oldest buffered value is evicted | `offer` returns `true` — the eviction is **not** reported | The oldest values | Only the latest state matters (progress, presence, prices) |
| `Queue.unbounded()` | Never full | `offer` returns `true` while open | Nothing, until memory runs out | The producer is already bounded by something else you can name |

`Queue.make({ capacity, strategy })` defaults to unbounded capacity and `"suspend"`. In every variant a **new** `offer` returns `false` after `end`, `fail`, `interrupt`, or `shutdown`.

**Zero capacity means handoff.** `Queue.bounded(0)` suspends an offer when no taker is waiting. A waiting taker allows a handoff, not a guarantee that its handler has run. `Queue.dropping(0)` rejects when no taker is waiting; `Queue.sliding(0)` keeps the newest values for waiting takers and silently discards the rest, still returning `true`.

**Bound the batch too.** `Queue.offerAll` traverses the whole iterable, buffering what fits and retaining the remainder while a bounded offer waits. It copies buffered elements, not the objects they reference. Feed large sources one item or one bounded page at a time rather than passing a huge or infinite iterable.

```ts
import { Cause, Effect, Queue } from "effect"

// A finite batch: one producer and one collecting consumer.
const program = Effect.gen(function*() {
  // 500-slot bounded queue; producer back-pressures when full
  const queue = yield* Queue.bounded<string, Cause.Done>(500)

  // Producer fiber: enqueue employee IDs for this pay cycle, then signal done
  yield* Effect.forkChild(Effect.gen(function*() {
    const employeeIds = ["emp-001", "emp-002", "emp-003"] // from HRIS in practice
    yield* Queue.offerAll(queue, employeeIds)
    yield* Queue.end(queue)
  }))

  // Consumer: drain all items until the queue signals Done
  const ids = yield* Queue.collect(queue)
  yield* Effect.log(`payroll batch received: ${ids.length} employees`)
})
```

`Queue` splits into `Enqueue` (write-only) and `Dequeue` (read-only) interfaces. Use `Queue.asEnqueue(q)` for producers and `Queue.asDequeue(q)` for consumers. Consume as a `Stream` with `Stream.fromQueue(queue)`; the stream ends when the queue ends.

### Consuming: the consumer picks its waiting policy

| Operator | Waits? | Returns |
| --- | --- | --- |
| `Queue.take(q)` | Until one value is available | `A`; fails with the queue's terminal error (`Cause.Done` after `end`) |
| `Queue.takeBetween(q, min, max)` | Until the minimum fits (see below) | At most `max` values; with `min` of `1` it is the "batch whatever is ready" operator |
| `Queue.takeN(q, n)` | As `takeBetween(q, n, n)` | Up to `n` values; capacity and closing can both shorten the batch |
| `Queue.takeAll(q)` | Until at least one is available | A non-empty array of everything buffered (`takeBetween(q, 1, Infinity)`) |
| `Queue.poll(q)` | Never | `Option<A>`; `None` when empty or finished |
| `Queue.clear(q)` | Never | Drains the current buffer; `[]` if empty or normally ended; propagates terminal failure or interruption |
| `Queue.peek(q)` | Until a value is buffered | The head without removing it; cannot see a pending rendezvous offer |
| `Queue.collect(q)` | Until the queue ends | Every value until `Cause.Done`; a queue failure fails the effect |

**An open queue caps the minimum at its capacity.** With a two-slot queue, `takeN(q, 5)` waits for two items and returns those two. A rendezvous queue can satisfy a batch take with one pending offer. For `takeBetween`, use `1 <= min <= max`; a zero minimum returns `[]` even when data is ready. Use `clear` for a non-waiting drain.

Once closing, even one remaining item satisfies the minimum. The last take delivers its value before notifying `Queue.await` waiters. Subsequent takes fail with `Cause.Done` after `end` or the terminal cause otherwise. `poll` hides **all** terminal outcomes as `None`; use `take` if failures matter.

`Queue.size(q)` and `Queue.isFull(q)` are snapshots for metrics and tests, not coordination: another fiber can change the answer before you act on it. After `Queue.end`, `size` keeps reporting the buffered values until consumers drain them.

```ts
import { Effect, Queue } from "effect"

// A payroll exporter that writes whatever is ready, up to 50 rows per batch.
const exportReadyRows = Effect.gen(function*() {
  const rows = yield* Queue.bounded<string>(500)
  yield* Queue.offerAll(rows, ["emp-001", "emp-002", "emp-003"])

  const probe = yield* Queue.poll(rows)               // Option.some("emp-001") — never waits
  const batch = yield* Queue.takeBetween(rows, 1, 50) // ["emp-002", "emp-003"] — waits only for the first
  const leftovers = yield* Queue.clear(rows)          // [] — nothing buffered, returns immediately
  return { probe, batch, leftovers }
})
```

> **Note:** `Queue.offerUnsafe` appends synchronously and releases waiting takers on a scheduled task. `Queue.flush(q)` (or `Queue.flushUnsafe(q)`) runs that release pass immediately — useful in an adapter that offers from a synchronous callback and wants consumers woken before it returns.

### Put queue roles in function signatures

**Producers accept `Queue.Enqueue<A, E>`, consumers accept `Queue.Dequeue<A, E>`, and only the wiring code sees the full `Queue`.** `Queue.offer` takes an `Enqueue` and `Queue.take` takes a `Dequeue`, so the compiler enforces the protocol: a scheduler cannot take work back, and a worker cannot quietly enqueue follow-up jobs. A full `Queue` is assignable to either role, so call sites need no conversion.

`Stream.fromQueue` and `Queue.collect` are the default consumers. When a worker needs a bespoke loop, take in a `while (true)` and close the loop on `Cause.Done`: `Queue.end` lets buffered values drain, the next `take` fails with `Cause.Done`, and `Effect.catchIf(Cause.isDone, …)` removes it from the error channel.

```ts
import { Cause, Effect, Fiber, Queue } from "effect"

interface RaiseApproval {
  readonly employeeId: string
  readonly amountUsd: number
}

// Write-only role: this function cannot take from the queue.
const produce = (
  outbox: Queue.Enqueue<RaiseApproval, Cause.Done>,
  approvals: ReadonlyArray<RaiseApproval>
) =>
  Queue.offerAll(outbox, approvals).pipe(
    Effect.andThen(Queue.end(outbox))
  )

// Read-only role: this function cannot offer follow-up work.
const consume = (
  inbox: Queue.Dequeue<RaiseApproval, Cause.Done>,
  handle: (approval: RaiseApproval) => Effect.Effect<void>
) =>
  Effect.gen(function*() {
    while (true) {
      yield* handle(yield* Queue.take(inbox))
    }
  }).pipe(
    // Done is the protocol's normal ending, not a failure of this worker.
    Effect.catchIf(Cause.isDone, () => Effect.void)
  )

// Only the wiring code holds the full Queue.
const program = Effect.gen(function*() {
  const queue = yield* Queue.bounded<RaiseApproval, Cause.Done>(64)
  const worker = yield* consume(queue, (approval) =>
    Effect.log(`applying raise for ${approval.employeeId}`)
  ).pipe(Effect.forkChild)

  yield* produce(queue, [
    { employeeId: "emp-001", amountUsd: 4_000 },
    { employeeId: "emp-002", amountUsd: 2_500 }
  ])
  yield* Fiber.join(worker) // join before the owning scope exits
})
```

### Make loss observable

**A suspend strategy only exerts pressure on a producer that is itself an Effect and can wait on `Queue.offer`.** A synchronous callback — a driver hook, an event emitter, a webhook SDK listener — cannot wait. `Queue.offerUnsafe` on a full `bounded` queue does not suspend anyone; it returns `false` and the value is gone. Any bounded buffer in front of such a producer is therefore a loss policy whether or not it is named one, so do not describe that adapter as backpressured.

The practice: choose `dropping` or `sliding` explicitly, count what was shed, and document the loss.

- **Dropping:** the boolean from `offer` / `offerUnsafe` is the signal.
- **Sliding:** for positive capacity, check `Queue.isFullUnsafe` immediately before `Queue.offerUnsafe` in the same synchronous callback. If full and the offer returns `true`, it evicted one value. `false` means the queue was already closed to offers.

```ts
import { Effect, Metric, Queue } from "effect"

interface HrisChange {
  readonly employeeId: string
}

// The HRIS SDK pushes changes through a listener it never awaits.
declare const onHrisChange: (listener: (change: HrisChange) => void) => () => void

const shed = Metric.counter("hris_changes_shed_total", { incremental: true })

const hrisChanges = Effect.gen(function*() {
  const changes = yield* Queue.dropping<HrisChange>(1_024)
  const context = yield* Effect.context<never>()

  yield* Effect.acquireRelease(
    Effect.sync(() => onHrisChange((change) => {
      if (!Queue.offerUnsafe(changes, change)) {
        shed.updateUnsafe(1, context) // loss is a metric, not a silent overflow
      }
    })),
    (unsubscribe) => Effect.sync(unsubscribe)
  )

  // Consumers only ever see the read side.
  return Queue.asDequeue(changes)
})

// An Effect producer can use the same signal without the unsafe API.
const offerOrCount = <A>(queue: Queue.Enqueue<A>, value: A) =>
  Queue.offer(queue, value).pipe(
    Effect.tap((accepted) => accepted ? Effect.void : Metric.update(shed, 1))
  )
```

"No loss" plus "the producer cannot slow down" is inconsistent without durable storage or admission control upstream. `Stream.callback` builds the same kind of queue from its `{ bufferSize, strategy }` options; see [Streaming & Channels](./streaming-channels#stream) for the stream-side policy.

### Queue lifecycle: who ends it, and what a failure does

Decide three things when you create a queue: who owns it and its worker fibers, who signals the end, and whether shutdown drains or discards.

- **Closing rejects new offers, not ones already waiting.** `Queue.end`, `Queue.fail`, `Queue.failCause`, and `Queue.interrupt` let consumers take both buffered data and pending offers. Interrupting a blocked producer withdraws its unaccepted remainder. `Queue.await` waits for the terminal state, succeeds on `Cause.Done`, and propagates other causes. It does **not** wait for handlers to finish: join the workers for that.
- **A producer failure must not strand consumers.** A consumer blocked in `take` learns nothing from a producer fiber that died. Propagate a terminal signal: `Queue.end` for normal completion, `Queue.fail(q, error)` for a typed failure (both let buffered values drain first), or wrap the producer with `Queue.into(q)`, which ends the queue on success and fails it with the producer's cause otherwise.
- **`Queue.shutdown` discards the buffer.** On an open queue it interrupts pending takers and `Queue.await` callers, but pending single offers succeed with `false` and batch offers return their unaccepted suffix. If the queue was already closing via `end`/`fail`, shutdown preserves that terminal cause instead of replacing it with interruption. Reserve it for abandoning work. It returns `true` if this call did the shutting down, `false` if the queue had already completed — useful for "am I the one who closed it?" cleanup races. `Queue.shutdownUnsafe` is the synchronous variant for callback contexts that cannot run an Effect. The full termination table is in [Structured Concurrency Through a Bounded Worker](../deep-dives/structured-concurrency-through-a-bounded-worker).
- **Test with capacity `1`.** Large buffers hide deadlocks and ordering bugs that a one-slot queue exposes immediately. Also interrupt a blocked `offer` and a blocked `take` and assert the next value still reaches a live consumer.
- **An in-memory queue is lost with the process.** Work that must survive a restart belongs in [PersistedQueue](../tooling/persistence#persistedqueue) or an outbox table.

```ts
import { Cause, Effect, Queue, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { status: Schema.Int }
) {}

declare const loadEmployeeIds: Effect.Effect<ReadonlyArray<string>, HrisUnavailable>

const program = Effect.gen(function*() {
  const queue = yield* Queue.bounded<string, HrisUnavailable | Cause.Done>(100)

  // Success ends the queue; HrisUnavailable fails it. Either way consumers wake up.
  yield* loadEmployeeIds.pipe(
    Effect.flatMap((ids) => Queue.offerAll(queue, ids)),
    Queue.into(queue),
    Effect.forkChild
  )

  // Every id, or the producer's HrisUnavailable — never a consumer that waits forever.
  return yield* Queue.collect(queue)
})
```

Smells worth a second look in review: `Queue.unbounded` chosen because a test hung, "exactly once" inferred from one happy-path run, and a poison job re-offered to the same in-memory queue forever.

Use for producer-consumer decoupling with back-pressure inside a single process: batch pipelines, worker pools, actor-style mailboxes, rate-limited ingestion.

Official guides: [Queue](https://effect.website/docs/v4/concurrency/queue) (its `takeAll` description and `takeUpTo` heading do not match this edition's tagged source — use the table above — and it predates the `Queue<A, E>` completion protocol); the callback constructor in [Creating Streams](https://effect.website/docs/v4/stream/creating) drives the same `offerUnsafe` / `endUnsafe` / `failCauseUnsafe` API.

## PubSub

`effect/PubSub` — stable

An in-process publish/subscribe bus. Each active subscriber reads accepted messages at its own pace, subject to the overflow policy. Subscribers share the values, not deep copies. Late subscribers miss messages unless a replay buffer is configured.

Subscriptions are scoped: `PubSub.subscribe` returns a `Subscription` cleaned up when the surrounding scope closes. Use `Stream.fromPubSub(pubsub)` for managed subscribe/unsubscribe lifecycle.

```ts
import { Context, Effect, Layer, PubSub, Stream } from "effect"

// Domain event for the annual merit cycle
type MeritCycleEvent =
  | { readonly _tag: "CycleOpened";  readonly cycleId: string; readonly budgetUsd: number }
  | { readonly _tag: "RaiseApproved"; readonly cycleId: string; readonly employeeId: string }
  | { readonly _tag: "CycleClosed";  readonly cycleId: string }

// Expose the PubSub as an Effect service
export class MeritCycleEvents extends Context.Service<MeritCycleEvents, {
  publish(event: MeritCycleEvent): Effect.Effect<void>
  readonly subscribe: Stream.Stream<MeritCycleEvent>
}>()("hr/MeritCycleEvents") {
  static readonly layer = Layer.effect(
    MeritCycleEvents,
    Effect.gen(function*() {
      const pubsub = yield* PubSub.bounded<MeritCycleEvent>({
        capacity: 256,
        replay: 50  // late subscribers see the last 50 events on connect
      })

      // Shut down the bus when the layer is released
      yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub))

      const publish = Effect.fn("MeritCycleEvents.publish")(function*(event: MeritCycleEvent) {
        yield* PubSub.publish(pubsub, event)
      })

      // Each run of this stream opens its own subscription.
      const subscribe = Stream.fromPubSub(pubsub)

      return MeritCycleEvents.of({ publish, subscribe })
    })
  )
}

// Subscriber: notify managers when a raise for one of their reports is approved
const managerNotifier = Effect.gen(function*() {
  const events = yield* MeritCycleEvents
  yield* events.subscribe.pipe(
    Stream.filter((e) => e._tag === "RaiseApproved"),
    Stream.tap((e) => Effect.log(`raise approved for employee ${e.employeeId}`)),
    Stream.runDrain
  )
})
```

### Delivery semantics: Queue or PubSub

Name the delivery you need before choosing; most "missing event" and "duplicated work" bugs come from picking the wrong column.

| Question | `Queue` | `PubSub` |
| --- | --- | --- |
| Who receives a value? | Competing takers split the work | All active subscribers can take the same message |
| A consumer joins late | It takes whatever is still buffered | It sees only later messages, plus the last `replay` messages if configured |
| Nobody is listening | Values wait subject to capacity and strategy | On an open bus, `publish` returns `true` and the message is discarded (only a replay buffer keeps it) |
| One consumer is slow | The others keep taking | The slowest subscriber fills the shared buffer and triggers the overflow strategy for everyone |
| How it ends | `end` / `fail` let consumers drain, then takers see `Cause.Done` or the error | `PubSub.end(bus, finalValue)` supplies a sticky **value**; `PubSub.shutdown` interrupts takes instead |
| Durability | In memory; gone on restart | In memory; gone on restart — not an event log |

**`PubSub.end` does not finish `Stream.fromPubSub`.** Current subscribers drain their backlog and late ones get any replay. After that, `take` returns `finalValue` **every time**. `takeAll` and `takeBetween` can deliver it too; `takeUpTo` never does. Use a distinct terminal variant and `Stream.takeUntil` or the `Take` protocol (`Stream.fromPubSubTake`). `end` rejects pending backpressured publishes and new publishes with `false`. `shutdown` instead interrupts direct takes; `Stream.fromPubSub` translates subscription interruption into stream completion.

### Overflow strategies and the publish result

`PubSub.bounded` suspends publishers while any subscriber lags by a full buffer. `PubSub.dropping` discards the new message for everyone and `publish` returns `false`. `PubSub.sliding` evicts the oldest message — only lagging subscribers miss it — and `publish` still returns `true`. `PubSub.unbounded` never pushes back and grows with the slowest subscriber.

**A synchronous callback changes the policy.** `PubSub.publishUnsafe` only tries the immediate publish. When full it returns `false` even on a **sliding** bus: unlike `Queue.offerUnsafe` it does not evict to make space. Count rejections. After `shutdown`, new publishes return `false`.

### Reading a subscription directly

`Stream.fromPubSub` is the default consumer. Tests, batch readers, and load-shedding code sometimes need the lower-level protocol: open a scoped `PubSub.Subscription` **first**, then publish, then read. A subscription is not a `Queue.Dequeue`; read it with `PubSub.take` (waits for one), `PubSub.takeAll` (waits for at least one), `PubSub.takeBetween(sub, min, max)`, `PubSub.takeUpTo(sub, max)` (never waits, may return `[]`), and `PubSub.remaining(sub)`. Wrap one as a stream with `Stream.fromSubscription`.

```ts
import { Effect, Metric, PubSub } from "effect"

const dropped = Metric.counter("merit_events_dropped_total", { incremental: true })

// Publish, and turn a shed message into a number someone can alert on.
const publishOrCount = <A>(bus: PubSub.PubSub<A>, event: A) =>
  PubSub.publish(bus, event).pipe(
    Effect.tap((accepted) => accepted ? Effect.void : Metric.update(dropped, 1))
  )

const program = Effect.scoped(Effect.gen(function*() {
  const bus = yield* PubSub.dropping<string>(1)
  const inbox = yield* PubSub.subscribe(bus) // subscribe before publishing

  const kept = yield* publishOrCount(bus, "cycle-opened") // true
  const shed = yield* publishOrCount(bus, "cycle-closed") // false: buffer full, counted
  const first = yield* PubSub.take(inbox)                 // "cycle-opened"
  const pending = yield* PubSub.remaining(inbox)          // 0

  return { kept, shed, first, pending }
}))
```

`PubSub.publishAll(bus, events)` publishes a batch. `PubSub.capacity(bus)` is a plain number, while `PubSub.size(bus)` is an effect that reports messages still held for at least one subscriber. `PubSub.shutdown` interrupts every pending `take`; observe it with `PubSub.isShutdown` or `PubSub.awaitShutdown`. `PubSub.isPubSub(u)` narrows an unknown value, and `PubSub.isSubscription(u)` narrows a subscription. A `capacity` of `Infinity` on `bounded`/`dropping`/`sliding` behaves like `PubSub.unbounded` — it never pushes back. Passing `NaN` or a fractional capacity (e.g. `1.5`) is rejected to prevent nonterminating batch publication; use a positive integer or `Infinity`.

### Proving a subscription did not leak

A scoped subscription is a claim you can test: once the subscribing scope closes, the bus must hold nothing on behalf of the departed subscriber. `PubSub.size` returning to its baseline is a cheap regression test for listener-array style leaks.

```ts
import { assert, it } from "@effect/vitest"
import { Effect, PubSub } from "effect"

it.effect("a closed subscription retains nothing", () =>
  Effect.gen(function*() {
    const bus = yield* PubSub.bounded<string>(16)

    yield* Effect.scoped(Effect.gen(function*() {
      yield* PubSub.subscribe(bus)
      yield* PubSub.publish(bus, "cycle-opened")
      assert.strictEqual(yield* PubSub.size(bus), 1) // held for the live subscriber
    }))

    yield* PubSub.publish(bus, "cycle-closed")
    assert.strictEqual(yield* PubSub.size(bus), 0) // nobody left to hold it for
  }))
```

Use for one-to-many event fan-out within a process where multiple independent consumers should each see every message.

Official guide: [PubSub](https://effect.website/docs/v4/concurrency/pubsub) (its prose calls the subscription a `Dequeue`; this edition's tagged source returns a `PubSub.Subscription` read with `PubSub.take`, and the guide omits the `{ capacity, replay }` constructor form).

## Pool

`effect/Pool` — stable

A managed pool of scoped resources. A fixed pool starts acquiring its configured size at construction; an elastic pool starts with `min` and grows toward `max` on demand. Construction does not wait for every acquisition to succeed. `Pool.invalidate` keeps a broken item out of circulation.

| Constructor | When to use |
| --- | --- |
| `Pool.make({ acquire, size })` | Fixed-size pool. Items are acquired eagerly up to `size`. Requires a `Scope`. |
| `Pool.makeWithTTL({ acquire, min, max, timeToLive })` | Elastic pool. Grows to `max` under load; shrinks idle items after TTL. Requires a `Scope`. |
| `Pool.makeWithStrategy({ ... })` | Full control over resizing and reclamation via a custom `Strategy`. Requires a `Scope`. |

```ts
import { Context, Duration, Effect, Layer, Pool, Scope } from "effect"

// A thin wrapper around a live HRIS HTTP session
interface HrisConnection {
  readonly fetchEmployee: (id: string) => Effect.Effect<{ id: string; name: string }>
  readonly close: Effect.Effect<void>
}

const acquireHrisConnection: Effect.Effect<HrisConnection, never, Scope.Scope> =
  Effect.acquireRelease(
    // Allocate a distinct handle per acquisition, not one shared object.
    Effect.sync<HrisConnection>(() => ({
      fetchEmployee: (id) => Effect.succeed({ id, name: `Employee ${id}` }),
      close: Effect.void
    })),
    (conn) => conn.close
  )

// Service tag for the pool
export class HrisPool extends Context.Service<HrisPool, Pool.Pool<HrisConnection>>()("hr/HrisPool") {
  // Elastic pool: keep 2 warm connections, allow up to 10 under load,
  // reclaim idle connections after 30 s.
  static readonly layer = Layer.effect(
    HrisPool,
    Pool.makeWithTTL({
      acquire: acquireHrisConnection,
      min: 2,
      max: 10,
      timeToLive: Duration.seconds(30)
    })
  )
}

// One operation: Pool.use borrows an item, runs the effect, and returns the
// item on success, failure, or interruption — no Scope required.
const fetchEmployee = (id: string) =>
  Effect.gen(function*() {
    const pool = yield* HrisPool
    return yield* Pool.use(pool, (conn) => conn.fetchEmployee(id))
  })

// Several steps on the same connection: Pool.get lends it to the current Scope
// and returns it when that Scope closes.
const fetchManagerAndReport = (managerId: string, reportId: string) =>
  Effect.scoped(
    Effect.gen(function*() {
      const pool = yield* HrisPool
      const conn = yield* Pool.get(pool)
      const manager = yield* conn.fetchEmployee(managerId)
      const report = yield* conn.fetchEmployee(reportId)
      return { manager, report }
    })
  )
```

| Borrowing API | Lifetime of the loan | Requirements |
| --- | --- | --- |
| `Pool.use(pool, f)` | Exactly the effect returned by `f` | Only those of `f`; no additional `Scope` |
| `Pool.get(pool)` | Until the surrounding `Scope` closes | `Scope` |
| `Pool.reserve(pool, item)` | Takes an already-leased item out of shared circulation until the `Scope` closes; only meaningful when `concurrency > 1` | `Scope` |

Both `use` and `get` wait when all slots are busy at `max`. If no healthy item is available, a failed acquisition can fail **one** waiting borrower with `E`, not every waiter. A background failure with no waiter can leave a failed slot to replace on demand. Put retries inside `acquire` when transient failures should not reach borrowers. Retrying `Pool.use` instead could also repeat `f`.

**Nest borrower scopes inside the pool owner.** Shutdown interrupts pending and new borrows but waits for outstanding leases to return before releasing their resources. In a sequential scope, finalizers registered after construction run before pool shutdown and can still borrow.

`concurrency` defaults to `1` **per item**. Set it higher only for resources that support sharing. A reservation prevents new loans; it neither evicts existing borrowers nor extends your lease. `targetUtilization` defaults to `1` and is clamped to `0.1`–`1`; lowering it makes an elastic pool grow sooner for the same demand.

### TTL is not a health check

- **`timeToLive` controls retirement, not health.** The default `timeToLiveStrategy: "usage"` reclaims excess, unreserved items after a full TTL idle since acquisition or last return, oldest idle first, never below `min`. `"creation"` retires items by age, even at `min`. Neither forcibly ends a loan. Replacements are acquired to meet the current target, not necessarily one for one.
- **Invalidate only a resource you believe is broken.** `Pool.invalidate(pool, item)` is for a dead socket or a corrupted session. An ordinary query failure or domain error should surface as a typed error and leave the item in the pool; recycling on every failure turns one bad request into connection churn.
- **`invalidate` matches by identity (`===`)**, so pass the borrowed value itself. Invalidating a busy item triggers a resize immediately but defers its finalizer until the last borrower returns it.
- **Validate pool bounds before constructing the pool.** Decode `min`, `max`, and `timeToLive` from configuration into a typed startup failure; a nonsensical size should never reach `acquire`.
- **Test TTL with virtual time.** Build the scoped pool under `TestClock`, borrow a burst, `TestClock.adjust` past the TTL, and assert on acquire/release counters.

```ts
import { Effect, Pool, Schema } from "effect"
import type { Scope } from "effect"

class ConnectionLost extends Schema.TaggedError<ConnectionLost>()("ConnectionLost", {}) {}

class QueryRejected extends Schema.TaggedError<QueryRejected>()("QueryRejected", {
  reason: Schema.String
}) {}

interface HrisConnection {
  readonly query: (sql: string) => Effect.Effect<ReadonlyArray<unknown>, ConnectionLost | QueryRejected>
}

declare const connect: Effect.Effect<HrisConnection, ConnectionLost, Scope.Scope>

const makeQuery = Effect.gen(function*() {
  const pool = yield* Pool.makeWithTTL({
    acquire: connect,
    min: 2,
    max: 10,
    timeToLive: "30 seconds"
  })

  return (sql: string) =>
    Pool.use(pool, (conn) =>
      conn.query(sql).pipe(
        // Only a broken transport retires the connection.
        // QueryRejected stays a typed failure and the connection stays pooled.
        Effect.tapErrorTag("ConnectionLost", () => Pool.invalidate(pool, conn))
      ))
})
```

**Waiters are served in arrival order.** Capacity freed by a release, an ended reservation, a new acquisition, or a strategy reclaim goes to the longest-waiting borrower, so a burst of late arrivals cannot starve a fiber that has been queued longer.

**Sampling occupancy.** `Pool.stats(pool)` (unstable) returns `{ idle, used, acquiring, pending, min, max }`. `idle` and `used` count successfully acquired items, not borrowers. A borrowed or reserved item counts once as `used`, even if invalidated while on loan. `acquiring` counts unfinished acquisitions, including pre-warming and replacements. `pending` counts registered waiters, including a woken borrower that has not yet claimed an item. These counts are independent: one acquisition can serve several waiters. A replacement can briefly push `idle + used + acquiring` above `max`; a sum of zero does not prove every release finalizer has finished.

> **Migration:** `Pool.Stats` has a required `acquiring` field. Code that builds a `Pool.Stats` value by hand — a fake pool, a test fixture — must add it (`acquiring: 0` when nothing is being acquired).

```ts
import { Effect, Pool } from "effect"

declare const openSession: Effect.Effect<{ readonly id: string }>

const program = Effect.scoped(
  Effect.gen(function*() {
    const pool = yield* Pool.make({ acquire: openSession, size: 4 })
    const { idle, used, acquiring, pending } = yield* Pool.stats(pool)
    yield* Effect.log(`hris sessions idle=${idle} used=${used} opening=${acquiring} waiting=${pending}`)
  })
)
```

`pool.config`, `pool.state`, and `Pool.PoolItem` exist for custom `Pool.Strategy` implementations — the pool tracks a usage counter and a linked list of available items internally. Treat these fields as implementation detail; application code should not read them.

Use when expensive resource acquisition (connections, client handles, API sessions) must be amortized across many fibers with automatic lifecycle management.

## RcRef

`effect/RcRef` — stable

A reference-counted handle for one shared resource. The first `RcRef.get` acquires it lazily. Each successful borrow adds one reference until its scope closes. At zero references the resource is released by default; `idleTimeToLive` can keep it warm between bursts. Unlike a pool, `RcRef` does not limit concurrent use.

```ts
import { Duration, Effect, RcRef } from "effect"

// One shared PayrollClient across many concurrent payroll calculations.
// The client is expensive to create (auth handshake), so we share it.
const program = Effect.scoped(
  Effect.gen(function*() {
    const clientRef = yield* RcRef.make({
      acquire: Effect.acquireRelease(
        Effect.succeed({ run: (cmd: string) => Effect.log(`payroll> ${cmd}`) }),
        (_client) => Effect.log("PayrollClient disconnected")
      ),
      idleTimeToLive: Duration.seconds(30) // stay open 30 s after last borrow
    })

    // Two fibers share the same client; it is acquired exactly once.
    yield* Effect.all([
      Effect.scoped(Effect.gen(function*() {
        const client = yield* RcRef.get(clientRef)
        yield* client.run("PROCESS emp-001 cycle-2025")
      })),
      Effect.scoped(Effect.gen(function*() {
        const client = yield* RcRef.get(clientRef)
        yield* client.run("PROCESS emp-002 cycle-2025")
      }))
    ], { concurrency: 2 })

    // The last borrow starts the idle timer. This outer scope closes right
    // away, so the owner disconnects the client without waiting 30 seconds.
  })
)
```

**Omitting `idleTimeToLive` is not the same as `0`.** With the option omitted, the scope that releases the last borrow runs the finalizer and waits for it, so "disconnected" is logged before that scope finishes closing. Any finite duration, including `0` or `Duration.zero`, instead schedules the release on a forked fiber that the closing scope does not wait for; an infinite duration keeps the idle resource until invalidation or until the `RcRef`'s own scope closes. Nobody awaits that forked idle-expiry release, so if it fails the failure is logged at `References.UnhandledLogLevel` rather than lost; a release that a closing scope does wait for still fails that scope.

`RcRef.invalidate(ref)` retires an **acquired** resource for future borrows. Existing borrowers keep it until the last returns it, without an idle grace period. Invalidation does nothing while acquisition is still in progress. Concurrent first borrowers share one acquisition; canceling one waiter does not cancel it for the others. The owner scope must outlive all borrowers.

Use when multiple concurrent scopes need to share one expensive resource and you want automatic acquire-on-first-use and release-when-idle without a full pool.

## RcMap

`effect/RcMap` — stable

Like `RcRef`, but keyed. An `RcMap<K, A>` runs a `lookup` effect the first time a given key is requested, shares the resource among all active borrows for that key, and releases it when the last borrow closes (with optional idle TTL). Multiple keys are fully independent with separate reference counts. An optional `capacity` caps entries, idle ones included; a new key beyond it fails with `Cause.ExceededCapacityError` — existing entries are never evicted to make room.

```ts
import { Duration, Effect, RcMap } from "effect"

// One PayrollClient per region — clients authenticate against a regional endpoint.
interface PayrollClient {
  readonly run: (cmd: string) => Effect.Effect<string>
  readonly close: Effect.Effect<void>
}

const connectToRegion = (region: string): Effect.Effect<PayrollClient, never, import("effect").Scope.Scope> =>
  Effect.acquireRelease(
    Effect.succeed<PayrollClient>({
      run: (cmd) => Effect.succeed(`[${region}] ${cmd} ok`),
      close: Effect.log(`disconnected payroll client for region ${region}`)
    }),
    (c) => c.close
  )

const program = Effect.scoped(
  Effect.gen(function*() {
    const clients = yield* RcMap.make({
      lookup: connectToRegion,
      idleTimeToLive: Duration.minutes(5), // keep idle regional clients warm
      capacity: 10                         // at most 10 entries in the map
    })

    // Two fibers borrow the "us-east" client — one connection, shared
    yield* Effect.all([
      Effect.scoped(Effect.gen(function*() {
        const client = yield* RcMap.get(clients, "us-east")
        return yield* client.run("PROCESS cycle-2025 batch-1")
      })),
      Effect.scoped(Effect.gen(function*() {
        const client = yield* RcMap.get(clients, "us-east")
        return yield* client.run("PROCESS cycle-2025 batch-2")
      }))
    ], { concurrency: 2 })

    // Closing this outer owner scope disconnects immediately, before TTL.
  })
)
```

`RcMap.keys(map)` and `RcMap.has(map, key)` inspect membership, not readiness. `RcMap.getOption(map, key)` returns `None` for a missing entry without running `lookup`; otherwise it borrows for the current scope like `get`, including waiting for an in-flight lookup or propagating a cached failure. `RcMap.invalidate(map, key)` removes the entry immediately. An old borrower can still hold its resource while a new lookup runs, so capacity limits entries, not live resources.

`idleTimeToLive` can be a duration or a function of the key. Unlike `RcRef`, zero and omission both close on last return. `RcMap.touch(map, key)` resets the idle deadline without borrowing. Idle time uses the map's creation `Clock`, not the last borrower's: build the map under `TestClock` to drive expiry.

When the `RcMap`'s owner scope closes, it attempts every entry's release, clears the map, and then fails with all release defects together (this also covers resources managed through `LayerMap`). Releases nobody observes — idle expiry, or the lookup of a caller interrupted before it received its entry — are logged at `References.UnhandledLogLevel`.

Use for per-key resource management where keys are dynamic and resources should be released when no longer needed.

## ScopedRef

`effect/ScopedRef` — stable

A `Ref` whose value owns a `Scope`. Setting a new value first acquires the replacement in a fresh scope, then finalizes the old scope, and only then publishes the replacement. Reads are lock-free and synchronous; writes are serialized (one swap at a time).

```ts
import { Effect, ScopedRef } from "effect"

interface PayrollClient {
  readonly endpoint: string
  readonly run: (cmd: string) => Effect.Effect<void>
}

const acquireClient = (endpoint: string): Effect.Effect<PayrollClient, never, import("effect").Scope.Scope> =>
  Effect.acquireRelease(
    Effect.succeed<PayrollClient>({
      endpoint,
      run: (cmd) => Effect.log(`[${endpoint}] ${cmd}`)
    }),
    (c) => Effect.log(`closing client for ${c.endpoint}`)
  )

// ScopedRef.fromAcquire requires a Scope; wrap in Effect.scoped to provide one.
const program = Effect.scoped(
  Effect.gen(function*() {
    // Start with the primary regional payroll endpoint
    const clientRef = yield* ScopedRef.fromAcquire(acquireClient("payroll-us-east.internal"))

    // Read the current value — lock-free and synchronous
    const current = yield* ScopedRef.get(clientRef)
    yield* Effect.log(`connected to ${current.endpoint}`)

    // Hot-swap to the DR endpoint — acquire new, close old, then publish new
    yield* ScopedRef.set(clientRef, acquireClient("payroll-us-east-dr.internal"))

    const updated = yield* ScopedRef.get(clientRef)
    yield* Effect.log(`failed over to ${updated.endpoint}`)
    // Logs: "closing client for payroll-us-east.internal"
    //       "failed over to payroll-us-east-dr.internal"
  })
)
```

Once `set` has the writer permit, the swap runs uninterruptibly by default. If replacement acquisition fails, its fresh scope closes and the old resource stays live. If the old finalizer defects, the replacement is released too: do not assume the old client is usable. Closing the owner during acquisition prevents publication; an otherwise successful acquisition ends in interruption.

**A read is not a lease.** Readers see the old value until the final assignment, even while its scope closes. If an in-flight call must keep the old client alive across replacement, use a scoped [RcRef](#rcref) borrow with invalidation instead.

`ScopedRef.make(() => value)` for a plain initial constant. `ScopedRef.fromAcquire(effect)` when the initial value requires resource acquisition. Both constructors require a `Scope` in the environment — wrap with `Effect.scoped` or run inside a scoped layer.

Use when a long-lived, resource-backed value must occasionally be replaced and the swap must be atomic and leak-free.
