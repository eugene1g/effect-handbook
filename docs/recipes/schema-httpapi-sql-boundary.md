# Recipe: Schema to HttpApi to SQL

Use one domain Schema across the HTTP contract and SQL result decoder, while keeping transport decoding and database access at their respective boundaries.

## Contract

- **Classification:** Runnable example; complete `employees-api.ts`. It uses an in-process HttpApi client and an embedded PGlite database, so no port or external database is required.
- **Install:** `pnpm add effect@4.2.1 @effect/sql-pglite@4.2.1`
- **Run:** Node 26+: `node employees-api.ts`
- **Expected output:** `[{"id":1,"name":"Ada","email":"ada@example.com"}]`.
- **Core handler type:** after `EmployeeRepository` is supplied, the HttpApi handler Layer has no business-service requirement. `SqlSchema` retains `SchemaError | SqlError | NoSuchElementError`; this recipe treats those as invariant/infrastructure defects at the repository boundary, so endpoint handlers expose no declared domain error.
- **Runnable program type:** `Effect<ReadonlyArray<Employee>, SqlError, never>` because building the embedded database Layer can fail.
- **Required Layers:** PGlite supplies generic `SqlClient`; `EmployeeRepositoryLive` uses it; HttpApiTest additionally needs `Path`, `FileSystem`, `Etag.Generator`, and `HttpPlatform` test Layers.
- **Lifetime and interruption:** Layer scope owns the in-memory PGlite database; `Effect.scoped` owns the test client. There is no explicit transaction. Interrupting the caller does not undo an insert the database already committed.

## Complete file

**Runnable example.**

<!-- effect-example id=schema-httpapi-sql check=run runtime=schema-httpapi-sql -->
```ts
import { PgliteClient } from "@effect/sql-pglite"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { Etag, HttpPlatform } from "effect/http"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiTest
} from "effect/http-api"
import { SqlClient, SqlSchema } from "effect/sql"

class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  email: Schema.String
}) {}

class EmployeesApi extends HttpApiGroup.make("employees")
  .add(
    HttpApiEndpoint.post("create", "/", {
      payload: Employee,
      success: Employee
    }),
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Employee)
    })
  )
  .prefix("/employees")
{}

class Api extends HttpApi.make("employee-api").add(EmployeesApi) {}

class EmployeeRepository extends Context.Service<EmployeeRepository, {
  readonly create: (employee: Employee) => Effect.Effect<Employee>
  readonly list: Effect.Effect<Array<Employee>>
}>()("app/EmployeeRepository") {}

const EmployeeRepositoryLive = Layer.effect(
  EmployeeRepository,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient

    const insert = SqlSchema.findOne({
      Request: Employee,
      Result: Employee,
      execute: (employee) => sql`
        insert into employees (id, name, email)
        values (${employee.id}, ${employee.name}, ${employee.email})
        returning id, name, email
      `
    })

    const selectAll = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Employee,
      execute: () => sql`select id, name, email from employees order by id`
    })

    return EmployeeRepository.of({
      // A malformed database row or SQL failure is not part of this tiny API's
      // declared domain contract. A production API may instead map selected
      // SQL errors to explicit Schema.TaggedError endpoint errors.
      create: (employee) => insert(employee).pipe(Effect.orDie),
      list: selectAll(undefined).pipe(Effect.orDie)
    })
  })
)

const EmployeesHandlers = HttpApiBuilder.group(
  Api,
  "employees",
  Effect.fn(function*(handlers) {
    const repository = yield* EmployeeRepository
    return handlers
      .handle("create", ({ payload }) => repository.create(payload))
      .handle("list", () => repository.list)
  })
).pipe(Layer.provide(EmployeeRepositoryLive))

const DatabaseLive = PgliteClient.layer()

const Migrations = Layer.effectDiscard(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      create table employees (
        id integer primary key,
        name text not null,
        email text not null unique
      )
    `
  })
)

// Both branches receive the same named database Layer value, so one managed
// client is shared within this build graph.
const ApplicationLive = Layer.merge(EmployeesHandlers, Migrations).pipe(
  Layer.provide(DatabaseLive)
)

const HttpTestServices = Layer.mergeAll(
  Path.layer,
  Etag.layerWeak,
  HttpPlatform.layer
).pipe(
  Layer.provideMerge(FileSystem.layerNoop({}))
)

const apiProgram = Effect.scoped(
  Effect.gen(function*() {
    const client = yield* HttpApiTest.groups(Api, ["employees"])
    yield* client.employees.create({
      payload: new Employee({
        id: 1,
        name: "Ada",
        email: "ada@example.com"
      })
    })
    return yield* client.employees.list()
  })
).pipe(Effect.orDie)

const runnable = apiProgram.pipe(
  Effect.provide(Layer.merge(ApplicationLive, HttpTestServices))
)

console.log(JSON.stringify(await Effect.runPromise(runnable)))
```

## Why these primitives?

Follow one create through the program:

1. `HttpApiTest.groups` builds a client for the selected group. It encodes the `Employee`, routes the request and decodes the payload for the handler without opening a socket. The simple contract checks a positive integer id and two strings, not email syntax.
2. `SqlSchema.findOne` encodes the request for SQL. The tagged template binds the values separately. `returning` supplies a driver row, which the result schema decodes to `Employee` before HttpApi encodes the response. The client decodes it again.
3. `list` reads back the table in id order. `findAll` decodes every row and returns `[]` for an empty table. `Schema.Void` means there is no query input; call the function with `undefined`.

`Layer.merge(EmployeesHandlers, Migrations)` builds both branches concurrently. This works because constructing the repository only **defines** queries, and the program waits for both branches before issuing the first request. If the repository needs a table during construction, supply `Migrations.pipe(Layer.provideMerge(DatabaseLive))` to `EmployeesHandlers` instead. That makes the dependency explicit and preserves the shared client.

## Production variation: a repository error and a declared conflict

The complete file turns every storage failure into a defect, which is right for a demo and too blunt for a service: a duplicate email is an outcome the caller can act on. The middle path keeps three things separate — what the repository owns, what the endpoint publishes, and what stays a defect.

```ts
import { type Cause, Context, Data, Effect, Layer, Schema } from "effect"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { SqlClient, type SqlError, SqlSchema } from "effect/sql"

class Employee extends Schema.Class<Employee>("Employee")({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  name: Schema.String,
  // A minimal format check: a raw request outside this pattern gets a 400 before the handler runs.
  email: Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/))
}) {}

// Public response: include the submitted email only if the caller may see this conflict.
class EmployeeEmailTaken extends Schema.TaggedError<EmployeeEmailTaken>()(
  "EmployeeEmailTaken",
  { email: Schema.String },
  { httpApiStatus: 409 }
) {}

// Internal: one stable repository failure that keeps the diagnostic cause. Never declared on an endpoint.
class RepositoryError extends Data.TaggedError("RepositoryError")<{
  readonly operation: string
  readonly cause: SqlError.SqlError | Schema.SchemaError | Cause.NoSuchElementError
}> {
  violates(constraint: string): boolean {
    return this.cause._tag === "SqlError" &&
      this.cause.reason._tag === "UniqueViolation" &&
      this.cause.reason.constraint === constraint
  }
}

class EmployeeRepository extends Context.Service<EmployeeRepository, {
  readonly create: (employee: Employee) => Effect.Effect<Employee, RepositoryError>
}>()("app/EmployeeRepository") {}

export const EmployeeRepositoryLive = Layer.effect(
  EmployeeRepository,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const insert = SqlSchema.findOne({
      Request: Employee,
      Result: Employee,
      execute: (employee) =>
        sql`insert into employees (id, name, email)
            values (${employee.id}, ${employee.name}, ${employee.email})
            returning id, name, email`
    })
    return EmployeeRepository.of({
      // mapError touches only the typed channel; defects and interruption pass through untouched.
      create: (employee) =>
        insert(employee).pipe(
          Effect.mapError((cause) => new RepositoryError({ operation: "create", cause }))
        )
    })
  })
)

class Api extends HttpApi.make("employee-api").add(
  HttpApiGroup.make("employees").add(
    HttpApiEndpoint.post("create", "/employees", {
      payload: Employee,
      success: Employee,
      error: EmployeeEmailTaken
    })
  )
) {}

export const EmployeesHandlers = HttpApiBuilder.group(
  Api,
  "employees",
  Effect.fn(function*(handlers) {
    const repository = yield* EmployeeRepository
    return handlers.handle("create", ({ payload }) =>
      repository.create(payload).pipe(
        Effect.catchTag("RepositoryError", (error) =>
          error.violates("employees_email_key")
            ? Effect.fail(new EmployeeEmailTaken({ email: payload.email })) // an intentional 409
            : Effect.die(error)) // not a declared endpoint error; configure server reporting separately
      ))
  })
)
```

Probed on PGlite with the table declared as `constraint employees_email_key unique (email)`: a second employee with the same email fails the typed client with `EmployeeEmailTaken`, while a duplicate *primary key* — also a `UniqueViolation` — stays a defect. Matching on the reason tag alone would have reported the wrong conflict; name your constraints and match on them.

- **Use `Effect.mapError`, not `Effect.catchCause`, at the repository seam.** `catchCause` also captures defects and interruption, so a programming bug would be reported as a routine storage failure and a shutdown could be swallowed.
- **Interpret absence per operation.** A missing lookup can mean `404`; no row from this unconditional `insert … returning` is an invariant failure. A timeout is neither.
- **Decoding happens after execution.** Even a `SchemaError` can follow a committed write here. If a malformed returned row must undo the insert, use `sql.withTransaction(insert(employee))` **before** mapping its error. A response lost after commit still needs a durable request id and a way to recover the original outcome; a `409` alone cannot distinguish a replay from a different create.
- **Decide what an unknown request field means.** The default drops undeclared fields. Use `.annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })` to reject them in this body without tightening headers or query parameters. This affects both server decoding and client encoding ([HttpApi](../interfaces/http-api#httpapi)).
- **Split the schemas the moment they diverge.** One `Employee` for the endpoint and the row decoder is honest while the public shape and the table coincide. When the table gains an internal column, or a field is renamed, keep a row schema for `SqlSchema` and a DTO for the endpoint, and map between them in the repository — the public contract must not move because a column did.
- The status table behind these choices is in [HttpApi status mapping](../interfaces/http-api#status-mapping-is-part-of-the-contract); repository error normalization is in [SqlError](../interfaces/sql#sqlerror); making related writes atomic, and delivering side effects only after commit, is the [transactional write with outbox recipe](transactional-write-with-outbox).

## Proving the boundary

The runnable file tests a successful create and list, not the conflict path or network behavior. Exercise the variation with different ids and the same email, then with the same id and different emails. Only the first case should decode as `EmployeeEmailTaken`. For malformed payloads, a typed client can fail locally before dispatch. Send a raw request through `HttpRouter.toWebHandler` and assert both the `400` and that a counting repository fake was never called; see [What each test ring proves](../interfaces/http-api#what-each-test-ring-proves). Re-run repository tests on the production driver to check constraint names and decoded row types.

## Common wrong alternative

Do not cast driver rows to `Employee`, manually parse JSON in handlers, interpolate untrusted SQL text with string concatenation, or define separate request/response/database interfaces that silently drift. Parameterize values with the `sql` tag, decode every untrusted boundary with Schema, and map only intentional database failures into declared endpoint errors; unexpected invariant failures should remain visible.
