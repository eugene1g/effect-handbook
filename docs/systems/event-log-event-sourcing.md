# EventLog & Event Sourcing

Can you delete the salary table and rebuild it from recorded decisions? In event sourcing, the decisions are **facts** and the table is a **projection**. A useful test is to rebuild from an empty table and compare it with the live one, including decisions received out of order.

Define the facts with `Event` and `EventGroup`, register projection handlers with `EventLog`, and choose an `EventJournal` whose durability matches the cost of losing history. Replication through `EventLogRemote` and `EventLogServer` is optional. It adds another question: if two devices edit the same salary offline, what rule resolves the conflict?

## Event

`effect/eventlog` — unstable

`Event.make({ tag, primaryKey, payload, success, error })` defines one kind of fact. `tag` is the stable identifier; `primaryKey` extracts the aggregate/entity id from the decoded payload; `payload`, `success`, and `error` are Schemas. The payload Schema drives the `SchemaBinary` encoding (`event.payloadSchemaBinary`) used for journal entries and replication, so the payload schema is a persisted wire contract: evolve it compatibly.

**Three ids, three jobs.** The tag selects the handler. `primaryKey` groups entries of that event for conflict resolution; it is **not** an idempotency key. The journal assigns each write its own entry id. Uploading the same entry twice can be deduplicated by id; calling `write` twice for the same employee produces **two facts**. Enforce one approval per command separately, for example with a unique approval id in the transaction that appends the event.

```ts
import { Schema } from "effect"
import { Event } from "effect/eventlog"

// A single fact: "a merit raise was approved for an employee".
const RaiseApproved = Event.make({
  tag: "RaiseApproved",
  payload: Schema.Struct({ employeeId: Schema.String, newSalary: Schema.BigDecimal }),
  primaryKey: (p) => p.employeeId // groups RaiseApproved entries for this employee
})
```

> **Tip:** `Event.addError(event, schema)` widens an event's error channel by unioning in another error schema.

Use `Event` when naming an atomic, immutable recorded decision with a payload, an entity key, and typed handler outcomes.

## EventGroup

`effect/eventlog` — unstable

A collection of related events forming a contract. Start from `EventGroup.empty` and chain `.add({ tag, primaryKey, payload, ... })` per event. Pure description — no writes, no execution — handed to `EventLog.schema` (to build a writer) and `EventLog.group` (to attach handlers). Tracks every event's tag and payload at the type level, enabling exhaustive handler checking.

```ts
import { Schema } from "effect"
import { EventGroup } from "effect/eventlog"

// A bounded context: every compensation decision we record for an employee.
export const CompEvents = EventGroup.empty
  .add({
    tag: "RaiseApproved",
    payload: Schema.Struct({ employeeId: Schema.String, newSalary: Schema.BigDecimal }),
    primaryKey: (p) => p.employeeId
  })
  .add({
    tag: "GrantIssued",
    payload: Schema.Struct({ employeeId: Schema.String, shares: Schema.Natural }),
    primaryKey: (p) => p.employeeId
  })
  .add({
    tag: "BandChanged",
    payload: Schema.Struct({ employeeId: Schema.String, level: Schema.String }),
    primaryKey: (p) => p.employeeId
  })
```

> **Note:** Call `CompEvents.addError(schema)` **after** adding events. It widens the errors of events already in the group, not future additions. `EventGroup.empty.addError(schema)` therefore affects no events.

Use `EventGroup` to define the full set of events a feature or aggregate can emit as one typed contract.

## EventLog

`effect/eventlog` — unstable

The runtime service you write events through. Stitches together event groups, handlers, a journal, a local identity, optional remote replicas, and reactivity hooks. `EventLog.schema(...groups)` builds the typed writer contract; `EventLog.group(group, (handlers) => ...)` registers handlers; `EventLog.layer(schema, handlersLayer)` assembles the runtime.

**Local writes are handler-first.** `log.write({ schema, event, payload })` encodes the payload, runs the handler and commits the entry only on success. It returns the handler result. The typed failure is the event's error or `EventJournalError`; a missing handler or failed encoding is a defect. `yield* EventLog.makeClient(schema)` binds the schema once.

`log.writeMany({ schema, events })` takes a non-empty batch, runs handlers under one journal lock and one `HandlerTransaction`, and returns results in input order. If the second handler fails, **neither entry commits**. What happens to the first handler's work?

| Projection | After the failed batch |
| --- | --- |
| A `Ref` or `Map`, as below | The first mutation remains. `HandlerTransaction` defaults to running the effect unchanged. |
| IndexedDB journal and arbitrary handler writes | The journal write is separate; it cannot undo the handler. |
| `SqlEventJournal` and SQL projection using the same `SqlClient` | The journal transaction rolls both back. A payment request or email is still outside that transaction. |

Keep handlers replayable. Store intent to notify separately rather than emailing someone on every rebuild.

> **Migration:** The function returned by `EventLog.makeClient` used to take positional `(event, payload)` arguments; call it with `client({ event: "RaiseApproved", payload })` instead.

```ts
import { BigDecimal, Effect, Layer, Ref, Schema } from "effect"
import { EventGroup, EventJournal, EventLog, EventLogEncryption } from "effect/eventlog"

// 1. The contract.
const CompEvents = EventGroup.empty.add({
  tag: "RaiseApproved",
  payload: Schema.Struct({ employeeId: Schema.String, newSalary: Schema.BigDecimal }),
  primaryKey: (p) => p.employeeId
})
const schema = EventLog.schema(CompEvents)

// 2. Handlers — run before the entry commits; this is where the salary projection updates.
const handlersLayer = (salaries: Ref.Ref<ReadonlyMap<string, BigDecimal.BigDecimal>>) =>
  EventLog.group(CompEvents, (handlers) =>
    handlers.handle("RaiseApproved", ({ payload, conflicts }) =>
      conflicts.length > 0
        ? Effect.void // a newer salary is already recorded
        : Ref.update(salaries, (m) => new Map(m).set(payload.employeeId, payload.newSalary))
    )
  ).pipe(Layer.provide(EventLog.layerRegistry))

// 3. Assemble the runtime: schema + handlers + a journal + an identity.
const logLayer = (salaries: Ref.Ref<ReadonlyMap<string, BigDecimal.BigDecimal>>) =>
  EventLog.layer(schema, handlersLayer(salaries)).pipe(
    Layer.provide(EventJournal.layerMemory),
    Layer.provide(
      Layer.effect(EventLog.Identity, EventLog.makeIdentity).pipe(
        Layer.provide(EventLogEncryption.layerSubtle)
      )
    )
  )

// 4. Append a comp decision, and the handler fires; the entry is now in the journal.
const program = Effect.gen(function*() {
  const log = yield* EventLog.EventLog
  yield* log.write({
    schema,
    event: "RaiseApproved",
    payload: { employeeId: "emp-1", newSalary: BigDecimal.fromStringUnsafe("185000") }
  })
  const entries = yield* log.entries
  yield* Effect.log(`audit log has ${entries.length} entries`)
})
```

`EventLog.groupReactivity(group, keys)` registers query invalidations, flushed once per replayed remote batch. `EventLog.groupCompaction(group, effect)` groups decoded entries by primary key during replay. Use `forward(entry)` to keep originals or `write(tag, payload)` to emit replacements; unhandled decoded entries are dropped. `groupBatchCompaction` works across keys and requires an explicit decision for undecodable entries.

**Compact before resolving conflicts only if the result is equivalent.** A compactor cannot see already stored entries. If it combines A and C into one replacement, a stored B between their ids may now be applied in the wrong order. Compare different batch splits against an uncompacted replay. [Encrypted remote snapshots](#eventlogremote) have stricter, drop-only rules.

**Conflict resolution is application code.** A remote handler receives `conflicts`: already stored entries for this event and primary key with strictly greater ids, ordered by id. If salary B arrives before older salary A, unconditionally setting A would disagree with an in-order rebuild. The example ignores A in the projection but retains it in history. This implements last-write-wins by **entry id**, not necessarily effective date. For independent grants, adding both may be right instead.

**A failed remote batch is retried.** A decode or handler failure prevents the batch commit; previous handler effects can repeat unless transactional. An *unregistered* tag is different: replay logs it at debug level and skips the projection, so a lagging replica can store facts it does not yet understand. Rebuild after adding the missing handler.

### Rebuilding projections with replay

`log.replay(options?)` runs the registered handlers over the entries already in the local journal — all of them, or only the events of `options.groups` — to rebuild a projection. It writes nothing to the journal or to any remote. Entries are applied the way a new replica applies one remote batch: compacted, in `Entry.Order`, with no conflicts, under the journal lock and in a single `HandlerTransaction`; a compactor that also covers events outside the selected groups is skipped. Handler and decode failures are defects.

`EventLog.layer(schema, handlersLayer, { replay: true })` runs that replay before the layer is ready, so remotes and writers provided on top of it start afterwards — the usual way to repopulate an in-memory projection on startup.

- **The projection must be empty first.** Accumulating handlers apply every entry again, so use `replay: true` only for projections that start empty (in memory, or cleared by you); a persisted projection would double-count on every start.
- **Provide writers and remotes on top of the returned layer**, not inside `handlersLayer`: that layer is built before the replay, so events it writes or remotes it registers would be applied twice. Only compactors registered in `handlersLayer` take part.

```ts
import { BigDecimal, Effect, Layer, Schema } from "effect"
import { EventGroup, EventJournal, EventLog, EventLogRemote } from "effect/eventlog"

const CompEvents = EventGroup.empty.add({
  tag: "RaiseApproved",
  payload: Schema.Struct({ employeeId: Schema.String, newSalary: Schema.BigDecimal }),
  primaryKey: (p) => p.employeeId
})
const schema = EventLog.schema(CompEvents)

// An in-memory projection: empty on every start, so replaying into it is safe.
const salaries = new Map<string, BigDecimal.BigDecimal>()
const ProjectionHandlers = EventLog.group(CompEvents, (handlers) =>
  handlers.handle("RaiseApproved", ({ payload, conflicts }) => Effect.sync(() => {
    if (conflicts.length === 0) salaries.set(payload.employeeId, payload.newSalary)
  }))
).pipe(Layer.provide(EventLog.layerRegistry))

declare const IdentityLayer: Layer.Layer<EventLog.Identity>

// Rebuild the projection from IndexedDB first; the remote, provided on top, starts afterwards.
export const ClientLog = EventLogRemote.layerEncrypted.pipe(
  Layer.provideMerge(EventLog.layer(schema, ProjectionHandlers, { replay: true })),
  Layer.provide(EventJournal.layerIndexedDb()),
  Layer.provide(IdentityLayer)
)
```

Use `EventLog` for journal-backed, local-first recording with reactive projections. Check the transaction boundary before relying on projection and journal atomicity.

## EventRow

`effect/eventlog/EventRow` — unstable

Mutable rows that converge across replicas, built on one event per row type with `set`, `patch`, and `remove` payloads. `EventRow.make(tag, { key, schema, error? })` returns a value to pass to `EventGroup.add`; its `set(row)`, `patch(key, fields)`, and `remove(key)` return `{ event, payload }`, which spreads into `log.write`, is an item of `writeMany`, and is the argument of a `makeClient` client. `EventRow.handler(row, { set, patch, remove })` resolves newer conflicts per top-level field (last writer wins; nested values are atomic) and calls at most one storage callback; `EventRow.compaction` drops entries that newer ones shadow.

- **Keys.** `key` names a required string, number or `Uint8Array` field, or declares fields (`{ fields: ["parentId", "id"], derive? }`) for a composite or derived key. For other value types supply a stable, collision-free `derive`. Key fields cannot be patched; to move a row, remove it and set it again.
- **The callback contract is what makes it converge.** `set` replaces the whole row, creating it if missing; `patch` updates an existing row and does nothing if it is missing (upserting can resurrect removed rows on some replicas); `remove` is idempotent. Empty patches skip the callback but are still journaled and synced.
- **Never compact row events with `groupCompaction` or `groupBatchCompaction`** — they run before stored conflicts are read and lose writes. Use `EventRow.compaction`.
- **Schema evolution is constrained.** New fields must accept absence (`Schema.withDecodingDefaultKey`); nullable alone is insufficient and patches do not apply defaults. Keep the encoded type and derived key stable. Even widening to a union changes the binary encoding because unions are tagged. A rename needs a preserved explicit `SchemaBinary.fieldId`. Test old `set` and `patch` bytes before deploying.
- **Conflicts stop at the row.** Removing a parent does not cancel concurrent writes to its children. For irreversible cascading deletes retain a deletion marker even for an unseen parent, include its id in child keys and ignore writes under a marked parent. Do not reuse that id.

```ts
import { Effect, Schema } from "effect"
import { EventGroup, EventLog, EventRow } from "effect/eventlog"

const Proposal = EventRow.make("proposal", {
  key: "id",
  schema: Schema.Struct({ id: Schema.String, employeeId: Schema.String, increasePct: Schema.Number })
})
const Proposals = EventGroup.empty.add(Proposal)
const schema = EventLog.schema(Proposals)

const store = new Map<string, typeof Proposal.schema.Type>()

export const ProposalsLive = EventLog.group(Proposals, (handlers) =>
  handlers.handle(
    "proposal",
    EventRow.handler(Proposal, {
      set: (row) => Effect.sync(() => store.set(row.id, row)),
      patch: (id, fields) =>
        Effect.sync(() => {
          const row = store.get(id)
          if (row !== undefined) store.set(id, { ...row, ...fields })
        }),
      remove: (id) => Effect.sync(() => store.delete(id))
    })
  ))

export const adjust = Effect.fn("adjust")(function*(id: string, increasePct: number) {
  const log = yield* EventLog.EventLog
  yield* log.write({ schema, ...Proposal.patch(id, { increasePct }) })
})
```

Use `EventRow` for local-first, editable records (drafts, settings, lists) rather than hand-written last-writer-wins events.

## EventJournal

`effect/eventlog` — unstable

The storage engine for entries. Records committed entries, exposes them for replay, publishes local changes to subscribers, and tracks per-remote sequence metadata for exchange with other journals. Ships `EventJournal.layerMemory` (in-process, ephemeral) and `EventJournal.layerIndexedDb` (persistent in the browser). The IndexedDB journal upgrades existing databases automatically to database version 2, which adds an `[event, primaryKey, id]` index so remote writes read only the stored entries that can conflict, records each imported entry's source remote, and checkpoints upload progress by insertion order, so entries imported later with older ids are still forwarded. After that upgrade, entries the remote has not confirmed may be uploaded once more.

**Cross-tab announcements.** Where `BroadcastChannel` exists, `layerIndexedDb` announces each committed local write and applied remote batch to other tabs on the same database through the journal's optional `externalChanges` stream. Their `EventLog` invalidates the matching `groupReactivity` keys without a server round trip — but does **not** run handlers for those entries, so keep projections in storage the tabs share (IndexedDB, not per-tab memory). Delivery is best effort; tabs running other app versions have each message validated as a whole. Journals without shared storage leave `externalChanges` undefined.

The append-only ledger underneath `EventLog`. An `Entry` carries a time-ordered `EntryId` (UUID v7 from a hybrid logical clock), the event tag, the primary key, and `SchemaBinary`-encoded payload bytes. `writeFromRemote` imports entries from another journal and deduplicates by id, enabling convergence between peer journals. In `layerMemory`, entries imported from one remote while an upload to another is in progress stay pending for that other remote rather than being dropped.

```ts
import { Effect } from "effect"
import { EventJournal } from "effect/eventlog"

const inspect = Effect.gen(function*() {
  const journal = yield* EventJournal.EventJournal
  const entries = yield* journal.entries // no portable ordering guarantee; replay uses Entry.Order
  return entries.map((e) => e.event)
}).pipe(Effect.provide(EventJournal.layerMemory))
```

> **Note:** Entry ids are **time-ordered** (UUID v7) and generated from a hybrid logical clock: the memory, IndexedDB, and SQL journals give every local write an id after the latest id in their store, so a local write sorts after everything already committed even when the local clock is behind (IndexedDB and SQL read that id from the store, one extra read per `writeMany`). A clock running ahead is not clamped; an imported id more than 24 hours ahead of the local `Clock` logs a warning, and a store holding an id at the end of the UUID v7 range makes local writes fail with `EventJournalError`. Remote ids (`makeRemoteIdUnsafe`) identify peer journals for sequence tracking.

**Custom journals.** An `EventJournal` implementation must also provide `entriesById` (used to skip decrypting remote entries the journal already stores), `writeMany`, and `writeRemoteAcks` (record upload acknowledgements, advancing `nextRemoteSequence` only across contiguous sequences). `writeFromRemote` hands its `effect` the whole batch with conflicts read up front, and a repeated entry within one remote delivery keeps its first copy. `withRemoteUncommited(remoteId, f)` hands `f` the **non-empty** list of entries not yet sent to that remote and returns `Option.some(result)`; when nothing is uncommitted, `f` is not called and the result is `Option.none()`. A custom `EventJournal` implementation must keep that contract (the sync loop relies on it to skip empty remote writes), advance the remote cursor only when `f` succeeds, and fail with exactly the error `f` failed with.

Use `layerMemory` for tests, `layerIndexedDb` for offline clients, or `SqlEventJournal` on a server.

## EventLogEncryption

`effect/eventlog` — unstable

The crypto service for end-to-end-encrypted replication. Encrypts local journal entries into remote batches, decrypts incoming encrypted changes, hashes byte data, and generates event-log identities. `EventLogEncryption.layer` builds it from the `effect/crypto` `Aead`, `Digest`, and `SecureRandom` services in context (so Node apps can use the `NodeCrypto` layers); `EventLogEncryption.layerSubtle` supplies the Web Crypto layers on the `WebCrypto` reference (browsers, Node, edge).

**Replication encryption is not local disk encryption.** An encrypted server sees identifiers (including entry ids) and ciphertext, not the payloads. The local journal still holds encoded plaintext. Protect its storage separately. `EventLog.makeIdentity` mints a fresh identity: preserve it securely across restarts and authorized devices, or the new identity cannot decrypt the old store. `encodeIdentityString` and `decodeIdentityString` on `EventLog` serialize that material; the encoded string is secret, not encrypted.

```ts
import { Effect } from "effect"
import { EventLogEncryption } from "effect/eventlog"

const roundTrip = Effect.gen(function*() {
  const enc = yield* EventLogEncryption.EventLogEncryption
  const identity = yield* enc.generateIdentity
  // Batches authenticate the store id and their plaintext entry ids.
  const batches = yield* enc.encrypt(identity, "comp-audit", entries)
  // ...ship ciphertext to the comp server; only this HRBP's devices can decrypt it...
  return { batches: batches.length, entries: batches.reduce((n, b) => n + b.entryIds.length, 0) }
}).pipe(Effect.provide(EventLogEncryption.layerSubtle))

declare const entries: ReadonlyArray<import("effect/eventlog").EventJournal.Entry>
```

> **Deployment warning:** Entries are encrypted in batches of up to 100 entries or about 256 KB of payload — one AES-GCM call per `EncryptedBatch` `{ entryIds, iv, encryptedBatch }` — and encrypted servers store and stream those batches. This replaced the per-entry `EncryptedEntry` format without migration: upgrade encrypted clients and servers together, and start encrypted servers on **fresh storage**, because existing per-entry rows are not read. Existing identities and derived signing keys are unchanged.

> **Migration:** `EncryptedEntry` / `EncryptedRemoteEntry` became `EncryptedBatch` / `EncryptedRemoteBatch`, `WriteEntries.encryptedEntries` became `batches`, `encrypt` / `decrypt` take the store id, and `EventLogEncryption.sha256String` is gone — use `digest.digestHex(Digest.sha256, bytes)` from `effect/crypto/Digest`.

Use `layerSubtle` with the encrypted remote/server pair when the sync server is untrusted and data must stay private.

## EventLogRemote

`effect/eventlog` — unstable

The client that connects a local event log to a remote replica. Writes local entries to a server, streams remote changes back from a given sequence number, and waits for local identity authentication. Two constructors: `EventLogRemote.makeEncrypted` / `layerEncrypted` (browser/edge, untrusted network) and `makeUnencrypted` / `layerUnencrypted` (trusted transports or tests).

The scoped sync loop pushes local entries and imports changes via `writeFromRemote`. Encrypted mode can skip decrypting a batch when **all** its entry ids are already present. The server **acknowledges** writes instead of echoing them back to the writing connection; a reconnect resumes from the journal's current sequence. Chunked writes keep up to four parts in flight.

> **Deployment warning:** The acknowledgement protocol is a breaking wire change: upgrade clients and servers together; mixed versions are unsupported.

**Encrypted remote compaction needs two opt-ins.** Enable `SqlEventLogServerEncrypted.layerStorage({ compaction })` on the server and register a `remote: true` compactor on a client. New devices can then replay a snapshot plus recent changes. Only clients can decrypt and compact: keep original entries or drop them, never synthesize replacements for a remote snapshot. Use `yield* log.compact()` to request a run now; check each result, including `Busy` and `Aborted`. Clients hold retained entries in memory; use `EventLogRemote.layerEncryptedWith({ compaction: false })` on small devices.

`EventLogServerEncrypted.CompactionOptions` defaults: `grace` 30 days, `lag` 24 hours, `stageTtl` 10 minutes, `thresholdFloor` 1,000 entries, `sweepInterval` 1 hour. A bad snapshot can be rolled back only **before** its input is pruned. Do not compact away the only copy of required audit history.

```ts
import { Layer } from "effect"
import { EventLogRemote } from "effect/eventlog"

// Add an end-to-end-encrypted sync replica for the comp audit log.
// layerEncrypted bundles the Web Crypto encryption layer internally, so you
// supply a connection-oriented RpcClient.Protocol (e.g. WebSocket) and the log's Registry.
// Use layerEncryptedWith({ compaction: false }) to opt out of remote compaction.
const SyncLayer = EventLogRemote.layerEncrypted
```

> **Warning:** Building the remote requires an initial successful `Hello` and can fail with `EventLogRemoteError`. To start offline, bring up the local log independently, then attach the remote in a retried, scoped task sharing the same `Registry`. Authentication is connection-scoped: keep `Hello`, `Authenticate` and subsequent calls on the same RPC connection. Stateless requests are not interchangeable here.

**Failure handling in the sync loop.**

| Failure | What the runtime does |
| --- | --- |
| A remote write fails transiently (network drop, server restart) | Retried until it succeeds, on `Schedule.min([exponential(200 ms, ×1.5), spaced(10 s)])` — so the delay grows but never exceeds ten seconds. Pending local entries stay uncommitted for that remote and are sent after recovery. |
| The change stream from the remote ends or fails | Logged, then re-subscribed on the same schedule from the next unseen remote sequence. |
| The server answers a write or a change subscription with `Forbidden` | Invalidate authentication and retry the handshake and operation up to five times. This bounds one remote operation, **not** the outer sync loop: watch for persistent authorization errors. |
| Nothing is uncommitted for the remote | No write is attempted at all (`withRemoteUncommited` returns `Option.none()`). |

Remote delivery is therefore **at-least-once**: a write that reached the server but whose acknowledgement was lost is sent again. The shipped encrypted and unencrypted servers skip entry ids they already hold, so the redelivery is harmless; a custom server built on `EventLogServer.layerRpcHandlers` must de-duplicate by entry id in its `onWrite` as well.

Use `EventLogRemote` when a client needs to sync a local event log to a central server while remaining offline-capable.

## EventLogServer

`effect/eventlog` — unstable

`EventLogServer.layerRpcHandlers(options)` runs the hello/authenticate challenge flow, checks the authenticated public key on the RPC connection, accepts single or chunked writes and streams changes back. The server does not receive the client's private `EventLog.Identity` material. `EventLogServer.layerAuthMiddleware` supplies the auth boundary.

Protocol engine that the encrypted and unencrypted concrete servers build on. Accepts callbacks for binding a session key, handling `onWrite`, and producing a `changes` stream, wiring them to the `EventLogRemoteRpcs` contract. Typically not used directly — pick a variant below.

```ts
import { EventLogServer } from "effect/eventlog"

// The shared handlers/middleware the concrete comp servers build on:
const Auth = EventLogServer.layerAuthMiddleware
```

Use `EventLogServer` when building a custom sync server and wanting the handshake, auth, chunking, and change-streaming plumbing provided.

## EventLogServerEncrypted

`effect/eventlog` — unstable

A ready-made server that stores encrypted entries and replication metadata keyed by client public key and store id, streaming ciphertext back for the client to decrypt — plaintext is never visible server-side. `EventLogServerEncrypted.layer` mounts it over an `RpcServer.Protocol`; `layerStorageMemory` provides in-memory `Storage` for dev/tests. Use `SqlEventLogServerEncrypted` for durable storage.

SQL encrypted storage returns and publishes only newly inserted entries, so a client re-uploading a batch causes no duplicate broadcast. Custom `Storage` implementations write and stream batches, and must provide `entrySequences` (the sequence each entry was first stored at).

Use when hosting a sync endpoint that must not have access to plaintext data.

## EventLogServerUnencrypted

`effect/eventlog` — unstable

A plaintext server: accepts unencrypted batches, runs registered handlers server-side, stores entries, and streams backlog plus live changes. `EventLogServerUnencrypted.layer(schema, handlersLayer)` builds the full RPC server; supply infrastructure services `Storage` (e.g. `layerStorageMemory`), `EventLogServerAuthorization`, and `StoreMapping` (`layerStoreMappingStatic`). For trusted deployments, local dev, and tests.

Duplicate and conflict detection is indexed once per incoming batch: `Storage.entriesAfter` receives the batch as an optional third argument (custom storages that ignore it keep working) and returns `RemoteEntry` values, and SQL storage creates a `<prefix>_event_key_idx` index on startup. Inside a SQL transaction, publication waits for the outermost commit and is dropped on rollback.

During the `Authenticate` handshake the server first calls `EventLogServerAuthorization.authorizeIdentity({ publicKey, signingPublicKey })`, then verifies the signature against the presented signing key, and only then resolves (or creates) the identity's signing-key binding. A rejected identity or a bad signature therefore never looks up or persists a binding, and a verified key that differs from the identity's existing binding is rejected like a bad signature.

An identity's `publicKey` is an identifier, not a secret, and nothing ties it to a signing key: without a policy, the first signing key that authenticates for a `publicKey` is bound. To close that first-use window, record each identity's signing key when you provision it (`EventLogSessionAuth.deriveSigningPublicKey(identity)` returns it) and reject any other key in `authorizeIdentity`. The server always passes `signingPublicKey`; the field is optional only for source compatibility, so a policy that checks it should reject when it is absent.

```ts
import { Effect, Layer } from "effect"
import { Mac } from "effect/crypto"
import { EventLogServerUnencrypted } from "effect/eventlog"

const { EventLogServerAuthError, EventLogServerAuthorization } = EventLogServerUnencrypted

// The signing keys recorded at provisioning time, by identity public key.
declare const provisionedSigningKey: (
  publicKey: string
) => Effect.Effect<Uint8Array<ArrayBuffer> | undefined>

export const AuthorizationLive = Layer.succeed(EventLogServerAuthorization, {
  authorizeRead: () => Effect.void,
  authorizeWrite: () => Effect.void,
  authorizeIdentity: Effect.fn("authorizeIdentity")(function*({ publicKey, signingPublicKey }) {
    const expected = yield* provisionedSigningKey(publicKey)
    if (
      expected === undefined || signingPublicKey === undefined ||
      !Mac.timingSafeEqual(expected, signingPublicKey)
    ) {
      return yield* new EventLogServerAuthError({ reason: "Forbidden", publicKey })
    }
  })
})
```

The same check is available to a custom server: `EventLogServer.layerRpcHandlers({ authorizeIdentity })` calls `authorizeIdentity(publicKey, signingPublicKey)` with both keys.

Use when the server is trusted and should run handlers/projections on synced events without an encryption layer.

## EventLogSessionAuth

`effect/eventlog` — unstable

Challenge-response auth for sync sessions. A peer proves control of a session signing key (Ed25519): the server issues a short-lived challenge with `makeSessionAuthChallenge`; the client signs a canonical payload (remote id + challenge + event-log public key + signing key) via `signSessionAuthPayload`; the server verifies with `verifySessionAuthenticateRequest`. Domain-separated by the `"eventlog-auth-v1"` context string. `EventLogServer` keeps each pending challenge on the RPC connection that asked for it: overlapping `Hello`s share it until `Authenticate` consumes it, it expires after `SessionAuthChallengeTimeToLiveMillis`, and it is released when the client disconnects, so challenges cannot pile up across connections. `deriveSigningPublicKey(identity)` returns, as an `Effect<Uint8Array>`, the Ed25519 signing public key an identity will present (derived from its private key on the WebCrypto reference) — record it at provisioning time for the authorization policy above.

Use when understanding or customizing how clients authenticate to an event-log server before replicating.

## EventLogMessage

`effect/eventlog` — unstable

The wire protocol shared by clients and servers. Defines branded `StoreId`s, protocol errors, the hello/authenticate handshake, remote calls for writes and changes (`WriteSingleRpc`, `WriteChunkedRpc`, `ChangesRpc`), and encrypted vs. plaintext entry message formats — bundled into the `EventLogRemoteRpcs` group with an `EventLogAuthentication` middleware. The contract `EventLogRemote` and both server variants implement.

Use when inspecting the protocol, implementing a custom transport, or debugging wire traffic.

## SqlEventJournal

`effect/eventlog` — unstable

A SQL-backed implementation of `EventJournal` on top of a `SqlClient`. `SqlEventJournal.layer(options?)` stores entries as encoded bytes and keeps per-remote sequence metadata in separate tables, giving a server or Node/SQLite program a durable journal that replays after restart. Drop-in replacement for `EventJournal.layerMemory`.

- **Driver byte types are normalized.** Entry ids and payloads decode whether the SQL driver returns a BLOB as `Uint8Array` or as a plain `ArrayBuffer`. PostgreSQL tables use `BYTEA` columns for entry and remote ids (not `UUID`); `BIGINT` timestamps decode whether the driver returns strings or bigints.

> **Upgrade note (PostgreSQL only):** Tables created before 4.0.2 used `UUID` columns for `id`, `remote_id`, and `entry_id`. These columns are not migrated automatically. Recreate the journal tables only after confirming they are empty, or externally migrate those three columns to `BYTEA` while preserving all other data.
- **Your callback's error is preserved.** A failure raised inside the `write` effect or the `withRemoteUncommited` callback comes back as that same error value in the typed channel, not wrapped in an `EventJournalError`; match on your own tags.
- **The write is transactional with the handler.** `write` and `writeMany` callbacks run in the journal transaction, so handler work that uses the same `SqlClient` commits or rolls back together with the journal insert, including on interruption. Inside an enclosing SQL transaction, local ids also sort after its uncommitted rows.
- **Large syncs stay within parameter limits.** Batch statements are split (down to the 100 parameters Durable Object SQLite allows) while still committing each batch in one transaction.
- **One row per imported entry.** The source remote of each imported entry is tracked on the entry instead of one row per entry per remote. Older journals migrate on first open (the remotes table is dropped; this needs a writable connection), and the first upload afterwards may resend unconfirmed entries, which the server treats as duplicates. The IndexedDB journal migrates to database version 2 the same way.

Use for a persistent journal on PostgreSQL or SQLite. Verify the actual statements on any other dialect: a `SqlClient` alone does not imply support for the journal's `ON CONFLICT` syntax.

## SqlEventLogServerEncrypted

`effect/eventlog` — unstable

The durable `Storage` for `EventLogServerEncrypted`, persisting ciphertext in SQL. `SqlEventLogServerEncrypted.layerStorage(options?)` requires `SqlClient` and `Digest.Digest` (from `effect/crypto/Digest`; `layerStorageSubtle` supplies the Web Crypto one) and creates tables for the server remote id, session-auth bindings, and encrypted batches, assigns stable sequence numbers, and streams changes — without the database ever seeing plaintext, since clients encrypt/decrypt. Pass `compaction` to enable encrypted remote compaction. The `insertBatchSize` option is gone, and the entry-id tables carry a sequence column, so encrypted servers need fresh storage after the batch-format change. Existing table-name encodings are unchanged.

Use when running an encrypted sync server that must survive restarts with a SQL backend.

## SqlEventLogServerUnencrypted

`effect/eventlog` — unstable

The durable `Storage` for `EventLogServerUnencrypted`, storing plaintext entries in SQL and streaming them back by store sequence. `SqlEventLogServerUnencrypted.layerStorage(options?)` creates dialect-specific tables for the server remote id, per-store sequence state, entries, and session-auth bindings. Pair with the unencrypted server layer for a trusted, restart-proof deployment.

Use when running a trusted plaintext sync server requiring SQL-backed durability.

> **Tip:** Client setup: define `EventGroup`s, build an `EventLog` over `EventJournal.layerIndexedDb`, register handlers that fold events into projections, wire `EventLog.groupReactivity` for live UI updates, add `EventLogRemote.layerEncrypted` to sync. Server setup: stand up `EventLogServerEncrypted.layer` backed by `SqlEventLogServerEncrypted.layerStorage`, using the same `EventLogMessage` protocol and `EventLogSessionAuth`. Result: each client writes offline to its own journal and converges through an end-to-end-encrypted server that never reads plaintext entries.
