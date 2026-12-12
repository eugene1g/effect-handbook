# Adopting Effect in an Existing TypeScript Codebase

Most teams do not get to start over. They have a Promise-based service that works, callers that depend on its exact shape, and a list of production incidents that all sound alike: a request nobody could cancel, a failure nobody could tell apart from another failure, a batch job that opened four hundred connections. This guide takes one such service from a compensation platform and moves it to Effect without a rewrite, one verifiable step at a time.

[Anatomy of a Real Effect Application](anatomy-of-a-real-effect-application) describes the destination. This page is the path. For the mechanics it relies on, see [Core Runtime & Execution](../foundations/core-runtime-execution), [Recipe: ManagedRuntime at an Imperative Boundary](../recipes/managed-runtime-integration), [Recipe: Request Cancellation Through a Host](../recipes/request-cancellation-through-a-host), and [Testing an Effect Application](testing-an-effect-application).

> **Official guides:** [Creating Effects](https://effect.website/docs/v4/getting-started/creating-effects), [Running Effects](https://effect.website/docs/v4/getting-started/running-effects) (some examples still label the `runFork` result `RuntimeFiber`; the exported type is `Fiber`), [Managing Services](https://effect.website/docs/v4/requirements-management/services), [Runtime](https://effect.website/docs/v4/runtime).

> **Migrating an existing v3 codebase wholesale?** This page is about learning to write and review idiomatic v4 code by hand. If you instead want to mechanically port an existing `effect@3.x` codebase, use the official [`Effect-TS/skills`](https://github.com/Effect-TS/skills) migration skill (`npx skills add Effect-TS/skills`, skill name `effect-v3-to-v4`): it drives a migrate-and-typecheck loop over `migration/v3-to-v4.md` instead of a manual read-and-rewrite pass. Prefer the skill for bulk migration; come back to this page for the judgment calls — seam placement, cancellation, test strategy — the skill does not make for you.

The route: audit what the signatures do not say, pin today's behavior, freeze the external contract, migrate leaf-first behind it, keep exactly one seam where Promise meets Effect, make adapters cancellable before adding policy, take the first testing win with `Effect.provideService`, graduate to Layers, then bound the fan-out and decide when you are done.

## The service we are starting with

> **Example status — Contextual:** plain TypeScript, no Effect yet. This is the code being adopted.

```ts
export interface Employee {
  readonly id: string
  readonly level: string
  readonly salary: number
}

export async function getEmployee(baseUrl: string, id: string): Promise<Employee> {
  const response = await fetch(`${baseUrl}/employees/${id}`)
  if (!response.ok) throw new Error(`HRIS responded ${response.status}`)
  return (await response.json()) as Employee
}

export interface RaiseDependencies {
  readonly hris: { readonly getEmployee: (id: string) => Promise<Employee> }
  readonly payroll: { readonly updateSalary: (id: string, salary: number) => Promise<void> }
  readonly notify: (message: string) => Promise<void>
}

export class RaiseService {
  private readonly deps: RaiseDependencies
  constructor(deps: RaiseDependencies) {
    this.deps = deps
  }

  async approveRaise(id: string, percent: number): Promise<Employee> {
    const employee = await this.deps.hris.getEmployee(id)
    if (percent > 0.15) throw new Error("raise exceeds the band for this level")
    const updated = { ...employee, salary: Math.round(employee.salary * (1 + percent)) }
    await this.deps.payroll.updateSalary(id, updated.salary)
    void this.deps.notify(`Raise approved for ${id}`) // fire and forget
    return updated
  }

  approveCycle(ids: ReadonlyArray<string>, percent: number): Promise<Array<Employee>> {
    return Promise.all(ids.map((id) => this.approveRaise(id, percent)))
  }
}
```

It compiles under `strict`. It has tests. It is also the source of every incident in the first paragraph.

## Run the operational audit

"It compiles" answers one question: do the values fit together? An operational audit asks what happens when the code *runs*, and it needs no Effect knowledge — it is a code-review checklist for any TypeScript function. Ask each question of the signature first, then of the body, and write down the gap between the two.

| Question | What `RaiseService` answers | Where Effect makes the answer explicit |
| --- | --- | --- |
| **What can fail, and is it typed?** | A bad HTTP status or invalid JSON rejects; valid JSON of the wrong shape gets past `as Employee`. The band check and payroll can also reject. Notification rejection is detached. `Promise<Employee>` names none of them. | the `E` channel, tagged errors, Schema decoding |
| **What does it depend on, and is that visible?** | The constructor shows three collaborators; call sites show nothing. `getEmployee` also depends on the global `fetch`. | the `R` channel |
| **Has work started by the time I hold the return value?** | Yes. Calling `approveRaise` invokes `getEmployee` before its first suspension. Awaiting that Promise again does not issue another request. | an Effect is a lazy description; a runner at the edge starts it |
| **What does it hold open, and who releases it?** | One HTTP exchange per call. The non-OK path neither consumes nor cancels the body. Abandoning the Promise is not cancellation. | interruptible adapters, `Scope`, `acquireRelease`, finalizers |
| **Can it be cancelled?** | No. There is no `AbortSignal` anywhere, so a client disconnect or a caller-side timeout leaves the request and the payroll write running. | interruption, plus `signal` in every adapter |
| **What happens under concurrency?** | `ids.map` invokes every call before `Promise.all` receives the array. On the first rejection the batch rejects while the others keep running, payroll writes included. | `Effect.forEach(..., { concurrency })`; a failure interrupts the siblings |
| **Where do logs, spans, and identifiers come from?** | Nowhere. | `Effect.fn("name")`, log annotations |
| **Is a retry safe?** | Unknown: nothing says whether `updateSalary` is idempotent. | a `Schedule` owned by the operation that knows |

Keep one honesty rule while filling in the table. Instrumentation can *prove* that work starts eagerly or that two failure paths are indistinguishable. It cannot prove that a timeout, retry, or telemetry policy is absent on purpose; a missing policy is a gap in the contract, so record it as a question for the owner, not as a bug.

Each row maps to a slot in `Effect<A, E, R>` or to a runtime guarantee. That mapping is the argument for adopting Effect here, and it tells you which rows to fix first: the ones behind last quarter's incidents.

## Pin current behavior before changing it

Before touching `RaiseService`, write tests that describe what it does *today*, including the parts you intend to change. These are characterization tests: they assert ordering, fan-out, and start time, not just return values.

- **Use latches and counters, never elapsed time.** A Promise you resolve by hand forces an interleaving; `setTimeout(50)` merely hopes for one.
- **Do not fix production code while characterizing it.** A surprising assertion that passes is the point.
- **One observed symptom, one test.** Each later step changes at most one of these assertions.

> **Example status — Contextual:** a Vitest file; `makeService` builds the `RaiseService` above from controllable collaborators.

```ts
import { expect, it } from "vitest"

interface Employee {
  readonly id: string
  readonly level: string
  readonly salary: number
}
declare const makeService: (deps: {
  readonly getEmployee: (id: string) => Promise<Employee>
  readonly updateSalary: (id: string, salary: number) => Promise<void>
  readonly notify: (message: string) => Promise<void>
}) => {
  readonly approveRaise: (id: string, percent: number) => Promise<Employee>
  readonly approveCycle: (ids: ReadonlyArray<string>, percent: number) => Promise<ReadonlyArray<Employee>>
}

// A Promise the test resolves by hand: a latch, not a timer.
const latch = <A>() => {
  let open!: (value: A) => void
  const promise = new Promise<A>((resolve) => {
    open = resolve
  })
  return { promise, open }
}
const ada: Employee = { id: "e-1", level: "L4", salary: 120_000 }

it("acknowledges the raise before the notification settles", async () => {
  const notified = latch<void>()
  const messages: Array<string> = []
  const service = makeService({
    getEmployee: () => Promise.resolve(ada),
    updateSalary: () => Promise.resolve(),
    notify: (message) => {
      messages.push(message)
      return notified.promise
    }
  })
  await expect(service.approveRaise("e-1", 0.04)).resolves.toMatchObject({ salary: 124_800 })
  expect(messages).toEqual(["Raise approved for e-1"])
  notified.open()
})

it("starts every HRIS call before any of them finishes", async () => {
  let inFlight = 0
  let peak = 0
  const gate = latch<Employee>()
  const service = makeService({
    getEmployee: () => {
      peak = Math.max(peak, ++inFlight)
      return gate.promise.finally(() => inFlight--)
    },
    updateSalary: () => Promise.resolve(),
    notify: () => Promise.resolve()
  })
  const cycle = service.approveCycle(["e-1", "e-2", "e-3", "e-4", "e-5"], 0.04)
  expect(peak).toBe(5) // synchronously: all five started before the first `await`
  gate.open(ada)
  await cycle
})
```

The message assertion rules out a false positive: deleting `notify` would also let the first call return early. The peak assertion records *when* the legacy code starts work, not just how much. Do not assume Effect schedules concurrent jobs synchronously; later we will use a latch to test the new bound.

## Preserve the external contract

List everything a caller can observe: names, signatures, rejection values, HTTP and CLI shapes, identifiers, storage formats and the order of side effects. A Promise signature alone does not preserve that contract. Pin each behavior until its owner agrees to a change and updates the test. The examples below assume the host owns construction, percentages are validated upstream and there is no public guarantee about the old error messages.

Two consequences shape everything below:

- **The Promise method stays callable.** Add an Effect-returning function beside it and make the Promise method delegate. If callers construct `RaiseService` themselves, keep their constructor too: adapt the supplied dependencies rather than replacing them with a global live runtime.
- **One keystone edit per step, verified cumulatively.** After each step the whole suite runs, not just the new test.

## Migrate leaf-first

Dependencies decide the order. Start where nothing else in your code is called, and move up only when the layer below returns Effects.

| Stage | What moves | Why it is safe here |
| --- | --- | --- |
| 1 | Pure values: `Option` for absence, `Result` for validation, `Data` classes, `Duration` | No runtime involved; usable from plain TypeScript today |
| 2 | Leaf adapters become lazy descriptions with one runner at the edge | Callers still see Promises |
| 3 | Typed failures replace `throw new Error(...)` | The facade converts them back into the rejections callers expect |
| 4 | Schemas at the boundaries replace `as` casts | Malformed data becomes a named failure instead of a latent crash |
| 5 | Services and Layers replace constructor wiring | Tests stop patching modules |
| 6 | Scoped resources, owned fibers, bounded fan-out | Lifetimes get owners |
| 7 | Shared state and queues | Only now, because they depend on all of the above |

The first leaf is `getEmployee`. Pick the constructor by how the wrapped code reports failure: a Promise that can reject is `Effect.tryPromise`, and its thunk receives an `AbortSignal` that you pass straight through.

> **Example status — Contextual:** the Effect version of the HRIS leaf.

```ts
import { Effect, Schema } from "effect"

export class Employee extends Schema.Class<Employee>("comp/Employee")({
  id: Schema.String,
  level: Schema.String,
  salary: Schema.Finite
}) {}

export class HrisUnavailable extends Schema.TaggedError<HrisUnavailable>()("HrisUnavailable", {
  employeeId: Schema.String,
  retryable: Schema.Boolean,
  cause: Schema.Defect()
}) {}

export class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  employeeId: Schema.String
}) {}

export class HrisContractViolation extends Schema.TaggedError<HrisContractViolation>()(
  "HrisContractViolation",
  { employeeId: Schema.String, detail: Schema.String }
) {}

const decodeEmployee = Schema.decodeUnknownEffect(Schema.fromJsonString(Employee))

export const getEmployee = Effect.fn("Hris.getEmployee")(function*(baseUrl: string, employeeId: string) {
  // Keep the adapter active until the body finishes, not just until headers arrive.
  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const res = await fetch(`${baseUrl}/employees/${encodeURIComponent(employeeId)}`, { signal })
      if (!res.ok) {
        // Cleanup is best effort. A rejected cancel must not hide a known status.
        await res.body?.cancel().catch(() => undefined)
        return { ok: false as const, status: res.status }
      }
      return { ok: true as const, text: await res.text() }
    },
    catch: (cause) => new HrisUnavailable({ employeeId, retryable: false, cause })
  })
  if (!response.ok) {
    if (response.status === 404) return yield* new EmployeeNotFound({ employeeId })
    return yield* new HrisUnavailable({
      employeeId,
      retryable: [502, 503, 504].includes(response.status),
      cause: `status ${response.status}`
    })
  }
  const employee = yield* decodeEmployee(response.text).pipe(
    Effect.mapError((error) => new HrisContractViolation({ employeeId, detail: error.message }))
  )
  if (employee.id !== employeeId) {
    return yield* new HrisContractViolation({ employeeId, detail: "employee id mismatch" })
  }
  return employee
})
```

Now `E` is `HrisUnavailable | EmployeeNotFound | HrisContractViolation`. This provider defines 404 as missing and only 502/503/504 as retryable. Unknown transport rejections are not automatically transient. `Schema.fromJsonString` rejects both invalid JSON and the wrong shape. Check the id too: applying one employee's salary to another would pass a shape check. Keep diagnostic causes and decoder details internal.

Test construction and cancellation separately. Building `getEmployee(...)` should make zero calls; running it should make one. Then have a fake transport return headers and block the body. Interrupt the fiber and assert that the *original fetch signal* aborts. A second `tryPromise(() => response.json())` would lose that connection to the first adapter.

## Keep exactly one seam

The legacy method keeps its name and its Promise. Give each host boundary one place to run the workflow; do not add a runner per internal service.

> **Example status — Contextual:** `getEmployeeEffect` is the Effect from the previous section, imported under another name.

```ts
import { Effect } from "effect"

interface Employee {
  readonly id: string
  readonly level: string
  readonly salary: number
}
declare const getEmployeeEffect: (
  baseUrl: string,
  employeeId: string
) => Effect.Effect<Employee, { readonly _tag: "HrisUnavailable" | "EmployeeNotFound" | "HrisContractViolation" }>

// Same name, same Promise, plus an optional signal that legacy callers may ignore.
export const getEmployee = async (baseUrl: string, id: string, signal?: AbortSignal): Promise<Employee> => {
  signal?.throwIfAborted()
  return Effect.runPromise(getEmployeeEffect(baseUrl, id), { signal })
}
```

`runPromise` squashes a cause to one rejection value. A single typed failure rejects with the tagged error instance; `catch` still receives `unknown`. Use `runPromiseExit` instead if you must distinguish typed failures, defects and cancellation or normalize them to an old contract. `throwIfAborted()` rejects an already-cancelled call before starting work: the runner itself checks the signal only **after** its initial synchronous evaluation. A later abort interrupts the fiber and need not reject with the same value as `signal.reason`.

**A runner in the middle of the code severs supervision.** The first form below type-checks and returns the right value:

> **Example status — Contextual:** `loadBand` stands for any Effect your code already has.

```ts
import { Effect } from "effect"

declare const loadBand: (level: string) => Effect.Effect<number, "BandMissing">

// Wrong: `loadBand` now runs as an unrelated root fiber.
export const bandViaInteriorRunner = (level: string) => Effect.promise(() => Effect.runPromise(loadBand(level)))

// Unavoidable third-party callback? Forward the signal and carry the Exit back.
export const bandViaBridge = (level: string) =>
  Effect.promise((signal) => Effect.runPromiseExit(loadBand(level), { signal })).pipe(Effect.flatten)

// Right, whenever you control the code: stay in Effect and compose.
export const band = (level: string) => loadBand(level)
```

In the first form, outer cancellation never reaches the inner fiber and `Effect.promise` turns a rejection such as `"BandMissing"` into a defect. The bridge forwards cancellation and `flatten` restores the original outcome. It still starts a separate root with no inherited services or tracing context, and interruption of the wrapper does not wait for that root's cleanup. Prefer the third form.

Keep the seam in one place so it can shrink. Today it is `Effect.runPromise` inside the facade. Once services exist it becomes one `ManagedRuntime`. If you later own the whole process, delete the facade when the last Promise caller is gone and use the platform's `runMain` at the entrypoint.

## Make adapters cancellable before adding policy

Deadlines, races, and structured shutdown are only as good as the leaves. `Effect.timeout` interrupts the fiber; if the adapter ignored its `signal`, "interrupted" means "abandoned but still running", and a retry then stacks a second request on top of the first. So the order is fixed: cancellation first, policy second.

Rules for every adapter, whatever it wraps:

- **Create the Promise inside the thunk and pass the supplied `signal`** to `fetch`, the driver, or the SDK.
- **For callback APIs, return a cleanup Effect** from the `Effect.callback` registration, or register listeners with `{ signal }`.
- **Keep cancellation as cancellation.** If interruption wins, `tryPromise` ignores a subsequent rejection. An SDK that independently aborts while the fiber is still waiting can reject normally; do not infer caller cancellation from the name `AbortError` alone.
- **Do not start a wall-clock timer inside the adapter.** Let `Effect.timeout` own the deadline so `TestClock` can drive it.

> **Example status — Contextual:** apply retry to the read only. The caller still needs a policy for a write whose outcome is unknown.

```ts
import { Effect, Schedule } from "effect"

declare const getEmployee: (
  employeeId: string
) => Effect.Effect<
  { readonly salary: number },
  | { readonly _tag: "HrisUnavailable"; readonly retryable: boolean }
  | { readonly _tag: "EmployeeNotFound" | "HrisContractViolation" }
>
declare const updateSalary: (
  employeeId: string,
  salary: number
) => Effect.Effect<void, { readonly _tag: "PayrollRejected" }>

// Reads are repeatable, so the read owns a retry: each attempt gets two seconds,
// and only a classified transient response gets another attempt.
export const getEmployeeWithPolicy = (employeeId: string) =>
  getEmployee(employeeId).pipe(
    Effect.timeout("2 seconds"),
    Effect.retry({
      schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
      times: 3,
      while: (error) => error._tag === "HrisUnavailable" && error.retryable
    })
  )

// The payroll write gets a deadline and no retry: nothing has established that it is idempotent.
export const updateSalaryWithDeadline = (employeeId: string, salary: number) =>
  updateSalary(employeeId, salary).pipe(Effect.timeout("5 seconds"))
```

`times: 3` permits four calls in total. Here `TimeoutError` is **not** retried. A timed-out payroll write may already have committed: reconcile it before resubmitting. See [Failure, Retry, Fallback, and Interruption](failure-retry-fallback-and-interruption).

## Take the first testing win with `Effect.provideService`

The legacy constructor already supports fakes. The change is that the workflow's type now lists its requirements, **including each method's real failure channel**. The snippets abbreviate error classes as structural tags; in an application import the actual error types. A successful fake is allowed to fail less often, not a reason to declare the live contract infallible.

Provide ready-made fakes with `Effect.provideService`. Each removes a service requirement from `R`. We also make one deliberate behavior change here: **wait for a best-effort notification** after payroll. A typed notification failure logs a warning but cannot turn a completed write into a request to retry it.

> **Example status — Runnable in Vitest:** the use case and its first two tests, using Vitest 5 and `@effect/vitest`.

```ts
import { assert, it } from "@effect/vitest"
import { type Cause, Context, Effect, Ref, Schema } from "effect"

interface Employee {
  readonly id: string
  readonly level: string
  readonly salary: number
}

class RaiseOutOfBand extends Schema.TaggedError<RaiseOutOfBand>()("RaiseOutOfBand", {
  employeeId: Schema.String,
  percent: Schema.Finite
}) {}

type ReadError = Cause.TimeoutError | {
  readonly _tag: "EmployeeNotFound" | "HrisUnavailable" | "HrisContractViolation"
  readonly employeeId: string
}
type WriteError = Cause.TimeoutError | { readonly _tag: "PayrollRejected" }

class Hris extends Context.Service<Hris, {
  readonly getEmployee: (employeeId: string) => Effect.Effect<Employee, ReadError>
}>()("comp/Hris") {}

class Payroll extends Context.Service<Payroll, {
  readonly updateSalary: (employeeId: string, salary: number) => Effect.Effect<void, WriteError>
}>()("comp/Payroll") {}

class Notifications extends Context.Service<Notifications, {
  readonly send: (message: string) => Effect.Effect<void, { readonly _tag: "NotificationFailed" }>
}>()("comp/Notifications") {}

export const approveRaise = Effect.fn("Raises.approveRaise")(function*(employeeId: string, percent: number) {
  const hris = yield* Hris
  const payroll = yield* Payroll
  const employee = yield* hris.getEmployee(employeeId)
  if (percent > 0.15) return yield* new RaiseOutOfBand({ employeeId, percent })
  const salary = Math.round(employee.salary * (1 + percent))
  yield* payroll.updateSalary(employeeId, salary)
  const notifications = yield* Notifications
  yield* notifications.send(`Raise approved for ${employeeId}`).pipe(
    Effect.timeout("1 second"),
    Effect.ignore({ log: "Warn" })
  )
  return { ...employee, salary }
})

it.effect("writes the new salary to payroll exactly once", () =>
  Effect.gen(function*() {
    const calls = yield* Ref.make<ReadonlyArray<string>>([])
    const updated = yield* approveRaise("e-1", 0.04).pipe(
      Effect.provideService(Hris, {
        getEmployee: (id) => Effect.succeed({ id, level: "L4", salary: 120_000 })
      }),
      Effect.provideService(Payroll, {
        updateSalary: (id, salary) => Ref.update(calls, (all) => [...all, `${id}:${salary}`])
      }),
      Effect.provideService(Notifications, {
        send: (message) => Ref.update(calls, (all) => [...all, message])
      })
    )
    assert.strictEqual(updated.salary, 124_800)
    assert.deepStrictEqual(yield* Ref.get(calls), ["e-1:124800", "Raise approved for e-1"])
  }))

it.effect("a missing employee stops before payroll and notification", () =>
  Effect.gen(function*() {
    const error = yield* approveRaise("missing", 0.04).pipe(
      Effect.provideService(Hris, {
        getEmployee: (employeeId) => Effect.fail({ _tag: "EmployeeNotFound" as const, employeeId })
      }),
      Effect.provideService(Payroll, { updateSalary: () => Effect.die("unexpected write") }),
      Effect.provideService(Notifications, { send: () => Effect.die("unexpected message") }),
      Effect.flip
    )
    assert.deepStrictEqual(error, { _tag: "EmployeeNotFound", employeeId: "missing" })
  }))
```

The first test checks the amount, employee, call count and order. The second uses `Effect.flip` to assert the typed error. A thrown exception in the fake would be a defect, not an `EmployeeNotFound`; here a defect is intentional only for a call that must not happen.

Update the original notification test in the same change. Use a fake that signals “started” and waits on a latch. Before opening it, assert the approval is pending; after opening it, assert success. In a separate test advance `TestClock` past one second and expect success with no second payroll write. This is **not** guaranteed delivery: a crash or cancellation after payroll may still lose the message. Use an [outbox](../recipes/transactional-write-with-outbox) for a durable handoff.

## Graduate to Layers when construction becomes a graph

Use `Layer.succeed` for a ready value, `Layer.effect` when building it needs configuration, another service or a lifetime. A connection acquired with `Effect.acquireRelease` during construction lives until the owning Layer scope closes. Here that scope belongs to a host-wide `ManagedRuntime`, not to a request.

> **Example status — Contextual:** the production wiring and the final shape of the seam.

```ts
import { type Cause, Config, Context, Effect, Layer, ManagedRuntime } from "effect"

interface Employee {
  readonly id: string
  readonly level: string
  readonly salary: number
}
type ReadError = Cause.TimeoutError | {
  readonly _tag: "EmployeeNotFound" | "HrisUnavailable" | "HrisContractViolation"
  readonly employeeId: string
}
type WriteError = Cause.TimeoutError | { readonly _tag: "PayrollRejected" }
type ApprovalError = ReadError | WriteError | { readonly _tag: "RaiseOutOfBand" }

// The factory closes over the configured URL, then applies the read policy above.
declare const makeReader: (baseUrl: string) => (employeeId: string) => Effect.Effect<Employee, ReadError>
declare const updateSalaryWithDeadline: (employeeId: string, salary: number) => Effect.Effect<void, WriteError>
declare const send: (message: string) => Effect.Effect<void, { readonly _tag: "NotificationFailed" }>
declare const approveRaise: (
  employeeId: string,
  percent: number
) => Effect.Effect<Employee, ApprovalError, Hris | Payroll | Notifications>

class Hris extends Context.Service<Hris, {
  readonly getEmployee: ReturnType<typeof makeReader>
}>()("comp/Hris") {
  // Construction needs (configuration) live here, not in the `R` of `getEmployee`.
  static layer = Layer.effect(
    Hris,
    Effect.gen(function*() {
      const baseUrl = yield* Config.String("HRIS_URL")
      return Hris.of({ getEmployee: makeReader(baseUrl) })
    })
  )
}

class Payroll extends Context.Service<Payroll, {
  readonly updateSalary: typeof updateSalaryWithDeadline
}>()("comp/Payroll") {}

class Notifications extends Context.Service<Notifications, {
  readonly send: typeof send
}>()("comp/Notifications") {}

const AppLive = Layer.mergeAll(
  Hris.layer,
  Layer.succeed(Payroll, { updateSalary: updateSalaryWithDeadline }),
  Layer.succeed(Notifications, { send })
)

// The one seam: built once, reused for every call, disposed on shutdown.
const runtime = ManagedRuntime.make(AppLive)

export class RaiseService {
  async approveRaise(id: string, percent: number, signal?: AbortSignal): Promise<Employee> {
    signal?.throwIfAborted()
    return runtime.runPromise(approveRaise(id, percent), { signal })
  }
  async approveCycle(ids: ReadonlyArray<string>, percent: number, signal?: AbortSignal): Promise<Array<Employee>> {
    signal?.throwIfAborted()
    const cycle = Effect.forEach(ids, (id) => approveRaise(id, percent), { concurrency: 4 })
    return runtime.runPromise(cycle, { signal })
  }
}

// Only the host shuts down a runtime shared by all instances.
export const shutdown = () => runtime.dispose()
```

The host creates one runtime. Its first run builds `AppLive` lazily; concurrent callers share that build. A missing `HRIS_URL` can fail the build before `approveRaise` starts. The runtime reuses a **failed** build too, so a per-call retry of `approveRaise` cannot repair startup. Use `await runtime.context()` to check readiness before accepting traffic. Independent runtimes have separate Layer memo maps by default.

On shutdown stop admitting requests, drain any work that must finish, then **`await shutdown()`**. Disposal from the host interrupts and awaits outstanding managed fibers before closing the Layer scope. It is not a graceful drain, and calling `process.exit()` immediately can cut cleanup short. Detached foreign work is not covered by this guarantee.

If you own the process instead of adapting to an existing host, use `NodeRuntime.runMain` for liveness, signal handling, error reporting and exit codes. A pending Promise or a fiber suspended on `Deferred.await` alone is not a Node event-loop handle.

## Bound the fan-out and update the pinned tests

In the final facade above, `approveCycle` runs **one** Effect, not one root per employee. `Effect.forEach` is sequential by default. `{ concurrency: 4 }` permits four active approvals **per batch** and preserves input order on success. Ten simultaneous batches could still run forty approvals. For a process-wide cap, share a semaphore at the service boundary.

On failure the batch interrupts active siblings and waits for their finalizers. That does not undo committed writes or guarantee that aborted foreign calls have settled. If every employee needs an outcome, run `Effect.result(approveRaise(...))` per member or use `Effect.partition` for separate lists of successes and typed failures.

Update the legacy peak test in the commit that introduces this bound:

1. Start five approvals. Make each fake read increment `inFlight`, record the peak, then wait on the same latch. Decrement on exit.
2. Wait for the fourth read to signal it started. Open the latch and await the whole cycle. Do not assert a synchronous start count immediately after calling `approveCycle`.
3. Assert the final peak was **exactly four**, all five ids were read and results match input order. Add a second test that fails one blocked batch member and checks sibling cleanup. This distinguishes bounded concurrency from a sequential implementation or a batch that skipped work.

## Collapse only at a boundary

Every step above is the same move with a different noun: keep something explicit on the inside, and collapse it exactly once, at a boundary that owns the decision.

| Kept explicit inside | Collapsed at | Collapsing anywhere else causes |
| --- | --- | --- |
| Absence (`Option`) | the display or serialization edge that picks the fallback | `undefined` checks scattered through the domain |
| Expected failure (`E`) | the handler that maps it to a response, with `Effect.match` or `Effect.catchTags` | a generic 500, or a swallowed error |
| Unknown data | one Schema decode at ingress | `as` casts and re-validation in every function |
| Requirements (`R`) | one `provide` at the edge, or fakes at the test edge | hidden live dependencies |
| Execution | one runner per owned edge | severed supervision |
| Units (`Duration`, branded ids) | the interop call that needs a bare number or string | milliseconds passed where seconds were expected |

## Decide what to leave out

Adoption is also a list of things you do not do.

- **Pure, synchronous, dependency-free functions stay plain TypeScript.** Salary arithmetic gains nothing from an Effect wrapper.
- **No service per helper.** Introduce a service when behavior needs substitution, configuration, a lifetime, or another capability.
- **No big-bang rewrite of callers.** The facade exists so that they can move on their own schedule.
- **No queue, `PubSub`, or shared state until the leaves, failures, and services are in place.**
- **No compatibility layer that re-exports Effect under Promise-shaped names.** The facade *is* the compatibility layer, and it shrinks.

## How to know you are done

- Every audit row for the module has an answer in a type, a Layer, or a test.
- `Effect.run*` calls appear only in entrypoints, host adapters, the shrinking facade, and tests.
- Every Promise and callback adapter receives a `signal` or returns a cleanup Effect, and one test interrupts it and observes the abort.
- The top-level program has `R = never` after one `Effect.provide` or one `ManagedRuntime`; no reusable function provides a live implementation.
- Public service methods expose business inputs, results, and failures only. Construction needs live in the Layer.
- Each characterization test either still passes unchanged or was changed in the commit that changed the behavior, with the reason in that commit.
- Unit tests use `Effect.provideService` or test Layers; nothing patches a module or a global.
- Fan-out has a number next to it.
- The Promise facade is either deleted or a deliberate public API that owns signal forwarding, runner calls and translation back to the legacy contract.
- Strict `tsc` and strict Effect diagnostics pass, with no casts that narrow `E` or `R`.

From here the codebase has the shape described in [Anatomy of a Real Effect Application](anatomy-of-a-real-effect-application); the [Review Checklists](../reference/review-checklists) turn the same criteria into a recurring review.
