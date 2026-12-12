# Software Transactional Memory

Use `Effect.tx` when “subtract from the budget” and “credit the employee” must either both happen or neither happen. The **outermost** `Effect.tx` commits or rolls back the whole operation. Nested calls join it; they do not start independent transactions. To wait for enough budget rather than reject the request, read the balance and use `Effect.txRetry`.

## The mental model

A transaction is an **optimistic**, **composable**, **all-or-nothing** block of reads and writes over transactional cells (`TxRef` and the collections built on it).

- **Journaled, not in-place.** The journal records a version and value for each `TxRef` touched. Other transactions cannot see staged writes. Store immutable values: a journal cannot undo mutation of an object shared with another reader.
- **Optimistic commit.** The runtime checks all recorded versions before committing. A conflict reruns the body from scratch. A successful write increments the version only when the value differs by `Object.is`, but even writing the same value wakes waiters. Reads alone do not wake them.
- **Retry waits for a write, not for a true predicate.** `Effect.txRetry` abandons this attempt and waits on its journaled refs, or reruns immediately if their versions are already stale. Recheck the condition on every attempt. With no refs in the journal, there is nothing to wake the transaction.
- **Optimistic state does not acquire locks.** Transactions over `TxRef` and its collections resolve conflicts by retrying instead of waiting while holding a lock. Effect also exposes the explicit `TxReentrantLock`; once you coordinate several such locks, ordinary lock-ordering discipline still matters and deadlock is possible.
- **Failure discards the journal.** A typed failure, defect, or interruption that escapes the outermost `Effect.tx` abandons *every* journaled write, so "credit the allocation, then discover the pool is short" leaves both cells exactly as they were — there is no torn state to repair and no compensating write to remember.
- **There are no savepoints.** A failure that is caught *inside* the transaction keeps the writes made before it, including writes made by a nested `Effect.tx` (which only joined the parent). Let the failure escape the outermost boundary when you want the rollback.
- **Readers need a transaction too.** A lone `TxRef.get` is its own one-shot transaction, so two of them in a row can straddle another fiber's commit and observe a combination no transaction ever produced. Read every related cell inside one `Effect.tx`; a body whose reads were overtaken by another commit is re-run instead of being reported, even if that stale run failed.

**Scope.** Reach for STM when one *invariant spans several in-memory cells* (pool + allocations, queue + counter, permit + registry). A single cell is a [Ref](./state-mutable-references#ref); anything that must survive a restart or be visible to another process is a database transaction — see [SQL](../interfaces/sql) and the [transactional write with outbox recipe](../recipes/transactional-write-with-outbox).

### The canonical example: draw down a shared merit budget

```ts
import { Effect, TxRef } from "effect"

const program = Effect.gen(function*() {
  // Department merit pool (in whole dollars) and one employee's allocation.
  const budget = yield* TxRef.make(50_000)
  const aliceRaise = yield* TxRef.make(0)

  // One atomic transaction: debit the pool + record the raise commit together.
  const recommendRaise = (
    pool: TxRef.TxRef<number>,
    allocation: TxRef.TxRef<number>,
    amount: number
  ) =>
    Effect.tx(Effect.gen(function*() {
      const remaining = yield* TxRef.get(pool)
      // Not enough budget yet? Suspend and retry when the pool next changes.
      if (remaining < amount) {
        return yield* Effect.txRetry
      }
      yield* TxRef.update(pool, (b) => b - amount)
      yield* TxRef.update(allocation, (b) => b + amount)
    }))

  yield* recommendRaise(budget, aliceRaise, 8_000)

  console.log(yield* TxRef.get(budget))     // 42000
  console.log(yield* TxRef.get(aliceRaise)) // 8000
})
```

Suppose two callers both read 10,000 and try to spend 8,000. The first commits. The second cannot commit against the stale balance; it retries, sees 2,000, and waits. If nobody will replenish the pool, **fail instead of retrying**. Validate amounts as positive whole dollars before entering the transaction.

> **Tip:** Most `Tx*` operations are *self-transactional*: a lone `yield* TxQueue.offer(q, rec)` runs in its own implicit one-shot transaction. Group several under one `Effect.tx` to commit them together. Constructors like `TxRef.make` return an `Effect` (use `yield*`); the `makeUnsafe` variants build synchronously outside an Effect.

### Failure rolls back; snapshots need one transaction

```ts
import { Data, Effect, TxRef } from "effect"

class BudgetExceeded extends Data.TaggedError("BudgetExceeded")<{
  readonly overBy: number
}> {}

const program = Effect.gen(function*() {
  const pool = yield* TxRef.make(10_000)
  const allocated = yield* TxRef.make(0)

  const allocate = (amount: number) =>
    Effect.tx(Effect.gen(function*() {
      yield* TxRef.update(allocated, (n) => n + amount) // journaled first...
      const remaining = yield* TxRef.modify(pool, (n) => [n - amount, n - amount])
      if (remaining < 0) {
        return yield* new BudgetExceeded({ overBy: -remaining }) // ...then the body fails
      }
    }))

  const rejected = yield* Effect.exit(allocate(12_000)) // Failure(BudgetExceeded { overBy: 2000 })
  // Neither write survived: pool is still 10000 and allocated is still 0.

  yield* allocate(4_000)

  // One transaction = one consistent view of both cells: { pool: 6000, allocated: 4000 }.
  // Two separate `TxRef.get` calls could land on either side of a concurrent `allocate`
  // and report a total that never existed.
  const snapshot = yield* Effect.tx(Effect.gen(function*() {
    return {
      pool: yield* TxRef.get(pool),
      allocated: yield* TxRef.get(allocated)
    }
  }))

  return { rejected, snapshot }
})
```

### Inspecting transaction attempts

Inside `Effect.tx`, yield `Effect.Transaction` to inspect the current attempt. `attempt` starts at `1`; `retryReason` is initially `undefined`, then `"retry"` after `Effect.txRetry` or `"conflict"` after a journal version conflict. `start` and `now` are millisecond timestamps; `elapsed` and `elapsedSincePrevious` are millisecond durations stamped at the start of each attempt, not continuously updated timers. Nested transactions share the outer boundary's metadata.

```ts
import { Effect } from "effect"

const firstAttempt = Effect.tx(Effect.gen(function*() {
  const tx = yield* Effect.Transaction
  // Copy fields if retaining a snapshot: the service is reused across retries.
  return { attempt: tx.attempt, retryReason: tx.retryReason, elapsed: tx.elapsed }
}))
// Effect.runSync(firstAttempt) -> { attempt: 1, retryReason: undefined, elapsed: 0 }
```

Attempt metadata is diagnostic information, not an idempotency or durability guarantee. The body can be re-evaluated: keep external writes, notifications, and irreversible effects outside STM. Use a database transaction and outbox when a committed intent must survive a process restart.

## TxRef

`effect/TxRef` — stable

The atom of STM: a single mutable cell whose reads and writes participate in a transaction. Every other `Tx*` structure is one or more `TxRef`s under the hood.

**Mental model.** `Ref`, but transaction-aware. `TxRef.update` inside `Effect.tx` commits atomically with the other transactional writes in the block, with automatic conflict retry. Reading a `TxRef` records it in the journal so a subsequent committed write can wake a fiber waiting in `txRetry`, even if the value stays the same.

```ts
import { Effect, TxRef } from "effect"

const program = Effect.gen(function*() {
  // Remaining headcount slots for a department's req plan.
  const openReqs = yield* TxRef.make(5)

  // modify: claim a req AND return how many were left before, in one step.
  const before = yield* Effect.tx(
    TxRef.modify(openReqs, (n) => [n, n - 1])
  )

  console.log(before)                    // 5 (the returned value)
  console.log(yield* TxRef.get(openReqs)) // 4 (the committed value)
})
```

The API is deliberately small — `make`, `makeUnsafe`, `get`, `set`, `update`, `modify`. There is no `updateAndGet` or `getAndSet` as on `Ref`; return whatever you need from `modify`, for example `TxRef.modify(ref, (n) => [n + 1, n + 1])` for the new value. `TxRef.isTxRef(u)` narrows an unknown value — a fiber blocked in a retrying transaction is reported to a [Supervisor](../foundations/fibers-scopes-runtimes#supervisor) as waiting on an array of the `TxRef`s it read, which is how every other `Tx*` structure shows up there too.

**Reach for it when** two or more pieces of state must change together and stay mutually consistent under concurrency, or when building custom transactional data structures.

## TxChunk

`effect/TxChunk` — unstable

A transactional growable sequence — a `Chunk` wrapped in a `TxRef` — with `append`, `prepend`, `take`, `drop`, `slice`, `map`, `filter`, `isEmpty`/`isNonEmpty`, all transactional. `TxChunk.isTxChunk` narrows an unknown value.

**Mental model.** `TxChunk` stores the items of a `TxQueue`, but its operations have different meanings. `TxChunk.take(buffer, 3)` **keeps** the first three elements, discards the rest and returns `void`. It never waits for three elements. `get` reads the current immutable `Chunk`; `map`, `slice`, and `filter` replace it.

```ts
import { Effect, TxChunk } from "effect"

const program = Effect.gen(function*() {
  // An append-only audit trail of comp-plan changes.
  const auditLog = yield* TxChunk.empty<string>()

  // Append two entries atomically — reviewers see both or neither.
  yield* Effect.tx(Effect.gen(function*() {
    yield* TxChunk.append(auditLog, "budget:debit 8000")
    yield* TxChunk.append(auditLog, "raise:recorded E-1042")
  }))

  console.log(yield* TxChunk.size(auditLog)) // 2
})
```

**Reach for it when** you need a transactional ordered buffer or change-log and queue blocking semantics would be overkill.

## TxHashMap

`effect/TxHashMap` — stable

Transactional key/value map: `HashMap` behind a `TxRef`, with `get`, `set`, `remove`, `modify`, `modifyAt`, plus `map`, `filter`, `reduce`, `findFirst`, `union`.

**Mental model.** One `TxRef` backs the whole map, so even writes to different keys can conflict. `snapshot` reads the immutable `HashMap`. `modify` returns the **previous** value as an `Option` and skips absent keys; `modifyAt` receives an `Option` and can insert or remove. The transfer below assumes both keys exist and the source has enough funds. For dynamic accounts check both inside the transaction and fail on a missing account, or only one side could change.

```ts
import { Effect, Option, TxHashMap } from "effect"

const program = Effect.gen(function*() {
  // Remaining merit budget per department (whole dollars).
  const pools = yield* TxHashMap.make(
    ["engineering", 120_000],
    ["sales", 80_000]
  )

  // Atomically reallocate budget from one department to another.
  yield* Effect.tx(Effect.gen(function*() {
    yield* TxHashMap.modify(pools, "engineering", (n) => n - 15_000)
    yield* TxHashMap.modify(pools, "sales", (n) => n + 15_000)
  }))

  const eng = yield* TxHashMap.get(pools, "engineering")
  console.log(eng) // Option.some(105000)
  console.log(Option.getOrNull(eng))
})
```

**Reach for it when** you have a shared mutable map and updates across several keys must be consistent (reallocations, reconciliation, multi-key invariants).

## TxHashSet

`effect/TxHashSet` — stable

Transactional set of unique values with `add`, `remove`, `has`, `isEmpty`/`isNonEmpty`, and set algebra: `union`, `intersection`, `difference`, `isSubset`.

**Mental model.** `add`, `remove`, and `clear` update the existing set. `union`, `intersection`, and `difference` return new transactional sets without changing either input. Use `toHashSet` for an immutable snapshot.

```ts
import { Effect, TxHashSet } from "effect"

const program = Effect.gen(function*() {
  // Employees whose raise has already been recommended this cycle.
  const recommended = yield* TxHashSet.make("E-1042", "E-2087")

  yield* Effect.tx(TxHashSet.add(recommended, "E-3119"))

  console.log(yield* TxHashSet.has(recommended, "E-3119")) // true
  console.log(yield* TxHashSet.size(recommended))          // 3
})
```

**Reach for it when** you track a concurrently-mutated set of unique things and want atomic add/remove plus set operations.

## TxQueue

`effect/TxQueue` — stable

Transactional FIFO queue with `bounded`, `unbounded`, `dropping`, and `sliding` strategies. Give producers `TxEnqueue` and consumers `TxDequeue`. The namespace is stable, but the queue handles and operations below are individually tagged **unstable**.

**A blocked operation retries the entire transaction.** `take` retries on an empty open queue and a bounded `offer` retries when full. Use positive capacity: unlike `Queue.bounded(0)`, `TxQueue.bounded(0)` provides no rendezvous. `dropping` rejects a new item with `false`, `sliding` evicts the oldest and returns `true`. Every strategy rejects offers once closing starts. A rejection is a successful Effect: check the boolean and fail the transaction if a related debit must roll back.

**Batch size can prevent progress.** Unlike [Queue](./concurrency-coordination#queue), `TxQueue.offerAll` is one transaction. A batch of five can never fit a bounded queue of four: consumers cannot see a partial batch to make space. Offer individually as below or split into batches that fit, each in a **separate** transaction. `offerAll` returns rejected values, not a count.

On an open queue `takeN(q, n)` waits for `min(n, capacity)` items and removes that many. `takeBetween(q, min, max)` does **not** cap its minimum: keep `1 <= min <= capacity` and `min <= max`. Closing can produce a short final batch. Counts are floored; `NaN` or a non-positive count gives `[]` on an open queue.

| Closing an open `TxQueue` | Buffered items | What a subsequent `take` observes after the buffer empties |
| --- | --- | --- |
| `TxQueue.end(q)` | Drain | `Cause.Done` |
| `TxQueue.fail(q, error)` | **Discard**, unlike `Queue.fail` | Typed failure |
| `TxQueue.failCause(q, Cause.fail(error))` | Drain | Typed failure |
| `TxQueue.interrupt(q)` | Drain | Interruption |
| `TxQueue.shutdown(q)` | Discard | Interruption |

`TxQueue.awaitCompletion` waits for the `Done` state and succeeds regardless of the terminal cause. `shutdown` during closing discards the remaining buffer but keeps the original cause. A blocked offer reruns on closure and sees rejection; unlike a pending `Queue.offer`, it has not reserved a place in the drain. For an empty open queue, `poll` returns `None`, `clear` returns `[]`, and `takeAll` waits for a nonempty batch.

```ts
import { Effect, TxQueue } from "effect"

const program = Effect.gen(function*() {
  // A bounded approval queue: HRBPs can only review so many at once.
  const approvals = yield* TxQueue.bounded<string>(8)

  // Managers submit raise recommendations from a forked fiber.
  yield* Effect.forkChild(
    Effect.forEach(
      ["E-1042", "E-2087", "E-3119"],
      (id) => TxQueue.offer(approvals, id)
    )
  )

  // Reviewer: take blocks (retries) until a recommendation is available.
  const first = yield* TxQueue.take(approvals)
  const second = yield* TxQueue.take(approvals)
  console.log(first, second) // E-1042 E-2087
})
```

**Reach for it when** you need a work queue with backpressure or blocking takes, especially when enqueue/dequeue must coordinate atomically with other transactional state.

## TxPubSub

`effect/TxPubSub` — stable

Transactional publish/subscribe hub. `subscribe` gives each subscriber a scoped `TxQueue` receiving subsequent messages; scope exit cleans it up. The queue-facing APIs `subscribe`, `acquireSubscriber`, and `releaseSubscriber` are tagged **unstable**. Prefer `subscribe` over manual acquisition and release.

**Each subscriber has its own queue.** `size` reports the largest backlog, not the sum. A full bounded subscriber delays the entire publish transaction. With `dropping`, a full subscriber can miss a message **while others receive it**: `publish` returns `false` if any queue rejected it, so blindly retrying can duplicate delivery. With no subscribers an open hub returns `true` and retains nothing. `shutdown` shuts down existing subscriber queues and rejects further publishes.

```ts
import { Effect, TxPubSub, TxQueue } from "effect"

const program = Effect.gen(function*() {
  // Broadcast comp decisions to every downstream listener.
  const decisions = yield* TxPubSub.unbounded<string>()

  yield* Effect.scoped(Effect.gen(function*() {
    const payroll = yield* TxPubSub.subscribe(decisions)
    const ledger = yield* TxPubSub.subscribe(decisions)

    yield* TxPubSub.publish(decisions, "raise-approved:E-1042")

    // Both subscribers receive the message; no deep copy is made.
    console.log(yield* TxQueue.take(payroll)) // "raise-approved:E-1042"
    console.log(yield* TxQueue.take(ledger))  // "raise-approved:E-1042"
  }))
})
```

**Reach for it when** you need transactional broadcast to many consumers and want publishing to commit atomically alongside other state changes.

## TxSemaphore

`effect/TxSemaphore` — stable

Counting semaphore whose permit acquisition is transactional. `acquire`/`acquireN` block (retry) until enough permits are free; `tryAcquire` never blocks; `withPermit`/`withPermits` bracket an effect with auto-release.

**Commit acquisition before external work.** Use `withPermit` or `withPermits` outside an enclosing transaction to bracket an Effect; waiting is normally interruptible and release runs on every exit. `withPermitScoped` holds one permit until the scope closes. Wrapping the entire HTTP call in `Effect.tx` would leave the acquisition uncommitted during the call and risk repeating the request on conflict.

```ts
import { Console, Effect, TxSemaphore } from "effect"

const program = Effect.gen(function*() {
  // The HRIS allows at most 2 concurrent sync calls.
  const hrisLimiter = yield* TxSemaphore.make(2)

  const syncEmployee = (id: string) =>
    TxSemaphore.withPermit(
      hrisLimiter,
      Effect.gen(function*() {
        yield* Console.log(`syncing ${id} to HRIS`)
        yield* Effect.sleep("100 millis")
      })
    )

  // Only two run at a time; the rest wait for a freed permit.
  yield* Effect.forEach(
    ["E-1042", "E-2087", "E-3119", "E-4201"],
    syncEmployee,
    { concurrency: "unbounded" }
  )
})
```

**Reach for it when** you need to cap concurrency or model a finite pool of resources, and want acquisition to compose transactionally with other STM state.

## TxReentrantLock

`effect/TxReentrantLock` — stable

Transactional reader-writer lock that is *reentrant*: the same fiber can re-acquire a lock it already holds. Multiple readers may share the read lock; a writer gets exclusive access. Helpers: `withReadLock`, `withWriteLock`, `withLock`, plus scoped `readLock`/`writeLock`.

**Mental model.** Reentrancy belongs to the fiber, not its children. `withLock` is an alias for `withWriteLock`. A sole reader can acquire the write lock, but two readers trying to upgrade while holding their reads can wait forever for each other. Take the write lock up front if you may need it. Waiting for a lock is normally interruptible.

```ts
import { Effect, TxReentrantLock } from "effect"

const program = Effect.gen(function*() {
  // Guards the published comp-band table during a cycle re-band.
  const bandLock = yield* TxReentrantLock.make()

  const result = yield* TxReentrantLock.withWriteLock(
    bandLock,
    Effect.succeed("comp bands re-published")
  )

  console.log(result) // "comp bands re-published"
})
```

**Reach for it when** you want explicit reader/writer access control with reentrancy rather than relying purely on optimistic transaction retry.

## TxDeferred

`effect/TxDeferred` — stable

Write-once transactional cell for a value produced later. `await` retries until completed; `succeed`/`fail`/`done` complete it exactly once (returning `true` on first completion, `false` thereafter); `poll` inspects without blocking.

**Mental model.** `poll` returns `Option<Result<A, E>>`. `await` retries while empty, returns the completed value or fails with the stored error. A completion staged in a larger transaction becomes visible to other transactions only at commit; a rollback leaves the cell available for another attempt.

```ts
import { Effect, Fiber, TxDeferred } from "effect"

const program = Effect.gen(function*() {
  // Signalled exactly once when the comp cycle freezes (no more edits).
  const cycleFrozen = yield* TxDeferred.make<string>()

  // Workers await the freeze before finalizing their allocations.
  const worker = yield* Effect.forkChild(TxDeferred.await(cycleFrozen))

  // The cycle admin freezes it exactly once.
  yield* TxDeferred.succeed(cycleFrozen, "2026-Q2")

  console.log(yield* Fiber.await(worker)) // Exit.succeed("2026-Q2")
})
```

**Reach for it when** one fiber must wait for a single result or signal produced by another, and that handoff should compose with other transactional state.

## TxPriorityQueue

`effect/TxPriorityQueue` — stable

Transactional priority queue ordered by an `Order`. `take` returns the smallest element by that order. Constructors (`empty`, `make`, `fromIterable`) take the `Order` up front. `offer`/`offerAll` insert in priority order (`offerAll` merges the batch in rather than re-sorting the whole queue). Also `peek`, `takeUpTo`, `removeIf`, `retainIf`, `isEmpty`/`isNonEmpty`.

**Ties keep insertion order.** Existing items precede equally ranked incoming items; ties in an incoming batch keep their input order. `peek` and `take` retry on empty; `peekOption` and `takeOption` do not. Build `offerAll` outside a retrying body when passing a one-shot iterator: the operation captures its input once, but constructing it again on the next attempt would consume an already exhausted iterator. The same applies to `TxHashMap.fromIterable`/`setMany`/`removeMany` and `TxHashSet.fromIterable`.

```ts
import { Effect, Order, TxPriorityQueue } from "effect"

const program = Effect.gen(function*() {
  // Process raises by employee level: lowest level number = reviewed first.
  const queue = yield* TxPriorityQueue.fromIterable(Order.Number, [5, 3, 4])

  console.log(yield* TxPriorityQueue.take(queue)) // 3
  console.log(yield* TxPriorityQueue.take(queue)) // 4
})
```

**Reach for it when** you need a transactional scheduler or work queue where ordering matters, not just FIFO arrival.

## TxSubscriptionRef

`effect/TxSubscriptionRef` — stable

Transactional `TxRef` that also publishes its changes. Use `changesStream` for a stable `Stream` of snapshots, or `changes` (unstable) for a scoped transactional queue. Both start with the current value.

**Publication is transactional, not coalesced.** The scoped subscription and initial snapshot are registered atomically. If a transaction sets `"approvals"` then `"frozen"`, existing subscribers receive **both** values in order after commit, even though `get` now reads `"frozen"`. Rollback publishes neither. Each subscriber queue is unbounded; for one notification per transaction, compute the final state first and write once.

```ts
import { Effect, TxQueue, TxSubscriptionRef } from "effect"

const program = Effect.scoped(Effect.gen(function*() {
  const status = yield* TxSubscriptionRef.make("planning")
  const events = yield* TxSubscriptionRef.changes(status)

  yield* Effect.tx(Effect.gen(function*() {
    yield* TxSubscriptionRef.set(status, "approvals")
    yield* TxSubscriptionRef.set(status, "frozen")
  }))

  console.log(yield* TxQueue.takeAll(events)) // ["planning", "approvals", "frozen"]
  console.log(yield* TxSubscriptionRef.get(status)) // "frozen"
}))
```

**Reach for it when** observers should receive writes only from transactions that commit.

### Putting it together: a bounded approval pipeline with a freeze signal

The managers close **intake**. The reviewer signals **processing complete** only after draining and totaling the amounts. `Effect.all` already waits for the reviewer here; the deferred is useful when other fibers also need a freeze signal. If review can fail, propagate that failure to those waiters too.

```ts
import { Cause, Console, Effect, Option, TxDeferred, TxQueue } from "effect"

const run = Effect.gen(function*() {
  const approvals = yield* TxQueue.bounded<number, Cause.Done>(4) // raise amounts, in dollars
  const cycleFrozen = yield* TxDeferred.make<void>()

  // Managers: submit 10 raise recommendations, then close the intake.
  const managers = Effect.gen(function*() {
    yield* Effect.forEach(
      Array.from({ length: 10 }, (_, i) => (i + 1) * 1_000),
      (amount) => TxQueue.offer(approvals, amount) // blocks (retries) while full
    )
    yield* TxQueue.end(approvals) // intake closed for the cycle
  })

  // Reviewer: clear the queue until intake closes, then signal the freeze.
  const reviewer = Effect.gen(function*() {
    let allocated = 0
    while (true) {
      // take waits while open+empty, then reports Done only after the final drain.
      // Catch only normal completion; defects and external cancellation propagate.
      const next = yield* TxQueue.take(approvals).pipe(
        Effect.map(Option.some),
        Effect.catchIf(Cause.isDone, () => Effect.succeed(Option.none<number>()))
      )
      if (Option.isNone(next)) break
      allocated += next.value
    }
    yield* Console.log(`total allocated: ${allocated}`) // 55000
    yield* TxDeferred.succeed(cycleFrozen, undefined)
  })

  yield* Effect.all([managers, reviewer], { concurrency: "unbounded" })
  yield* TxDeferred.await(cycleFrozen) // wait for the reviewer to drain + freeze
})
```

> **Warning:** A transaction body can be *re-run* any number of times before it commits. Never put real-world side effects (network calls, `Console` output, anything observable) inside an `Effect.tx` block — they fire on every retry. Do pure state changes transactionally, then perform side effects *after* the transaction commits.

> **Tip:** Reach for the smallest tool that fits: a single coordinated value &rarr; `TxRef`; keyed state &rarr; `TxHashMap`; membership &rarr; `TxHashSet`; ordered buffer &rarr; `TxChunk`; work queue with blocking/backpressure &rarr; `TxQueue` (priority ordering? `TxPriorityQueue`); broadcast &rarr; `TxPubSub`; observable value &rarr; `TxSubscriptionRef`; one-shot handoff &rarr; `TxDeferred`; concurrency cap &rarr; `TxSemaphore`; explicit reader/writer control &rarr; `TxReentrantLock`. They all compose under a single `Effect.tx`, so you can mix them in one atomic step.
