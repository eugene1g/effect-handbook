// A transactional RPC fails its transaction. A workflow activity can store a failed Exit successfully.
import { PgliteClient } from "@effect/sql-pglite"
import assert from "node:assert/strict"
import { Effect, Layer, Result, Schema } from "effect"
import { ClusterSchema, ClusterWorkflowEngine, Entity, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import { Rpc } from "effect/rpc"
import { SqlClient, SqlError } from "effect/sql"
import { Activity, Workflow } from "effect/workflow"

const decline = (name: string) => Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`INSERT INTO attempts VALUES (${name})`.pipe(Effect.orDie)
  return yield* Effect.fail("declined")
})

const Orders = Entity.make("Orders", [Rpc.make("submit", {
  payload: { id: Schema.String }, primaryKey: ({ id }) => id, error: Schema.String
})]).annotateRpcs(ClusterSchema.Persisted, true).annotateRpcs(ClusterSchema.WithTransaction, true)

const Approval = Workflow.make("Approval", {
  payload: { id: Schema.String, savepoint: Schema.Boolean },
  idempotencyKey: ({ id }) => id,
  error: Schema.String
})

const workflow = Approval.toLayer(({ savepoint }) => Activity.make({
  name: "submit",
  error: Schema.String,
  execute: Effect.gen(function*() {
    if (!savepoint) return yield* decline("activity")
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(decline("savepoint")).pipe(Effect.catchIf(SqlError.isSqlError, Effect.die))
  })
}).annotate(ClusterSchema.WithTransaction, true))

const runner = SingleRunner.layer({ runnerStorage: "memory", shardingConfig: { shardsPerGroup: 1 } }).pipe(
  Layer.provide(Digest.layerWebCrypto)
)
const services = Layer.merge(
  Orders.toLayer({ submit: () => decline("rpc") }),
  workflow.pipe(Layer.provideMerge(ClusterWorkflowEngine.layer))
).pipe(Layer.provideMerge(runner), Layer.provideMerge(PgliteClient.layer()))

await Effect.runPromise(Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE attempts (name TEXT NOT NULL)`
  const order = (yield* Orders.client)("order")
  const rejected = Result.fail("declined")
  assert.deepEqual(yield* Effect.result(order.submit({ id: "rpc" })), rejected)
  assert.deepEqual(yield* Effect.result(Approval.execute({ id: "a", savepoint: false })), rejected)
  assert.deepEqual(yield* Effect.result(Approval.execute({ id: "b", savepoint: true })), rejected)
  assert.deepEqual(yield* sql`SELECT name FROM attempts`, [{ name: "activity" }])
}).pipe(Effect.provide(services), Effect.timeout("20 seconds")))

console.log(JSON.stringify({
  target: "effect@4.2.1",
  probes: 1,
  checks: ["workflows-durable-execution: a typed activity failure commits writes unless an inner transaction rolls them back, unlike a failed entity RPC"]
}))
