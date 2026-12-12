# Cluster & Sharding

When two managers charge raises to `dept-eng`, **routing**, **delivery** and **state** are separate problems. Sharding routes both commands to one live department. A persisted RPC with durable message storage lets a new owner recover an unanswered command. Neither saves the department's in-memory budget: to keep that across restarts, store the balance or rebuild it from durable records.

> **Note:** The spine: **Entity** defines an addressable actor and its RPC protocol. **Sharding** routes every message. **Runner**/**Runners** host shards and talk to each other. **MessageStorage** makes delivery durable. **Singleton**, **Snowflake**, **EntityProxy**, **ClusterCron**, **ShardingConfig** hang off those four. Define entities, merge their layers, provide a cluster layer.

> **Official example:** Effect's release-matched [`ai-docs` cluster example](https://github.com/Effect-TS/effect/tree/effect%404.2.1/ai-docs/src/80_cluster) defines and runs a distributed entity.

> **Warning:** The entire cluster surface lives under `effect/cluster`. APIs may shift between minor versions. Pin your version and re-check signatures when you upgrade. Transport entrypoints (`NodeClusterSocket`, `NodeClusterHttp`) come from `@effect/platform-node`; `@effect/platform-bun` and `@effect/platform-deno` ship the matching `BunCluster*` / `DenoCluster*` modules. The experimental `@effect/platform-cloudflare` runs the same entities and workflows on Cloudflare Durable Objects instead of runners (see [Running on Cloudflare Durable Objects](#running-on-cloudflare-durable-objects)).

> **Note:** The socket and HTTP/WebSocket runner transports serialize runner-to-runner traffic with `SchemaBinary` by default (`serialization: "binary"`); `"ndjson"` (newline-delimited JSON) is the interoperable alternative when you need a text wire format. Every runner **and** every client-only node of one cluster must agree on this setting. See [Transport options](#transport-options).

## Entity

`effect/cluster` — unstable

An `Entity` gives a stable *type name* and an *RPC protocol* to a family of values addressed by id. `Entity.make("Department", [RecordRaise, GetBudget])` declares a kind called Department, keyed by string id, with those RPCs. The cluster picks a shard for each id and routes requests to the owning runner.

Each live instance processes requests sequentially by default. Different ids can run in parallel. Raising `concurrency` or using `Rpc.fork` allows overlap even for one id, so a separate read, check and write may race. Use an atomic `Ref.modify` for one in-memory decision or a conditional database update for a durable one. Idle instances are *passivated*: stopped, state dropped, then recreated on demand.

Define the protocol with `Rpc.make`, register handlers with `entity.toLayer(...)`, get a typed client with `entity.client`. The handler builder is a normal `Effect.gen` that can allocate per-instance state and close over it.

```ts
import { BigDecimal, Effect, Ref, Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

// 1. Define the protocol — two RPCs, each a plain Rpc.make. A department owns
//    its slice of the merit budget; you draw it down by recording raises.
const RecordRaise = Rpc.make("RecordRaise", {
  payload: { employeeId: Schema.String, amount: Schema.BigDecimal },
  success: Schema.BigDecimal // remaining budget after the raise
})
  // With durable MessageStorage this saves the request, not the budget Ref.
  .annotate(ClusterSchema.Persisted, true)

const GetBudget = Rpc.make("GetBudget", {
  success: Schema.BigDecimal
})

// 2. The entity is just a named bundle of RPCs.
const Department = Entity.make("Department", [RecordRaise, GetBudget])

// 3. Register handlers as a Layer. The builder runs once per live instance,
//    so the Ref is this department's private, in-memory merit budget.
const DepartmentLayer = Department.toLayer(
  Effect.gen(function*() {
    const budget = yield* Ref.make(BigDecimal.fromBigInt(250_000n))

    return Department.of({
      RecordRaise: ({ payload }) =>
        Ref.updateAndGet(budget, (b) => BigDecimal.subtract(b, payload.amount)),
      // Rpc.fork opts a single handler out of the default sequential
      // execution so budget reads can run concurrently with writes.
      GetBudget: () => Ref.get(budget).pipe(Rpc.fork)
    })
  }),
  // Passivation: if idle this long, stop the instance and recreate on demand.
  { maxIdleTime: "5 minutes" }
)
```

`entity.client` yields a function from id to a typed RPC client. Calling `departmentFor("dept-eng")` gives the exact methods of the protocol — payloads and results checked against schemas.

```ts
import { BigDecimal, Effect } from "effect"

const program = Effect.gen(function*() {
  const departmentFor = yield* Department.client
  const engineering = departmentFor("dept-eng")

  const remaining = yield* engineering.RecordRaise({
    employeeId: "emp-42",
    amount: BigDecimal.fromBigInt(8_000n)
  })
  yield* Effect.log(`engineering merit budget remaining: ${BigDecimal.format(remaining)}`)
})
```

**Try passivation.** The first call returns `242000`. After passivation, `GetBudget` reads `250000` again: the builder allocated a fresh `Ref`. And calling `RecordRaise` twice is two commands because this RPC has no `primaryKey`. For a real budget, key each approval as in [EntityProxy](#entityproxy) and commit its debit with its reply as in [MessageStorage](#messagestorage).

> **Tip:** `toLayer` is the idiomatic path. For actor purists who want to own the message loop, `toLayerQueue` hands a `Queue.Dequeue` of request envelopes plus a `Replier` (`succeed`/`fail`/`failCause`/`complete`). Same delivery guarantees, lower-level control. Pipe the work for one request through `replier.withParentSpan(request)` so its spans nest under that request's RPC server span instead of the queue loop's; for a unary request, work run after replying may use an ended span.

**What happens when a handler dies?** On a runner the default is fatal to the instance: log the defect, wait, rebuild and redeliver in-flight requests. A typed failure instead answers the request. `disableFatalDefects: true` reports a defect on that call without restarting the instance. Choose this only if its in-memory state remains usable.

- **Backoff is per instance.** A completed request resets it. When `defectRetryPolicy` ends, the default schedule takes over (500 ms growing 1.5×, capped at 10 seconds). A finite custom policy does **not** bound restarts. Handler construction failures also retry. Interrupts received during rebuild are retained unless the request is server-uninterruptible.
- **Lifetime.** `toLayer` accepts `maxIdleTime` (default one minute on runners), `concurrency`, `mailboxCapacity`, `mailboxMetrics` and `spanAttributes`. A request racing idle retirement can run on the instance or its successor. `Entity.CurrentAddress` identifies the current type, id and shard. `Entity.keepAlive(true)` pins an instance via a persisted request on runners, or via `Entity.KeepAliveHandler` when provided, as on Cloudflare. Re-activation after a restart still builds fresh state.
- **Testing.** `Entity.makeTestClient(entity, layer)` builds an in-memory client without transport. It honors `disableFatalDefects`; without it one defect also fails other pending calls on that id in the test. Use a runner to test redelivery.

> **Note:** Handlers resolve services from the context in which the entity is *registered* — what you provide to the `entity.toLayer(...)` layer wins. Services that were only present when `Sharding` itself was constructed remain a fallback, not an override.

**Reach for it when** you have per-key state that you want distributed across machines while keeping each key's logic single-threaded and addressable.

## Sharding

`effect/cluster` — unstable

The routing brain of the cluster; every entity client implicitly depends on it. `Sharding` decides which shard owns a given entity id, tracks shards belonging to the local runner, sends each message to a local handler or across the wire to the owning runner. Also registers entities and singletons, mints runner-local snowflake ids, and polls durable storage for persisted work.

**Mental model.** Entity ids are hashed into a fixed number of *shards* per group; shards are spread across healthy runners using a consistent hash ring weighted per runner. When you send to `dept-eng`, Sharding computes its `ShardId`, looks up the owning runner, and routes. When runners join or leave, shards are reassigned and entities migrate — client code never changes. You almost never call `Sharding` methods directly; provide its layer and let `Entity` and `Singleton` drive it.

```ts
import { Layer } from "effect"
import { NodeClusterSocket } from "@effect/platform-node"
import type { SqlClient } from "effect/sql"
import { Sharding } from "effect/cluster"

declare const SqlClientLayer: Layer.Layer<SqlClient.SqlClient>

// The transport entrypoint wires Sharding to a socket runner, SQL-backed
// message + runner storage, ping-based health, and env-driven config.
// You provide a SqlClient; you get a full cluster node.
const ClusterLayer = NodeClusterSocket.layer().pipe(
  Layer.provide(SqlClientLayer)
)

// Your entity layers depend on Sharding; provide the cluster layer to satisfy
// that dependency and you have a running runner.
declare const DepartmentLayer: Layer.Layer<never, never, Sharding.Sharding>

const RunnerProgram = DepartmentLayer.pipe(Layer.provide(ClusterLayer))
```

Service interface: `registerEntity` and `registerSingleton` (called under the hood by `Entity.toLayer` / `Singleton.make`), `makeClient` (called by `entity.client`), `getShardId`, `hasShardId`, `getSnowflake`, `isShutdown`, `getRegistrationEvents` (live stream of local registrations), `pollStorage` to force a durable read. Building the layer value above starts nothing until you provide it to a running program or launch it.

A local send that is waiting for an entity type to register is bounded: once the shared runner-registration deadline elapses, it fails with an `Entity type ... not registered` defect instead of waiting forever, and a send to a still-unregistered dynamic entity type fails immediately once that deadline has passed.

> **Tip:** A process whose `ShardingConfig.runnerAddress` is `None` joins as a *client*: it can send messages but hosts no shards. Use the `layerClientOnly` variants on transport modules.

### Transport options

`NodeClusterSocket.layer(options?)` and `NodeClusterHttp.layer({ transport, ...options })` (and the Bun and Deno equivalents) take the same option set. Every runner **and** every client-only node of one cluster must agree on the serialization.

| Option | Default | Meaning |
| --- | --- | --- |
| `transport` (`NodeClusterHttp` only, required) | — | `"http"` or `"websocket"` between runners. |
| `serialization` | `"binary"` | `"binary"` = `RpcSerialization.layerSchemaBinary` (schema-derived frames); `"ndjson"` = newline-delimited JSON. This is the runner wire format, so it is a deployment-wide choice. |
| `serializationMaxBufferSize` | 16 MiB | Largest frame (`"binary"`) or buffered line (`"ndjson"`) a runner accepts; `"unbounded"` removes the limit. Raise it deliberately — it bounds memory per connection. |
| `clientOnly` | `false` | `true` builds a node that sends but hosts no shards and opens no server. |
| `storage` | `"sql"` | `"sql"` = `SqlMessageStorage` + `SqlRunnerStorage` (requires a `SqlClient`); `"local"` = no message persistence and in-memory runner storage (single process only); `"byo"` = you provide `MessageStorage` and `RunnerStorage`. |
| `runnerHealth` | `"ping"` | `"k8s"` reads pod readiness instead (`runnerHealthK8s: { namespace, labelSelector }`). |
| `shardingConfig` | — | Partial `ShardingConfig` merged over the environment-derived values. |

```ts
import { Layer } from "effect"
import { NodeClusterSocket } from "@effect/platform-node"
import type { SqlClient } from "effect/sql"

declare const SqlClientLayer: Layer.Layer<SqlClient.SqlClient>

// Pin to "ndjson" when a deployment needs a text wire format instead of the
// binary default — every runner and client-only node must agree.
const TextWireCluster = NodeClusterSocket.layer({
  serialization: "ndjson",
  serializationMaxBufferSize: 8 * 1024 * 1024,
  shardingConfig: { maxResidentEntities: 5_000 }
}).pipe(Layer.provide(SqlClientLayer))
```

> **Deployment warning:** the RPC request envelope that carries runner traffic gained an optional `discard` field (a discarded call now completes when the receiver acknowledges it), which changes the `"binary"` (SchemaBinary) frame fingerprint. Runners and client-only nodes on binary serialization cannot be mixed across that change; upgrade them together, and rehearse any rolling upgrade on a mixed-version pair first.

This setting selects the **runner wire format**. It does not migrate the JSON-encoded payloads and exits in `SqlMessageStorage`. Test both an old stored message and a live runner pair on upgrade. For the serialization layers see [RPC](../interfaces/rpc).

### Rebalance and shutdown behavior

- **Shard assignment comes from `HashRing`** (the stable `effect/HashRing` module): one ring per shard group, each runner added with its `weight`. An eligible runner sitting at the first ring position is not skipped once other runners have reached their allocation quota.
- **A persisted call never fails just because ownership is moving.** The caller keeps waiting on message storage; only a shutdown of the caller's own runner ends the wait, and it does so by interruption (see [EntityProxy](#entityproxy)).
- **Teardown bookkeeping is bounded.** Whether an interrupt is "transient" is decided from live teardown state — entity, shard, singleton, entity type, or node shutdown — rather than from a growing set of fiber ids, so mass passivation does not leak memory.
- **Handoff drains before release.** Shutdown stops acquiring new shards and hands them off one at a time after their entities and singletons stop. The wait is bounded; on timeout, `releaseAll` attempts to release remaining locks. Interrupts and stream acknowledgements still reach work draining on the previous owner. Volatile requests arriving during handoff wait at most `shardLockExpiration`; persisted outgoing requests are stored even while a locally assigned shard is still waiting for its lock.
- **Shutdown abandons callers instead of waiting them out.** A workflow or other durable caller waiting on a persisted request that has not started is abandoned during runner shutdown, so the request replays under the next owner instead of holding shutdown for `entityTerminationTimeout`. With `preemptiveShutdown: false`, entities drain before the runner is marked as shutting down, so such a caller still waits for `entityTerminationTimeout`.
- **A runner that lost a shard does not write its reply.** Before storing the final reply of a persisted request, the runner refreshes its shard locks and checks that the shard is still among them; if not, the request is left for the shard's new owner.
- **Stalled forced releases are visible.** A forced shard release still pending after `shardLockExpiration` logs a warning naming the shards and the pending entity types and singletons, repeated every `max(shardLockExpiration, 30 seconds)`; the `shardsReleasing` gauge in [`ClusterMetrics`](#clustermetrics) counts shards still being released. Teardown and lock release must still finish before the shard is reacquired.
- **Batch shard handoff during scale-up with `runnerJoinDebounce`.** By default (`0`) every runner join republishes assignments immediately, so a surge deployment can move a shard once per join. Set `ShardingConfig.runnerJoinDebounce` to add joining runners only after the healthy runner set has stayed unchanged for that duration (at most four times the duration after the first pending join). Runners that already hold shards and leave or become unhealthy are still published immediately. While joins are pending, runners take no new shards, so a shard can stay unlocked briefly.
- **Persisted messages are read as soon as their entity type registers**, rather than at the next `entityMessagePollInterval`.
- **A runner that cannot refresh its shard locks steps aside.** If lock refreshes keep failing for `shardLockExpiration`, the runner unregisters itself until lock storage recovers, so peers can take over its shards instead of leaving them unavailable while its heartbeat still succeeds.
- **Rebalancing does not stall workflow activities.** Once in-flight activities complete during a shard release, workflows waiting on them proceed instead of waiting out `entityTerminationTimeout`.
- **Process death skips finalizers.** Entity finalizers and `Entity.keepAlive` scopes run on graceful passivation and shutdown only; recovery after a kill relies on runner health checks, shard-lock release or expiry (`shardLockExpiration` defaults to 35 seconds), and redelivery of persisted messages — never on cleanup code having run.

**Reach for it when** building cluster tooling or custom routing. Otherwise, provide its *layer*.

### Running on Cloudflare Durable Objects

`CloudflareCluster.layer` from the experimental [`@effect/platform-cloudflare`](../interfaces/platform-runtime-hosts#platform-packages) package provides `Sharding`, `WorkflowEngine`, and `PersistedQueueFactory` without runners, shard locks, or an external database. Each entity id is its own Durable Object, which persists the entity's mailbox and replies in its own SQLite storage. Entity, `Rpc`, `ClusterSchema`, `Workflow`, `Activity`, `DurableDeferred`, and `DurableQueue` definitions stay the same; only the cluster layer changes.

```ts
// @effect-diagnostics experimentalApiUsage:off
import { CloudflareCluster } from "@effect/platform-cloudflare"
import { Effect, Layer, Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

// The four same-Worker Durable Object namespace bindings from wrangler.jsonc.
type Namespace = CloudflareCluster.LayerOptions["entityNamespace"]
declare const env: {
  readonly CLUSTER_ENTITY: Namespace
  readonly CLUSTER_WORKFLOW: Namespace
  readonly CLUSTER_QUEUE: Namespace
  readonly CLUSTER_SINGLETON: Namespace
}

const Counter = Entity.make("Counter", [
  Rpc.make("Increment", {
    payload: { hitId: Schema.String },
    primaryKey: ({ hitId }) => hitId,
    success: Schema.Number
  })
]).annotateRpcs(ClusterSchema.Persisted, true)

const CounterLayer = Counter.toLayer(Effect.gen(function*() {
  // Same SQLite database, separate commits: redelivery must not count a hit twice.
  const sql = yield* CloudflareCluster.DurableObjectSqlClient.orDie
  yield* sql`CREATE TABLE IF NOT EXISTS hits (id TEXT PRIMARY KEY)`.pipe(Effect.orDie)
  return Counter.of({
    Increment: ({ payload }) =>
      Effect.gen(function*() {
        yield* sql`INSERT INTO hits (id) VALUES (${payload.hitId}) ON CONFLICT (id) DO NOTHING`
        const rows = yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM hits`
        return rows[0]?.n ?? 0
      }).pipe(Effect.orDie)
  })
}))

const ClusterLayer = CounterLayer.pipe(
  Layer.provideMerge(CloudflareCluster.layer({
    entities: [Counter], // every entity type this Worker serves
    entityNamespace: env.CLUSTER_ENTITY,
    workflowNamespace: env.CLUSTER_WORKFLOW,
    queueNamespace: env.CLUSTER_QUEUE,
    singletonNamespace: env.CLUSTER_SINGLETON
  }))
)
```

- **Deployment shape.** The Worker entry module re-exports the four classes from `@effect/platform-cloudflare/CloudflareDurableObjects` (`ClusterEntity`, `ClusterWorkflow`, `ClusterDurableQueue`, `ClusterSingleton`), and `wrangler.jsonc` binds each as a SQLite-backed class. These objects only accept calls through the same-Worker bindings and reject a direct `fetch`, so do not route public traffic to them. When the layer is built asynchronously, register it with `CloudflareDurableObjects.setInitializer(env => ...)`; every cold object waits for it, and it must finish within 15 seconds and tolerate running more than once per isolate. `AlchemyCloudflareCluster.make` (subpath import, optional `@alchemy.run/cloudflare` peer) replaces the class exports, bindings, and initializer when you deploy with Alchemy; its `jurisdiction` option (for example `"eu"`) restricts all four bindings to a Cloudflare jurisdiction. Opting in does not migrate existing objects, and parent-workflow wakes, scheduled replies, and keep-alives stay within the caller's jurisdiction.
- **Routing and delivery.** `Entity.client` encodes `(type, id)` into a Durable Object name and calls `getByName`; an entity type missing from `entities` fails in the Worker before any object is contacted. Persisted requests are stored before they run, deduplicated by primary key, and replayed after an eviction or deploy by an alarm. Non-persisted RPCs are best effort and can be lost when the object hibernates or crashes.
- **Different defaults.** Handler defects are always request-local (as if `disableFatalDefects` were `true`), and `maxIdleTime` and `mailboxCapacity` are accepted but ignored: hibernation owns idle objects and the mailbox holds at most 4096 requests. `concurrency`, `defectRetryPolicy`, and `spanAttributes` apply. An interruptible streaming request whose client acknowledges no chunk for 5 minutes is cancelled, running its handler's finalizers, when it is not persisted; a persisted one is suspended so the object can hibernate, and resumes from storage on the next acknowledgement or retry. A client stream fails with `PersistenceError` when an acknowledgement returns no replies. `Entity.keepAlive` pins an object through an alarm re-armed every `keepAliveHeartbeat` (default 30 seconds), which is also how a kept-alive entity comes back after a restart.
- **Singletons and `ClusterCron` run only when woken.** Nothing starts them on deploy: a Worker Cron Trigger calls `env.CLUSTER_SINGLETON.getByName("Singleton/<name>").wake()`, which runs the singleton effect once, so do not write it as a forever loop. For a `ClusterCron`, wake the seed singleton named by `CloudflareCluster.clusterCronSingletonName(name)`; later runs schedule themselves.
- **`DurableObjectSqlClient`** (configure its query identifier and result-column transforms with the layer's `durableObjectSqlClient` option) is a separate tag from `SqlClient.SqlClient`, so a Worker-wide database (D1, say) stays reachable inside handlers. Tables named `cluster_*` are reserved, a row is capped at 2 MB, and a `withTransaction` holds the object's input gate closed, so keep timers and I/O out of the transaction.
- **Out of scope.** Shards, shard locks, runners, and `MessageStorage`/`RunnerStorage`/`RunnerHealth` as replaceable services do not apply; the layer provides no `MessageStorage`, so [`MessageRetention`](#messageretention) cannot be used. `Sharding.getSnowflake` dies (request ids are UUIDv7), and `PersistedQueue.layerCleanup` fails. The workflow engine makes `DurableClock.sleep` durable unless you pass an explicit `inMemoryThreshold` (see [Workflows & Durable Execution](workflows-durable-execution#durableclock)).

## Singleton

`effect/cluster` — unstable

`Singleton.make(name, effect)` registers a background effect with Sharding. Its name hashes to a shard; the owner starts the fiber. A graceful handoff interrupts it on the old node and starts it again on the new one. This coordinates **placement**, not exactly-once side effects: the next owner starts from the beginning, and a paused former owner may still write. Store progress and protect writes at the destination.

```ts
import { Effect, Schedule } from "effect"
import { Singleton } from "effect/cluster"

// The current owner reads durable state. Broadcasting the same version again must be safe.
const CompFreezeCoordinator = Singleton.make(
  "comp-freeze-coordinator",
  Effect.log("checking comp-freeze flag and broadcasting to departments...").pipe(
    // ... read the freeze flag, fan out to each Department entity ...
    Effect.repeat(Schedule.spaced("30 seconds"))
  ),
  { shardGroup: "default" }
)
```

> **Warning:** Failures from the effect are converted to *defects* — handle expected errors inside the effect if it should keep running. An effect that simply *completes* is held until ownership moves or the layer closes (wrap long-running work in `Effect.forever`). Registering the same name in the same shard group twice dies at registration.

**Reach for it when** you need a cluster-wide daemon with failover and can safely restart it on a new owner.

## Runner

`effect/cluster` — unstable

Metadata describing one process that can host shards. A `Runner` is a `Schema.Class` bundling a `RunnerAddress`, the shard `groups` it participates in, and a relative `weight` used when distributing shards.

**Mental model.** A row in the cluster's membership table. Each runner's address is added to its groups' hash rings with `weight` as its relative share, not a precise count of shards or traffic. Structurally compared and hashed by address + weight; serializes to/from JSON for exchange between nodes.

```ts
import { Runner, RunnerAddress } from "effect/cluster"

// A runner that hosts the "default" and "merit-cycle" groups, weighted 2x so it
// targets twice the share of a runner with weight 1.
const self = Runner.make({
  address: RunnerAddress.make("10.0.0.4", 34431),
  groups: ["default", "merit-cycle"],
  weight: 2
})
```

**Reach for it when** building custom membership or storage backends. Standard deployments get `Runner` values constructed by the transport layer from `ShardingConfig`.

## Runners

`effect/cluster` — unstable

The node-to-node communication service. Where `Sharding` *decides* where a message goes, `Runners` *delivers* it. Can ping a runner, send a request or control envelope to a remote runner, notify a runner that work is waiting, and mark a runner address unavailable. Persisted notifications recover replies from storage; discarded volatile messages complete after delivery instead of waiting for an entity reply.

**Mental model.** The RPC transport between cluster members, expressed as its own `RpcGroup` (`Runners.Rpcs`). When a department lives on another machine, Sharding asks `Runners` to forward the envelope; the remote `RunnerServer` feeds it back into its own Sharding. Implementations: `layerNoop` (single-process, no networking), and the RPC-backed one driven by transport modules.

> **Note:** Configure `Runners` by choosing a transport layer. `SingleRunner.layer` and `TestRunner.layer` use `Runners.layerNoop`; `SocketRunner` / `HttpRunner` (via `NodeClusterSocket` / `NodeClusterHttp`) wire the RPC-backed version over real socket or HTTP/WebSocket. The pluggable seam is `Runners.RpcClientProtocol`. The platform transport layers choose the RPC serialization for that protocol (`SchemaBinary` by default, NDJSON on request — see [Transport options](#transport-options)).

**Reach for it when** implementing a new cluster transport. Otherwise, pick a runner layer.

## MessageStorage

`effect/cluster` — unstable

`ClusterSchema.Persisted` selects the storage path. With durable `MessageStorage` the runner saves the request before processing, then saves its replies. A new owner reads unprocessed messages for its shards. If the old owner debited a budget but did not save a reply, the new owner may **repeat** that debit. Use a transaction or an idempotent write.

- **noop / layerNoop** — Volatile delivery only. A `Persisted` send through runner `Sharding` without storage dies rather than falling back to volatile delivery.
- **MemoryDriver / layerMemory** — Used by `TestRunner`. History lasts only for the store's lifetime, not necessarily the whole process.
- **SqlMessageStorage** — Encodes envelopes and reply chunks into SQL tables, with migrations and deduplication. Verify dialect and transaction support with the deployed driver.

**Deduplication is by identity, not payload equality.** For a keyed RPC the stored key joins entity type, entity id, RPC tag and payload primary key with `/`; use unambiguous components. A second call with the same key but a different amount can receive the **original** reply. Without a primary key each fresh invocation is distinct. `SaveResult.Duplicate` carries `originalId` and an optional `lastReceivedReply`: if work is still underway there may be no reply yet.

**Transactional replies.** On a persisted unary RPC, `.annotate(ClusterSchema.WithTransaction, true)` (default `false`) uses the storage transaction. With `SqlMessageStorage` and writes on the same `SqlClient`:

| Outcome | What a retry can observe |
| --- | --- |
| Handler succeeds with an encodable result | The business writes and success reply commit together. A discarded persisted send inside the transaction wakes the recipient after commit. |
| Handler succeeds but its result fails encoding | Storage can save a defect reply instead. The business writes can still commit. If invalid output must roll back the writes, check it against the reply codec inside the handler. |
| Typed failure or non-fatal defect | Writes roll back; the runner stores the failure **after** rollback. A duplicate can retrieve that failure. |
| Reply save or commit reports an error | Recover a stored success if commit actually happened; otherwise replay the request. Retrying just the save inside an aborted transaction could publish a false success. |

This depends on a transactional storage implementation. Stream chunks are saved and delivered immediately, even on later rollback. A handler returning a `Deferred` commits **before** the reply is saved. A volatile RPC saves no reply. A [workflow activity](workflows-durable-execution#activity) can return a failed `Exit` inside a **successful** RPC result. And external HTTP writes are never part of this SQL transaction.

**Runner polls claim only what they return.** `unprocessedMessages(shardIds, { limit?, addresses? })` accepts a limit (the runner supplies `unprocessedMessageBatchSize`) and an address filter. This lets a runner at its residency cap keep serving resident entities; new addresses wait for a free slot. The in-memory driver applies the same ten-minute claim window as SQL. `resetRequests(ids)` releases individual claims without changing processed state or replies; `resetAddress`, `resetAddresses` and `resetShards` reset larger sets.

**Fresh local replies skip storage reads.** A fresh persisted request owned by the local runner is answered from a reply handler registered before the request is saved. Duplicates and streams still read their replies from storage, and a dropped reply handler falls back to storage immediately.

> **Migration:** custom `MessageStorage` and `MessageStorage.Encoded` implementations must add `requestsForAddress({ address, tag })`: return every saved request (`Envelope.PartialRequestEncoded`), processed or not and from any shard, whose entity type, entity id, and tag match **exactly** (case included; the shard id is ignored, as in `clearAddress`). The workflow engines use it to wake every parent awaiting a shared child execution. `noop` returns `[]`. `SqlMessageStorage` adds migration `0006_address_index`, an `(entity_type, entity_id, tag)` index on the messages table (a 128-character prefix of `entity_id` on MySQL); with split roles, run `layerMigrations` before rolling out runners.

**Custom backends.** `MessageStorage.makeEncoded(encoded)` lifts an `Encoded` driver (strings and bytes) into the typed service. The driver contract's reset operation is the batched `resetAddresses(addresses)`, so a hand-written driver must implement that form. A custom `registerReplyHandler` must register its handler as soon as the effect starts; the fresh-reply path above depends on it. The contract also includes `deleteProcessed({ entityType, completedBefore, limit })`, used by [MessageRetention](#messageretention): delete, atomically, up to `limit` requests of that entity type whose `WithExit` reply id is timestamped before `completedBefore` (Unix milliseconds), with every message and reply sharing their request id, and return the count; rows locked by another transaction may be left for a later call. `noop` implements it as a no-op that returns `0`. `SqlMessageStorage.makeEncoded({ prefix? })` returns the SQL `Encoded` driver on its own (after running migrations) when you want to wrap or compose it; `SqlMessageStorage.makeEncodedStorage({ prefix? })` does the same without migrations or startup SQL.

**Without `MessageStorage` (`noop`/`layerNoop`), completed request ids are not retained.** Redelivering a request id that already completed re-runs it instead of failing with `AlreadyProcessingMessage` — that dedup guarantee needs real storage.

**Reach for it when** you mark RPCs `Persisted`. Pick `SqlMessageStorage` in production, `layerMemory` in tests.

## MessageRetention

`effect/cluster/MessageRetention` — unstable

Bounds the storage of a persisted entity. `MessageStorage` keeps every persisted request and its replies so that duplicates get the stored answer and interrupted work can resume; for a long-lived entity type that table only grows. `MessageRetention.make({ entity, retention, interval?, shardGroup? })` returns a `Layer<never, never, Sharding | MessageStorage>` that registers a [singleton](#singleton) (named `effect/cluster/MessageRetention/<entity type>`) which deletes the entity type's completed requests once their final reply is older than `retention`.

```ts
import { Effect, Layer, Schema } from "effect"
import { ClusterSchema, Entity, MessageRetention } from "effect/cluster"
import { Rpc } from "effect/rpc"

const PayslipMailer = Entity.make("PayslipMailer", [
  Rpc.make("Send", {
    payload: { payslipId: Schema.String },
    primaryKey: ({ payslipId }) => payslipId
  })
]).annotateRpcs(ClusterSchema.Persisted, true)

// Keep a sent payslip's request and reply for 30 days, so retries and
// duplicate deliveries inside that window still return the stored reply.
const PayslipMailerLive = Layer.mergeAll(
  PayslipMailer.toLayer({ Send: () => Effect.void }),
  MessageRetention.make({ entity: PayslipMailer, retention: "30 days" })
)
```

- **What a run deletes.** Every `interval` (default one minute) the singleton deletes, in batches of 1000 until a batch comes back short, each request whose `WithExit` reply is older than `retention`, together with its acknowledgements, interrupts, and replies. Running requests, and requests reset with `MessageStorage.clearReplies`, are kept. A failed run is logged as a warning and retried at the next interval.
- **Deleting forgets the dedup key.** A request sent again with the same primary key after deletion is a new request and runs the handler again. Choose a retention longer than any client retry window and any reader of stored replies.
- **Not for workflows or `ClusterCron`.** Their entities rely on stored replies to know which steps already ran; deleting them would re-run work.
- **Deploy it everywhere.** The singleton runs in `shardGroup` (default `"default"`), not the entity's shard group; include the layer on every runner that can own that group so the cleanup survives shard moves.
- **SQL storage.** `SqlMessageStorage` adds a retention index through its migrations. On MySQL the delete needs MySQL 8.0.1+ or MariaDB 10.6+ (`SKIP LOCKED`) and `binlog_format` `ROW` or `MIXED`; otherwise every run fails and is logged. When the delete runs inside a caller's transaction on MySQL before 8.0.20 or on MariaDB, that transaction must be READ COMMITTED or it can deadlock with a concurrent reply.
- **Needs a real `MessageStorage`.** With `noop` storage nothing is retained, so there is nothing to delete; the Cloudflare runtime does not provide `MessageStorage` (see [Running on Cloudflare Durable Objects](#running-on-cloudflare-durable-objects)).

**Reach for it when** a persisted entity type handles an unbounded stream of distinct requests and you can name how long a duplicate must still be recognised.

## Snowflake

`effect/cluster` — unstable

A `Snowflake` is a branded `bigint`: milliseconds since a 2025 epoch, a 10-bit machine id, then a 12-bit sequence. Each `Clock`-backed generator absorbs backward drift and advances its logical time after 4096 ids per millisecond. Sorting is **approximate** across generators, not a causal order or a reliable wall-clock timestamp.

**Uniqueness requires coordination.** A standalone generator starts with a random machine id. `setMachineId` keeps only 10 bits, so `12` and `1036` select the same slot. Assign distinct slots and avoid reusing a slot while timestamps and counters can overlap, including on restart.

```ts
import { Effect } from "effect"
import { Snowflake } from "effect/cluster"

const program = Effect.gen(function*() {
  const gen = yield* Snowflake.makeGenerator
  const raiseEventId = gen.nextUnsafe()      // a branded, sortable bigint

  // Decode the logical timestamp and machine slot, not a unique runner identity.
  const { timestamp, machineId, sequence } = Snowflake.toParts(raiseEventId)
  const when = Snowflake.dateTime(raiseEventId)  // DateTime.Utc from the id
  yield* Effect.log(`raise event ${raiseEventId} from machine ${machineId} at ${when}`)
})

// Provide it as a service with Snowflake.layerGenerator.
```

Schemas: `SnowflakeFromBigInt` (branded bigint) and `SnowflakeFromString` (decodes/encodes via string, for JSON-safe transport).

**Reach for it when** you need cheap, roughly time-sortable ids and can coordinate the machine slots.

## EntityProxy

`effect/cluster` — unstable

A bridge that exposes a clustered entity to the outside world as a normal RPC service or HTTP API. `EntityProxy.toRpcGroup(entity)` derives an `RpcGroup`; `EntityProxy.toHttpApiGroup(name, entity)` derives an `HttpApiGroup`. Each entity RPC becomes a public operation whose payload gains an `entityId`, plus a fire-and-forget `...Discard` variant.

Normal derived RPC and HTTP request operations include `EntityNotAssignedToRunner` in their typed error channel. The `...Discard` variants do not expose that error. A volatile discard normally acknowledges delivery, not handler success; during teardown an unassigned volatile discard can be abandoned without failing the caller. A persisted discard can return once stored, without waiting for assignment or a reply.

**What `EntityNotAssignedToRunner` means now.** Treat it as *genuine* non-assignment — typically a volatile send that reached a runner which does not own the shard. For a **persisted** message, the transient states of a rebalance no longer surface as errors:

| Situation while a caller awaits a persisted reply | Caller observes |
| --- | --- |
| The entity moves to another runner, or is shut down before replying | Nothing — the caller keeps waiting and receives the reply from message storage once the next owner has processed the request. |
| The **local** runner (the one hosting the caller) is shutting down | The call is **interrupted**, not failed: the request is already durable and will be served by the next owner. Do not map this interrupt to a domain error or a retry. |
| The runner is at `maxResidentEntities` | The send succeeds; the message waits in storage for a free slot. |

**Volatile does not mean fail-fast.** `Sharding` retries `RunnerUnavailable` and `EntityNotAssignedToRunner` at `sendRetryInterval` (default 100 ms). A full mailbox can fail immediately with `MailboxFull`, and non-assignment can still surface during teardown. Bound how long you are willing to wait. No stored reply resolves an ambiguous volatile send.

**A lost connection is not an explicit cancellation.** A persisted request survives a runner connection dropping. Interrupting the calling fiber can instead send an `Interrupt` even for persisted work, except during transient teardown or where `ClusterSchema.Uninterruptible` suppresses it. A caller timeout is not proof the write did or did not happen.

**Mental model.** The entity protocol is internal — it assumes the caller is inside the cluster. EntityProxy wraps it so an external client can hit a plain HTTP endpoint or RPC method. The generated handler (from `EntityProxyServer`) reads `entityId`, grabs the entity client, and forwards the call.

```ts
import { Layer, Schema } from "effect"
import { ClusterSchema, Entity, EntityProxy, EntityProxyServer } from "effect/cluster"
import { Rpc, RpcServer } from "effect/rpc"

const Department = Entity.make("Department", [
  Rpc.make("RecordRaise", {
    payload: {
      id: Schema.String,
      employeeId: Schema.String,
      amount: Schema.BigDecimal
    },
    primaryKey: ({ id }) => id,
    success: Schema.BigDecimal
  })
]).annotateRpcs(ClusterSchema.Persisted, true)

// Derive a public RpcGroup from the entity...
class DepartmentRpcs extends EntityProxy.toRpcGroup(Department) {}

// ...and serve it: the proxy handlers forward each call to the department client.
const ServerLayer = RpcServer.layer(DepartmentRpcs).pipe(
  Layer.provide(EntityProxyServer.layerRpcHandlers(Department))
)
```

**Reach for it when** you have entities behind the cluster wall and need to expose them to external callers over HTTP or RPC without hand-writing a forwarding controller per method.

## ClusterCron

`effect/cluster` — unstable

Distributed scheduled jobs. `ClusterCron.make` turns a `Cron.Cron` schedule into a `Layer` that coordinates one recurring job *across the whole cluster* rather than independently on every node.

**Mental model.** Singleton + Entity in combination. A singleton schedules the *first* run; each run is delivered as a *persisted* entity message whose `DeliverAt` time is the next cron tick, and the handler schedules the one after it. Persistence, single ownership, and message deduplication keep scheduling cluster-wide and failover-safe, but handler execution has at-least-once delivery semantics around crashes. Make the job effect idempotent or transactional. `skipIfOlderThan` stops it from stampeding through missed runs after downtime.

```ts
import { Cron, Effect } from "effect"
import { ClusterCron } from "effect/cluster"

// Kick off the quarterly merit-review cycle at 09:00 on the first day of Jan,
// Apr, Jul, and Oct — coordinated cluster-wide and delivered durably.
// Cron.parseUnsafe throws on a malformed expression; use Cron.parse for a Result.
const QuarterlyReviewKickoff = ClusterCron.make({
  name: "quarterly-review-kickoff",
  cron: Cron.parseUnsafe("0 9 1 1,4,7,10 *"),
  // ... replace this log with the work that creates the MeritCycle and fans out tasks.
  execute: Effect.log("opening the merit-review cycle: seeding budgets, notifying managers..."),
  skipIfOlderThan: "6 hours"
})
```

- **Read the scheduled time from `ClusterCron.CurrentScheduledTime`** inside `execute`; it is available in both modes.
- **Read the effective schedule from `ClusterCron.CronSchedule`** (`{ cron, calculateNextRunFromPrevious, skipIfOlderThan }`, with defaults applied) — inside `execute`, or from the cron entity's protocol annotations with `Context.getOption` when inspecting registered jobs.
- **A failed run is not retried.** In either mode, a run that fails or dies is logged as a warning and the next run is scheduled as usual. To retry typed failures, put `Effect.retry` with its own stopping policy inside `execute`. An *interrupted* run (shutdown, shard move) is still replayed by the next owner.
- **Each run gets its own fiber and scope**: child fibers it forked are stopped and its finalizers have run before the next run is scheduled.
- **Choose how to catch up.** By default (`calculateNextRunFromPrevious: false`) calculate the next tick from now, not each missed tick. With `true`, use the previous scheduled time: one `executor` entity processes the chain sequentially and catches up in order. `skipIfOlderThan` (default one day) skips stale work. Neither mode fences a side effect already dispatched by a failed owner.
- **Failures scheduling the first run are logged and retried**, so a transient error at startup does not leave the cron stopped.

> **Migration:** `ClusterCron` used to retry a failing run in place under `calculateNextRunFromPrevious: true` (blocking later runs until it succeeded or aged past `skipIfOlderThan`). Failed runs are now logged and skipped in both modes; add `Effect.retry` inside `execute` if the job relied on that retry.

> **Migration:** with `calculateNextRunFromPrevious: true`, `Entity.CurrentAddress` inside `execute` no longer identifies the scheduled time (every run shares the executor address); read `ClusterCron.CurrentScheduledTime` instead.

**Reach for it when** you want durable, deduplicated, failover-safe cron scheduling in a multi-node deployment and can make the scheduled effect safe for at-least-once delivery.

## ShardingConfig

`effect/cluster` — unstable

The configuration service for how *this* runner participates: its address, which shard groups it joins, how many shards per group, lock timing, mailbox and passivation limits, poll intervals, and health-check cadence.

**Mental model.** One config object per process, provided as a layer. Most important field: `runnerAddress` — `Some` means "I host shards"; `None` means client-only node. `runnerListenAddress` is the local bind address, defaulting to `runnerAddress`; from the environment it resolves to `None` unless `listenHost` is set, even when `listenPort` is valid — supply `listenHost` to configure a distinct listen address. Other fields tune behavior: `shardsPerGroup` (granularity of distribution), `entityMaxIdleTime` (default passivation), `entityMailboxCapacity`, `*Interval` timings, and shard-lock settings for SQL-coordinated ownership.

```ts
import { ShardingConfig } from "effect/cluster"

// Programmatic config — sensible for tests / explicit setups.
const ConfigLayer = ShardingConfig.layer({
  shardsPerGroup: 300,
  entityMaxIdleTime: "10 minutes",
  entityMailboxCapacity: 4096
})

// Or load it from the environment (HOST, PORT, SHARDS_PER_GROUP, ...).
const FromEnv = ShardingConfig.layerFromEnv()
```

> **Tip:** `layerDefaults` gives stock config; `layerFromEnv` reads a `Config` description for env-var-driven containers. Transport entrypoints default to `layerFromEnv` internally.

> **Note:** `runnerHealthCheckInterval` (default one minute) paces the checks that remove unhealthy runners from shard assignments. They run on one runner, the host of the runner-health singleton, which therefore cannot detect its own crash: that runner leaves assignments only when runner storage stops listing it — for `SqlRunnerStorage`, once its last heartbeat is older than `shardLockExpiration`. Lowering the interval speeds up detection of other runners' crashes only; to bound the singleton host's case, lower `shardLockExpiration`, at the cost of less tolerance for slow lock storage.

### Capacity limits and their defaults

Every limit below is per runner. Environment names are the constant-case form of the field (`MAX_RESIDENT_ENTITIES`, `ENTITY_MAILBOX_CAPACITY`, …).

| Field | Default | What happens at the limit |
| --- | --- | --- |
| `maxResidentEntities` | `10_000` | No new entity is spawned. The storage read loop stops admitting messages for **new** addresses (they stay in storage until a slot frees up) and keeps serving resident ones; a **volatile** send to a new address fails with `MailboxFull`; a **persisted** send still succeeds. `"unbounded"` restores the old behavior and can only be set programmatically — the environment form accepts positive integers only. |
| `unprocessedMessageBatchSize` | `1024` | Upper bound on messages read from storage in one poll; a full batch that delivered work triggers an immediate follow-up read instead of waiting for the poll interval. |
| `entityMailboxCapacity` | `4096` | A request to a resident entity whose mailbox is full fails with `MailboxFull` (volatile) or stays in storage for redelivery (persisted). |
| `entityMaxIdleTime` | 1 minute | Idle instances are passivated, which frees a residency slot. |
| `entityTerminationTimeout` | 15 seconds | Longest wait for an entity to terminate during shutdown or rebalance (chosen to fit inside Kubernetes' default grace period). |
| `runnerJoinDebounce` | `0` (off) | Joining runners wait until the healthy runner set has been quiet for this long before receiving shards (see [Rebalance and shutdown behavior](#rebalance-and-shutdown-behavior)). |
| `entityMailboxMetrics` | `false` | Enables the per-entity `entityMailboxSize` gauge; the per-type `entityMailboxSizeMax` gauge is always on. |

**Size `maxResidentEntities` from memory, not from traffic.** It is a safety valve against an activation storm (for example a cold start draining a large backlog); when it engages, persisted work is delayed rather than lost, so alert on the `entities` gauge from [`ClusterMetrics`](#clustermetrics) approaching the cap and on storage backlog age.

**Reach for it when** tuning cluster behavior, setting a runner's address/groups, or flipping a node into client-only mode.

> **Note:** Merge your entity layers, provide a cluster layer (bundles Sharding + Runners + storage + config), and launch. Swap `NodeClusterSocket.layer()` for `TestRunner.layer` to run the same entities single-process in a test.

```ts
import { Layer } from "effect"
import { NodeClusterSocket, NodeRuntime } from "@effect/platform-node"
import type { SqlClient } from "effect/sql"
import { Sharding } from "effect/cluster"

declare const SqlClientLayer: Layer.Layer<SqlClient.SqlClient>
declare const DepartmentLayer: Layer.Layer<never, never, Sharding.Sharding>

// Production: a real socket runner backed by SQL storage.
const ClusterLayer = NodeClusterSocket.layer().pipe(Layer.provide(SqlClientLayer))

const AppLayer = Layer.mergeAll(DepartmentLayer).pipe(Layer.provide(ClusterLayer))

Layer.launch(AppLayer).pipe(NodeRuntime.runMain)
```

**The supporting cast.** Smaller modules the headline acts lean on — addresses and ids, transport variants, durable backends, errors, metrics, and wire envelopes. Rarely imported directly, but knowing them makes type errors legible.

**Addresses & identifiers**

## EntityAddress

`effect/cluster` — unstable

The full routing target for one entity instance: `entityType` + `entityId` + `shardId`, bundled as a `Schema.Class`. Used by messages, persisted envelopes, and entity managers. Read the current one inside a handler via `Entity.CurrentAddress`.

## EntityId

`effect/cluster` — unstable

A branded `string` — the routing key sharding hashes to pick a shard. `EntityId.make("dept-eng")` brands a raw string. The "which instance" half of an address.

## EntityType

`effect/cluster` — unstable

A branded `string` naming a *family* of entities (e.g., the "Department" in `Entity.make("Department", ...)`). Distinguishes one kind of actor from another before any id is considered.

## RunnerAddress

`effect/cluster` — unstable

A `host` + `port` `Schema.Class` identifying how to reach a runner, with structural equality, hashing, and a stable primary key. `RunnerAddress.make("10.0.0.4", 34431)`.

## ShardId

`effect/cluster` — unstable

The address of a shard inside a group: a string `group` + numeric `id`, rendered as `group:id` at storage/routing boundaries. Entity ids hash into these; runners own sets of them.

## SingletonAddress

`effect/cluster` — unstable

The runtime address of a registered singleton: its `name` paired with the `ShardId` chosen from that name and shard group. Used in registration events and local fiber tracking.

## MachineId

`effect/cluster` — unstable

A branded integer marking the machine component of a runner — the middle bits of a Snowflake. Keeps the value distinct from a plain `number` in APIs.

**Runner transports & health**

## RunnerServer

`effect/cluster` — unstable

Server side of the runner protocol: receives ping/notify/request/stream/envelope messages from other runners and forwards them into local `Sharding`. `layer` is the full server; `layerClientOnly` for nodes that send but do not serve.

A **volatile** (non-`Persisted`) request that is interruptible is bound to the calling runner's connection: on disconnect, the handler is interrupted and its mailbox slot released. Persisted and server-uninterruptible requests are not cancelled by that disconnect. In neither case can the caller infer whether an external write happened.

## RunnerHealth

`effect/cluster` — unstable

Decides whether a runner should be treated as alive. `layerNoop` always reports healthy; `layerPing` probes via `Runners`; `layerK8s` counts ready and initializing pods and treats a failed lookup as healthy. A healthy result is not proof that a particular entity is registered or its database is reachable.

## SingleRunner

`effect/cluster` — unstable

A single-process cluster layer: `Sharding` + no-op runner comms + no-op health + SQL message storage + env config, with SQL or in-memory runner storage. For embedded or small single-node deployments that still want durable entities. Requires a `SqlClient` and a `Digest.Digest` service (for example `NodeCrypto.layerDigest` or `Digest.layerWebCrypto`).

## SocketRunner

`effect/cluster` — unstable

Runs runner RPCs over a raw socket transport on a provided `SocketServer`. `layer` serves and provides clients; `layerClientOnly` dials without hosting shards. The engine under `NodeClusterSocket`.

## HttpRunner

`effect/cluster` — unstable

Connects runner RPCs to HTTP and WebSocket transports — client protocol layers for dialing runner addresses, effects to serve handlers, and route layers for an `HttpRouter`. The engine under `NodeClusterHttp`. Client URLs are built from the runner address plus the configured path, inserting a `/` only when the path lacks one, so a slash-prefixed path such as `/cluster/rpc` is used as written (earlier builds produced a doubled slash).

## TestRunner

`effect/cluster` — unstable

The smallest useful cluster runtime for tests: `Sharding` over in-memory message + runner storage, no-op transport, always-healthy checks. Exercise entity registration, routing, and mailbox persistence with no RPC servers or database — just provide `TestRunner.layer`.

## K8sHttpClient

`effect/cluster` — unstable

A thin HTTP client for the in-cluster Kubernetes API, using the mounted service-account token. Backs the K8s-aware health check and pod helpers (list pods, create pod) for runners that manage their own infrastructure.

## K8sTypes

`effect/cluster/K8sTypes` — unstable

Type-only Kubernetes declarations used by the cluster helpers: the transitive closure of `Pod` (spec, containers, volumes, affinity, status, metadata), vendored from `kubernetes-types` 1.30 so the `kubernetes-types` dependency could be dropped. `K8sHttpClient.makeCreatePod` takes a `K8sTypes.Pod`. It carries no runtime code and is not a general Kubernetes client model — import it when you construct a pod spec for the cluster helpers, not as a substitute for a full Kubernetes SDK.

**Durable storage backends**

## SqlMessageStorage

`effect/cluster` — unstable

The production `MessageStorage`: encodes envelopes and reply chunks into SQL tables, redelivers unprocessed messages after restart, deduplicates by primary key, and replays reply chunks until acknowledged. Ships migrations and an optional table prefix (`layerWith({ prefix })`; default `cluster`). Provide via `layer` with any `@effect/sql-*` client; the layer also requires `Digest.Digest` (from `effect/crypto/Digest`), used to hash deduplication keys longer than the 255-character `message_id` column. The platform cluster entrypoints supply it. `makeEncoded({ prefix? })` exposes the SQL `MessageStorage.Encoded` driver by itself for custom storage composition, and `makeEncodedStorage({ prefix? })` builds the same driver without migrations or startup SQL.

> **Migration:** `SqlMessageStorage` and `SingleRunner` require `Digest.Digest` instead of the removed `Crypto.Crypto` service. Shorter keys are still stored as plaintext and hashed keys keep the SHA-256 hex form, so existing rows stay compatible.

Supported dialects include SQL Server: claims and duplicate checks use valid T-SQL, and its tables use filtered unique indexes and `NVARCHAR(MAX)`; reply and delete statements force the request-id lookup indexes, and a migration creates any that an earlier name-only check skipped because a same-named index existed on another table. Another migration adds the index that [MessageRetention](#messageretention) deletes through. On SQLite drivers that return numbers (including Cloudflare Durable Objects), message ids are read without precision loss. Changing the prefix after deployment points the runtime at a different set of tables, including the migration history.

For separate deployment and runtime database roles, run `SqlMessageStorage.layerMigrations({ prefix })` using the schema-owner connection, then provide `layerStorage({ prefix })` using the runtime connection. `layerStorage` performs no DDL or startup schema checks; migrations must already have succeeded. `layer`, `layerWith`, `make`, and `makeEncoded` still migrate first. Migration failures become defects. On PostgreSQL select the schema through `search_path`, not a schema-qualified prefix (which produces an invalid index name).

## SqlRunnerStorage

`effect/cluster` — unstable

SQL-backed runner registration and shard-ownership: records runners, health flags, machine ids, and shard locks so multiple processes coordinate who owns each shard. Uses advisory locks on Postgres/MySQL when enabled. On PGlite (detected through `SqlClient.driver`), it uses lock-table rows and does not reserve PGlite's only connection.

`SqlRunnerStorage` likewise separates `layerMigrations({ prefix })` from `layerStorage({ prefix })`: use an owner connection to migrate before starting the DML-only runtime. Keep prefixes identical in deployment and runtime. The normal `layer` / `layerWith` and `make` constructors still run migrations.

> **Note:** PostgreSQL advisory shard locks are namespaced by the `SqlRunnerStorage` table prefix. Changing the prefix on a running deployment points lock keys at a different namespace; stop the whole cluster before rolling out such a change, since mixing lock schemes can allow split ownership.

Advisory locks live on a reserved connection. The liveness probe uses the shared pool while lock storage is unhealthy. A replacement lock session reports the old session's locks lost rather than silently reacquiring them. With `shardLockDisableAdvisory`, acquisition, refresh and bulk release take row locks in a consistent order.

**Do not promise failover within `shardLockExpiration`.** PostgreSQL 14+ sets `idle_session_timeout`, and MySQL sets `wait_timeout`, on the reserved connection to release locks when an owner freezes. Earlier PostgreSQL lacks that setting and Vitess ignores `wait_timeout`: locks can last until disconnect. Nor does losing a lock fence external writes. Use a sink-checked version to reject stale owners, or an idempotency key when both owners are repeating the same operation.

## RunnerStorage

`effect/cluster` — unstable

The typed service contract for runner registration and shard-lock state (which runners exist, their machine ids, which locks they hold). `layerMemory` for single-process/tests; `SqlRunnerStorage` implements it for real clusters.

**Annotations, errors & observability**

## ClusterSchema

`effect/cluster` — unstable

Annotations that add cluster behavior to RPCs and entities without touching payload/result schemas: `Persisted` (durable delivery), `WithTransaction`, `Uninterruptible` (`true`, `"client"`, or `"server"`), `ShardGroup` (route ids to a group), `ClientTracingEnabled`, and `Dynamic` (compute server-side annotations from the decoded request). Attach with `.annotate` / `.annotateRpcs`. A `WithTransaction` value computed through `Dynamic` is kept when the entity re-runs a request, after a handler defect or after an interrupt that a server-uninterruptible persisted request ignores.

`ClusterSchema.Abandon` is different: it is not something you attach. It marks the *interruption* a runner raises when it abandons a persisted request that must continue under another owner (shutdown, shard loss). `ClusterWorkflowEngine` recognizes that mark and treats the interrupt as an abandoned run attempt — see [Workflows & Durable Execution](workflows-durable-execution#abandoned-run-attempts). Application code should let such an interrupt propagate rather than catching it.

`ClusterSchema.InterruptOnTermination` opts an RPC into interruption as soon as entity termination starts, instead of waiting for normal draining. Persisted requests resume under the next owner without storing an interrupt reply. Server-side `Uninterruptible` takes precedence; do not use this annotation to promise cancellation of an uninterruptible external write.

## ClusterError

`effect/cluster` — unstable

Structured, schema-backed failures of the cluster runtime: `EntityNotAssignedToRunner`, `MailboxFull`, `AlreadyProcessingMessage`, `PersistenceError`, `MalformedMessage`, `RunnerUnavailable`, `RunnerNotRegistered`. Catch with `Effect.catchTag`.

| Error | Raised when | Usual response |
| --- | --- | --- |
| `EntityNotAssignedToRunner` | The addressed shard is genuinely not owned by the runner that received a volatile send. Transient rebalance states of a *persisted* message no longer produce it (see [EntityProxy](#entityproxy)). | Retry after a short delay; `refreshAssignmentsInterval` defaults to 3 seconds. |
| `MailboxFull` | An entity's mailbox is at `entityMailboxCapacity`, **or** the runner is at `maxResidentEntities` and a volatile send targets a new address. | Back-pressure the caller, or mark the RPC `Persisted` so it waits in storage instead. |
| `RunnerUnavailable` | The owning runner could not be reached. | Bounded retry; a volatile message may not have been delivered. |
| `PersistenceError` | Message storage failed. | Treat as infrastructure failure; do not assume the message was saved. |

## ClusterMetrics

`effect/cluster` — unstable

Standard metrics the runtime records while running: active `entities`, `singletons`, registered `runners`, `runnersHealthy`, acquired `shards`, `shardsReleasing` (shards this runner is still releasing), the `shardReleaseDuration` timer, and `entityMailboxSizeMax` (largest resident mailbox per entity type). `entities` and the mailbox gauges are read when metrics are snapshotted and are removed when the entity manager shuts down. The opt-in `entityMailboxSize` gauge reports each resident entity's mailbox; enable it with `ShardingConfig.entityMailboxMetrics` or the `mailboxMetrics` option of `Entity.toLayer`, and its series is removed when the entity is released. Wire to a metrics exporter for cluster visibility.

Entity RPC client and server spans are both named `<EntityType>/<tag>` (for example `Cart/get`), and `rpc.method` carries the same qualified name. Both carry `effect.cluster.entity.type`; server spans also carry `effect.cluster.entity.id`. The id is never in the span name, so dashboards and alerts should filter on these attributes; apply the usual attribute privacy and cardinality policy to the id.

## ShardingRegistrationEvent

`effect/cluster` — unstable

`Sharding.getRegistrationEvents` streams local `EntityRegistered` and `SingletonRegistered` events. Subscribe **before** registration: past events are not replayed. Registration is not a readiness barrier for shard acquisition, instance creation or singleton execution.

**Wire protocol & message shapes**

## Envelope

`effect/cluster` — unstable

The transport envelopes entities exchange: a `Request` wraps a decoded payload with target address, RPC tag, request id, headers, and tracing context; `AckChunk` acknowledges streamed reply chunks; `Interrupt` cancels an in-flight request. Includes JSON codecs and storage primary-key helpers.

## Message

`effect/cluster` — unstable

The message shapes moved through the cluster, in `Incoming` and `Outgoing` variants (request, envelope, interrupt). Carries entity requests and control messages between callers, storage, transports, and handlers, with serialize/deserialize helpers matched to RPC schemas.

## Reply

`effect/cluster` — unstable

Values produced by clustered RPC execution: a final `WithExit` carrying the RPC `Exit`, or a streaming `Chunk` carrying a non-empty batch of successes. `ReplyWithContext` carries encoding services; serialization helpers move replies through storage or transport.

## DeliverAt

`effect/cluster` — unstable

A protocol for message payloads that carry their own scheduled delivery time. Implement the `DeliverAt.symbol` method to return a target `DateTime`, and durable storage will hold the message until then. The mechanism behind ClusterCron's timed runs.

**Entity helpers & durable workflows**

## EntityProxyServer

`effect/cluster` — unstable

The handler side of EntityProxy: `layerRpcHandlers(entity)` and `layerHttpApi(api, name, entity)` implement the derived RPC/HTTP operations by reading `entityId`, calling the entity client, and forwarding the payload — including the discard variants. Both layers require `Sharding` plus the entity RPCs' server-side **and client-side** schema services (`Rpc.ServicesServer` and `Rpc.ServicesClient`), because the proxy decodes the public request and then re-encodes it as an entity client. If a payload or result schema needs a service to encode or decode, provide it to the proxy layer too.

## EntityResource

`effect/cluster` — unstable

`make({ acquire, idleTimeToLive })` uses a scoped `RcRef` and `Entity.keepAlive` to share a resource across requests. By default acquisition is lazy and idle time is infinite: call `close` or configure a finite timeout. `CloseScope` lets an external resource such as a pod (`makeK8sPod`) outlive ordinary entity teardown. The reference itself is process-local: it cannot transfer a socket across owners or preserve it through a crash.

## ClusterWorkflowEngine

`effect/cluster` — unstable

`ClusterWorkflowEngine.layer` provides `WorkflowEngine` from **both** `Sharding` and `MessageStorage`. Runs, activities, deferred completions, interrupts and clock wake-ups use cluster messages. Resuming a suspended run can reset a stored reply for replay. The engine is only as durable as the message store.

- **Its entities passivate after a fixed ten seconds.** Workflow and durable-clock entities ignore `entityMaxIdleTime`: a completed or suspended execution releases its residency slot quickly and is rebuilt from storage when its next message arrives. Do not keep process-local state in a workflow body and expect it to survive a suspension.
- **A transient interrupt is an abandoned attempt, not a failure.** When the owning runner shuts down or loses the shard, the attempt produces no terminal or suspended run reply, compensation or parent wake. The next owner replays from the activity replies already stored.
- **Deferred completions survive a handover.** A `DurableDeferred` completion that reaches a new owner before its first local run of the execution is retained for that run, and the wake-up waits until the current run's reply is persisted, so a completion racing a shard move is not lost. See [DurableDeferred](workflows-durable-execution#durabledeferred).
- **Storage retry depends on the caller.** A `PersistenceError` while a running workflow sends an activity, reads its reply, completes a `DurableDeferred`, schedules a `DurableClock` (wake time computed once), or starts a child is retried with exponential backoff (200 ms growing 1.5×, capped at one minute, without an attempt limit). A committed send with a lost acknowledgement can be deduplicated, not an arbitrary external write. Reading a pending interrupt signal gets at most three retries. Outside the workflow a storage failure starting a run can surface as a **defect**, not a typed workflow error.
- **A runner that lost its shard cannot erase newer history.** Resetting a suspended activity result for a retry deletes only the exact reply it read, so a stale former owner cannot delete a result written by the new owner and run the activity again.
- **An interrupted child wakes its parent.** When a suspended child workflow is interrupted, its parent is resumed and the parent's awaited `childWorkflow.execute(...)` call dies with a defect (`<Child>.execute: execution "<id>" was interrupted`) rather than an interrupt, so the parent completes instead of replaying; recover with `Effect.catchDefect` or `Effect.exit` if the parent should continue. An abandoned run attempt of the child does not wake the parent.
- **Forced shard release does not wedge reacquisition.** A forced release that interrupts a resume waiting on its active run no longer blocks the shard from being reacquired.
- **Shared children wake every linked parent.** Each parent awaiting a child execution is registered on it; completion wakes all of them (via `MessageStorage.requestsForAddress`). A discarded start is linked unless `detached: true`. An early wake is deferred with `DeliverAt` until the terminal reply is saved, so the parent's replay sees the result.
- **Replays share one workflow scope while it has no finalizers**, so a long-suspending execution does not retain memory per replay.
- **Do not delete stored workflow messages or replies while a runner is live.** Workflow entities cache stored state until they go idle; clearing rows and reusing an idempotency key can return stale results or leave requests unanswered. In tests, use unique idempotency keys, or stop every runner sharing the store first.
- **Residency applies to workflows too.** Each running execution occupies an entity slot, so size `maxResidentEntities` for the number of executions a runner may have active at once.

> **Tip:** Use cluster entities when work is naturally addressed to a sharded identity and needs single-runner ownership. For the workflow definition, activity, retry, and durable-clock model that `ClusterWorkflowEngine` distributes, continue with [Workflows & Durable Execution](workflows-durable-execution).
