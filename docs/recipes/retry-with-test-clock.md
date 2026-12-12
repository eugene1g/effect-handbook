# Recipe: Typed Retry with TestClock

Keep transient failures typed, classify them in the Schedule, fork the retrying operation, and advance virtual time instead of waiting in real time.

> **Official guides:** [Retrying](https://effect.website/docs/v4/error-management/retrying), [TestClock](https://effect.website/docs/v4/testing/testclock). Where that guide and the edition's tagged source disagree, this page and the source win.

## Contract

- **Classification:** Runnable example; complete `retry-test-clock.ts`.
- **Install:** `pnpm add effect@4.2.1`
- **Run:** Node 26+: `node retry-test-clock.ts`
- **Expected output:** `{"value":"ready","attempts":3}` immediately; no three-second wall-clock wait.
- **Before provision:** the test program is `Effect<Result, TransientError, never>`. Clock is a defaulted context reference, so using time does not add a compile-time requirement.
- **After provision:** `Effect<Result, TransientError, never>`. Retry does not erase the final typed error because all attempts can still fail.
- **Required Layers:** none at the type level. Provide `TestClock.layer()` to replace the live Clock reference with controllable virtual time; calling TestClock-only controls without installing it is unsupported and can defect.
- **Lifetime and interruption:** the retrying Effect runs in a child fiber. Interrupting the parent interrupts the current attempt and cancels future retries. TestClock state lives for the provided Layer scope.
- **What the complete file proves:** the fork–adjust–join mechanics and that a retryable error eventually succeeds. **What it does not prove:** timing, rejection of permanent failures or the final error after exhaustion. [Assert the shape of the policy](#assert-the-shape-of-the-policy) tests all three.

## Complete file

**Runnable example.**

<!-- effect-example id=typed-retry-testclock check=run runtime=typed-retry-testclock -->
```ts
import { Effect, Fiber, Ref, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"

class TransientError extends Schema.TaggedError<TransientError>()(
  "TransientError",
  {
    attempt: Schema.Int,
    retryable: Schema.Boolean
  }
) {}

const retryPolicy = Schedule.exponential("1 second").pipe(
  Schedule.setInputType<TransientError>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ times: 2 })
)

const testProgram = Effect.gen(function*() {
  const attempts = yield* Ref.make(0)

  const operation: Effect.Effect<string, TransientError> = Effect.gen(function*() {
    const attempt = yield* Ref.updateAndGet(attempts, (n) => n + 1)
    if (attempt < 3) {
      return yield* new TransientError({ attempt, retryable: true })
    }
    return "ready"
  })

  // The sleeping retry fiber must run independently while the test drives time.
  const fiber = yield* operation.pipe(
    Effect.retry(retryPolicy),
    Effect.forkChild
  )

  yield* TestClock.adjust("1 second")
  yield* TestClock.adjust("2 seconds")

  return {
    value: yield* Fiber.join(fiber),
    attempts: yield* Ref.get(attempts)
  }
})

const runnable = testProgram.pipe(
  Effect.provide(TestClock.layer())
)

console.log(JSON.stringify(await Effect.runPromise(runnable)))
```

## Why these primitives?

`Effect.retry` runs once before consulting the policy. `times: 2` permits **two more attempts**, with delays of one and two seconds. Fork the operation so the test can advance time while it sleeps. `TestClock.adjust` visits due sleeps in deadline order and lets woken fibers run, so a single three-second adjustment also works for this operation. It does not advance `setTimeout`, network requests or `Date.now()`.

In `@effect/vitest`, `it.effect` already provides TestClock and TestConsole. The fork-adjust-join ordering is the same.

## Assert the shape of the policy

The same `{"value":"ready","attempts":3}` can come from a policy with no delay, no classification or no limit. Record *when* attempts run, and test what stops them:

- **Retryable path:** every attempt reports its number and `Clock.currentTimeMillis`; assert the exact virtual timeline — `0`, `1000`, `3000` for `Schedule.exponential("1 second")` bounded to two recurrences.
- **Non-retryable path:** the same harness with `retryable: false` must record exactly one attempt at time zero and leave the `TransientError` in `E`.
- **Exhaustion:** set `succeedOn: 4` so an unwanted fourth attempt would succeed. Expect the third error instead.

Here the operation and policy have no external waits. `startImmediately` lets this short child run to its first sleep or completion. The queue is an observation log, **not** proof that the next sleep is registered. Read it without blocking after advancing time; check `pollUnsafe()` before joining so a longer-than-expected delay fails an assertion instead of hanging the test.

```ts
import { assert, it } from "@effect/vitest"
import { Clock, Effect, Fiber, Queue, Schedule, Schema } from "effect"
import { TestClock } from "effect/testing"

class TransientError extends Schema.TaggedError<TransientError>()(
  "TransientError",
  {
    attempt: Schema.Int,
    retryable: Schema.Boolean
  }
) {}

// The asserted policy has no jitter; compose Schedule.jittered only where production uses it.
const retryPolicy = Schedule.exponential("1 second").pipe(
  Schedule.setInputType<TransientError>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ times: 2 })
)

interface Attempt {
  readonly attempt: number
  readonly at: number
}

// Every attempt reports its number and the virtual time at which it ran.
const makeOperation = (options: { readonly retryable: boolean; readonly succeedOn: number }) =>
  Effect.gen(function*() {
    const attempts = yield* Queue.unbounded<Attempt>()
    let count = 0
    const operation = Effect.gen(function*() {
      const attempt = ++count
      yield* Queue.offer(attempts, { attempt, at: yield* Clock.currentTimeMillis })
      if (attempt < options.succeedOn) {
        return yield* new TransientError({ attempt, retryable: options.retryable })
      }
      return "ready"
    })
    return { attempts, operation }
  })

it.effect("retryable failures follow the exponential timeline", () =>
  Effect.gen(function*() {
    const { attempts, operation } = yield* makeOperation({ retryable: true, succeedOn: 3 })
    const fiber = yield* operation.pipe(
      Effect.retry(retryPolicy),
      Effect.forkChild({ startImmediately: true })
    )

    yield* TestClock.adjust("3 seconds")
    assert.deepStrictEqual(yield* Queue.clear(attempts), [
      { attempt: 1, at: 0 },
      { attempt: 2, at: 1_000 },
      { attempt: 3, at: 3_000 }
    ])
    assert.isDefined(fiber.pollUnsafe())
    assert.strictEqual(yield* Fiber.join(fiber), "ready")
  }))

it.effect("a non-retryable failure is attempted once and stays typed", () =>
  Effect.gen(function*() {
    const { attempts, operation } = yield* makeOperation({ retryable: false, succeedOn: 3 })
    const fiber = yield* operation.pipe(
      Effect.retry(retryPolicy), Effect.flip, Effect.forkChild({ startImmediately: true })
    )

    // A policy that wrongly retried would use this time and record more attempts.
    yield* TestClock.adjust("10 seconds")
    assert.isDefined(fiber.pollUnsafe())
    const error = yield* Fiber.join(fiber)

    assert.strictEqual(error._tag, "TransientError")
    assert.strictEqual(error.retryable, false)
    assert.deepStrictEqual(yield* Queue.clear(attempts), [{ attempt: 1, at: 0 }])
  }))

it.effect("exhaustion returns the last typed error", () =>
  Effect.gen(function*() {
    const { attempts, operation } = yield* makeOperation({ retryable: true, succeedOn: 4 })
    const fiber = yield* operation.pipe(
      Effect.retry(retryPolicy), Effect.flip, Effect.forkChild({ startImmediately: true })
    )

    // A fourth attempt would run at 7 seconds if the recurrence bound were missing.
    yield* TestClock.adjust("10 seconds")
    assert.isDefined(fiber.pollUnsafe())
    const error = yield* Fiber.join(fiber)
    assert.strictEqual(error.attempt, 3)
    assert.strictEqual(yield* Queue.size(attempts), 3)
  }))
```

Replacing the backoff with `Schedule.forever` records attempts two and three at `0`. Removing `Schedule.while` or `Schedule.upTo` lets an operation succeed unexpectedly in the second or third test. `Effect.flip` turns that unexpected success into a test failure and makes the expected error available for inspection. [Scheduling & Time](../concurrency/scheduling-time#testing-a-policy) summarizes these checks.

## Common wrong alternative

Do not call `Effect.orDie` before retry, retry every error indefinitely, use `setTimeout` in tests, or join the sleeping fiber before adjusting time. External writes also need idempotency even with a correct Schedule: retry provides at-least-once attempts, not exactly-once effects.

Two more mistakes are specific to virtual time:

- **Adjusting the clock before forking.** A sleep is registered relative to the clock's current reading, so `TestClock.adjust("10 seconds")` followed by the fork leaves the first retry delay entirely in the future and `Fiber.join` never returns. Fork first, then adjust.
- **Asserting a jittered policy.** `Schedule.jittered` scales every delay by a random factor between 0.8 and 1.2, so an exact timeline is no longer deterministic. Keep jitter out of the policy under test and add it in the production composition, or pin the generator with `Random.withSeed` and advance by the full jittered delay.
