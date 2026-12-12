# Scheduling & Time

Use `Effect.retry` to react to a failure, `Effect.repeat` to poll after a success, and `Effect.schedule` to **wait before the first run**. All three take a [Schedule](#schedule). Use [Duration](#duration) for elapsed time, [DateTime](#datetime) for instants and calendar math, [Cron](#cron) for wall-clock rules and [Random](#random) for reproducible jitter.

> **Official companions:** Effect's release-matched `ai-docs` corpus has executable [Schedule](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/06_schedule) and [DateTime](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/07_datetime) examples.

> **Official guides:** [Using schedules](https://effect.website/docs/v4/scheduling/using-schedules) introduces `Effect.repeat`, `Effect.schedule`, and `Effect.retry`; [Choosing and combining schedules](https://effect.website/docs/v4/scheduling/choosing-and-combining-schedules) walks through the constructors, limiters, and combinators; the [Schedule cookbook](https://effect.website/docs/v4/scheduling/cookbook) has complete retry and polling programs. Section-specific guides are linked where they apply. These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

## Schedule

`effect/Schedule` — stable

**What it is.** A `Schedule<Output, Input, Error, Env>` is a composable recurrence policy. At each step it decides: keep going or stop? If continuing, how long to wait? The policy can inspect the input (error when retrying, success value when repeating) and emit any output. `Effect.retry` and `Effect.repeat` are built on this primitive.

**Mental model.** A Schedule is a composable state machine from *(now, input)* to *(output, delay)* — or done. Most built-in policies are pure, but the type's `Error` and `Env` parameters are real: effectful predicates/transforms may fail or require services. Like parser combinators for timing policies, you build primitives and pipe them together rather than hand-writing the state machine.

### Primitive constructors

```ts
import { Schedule } from "effect"

// Retry/repeat up to N additional times (after the initial attempt)
const fiveTimes = Schedule.recurs(5)

// Wait a fixed gap after each completion — delays are relative to when the
// previous run finished. Good for polling.
const everySecond = Schedule.spaced("1 second")

// Fixed cadence measured from this schedule's first step. If work overruns,
// the next recurrence is immediate; missed ticks are not replayed.
const every30s = Schedule.fixed("30 seconds")

// Divide elapsed time into 30-second windows and sleep to the nearest next
// boundary after each step.
const every30sWindow = Schedule.windowed("30 seconds")

// Exactly one recurrence after one minute; unlike `during`, this is a delay.
const oneFollowUp = Schedule.duration("1 minute")

// Recurs immediately once (no delay), outputting void. Shorthand for a
// single follow-up where `duration`'s wait is unwanted.
const exactlyOnce = Schedule.once

// Pure exponential backoff. Second argument is the multiplier (default 2).
const expBackoff = Schedule.exponential("200 millis")

// Fibonacci growth — slower than exponential, gentler on stressed backends.
// The base delay repeats once: 100, 100, 200, 300, 500 ms, ...
const fibBackoff = Schedule.fibonacci("100 millis")

// An elapsed-time budget. It adds no delay by itself, so combine it with a
// cadence or backoff rather than using it as a timer.
const thirtySecBudget = Schedule.during("30 seconds")

// Recurs without end and without delay, outputting 0, 1, 2, ... It is the
// base that the `{ times, while, until }` options object builds on.
const noDelayForever = Schedule.forever

// Recurs without end and outputs its input unchanged — the starting point for
// a policy whose delay is derived from the input via `modifyDelay`.
const echoStatus = Schedule.identity<"Pending" | "Approved" | "Rejected">()
```

**Choose the cadence by what happens when work runs late.** Suppose the first schedule step is at 0s, the next run starts at 10s, and it finishes at 23s. `spaced("10 seconds")` waits until 33s, `windowed("10 seconds")` waits until 30s, and `fixed("10 seconds")` runs immediately because the 20s tick was missed. None starts overlapping copies of the operation.

> **Warning:** `Schedule.forever` adds no delay. Retrying a fast failure with it can create a hot loop. Bound retries and give long-lived pollers a cadence and a lifetime, such as an owning scope.

### Composing schedules

`Schedule.max([...])` continues only while *all* schedules recur and waits for the slowest delay. `Schedule.min([...])` continues while *any* schedule recurs and waits for the fastest delay. `Schedule.concat` sequences one policy after another, and `Schedule.upTo` bounds an existing policy by elapsed duration, recurrence count, or both.

```ts
import { Schedule } from "effect"

// Apply jitter before the cap, or a 10-second delay could grow to nearly 12.
const hrisRetryPolicy = Schedule.min([
  Schedule.exponential("250 millis").pipe(Schedule.jittered),
  Schedule.spaced("10 seconds")
]).pipe(Schedule.upTo({ times: 7 }))

// === Merit-cycle sync policy ===
// Retry aggressively at first (3 quick attempts), then back off to a slow
// steady heartbeat — useful for a quarterly merit-cycle data sync.
const warmThenSteady = Schedule.exponential("100 millis").pipe(
  Schedule.upTo({ times: 3 }),
  Schedule.concat(Schedule.spaced("5 seconds"))
)
```

`max` and `min` output the selected `Duration`, so add `Schedule.passthrough` later if the retry input must become the output. **Put a count bound outside `min`**: `min([backoff, recurs(3)])` would pick the zero delay at first and then keep going with the backoff. It does not stop after three retries.

`concatResult(first, second)` preserves which phase emitted an output: first-phase values are `Result.Failure`, second-phase values are `Result.Success`. Use it instead of `concat` when downstream logic must distinguish warm-up from steady state.

`upTo({ times: n })` counts **recurrences**. A retry/repeat effect can therefore run up to `n + 1` times. `upTo({ duration })` and `during` compare elapsed time **at the step**, starting at the first step, inclusive of the limit. They do not shorten the chosen delay or cancel running work. For example, `spaced("10 seconds").pipe(Schedule.upTo({ duration: "5 seconds" }))` still admits a ten-second wait on the first failure. Put `Effect.timeout` **outside** `Effect.retry` to time out the entire operation, including the initial call and sleeps.

Official guide: [Choosing and combining schedules](https://effect.website/docs/v4/scheduling/choosing-and-combining-schedules) (`upTo`, `while`, `modifyDelay`, `jittered`, `tap`, `max`, `min`, and `concat`).

### Filtering on the input

Schedules receive the error (for retry) or success value (for repeat) as input. Use `Schedule.while` to short-circuit on non-retryable failures, avoiding burning retry budget on permanent errors.

```ts
import { Duration, Effect, Schedule, Schema } from "effect"

class HrisError extends Schema.TaggedError<HrisError>()("HrisError", {
  message: Schema.String,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  retryable: Schema.Boolean
}) {}

// Only retry when the HRIS says the failure is transient (e.g. 503, not 404).
const hrisRetry = Schedule.exponential("250 millis").pipe(
  Schedule.jittered,
  (backoff) => Schedule.min([backoff, Schedule.spaced("10 seconds")]),
  Schedule.setInputType<HrisError>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ times: 7 })
)

// Put tap after the filters so only admitted retries are logged.
const instrumented = hrisRetry.pipe(
  Schedule.tap(({ duration, input }) =>
    Effect.logDebug(
      `Retrying HRIS after ${input.status}: ${input.message}; next attempt in ${Duration.format(duration)}`
    )
  )
)

declare const fetchEmployee: (id: string) => Effect.Effect<{ name: string }, HrisError>

// A permanent failure or exhausted policy still leaves HrisError in E.
const loadEmployee = fetchEmployee("emp-42").pipe(Effect.retry(instrumented))
```

`tap`, `addDelay`, and `modifyDelay` receive `{ input, output, duration, attempt, start, now, elapsed, elapsedSincePrevious }`. Step attempts start at **1**. Inside the operation, `yield* Schedule.CurrentMetadata` instead describes the step that led to this run: attempt **0** on the initial `retry`/`repeat` run, then 1, 2, … . `Effect.schedule` starts at 1 because it steps first. The timestamps and elapsed fields are milliseconds measured **before** the sleep. A failing `tap` or predicate adds its own error to the runner's error channel.

`addDelay` adds to the chosen wait; `modifyDelay` replaces it. Treat a parsed `Retry-After` as a **minimum**. If the provider wants two minutes but you permit at most one, stop and return the error rather than retry early:

```ts
import { Duration, Effect, Schedule } from "effect"

interface ProviderError {
  readonly status: 400 | 429 | 500 | 503
  readonly retryAfter: Duration.Duration | undefined
}

const providerRetry = Schedule.exponential("1 second").pipe(
  Schedule.setInputType<ProviderError>(),
  Schedule.modifyDelay(({ input, duration }) =>
    Effect.succeed(
      input.retryAfter === undefined ? duration : Duration.max(duration, input.retryAfter)
    )
  ),
  Schedule.upTo({ times: 6 }),
  Schedule.while(({ input, duration }) =>
    (input.status === 429 || input.status >= 500) &&
    Duration.isLessThanOrEqualTo(duration, Duration.minutes(1))
  )
)
```

`Schedule.while` also accepts a type guard over the metadata object — `(meta): meta is Schedule.Metadata<Output, NarrowedInput> => …` — and then narrows the resulting schedule's input and output types. When the predicate belongs to one call site rather than to a shared policy, the [options object](#shorthand-options-for-retry-and-repeat) is shorter than `setInputType` plus `while`.

Official guide: [Retrying](https://effect.website/docs/v4/error-management/retrying).

### Polling with repeat and passthrough

`Effect.repeat` repeats on success and stops on failure. Combined with `Schedule.passthrough`, poll for a terminal state and get the final value back.

```ts
import { Effect, Schedule } from "effect"

type ApprovalStatus = "Pending" | "Approved" | "Rejected"

declare const getMeritApprovalStatus: (
  cycleId: string
) => Effect.Effect<ApprovalStatus>

const pollUntilSettled = Schedule.spaced("10 seconds").pipe(
  Schedule.setInputType<ApprovalStatus>(),
  Schedule.passthrough,           // output = the latest ApprovalStatus
  Schedule.while(({ input }) => input === "Pending")
)

// The final output of Effect.repeat is the last ApprovalStatus that caused
// the schedule to stop — "Approved" or "Rejected".
const waitForMeritApproval = (cycleId: string) =>
  getMeritApprovalStatus(cycleId).pipe(Effect.repeat(pollUntilSettled))
```

`Effect.repeatOrElse(effect, schedule, orElse)` handles a typed failure of the operation **or the schedule**. Its fallback returns the schedule's output type and receives the last successful step's metadata (`None` before any successful step). In contrast, `Effect.retryOrElse(effect, policy, orElse)` calls `orElse(lastError, scheduleOutput)` when the policy **completes**; a failure in the policy itself propagates rather than triggering that fallback.

```ts
import { Effect, Option, Schedule } from "effect"

declare const sendPayrollHeartbeat: Effect.Effect<void, "Disconnected">

// Ends with the number of completed beats instead of an error.
const heartbeat = Effect.repeatOrElse(
  sendPayrollHeartbeat,
  Schedule.spaced("30 seconds"),
  (error, previous) =>
    Effect.logWarning(`payroll heartbeat stopped: ${error}`).pipe(
      Effect.as(Option.match(previous, {
        onNone: () => 0,
        onSome: (meta) => meta.attempt
      }))
    )
)
```

Official guide: [Using schedules](https://effect.website/docs/v4/scheduling/using-schedules).

### Shorthand options for retry and repeat

`Effect.retry` and `Effect.repeat` also accept a plain options object instead of a `Schedule`:

| Key | Meaning on `retry` | Meaning on `repeat` |
| --- | --- | --- |
| `schedule` | Pacing and bounds between attempts | Pacing and bounds between runs |
| `while` | Keep retrying while the **error** matches | Keep repeating while the **success value** matches |
| `until` | Stop retrying once the error matches | Stop repeating once the value matches |
| `times` | At most `n` retries after the first attempt | At most `n` repetitions after the first run |

The runner starts with `Schedule.passthrough(schedule ?? Schedule.forever)` and applies `while`, then the negation of `until`, then `times`. All applicable checks must allow another run.

- **The result is the last value, not a schedule counter.** `Effect.repeat(poll, { until })` returns the value that satisfied `until`.
- **Omitting `schedule` means zero delay.** `{ while: isTransient }` alone is an unbounded hot loop against a struggling dependency. Always pair a predicate with `schedule`, `times`, or both.
- **`schedule` or `times` cancels type narrowing.** A type-guard `while`/`until` only narrows the result (on `repeat`) or the error (on `retry`) when the options object has neither `schedule` nor `times`. Either one can end the loop before the predicate does — a capped recurrence count or a schedule that completes on its own — so the compiler keeps the original, unnarrowed type whenever `schedule`/`times` is present, even though the refinement itself is unchanged.

Predicates may return `boolean` or an `Effect` of `boolean`. With a bare `{ until }` or `{ while }` and no `schedule`/`times`, a type guard narrows the result: `until` narrows the success type on `repeat`, and `while` alone removes that error from `E` on `retry` — it is retried without limit, so it can never be the final failure. Add `schedule` or `times` back for pacing or a hard cap, and the result or error type widens to the source type again.

```ts
import { Effect, Schedule, Schema } from "effect"

class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()(
  "HrisUnavailable",
  { status: Schema.Int }
) {}

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()(
  "EmployeeNotFound",
  { employeeId: Schema.String }
) {}

declare const fetchEmployee: (
  id: string
) => Effect.Effect<{ readonly name: string }, HrisUnavailable | EmployeeNotFound>

declare const getApprovalStatus: Effect.Effect<"Pending" | "Approved" | "Rejected">

// Timing is a reusable, named value with no opinion about error types.
const hrisBackoff = Schedule.exponential("250 millis").pipe(Schedule.jittered)

// Classification sits at the call site that knows what this operation can fail with.
// The bound may stop a transient retry, so either error can still escape.
const loadEmployee = (id: string) =>
  fetchEmployee(id).pipe(
    Effect.retry({
      schedule: hrisBackoff,
      times: 4,
      while: (error) => error._tag === "HrisUnavailable"
    })
  )

// repeat is success-driven. With no `schedule`/`times`, `until`'s refinement
// is the only way the loop can stop, so it is also the only type the result
// needs to carry.
const settled: Effect.Effect<"Approved" | "Rejected"> = Effect.repeat(getApprovalStatus, {
  until: (status): status is "Approved" | "Rejected" => status !== "Pending"
})

// Add `schedule` back for pacing between polls, and the result widens to the
// full status type again: the schedule could in principle end the loop
// before `until` does, even though the refinement text is unchanged.
const settledPaced: Effect.Effect<"Pending" | "Approved" | "Rejected"> = Effect.repeat(getApprovalStatus, {
  schedule: Schedule.spaced("10 seconds"),
  until: (status): status is "Approved" | "Rejected" => status !== "Pending"
})
```

| Put the predicate… | When |
| --- | --- |
| On the call site (`{ schedule, while }`) | The classification is specific to one operation; the timing policy is shared and stays input-agnostic |
| In the schedule (`Schedule.while`) | The whole policy — timing *and* classification — is shared and its error type is fixed, or the predicate needs `attempt`, `elapsed`, or the computed `duration` |

A third form avoids `Schedule.setInputType`: pass a builder, `Effect.retry(($) => $(hrisBackoff).pipe(Schedule.while(({ input }) => input._tag === "HrisUnavailable")))`. The `$` function pins the schedule's input to the effect's error type (or success type, for `repeat`).

### Retry policy checklist

A retry policy is a specification, so write it down before composing combinators, then [test its shape](#testing-a-policy).

- **Classify first.** Which typed errors are transient? Defects and interruption are never retried; everything not named retryable must fail on the first attempt.
- **Bound it.** Use `upTo({ times })` for the recurrence count and an outer `Effect.timeout` for the overall deadline. A timeout **inside** retry restarts on every attempt if its error is retryable.
- **Pace it.** Backoff with a per-delay cap, plus `Schedule.jittered` in production so recovering callers do not synchronize.
- **Retry the transient operation, not the whole use case.** Wrap the HRIS call, not the workflow that also wrote an audit row.
- **Build the side effect inside the retried Effect.** `Effect.tryPromise(() => pending)` observes the same Promise on every attempt. Use `Effect.tryPromise(() => client.fetch(id))` to start fresh work. `Effect.promise` turns rejection into a defect, which `retry` does not handle.
- **Confirm idempotency** for anything that writes; retry gives at-least-once attempts.
- **Decide what is observed:** a `Schedule.tap` log or metric per retry, and the final failure left in `E`.

Interruption cancels a pending delay and requests interruption of an active attempt. It cannot undo an external write or automatically cancel a foreign Promise. Pass the `AbortSignal` supplied by `Effect.tryPromise` to clients that support cancellation.

### Scheduled repeat via Schedule.cron

`Schedule.cron` accepts a five-field expression (or six with seconds), a zone name or `DateTime.TimeZone`, and an optional `{ onDstOverlap }` policy (see [Cron](#cron)). A pre-parsed `Cron` keeps its own policy. The runner reads `Clock` to find the next tick. If the delay rounds to zero nanoseconds it chooses the following tick. Without an explicit zone it uses the host zone, **not** `DateTime.CurrentTimeZone`; named zones need runtime `Intl` data.

```ts
import { Effect, Schedule } from "effect"

declare const kickOffMeritCycle: Effect.Effect<void>

// "0 8 1 1,4,7,10 *" = 08:00 on the first day of Jan, Apr, Jul, Oct
// — a quarterly merit-cycle kickoff in New York time.
const quarterlyCycle = Schedule.cron(
  "0 8 1 1,4,7,10 *",
  "America/New_York"
)

// Effect.repeat runs the effect once immediately then at each cron tick.
const meritCycleJob = kickOffMeritCycle.pipe(Effect.repeat(quarterlyCycle))

// Effect.schedule consults the schedule first: nothing runs until the next tick.
const meritCycleJobOnTick = kickOffMeritCycle.pipe(Effect.schedule(quarterlyCycle))
```

**`Effect.repeat` always evaluates the effect once before it asks the schedule anything; `Effect.schedule` steps the schedule first.** A deploy or crash-restart therefore re-runs a `repeat`-driven job immediately, which is rarely what a quarterly kickoff or nightly payroll run wants. The same difference shows up in counts: `Effect.repeat(task, Schedule.recurs(2))` runs three times, `Effect.schedule(task, Schedule.recurs(2))` runs twice. `Effect.schedule` feeds the schedule `undefined` on that first step, so it accepts only schedules whose input type is `unknown`; `Effect.scheduleFrom(effect, initial, schedule)` seeds a typed initial input instead.

### Running a side task for as long as the main task runs

To log progress or send a heartbeat while real work runs, race an endlessly repeating effect against the main effect: the repeater never completes, so when the main effect finishes first the repeater is interrupted with no fork bookkeeping.

```ts
import { Effect, Schedule } from "effect"

declare const runMeritCycle: Effect.Effect<number, "BudgetExceeded">

const progress = Effect.log("merit cycle still running").pipe(
  Effect.repeat(Schedule.fixed("5 seconds"))
)

// raceFirst settles with whichever side completes first, success or failure.
const program = Effect.raceFirst(runMeritCycle, progress)
```

> **Warning:** `Effect.race` waits for the first *success*, so a failed main task can leave you waiting forever for the repeater. `raceFirst` observes the first completion, including heartbeat failure. If a lost heartbeat should not cancel the work, handle its typed error **before** repeating: `heartbeat.pipe(Effect.ignore, Effect.repeat(Schedule.fixed("5 seconds")))`. Ignoring failure **after** `repeat` would let the side task finish successfully and win the race.

### Inspecting a schedule

`Schedule.toStep` gives you a fresh stateful step function. Feed it timestamps and inputs to check the delay sequence without running the job or automatically sleeping. Each step is a `Pull`: success is `[output, delay]`, exhaustion is `Done` and failures propagate. Schedule effects such as logging still run.

```ts
import { Duration, Effect, Pull, Schedule } from "effect"

const policy = Schedule.min([
  Schedule.exponential("250 millis"),
  Schedule.spaced("2 seconds")
]).pipe(Schedule.upTo({ times: 5 }))

const delays = Effect.gen(function*() {
  const step = yield* Schedule.toStep(policy)
  const millis: Array<number> = []

  let now = 0
  const loop: Effect.Effect<void> = Effect.suspend(() => step(now, undefined)).pipe(
    Effect.flatMap(([, delay]) => {
      const wait = Duration.toMillis(delay)
      millis.push(wait)
      now += wait // Simulate an instantaneous operation between sleeps.
      return loop
    }),
    Pull.catchDone(() => Effect.void)
  )

  yield* loop
  return millis // [250, 500, 1000, 2000, 2000]
})
```

`Schedule.toStepWithSleep` and `toStepWithMetadata` instead read the clock and **sleep** for the computed delay before yielding the output or metadata. Keep `Schedule.jittered` out of an exact trace, or pin it with `Random.withSeed`.

### Testing a policy

**Asserting only the final value and an attempt count proves little**: that test also passes for a policy with no backoff at all, for one that retries permanent errors, and for one with the wrong multiplier or cap. Assert the policy's shape on both paths instead:

- **Retryable path:** record `attempt@virtualMillis` from `Clock.currentTimeMillis` inside the operation and assert the exact timeline — for `Schedule.exponential("100 millis")` bounded to two recurrences, `["attempt-1@0", "attempt-2@100", "attempt-3@300"]`.
- **Non-retryable path:** run the same harness with a permanent error and assert exactly one attempt, at time zero, with the error still in `E`.
- **Exhaustion:** with an error that never clears, assert the attempt count equals the bound plus one and that the last typed error is what the caller sees.
- **Keep jitter out of the asserted policy.** Compose `Schedule.jittered` only in the production policy, or pin it with `Random.withSeed`.

The complete harness is in [Recipe: Typed Retry with TestClock](../recipes/retry-with-test-clock); [TestClock](../tooling/testing-dev-tooling#testclock) covers the fork–adjust–join mechanics.

### Quick reference

| Combinator | Semantics |
| --- | --- |
| `recurs(n)` | Stop after n additional recurrences |
| `spaced(d)` | Fixed gap after each completion |
| `fixed(d)` | Cadence aligned to this schedule's first step; skip missed ticks |
| `windowed(d)` | Sleep to the next elapsed-time window boundary |
| `duration(d)` | Recur exactly once after `d` |
| `once` | Recur immediately once, with no delay; outputs `void` |
| `exponential(base)` | Exponential delay, 2× factor by default |
| `fibonacci(one)` | Fibonacci delay growth: `one`, `one`, `2·one`, `3·one`, `5·one`, … |
| `during(d)` | Allow steps through elapsed time `d` inclusive; adds no delay |
| `forever` | Recur without end and without delay; outputs the recurrence count |
| `identity<A>()` | Recur without end; output equals input |
| `max([s1, s2])` | Continue while all recur; use the slowest delay |
| `min([s1, s2])` | Continue while any recur; use the fastest delay |
| `concat(s)` | Run self then other sequentially |
| `jittered` | Multiply delay by 0.8–1.2 randomly |
| `while(pred)` | Stop when predicate returns false |
| `passthrough` | Output the input instead of policy output |
| `upTo({ duration, times })` | Check elapsed time and/or recurrence count at each step, not a timeout |
| `addDelay(f)` | Add an effectful metadata-derived delay |
| `modifyDelay(f)` | Replace the selected delay effectfully |
| `tap(({ input, output, duration, ... }))` | Observe full step metadata |
| `cron(expr, tz?)` | Sleep to next cron wall-clock match |
| `toStep(schedule)` | Extract the step function to inspect or unit-test the delay sequence |

| Runner | First execution | Input fed to the schedule | Result |
| --- | --- | --- | --- |
| `Effect.retry(effect, policy)` | Immediately | Each typed error | The first success; the last error if the policy stops |
| `Effect.repeat(effect, schedule)` | Immediately | Each success value | The schedule's final output (the last value, for the options form) |
| `Effect.schedule(effect, schedule)` | After the schedule's first delay | `undefined`, then each success value | The schedule's final output |
| `Effect.retryOrElse` / `Effect.repeatOrElse` | As `retry` / `repeat` | As above | `retryOrElse`: fallback on exhaustion; `repeatOrElse`: fallback on typed operation or schedule failure |

**Reach for it when** you need to retry failed API calls with backoff, poll a workflow for a terminal state, run background jobs on a cron cadence, or express any policy combining timing, attempt count, and error classification.

## Duration

`effect/Duration` — stable

**What it is.** `Duration` is Effect's typed time-span value. Every scheduling API, timeout, and sleep accepts a `Duration.Input` — a raw number (millis), a string like `"5 seconds"`, or a `Duration` object. For arithmetic or comparison, construct a real `Duration` first.

**Mental model.** A tagged value preserving finite integral milliseconds as `number`, sub-millisecond/exact values as nanosecond `bigint`, and explicit positive/negative infinity. It implements `Equal`, `Pipeable`, and `Inspectable`; module-level `Order` and `Equivalence` support sorting, clamping, and min/max. Hashes are canonical across equal millis/nanos representations, so semantically equal durations are safe as `HashMap`/`HashSet` keys.

```ts
import { Duration } from "effect"

// Construction — pick the unit that matches your domain
const heartbeat = Duration.millis(50)
const ttl       = Duration.seconds(30)
const lease     = Duration.minutes(15)
const day       = Duration.days(1)

// A fixed 365-day interval. Calendar-based 12-month cliffs belong in DateTime.
const fixedYear = Duration.days(365)

// String shorthand works wherever Duration.Input is accepted:
// "200 millis", "5 seconds", "2 minutes", "1 hour", "3 days", "1 week"

// Arithmetic
const totalReview = Duration.sum(Duration.weeks(1), Duration.days(2))   // 9 days
const doubled     = Duration.times(Duration.hours(2), 2)                // 4 h
const overtime    = Duration.subtract(Duration.hours(9), Duration.hours(8)) // 1 h

// Comparisons — e.g. is a fixed interval already past?
Duration.isLessThan(Duration.days(200), fixedYear)      // true (200d < 365d)
Duration.isGreaterThan(Duration.weeks(52), fixedYear)   // false
Duration.between(Duration.days(300), {
  minimum: Duration.days(180),
  maximum: Duration.days(365)
})  // true — 300d is within the range

// Conversion
Duration.toMillis(Duration.days(1))       // 86_400_000
Duration.toSeconds(Duration.minutes(15)) // 900

// Human-readable formatting — useful in review-deadline notifications
Duration.format(Duration.sum(Duration.days(30), Duration.hours(4)))  // "30d 4h"

// ISO 8601 durations for wire formats that require them
Duration.formatIso(Duration.minutes(90))  // Option.some("PT1H30M")
Duration.fromIso("P1W2D")                 // Option.some(Duration.days(9))
Duration.fromIso("P1M")                   // Option.none() — months have no fixed length
```

`Duration.formatIso` balances into days (24 hours), hours, minutes, and seconds with up to nine fractional digits, writes `"PT0S"` for zero and a leading `-` for negative values, and returns `Option.none()` for an infinite duration. `Duration.fromIso` accepts weeks, days, hours, minutes, and seconds (a fraction only on the last time component) and rejects years and months. `Duration.toMicros` joins `toMillis`, `toSeconds`, and the other numeric converters.

> **Tip:** `Duration.Input` accepts strings like `"500 millis"`, `"5 seconds"`, `"2 minutes"`, `"1 hour"`, `"3 days"`, and `"1 week"`. You never need to multiply by 1000 to pass a duration to `Effect.sleep`, `Schedule.spaced`, or `Effect.timeout` — just write the human name.

### Parsing untrusted durations and interop edges

**Parse a duration once, at startup, into a `Duration`, and pass that value everywhere after.** A bare `5` in a config file or function signature does not say seconds, milliseconds, or attempts; a `Duration` cannot be misread.

| Source of the value | Use | On bad input |
| --- | --- | --- |
| Environment / config provider | `Config.Duration("HRIS_TIMEOUT")` | Typed `ConfigError` at startup |
| JSON, HTTP payloads, database text | `Schema.DurationFromString` inside the boundary schema | `SchemaError` from decoding |
| A wire format that mandates ISO 8601 (`"PT1H30M"`) | `Schema.DurationFromIsoString` | `SchemaError` from decoding; encoding fails for infinite durations |
| A value already typed as `Duration.Input` | `Duration.fromInput(input)` | `Option.none()` |
| A literal you control | `Duration.fromInputUnsafe("5 seconds")`, or a constructor | Throws — never feed it external text |

`Duration.fromInput` and `fromInputUnsafe` accept the full `Duration.Input` union: a `number` is **milliseconds**, a `bigint` is **nanoseconds**, a string is `"<n> <unit>"` (`nanos` through `weeks`, singular or plural) or `"Infinity"` / `"-Infinity"`, a `[seconds, nanos]` tuple is high-resolution time, and an object such as `{ minutes: 1, seconds: 30 }` adds its fields. `Schema.DurationFromString` decodes **strings only**; `Config.Duration` parses text from its provider. Their string grammars agree, not their full accepted input domains.

**Parsing is not validation of a timeout.** Numeric `NaN` becomes zero, and negative or infinite durations can parse successfully. For a finite positive delay check `Duration.isFinite(d) && Duration.isPositive(d)` and enforce your own upper bound before handing it to a native timer.

```ts
import { Config, Duration, Effect, Option, Schema } from "effect"

// Deployment input: a malformed value is a named startup failure.
const hrisTimeout = Config.Duration("HRIS_TIMEOUT").pipe(
  Config.withDefault(Duration.seconds(5))
)

// Boundary schema: "90 seconds" on the wire, Duration in the domain.
const SyncSettings = Schema.Struct({
  pollEvery: Schema.DurationFromString
})

// "No TTL" is a value, not a magic number.
const cacheTtl = Option.getOrElse(
  Duration.fromInput("15 minutes"),
  () => Duration.infinity
)

const program = Effect.gen(function*() {
  const timeout = yield* hrisTimeout
  if (!Duration.isPositive(timeout) || Duration.isGreaterThan(timeout, Duration.minutes(1))) {
    return yield* Effect.fail("HRIS_TIMEOUT must be positive and at most one minute")
  }
  // Combine spans with Duration arithmetic, not + and *.
  const budget = Duration.sum(Duration.times(timeout, 3), Duration.seconds(1))

  // Convert to a number only where a foreign API demands one.
  const timer = setTimeout(() => {}, Duration.toMillis(budget))
  clearTimeout(timer)

  return { budget, cacheTtl, SyncSettings }
})
```

- **`Duration.infinity` has no nanosecond value**: `Duration.toNanos` returns `Option.none()` for it, while `Duration.toNanosUnsafe` throws. Use the `Option` form whenever a configurable TTL or timeout may be infinite.
- **Pick the codec by the precision and range you promise.** `Schema.DurationFromMillis` encodes through a JavaScript `number` and can lose nanoseconds. `Schema.DurationFromNanos` uses an exact `bigint` but cannot encode infinity. `Schema.DurationFromString` carries `"Infinity"` and exact nanosecond strings, but is not a universal round trip: `Duration.millis(1e25)` encodes as `"1e+25 millis"`, which the decimal parser rejects.
- **Large finite integer milliseconds convert through `bigint` before scaling to nanoseconds.** This avoids overflow in `millis * 1_000_000` and preserves the represented integer's precision; it cannot recover precision already lost in an input JavaScript number. Equal millisecond and nanosecond representations compare and hash equally even at very large magnitudes.
- **Fractional scaling rounds to the nearest nanosecond, ties away from zero.** `Duration.times(Duration.nanos(3n), 0.5)` is `2n` nanoseconds; negative ties round away from zero too. Non-finite scaling and overflowing nanosecond input totals are normalized through Duration's infinity/zero handling rather than throwing during `BigInt` conversion.

See [Configuration & Secrets](../foundations/configuration-secrets) for loading the rest of the startup configuration.

Official guide: [Duration](https://effect.website/docs/v4/data-types/duration).

**Reach for it when** you need to express, compare, add, or format typed time spans rather than raw millisecond numbers. It is the currency of every scheduling and timeout API in the library.

## DateTime

`effect/DateTime` — stable

**What it is.** `DateTime.Utc` represents an instant. `DateTime.Zoned` adds either a named zone with its time-zone rules or a fixed offset. The same UTC instant can be Monday for payroll in London and Sunday for an employee in Los Angeles.

**Mental model.** An instant is always stored as UTC epoch milliseconds. A `Zoned` value wraps that instant with a timezone tag so calendar-math (add 1 month, start of week) respects DST transitions. Attaching a zone does not change the underlying timestamp — it changes the lens through which it is read.

> **Warning:** `DateTime.now` and `DateTime.nowInCurrentZone` read Effect's `Clock`, so `TestClock` controls them. `DateTime.nowUnsafe()` and `new Date()` read global wall time and bypass that service; reserve them for synchronous boot code outside an Effect. Constructing/parsing a known timestamp is pure and does not have this problem.

### Computing dates and deadlines

```ts
import { DateTime, Effect } from "effect"

// EquityGrant domain type
interface EquityGrant {
  readonly employeeId: string
  readonly shares: number
  readonly grantDate: DateTime.Utc
}

// One-year cliff + monthly vesting over 48 months (standard 4-yr schedule).
// Returns the number of whole shares vested as of `asOf`.
function vestedShares(grant: EquityGrant, asOf: DateTime.Utc): number {
  const cliffEnd = grant.grantDate.pipe(DateTime.add({ months: 12 }))

  // Before the cliff: no shares vested
  if (DateTime.isLessThan(asOf, cliffEnd)) return 0

  // Count completed calendar months. A duration/30.44 approximation can
  // under-vest at the exact cliff because calendar months have varying lengths.
  const grantParts = DateTime.toParts(grant.grantDate)
  const asOfParts = DateTime.toParts(asOf)
  let monthsVested = (asOfParts.year - grantParts.year) * 12 + asOfParts.month - grantParts.month
  // Compare the actual anniversary, including time of day and month-end clamping.
  const anniversary = DateTime.add(grant.grantDate, { months: monthsVested })
  if (DateTime.isLessThan(asOf, anniversary)) monthsVested -= 1
  const fraction = Math.min(monthsVested / 48, 1)
  return Math.floor(grant.shares * fraction)
}

const checkVesting = Effect.gen(function*() {
  // Clock-driven "now" — safe in tests via TestClock
  const today: DateTime.Utc = yield* DateTime.now

  const grant: EquityGrant = {
    employeeId: "emp-101",
    shares: 4800,
    grantDate: DateTime.makeUnsafe("2023-01-15T00:00:00Z")
  }

  const vested = vestedShares(grant, today)
  yield* Effect.log(`Vested shares as of ${DateTime.formatIsoDate(today)}: ${vested}`)

  // Review-cycle deadline: 90 days from today
  const reviewDeadline = today.pipe(DateTime.add({ days: 90 }))
  yield* Effect.log(`Q3 merit review deadline: ${DateTime.formatIso(reviewDeadline)}`)
})
```

### Parsing safely

```ts
import { DateTime, Option } from "effect"

// make() returns Option.Option<DateTime.Utc> — never throws
const parsed: Option.Option<DateTime.Utc> =
  DateTime.make("2024-06-15T14:30:00.000Z")

// From epoch millis (e.g. a grantDate stored as a number in the HRIS)
const fromEpoch: Option.Option<DateTime.Utc> = DateTime.make(1_718_460_600_000)

// Epoch-second boundaries avoid hand-written ×1000 / ÷1000 conversions.
const fromSeconds: DateTime.Utc = DateTime.fromEpochSeconds(1_718_460_600)
DateTime.toEpochSeconds(fromSeconds) // 1_718_460_600

// When you're certain the string is valid (e.g. a hardcoded grant date):
const grantDate = DateTime.makeUnsafe("2023-01-15T00:00:00Z")
```

`DateTime.DateTime.Input` accepts an existing `DateTime`, JavaScript `Date`, epoch milliseconds, `{ epochMilliseconds }` with an optional `timeZoneId`, a string, or partial parts such as `{ year: 2026, month: 4 }` applied to the Unix epoch in UTC. `make` preserves an existing `Zoned` value; use `makeZoned` to read a `timeZoneId` from an object.

> **Warning:** `DateTime.make("2026-01-01T04:00:00")` interprets zone-less text as UTC (`04:00Z`). `DateTime.make(new Date("2026-01-01T04:00:00"))` receives an instant JavaScript already interpreted in the host zone (`03:00Z` on a UTC+1 host). Prefer ISO text with `Z` or an offset; for wall-clock input use [`makeZoned` with `adjustForTimeZone`](#constructing-zoned-values-from-wall-clock-input). `DateTime.fromDateUnsafe` throws on an invalid `Date`.

`make` returns `None` for an unparseable value, **not** every invalid calendar date. JavaScript can normalize `"2026-02-30"` to March 2, and support for loose text such as `"Jan 15 2024 10:00"` varies by runtime. For a strict `YYYY-MM-DD` field, validate the shape and compare `formatIsoDateUtc` of the parsed result with the input.

### Time zones (IANA)

```ts
import { DateTime, Effect, Option } from "effect"
import { NodeRuntime } from "@effect/platform-node"

const program = Effect.gen(function*() {
  const now = yield* DateTime.now

  // Attach a known IANA zone — unsafe (throws if zone is invalid)
  const nyTime = now.pipe(DateTime.setZoneNamedUnsafe("America/New_York"))

  // Safe variant returns Option — use when zone comes from user input
  const sfTime: Option.Option<DateTime.Zoned> = now.pipe(
    DateTime.setZoneNamed("America/Los_Angeles")
  )

  // Render with offset and zone id: "2026-06-20T10:00:00.000-04:00[America/New_York]"
  const isoZoned = DateTime.formatIsoZoned(nyTime)
  yield* Effect.log(`Merit cycle closes at: ${isoZoned}`)

  // Read the current zone from the CurrentTimeZone service
  const localNow: DateTime.Zoned = yield* DateTime.nowInCurrentZone
  yield* Effect.log(DateTime.formatIsoZoned(localNow))
}).pipe(
  // Provide New York as the application-wide current zone
  Effect.provide(DateTime.layerCurrentZoneNamed("America/New_York")),
  NodeRuntime.runMain
)
```

A zone is a value of its own, `DateTime.TimeZone`, with two variants: `TimeZone.Named` (an IANA id, DST-aware) and `TimeZone.Offset` (fixed milliseconds from UTC). **An offset zone never follows daylight saving**, so store the IANA id whenever the zone describes a place. Validate a user-supplied zone once and reuse the value:

| Constructor | Accepts | Result |
| --- | --- | --- |
| `DateTime.zoneFromString(text)` | `"+05:30"` or `"Asia/Kolkata"`; malformed or out-of-range offsets are `None` | `Option<TimeZone>` |
| `DateTime.zoneMakeNamed(id)` | IANA id | `Option<TimeZone.Named>` |
| `DateTime.zoneMakeNamedEffect(id)` | IANA id | Effect failing with `IllegalArgumentError` |
| `DateTime.zoneMakeNamedUnsafe(id)` | IANA id you control | Throws on an unknown id |
| `DateTime.zoneMakeOffset(millis)` / `DateTime.zoneMakeLocal()` | Offset in ms / the host zone | `TimeZone` |

```ts
import { DateTime, Option } from "effect"

// An employee profile stores either an IANA id or a fixed offset.
const parseProfileZone = (raw: string): DateTime.TimeZone =>
  DateTime.zoneFromString(raw).pipe(
    Option.getOrElse(() => DateTime.zoneMakeOffset(0)) // fall back to UTC
  )

const reviewOpens = DateTime.makeUnsafe("2026-03-01T00:00:00Z")

// setZone re-reads the same instant through a validated zone value.
const forEmployee = DateTime.setZone(reviewOpens, parseProfileZone("Asia/Kolkata"))
// setZoneOffset is the fixed-offset shortcut (+05:30 in milliseconds).
const fixedOffset = DateTime.setZoneOffset(reviewOpens, 5.5 * 60 * 60 * 1000)
```

`DateTime.zoneToString(zone)` renders the id or offset back to text.

**A named zone keeps the identifier you supplied**, including aliases such as `"US/Eastern"`. When the `Intl` resolved id differs only in case, Effect adopts that casing. `zoneToString`, the bracket in `formatIsoZoned`, and the Schema string and JSON encodings use the resulting `id`, but `Equal` and `Hash` use the resolved id. On a host where two aliases resolve to the same id, equal zones can serialize differently. Normalize against your own canonical list when stored text must be stable.

### Constructing zoned values from wall-clock input

`setZone*` attaches a zone to an instant that is already correct. The other common case is the reverse: the input is a **local wall-clock reading** — "the merit cycle closes at 09:00 in New York" — and the instant is what you need to compute.

**For zone-less text `DateTime.makeZoned` defaults to UTC interpretation and then attaches the requested zone.** `adjustForTimeZone: true` interprets those fields as local time in that zone instead. Omitting `timeZone` on an ordinary timestamp captures the host's **fixed offset at that instant**, not its DST rules. For a local calendar pass `DateTime.zoneMakeLocal()` explicitly.

```ts
import { DateTime, Option } from "effect"

const local = "2026-03-02T09:00:00"

// Input read as UTC, zone attached: 04:00 in New York.
const attached = DateTime.makeZonedUnsafe(local, { timeZone: "America/New_York" })
DateTime.formatIsoZoned(attached) // "2026-03-02T04:00:00.000-05:00[America/New_York]"

// Input read as New York wall-clock time: 09:00 there, 14:00 UTC.
const wallClock = DateTime.makeZonedUnsafe(local, {
  timeZone: "America/New_York",
  adjustForTimeZone: true
})
DateTime.formatIsoZoned(wallClock) // "2026-03-02T09:00:00.000-05:00[America/New_York]"
DateTime.formatIso(wallClock)      // "2026-03-02T14:00:00.000Z"

// A payroll cutoff at 02:30 on the day clocks spring forward does not exist.
const cutoff = DateTime.makeZoned("2026-03-08T02:30:00", {
  timeZone: "America/New_York",
  adjustForTimeZone: true,
  disambiguation: "reject"
}) // Option.none()

// formatIsoZoned and makeZonedFromString round-trip without losing the zone.
const restored: Option.Option<DateTime.Zoned> = DateTime.makeZonedFromString(
  DateTime.formatIsoZoned(wallClock)
)
```

Daylight-saving transitions make some wall-clock readings nonexistent (the spring-forward gap) and others ambiguous (the repeated hour in autumn). `disambiguation` applies only together with `adjustForTimeZone: true`:

| `disambiguation` | Gap (02:30 on 2026-03-08, New York) | Repeated hour (01:30 on 2026-11-01, New York) |
| --- | --- | --- |
| `"compatible"` (default) | Later reading: 03:30 EDT | Earlier occurrence: 01:30 EDT |
| `"earlier"` | 01:30 EST | 01:30 EDT |
| `"later"` | 03:30 EDT | 01:30 EST |
| `"reject"` | `makeZoned` → `Option.none()`; `makeZonedUnsafe` throws | same |

**Use `"reject"` for deadlines, payroll cutoffs, and anything with legal weight, and surface the rejection to whoever entered the time**; silently moving a cutoff by an hour is a decision a person should make. `DateTime.setZone` accepts the same two options.

### Calendar math and truncation

```ts
import { DateTime } from "effect"

const grantDate = DateTime.makeUnsafe("2023-01-15T09:00:00Z").pipe(
  // Pin to a timezone before doing calendar-aware math
  DateTime.setZoneNamedUnsafe("America/New_York")
)

// Vesting cliff: exactly 12 months after grant date
const cliffDate = grantDate.pipe(DateTime.add({ months: 12 }))

// Start of the merit-review quarter (start of the month, 3 months out)
const reviewStart = grantDate.pipe(DateTime.add({ months: 3 }), DateTime.startOf("month"))

// End of the fiscal year for bonus accrual
const fiscalYearEnd = grantDate.pipe(DateTime.endOf("year"))

// How long until the vesting cliff from today?
const today = DateTime.makeUnsafe("2026-06-20T00:00:00Z")
const timeToCliff = DateTime.distance(today, cliffDate) // Duration (negative = past cliff)

// Subtract a Duration — e.g. 30-day window before the cliff to send reminders
const reminderStart = cliffDate.pipe(DateTime.subtractDuration("30 days"))
```

Month and year arithmetic clamps to the last valid day instead of spilling into the next month: `2026-01-31` plus `{ months: 1 }` is `2026-02-28`, and `2024-02-29` plus `{ years: 1 }` is `2025-02-28`. Consequently adding a month and then subtracting one is not always the identity — compute recurring dates from the original anchor (`grantDate + n months`), not by chaining increments. `DateTime.setParts` / `setPartsUtc` do not clamp: the parts you pass are applied together, so `{ month: 2, day: 15 }` on 31 January is 15 February, but `{ month: 2 }` alone keeps day 31 and rolls over to 3 March. On a zoned value, `setParts` keeps the input's offset whenever it is valid for the new local time and otherwise falls back to `"compatible"` disambiguation, so an edit that starts in or lands in a repeated hour from the later offset stays in the second occurrence: setting `{ hour: 1 }` on 03:30 EST on 2026-11-01 in New York gives 01:30 EST (`-05:00`), not 01:30 EDT.

**Calendar days and elapsed hours differ across DST.** On a zoned value, `DateTime.add` / `subtract` first apply hours, minutes, seconds, and milliseconds as elapsed time, then apply days, weeks, months, and years as calendar operations. Adding `{ hours: 24 }` moves the instant by exactly 24 hours; adding `{ days: 1 }` preserves the local clock time and can span 23 or 25 hours. Use `addDuration` for a fixed elapsed interval. `startOf`, `endOf`, and `nearest` keep a zoned value in the same occurrence of a repeated autumn hour — `startOf("hour")` on the second 01:30 in New York is the second 01:00 (`-05:00`), not the first — and a calendar-unit `endOf` that lands in a repeated hour returns the last instant of the later occurrence. When handing a zoned value to a JavaScript API, `toDateUtc` preserves the instant; `toDate` instead puts its local wall-clock fields into the returned Date's UTC fields.

### Providing the current zone via a Layer

```ts
import { DateTime, Layer } from "effect"

// Named IANA zone — HQ time for the compensation team
const hqZone    = DateTime.layerCurrentZoneNamed("America/New_York")

// Fixed UTC offset — offset is in milliseconds (+05:30 = 5.5 * 60 * 60 * 1000)
const kolkata   = DateTime.layerCurrentZoneOffset(5.5 * 60 * 60 * 1000)

// System local zone of the Node process
const local     = DateTime.layerCurrentZoneLocal

// An already-validated TimeZone value
const fromValue = DateTime.layerCurrentZone(DateTime.zoneMakeNamedUnsafe("Europe/Rome"))
```

`DateTime.nowInCurrentZone` and `DateTime.setZoneCurrent(dateTime)` require `DateTime.CurrentTimeZone`. Unlike `Clock`, it has no default. A Layer supplies it only to the program you provide it to. For a per-request zone use `DateTime.withCurrentZone(zone)`, `withCurrentZoneNamed(id)`, `withCurrentZoneOffset(millis)`, or `withCurrentZoneLocal`. An unknown id adds `IllegalArgumentError` to the effect's error channel for `withCurrentZoneNamed`, or fails the Layer build for `layerCurrentZoneNamed`.

```ts
import { DateTime, Effect } from "effect"

// Render the review deadline in each employee's own zone.
const deadlineFor = (deadline: DateTime.Utc, employeeZone: DateTime.TimeZone) =>
  DateTime.setZoneCurrent(deadline).pipe(
    Effect.map(DateTime.formatIsoZoned),
    DateTime.withCurrentZone(employeeZone)
  )
```

### Formatting

Picking the wrong formatter silently changes what a database column or API consumer receives. Output below is for 09:00 New York time on 2 March 2026.

| Formatter | Zone applied | Output |
| --- | --- | --- |
| `DateTime.formatIso` | UTC, always | `2026-03-02T14:00:00.000Z` |
| `DateTime.formatIsoOffset` | The value's zone | `2026-03-02T09:00:00.000-05:00` |
| `DateTime.formatIsoZoned` | The value's zone | `2026-03-02T09:00:00.000-05:00[America/New_York]` — the form `makeZonedFromString` parses |
| `DateTime.formatIsoDate` / `formatIsoDateUtc` | The value's zone / UTC | `2026-03-02` — the two differ near midnight |
| `DateTime.format(dt, options)` | The value's zone unless `options.timeZone` overrides it | `Intl.DateTimeFormat` output, e.g. `Mar 2, 2026, 9:00 AM` |
| `DateTime.formatUtc` / `formatLocal` | Forced UTC / host zone by default | `formatLocal` honors an explicit `timeZone` |
| `DateTime.formatIntl(dt, formatter)` | The formatter's | Bring your own `Intl.DateTimeFormat` |

**Persist `formatIso` (an instant) or `formatIsoZoned` (an instant plus the place it was meant for); keep `format*` with `Intl` options for display only.**

**Key APIs.** Guards: `isDateTime`, `isUtc`, `isZoned`, `isTimeZone`. Comparison: `min`, `max`, `between`, `isLessThan`, `isGreaterThan`, `distance`. `DateTime.isFuture` and `DateTime.isPast` are Effects that read the `Clock`, so `TestClock` controls them; `isFutureUnsafe` / `isPastUnsafe` read wall time like `nowUnsafe`. Leaving `DateTime`: `toEpochMillis`, `toDateUtc`, `toDate` (zone-adjusted), `zonedOffset` / `zonedOffsetIso`. Parts: `toParts` / `toPartsUtc`, `getPart`, `setParts` / `setPartsUtc`, `removeTime`, and `nearest` alongside `startOf` / `endOf`.

Official guide: [DateTime](https://effect.website/docs/v4/data-types/datetime) (several headings keep stale names such as `unsafeMake`; its "Zoned Constructors" section predates `disambiguation`; and it describes zone-less strings as local time, which is true only for the `Date` inputs its examples use).

**Reach for it when** you need the current time in an Effect, when parsing ISO timestamps safely, when computing dates that must respect DST and timezones, or when formatting a timestamp for display or a database column.

## Cron

`effect/Cron` — stable

**What it is.** A parser and evaluator for five-field expressions (or six with seconds). `Cron.next` and `Cron.prev` find occurrences strictly after or before the starting instant. Without a zone on the `Cron` they use a zoned input's zone, otherwise the host zone, following DST. For `Cron.sequence` put the zone on the `Cron` itself: after the first step its input is a plain `Date`.

**Pass the starting time explicitly in tests.** Omitting it in `next`, `prev` or `sequence` uses `new Date()` and bypasses `TestClock`. Inside an Effect use `Cron.next(rule, yield* DateTime.now)` or drive the job with `Schedule.cron`.

```ts
import { Cron, Result, DateTime } from "effect"

// Keep the Result when parsing a user's expression.
const everyHour: Result.Result<Cron.Cron, Cron.CronParseError> = Cron.parse("0 * * * *")

// parseUnsafe for hardcoded, known-valid expressions
// Nightly payroll run at 01:00 UTC (6-field form with seconds)
const nightly = Cron.parseUnsafe("0 0 1 * * *", "UTC")

// Quarterly merit-cycle kickoff: 08:00 on 1 Jan, 1 Apr, 1 Jul, 1 Oct (NY time)
const quarterlyMerit = Cron.parseUnsafe("0 8 1 1,4,7,10 *", "America/New_York")

// Does today's 08:00 ET match the quarterly expression?
const checkpoint = DateTime.makeUnsafe("2026-07-01T12:00:00Z") // 08:00 ET
const fires = Cron.match(quarterlyMerit, checkpoint)  // true

// Next payroll run after a given instant
const nextPayroll: Date = Cron.next(nightly, new Date("2026-06-20T00:00:00Z"))
// → Sat Jun 20 2026 01:00:00 UTC

// Enumerate the next 3 nightly payroll runs
const seq = Cron.sequence(nightly, "2026-06-20T00:00:00Z")
const next3 = [seq.next().value, seq.next().value, seq.next().value]

// Serialize for a config editor. A sole zero-seconds field is omitted by default.
Cron.format(nightly)                                  // "0 1 * * *"
Cron.format(nightly, { includeSeconds: true })        // "0 0 1 * * *"
```

`Cron.format` serializes the calendar fields, not the whole semantic value: it drops timezone information, the `onDstOverlap` policy, and the special day/weekday `and` restriction. Consequently `Cron.parse(Cron.format(cron))` is not always equivalent to `cron`; persist the missing metadata separately when it matters.

### Repeated local times when clocks fall back

`Cron.parse`, `Cron.parseUnsafe`, `Cron.make`, and `Schedule.cron` take `{ onDstOverlap }` to choose which occurrences to schedule: `"earlier"` (default) keeps the first, `"later"` the second, and `"both"` both, in chronological order going forward. This does not govern spring-forward gaps: Berlin's missing 02:30 on 29 March 2026 resolves to 03:30 local time, not 03:00.

```ts
import { Cron } from "effect"

// Europe/Berlin repeats 02:00–02:59 on 2026-10-25: first at +02:00 (00:30Z), then at +01:00 (01:30Z).
const earlier = Cron.parseUnsafe("30 2 * * *", "Europe/Berlin")
const later = Cron.parseUnsafe("30 2 * * *", "Europe/Berlin", { onDstOverlap: "later" })
const both = Cron.parseUnsafe("30 2 * * *", "Europe/Berlin", { onDstOverlap: "both" })

Cron.next(earlier, "2026-10-24T12:00:00Z") // 2026-10-25T00:30:00.000Z
Cron.next(later, "2026-10-24T12:00:00Z")   // 2026-10-25T01:30:00.000Z
Cron.next(both, "2026-10-25T00:30:00Z")    // 2026-10-25T01:30:00.000Z — the second occurrence also fires
```

**`Cron.match` checks calendar fields, not the overlap policy.** It returns `true` for *both* 02:30 instants even with `earlier`. Use `next`, `prev` or `sequence` to preview scheduled occurrences. Choose `"both"` for a sampler that needs the repeated hour too.

### Building a Cron from structured fields

When the schedule comes from a settings screen or typed configuration rather than a cron string, build it with `Cron.make`. An empty collection means "unconstrained" for that field, `seconds` defaults to `[0]`, `tz` takes a `DateTime.TimeZone`, and `and: true` requires day-of-month **and** weekday to match instead of either.

```ts
import { Cron, DateTime } from "effect"

// Payroll preview: 04:00 Rome time on days 8–14 of every month.
const secondWeek = Cron.make({
  minutes: [0],
  hours: [4],
  days: [8, 9, 10, 11, 12, 13, 14],
  months: [],   // every month
  weekdays: [], // any weekday
  tz: DateTime.zoneMakeNamedUnsafe("Europe/Rome")
})

Cron.next(secondWeek, new Date("2026-06-01T00:00:00Z")) // 2026-06-08T02:00:00.000Z
Cron.prev(secondWeek, new Date("2026-06-01T00:00:00Z")) // 2026-05-14T02:00:00.000Z
```

> **Warning:** `Cron.make` throws a `RangeError` synchronously for out-of-range values (`minutes: [99]`), and `Cron.next` / `Cron.prev` throw when no matching date can be found (`"0 0 31 2 *"`). Validate user-supplied fields with a Schema first, and prefer `Cron.parse`, which returns a `Result`, for cron text.

### Driving a scheduled job with Schedule.cron

```ts
import { Effect, Schedule } from "effect"

// Schedule.cron wraps Cron.parse internally and emits CronParseError if invalid.
// If the first run must not happen on a bad expression, step the schedule first.
const payrollCron = Schedule.cron("0 1 * * *", "UTC")  // 01:00 UTC every night

declare const runPayrollBatch: Effect.Effect<void>

// Effect.repeat runs the effect once immediately, then again at each cron tick.
const payrollJob = runPayrollBatch.pipe(Effect.repeat(payrollCron))

// Effect.schedule waits for the first tick — a restart at 14:00 does not run payroll.
const payrollJobOnTick = runPayrollBatch.pipe(Effect.schedule(payrollCron))
```

**Choose the runner by what a restart should do.** A nightly job driven by `Effect.repeat` runs on every deploy and crash-restart, then again at 01:00; `Effect.schedule` runs only at cron ticks. Neither catches up on ticks missed while the process was down — a job that must not be skipped needs durable scheduling such as [ClusterCron](../systems/cluster-sharding#clustercron) or a [Workflow](../systems/workflows-durable-execution). The schedule's output is a `Duration` (the computed wait), and an invalid expression fails the schedule with `Cron.CronParseError`.

Official guide: [Scheduling work with cron](https://effect.website/docs/v4/scheduling/cron).

**Reach for it when** you need to parse cron expressions from configuration, check whether a scheduled job should have fired, enumerate upcoming run times for a scheduling preview UI, or drive a background job with `Schedule.cron`.

## Random

`effect/Random` — stable

`Random.next` reads a defaulted `Context.Reference` backed by `Math.random()`. `Random.withSeed("my-seed")` replaces the generator for one Effect without changing the process global. Pin the seed **and the draw order** for a reproducible simulation.

```ts
import { Effect, Random } from "effect"

const program = Effect.gen(function*() {
  // Float in [0, 1)
  const roll    = yield* Random.next

  // Random boolean
  const flip    = yield* Random.nextBoolean

  // Integer anywhere in the safe-integer range
  const big     = yield* Random.nextInt

  // Float in [min, max)
  const pct     = yield* Random.nextBetween(0, 100)

  // Integer in [min, max] inclusive (default; pass { halfOpen: true } for exclusive max)
  const bucket  = yield* Random.nextIntBetween(1, 10)

  // Pick one element from a collection — e.g. assign a random reviewer
  const reviewer = yield* Random.choice(["alice", "bob", "carol"] as const)

  // Shuffle an array — e.g. randomize the order of raise recommendations for review
  const shuffled = yield* Random.shuffle([1, 2, 3, 4, 5])

  return { roll, flip, big, pct, bucket, reviewer, shuffled }
})
```

`Random.nextIntBetween` rounds the lower bound up and the upper bound down. Supply a nonempty range; it does not validate the bounds. `Random.choice` snapshots the iterable when called. An empty collection fails with `Cause.NoSuchElementError`; a statically nonempty tuple like the one above removes that error from `E`.

### Deterministic testing

```ts
import { Effect, Random } from "effect"

// Simulate a random performance rating draw for load testing.
// With a fixed seed, every CI run produces the same sequence.
const drawRating = Effect.gen(function*() {
  const a = yield* Random.nextIntBetween(1, 5) // rating 1–5
  const b = yield* Random.nextIntBetween(1, 5)
  const c = yield* Random.nextIntBetween(1, 5)
  return [a, b, c] as const
})

// Same seed → identical output every run, in any environment.
const deterministicDraw = drawRating.pipe(Random.withSeed("merit-sim-v1"))

// In a real test (e.g. vitest):
// const result = await Effect.runPromise(deterministicDraw)
// expect(result).toEqual([1, 4, 3])  // pinned by this audited PRNG implementation
```

Each evaluation of an effect wrapped with `Random.withSeed` restarts the sequence from the seed, so running the same wrapped effect twice draws the same values. Within one evaluation, the generator object is mutable and inherited by child fibers. Concurrent children in the same region therefore draw from one shared sequence, so scheduling can affect which child receives which value. For independently reproducible branches, wrap each branch separately with its own `Random.withSeed`.

### Jitter without coupling to Math.random

`Schedule.jittered` reads the `Random` reference. Wrap the **whole retry or repeat** in `withSeed`, not just the operation: the schedule draws after a run finishes. This pins the chosen delays, not actual wall-clock wake-up times.

```ts
import { Effect, Random, Schedule } from "effect"

// One client: sample 100 employees sequentially with a jittered gap.
const compPlanLoadTest = Effect.gen(function*() {
  const empId = yield* Random.nextIntBetween(10000, 99999)
  yield* Effect.log(`Querying comp plan for employee ${empId}`)
}).pipe(
  Effect.repeat(Schedule.spaced("10 millis").pipe(
    Schedule.upTo({ times: 99 }),
    Schedule.jittered
  )),
  Random.withSeed("comp-load-test-v1")
)
```

**Reach for it when** you need randomness inside an Effect — picking a random item, shuffling data, generating test data, adding jitter to a custom retry delay, or running a reproducible simulation. Never call `Math.random()` directly; you lose testability and fiber-locality.
