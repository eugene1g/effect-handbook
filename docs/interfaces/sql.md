# SQL

Write against `SqlClient` from `effect/sql` for parameterized statements, transactions and row decoding. The query API, schema adapters, resolvers, models and migrator are in `effect` itself (tagged `@stability unstable`). A [driver Layer](#the-driver-packages) supplies the compiler and connections. Changing that Layer changes the implementation, **not** the dialect of your SQL: check syntax, returned types, streaming and transaction support before switching databases.

> **Official example:** The release-matched [`ai-docs` SQL example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/40_sql) defines a `Model.Class`, runs migrations, and exposes a derived repository through a service.

## Where SQL belongs in an application

**Dependencies point one way: transport → use case → domain repository → SQL implementation → `SqlClient`.** A route handler that holds the raw `SqlClient` has nowhere to put authorization, invariants, or error meaning, and every driver change reaches the edge.

| Layer | Owns | Does not own |
| --- | --- | --- |
| Transport ([HttpApi](./http-api), [RPC](./rpc)) | Decoding input, encoding output, mapping domain errors to statuses | SQL, transactions |
| Use case | The transaction boundary (`sql.withTransaction` around the smallest atomic unit), domain rules | Statement text |
| Domain repository (a `Context.Service`) | A domain-named capability, row decoding, [one stable storage error](#normalizing-errors-at-a-repository-boundary) | Connections — its Layer receives `SqlClient` once |
| Driver Layer | Pool, dialect, connection lifetime | Anything domain-shaped |

Generated repositories ([`SqlModel`](#sqlmodel)) remove CRUD boilerplate, but keep them *behind* the domain repository so library churn stays local. For each operation, decide up front: request and result Schemas · cardinality and what absence means · transaction and locking needs · expected domain failures · how `SqlError` / `SchemaError` surface · connection cost (a transaction, stream, or listener *holds* a connection; an ordinary statement borrows one briefly).

## SqlClient

`effect/sql/SqlClient` — unstable

`SqlClient` is the injected service used for every query. It is simultaneously a tagged-template query constructor (`sql` applied to a template literal), an identifier quoter (`sql("employees")`), and an object with helpers (`sql.in`, `sql.insert`, `sql.withTransaction`). `const sql = yield* SqlClient.SqlClient` gives you this callable. Each tagged-template statement is an `Effect` yielding `ReadonlyArray<Row>`.

### The star: parameterized tagged-template queries

An ordinary value in `${}` becomes a bound parameter (`$1`, `$2` on pg, `?` on SQLite/MySQL). A SQL fragment, identifier or helper instead contributes SQL structure. Do not put quotes around a placeholder: the driver binds the value separately from the text.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

const getEmployee = Effect.fn("getEmployee")(function*(id: number) {
  // SqlClient is part of the unstable effect/sql module.
  const sql = yield* SqlClient.SqlClient
  // `id` is bound as a parameter -> compiles to: select * from employees where id = $1
  const rows = yield* sql`select * from employees where id = ${id}`
  return rows[0]
})
```

> **Warning:** `sql(someString)` produces a quoted *identifier* (table/column name), escaped by the dialect. `sql.unsafe(text, params)` and `sql.literal(text)` splice raw text **unescaped** — reserve for trusted, static SQL only. Untrusted values always go through `${}` interpolation.

**A placeholder can stand for a value, never for a table, column, sort direction, or fragment.** Map a user's choice through a closed allow-list first, and only then hand the result to the identifier helper — quoting makes an identifier syntactically safe, not authorized.

```ts
import { SqlClient } from "effect/sql"

// SqlClient is part of the unstable effect/sql module.
declare const sql: SqlClient.SqlClient
declare const requestedSort: string // untrusted: a query-string value

const sortColumns = new Map([["name", "name"], ["hired", "hired_at"], ["level", "level"]])
const column = sortColumns.get(requestedSort) ?? "name"
const page = sql`select * from employees order by ${sql(column)} limit 20`
```

See [Statement](#statement) for execution modes and `.compile()` to inspect the generated SQL and parameter list.

### Helpers you'll use daily

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// SqlClient is part of the unstable effect/sql module.
const findEmployees = Effect.fn("findEmployees")(
  function*(levels: ReadonlyArray<string>, hiredBefore: Date) {
    const sql = yield* SqlClient.SqlClient

    // sql.in -> a safe, parameterized IN (...) list (handles the empty-array case too)
    // sql.and -> parenthesized AND chain of fragments
    const rows = yield* sql`
      select * from ${sql("employees")}
      where ${
      sql.and([
        sql.in("level", levels),
        sql`hired_at < ${hiredBefore}`
      ])
    }
    `
    return rows
  }
)

const addEmployee = Effect.fn("addEmployee")(
  function*(name: string, level: string, departmentId: number) {
    const sql = yield* SqlClient.SqlClient
    // sql.insert builds the (cols) VALUES (...) clause; .returning("*") adds RETURNING on pg
    return yield* sql`insert into employees ${
      sql.insert({ name, level, department_id: departmentId }).returning("*")
    }`
  }
)
```

Additional helpers: `sql.insert([...])` for bulk rows, `sql.update(record, [omitKeys])` for a single-row `SET` clause, `sql.updateValues([...], "alias")` for multi-row updates (not on sqlite), `sql.or`, and `sql.csv("order by", [...])` for comma lists. `sql.updateValues` escapes its alias as an identifier without applying name transforms, so pass a bare alias (not pre-quoted SQL) and quote a mixed-case PostgreSQL alias where the query references it.

**Bulk helpers take a non-empty array.** `sql.insert` and `sql.updateValues` require `NonEmptyReadonlyArray` rows at the type level; narrow a runtime array first and skip the statement when it is empty. Give every row the same fields: `sql.insert` chooses columns from the first row. Extra fields on later rows are ignored; missing fields bind `null`, not the column default. Group rows by column set if omissions should use defaults.

```ts
import { Array, Effect } from "effect"
import { SqlClient } from "effect/sql"

export const insertBands = Effect.fn("insertBands")(
  function*(rows: ReadonlyArray<{ readonly level: string; readonly mid: number }>) {
    const sql = yield* SqlClient.SqlClient
    if (!Array.isReadonlyArrayNonEmpty(rows)) return
    yield* sql`insert into comp_bands ${sql.insert(rows)}`
  }
)
```

> **Note:** An empty list is safe in both `sql.in` forms. The two-argument `sql.in("level", levels)` compiles to `1=0` (no rows). The one-argument form `level in ${sql.in(levels)}` matches no rows with `IN` and every row with `NOT IN` when the keyword directly precedes the helper; on PostgreSQL it compiles to `= ANY('{}')`, so a comparison on the left of `IN` must be parenthesized (`a = (b in ${sql.in([])})`), and array-typed columns are not supported there. Bulk `sql.insert([...])` and long `IN` lists bind one parameter per value, so chunk large inputs to stay under the driver's parameter and statement-size limits (PostgreSQL allows 65,535 bound parameters per statement).

### Fragments compose

A statement built with the `sql` tag is a *Fragment*, so it can be interpolated into another query to build queries conditionally without touching strings.

```ts
import { SqlClient } from "effect/sql"

declare const sql: SqlClient.SqlClient
declare const activeOnly: boolean

const filter = activeOnly ? sql`where terminated_at is null` : sql``
const page = sql`select * from employees ${filter} order by id limit 20`
```

**Watch the empty case.** Both `sql.and([])` and `sql.or([])` compile to `1=1`. If an empty list of permitted departments means *no access*, use `sql.in("department_id", ids)` (`1=0` when empty), not an `or` over a mapped list. Strings passed directly to `and`, `or`, `csv` or `.returning()` are literal SQL. Use tagged fragments for predicates and `sql(column)` for an allowed identifier.

### Transactions

`sql.withTransaction(effect)` runs statements issued through that client on one reserved connection. On a transactional driver, the outer call **attempts** `COMMIT` if the body succeeds and rollback if it fails, dies or is interrupted. A nested call uses a savepoint, not another independent commit. An interruption that arrives during commit is not proof of rollback.

The transaction itself can fail after the body succeeds: a failed `COMMIT` remains a typed `SqlError` when cleanup succeeds, so callers can handle it outside `withTransaction`. Drivers can run commit-failure cleanup (notably SQLite rollback for deferred constraints) before reusing the connection. If that cleanup also fails, the combined causes become defects rather than disguising a broken connection as a routine retryable failure. A successful body is not proof of a durable commit; publish events only after the transaction Effect succeeds.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Promote an employee and adjust their salary atomically.
const promote = Effect.fn("promote")(
  function*(employeeId: number, newLevel: string, newSalaryCents: number) {
    const sql = yield* SqlClient.SqlClient
    yield* sql.withTransaction(
      Effect.gen(function*() {
        const changed = yield* sql`update employees set level = ${newLevel} where id = ${employeeId} returning id`
        if (changed.length === 0) return yield* Effect.fail("EmployeeNotFound" as const)
        yield* sql`update employees set base_salary = ${newSalaryCents} where id = ${employeeId}`
        // throw / fail / interrupt anywhere in here -> automatic ROLLBACK (no half-applied promotion)
      })
    )
  }
)
```

> **Tip:** `withTransaction` opens a `sql.transaction` tracing span, and each transaction control statement runs in its own client span under it, named after the operation and the client's span target: `BEGIN comp`, `SAVEPOINT comp`, `COMMIT comp`, `ROLLBACK comp`, `ROLLBACK TO SAVEPOINT comp`, `RELEASE SAVEPOINT comp`, with `db.operation.name` set to the operation. The target follows the same rule as [statement span names](#statement) (`db.namespace`, else `server.address[:server.port]`), and the span is named by the operation alone when neither attribute is set. A failed `COMMIT` or `ROLLBACK` therefore ends its own span with its own exit. With `Statement.SpanPropagationEnabled`, a top-level transaction also records how long it waited for its connection as `db.client.connection.wait_time_ms` on the `sql.transaction` span, and connection spans are parented under it. Every query carries the client's span attributes.
>
> **Migration:** the `effect.sql.transaction.commit`, `effect.sql.transaction.rollback`, and `effect.sql.transaction.savepoint` span events are gone; dashboards and trace queries that looked for them should match the child spans by `db.operation.name` instead.

**The body's `Exit` decides which operation Effect requests, not whether the database accepts it.** `withTransaction` never inspects which statements ran. Two mistakes can commit half a unit:

| Mistake | What happens | Fix |
| --- | --- | --- |
| **Recovering inside the body** — `Effect.ignore`, `Effect.catch`, or `Effect.orElseSucceed` around a failed business rule | The body succeeds, so Effect asks to commit the earlier writes. Re-raising afterwards is too late. | Let the failure leave the body; recover *outside* `withTransaction`. |
| **Opening the transaction late** — the first write runs before `withTransaction` | That write already committed on its own; the rollback cannot reach it. | Put the whole unit inside. |

```ts
import { Data, Effect } from "effect"
import { SqlClient } from "effect/sql"

class BudgetExceeded extends Data.TaggedError("BudgetExceeded")<{ readonly cycle: string }> {}

declare const sql: SqlClient.SqlClient
// Decrements the merit budget; fails when the budget cannot cover the raise.
declare const drawMeritBudget: (cycle: string, amount: number) => Effect.Effect<void, BudgetExceeded>

const recordRaise = (employeeId: number, amount: number) =>
  sql`insert into raises ${sql.insert({ employee_id: employeeId, amount })}`

// WRONG — swallowed failure: the body succeeds, so the raise commits without its budget draw.
const swallowed = sql.withTransaction(
  Effect.gen(function*() {
    yield* recordRaise(42, 10_000)
    yield* drawMeritBudget("2026", 10_000).pipe(Effect.ignore)
  })
)

// WRONG — late transaction: the insert is committed before the transaction even opens.
const late = Effect.gen(function*() {
  yield* recordRaise(42, 10_000)
  yield* sql.withTransaction(drawMeritBudget("2026", 10_000))
})

// RIGHT — the whole unit inside, recovery outside.
const atomic = sql.withTransaction(
  Effect.gen(function*() {
    yield* recordRaise(42, 10_000)
    yield* drawMeritBudget("2026", 10_000)
  })
).pipe(
  Effect.catchTag("BudgetExceeded", () => Effect.succeed("rejected" as const))
)
```

Test the forced-rollback path: make the second step fail and assert that *every* related table is unchanged. An identity `withTransaction` fake proves nothing about atomicity. Also check affected rows: a successful `UPDATE` that matched no employee runs neither a business rule nor a rollback for you. Use `RETURNING` and `SqlSchema.findOneOption` where supported.

**A statement failure is different from a business rejection.** On PostgreSQL a constraint violation aborts the transaction. Swallow it and `COMMIT` can return `ROLLBACK`. Native `@effect/sql-pg` detects this and fails with `SqlError`; PGlite can report success and even run `afterCommit` callbacks although the writes were rolled back. If a step is optional, put it in a nested transaction and catch its failure *outside that savepoint*.

Transaction rules:

- **Membership is by client identity.** The active connection travels in the fiber context under a key that is unique per constructed client, so every participant must use the *same* `SqlClient` instance. Two repositories built from one client Layer join one transaction; a second, separately constructed client — even one pointing at the same database — acquires its own connection and runs outside it.
- **Wrap the smallest database-only unit, at the use-case level.** A transaction holds one pooled connection and its locks for its whole duration. Remote calls, sleeps, and unbounded work do not belong inside: rollback cannot undo an email, and retrying the transaction would send it twice. See [External effects after commit](#external-effects-after-commit-outbox).
- **Work forked inside a transaction cannot use it after it ends.** A fiber forked inside keeps the context entry that points at the transaction, but once that transaction (or any enclosing one) has committed or rolled back, its statements and nested `withTransaction` calls fail with a `SqlError` whose reason is `UnknownError` ("the transaction has already ended") instead of running on a connection that may already serve someone else. Driver extras that read the transaction directly — MSSQL `call` and `withoutTransforms()`, Bun SQLite `export`, libSQL `reserve` — fail the same way. Register post-commit work with `sql.afterCommit`; for a fiber that should run outside the transaction, remove the entry before forking with `Effect.updateContext(Context.omit(sql.transactionService))`.
- **SQLite can roll itself back**, for example on a constraint conflict with `ON CONFLICT ROLLBACK`. The Node, Bun and in-memory WASM clients check whether the database still has a transaction open and reject subsequent statements and nested transactions if it does not. Do not assume every SQLite adapter can make that check.
- **Concurrent branches still share one connection.** Sibling nested `withTransaction` calls are serialized. Waiting for a sibling's savepoint is interruptible; transaction controls and cleanup are masked, but the body runs with the caller's interruptibility restored. Ordinary sibling statements do not take the savepoint permit. Sequence them explicitly so one branch's writes cannot fall inside another's rollback.
- **Savepoints are not isolation.** For lost updates, pick an isolation level, `select … for update`, a version check, or a single conditional update such as `update budgets set remaining = remaining - $1 where id = $2 and remaining >= $1 returning remaining`. Check the result before declaring success.
- **Releasing a savepoint does not commit its writes or unlock the rows it updated.** PostgreSQL, PGlite, MySQL, libSQL and Node/Bun/React Native/WASM SQLite release a savepoint on nested success or successful rollback. This frees PostgreSQL subtransaction resources. Release is skipped if an enclosing transaction ends during rollback. `SqlClient.make` sends rollbacks and releases unprepared so a dropped prepared statement cannot block cleanup. A custom client opts in with `releaseSavepoint`.
- **Retry the whole transaction, never an inner statement.** After a `DeadlockError` or `SerializationError` the database has already aborted the transaction, so wrap the **outermost** `sql.withTransaction(unit)` in a bounded `Effect.retry`; each attempt begins a fresh transaction and re-runs `unit` and its `COMMIT`. Retrying a nested `withTransaction` only retries its savepoint, which cannot revive an outer transaction the database has aborted. Do **not** retry `ConnectionError` here: a `COMMIT` that lost its connection may have committed, and a retry would apply the writes twice. Because the body runs once per attempt, keep it database-only and put follow-up work in `afterCommit`, which drops the callbacks of a failed attempt.
- **Commit errors can be typed too.** Acquisition, `BEGIN`, and `SAVEPOINT` failures surface as `SqlError`. A failed `COMMIT` preserves its typed error if commit-failure cleanup succeeds; if cleanup fails too, the combined failures become defects. `ROLLBACK` and savepoint-release failures are defects. Observe both channels on `sql.transaction` spans, and never infer from the error channel alone that a write definitely did not commit.

**Isolation level.** Provide `SqlClient.BeginTransaction` (a `Context.Reference<string | undefined>`) to replace the statement that starts a *top-level* transaction. On `@effect/sql-mysql2` a value starting with `SET TRANSACTION` (for example `"SET TRANSACTION ISOLATION LEVEL READ COMMITTED"`) runs immediately before `BEGIN`; any other value replaces `BEGIN`. `@effect/sql-libsql`, `@effect/sql-mssql`, and `@effect/sql-sqlite-do` do not start transactions with a SQL statement and ignore it. The value is raw SQL; never build it from input.

**Post-commit hooks.** `sql.afterCommit(effect)` accepts an `Effect<void, never, R>`. Outside a transaction it runs immediately. Inside, it queues the callback until the outermost commit succeeds and connection release has been attempted. A rolled-back savepoint drops its callbacks; an outer rollback or failed commit drops them all. Callbacks see their registration context without this client's transaction. They run uninterruptibly before `withTransaction` returns; a defect is logged and does not stop later callbacks. Keep them short. `Reactivity.invalidate` and `mutation` defer too when you read the service from the transaction context. A hook can wake a relay, but a crash can lose the wake-up: keep the work itself in an [outbox](#external-effects-after-commit-outbox).

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const closeCycle = (cycleId: number) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(
      Effect.gen(function*() {
        const rows = yield* sql`update merit_cycles set closed = true where id = ${cycleId} and not closed returning id`
        if (rows.length > 0) yield* sql.afterCommit(Effect.logInfo("merit cycle closed"))
      })
    ).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL SERIALIZABLE"))
  })
```

Under `SERIALIZABLE`, conflicting transactions abort with `SerializationError`, so pair the isolation level with a bounded retry of the whole unit:

```ts
import { Effect, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql"

declare const sql: SqlClient.SqlClient

// Draws the raise from the department's merit budget; database-only, so safe to run again.
declare const drawAndRecord: (employeeId: number, amount: number) => Effect.Effect<void, SqlError.SqlError>

export const recordRaise = (employeeId: number, amount: number) =>
  sql.withTransaction(drawAndRecord(employeeId, amount)).pipe(
    Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL SERIALIZABLE"),
    // Outermost transaction only, and never on ConnectionError: a lost COMMIT may have committed.
    Effect.retry({
      while: (error) => error.reason._tag === "SerializationError" || error.reason._tag === "DeadlockError",
      times: 5,
      schedule: Schedule.exponential("10 millis").pipe(Schedule.jittered)
    })
  )
```

A queued `withTransaction` or `sql.reserve` waiting for a connection can be interrupted (respecting the caller's interruptibility), and an interrupted or failed acquisition always returns the connection and its permits.

### External effects after commit (outbox)

**A transaction should contain database work only; deliver external effects after it commits.** Emails, webhooks, HTTP exports, and model calls are irreversible, while a transaction body can be rolled back after the send or retried after a deadlock. The reverse order — commit, then publish from the same request — loses the event when the process dies between the two steps.

The transactional outbox closes both gaps: write an **intent row** in the same transaction as the state change, and let a separate relay deliver pending rows after commit.

```ts
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"

declare const sql: SqlClient.SqlClient
// Idempotent on `eventId` at the receiver.
declare const publish: (eventId: string, payload: string) => Effect.Effect<void, "delivery-failed">

// PostgreSQL; outbox.id is a primary key and delivered defaults to false.
const approveRaise = (employeeId: number, newSalary: number, eventId: string) =>
  sql.withTransaction(
    Effect.gen(function*() {
      const changed = yield* sql`update employees set base_salary = ${newSalary} where id = ${employeeId} returning id`
      if (changed.length === 0) return yield* Effect.fail("EmployeeNotFound" as const)
      yield* sql`insert into outbox ${
        sql.insert({ id: eventId, topic: "RaiseApproved", payload: JSON.stringify({ employeeId, newSalary }) })
      }`
    })
  )

// One relay, outside any transaction. A failed publish stops this pass.
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, payload: Schema.String })))
const deliverPending = Effect.gen(function*() {
  const pending = yield* sql`select id, payload from outbox where delivered = false order by seq limit 100`
  const rows = yield* decodeRows(pending)
  for (const row of rows) {
    yield* publish(row.id, row.payload)
    // Acknowledge only after the send succeeded.
    yield* sql`update outbox set delivered = true where id = ${row.id} and delivered = false`
  }
})
```

**At-least-once delivery needs a running relay.** A failed send leaves the row pending. Restart failed passes: a crash after the receiver accepts but before the acknowledgement commits means the same id can arrive twice. The receiver must record that id atomically with its change. Count attempts durably and park repeated failures so one bad row cannot block the backlog. A duplicate producer insert here rolls back the salary update; it does not return a prior success.

The complete, runnable version — repository errors, forced rollback, acknowledgement loss, and consumer deduplication — is [Recipe: A Transactional Write with an Outbox](../recipes/transactional-write-with-outbox). When the queue itself can live in the same database, [PersistedQueue](../tooling/persistence#persistedqueue) with its SQL store is a ready-made outbox with retry schedules and dead-lettering (its PostgreSQL sequence is a `bigint`, so a long-lived queue does not stop at the 32-bit limit); [the durability ladder](../deep-dives/durability-and-distribution-ladder) covers workflows and cluster delivery.

### Statement variants & dialect switches

Each statement exposes alternate execution modes (covered under Statement): `.stream`, `.values`, `.raw`, `.unprepared`, `.withoutTransform`, `.compile()`. For portable libraries, `sql.onDialect({ pg, sqlite, mysql, mssql, clickhouse })` / `sql.onDialectOrElse({ orElse, pg })` branch on the active database.

`sql.batch([stmtA, stmtB, ...])` runs a fixed sequence through the **receiving client** and returns a typed tuple of row arrays. Each statement keeps its own compiler and row transform, but execution uses one connection, not one per originating client. Multiple statements share a `BATCH <target>` span with `db.operation.batch.size`; an empty batch returns `[]` without borrowing a connection. To use the result of A to construct B, sequence them inside `withTransaction` instead.

| Driver | What happens if the database rejects statement B? |
| --- | --- |
| Native `@effect/sql-pg`, libSQL | Outside a transaction, one batch request runs as a transaction and A rolls back. Inside `withTransaction` the batch uses the active connection; let the error escape. |
| D1 | `batch` uses the binding's atomic batch API directly. Calling `withTransaction` is a defect. |
| Default fallback, **including PGlite** | Statements execute separately. A may already have committed. Wrap the batch in `withTransaction` on a transactional driver if you need rollback. |

Client-side decoding can still fail after the database commits. `sql.onDialect` cannot distinguish native PostgreSQL from PGlite: both use `pg`. Check `sql.driver` for driver-specific behavior. The query below assumes an existing row-level security policy that reads `app.org_id`; `set_config` alone does not filter anything. Inside a transaction the setting lasts for the transaction, not just the batch.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Native @effect/sql-pg, outside any transaction: set_config is local to this batch.
export const grantsForOrg = (orgId: string) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    if (sql.driver !== "pg") return yield* Effect.fail("NativePostgresRequired" as const)
    const [, grants] = yield* sql.batch([
      sql`select set_config('app.org_id', ${orgId}, true)`,
      sql<{ readonly id: number; readonly shares: bigint }>`select id, shares from equity_grants`
    ])
    return grants
  })
```

`sql.reactive(keys, effect)` runs a query as a `Stream` and re-runs it on matching Reactivity invalidations. `sql.reactiveMailbox(keys, effect)` returns a scoped Effect yielding a `Queue.Dequeue` instead. Neither watches the database for external writes by itself.

**Reach for it when** you talk to a database at all.

## Statement

`effect/sql/Statement` — unstable

A `Statement<A>` is a list of *segments* (literals, escaped identifiers, bound parameters, insert/update helpers) plus the machinery to compile them to a `[sqlText, params]` pair for the active dialect. It is both an `Effect` and a `Fragment`. The template literal is parsed once into segments; the dialect `Compiler` walks those segments to produce numbered placeholders and the params array.

| On a statement | Gives you |
| --- | --- |
| `yield* stmt` | Decoded/transformed rows — `ReadonlyArray<A>`. The default. |
| `stmt.stream` | A `Stream<A, SqlError>` for large result sets ([see `SqlStream`](#sqlstream)). |
| `stmt.values` / `stmt.valuesUnprepared` | Positional rows (`ReadonlyArray<ReadonlyArray<unknown>>`), via the normal or unprepared driver path. |
| `stmt.raw` | Driver-specific result (`unknown`); compiles without name transforms. |
| `stmt.unprepared` | Execute without the named prepared-statement cache (for poolers such as PgBouncer in transaction mode that cannot keep named statements). Driver-dependent: on the native `@effect/sql-pg` client a query string must still contain exactly **one** statement, because PostgreSQL's extended protocol rejects multi-statement strings. |
| `stmt.withoutTransform` | Skip both query-name and result-name transforms for this statement. |
| `stmt.compile()` | `[sql, params]` without executing or applying `Statement.CurrentTransformer`. Pass `true` to skip name transforms. |

```ts
import { SqlClient } from "effect/sql"

declare const sql: SqlClient.SqlClient

// Inspect the compiled output — exactly what the test suite does:
const [text, params] = sql`select * from ${sql("comp_bands")} where level in ${sql.in(["L3", "L4", "L5"])}`.compile()
// text:   select * from "comp_bands" where level in ($1,$2,$3)
// params: ["L3", "L4", "L5"]
```

Segment constructors (`literal`, `identifier`, `parameter`, `arrayHelper`, insert/update helpers, and `custom` for driver extensions) are exported for custom dialect or bespoke helper authoring. Fragments and segments carry the `Statement.FragmentTypeId` / `Statement.SegmentTypeId` symbol brands, and `sql` interpolation recognizes only branded values: a plain object that merely *looks* like a fragment or segment (`{ _tag: "Literal", value: "…" }` parsed from JSON, say) binds as an ordinary parameter, never as SQL text. Build fragments and segments with the `sql` tag and the `Statement` constructors, not with object literals. The `Dialect` type — `"sqlite" | "pg" | "mysql" | "mssql" | "clickhouse"` — is the same one `onDialect` keys on.

These views still separate values from SQL. `Statement.CurrentTransformer` can rewrite a statement at execution time, including each statement in a batch. `.compile()` inspects the original statement, not that rewrite.

> **Note:** `Statement.spanName` names a statement span from `db.namespace`, then `server.address[:server.port]`, then `db.system.name`, falling back to `sql.execute`. Client `spanAttributes` override driver defaults. To change the name without changing attributes use `Effect.provideService(effect, Statement.SpanNameGenerator, () => "sql.execute")`. `effect.sql.method` records the execution method; `db.query.text` includes the compiled SQL with placeholders, **including literal text**, but not the separate parameter array. To parent driver spans under the statement span use `Effect.provideService(Statement.SpanPropagationEnabled, true)` (default `false`, ignored when tracing is disabled).

**Reach for it when** you need a non-default execution mode (stream, raw, values, unprepared), want to `compile()` and assert on generated SQL, or you're authoring a custom dialect/helper.

## SqlSchema

`effect/sql/SqlSchema` — unstable

`SqlSchema` turns a query into a function: `Request.Type` → encode → `execute(requestEncoded)` → decode the selected rows → `Result.Type`. The resulting Effect keeps the execution errors and services, adds `SchemaError` and any codec services, and may add `NoSuchElementError` depending on cardinality. `SqlSchema.void` needs no `Result` and does not decode rows.

```ts
import { Effect, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"

const Employee = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  level: Schema.String,
  departmentId: Schema.Int.check(Schema.isGreaterThan(0))
})

const makeEmployeeQueries = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient

  // SqlSchema is part of the unstable effect/sql module.
  // findOne: decode the first row, fail with NoSuchElementError if there are none
  const getById = SqlSchema.findOne({
    Request: Schema.Int.check(Schema.isGreaterThan(0)),
    Result: Employee,
    execute: (id) => sql`select id, name, level, department_id as "departmentId" from employees where id = ${id}`
  })

  // findAll: a parameterized "employees in a department" query, every row decoded
  const inDepartment = SqlSchema.findAll({
    Request: Schema.Int.check(Schema.isGreaterThan(0)),
    Result: Employee,
    execute: (departmentId) =>
      sql`select id, name, level, department_id as "departmentId" from employees
          where department_id = ${departmentId} order by level`
  })

  return { getById, inDepartment } as const
})

// getById(42):        Effect<Employee, SchemaError | NoSuchElementError | SqlError, ...>
// inDepartment(7):    Effect<Array<Employee>, SchemaError | SqlError, ...>
```

| Helper | Result type & empty-set behavior |
| --- | --- |
| `findAll` | `Array<A>` — empty is fine. |
| `findNonEmpty` | `NonEmptyArray<A>` — empty fails with `NoSuchElementError`. |
| `findOne` | `A` from first row — empty fails with `NoSuchElementError`. |
| `findOneOption` | `Option<A>` — empty is `None`. |
| `SqlSchema.void` | Encodes the request, runs the side-effecting statement, discards rows. |

> **Warning:** `findOne` and `findOneOption` mean **"first row"**, not "exactly one": both decode `rows[0]` and silently ignore any further rows. Exactly-one semantics need a unique constraint that the `where` clause targets, or `findAll` plus an explicit length check — a helper name containing "one" is not that proof.

**A row generic is not validation.** `sql<Row>` is a compile-time annotation only; database output is untrusted (schema drift, nullability, integer width, date and JSON representation, aliases), so decode before branding or constructing domain values. Keep three outcomes distinct:

| Outcome | Shows up as | Means |
| --- | --- | --- |
| Zero rows | `Option.none()` from `findOneOption`, `NoSuchElementError` from `findOne` / `findNonEmpty` | Domain absence — *when the operation defines one*. |
| A row that does not decode | `SchemaError` | Corrupt or incompatible stored data. Not "not found". |
| Statement or connection fault | `SqlError` | Infrastructure. Not "not found" either. |

**The order matters on writes.** A request encoding error prevents execution. A result decoding error from `insert … returning` happens *after* execution. In autocommit mode the row can already exist. If decoding must succeed for the write to stand, wrap the **whole query function call** in `sql.withTransaction` and let the error escape. Test by returning a column in the wrong shape and checking whether the row remains.

**Reach for it when** you want queries to return real domain types with validation at the boundary instead of hand-casting `unknown` rows.

## SqlResolver

`effect/sql/SqlResolver` — unstable

`SqlResolver` batches concurrent requests to the same resolver. Build it once, then call `SqlResolver.request(resolver)` to get an ordinary effectful lookup. For each batch it encodes the inputs and passes the non-empty array of valid inputs to your `execute`. **Only `findById` deduplicates equal inputs automatically.** Batching writes with `ordered` or `void` does not make them idempotent.

```ts
import { Effect, Schema } from "effect"
import { SqlClient, SqlResolver } from "effect/sql"

const CompBand = Schema.Struct({
  level: Schema.String,
  salaryMin: Schema.Finite,
  salaryMid: Schema.Finite,
  salaryMax: Schema.Finite
})

const makeCompBandLoader = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient

  // SqlResolver is part of the unstable effect/sql module.
  // findById: batch many levels into one query; map each row back via ResultId
  const resolver = SqlResolver.findById({
    Id: Schema.String,
    Result: CompBand,
    ResultId: (band) => band.level,
    execute: (levels) => sql`select level, salary_min as "salaryMin", salary_mid as "salaryMid",
      salary_max as "salaryMax" from comp_bands where ${sql.in("level", levels)}`
  })

  // turn the resolver into a normal effectful function
  return SqlResolver.request(resolver)
})

// Pricing 100 raise recommendations? Each needs its level's band.
// These collapse into ONE "select ... where level in (...)" — and "L4" is deduped.
const program = Effect.gen(function*() {
  const bandFor = yield* makeCompBandLoader
  const [l4, l4Again, l5] = yield* Effect.all(
    [bandFor("L4"), bandFor("L4"), bandFor("L5")],
    { concurrency: "unbounded" }
  )
  return { l4, l4Again, l5 }
})
```

| Constructor | Use for |
| --- | --- |
| `findById` | First row per id, matched by `ResultId`; missing ids fail with `NoSuchElementError`. Equal ids share a result within the batch. |
| `grouped` | A non-empty array per `RequestGroupKey`, matched by `ResultGroupKey`. A missing group fails with `NoSuchElementError`, not `[]`. |
| `ordered` | One row per encoded request in input order. Mismatched counts raise `ResultLengthMismatch`; same count but wrong order silently misroutes rows. An unordered `IN` query is not enough. |
| `SqlResolver.void` | Batched side-effect writes with no decoded result. |

> **Tip:** The batch key accounts for the contextual client's transaction and the innermost active transaction, not arbitrary application services. Execution and result decoding use the first entry's context. Include tenant identity in the lookup and query, or isolate resolvers per tenant; do not rely on each caller's ambient tenant being read separately. A bad returned row can fail the entire batch.

**Reach for it when** you'd otherwise fire a query per item in a loop or per field in a GraphQL/RPC resolver.

Official guide: [Batching](https://effect.website/docs/v4/batching) (that guide covers `Effect.forEach`-driven batching; `Effect.forEach` has no `batching` option here — requests batch when they are issued concurrently against the same resolver). The request/resolver model itself is covered in [Caching & Batching](../operations/caching-batching#requestresolver).

## SqlStream

`effect/sql/SqlStream` — unstable

`SqlStream.asyncPauseResume` adapts a pausable driver source to a `Stream`. It registers `single`/`array`/`fail`/`end` callbacks. When an offer finds the buffer full (default size `128`), it calls `onPause`, then `onResume` after that offer completes. Backpressure depends on the source honoring those hooks. A `.stream` property alone does not imply incremental reads: PGlite buffers the query, and unsupported drivers can defect on consumption.

```ts
import { Effect, Stream } from "effect"
import { SqlClient } from "effect/sql"

// You almost always interact with it via `.stream` on a statement:
const streamAllEmployees = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  return yield* sql`select id from employees order by id`.stream.pipe(Stream.runCount)
})
```

**Reach for it when** writing a driver, or building a custom adapter from a row-emitting source into a `Stream`. For everyday large reads, use `statement.stream`.

## SqlError

`effect/sql/SqlError` — unstable

Statements and connection acquisition expose `SqlError` for database failures. Its `reason` classifies the driver cause; the outer error delegates `message`, `cause` and `isRetryable` to that reason. Transactions also retain the body's error type; schema helpers and migrations add their own errors. `isRetryable` describes the failure, **not whether replaying your operation is safe**.

```ts
import { Effect, Schedule, Schema } from "effect"
import { SqlClient, SqlError } from "effect/sql"

class GrantAlreadyExists extends Schema.TaggedError<GrantAlreadyExists>()("GrantAlreadyExists", {
  employeeId: Schema.Int
}) {}

// One grant per employee and status: `unique (employee_id, status)`, which PostgreSQL
// names equity_grants_employee_id_status_key.
const grantEquity = Effect.fn("grantEquity")(
  function*(employeeId: number, shares: number, grantDate: string) {
    const sql = yield* SqlClient.SqlClient
    return yield* sql`insert into equity_grants ${
      sql.insert({ employee_id: employeeId, shares, grant_date: grantDate, status: "active" })
    }`.pipe(
      // Standalone PostgreSQL write. Inside a larger transaction move retry to its outer boundary.
      Effect.retry({
        while: (e: SqlError.SqlError) => e.reason._tag === "DeadlockError" || e.reason._tag === "SerializationError",
        times: 3,
        schedule: Schedule.exponential("10 millis")
      }),
      // Translate the ONE constraint that means "already granted". Every other reason,
      // including a unique violation on a different index, stays a SqlError.
      Effect.catchTag("SqlError", (e): Effect.Effect<never, SqlError.SqlError | GrantAlreadyExists> =>
        e.reason._tag === "UniqueViolation" && e.reason.constraint === "equity_grants_employee_id_status_key"
          ? Effect.fail(new GrantAlreadyExists({ employeeId }))
          : Effect.fail(e))
    )
  }
)
```

Reasons marked retryable: `ConnectionError`, `DeadlockError`, `SerializationError`, `LockTimeoutError`, `StatementTimeoutError`. Not retryable: `AuthenticationError`, `AuthorizationError`, `SqlSyntaxError`, `UniqueViolation` (carries the violated `constraint`), `ConstraintError`, `UnknownError`. Guards `isSqlError` / `isSqlErrorReason` and the SQLite classifier `classifySqliteError` are included. `ResultLengthMismatch` lives here too (raised by `SqlResolver.ordered`).

**Match the constraint, not just the tag.** A primary-key collision is a `UniqueViolation` too. Verify the reported constraint on your driver: SQLite can supply a column description or `"unknown"` rather than a named index. A unique index prevents two active grants, but cannot tell you whether a reconnect found your own committed attempt or a competitor's grant. To replay a request safely, persist a unique operation id, the request or its fingerprint, and its outcome together. Check all three before returning the previous success.

### Normalizing errors at a repository boundary

**Map the typed channel into one stable storage error and leave defects alone.** `EmployeeRepository` owns request encoding, statement execution and row decoding. Map failures around the whole `SqlSchema` call so callers need not guess which stage failed.

```ts
import { Context, Data, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import type { SqlError } from "effect/sql"

class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int,
  name: Schema.String,
  email: Schema.String
}) {}

// One stable storage error. `cause` stays typed, so a caller that needs a domain
// decision can still look at `cause.reason` (for example a specific UniqueViolation).
class RepositoryError extends Data.TaggedError("RepositoryError")<{
  readonly operation: string
  readonly cause: SqlError.SqlError | Schema.SchemaError
}> {}

// mapError touches the typed channel only: a defect stays a defect, interruption stays interruption.
const owned = (operation: string) =>
<A, R>(self: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, R>) =>
  Effect.mapError(self, (cause) => new RepositoryError({ operation, cause }))

class EmployeeRepository extends Context.Service<EmployeeRepository, {
  readonly findById: (id: number) => Effect.Effect<Option.Option<Employee>, RepositoryError>
  readonly create: (employee: Employee) => Effect.Effect<void, RepositoryError>
}>()("app/EmployeeRepository") {
  static readonly layer = Layer.effect(
    EmployeeRepository,
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient // received once, never opened per method

      const selectById = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Employee,
        execute: (id) => sql`select id, name, email from employees where id = ${id}`
      })
      const insert = SqlSchema.void({
        Request: Employee,
        execute: (employee) => sql`insert into employees ${sql.insert(employee)}`
      })

      return EmployeeRepository.of({
        findById: (id) => selectById(id).pipe(owned("EmployeeRepository.findById")),
        create: (employee) => insert(employee).pipe(owned("EmployeeRepository.create"))
      })
    })
  )
}
```

| Choice | Effect on callers | Use when |
| --- | --- | --- |
| `Effect.mapError` into one tagged error (`operation` + typed `cause`) | One storage failure to handle; defects and interruption untouched | The default for a service that can degrade, retry, or report storage trouble. |
| `Effect.orDie` at the repository | No storage error in the signature; every fault becomes a defect | The failure is genuinely outside the contract — small tools, or a transport that only ever answers 500. You give up `isRetryable` and constraint-based decisions. |
| `Effect.catchCause` to build the error | **Avoid.** It also captures defects, so a programming bug is reported as a routine storage failure | — |
| Leaking `SqlError` / `SchemaError` through the service API | Every caller couples to the SQL stack | Inside the SQL implementation only. |

Anti-patterns: opening connections inside methods, returning undecoded rows, and translating absence into an error the operation never defined. The transport maps `RepositoryError` to a declared endpoint error — see [HttpApi](./http-api); the [outbox recipe](../recipes/transactional-write-with-outbox) uses this exact shape across two repositories.

**Reach for it when** you handle database failures deliberately — retrying deadlocks, mapping unique violations, or surfacing typed causes upstream.

## SqlConnection

`effect/sql/SqlConnection` — unstable

The low-level, driver-facing contract under `SqlClient`. A `Connection` executes already-compiled SQL with positional params and can return transformed rows, raw results, a stream, value arrays, or unprepared results. It also defines the `Acquirer` (a scoped effect that checks a connection out of the pool) and the generic `Row` shape. `SqlClient` is the ergonomic front end; `Connection` is the raw executor a driver implements. Touch it directly only when using `sql.reserve` to pin a connection for an operation outside the statement abstraction.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

const headcount = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  // sql.reserve is scoped: the connection returns to the pool when the scope closes
  const conn = yield* sql.reserve
  const values = yield* conn.executeValues("select count(*) from employees", [])
  return values // e.g. [[1234n]] on native PostgreSQL (count returns int8)
}).pipe(Effect.scoped)
```

`reserve` is not a way to retrieve the current transaction. On native PostgreSQL it requests a separate checkout; on PGlite it can wait for the very permit the surrounding transaction holds. Use the client's tagged statements to join the transaction. The optional `SqlConnection.Borrower` is for a driver that can lend a connection just for one operation; scoped acquisitions still serve streams, transactions and reservations.

Driver authors: a `Connection` may implement the optional `executeBatch(statements)`, which receives compiled `[sql, params]` pairs and returns untransformed rows per statement, ideally in one round trip; without it, `sql.batch` runs `execute` once per statement on the same connection. `SqlClient.make` requires a `driver` name (`"pg"`, `"sqlite-node"`, …, exposed as `sql.driver`), and hand-written `SqlClient` implementations must provide that field. With the unstable `SqlClient.makeWithTransaction`, `acquireConnection` receives the interruption mask's `restore` and returns a scoped connection effect instead of a `[scope, connection]` tuple, and `begin` receives the `BeginTransaction` statement as its second argument; `SqlClient.make` also accepts a `begin` option for databases that need more than one statement to start a transaction. A driver whose acquirer or extra methods read its transaction service directly should pass the stored `[connection, depth]` tuple through `SqlClient.activeTransactionConnection(transaction)` immediately before using the connection: it fails with a `SqlError` once that transaction or an enclosing one has ended. Declare the driver's own service interface with `extends SqlClient.Base` (the client operations without the generic `SqlClient` type id), and tag it as `Context.Service<MyClient, MyClient & SqlClient.SqlClient>` so a yielded driver client is still usable wherever a `SqlClient` is expected — the pattern every shipped driver follows (see the [migration note](#the-driver-packages) below).

**Reach for it when** implementing a new driver, or needing a pinned raw connection for operations the statement API does not model.

## Migrator

`effect/sql/Migrator` — unstable

The migrator records applied ids in `effect_sql_migrations` by default. It rejects duplicate ids in the loader and runs only migrations **above the highest recorded id**. It does not fill gaps or compare checksums. Built-in loaders sort by id. A migration file such as `0003_create_equity_grants.ts` exports an `Effect` using `SqlClient` as its default.

```ts
// migrations/0003_create_equity_grants.ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    create table equity_grants (
      id serial primary key,
      employee_id integer not null references employees (id),
      shares bigint not null,
      strike_price numeric(12, 4),
      grant_date date not null,
      status text not null default 'active',
      created_at timestamptz not null default now(),
      unique (employee_id, status)
    )
  `
})
```

```ts
// Wire migrations into your layer graph (pg shown). They run before the app boots.
import { Layer } from "effect"
import { NodeServices } from "@effect/platform-node"
import { PgClient, PgMigrator } from "@effect/sql-pg"
import * as MigratorFileSystem from "effect/sql/MigratorFileSystem"

const SqlLive = PgClient.layer({ database: "comp", username: "comp" })

const MigratorLive = PgMigrator.layer({
  // MigratorFileSystem is part of the unstable effect/sql module.
  loader: MigratorFileSystem.fromFileSystem("migrations"),
  schemaDirectory: "migrations" // optional: dump schema via pg_dump after success
}).pipe(
  Layer.provideMerge(SqlLive), // provide MigratorLive to the services that need the migrated client
  Layer.provide(NodeServices.layer) // FileSystem + Path for the loader / dump
)
```

Loaders: `fromFileSystem(dir)` lives in `effect/sql/MigratorFileSystem` (also re-exported by every driver migrator, such as `PgMigrator.fromFileSystem`, except `@effect/sql-sqlite-react-native`) and imports numbered `.js`/`.ts`/`.mjs`/`.mts` files, requires both `FileSystem` and a host-aware `Path`, and converts absolute paths to file URLs for Windows-safe ESM loading. Aggregate host layers satisfy both requirements—do not pair it with core's POSIX-only `Path.layer` on Windows. `fromGlob(importMap)` is the bundler-friendly route; `fromRecord` / `fromBabelGlob` cover in-code or transpiled setups. `MigrationError` carries a `kind` of `BadState | ImportError | Failed | Duplicates | Locked`, and every kind except `Locked` is a typed failure: a migration whose own effect fails is wrapped as `kind: "Failed"` with the original error as `cause`, so `Effect.catchTag("MigrationError", ...)` and retries see it. `Locked` is handled internally and turns the run into a no-op that returns an empty list. ClickHouse has no transactions, so `ClickhouseMigrator` runs each migration on its own and records it only after it succeeds; it creates and writes the migrations table as ClickHouse *commands*. Driver authors with the same need pass `Migrator.make({ transformWrites })`, which wraps only the migrations-table creation and inserts (default `identity`).

**Migration:** `Migrator.fromFileSystem` and the `effect/sql` barrel's `fromFileSystem` were removed so React Native's Metro bundler can import `effect/sql`; import it from `effect/sql/MigratorFileSystem` or from the driver's migrator module.

Each run, including one with nothing pending, is wrapped in a `Migrator.run` span carrying the migrations table name as `effect.sql.migrator.table`. A migration with id `0` (such as `0000_init`) runs on a fresh database like any other.

> **Tip:** The migrator ensures the history table exists, then wraps the pending batch in **one** `sql.withTransaction` (except ClickHouse). PostgreSQL takes an `ACCESS EXCLUSIVE` lock on that table before reading the latest id. Transactional runs insert **all pending ids before running the migrations**. A `ConstraintError` or `UniqueViolation` on that insert becomes `Locked` and returns `[]`; other SQL errors propagate. An empty result is not proof of schema readiness. Schema dumps run only after a non-empty successful batch; a dump failure is logged, not a migration failure.

### Operating migrations

**Migrations are production code: append-only, tested from real snapshots, and compatible with the release that is still running.**

PostgreSQL migrations-table discovery uses `to_regclass` without intentionally failing a statement, so discovery does not poison an enclosing transaction. It quotes the configured table identifier consistently, and rechecks existence if another runner wins the initial table-creation race. This does not make arbitrary migration effects idempotent: keep the ordered ledger and database transaction as the authority.

| Rule | Reason |
| --- | --- |
| **Never edit an applied migration, and only ever add higher ids.** | The migrator applies files whose id is greater than the **latest recorded id** and compares nothing else: an edited file is silently skipped wherever it already ran, and a lower-numbered migration merged late from another branch never runs at all. |
| **Check DDL transaction semantics.** | On PostgreSQL a failing migration rolls back the pending batch, history rows included. MySQL can implicitly commit around DDL, leaving ids recorded even for work not yet run. Inspect the schema and ledger together after failure. |
| **Expand → migrate → contract across releases.** | During a rolling deploy old and new binaries share one schema, so additive changes ship first and destructive ones a release later. |
| **Keep long backfills out of startup.** | `Migrator.layer` runs during Layer construction, inside the migration transaction (and, on PostgreSQL, under the migrations-table lock); a long backfill blocks every replica's boot. Make backfills bounded, observable, restartable jobs. |
| **Decide who migrates.** | A dedicated job keeps DDL privileges out of the runtime role. Serialize runners on ClickHouse: a crash after applying a migration but before recording it can cause a replay. Verify recovery on the real database. |
| **Recover forward.** | Ship a fixing migration and rely on restore-tested backups; a down migration is not a backup. |
| **Test the schema, not the ledger.** | Run migrations from empty *and* from a representative prior snapshot; assert constraints, indexes, defaults, and backfilled values — not merely rows in `effect_sql_migrations`. |

**Reach for it when** you need reproducible, ordered schema evolution checked into the repo and applied automatically on deploy.

## MigratorFileSystem

`effect/sql/MigratorFileSystem` — unstable

The directory loader for [Migrator](#migrator), kept out of `effect/sql/Migrator` and the `effect/sql` barrel because its dynamic `import()` breaks React Native's Metro bundler. `MigratorFileSystem.fromFileSystem(directory)` returns a `Loader<FileSystem | Path>` that imports `<id>_<name>` `.js`/`.ts`/`.mjs`/`.mts` files sorted by id. Import it by its subpath (`effect/sql/MigratorFileSystem`) or through a driver's migrator (`PgMigrator.fromFileSystem`, `SqliteMigrator.fromFileSystem`, …); `@effect/sql-sqlite-react-native` deliberately does not re-export it, so bundle migrations there with `Migrator.fromRecord` or `fromGlob`.

## SqlModel

`effect/sql/SqlModel` — unstable

Define a table's shape once as a `Model` schema and derive a typed CRUD repository — `insert`, `insertVoid`, `update`, `updateVoid`, `findById`, `delete` — automatically. A `Model.Class` is a family of *variants* built on VariantSchema: the same definition yields a select schema, an `insert` schema (db-generated columns dropped), an `update` schema, and JSON-API variants (`json`, `jsonCreate`, `jsonUpdate`). `SqlModel.makeRepository` reads those variants to type each operation correctly. Insert/update inputs are encoded with the model's input variants, returned rows decoded with the full model, and dialect quirks (pg `RETURNING`, mysql `LAST_INSERT_ID`, SQL Server's `OUTPUT` for updates) are handled automatically.

```ts
import { Effect, Schema } from "effect"
import { Model } from "effect/schema"
import { SqlModel } from "effect/sql"

const EmployeeId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("EmployeeId"))

// Model and SqlModel are part of the unstable effect/schema and effect/sql modules.
// One definition -> select / insert / update / json variants
class Employee extends Model.Class<Employee>("Employee")({
  // A repository needs its id in select + update, but not insert.
  id: EmployeeId.pipe(Model.FieldExcept(["insert"])),
  name: Schema.String,
  level: Schema.String,
  departmentId: Schema.Int.check(Schema.isGreaterThan(0)),
  baseSalary: Schema.Finite,
  createdAt: Model.DateTimeInsertFromDate,    // set on insert
  updatedAt: Model.DateTimeUpdateFromDate     // bumped on update
}) {}

// Derive a repository bound to the SqlClient in context
const makeEmployees = SqlModel.makeRepository(Employee, {
  tableName: "employees",
  spanPrefix: "Employees",
  idColumn: "id"
})

const program = Effect.gen(function*() {
  const employees = yield* makeEmployees

  // insert takes the insert variant (no id/createdAt to supply), returns a full Employee
  const created = yield* employees.insert(Employee.insert.make({
    name: "Ada Lovelace",
    level: "L5",
    departmentId: 7,
    baseSalary: 195_000
  }))

  const found = yield* employees.findById(created.id) // Effect<Employee, NoSuchElementError | ...>
  yield* employees.delete(created.id)
  return found
})
```

The example assumes matching column names (or driver name transforms) and `Date`-valued timestamps. `idColumn` must be present in **select and update**. `Model.GeneratedByDb` omits update too, so use `FieldExcept(["insert"])` as above or `Model.Field` for an explicit set of variants.

`findById` exposes `NoSuchElementError`. In contrast, `insert` and `update` treat an absent returned row as a **defect**, and `updateVoid` and `delete` do not verify a match. For a normal “employee no longer exists” update, write a `SqlSchema.findOneOption` query. With `softDeleteColumn`, generated deletes set `CURRENT_TIMESTAMP` and lookups and updates filter for `is null`; this does not change your own SQL.

`SqlModel.makeResolvers` returns `RequestResolver`s (`insert`, `insertVoid`, `findById`, `delete`) so model lookups participate in request batching. It is scoped (`SqlClient | Scope`), and requests made through the `insert` resolver also require the model's decoding services, because it decodes the returned row; use `insertVoid` when you do not need the row back.

**Reach for it when** a schema model maps cleanly to a table and you want standard CRUD without re-typing insert/update/select shapes — drop to a raw `sql` tagged template for anything bespoke.

## Operating SQL in production

### Pools, reservations, and streaming

- **Size pools from the database-wide budget, not per service.** Replicas × `maxConnections`, plus migration jobs, listeners, long streams, and an admin reserve, must fit under the server's connection limit. A bigger pool is not backpressure — bound application admission instead (see [Semaphore](../concurrency/concurrency-coordination#semaphore)).
- **Know what *holds* a connection.** A transaction, a `.stream`, `sql.reserve`, and a `listen` subscription keep one for their whole lifetime; an ordinary statement borrows one briefly. With `@effect/sql-pg`'s `multiplex`, plain statements share connections, but transactions, streams, and listeners still reserve one each.
- **Result streaming is driver-dependent.** The native PostgreSQL client streams incrementally on a pinned session and requests cancellation when the stream is abandoned; PGlite's `.stream` runs the query to completion and then emits the rows. On MSSQL and libSQL consuming `.stream` dies with `executeStream not implemented`. Keep buffers bounded and prefer keyset pagination over a stream that would hold a connection for hours.
- **Interruption expresses cancellation intent; the driver decides what reaches the server.** `@effect/sql-pg` sends a PostgreSQL `CancelRequest` for an interrupted statement, except on an unpinned multiplexed connection, where cancelling could hit another fiber's query. `@effect/sql-mysql2` stops an interrupted statement or stream with `KILL QUERY` sent over a separate one-off connection, keeps the pool connection until the statement has settled (destroying it if the kill and the statement have not settled within five seconds), and makes statements that share one transaction or reserved connection run one at a time, so a kill reaches only the interrupted statement; an interrupted wait for a connection in `sql.reserve` or `withTransaction` returns at once. On PostgreSQL, a connection whose cancellation the server never confirms rejects every queued and later query with a `ConnectionError` before writing to the socket — including queries on a `PgPool.get` checkout you are still holding — so a late cancel cannot hit an unrelated statement; the pool replaces it. For other drivers, verify whether server-side work is cancelled or merely abandoned.
- **Watch the pool, and bound the wait.** `PgClient.poolStats` (and `PgPool.stats`) sample `{ idle, used, acquiring, pending, min, max }` for exporting pool metrics, where `acquiring` counts connections being opened right now and `pending` counts borrowers waiting; a single-session client from `makeClient` always reports one used connection. A retired session keeps its `maxConnections` slot until its socket has closed, and zero occupancy does not prove that sockets have finished closing. `acquireTimeout` on `PgClient` / `PgPool` fails a borrower with a `ConnectionError` reason when the pool stays exhausted, `connectRetrySchedule` (a `Schedule<unknown, SqlError>`) retries a checkout whose connection attempt failed with a retryable reason — a socket error, `connectTimeout`, SQLSTATE class `08` — never an authentication failure, and never a statement or transaction body; bound it, or set `acquireTimeout`, which also bounds the retries, because an unreachable server is retried for as long as the schedule allows. `onAcquire` runs an effect in the borrowing fiber after each checkout (per checkout, not per socket); its requirements become requirements of the client layer.
- **Give readiness probes a short deadline and their own headroom.** A probe that queues behind a saturated pool turns overload into a restart loop. Keep liveness independent of the database.

### Logging and telemetry safety

With tracing enabled, `@effect/sql-pg` records every connection attempt as a `sql.connect` client span, with `error.type` on non-interrupt failures and `db.response.status_code` when the server sent a SQLSTATE. Pool attempts are root spans (they run on the pool's fiber); under `Statement.SpanPropagationEnabled`, the statement that waited gets a `db.connect` child span linked to the attempt.

Never log connection strings, full parameter lists, or personal row values. Name operations with low-cardinality, allow-listed span names (`Effect.fn("Employees.findById")`) rather than interpolated text, and remember that `db.query.text` is exported with every statement span.

### Verification levels

| Test | Replace | Proves | Does not prove |
| --- | --- | --- | --- |
| Use case | The **domain repository** Layer (not a partial fake `SqlClient`) | Domain rules, error mapping, orchestration | Any SQL, any atomicity — an identity `withTransaction` fake commits nothing and rolls back nothing |
| Repository contract suite | Nothing: a real database after real migrations, per supported driver | Decoding, cardinality, constraints, rollback, savepoints, date / integer / JSON / null behavior | Behavior of a *different* engine — SQLite does not prove PostgreSQL |
| Application graph | Only external systems | Layer wiring, pool sharing, startup order | Production load, contention |

Mandatory contract cases: valid and malformed rows; zero / one / many cardinality; the specific constraint each domain conflict maps from; rollback across **two repositories sharing one client**; savepoints; contention and transient-error classification; timeout and interruption; pool exhaustion; stream cleanup. In-process PGlite gives a genuine PostgreSQL dialect for the fast lane; pin the container image for the real-server lane, isolate a database per test worker, and keep logs on failure. An in-memory SQLite database may be per connection, which breaks pool assumptions.

## The driver packages

Each driver is a thin satellite package contributing a `Layer` producing `SqlClient` wired to a real connection and the correct dialect compiler. All expose `layer(config)` and `layerConfig(Config.Wrap<...>)`, and most ship a matching `*Migrator`. Each layer provides **both** the driver's own service (`PgClient.PgClient`, `MysqlClient.MysqlClient`, …) and the generic `SqlClient.SqlClient`; yielding the driver service gives a value that is also a `SqlClient`, so it can be passed to code written against the generic client.

> **Migration:** driver client interfaces (`PgClient`, `PgliteClient`, `MysqlClient`, `MssqlClient`, `SqliteClient`, `LibsqlClient`, `D1Client`, `ClickhouseClient`) extend `SqlClient.Base` instead of `SqlClient.SqlClient`, so a driver requirement is no longer a subtype of the generic one. Previously, providing only a generic `SqlClient` layer silently removed a requirement such as `PgClient` from an effect's type, and the program failed at runtime with `Service not found`; now that requirement stays visible until the driver layer is provided. Code that chooses between driver layers at runtime may need an explicit `Layer.Layer<SqlClient.SqlClient, E>` annotation, because the two layers' output types no longer unify on their own.

```ts
import { PgClient } from "@effect/sql-pg"
import { PgliteClient } from "@effect/sql-pglite"
import type { Layer } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

declare const useEmbedded: boolean

// Pick a driver at startup; downstream code only asks for the generic SqlClient.
export const Database: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> = useEmbedded
  ? PgliteClient.layer()
  : PgClient.layer({ database: "comp", username: "comp_api" })
```

- **pkg @effect/sql-pg** — PostgreSQL through Effect's **native wire-protocol client** (no `pg`, `pg-pool`, or `pg-types` dependency). Dialect `pg` with `$1` placeholders and `RETURNING`. The native stack handles connection setup, binary codecs, named prepared statements, optional pipelining (`multiplex`), streaming, cancellation, and notifications. `PgClient.layer` / `layerConfig` build a layer; `PgClient.make(PgPoolConfig)` builds a pool and `PgClient.makeClient(PgClientConfig)` a single connection. `PgMigrator` shells out to `pg_dump` for schema dumps. Result decoding, JSON parameters, statement limits, prepared statements, and `listen()` are covered in [Native client behavior: codecs, JSON, and LISTEN](#native-client-behavior-codecs-json-and-listen). Session defaults, TLS mode, and rotating passwords are configured per physical connection ([Session settings at connect time](#session-settings-at-connect-time)). Span names and the `db.namespace`, `server.address`, and `server.port` attributes follow the resolved connection — a `url` included — and `db.namespace` falls back to the user name, as PostgreSQL does, when no database is configured. If the server ends the session mid-transaction, `withTransaction` fails with a typed `SqlError` rather than a defect.

- **pkg @effect/sql-mysql2** — MySQL / MariaDB via `mysql2`. `?` placeholders; `SqlModel` reselects after insert by `LAST_INSERT_ID()` and after update by the supplied id. Set `disablePreparedStatements: true` to use the text protocol globally, for example behind a proxy without `COM_STMT_PREPARE`. Ordinary statements outside transactions check out a pool connection so an interruption can use `KILL QUERY` (see [Pools, reservations, and streaming](#pools-reservations-and-streaming)); a `SET TRANSACTION …` `BeginTransaction` runs just before `BEGIN`.

- **pkg @effect/sql-mssql** — Microsoft SQL Server (Azure SQL). The `mssql` dialect has its own identifier quoting and migrations table DDL. Tedious fails a request whose first response packet takes longer than 15 seconds; set `requestTimeout` to change that, or to a zero or infinite duration to disable it. For a typed parameter use `MssqlClient`'s `param(type, value, options?)`. Import `{ MssqlTypes }` from `@effect/sql-mssql` for Tedious's `TYPES` values. For stored procedures use `call(Procedure.compile(...))`; `Procedure.make`, `param`, `outputParam`, and `withRows` track inputs, outputs, and row types. TLS encryption and certificate validation are enabled by default. Keep both enabled for production connections.

- **pkg @effect/sql-sqlite-node** — SQLite through Node's built-in `node:sqlite` module (requires Node 22.16+). File-based and synchronous; ideal for tests, CLIs, and local-first apps. The extended client exposes `backup(destination)` with page-count metadata and `loadExtension(path)`; streaming queries and `updateValues` are unsupported. Its default five-second busy timeout and immediate transactions serialize competing writers and can block the event loop while SQLite is busy, so tune them for latency-sensitive applications. A transaction left open by a failed `COMMIT` — a deferred foreign key violation, for example — is rolled back so the connection can be reused.

- **pkg @effect/sql-sqlite-bun** — SQLite using Bun's built-in `bun:sqlite`. `file:` SQLite URI filenames open correctly on Linux, including the `readonly` and `create` options. Streaming queries are not implemented. As with `@effect/sql-sqlite-node`, a transaction left open by a failed `COMMIT` is rolled back so the connection can be reused. On both Bun and Node, `Effect.provideService(query, SqlClient.SafeIntegers, true)` requests `bigint` for SQLite integer reads (default `false`); match the row schema to that choice.

- **pkg @effect/sql-sqlite-wasm** — SQLite compiled to WebAssembly via `@effect/wa-sqlite`. Use the in-memory client in the current runtime for streaming rows. For persistent browser storage, run `OpfsWorker.run({ port, dbName })` from `@effect/sql-sqlite-wasm/OpfsWorker` in a worker and connect the client to its port. The worker uses the origin private file system (OPFS) and cannot stream query rows. Neither client supports `updateValues`.

- **pkg @effect/sql-d1** — Cloudflare D1, the edge SQLite service. Bind a D1 database and query it with the same `sql` tagged-template API from a Worker. Its `D1Client.batch(statements)` sends a fixed tuple as one atomic D1 batch — executed directly on the binding, so it cannot join a `SqlClient` transaction — and returns typed results in statement order. Transactions, streaming queries, and `updateValues` are not supported by this driver, and a statement D1 refuses to prepare fails with a typed `SqlError`, including on `.raw` and `.unprepared`.

- **pkg @effect/sql-sqlite-react-native** — SQLite on React Native via `@op-engineering/op-sqlite`. Uses the driver's synchronous query API by default; `AsyncQuery` / `withAsyncQuery` switch a scoped effect to the asynchronous API. Streaming queries and `updateValues` are not supported by this driver.

- **pkg @effect/sql-sqlite-do** — SQLite backed by a Cloudflare Durable Object. Pass `ctx.storage` as `storage` for `withTransaction`; a SQL handle alone does not enable transactions. Nested calls support independent rollback. A native commit failure surfaces as `SqlError`. Storage-backed transactions disable automatic scheduler yields and do not support explicit asynchronous work. `updateValues` is unsupported.

- **pkg @effect/sql-clickhouse** — ClickHouse for analytics/OLAP. `clickhouse` dialect tuned for columnar, append-heavy workloads: its compiler reports the `clickhouse` dialect, so `sql.onDialect` / `onDialectOrElse` fragments pick the ClickHouse branch, and connection validation uses ClickHouse's `ping()` endpoint, with failed health checks as `SqlError`. The client pings once when it is built; set `disableInitialPing: true` to build it without contacting ClickHouse and handle connection failures per statement. `ClickhouseClient.insertQuery` accepts a `columns` option — an array (`["a", "b"]`) to insert into a subset of columns, or `{ except: ["a"] }` for all columns except the listed ones.

- **pkg @effect/sql-libsql** — libSQL / Turso — SQLite-compatible with remote HTTP/edge protocol and embedded replicas. Each client exposes its active transaction through its `transactionService` tag. On remote (`http` and `ws`) clients, independent statements and transactions run concurrently up to the SDK's `concurrency` limit, so concurrent write transactions contend on the server's write lock rather than queueing in the client; local-file, `:memory:`, and embedded-replica clients still run one statement or transaction at a time.

- **pkg @effect/sql-pglite** — PostgreSQL compiled to WASM, in-process or in the browser. `PgliteClient.layer()` owns and closes the instance it creates; with `{ liveClient }` the caller owns it. One permit serializes statements, streams and transactions. Do not call `notify`, `dumpDataDir(compression?)` or `refreshArrayTypes` inside a transaction: they also need that permit. `listen(channel)` yields a scoped `Queue.Dequeue<string>` of payloads, not the native client's notification objects. Use `dumpDataDir` for snapshots and `refreshArrayTypes` after adding array types.

### Session settings at connect time

**Put per-session defaults in the connection config, not in a `SET` statement.** A `SET` issued through `sql` changes one pooled connection and disappears when the pool replaces it. `PgClient.layer` (and `PgConnection.make` / `PgPool.make`) send session defaults in the startup packet of **every physical connection**: the first one, each connection the pool adds, and each replacement after `idleTimeout`, `connectionTTL`, or a failure. `RESET ALL` returns a session to these defaults.

The pool also recovers failed connections on its own: a background acquisition that fails is retried while a caller is still waiting to borrow one, and a connection that reports a fatal session error is replaced before the next borrow rather than handed out broken. A statement interrupted mid-flight whose `CancelRequest` is never confirmed by the server retires that session instead of returning it to the pool. Named prepared statements are namespaced per connection, so two connections never collide on the same statement name. If PostgreSQL answers a `COMMIT` with `ROLLBACK` after a caught statement error, the transaction fails instead of reporting a false commit. Closing a connection sends `Terminate` and destroys the socket once that message has flushed (or after one second), without waiting for the peer's FIN, so a half-open proxy cannot pin released sockets.

| Field | Shape | Behavior |
| --- | --- | --- |
| `startupParameters` | `Record<string, string>` of PostgreSQL settings | Names are lowercased. `user`, `database`, `replication`, and `options` are reserved (use `username`, `database`, and `startupOptions`). `client_encoding` accepts only `UTF8` / `UTF-8`. PostgreSQL validates every other name and value when the connection opens. |
| `startupOptions` | one opaque string, sent as the packet's `options` field, e.g. `"-c lock_timeout=2000"` | Overrides the URL's `?options=` query parameter, even when the explicit value is empty. It is forwarded without parsing, so do not set the same setting here and in `startupParameters`. |
| `applicationName` | `string` | The startup `application_name` is the first of: `applicationName`, `startupParameters.application_name`, the URL's `application_name`, `"@effect/sql-pg"`. It is never read out of `startupOptions`. |
| `password` | `Redacted` or `Effect<Redacted>` with no error and no requirements | An Effect runs for **each connection attempt** and for each `PgMigrator` schema dump, which suits short-lived cloud IAM tokens. Handle its failures inside the Effect; `Effect.orDie` turns them into defects, not retryable `SqlError`s. |

```ts
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"

// Mints a short-lived database token (for example from a cloud IAM signer).
declare const signDatabaseToken: Effect.Effect<string>

export const CompDatabase = PgClient.layer({
  url: Redacted.make("postgres://comp_api@db.internal:5432/comp?sslmode=require"),
  password: Effect.map(signDatabaseToken, (token) => Redacted.make(token)), // fresh per connection
  applicationName: "comp-api", // shows up in pg_stat_activity next to each payroll query
  startupParameters: {
    TimeZone: "UTC", // `Date` parameters written to `timestamp` columns keep their UTC fields
    statement_timeout: "30s", // a runaway comp-band report cannot hold a connection forever
    search_path: "comp, public"
  },
  startupOptions: "-c lock_timeout=2000" // opaque; wins over a URL `options` parameter
})
```

**Configuration validation and connectivity are separate.** `PgClient.layer` rejects empty names, NUL bytes, reserved names and non-UTF-8 `client_encoding` **during Layer construction**, even without a query. The `SqlError` has a `ConnectionError` reason with `isRetryable: true`, but rebuilding the same invalid config will not help. By default the pool opens connections on demand: a successful build does not prove that the server accepts your settings. Execute a bounded readiness query.

TLS follows the URL's `sslmode` unless `ssl` is set explicitly. `sslmode=prefer` and `sslmode=allow` both try TLS first and fall back to plaintext only when the server declines the `SSLRequest`; handshake and certificate failures stay fatal. An attacker on the path can make the server appear to decline, so production connections should use `sslmode=require` or `ssl: true`.

`keepAlive: Duration.Input` enables native TCP keepalive after the configured idle duration (whole-second precision, minimum one second); omission leaves it disabled. Unix sockets and custom streams are unaffected. It is **not** a query/write deadline: bound application operations with `Effect.timeout` as well.

### Native client behavior: codecs, JSON, and LISTEN

`@effect/sql-pg` speaks the PostgreSQL wire protocol itself — there is no `pg`, `pg-pool`, or `pg-types` dependency. That native stack decides what comes back from a query and what the server will accept as a parameter.

**Result decoding (binary codecs).** Start the row schema from the driver's values, not the SQL column names:

| PostgreSQL | Default result | Boundary decision |
| --- | --- | --- |
| `int8` (including `count(*)`), `numeric` | `bigint`, decimal string respectively | Preserve precision; a `bigint` needs encoding before JSON serialization. |
| `date`, `timestamp` / `timestamptz` | Date string, `Date` at millisecond precision respectively | Timestamp infinities and out-of-range values produce invalid dates. `Schema.Date` rejects them. Map sentinels in SQL before decoding with `Schema.DateTimeUtcFromDate` or a model date field. |
| `json` / `jsonb`, `bytea` | Parsed JSON, `Uint8Array` respectively | Validate JSON structure directly; use `Schema.fromJsonString` for JSON stored as **text** instead. |
| `oid`, `regclass`, `inet`, `cidr` | Numeric OIDs for the first two, formatted strings for the address types | Cast `regclass` to `text` for a readable name. |

For an unknown type OID the driver tries UTF-8. A scalar enum gives its label (use `Schema.Literals`); binary layouts such as enum arrays often contain NUL or invalid UTF-8. The query fails with `SqlError` wrapping a `PgTypes.CodecError` in `reason.cause`, not a `SchemaError`. This field error includes column and type metadata and need not close the connection or its listeners. A binary layout that passes the text checks can still produce garbage. Register a codec (below) or cast to `text` explicitly.

**Parameters.** PostgreSQL infers the type of a plain string or string array (including null elements) from the statement. `where id = ANY(${ids})` works against a `uuid` column. Where there is no type context, as in `unnest(${ids})`, add a cast such as `${ids}::text[]`.

- Arrays of numbers, `bigint`s, `Date`s or booleans bind with their element type. Nested arrays and incompatible mixtures fail during encoding (`SqlError` wrapping `PgTypes.CodecError`). Safe integers beyond the `int4` range bind as `int8`.
- A decoded `interval` (`{ months, days, microseconds }`) binds back as an interval. Ordinary objects are not inferred as JSON. Use `pg.json(value)` from `const pg = yield* PgClient.PgClient`, not the generic `SqlClient` service.
- `PgTypes.timestamp(value)` and `PgTypes.timestamptz(value)` accept a `Date` or epoch milliseconds; invalid dates fail. A plain `Date` binds as `timestamptz`, so inserting it into `timestamp` without time zone converts it through the session `TimeZone`. Use [UTC sessions](#session-settings-at-connect-time) or `PgTypes.timestamp(date)` to store UTC fields. Use `timestamptz` to preserve the instant.

**One statement per query string.** The extended protocol rejects more than one statement per string, even through `stmt.unprepared` — split migrations and seed scripts into separate statements.

**Prepared statements are named and on by default**, cached per connection (`preparedStatementCacheSize`, default 100) and namespaced so two connections never collide on the same statement name. Behind a pooler that cannot keep named statements between queries (PgBouncer in transaction mode with `max_prepared_statements = 0`), set `prepare: false`. `multiplex` behind PgBouncer older than 1.26.0 with `max_prepared_statements > 0` can misorder pipelined `Close` responses and fail connections with `Unexpected ParseComplete during close`: set `prepare: false` or upgrade PgBouncer. If a pooler drops prepared statements anyway, the transaction still ends: rollbacks run unprepared, and a pinned session released while its transaction is still aborted is closed rather than returned to the pool. `Statement.unprepared` / `valuesUnprepared` use unnamed extended queries without touching the cache.

**`listen(channel)`** is a scoped `Effect` yielding `Queue.Dequeue<PgConnection.Notification, SqlError>` (`{ processId, channel, payload }`) after PostgreSQL confirms `LISTEN`. Keep the scope open during consumption: a dropped session fails the queue with `SqlError`; closing the scope interrupts it. `pg.notify(channel, payload)` acquires a connection independently of the active transaction. To notify only on commit, run ``sql`select pg_notify(${channel}, ${payload})` `` through the transaction's client instead.

**Ranges and records.** The built-in `int4range`, `int8range`, `numrange`, `daterange`, `tsrange`, and `tstzrange` types, their multiranges, and arrays of both decode to `PgTypes.Range<A>` values (`{ lower, upper, lowerInclusive, upperInclusive, empty }`, with `null` for an unbounded side; a multirange is an array of ranges). Bind them with the matching encoder, such as `PgTypes.tstzrange(range)` or `PgTypes.int4multirange(ranges)`. Anonymous `record` values (`ROW(a, b)`) and `record[]` decode as arrays of their field values.

**Raw results.** `executeRaw` returns a `PgConnection.Result`, the native client's own result shape. `PgClient.queryTextValues(sql, params?)` (also on `PgConnection`) returns field metadata (`name`, `dataTypeId`) plus positional rows of the server's **text** representation (`string | null`), bypassing codecs, the registry, name transforms, and `Statement.CurrentTransformer`; it runs on the active transaction's connection when there is one. Use it where the exact server text matters, such as `numeric` or `timestamptz` with microseconds. `PgConnection.batch` sends several statements in one write and backs `sql.batch` on this driver; batch statements are unnamed, so they skip the prepared-statement cache.

The pool defaults to `minConnections: 0`, `maxConnections: 10` and 60 seconds idle timeout. `multiplex` is off by default; enabling it pipelines up to `multiplexConcurrency` statements per connection (default `32`). A slow statement can delay others on the same connection. `connectionTTL` limits session age; `maxMessageSize` bounds protocol messages, not whole query results.

A per-client `PgTypes.Registry` starts from the built-in codecs and overrides them without touching other clients. Use it for enum arrays, and for any type that needs a codec the built-ins do not provide:

```ts
import { PgClient, PgTypes } from "@effect/sql-pg"
import { Result } from "effect"

// The `raise_status` enum and its array type. Read them once with
//   select oid, typarray from pg_type where typname = 'raise_status'
declare const raiseStatusOid: number
declare const raiseStatusArrayOid: number

// An enum's binary form is its label, so the text codec fits.
const label: PgTypes.Codec<string> = {
  encode: (value) => PgTypes.encode(value, PgTypes.OID.text),
  decode: (bytes) => Result.map(PgTypes.decode(bytes, PgTypes.OID.text, 1), String)
}

const types = PgTypes.makeRegistry()
// raise_status[] now uses the label codec for each element.
types.register(raiseStatusOid, label, { arrayOid: raiseStatusArrayOid })
// Temporary: timestamptz back to epoch milliseconds (arrays follow the element codec).
types.register(PgTypes.OID.timestamptz, {
  encode: (value: number) => PgTypes.encode(value, PgTypes.OID.timestamptz),
  decode: (bytes) =>
    Result.map(PgTypes.decode(bytes, PgTypes.OID.timestamptz, 1), (date) => (date as Date).getTime())
})

export const CompDatabase = PgClient.layer({ database: "comp", username: "comp_api", types })
```

`PgTypes.register(oid, codec)` does the same for every client in the process and has no `arrayOid` option.

A listener that survives connection loss is a `Stream` that re-runs `listen` on failure. PostgreSQL does not replay notifications sent while nobody was listening, so treat a notification as a wake-up signal and re-read the source of truth after each (re)registration:

```ts
import { PgClient } from "@effect/sql-pg"
import { Effect, Schedule, Stream } from "effect"

// Wake the payroll outbox relay early; polling stays the safety net.
export const outboxWakeups = Stream.unwrap(Effect.gen(function*() {
  const pg = yield* PgClient.PgClient
  const notifications = yield* pg.listen("payroll_outbox")
  // Emit once on (re)registration as well as on each notification.
  return Stream.concat(Stream.succeed(undefined), Stream.fromQueue(notifications).pipe(Stream.as(undefined)))
})).pipe(
  // A dropped listener connection fails the stream with its SqlError; LISTEN again.
  Stream.retry(Schedule.recurs(5).pipe(Schedule.addDelay(() => Effect.succeed("1 second"))))
)
```

> **Note:** `Stream.retry` resets its schedule when the stream emits. Here a successful registration emits a wake-up, so the bound applies to consecutive failed registrations. Observe terminal listener failures and keep polling independently.
