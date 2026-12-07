# SQL

> **Note:** The query API, schema adapters, resolvers, models, and migrator live in the `effect` package itself, under `effect/sql` (tagged `@stability unstable`). They are database-agnostic. A driver package like `@effect/sql-pg` contributes one thing: a `Layer` producing the `SqlClient` service wired to a real connection pool and the correct dialect compiler. Write your service against `SqlClient`; swap the driver layer to change databases.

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

Every value interpolated with `${}` becomes a bound parameter, never string-concatenated into the SQL text. The text around interpolations is literal; holes become placeholders (`$1`, `$2` on pg, `?` on sqlite/mysql).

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

const sortColumns: Record<string, string> = { name: "name", hired: "hired_at", level: "level" }
const column = sortColumns[requestedSort] ?? "name" // unknown input falls back, it is never quoted through
const page = sql`select * from employees order by ${sql(column)} limit 20`
```

A statement is also an Effect and exposes execution views. `.values` returns rows as positional value arrays; `.valuesUnprepared` does the same through the driver's unprepared/text path. `.unprepared` keeps object rows, `.withoutTransform` skips result-name transforms, `.stream` streams rows, and `.compile()` returns SQL plus bound parameters. Choose an unprepared form only when the driver or proxy cannot use prepared statements.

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

**Bulk helpers take a non-empty array.** `sql.insert` and `sql.updateValues` require `NonEmptyReadonlyArray` rows at the type level; narrow a runtime array first and skip the statement when it is empty.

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

### Transactions

`sql.withTransaction(effect)` runs every query in the effect on one reserved connection, inside a transaction. Success commits; failure or interruption rolls back. Nested `withTransaction` calls automatically become **savepoints** rather than a second `BEGIN`.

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
        yield* sql`update employees set level = ${newLevel} where id = ${employeeId}`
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

**Commit or rollback is decided by exactly one thing: the `Exit` of the effect you pass in.** Sequencing only orders statements; `withTransaction` never inspects what ran inside. Two plausible mistakes therefore commit half a unit:

| Mistake | What happens | Fix |
| --- | --- | --- |
| **Recovering inside the body** — `Effect.ignore`, `Effect.catch`, or `Effect.orElseSucceed` around a failing step | The body's `Exit` is a success, so every write issued before the failure is **committed**. Re-raising afterwards is too late. | Let the failure leave the body; recover *outside* `withTransaction`. |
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

Test the forced-rollback path: make the second step fail and assert that *every* related table is unchanged. An identity `withTransaction` fake proves nothing about atomicity.

Transaction rules:

- **Membership is by client identity.** The active connection travels in the fiber context under a key that is unique per constructed client, so every participant must use the *same* `SqlClient` instance. Two repositories built from one client Layer join one transaction; a second, separately constructed client — even one pointing at the same database — acquires its own connection and runs outside it.
- **Wrap the smallest database-only unit, at the use-case level.** A transaction holds one pooled connection and its locks for its whole duration. Remote calls, sleeps, and unbounded work do not belong inside: rollback cannot undo an email, and retrying the transaction would send it twice. See [External effects after commit](#external-effects-after-commit-outbox).
- **Work forked inside a transaction cannot use it after it ends.** A fiber forked inside keeps the context entry that points at the transaction, but once that transaction (or any enclosing one) has committed or rolled back, its statements and nested `withTransaction` calls fail with a `SqlError` whose reason is `UnknownError` ("the transaction has already ended") instead of running on a connection that may already serve someone else. Driver extras that read the transaction directly — MSSQL `call` and `withoutTransforms()`, Bun SQLite `export`, libSQL `reserve` — fail the same way. Register post-commit work with `sql.afterCommit`; for a fiber that should run outside the transaction, remove the entry before forking with `Effect.updateContext(Context.omit(sql.transactionService))`.
- **A rolled-back SQLite transaction stays closed.** When SQLite itself rolls the transaction back (for example on a constraint conflict with `ON CONFLICT ROLLBACK`), later statements and nested transactions inside that `withTransaction` fail even if the error is caught, rather than autocommitting outside the transaction.
- **Concurrent branches still share the one reserved connection.** `Effect.all(..., { concurrency })` inside a transaction does not parallelize database work, and nested `withTransaction` calls made from sibling fibers are serialized. A nested call waiting for a sibling's savepoint can be interrupted; once it holds the savepoint, the savepoint and its cleanup run uninterruptibly.
- **Nested calls are savepoints, not isolation.** A failure that escapes an inner `withTransaction` rolls back to its savepoint; if you recover *around the inner call*, the outer transaction continues and commits without the inner writes — the one legitimate way to make a step optional. The helper does not prevent lost updates: pick an isolation level, `select … for update`, a version column, or a single atomic `update … set remaining = remaining - ${n}` from the invariant you need.
- **Savepoints release once a nested transaction settles.** The PostgreSQL, PGlite, MySQL, libSQL, and Node/Bun/React Native/WASM SQLite clients release a savepoint as soon as the nested `withTransaction` succeeds or successfully rolls back, freeing PostgreSQL's transaction locks before the outer transaction completes. If an enclosing transaction ends while a nested rollback is still in flight, the release is skipped and the original failure is kept, so cleanup never touches a connection that has already been released. Clients built on `SqlClient.make` always send rollbacks and savepoint releases unprepared, so a prepared statement the server has dropped cannot block cleanup. A custom client built with `SqlClient.makeWithTransaction` opts in with its own `releaseSavepoint` option.
- **Retry the whole transaction, never an inner statement.** After a `DeadlockError` or `SerializationError` the database has already aborted the transaction, so wrap the **outermost** `sql.withTransaction(unit)` in a bounded `Effect.retry`; each attempt begins a fresh transaction and re-runs `unit` and its `COMMIT`. Retrying a nested `withTransaction` only retries its savepoint, which cannot revive an outer transaction the database has aborted. Do **not** retry `ConnectionError` here: a `COMMIT` that lost its connection may have committed, and a retry would apply the writes twice. Because the body runs once per attempt, keep it database-only and put follow-up work in `afterCommit`, which drops the callbacks of a failed attempt.
- **Commit errors can be typed too.** Acquisition, `BEGIN`, and `SAVEPOINT` failures surface as `SqlError`. A failed `COMMIT` preserves its typed error if commit-failure cleanup succeeds; if cleanup fails too, the combined failures become defects. `ROLLBACK` and savepoint-release failures are defects. Observe both channels on `sql.transaction` spans, and never infer from the error channel alone that a write definitely did not commit.

**Isolation level and post-commit hooks.** Provide `SqlClient.BeginTransaction` (a `Context.Reference<string | undefined>`) to replace the statement that starts a *top-level* transaction, such as `"BEGIN ISOLATION LEVEL SERIALIZABLE"`, saving a separate `SET TRANSACTION` round trip; nested transactions still use savepoints. MySQL cannot set an isolation level in `START TRANSACTION`, so on `@effect/sql-mysql2` a value starting with `SET TRANSACTION` (for example `"SET TRANSACTION ISOLATION LEVEL READ COMMITTED"`) runs immediately before `BEGIN`; any other value replaces `BEGIN`. `@effect/sql-libsql`, `@effect/sql-mssql`, and `@effect/sql-sqlite-do` do not start transactions with a SQL statement and ignore it. The value is sent as raw SQL, so never build it from input. `sql.afterCommit(effect)` runs a `never`-failing effect once the outermost transaction commits (immediately outside a transaction) and drops it on rollback; `Reactivity` invalidations inside a transaction are deferred the same way. Callbacks run uninterruptibly after `COMMIT` and `withTransaction` waits for them, so keep them short and fork long work. It is an in-process hook, not a durable outbox: a crash after commit, or an unknown `COMMIT` outcome, loses it.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export const closeCycle = (cycleId: number) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(
      Effect.gen(function*() {
        yield* sql`update merit_cycles set closed = true where id = ${cycleId}`
        yield* sql.afterCommit(Effect.logInfo("merit cycle closed"))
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
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

declare const sql: SqlClient.SqlClient
// Idempotent on `eventId` at the receiver.
declare const publish: (eventId: string, payload: string) => Effect.Effect<void, "delivery-failed">

const approveRaise = (employeeId: number, newSalary: number, eventId: string) =>
  sql.withTransaction(
    Effect.gen(function*() {
      yield* sql`update employees set base_salary = ${newSalary} where id = ${employeeId}`
      yield* sql`insert into outbox ${
        sql.insert({ id: eventId, topic: "RaiseApproved", payload: JSON.stringify({ employeeId, newSalary }) })
      }`
    })
  )

// Runs on a schedule, outside any transaction.
const deliverPending = Effect.gen(function*() {
  const rows = yield* sql<{ id: string; payload: string }>`
    select id, payload from outbox where delivered = false order by seq
  `
  for (const row of rows) {
    yield* publish(row.id, row.payload)
    // Acknowledge only after the send succeeded.
    yield* sql`update outbox set delivered = true where id = ${row.id} and delivered = false`
  }
})
```

**Name the guarantee honestly: at-least-once.** A failed send leaves the row pending and the same event id is sent again; a crash between the receiver accepting and the local acknowledgement re-sends an event that already arrived. Receivers must deduplicate on the event id — never write "exactly once". Count attempts durably and park rows that keep failing instead of retrying them forever.

The complete, runnable version — repository errors, forced rollback, acknowledgement loss, and consumer deduplication — is [Recipe: A Transactional Write with an Outbox](../recipes/transactional-write-with-outbox). When the queue itself can live in the same database, [PersistedQueue](../tooling/persistence#persistedqueue) with its SQL store is a ready-made outbox with retry schedules and dead-lettering (its PostgreSQL sequence is a `bigint`, so a long-lived queue does not stop at the 32-bit limit); [the durability ladder](../deep-dives/durability-and-distribution-ladder) covers workflows and cluster delivery.

### Statement variants & dialect switches

Each statement exposes alternate execution modes (covered under Statement): `.stream`, `.values`, `.raw`, `.unprepared`, `.withoutTransform`, `.compile()`. For portable libraries, `sql.onDialect({ pg, sqlite, mysql, mssql, clickhouse })` / `sql.onDialectOrElse({ orElse, pg })` branch on the active database.

`sql.batch([stmtA, stmtB, ...])` runs statements in order on **one connection** and returns each statement's rows as a typed tuple (`[ReadonlyArray<A>, ReadonlyArray<B>]`), under one client span named `BATCH <target>` with `db.operation.batch.size`. Each statement keeps its own client's compiler and row transform. Inside `withTransaction` it uses the transaction's connection; an empty batch returns `[]` without borrowing one. On **PostgreSQL** (the native `@effect/sql-pg` client) and **libSQL**, the batch goes out in one round trip and, outside a transaction, runs as one implicit transaction: a failing statement fails the batch and keeps nothing, and a transaction-local `set_config(..., true)` lasts for exactly the batch. Other drivers run the statements one at a time with no atomicity, so wrap the batch in `withTransaction` when it must be all or nothing.

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Row-level security: the setting lives only as long as this one batch.
export const grantsForOrg = (orgId: string) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const [, grants] = yield* sql.batch([
      sql`select set_config('app.org_id', ${orgId}, true)`,
      sql<{ readonly id: number; readonly shares: number }>`select id, shares from equity_grants`
    ])
    return grants
  })
```

`sql.reserve` hands a scoped raw `Connection` for manual control. `sql.reactive(keys, effect)` turns a query into a `Stream` that re-runs when those keys are invalidated via the Reactivity service.

**Reach for it when** you talk to a database at all.

## Statement

`effect/sql/Statement` — unstable

A `Statement<A>` is a list of *segments* (literals, escaped identifiers, bound parameters, insert/update helpers) plus the machinery to compile them to a `[sqlText, params]` pair for the active dialect. It is both an `Effect` and a `Fragment`. The template literal is parsed once into segments; the dialect `Compiler` walks those segments to produce numbered placeholders and the params array.

| On a statement | Gives you |
| --- | --- |
| `yield* stmt` | Decoded/transformed rows — `ReadonlyArray<A>`. The default. |
| `stmt.stream` | A `Stream<A, SqlError>` for large result sets ([see `SqlStream`](#sqlstream)). |
| `stmt.values` | Rows as positional arrays (`ReadonlyArray<ReadonlyArray<unknown>>`) — skips object building. |
| `stmt.raw` | The driver's raw result object, untouched. |
| `stmt.unprepared` | Execute without the named prepared-statement cache (for poolers such as PgBouncer in transaction mode that cannot keep named statements). Driver-dependent: on the native `@effect/sql-pg` client a query string must still contain exactly **one** statement, because PostgreSQL's extended protocol rejects multi-statement strings. |
| `stmt.withoutTransform` | Skip the client's row/column name transform for this query. |
| `stmt.compile()` | `[sql, params]` — inspect what will actually run. |

```ts
import { SqlClient } from "effect/sql"

declare const sql: SqlClient.SqlClient

// Inspect the compiled output — exactly what the test suite does:
const [text, params] = sql`select * from ${sql("comp_bands")} where level in ${sql.in(["L3", "L4", "L5"])}`.compile()
// text:   select * from "comp_bands" where level in ($1,$2,$3)
// params: ["L3", "L4", "L5"]
```

Segment constructors (`literal`, `identifier`, `parameter`, `arrayHelper`, insert/update helpers, and `custom` for driver extensions) are exported for custom dialect or bespoke helper authoring. Fragments and segments carry the `Statement.FragmentTypeId` / `Statement.SegmentTypeId` symbol brands, and `sql` interpolation recognizes only branded values: a plain object that merely *looks* like a fragment or segment (`{ _tag: "Literal", value: "…" }` parsed from JSON, say) binds as an ordinary parameter, never as SQL text. Build fragments and segments with the `sql` tag and the `Statement` constructors, not with object literals. The `Dialect` type — `"sqlite" | "pg" | "mysql" | "mssql" | "clickhouse"` — is the same one `onDialect` keys on.

None of the execution views disables parameter binding: `.raw` and `.values` change the *projection*, `.unprepared` changes the *execution strategy*, and `${}` holes stay bound parameters in all of them.

> **Note:** Every execution opens a client span named by the OpenTelemetry database conventions — the client's `db.namespace`, else `server.address[:server.port]`, else `db.system.name`, falling back to `sql.execute` (the rule is exported as `Statement.spanName`). Provide `Statement.SpanNameGenerator` (a `Context.Reference` from the span attributes to a name) to rename statement spans for a region, for example `Effect.provideService(effect, Statement.SpanNameGenerator, () => "sql.execute")` for one stable low-cardinality name; the attributes are unchanged. A client's `spanAttributes` option overrides the driver's defaults for the same keys (`db.namespace`, `server.address`, …), and the span name follows the overridden values; `db.query.text` always reflects the executed statement. It carries `db.query.text` — the compiled SQL with placeholders, never the bound parameters — and the Effect execution method in `effect.sql.method`. Text spliced in through `sql.literal` / `sql.unsafe` *is* part of that query text, one more reason to keep values in `${}`. Driver-level spans (connection acquisition, stream pulls) are not parented under the statement span by default; opt in for a region with `Effect.provideService(Statement.SpanPropagationEnabled, true)` (default `false`, ignored while tracing is disabled). `.returning(...)` helpers escape identifiers per dialect and number placeholders correctly when a cached fragment is reused.

**Reach for it when** you need a non-default execution mode (stream, raw, values, unprepared), want to `compile()` and assert on generated SQL, or you're authoring a custom dialect/helper.

## SqlSchema

`effect/sql/SqlSchema` — unstable

`SqlSchema` bridges a query and a `Schema`. It wraps execution so the request is encoded before running and every returned row is decoded through a result Schema. Each helper is a factory: provide a `Request` schema, a `Result` schema, and an `execute` callback; receive `(input) => Effect<decoded, SchemaError | ..., R>`. The difference between helpers is result cardinality.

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
    execute: (id) => sql`select * from employees where id = ${id}`
  })

  // findAll: a parameterized "employees in a department" query, every row decoded
  const inDepartment = SqlSchema.findAll({
    Request: Schema.Int.check(Schema.isGreaterThan(0)),
    Result: Employee,
    execute: (departmentId) =>
      sql`select * from employees where department_id = ${departmentId} order by level`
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

To show that row decoding really runs, have one repository test insert a row the current schema must reject, such as one in a pre-migration shape.

**Reach for it when** you want queries to return real domain types with validation at the boundary instead of hand-casting `unknown` rows.

## SqlResolver

`effect/sql/SqlResolver` — unstable

`SqlResolver` builds schema-aware `RequestResolver`s on top of Effect's Request/Batching machinery: many concurrent lookups collapse into one batched SQL query, with requests deduplicated by payload and results mapped back to callers. Describe one logical lookup (its `Id`/`Request` schema, its `Result` schema, and how to map a result back to the requesting caller). When N callers fire that lookup in one batching window, the resolver encodes all inputs, runs a single `IN (...)`-style query, decodes rows, and completes each request from the shared result set.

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
    execute: (levels) => sql`select * from comp_bands where ${sql.in("level", levels)}`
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
| `findById` | One result per id, matched by `ResultId`; missing ids fail with `NoSuchElementError`. Auto-dedupes. |
| `grouped` | Many results per key, grouped by `ResultGroupKey` back to each request's `RequestGroupKey`. |
| `ordered` | Positional mapping: result row `i` answers request `i`; mismatched counts raise `ResultLengthMismatch`. |
| `SqlResolver.void` | Batched side-effect writes with no decoded result. |

> **Tip:** Batches are keyed by the active transaction connection, so lookups made inside a `withTransaction` never get merged with reads outside it.

**Reach for it when** you'd otherwise fire a query per item in a loop or per field in a GraphQL/RPC resolver.

Official guide: [Batching](https://effect.website/docs/v4/batching) (that guide covers `Effect.forEach`-driven batching; `Effect.forEach` has no `batching` option here — requests batch when they are issued concurrently against the same resolver). The request/resolver model itself is covered in [Caching & Batching](../operations/caching-batching#requestresolver).

## SqlStream

`effect/sql/SqlStream` — unstable

`SqlStream` turns a driver's push-based cursor (event emitter, server-side cursor, callback firehose) into an Effect `Stream` with backpressure. It is plumbing that drivers use to implement `statement.stream` and `connection.executeStream`. `asyncPauseResume` registers an emitter with `single`/`array`/`fail`/`end` callbacks and pause/resume hooks; when the internal bounded queue fills, it calls the driver's `onPause` so the database stops pushing rows faster than they are consumed.

```ts
import { Effect, Stream } from "effect"
import { SqlClient } from "effect/sql"

// You almost always interact with it via `.stream` on a statement:
const streamAllEmployees = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`select * from employees order by id`.stream.pipe(
    Stream.runForEach((row) => Effect.log(row)) // rows arrive incrementally, backpressured
  )
})
```

**Reach for it when** writing a driver, or building a custom adapter from a row-emitting source into a `Stream`. For everyday large reads, use `statement.stream`.

## SqlError

`effect/sql/SqlError` — unstable

The single typed failure for the whole SQL stack. Every query, transaction, and connection acquire fails with `SqlError`. It wraps a structured `reason` — connection, auth, syntax, constraint, deadlock, serialization, timeout, unknown — each preserving the original driver cause and exposing whether a retry could help. The outer error delegates `message`, `cause`, and `isRetryable` to its reason.

```ts
import { Effect, Schedule, Schema } from "effect"
import { SqlClient, SqlError } from "effect/sql"

class GrantAlreadyExists extends Schema.TaggedError<GrantAlreadyExists>()("GrantAlreadyExists", {
  employeeId: Schema.Int
}) {}

// One employee, one active equity grant: `unique (employee_id, status)`, which PostgreSQL
// names equity_grants_employee_id_status_key.
const grantEquity = Effect.fn("grantEquity")(
  function*(employeeId: number, shares: number) {
    const sql = yield* SqlClient.SqlClient
    return yield* sql`insert into equity_grants ${
      sql.insert({ employee_id: employeeId, shares, status: "active" })
    }`.pipe(
      // Retry only the transient reasons (deadlock, serialization, lock/statement timeout,
      // connection), at most 3 more times. `while`, `times`, and `schedule` must all allow a retry.
      Effect.retry({
        while: (e: SqlError.SqlError) => e.isRetryable,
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

**Match the constraint, not just the tag.** A primary-key collision is a `UniqueViolation` too (`equity_grants_pkey` on the table above), so translating every `UniqueViolation` into one domain conflict misreports unrelated bugs. A lost connection, a rejected login, a timeout, a SQL syntax error, or an undecodable row is an infrastructure failure, never a "not found" or a "conflict". Retrying the insert above is safe only because the unique index makes it idempotent: after a `ConnectionError` the first attempt may have committed, and the retry then reports the conflict instead of writing twice.

### Normalizing errors at a repository boundary

**A repository owns its failures: map the typed channel into one stable domain error, and leave defects alone.** Callers of `EmployeeRepository` should not import a driver error type, and should not have to guess which of `SqlError` or `SchemaError` a method can raise. The repository fails in exactly two places it owns — the statement and the row decode — so that is where the translation goes.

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
  return values // [[1234]]
}).pipe(Effect.scoped)
```

Driver authors: a `Connection` may implement the optional `executeBatch(statements)`, which receives compiled `[sql, params]` pairs and returns untransformed rows per statement, ideally in one round trip; without it, `sql.batch` runs `execute` once per statement on the same connection. `SqlClient.make` requires a `driver` name (`"pg"`, `"sqlite-node"`, …, exposed as `sql.driver`), and hand-written `SqlClient` implementations must provide that field. With the unstable `SqlClient.makeWithTransaction`, `acquireConnection` receives the interruption mask's `restore` and returns a scoped connection effect instead of a `[scope, connection]` tuple, and `begin` receives the `BeginTransaction` statement as its second argument; `SqlClient.make` also accepts a `begin` option for databases that need more than one statement to start a transaction. A driver whose acquirer or extra methods read its transaction service directly should pass the stored `[connection, depth]` tuple through `SqlClient.activeTransactionConnection(transaction)` immediately before using the connection: it fails with a `SqlError` once that transaction or an enclosing one has ended. Declare the driver's own service interface with `extends SqlClient.Base` (the client operations without the generic `SqlClient` type id), and tag it as `Context.Service<MyClient, MyClient & SqlClient.SqlClient>` so a yielded driver client is still usable wherever a `SqlClient` is expected — the pattern every shipped driver follows (see the [migration note](#the-driver-packages) below).

**Reach for it when** implementing a new driver, or needing a pinned raw connection for operations the statement API does not model.

## Migrator

`effect/sql/Migrator` — unstable

Versioned, transactional schema migrations. Records applied migration ids in a table (`effect_sql_migrations` by default), runs only pending ones in order inside a transaction, detects duplicate ids, and treats a concurrent run as locked rather than racing. A migration is a numbered file (`0003_create_equity_grants.ts`) whose default export is an `Effect` using `SqlClient`. A loader discovers them; the migrator diffs recorded vs. existing and applies the gap. Use the driver's `Migrator.layer({ loader })` so migrations run during layer construction, before the service starts.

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
  Layer.provide(SqlLive),
  Layer.provide(NodeServices.layer) // FileSystem + Path for the loader / dump
)
```

Loaders: `fromFileSystem(dir)` lives in `effect/sql/MigratorFileSystem` (also re-exported by every driver migrator, such as `PgMigrator.fromFileSystem`, except `@effect/sql-sqlite-react-native`) and imports numbered `.js`/`.ts`/`.mjs`/`.mts` files, requires both `FileSystem` and a host-aware `Path`, and converts absolute paths to file URLs for Windows-safe ESM loading. Aggregate host layers satisfy both requirements—do not pair it with core's POSIX-only `Path.layer` on Windows. `fromGlob(importMap)` is the bundler-friendly route; `fromRecord` / `fromBabelGlob` cover in-code or transpiled setups. `MigrationError` carries a `kind` of `BadState | ImportError | Failed | Duplicates | Locked`, and every kind except `Locked` is a typed failure: a migration whose own effect fails is wrapped as `kind: "Failed"` with the original error as `cause`, so `Effect.catchTag("MigrationError", ...)` and retries see it. `Locked` is handled internally and turns the run into a no-op that returns an empty list. ClickHouse has no transactions, so `ClickhouseMigrator` runs each migration on its own and records it only after it succeeds; it creates and writes the migrations table as ClickHouse *commands*. Driver authors with the same need pass `Migrator.make({ transformWrites })`, which wraps only the migrations-table creation and inserts (default `identity`).

**Migration:** `Migrator.fromFileSystem` and the `effect/sql` barrel's `fromFileSystem` were removed so React Native's Metro bundler can import `effect/sql`; import it from `effect/sql/MigratorFileSystem` or from the driver's migrator module.

Each run, including one with nothing pending, is wrapped in a `Migrator.run` span carrying the migrations table name as `effect.sql.migrator.table`. A migration with id `0` (such as `0000_init`) runs on a fresh database like any other.

> **Tip:** All pending migrations run inside **one** `sql.withTransaction` (ClickHouse excepted, as above). On PostgreSQL the migrator first takes an `ACCESS EXCLUSIVE` lock on the migrations table, so a concurrent instance waits and then finds nothing pending; on other dialects the loser's conflicting insert into the migrations table is reported as `Locked` and swallowed. Either way nothing is applied twice.

### Operating migrations

**Migrations are production code: append-only, tested from real snapshots, and compatible with the release that is still running.**

PostgreSQL migrations-table discovery uses `to_regclass` without intentionally failing a statement, so discovery does not poison an enclosing transaction. It quotes the configured table identifier consistently, and rechecks existence if another runner wins the initial table-creation race. This does not make arbitrary migration effects idempotent: keep the ordered ledger and database transaction as the authority.

| Rule | Reason |
| --- | --- |
| **Never edit an applied migration, and only ever add higher ids.** | The migrator applies files whose id is greater than the **latest recorded id** and compares nothing else: an edited file is silently skipped wherever it already ran, and a lower-numbered migration merged late from another branch never runs at all. |
| **One pending batch is one transaction — where the database allows it.** | On PostgreSQL a failing migration rolls back the whole batch, earlier files included, and records nothing. Do not assume transactional DDL elsewhere: MySQL commits implicitly around DDL. |
| **Expand → migrate → contract across releases.** | During a rolling deploy old and new binaries share one schema, so additive changes ship first and destructive ones a release later. |
| **Keep long backfills out of startup.** | `Migrator.layer` runs during Layer construction, inside the migration transaction (and, on PostgreSQL, under the migrations-table lock); a long backfill blocks every replica's boot. Make backfills bounded, observable, restartable jobs. |
| **Decide who migrates.** | Running on every instance is safe against double-apply, but a dedicated migration job keeps DDL privileges out of the runtime role and keeps failure handling in one place. Verify the locking behavior on the real database. |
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

Pass `softDeleteColumn` and deletes flip that column to `CURRENT_TIMESTAMP` while every read filters out soft-deleted rows automatically. `SqlModel.makeResolvers` returns `RequestResolver`s (`insert`, `insertVoid`, `findById`, `delete`) so model lookups participate in request batching. It is scoped (`SqlClient | Scope`), and requests made through the `insert` resolver also require the model's decoding services, because it decodes the returned row; use `insertVoid` when you do not need the row back.

**Reach for it when** a schema model maps cleanly to a table and you want standard CRUD without re-typing insert/update/select shapes — drop to a raw `sql` tagged template for anything bespoke.

## Operating SQL in production

### Pools, reservations, and streaming

- **Size pools from the database-wide budget, not per service.** Replicas × `maxConnections`, plus migration jobs, listeners, long streams, and an admin reserve, must fit under the server's connection limit. A bigger pool is not backpressure — bound application admission instead (see [Semaphore](../concurrency/concurrency-coordination#semaphore)).
- **Know what *holds* a connection.** A transaction, a `.stream`, `sql.reserve`, and a `listen` subscription keep one for their whole lifetime; an ordinary statement borrows one briefly. With `@effect/sql-pg`'s `multiplex`, plain statements share connections, but transactions, streams, and listeners still reserve one each.
- **Result streaming is driver-dependent.** The native PostgreSQL client streams incrementally on a pinned session and cancels the statement when the stream is abandoned; PGlite's `.stream` runs the query to completion and then emits the rows. Consume streams inside a scope, keep buffers bounded, and prefer keyset pagination over a stream that would hold a connection for hours.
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

- **pkg @effect/sql-mysql2** — MySQL / MariaDB via the `mysql2` driver. `?` placeholders; inserts/updates use the `LAST_INSERT_ID` + reselect path. Set `disablePreparedStatements: true` to use mysql2's text protocol globally, notably for proxies such as Cloudflare Hyperdrive that do not support `COM_STMT_PREPARE`. Every statement outside a transaction checks out its own pool connection, so an interrupted one can be stopped with `KILL QUERY` (see [Pools, reservations, and streaming](#pools-reservations-and-streaming)); a `SET TRANSACTION …` `BeginTransaction` runs just before `BEGIN`.

- **pkg @effect/sql-mssql** — Microsoft SQL Server (Azure SQL). `mssql` dialect with its own identifier quoting and migrations table DDL. Tedious fails a request whose first response packet takes longer than 15 seconds; set `requestTimeout` to change that, or to a zero or infinite duration to disable it. Its extended `MssqlClient` adds `param(type, value, options?)` for typed Tedious parameter fragments and `call(Procedure.compile(...))` for stored procedures; `Procedure.make`, `param`, `outputParam`, and `withRows` track inputs, outputs, and row types. TLS encryption and certificate validation are enabled by default; use `encrypt: false` only for a server without TLS, or `trustServer: true` for an explicitly trusted self-signed certificate.

- **pkg @effect/sql-sqlite-node** — SQLite through Node's built-in `node:sqlite` module (requires Node 22.16+). File-based and synchronous; ideal for tests, CLIs, and local-first apps. The extended client exposes `backup(destination)` with page-count metadata and `loadExtension(path)`; streaming queries and `updateValues` are unsupported. Its default five-second busy timeout and immediate transactions serialize competing writers and can block the event loop while SQLite is busy, so tune them for latency-sensitive applications. A transaction left open by a failed `COMMIT` — a deferred foreign key violation, for example — is rolled back so the connection can be reused.

- **pkg @effect/sql-sqlite-bun** — SQLite using Bun's built-in `bun:sqlite`. Same dialect, zero extra native deps on Bun. `file:` SQLite URI filenames open correctly on Linux, including the `readonly` and `create` options. Streaming queries are not implemented. As with `@effect/sql-sqlite-node`, a transaction left open by a failed `COMMIT` is rolled back so the connection can be reused.

- **pkg @effect/sql-sqlite-wasm** — SQLite compiled to WebAssembly via `@effect/wa-sqlite`, in-memory in the current runtime or connected to an OPFS-backed worker for durable storage. Only the in-memory client can stream query rows; the worker-backed client cannot. `updateValues` is unsupported by this driver.

- **pkg @effect/sql-d1** — Cloudflare D1, the edge SQLite service. Bind a D1 database and query it with the same `sql` tagged-template API from a Worker. Its `D1Client.batch(statements)` sends a fixed tuple as one atomic D1 batch — executed directly on the binding, so it cannot join a `SqlClient` transaction — and returns typed results in statement order. Transactions, streaming queries, and `updateValues` are not supported by this driver, and a statement D1 refuses to prepare fails with a typed `SqlError`, including on `.raw` and `.unprepared`.

- **pkg @effect/sql-sqlite-react-native** — SQLite on React Native via `@op-engineering/op-sqlite`. Uses the driver's synchronous query API by default; `AsyncQuery` / `withAsyncQuery` switch a scoped effect to the asynchronous API. Streaming queries and `updateValues` are not supported by this driver.

- **pkg @effect/sql-sqlite-do** — SQLite backed by a Cloudflare Durable Object's storage — per-object strongly-consistent SQL at the edge. Nested `withTransaction` calls roll back independently of their parent, a failure to complete the native storage transaction surfaces as `SqlError`, and storage-backed transactions do not yield to the scheduler automatically (a queued fiber could deadlock the Durable Object's input gate). Explicit asynchronous work inside a transaction is unsupported.

- **pkg @effect/sql-clickhouse** — ClickHouse for analytics/OLAP. `clickhouse` dialect tuned for columnar, append-heavy workloads: its compiler reports the `clickhouse` dialect, so `sql.onDialect` / `onDialectOrElse` fragments pick the ClickHouse branch, and connection validation uses ClickHouse's `ping()` endpoint, with failed health checks as `SqlError`. The client pings once when it is built; set `disableInitialPing: true` to build it without contacting ClickHouse and handle connection failures per statement. `ClickhouseClient.insertQuery` accepts a `columns` option — an array (`["a", "b"]`) to insert into a subset of columns, or `{ except: ["a"] }` for all columns except the listed ones.

- **pkg @effect/sql-libsql** — libSQL / Turso — SQLite-compatible with remote HTTP/edge protocol and embedded replicas. Each client exposes its active transaction through its `transactionService` tag. On remote (`http` and `ws`) clients, independent statements and transactions run concurrently up to the SDK's `concurrency` limit, so concurrent write transactions contend on the server's write lock rather than queueing in the client; local-file, `:memory:`, and embedded-replica clients still run one statement or transaction at a time.

- **pkg @effect/sql-pglite** — PGlite: Postgres compiled to WASM. Genuine pg dialect that runs in-process or in the browser — great for tests and local dev. Its extended client adds `notify` and a scoped `listen(channel)` — an `Effect` yielding a `Queue.Dequeue<string>` of payloads, not a `Stream` — plus `dumpDataDir(compression?)` for portable snapshots, and `refreshArrayTypes` after extensions or schema changes introduce array types.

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

The driver checks the fields it owns (empty names, NUL bytes, reserved names, a non-UTF-8 `client_encoding`) before it opens a socket. The pool is lazy, though, so the layer still builds, and the first query fails with a `SqlError` whose reason is `ConnectionError`. That reason reports `isRetryable: true`, so a retry loop around the query spins on a configuration typo; run one query in a readiness check, and let a bounded schedule end any retry.

TLS follows the URL's `sslmode` unless `ssl` is set explicitly. `sslmode=prefer` and `sslmode=allow` both try TLS first and fall back to plaintext only when the server declines the `SSLRequest`; handshake and certificate failures stay fatal. An attacker on the path can make the server appear to decline, so production connections should use `sslmode=require` or `ssl: true`.

`keepAlive: Duration.Input` enables native TCP keepalive after the configured idle duration (whole-second precision, minimum one second); omission leaves it disabled. Unix sockets and custom streams are unaffected. It is **not** a query/write deadline: bound application operations with `Effect.timeout` as well.

### Native client behavior: codecs, JSON, and LISTEN

`@effect/sql-pg` speaks the PostgreSQL wire protocol itself — there is no `pg`, `pg-pool`, or `pg-types` dependency. That native stack decides what comes back from a query and what the server will accept as a parameter.

**Result decoding (binary codecs).** `int8` decodes as `bigint`; `date` decodes as a string; `timestamp` and `timestamptz` decode as a `Date` at millisecond precision, with `infinity`, `-infinity`, and any value outside the JavaScript `Date` range (±8.64e15 epoch milliseconds) decoding to an **invalid** `Date` — `Schema.Date` rejects an invalid `Date`, so map those sentinels in SQL if a column can hold them. `bytea` decodes as `Uint8Array`. `oid` and `regclass` both decode as a numeric OID; cast `::text` in SQL to get a readable name. `inet` and `cidr` decode as formatted strings (through the same formatting `NetAddress`, `IpInterface`, and `IpNetwork` use), not as typed `IpInterface` / `IpNetwork` objects. An OID with no registered codec — an enum, an extension type, any other user-defined type — decodes as UTF-8 text, so a scalar enum column returns its label. A value that cannot be text fails with `PgTypes.CodecError`: invalid UTF-8, or a NUL byte, which PostgreSQL text output never contains and binary layouts almost always do — so enum **arrays**, composites, PostGIS geometries, and pgvector `vector` columns fail rather than decode. The error names the column, its type OID, and (for a table column) the table OID and attribute number; it fails only the query that read the row, and the connection, its transaction, and its `LISTEN` channels stay usable. A binary layout with no zero bytes at all (`ltree`, for example) still decodes as garbled text without an error. Register a codec for any of those (below), or cast the column to `text` in SQL, rather than relying on the fallback. Decode rows with `Schema.Date`, `Schema.DateTimeUtcFromDate`, `Model.DateTimeInsertFromDate` / `DateTimeUpdateFromDate`, and `Schema.Literals([...])` for enum columns.

**Parameters.** A plain array of strings (and `null`s) binds untyped, like a scalar string, so PostgreSQL infers the array type from the statement: `where id = ANY(${ids})` works against a `uuid` column without `PgTypes.array`. Where the statement gives no type — `unnest(${ids})`, `select ${ids}` — add a cast such as `${ids}::text[]`. Arrays of numbers, `bigint`s, `Date`s, or booleans still bind with their element type, and mixing plain strings with elements of another type fails with `PgTypes.CodecError`. A decoded `interval` value (`{ months, days, microseconds }`) binds back as an `interval`, alone or in an array, without `PgTypes.interval`. A plain object parameter is not inferred as JSON — wrap it with `sql.json(value)`. The `timestamp` and `timestamptz` encoders (`PgTypes.timestamp(value)`, `PgTypes.timestamptz(value)`) accept a `Date` or epoch milliseconds; encoding an invalid `Date` fails. A `Date` interpolated with `${}` binds as `timestamptz`, so inserting it into a `timestamp` (without time zone) column converts it through the session `TimeZone`. Either run sessions in UTC ([`TimeZone: "UTC"` at connect time](#session-settings-at-connect-time)) or bind `PgTypes.timestamp(date)`, which stores the `Date`'s UTC fields whatever the session zone is; `timestamptz` round trips preserve the instant in any zone. Otherwise inferred parameters stay permissive: strings bind untyped so the server derives the type from the statement, and safe integers beyond the `int4` range bind as `int8`.

**One statement per query string.** The extended protocol rejects more than one statement per string, even through `stmt.unprepared` — split migrations and seed scripts into separate statements.

**Prepared statements are named and on by default**, cached per connection (`preparedStatementCacheSize`, default 100) and namespaced so two connections never collide on the same statement name. Behind a pooler that cannot keep named statements between queries (PgBouncer in transaction mode with `max_prepared_statements = 0`), set `prepare: false`. `multiplex` behind PgBouncer older than 1.26.0 with `max_prepared_statements > 0` can misorder pipelined `Close` responses and fail connections with `Unexpected ParseComplete during close`: set `prepare: false` or upgrade PgBouncer. If a pooler drops prepared statements anyway, the transaction still ends: rollbacks run unprepared, and a pinned session released while its transaction is still aborted is closed rather than returned to the pool. `Statement.unprepared` / `valuesUnprepared` use unnamed extended queries without touching the cache.

**`listen(channel)`** is a **scoped** `Effect` yielding `Queue.Dequeue<PgConnection.Notification, SqlError>` (`{ processId, channel, payload }`), returned only after PostgreSQL confirms `LISTEN`. Take from the queue inside a scope. Because acquisition completes after confirmation, a notification sent right after it returns cannot be missed. The listener holds a connection until the scope closes; a connection failure after `LISTEN` fails the queue with the original `SqlError`, while closing the scope still interrupts.

**Ranges and records.** The built-in `int4range`, `int8range`, `numrange`, `daterange`, `tsrange`, and `tstzrange` types, their multiranges, and arrays of both decode to `PgTypes.Range<A>` values (`{ lower, upper, lowerInclusive, upperInclusive, empty }`, with `null` for an unbounded side; a multirange is an array of ranges). Bind them with the matching encoder, such as `PgTypes.tstzrange(range)` or `PgTypes.int4multirange(ranges)`. Anonymous `record` values (`ROW(a, b)`) and `record[]` decode as arrays of their field values.

**Raw results.** `executeRaw` returns a `PgConnection.Result`, the native client's own result shape. `PgClient.queryTextValues(sql, params?)` (also on `PgConnection`) returns field metadata (`name`, `dataTypeId`) plus positional rows of the server's **text** representation (`string | null`), bypassing codecs, the registry, name transforms, and `Statement.CurrentTransformer`; it runs on the active transaction's connection when there is one. Use it where the exact server text matters, such as `numeric` or `timestamptz` with microseconds. `PgConnection.batch` sends several statements in one write and backs `sql.batch` on this driver; batch statements are unnamed, so they skip the prepared-statement cache.

New tuning knobs beyond the ones above include `multiplex` / `multiplexConcurrency` (pipelining several statements over one connection), `maxMessageSize`, and the pool options `minConnections`, `maxConnections`, `idleTimeout`, and `connectionTTL`. Pass `Statement.SpanPropagationEnabled` (default `false`) with `Effect.provideService` to parent driver spans under the statement span.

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
// raise_status[] now decodes to Array<string> instead of garbled text.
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
  return Stream.fromQueue(notifications)
})).pipe(
  // A dropped listener connection fails the stream with its SqlError; LISTEN again.
  Stream.retry(Schedule.exponential("500 millis"))
)
```

> **Note:** Typical usage: build `SqlLive = PgClient.layer({ ... })`, run `PgMigrator.layer({ loader })` on top at startup, define table models as `Model.Class`, derive repositories with `SqlModel.makeRepository`, reach for `SqlResolver` in resolvers to batch lookups, and drop to the `sql` tagged-template API plus `SqlSchema` for anything custom. One client service, swappable driver, typed all the way down.
