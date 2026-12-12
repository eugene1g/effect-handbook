# Recipe: A Resource-Safe Bounded Worker

Use a bounded Queue for producer backpressure, a fixed number of supervised consumers for concurrency, and `acquireUseRelease` around each resource-owning job.

## Contract

- **Classification:** Runnable example; complete `bounded-worker.ts`.
- **Install:** `pnpm add effect@4.2.1`
- **Run:** Node 26+: `node bounded-worker.ts`
- **Expected output:** `{"results":[2,4,6,8,10],"released":5,"maxActive":2}`.
- **Program type:** `Effect<Summary, never, never>`.
- **Required Layers:** none; Clock is a default runtime reference used by `Effect.sleep`.
- **Lifetime and interruption:** `Effect.all` owns the producer and both workers. Normally `Queue.end` lets the workers drain. Failure or parent interruption cancels outstanding work and releases acquired resources; it does not guarantee that every queued job ran.

## Complete file

**Runnable example.**

<!-- effect-example id=resource-safe-bounded-worker check=run runtime=resource-safe-bounded-worker -->
```ts
import { Cause, Effect, Queue, Ref } from "effect"

interface Job {
  readonly id: number
  readonly value: number
}

interface Summary {
  readonly results: Array<number>
  readonly released: number
  readonly maxActive: number
}

const program: Effect.Effect<Summary> = Effect.gen(function*() {
  // Two slots in the queue, separate from active jobs and the producer's input.
  const queue = yield* Queue.bounded<Job, Cause.Done>(2)
  const results = yield* Ref.make<Array<number>>([])

  let active = 0
  let released = 0
  let maxActive = 0

  const processJob = (job: Job) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        active += 1
        maxActive = Math.max(maxActive, active)
        return { jobId: job.id }
      }),
      () => Effect.sleep("10 millis").pipe(Effect.as(job.value * 2)),
      () => Effect.sync(() => {
        active -= 1
        released += 1
      })
    ).pipe(
      Effect.tap((result) => Ref.update(results, (values) => [...values, result])),
      Effect.asVoid
    )

  const worker = Queue.take(queue).pipe(
    Effect.flatMap(processJob),
    Effect.forever,
    Effect.catchIf(Cause.isDone, () => Effect.void)
  )

  const produce = Queue.offerAll(queue, [
    { id: 1, value: 1 },
    { id: 2, value: 2 },
    { id: 3, value: 3 },
    { id: 4, value: 4 },
    { id: 5, value: 5 }
  ]).pipe(Effect.andThen(Queue.end(queue)))

  // Fail together: a worker failure must also unblock a suspended producer.
  yield* Effect.all([produce, worker, worker], { concurrency: 3, discard: true })

  const completed = yield* Ref.get(results)
  return {
    results: [...completed].sort((a, b) => a - b),
    released,
    maxActive
  }
})

console.log(JSON.stringify(await Effect.runPromise(program)))
```

## Why these primitives?

Each worker takes one job, finishes it, then asks for another. `Queue.end` rejects new offers, preserves queued jobs and eventually makes `take` fail with `Cause.Done`, the only signal the worker treats as normal completion. `Queue.await` alone would not prove that processing finished: the last worker may still be sleeping. `Effect.all` waits for both workers before reading the summary.

- **Two slots do not mean two jobs in memory.** `offerAll` retains its pending input while the queue is full. This example also collects every result. For a long-lived worker, offer bounded pages and send results to a sink. Switching to `dropping` or `sliding` would [introduce loss](../concurrency/concurrency-coordination#make-loss-observable).
- **Three concurrent branches, two active jobs.** The producer needs a slot too. The default sequential `Effect.all` would wait for all five offers before starting any consumer. Forking workers and joining only after `offerAll` has another trap: if workers fail, the blocked producer may never reach the join.
- **FIFO is not completion order.** Results enter the `Ref` as handlers finish. Sorting makes the output predictable here because values already increase with input position. Carry an index if you need to reconstruct arbitrary input order.
- **Release runs on every exit of `use`.** `Effect.acquireUseRelease` runs the release action on success, typed failure, defect, and interruption — including a `use` function that throws synchronously before returning an Effect — and a failure inside the release action is combined with the original failure rather than replacing it. That is why `released` reaches `5` without any `try`/`finally`.

In a larger program, give the producer a `Queue.Enqueue<Job, Cause.Done>` and each worker a `Queue.Dequeue<Job, Cause.Done>` so that only the wiring code can both offer and take; see [Put queue roles in function signatures](../concurrency/concurrency-coordination#put-queue-roles-in-function-signatures). If the producer is an independent fiber that can fail, pipe it through `Queue.into(queue)` so its failure reaches the workers instead of leaving them blocked in `take`.

For a single finite input where buffering is unnecessary, `Effect.forEach(jobs, processJob, { concurrency: 2 })` is simpler. Use the Queue shape when producers and consumers have independent lifetimes, input arrives over time, or capacity itself is operationally important. [Structured Concurrency Through a Bounded Worker](../deep-dives/structured-concurrency-through-a-bounded-worker) builds the same design step by step, including failure policy and shutdown.

## Common wrong alternative

Avoid `Effect.all(jobs.map(processJob), { concurrency: "unbounded" })` over uncontrolled input, a growing module-level array as a mailbox, or manual `acquire`/`release` calls with release only on the success path. A Queue distributes jobs among workers. With `PubSub`, multiple subscribers can process the same job.
