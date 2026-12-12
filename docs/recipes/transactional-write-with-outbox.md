# Recipe: A Transactional Write with an Outbox

Commit a raise and its event in one SQL transaction. Then lose the first acknowledgement on purpose: the relay sends the event twice, and payroll applies it once.

## Contract

- **Classification:** Runnable example; complete `raise-outbox.ts`. It runs on an embedded PGlite database and a scripted in-memory broker, so no network, port, or Docker is required.
- **Install:** `pnpm add effect@4.2.1 @effect/sql-pglite@4.2.1`
- **Run:** Node 26+: `node raise-outbox.ts`
- **Expected output:** six JSON lines, reproduced byte for byte under [Expected output](#expected-output).
- **Before provision:** `program` is `Effect<Array<unknown>, EmployeeNotFound | MeritBudgetExceeded | RepositoryError, Raises | Outbox | Payroll | Publisher>`; one relay pass is `Effect<{ delivered: number; failed: number }, RepositoryError, Outbox | Publisher>`. No `SqlError`, `SchemaError`, or driver type appears in either signature.
- **After provision:** `Effect<Array<unknown>, EmployeeNotFound | MeritBudgetExceeded | RepositoryError | SqlError, never>`. The only `SqlError` left is the one that building the database Layer (opening PGlite, running the migrations) can raise.
- **Required Layers:** PGlite supplies the generic `SqlClient`; `Outbox.layer` and `Raises.layer` are both built from that **one** client, which is what lets the outbox insert join the transaction that `Raises.approve` opens. `Publisher` and `Payroll` are the demo's broker and idempotent consumer.
- **Preconditions:** the demo supplies positive integer amounts that fit the SQL columns, one approval per employee and cycle, and one relay. `Schema.Int` alone permits zero and negative values. Validate positive amounts before accepting input: a negative amount would lower salary and increase the budget.
- **Lifetime and interruption:** the default in-memory PGlite database and payroll's `Ref` last only for this run. `withTransaction` requests rollback on body failure, defect or interruption. Interrupting the relay after publish but before the acknowledgement update leaves the row pending. This tests redelivery within a run, not persistence across restarts.

### Expected output

```text
{"step":"approve ada","salary":130000,"outbox":[{"id":"raise-approved:2026:1","delivered":false,"attempts":0}],"received":0}
{"step":"approve grace","outcome":"MeritBudgetExceeded overBy=5000","salary":150000,"outboxRows":1}
{"step":"relay 1","delivered":0,"failed":1,"outbox":[{"id":"raise-approved:2026:1","delivered":false,"attempts":1}]}
{"step":"relay 2","delivered":1,"failed":0,"outbox":[{"id":"raise-approved:2026:1","delivered":true,"attempts":2}]}
{"step":"relay 3","delivered":0,"failed":0}
{"step":"payroll","received":2,"duplicates":1,"applied":["raise-approved:2026:1"]}
```

| Line | What it proves |
| --- | --- |
| `approve ada` | The salary change and its `RaiseApproved` outbox row committed together, and nothing has been delivered yet (`received: 0`). |
| `approve grace` | The merit-budget rule failed *after* both writes, inside the transaction: the salary is unchanged and no second outbox row exists. |
| `relay 1` | Payroll accepted the event but the acknowledgement was lost, so the row is still pending with `attempts: 1`. |
| `relay 2` | The same outbox id was redelivered; only now is the row marked delivered. |
| `relay 3` | Nothing is pending, so nothing is sent. |
| `payroll` | Two deliveries, one application: the consumer deduplicated on the outbox id. |

## Complete file

**Runnable example.**

<!-- effect-example id=transactional-outbox check=run runtime=transactional-outbox -->
```ts
import { PgliteClient } from "@effect/sql-pglite"
import { Context, Data, Effect, Layer, Option, Ref, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import type { SqlError } from "effect/sql"

// --- Domain -----------------------------------------------------------------

class RaiseApproved extends Schema.Class<RaiseApproved>("RaiseApproved")({
  employeeId: Schema.Int,
  cycle: Schema.String,
  newSalary: Schema.Int
}) {}

class EmployeeNotFound extends Schema.TaggedError<EmployeeNotFound>()("EmployeeNotFound", {
  employeeId: Schema.Int
}) {}

class MeritBudgetExceeded extends Schema.TaggedError<MeritBudgetExceeded>()("MeritBudgetExceeded", {
  cycle: Schema.String,
  overBy: Schema.Int
}) {}

class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
  messageId: Schema.String,
  reason: Schema.String
}) {}

// The one storage error both repositories expose. The cause stays typed, so a
// caller can still inspect `cause.reason` for a domain decision.
class RepositoryError extends Data.TaggedError("RepositoryError")<{
  readonly operation: string
  readonly cause: SqlError.SqlError | Schema.SchemaError
}> {}

// Maps only the typed channel. Defects and interruption pass through untouched.
const owned = (operation: string) =>
<A, R>(self: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, R>) =>
  Effect.mapError(self, (cause) => new RepositoryError({ operation, cause }))

// --- Outbox repository --------------------------------------------------------

class OutboxMessage extends Schema.Class<OutboxMessage>("OutboxMessage")({
  id: Schema.String,
  topic: Schema.String,
  payload: Schema.fromJsonString(RaiseApproved),
  attempts: Schema.Int,
  delivered: Schema.Boolean
}) {}

class Outbox extends Context.Service<Outbox, {
  readonly enqueue: (id: string, topic: string, event: RaiseApproved) => Effect.Effect<void, RepositoryError>
  readonly all: Effect.Effect<Array<OutboxMessage>, RepositoryError>
  readonly pending: Effect.Effect<Array<OutboxMessage>, RepositoryError>
  readonly recordAttempt: (id: string) => Effect.Effect<void, RepositoryError>
  readonly markDelivered: (id: string) => Effect.Effect<void, RepositoryError>
}>()("app/Outbox") {
  static readonly layer = Layer.effect(
    Outbox,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient

      const insert = SqlSchema.void({
        Request: OutboxMessage,
        execute: (row) => sql`insert into outbox ${sql.insert(row)}`
      })
      const select = SqlSchema.findAll({
        Request: Schema.Struct({ pendingOnly: Schema.Boolean }),
        Result: OutboxMessage,
        execute: ({ pendingOnly }) =>
          sql`select id, topic, payload, attempts, delivered from outbox ${
            pendingOnly ? sql`where delivered = false` : sql``
          } order by seq`
      })

      return Outbox.of({
        enqueue: (id, topic, event) =>
          insert(new OutboxMessage({ id, topic, payload: event, attempts: 0, delivered: false })).pipe(
            owned("Outbox.enqueue")
          ),
        all: select({ pendingOnly: false }).pipe(owned("Outbox.all")),
        pending: select({ pendingOnly: true }).pipe(owned("Outbox.pending")),
        recordAttempt: (id) =>
          sql`update outbox set attempts = attempts + 1 where id = ${id}`.pipe(
            Effect.asVoid,
            owned("Outbox.recordAttempt")
          ),
        markDelivered: (id) =>
          sql`update outbox set delivered = true where id = ${id} and delivered = false`.pipe(
            Effect.asVoid,
            owned("Outbox.markDelivered")
          )
      })
    })
  )
}

// --- Raises use case: owns the transaction boundary ---------------------------

const Salary = Schema.Struct({ salary: Schema.Int })
const Remaining = Schema.Struct({ remaining: Schema.Int })

class Raises extends Context.Service<Raises, {
  readonly approve: (input: {
    readonly employeeId: number
    readonly cycle: string
    readonly amount: number
  }) => Effect.Effect<RaiseApproved, EmployeeNotFound | MeritBudgetExceeded | RepositoryError>
  readonly salaryOf: (employeeId: number) => Effect.Effect<number, EmployeeNotFound | RepositoryError>
}>()("app/Raises") {
  static readonly layer = Layer.effect(
    Raises,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const outbox = yield* Outbox

      const applyRaise = SqlSchema.findOneOption({
        Request: Schema.Struct({ employeeId: Schema.Int, amount: Schema.Int }),
        Result: Salary,
        execute: ({ amount, employeeId }) =>
          sql`update employees set salary = salary + ${amount} where id = ${employeeId} returning salary`
      })
      const drawBudget = SqlSchema.findOneOption({
        Request: Schema.Struct({ cycle: Schema.String, amount: Schema.Int }),
        Result: Remaining,
        execute: ({ amount, cycle }) =>
          sql`update merit_budgets set remaining = remaining - ${amount} where cycle = ${cycle} returning remaining`
      })
      const selectSalary = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Salary,
        execute: (employeeId) => sql`select salary from employees where id = ${employeeId}`
      })

      const approve = Effect.fn("Raises.approve")(function*(input: {
        readonly employeeId: number
        readonly cycle: string
        readonly amount: number
      }) {
        const unit = Effect.gen(function*() {
          // Zero rows is domain absence; a bad row or a failed statement is not.
          const raised = yield* applyRaise(input).pipe(owned("Raises.approve.applyRaise"))
          if (Option.isNone(raised)) {
            return yield* new EmployeeNotFound({ employeeId: input.employeeId })
          }
          const event = new RaiseApproved({
            employeeId: input.employeeId,
            cycle: input.cycle,
            newSalary: raised.value.salary
          })
          // Same SqlClient, same fiber context: this insert joins the transaction.
          yield* outbox.enqueue(`raise-approved:${input.cycle}:${input.employeeId}`, "RaiseApproved", event)
          const budget = yield* drawBudget(input).pipe(owned("Raises.approve.drawBudget"))
          // A cycle without a budget row has nothing to draw from.
          const remaining = Option.match(budget, { onNone: () => -input.amount, onSome: (row) => row.remaining })
          // The rule is checked AFTER both writes. Failing here fails the body,
          // so the salary update and the outbox row roll back together.
          if (remaining < 0) {
            return yield* new MeritBudgetExceeded({ cycle: input.cycle, overBy: -remaining })
          }
          return event
        })
        // No recovery inside the body: commit or rollback is decided by its Exit.
        return yield* sql.withTransaction(unit).pipe(
          Effect.catchTag("SqlError", (cause) => Effect.fail(new RepositoryError({ operation: "Raises.approve", cause })))
        )
      })

      const salaryOf = Effect.fn("Raises.salaryOf")(function*(employeeId: number) {
        const row = yield* selectSalary(employeeId).pipe(owned("Raises.salaryOf"))
        if (Option.isNone(row)) {
          return yield* new EmployeeNotFound({ employeeId })
        }
        return row.value.salary
      })

      return Raises.of({ approve, salaryOf })
    })
  )
}

// --- Relay: runs after commit, outside any transaction ------------------------

class Publisher extends Context.Service<Publisher, {
  readonly publish: (message: OutboxMessage) => Effect.Effect<void, DeliveryFailed>
}>()("app/Publisher") {}

const relayPass = Effect.gen(function*() {
  const outbox = yield* Outbox
  const publisher = yield* Publisher
  const pending = yield* outbox.pending
  const outcomes = yield* Effect.forEach(pending, (message) =>
    outbox.recordAttempt(message.id).pipe(
      Effect.andThen(publisher.publish(message)),
      // Acknowledge only after the publish succeeded.
      Effect.andThen(outbox.markDelivered(message.id)),
      Effect.as(true),
      // A failed delivery is an expected outcome: the row stays pending.
      Effect.catchTag("DeliveryFailed", () => Effect.succeed(false))
    ))
  return {
    delivered: outcomes.filter((ok) => ok).length,
    failed: outcomes.filter((ok) => !ok).length
  }
})

// --- A scripted broker and an idempotent consumer for the demo ---------------

interface PayrollStats {
  readonly received: number
  readonly duplicates: number
  readonly applied: ReadonlyArray<string>
}

class Payroll extends Context.Service<Payroll, {
  readonly receive: (message: OutboxMessage) => Effect.Effect<void>
  readonly stats: Effect.Effect<PayrollStats>
}>()("app/Payroll") {
  static readonly layer = Layer.effect(
    Payroll,
    Effect.gen(function*() {
      const state = yield* Ref.make<PayrollStats>({ received: 0, duplicates: 0, applied: [] })
      return Payroll.of({
        // Deduplicate on the outbox id: a redelivery is acknowledged, not re-applied.
        receive: (message) =>
          Ref.update(state, ({ applied, duplicates, received }) =>
            applied.includes(message.id)
              ? { received: received + 1, duplicates: duplicates + 1, applied }
              : { received: received + 1, duplicates, applied: [...applied, message.id] }),
        stats: Ref.get(state)
      })
    })
  )
}

// Loses the acknowledgement of the first publish AFTER the consumer accepted it.
const PublisherLosesFirstAck = Layer.effect(
  Publisher,
  Effect.gen(function*() {
    const payroll = yield* Payroll
    const acksToLose = yield* Ref.make(1)
    return Publisher.of({
      publish: Effect.fn("Publisher.publish")(function*(message: OutboxMessage) {
        yield* payroll.receive(message)
        const lose = yield* Ref.modify(acksToLose, (n) => [n > 0, Math.max(0, n - 1)] as const)
        if (lose) {
          return yield* new DeliveryFailed({ messageId: message.id, reason: "acknowledgement lost" })
        }
      })
    })
  })
)

// --- Wiring ---------------------------------------------------------------------

const Migrations = Layer.effectDiscard(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`create table employees (id integer primary key, name text not null, salary integer not null)`
    yield* sql`create table merit_budgets (cycle text primary key, remaining integer not null)`
    yield* sql`
      create table outbox (
        seq serial,
        id text primary key,
        topic text not null,
        payload text not null,
        attempts integer not null default 0,
        delivered boolean not null default false
      )
    `
    yield* sql`insert into employees ${
      sql.insert([
        { id: 1, name: "Ada", salary: 120000 },
        { id: 2, name: "Grace", salary: 150000 }
      ])
    }`
    yield* sql`insert into merit_budgets ${sql.insert({ cycle: "2026", remaining: 12000 })}`
  })
)

// One named database Layer value: `Raises` and `Outbox` share one SqlClient, which
// is what lets `outbox.enqueue` join the transaction opened by `Raises.approve`.
const DatabaseLive = Migrations.pipe(Layer.provideMerge(PgliteClient.layer()))

const ApplicationLive = Raises.layer.pipe(
  Layer.provideMerge(Outbox.layer),
  Layer.provide(DatabaseLive),
  Layer.merge(PublisherLosesFirstAck.pipe(Layer.provideMerge(Payroll.layer)))
)

const program = Effect.gen(function*() {
  const raises = yield* Raises
  const outbox = yield* Outbox
  const payroll = yield* Payroll
  const lines: Array<unknown> = []
  const outboxView = Effect.map(outbox.all, (rows) =>
    rows.map(({ attempts, delivered, id }) => ({ id, delivered, attempts })))

  // 1. The salary change and its event commit together; nothing is delivered yet.
  yield* raises.approve({ employeeId: 1, cycle: "2026", amount: 10000 })
  lines.push({
    step: "approve ada",
    salary: yield* raises.salaryOf(1),
    outbox: yield* outboxView,
    received: (yield* payroll.stats).received
  })

  // 2. A business rule that fails inside the transaction rolls both writes back.
  const outcome = yield* raises.approve({ employeeId: 2, cycle: "2026", amount: 7000 }).pipe(
    Effect.as("approved"),
    Effect.catchTag("MeritBudgetExceeded", (error) => Effect.succeed(`${error._tag} overBy=${error.overBy}`))
  )
  lines.push({
    step: "approve grace",
    outcome,
    salary: yield* raises.salaryOf(2),
    outboxRows: (yield* outbox.all).length
  })

  // 3 + 4. Deliver after commit. The first pass loses the acknowledgement, so the
  // row stays pending and the second pass redelivers the same outbox id.
  lines.push({ step: "relay 1", ...(yield* relayPass), outbox: yield* outboxView })
  lines.push({ step: "relay 2", ...(yield* relayPass), outbox: yield* outboxView })
  lines.push({ step: "relay 3", ...(yield* relayPass) })
  lines.push({ step: "payroll", ...(yield* payroll.stats) })
  return lines
})

const runnable = program.pipe(Effect.provide(ApplicationLive))

for (const line of await Effect.runPromise(runnable)) {
  console.log(JSON.stringify(line))
}
```

## Why it is shaped this way

**Fail before leaving the transaction.** `Raises.approve` updates salary, inserts the outbox row, then decrements the budget with `update … returning`. Ada leaves 2,000; Grace's 7,000 would leave −5,000. `MeritBudgetExceeded` escapes the body, rolling back all three writes. Recovering that business rejection inside the body would request a commit. A missing budget row counts as zero available for a positive raise.

**Two repositories, one client.** `Outbox.enqueue` is an ordinary method on another service, yet it joins the transaction because both Layers were built from the same `SqlClient` and the active connection travels in the fiber context. A separately constructed client would run outside it.

**A typed `COMMIT` error does not prove the write failed.** `sql.withTransaction` issues `BEGIN` (or a `SAVEPOINT` when nested), runs the body, then `COMMIT` on success or `ROLLBACK` on failure. A failed `COMMIT` remains a typed `SqlError` when commit-failure cleanup succeeds; failed cleanup promotes the combined commit and cleanup failures to defects. Rollback and savepoint-release failures are defects too. The `SqlError` handler above can therefore produce a `RepositoryError` after a failed commit. Preserve that uncertainty at the caller: do not blindly replay the write or report that it definitely did not commit. Reconcile by the business idempotency key; see [Classify every outcome of an external write](../deep-dives/durability-and-distribution-ladder#classify-every-outcome-of-an-external-write).

**Persist a readable event, not a reference to mutable state.** `Schema.fromJsonString(RaiseApproved)` encodes the event to the `payload text` column on insert and decodes it on read. Payroll gets the approved salary even if the employee has changed since. `owned(operation)` maps request encoding, execution and row decoding errors into `RepositoryError` with `Effect.mapError`; defects and interruption pass through. A missing employee instead gives `Option.none()` from `findOneOption` and becomes `EmployeeNotFound`.

**Producer and consumer deduplication solve different problems.** While the outbox row exists, repeating an approval hits its primary key (`raise-approved:<cycle>:<employee>`). The transaction rolls back the second salary increase but returns `RepositoryError`, not the first success. For replayable commands, retain a separate approval record with a unique key, original input and result. Return that result only for matching input, even after pruning the outbox.

**A publish can succeed without the relay knowing.** The relay records an attempt, publishes, then marks the row delivered. Failure between acceptance and a committed acknowledgement can mean another delivery with the same id. Keep retrying pending work on durable storage. Replace the demo `Ref` with a durable consumer record: insert the event id and apply the payroll change in one transaction, acknowledging an already processed id without reapplying it.

The rules behind each step are in [SQL: Transactions](../interfaces/sql#transactions), [External effects after commit](../interfaces/sql#external-effects-after-commit-outbox), and [Normalizing errors at a repository boundary](../interfaces/sql#normalizing-errors-at-a-repository-boundary).

## Variations

- **Run the relay continuously.** `relayPass.pipe(Effect.repeat(Schedule.spaced("1 second")))` repeats successful passes, including those counting `DeliveryFailed`. A `RepositoryError` stops it. Supervise the worker, back off on transient failures and alert on a growing backlog. PostgreSQL [LISTEN notifications](../interfaces/sql#native-client-behavior-codecs-json-and-listen) can wake it early, but cannot replace polling.
- **Several relay instances.** Claim a bounded batch of pending rows with no live lease in a short transaction (`for update skip locked` on PostgreSQL). Store a fresh owner token and expiry, then commit **before** publishing. Require the same token on acknowledgement and check the affected row count. An expired worker may still publish, so consumers must still deduplicate.
- **Retry a serialization failure or deadlock.** Wrap the outermost `Raises.approve` call, never a statement inside it, and never retry a `ConnectionError` blindly, since the commit may have landed ([Transactions](../interfaces/sql#transactions)). Keep the body free of forked fibers that outlive it: a statement from such a fiber fails because the transaction has already ended.
- **Poison messages.** `attempts` counts starts, not successful sends. Park rows over a threshold for operator review. A malformed payload fails the entire `pending` read **before** any counter increments. To isolate bad events, read bounded batches of ids and raw payloads, then decode and quarantine per row. Keep old payload versions readable through the replay window.
- **Ordering.** `order by seq` sorts visible rows, not concurrent commits. The pass also continues past delivery failures. For per-employee order, assign a version in the domain transaction and prevent later versions overtaking an unacknowledged one.
- **Let the library run the queue.** [PersistedQueue with a shared SQL client](../tooling/persistence#using-the-sql-store-as-a-transactional-outbox) adds retry scheduling and dead-lettering. A duplicate `offer` silently returns the id instead of failing the transaction. Keep a separate unique approval record or the salary could increase twice with only one queued event.
- **Expose it over HTTP.** Declare client-actionable errors such as `EmployeeNotFound` and `MeritBudgetExceeded` in [HttpApi](../interfaces/http-api); keep `RepositoryError.cause` internal. See [Recipe: Schema to HttpApi to SQL](./schema-httpapi-sql-boundary).
- **Beyond one database.** When the work spans services or must survive long waits, move up [the durability and distribution ladder](../deep-dives/durability-and-distribution-ladder) to workflows and cluster messaging.
