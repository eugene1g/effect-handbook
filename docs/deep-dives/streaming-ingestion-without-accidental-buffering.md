# Streaming Ingestion Without Accidental Buffering

> Core streaming primitives come from `effect`. The NDJSON codec in `effect/encoding`, the HTTP client in `effect/http` and `Stream.limitBytes` are unstable APIs; pin the dependency.

Suppose an employee import writes 250 rows at a time. Can one upload still fill the heap? Yes: it can contain a single enormous line, or the source can deliver a million short lines in one pull. And if row 251 is malformed, what has the store already written? That depends on *where* the failure occurs. We'll follow both questions from the byte source to the store.

Examples are labelled **Runnable**, **Contextual**, or **Illustrative**. Each code block includes its external imports; contextual files also name their local imports. Use [Streaming & Channels](../concurrency/streaming-channels) for the operator catalog, [Schema](../data/schema) for boundary decoding, and [Platform & Runtime Hosts](../interfaces/platform-runtime-hosts) for filesystem and stdin sources.

## Start with the memory equation

For an ingestion pipeline, approximate live memory as:

```text
source chunks in flight (including host buffers)
+ incomplete frame or line
+ parsed and decoded records from the current pull
+ batches being assembled, queued, or written
+ retries and observability payloads retained by your code
```

**A pull is not a row.** The source is a `Stream<Uint8Array>`: one element is a byte array, one stream chunk is a non-empty array of those elements, and one pull delivers a chunk. The NDJSON decoder processes that whole chunk and can emit many records at once. `Stream.grouped(250)` caps the number of records passed to one write, not the size of the decoded chunk it draws from.

Pull-based back-pressure limits how far a cooperative producer runs ahead, but audit every stage:

- `Stream.runCollect` retains every output until completion.
- `Stream.buffer({ capacity: "unbounded" })` explicitly removes a memory bound.
- `Stream.callback` and `Stream.fromEventListener` buffer **without bound by default**; nothing in the pipeline's types shows it. Pass `bufferSize`.
- `Stream.mapEffect(..., { concurrency: "unbounded" })` permits unbounded in-flight effects. With finite concurrency, budget for the inputs, pending results and working memory of each concurrent call, plus the current input chunk.
- `Stream.buffer` and concurrent stages run *ahead of demand*: a `take` placed after them does not stop the reads that already started.
- a framing decoder must retain an incomplete final record, so an unbounded record is still an unbounded allocation.
- retrying a materialized batch keeps that batch alive and may repeat its external effects.

The goal is a bound independent of total file length. A **per-line** limit (`maxLineBytes`) protects framing. A **total** limit (`Stream.limitBytes` with a failing fallback) rejects an oversized upload, but cannot prevent the source from allocating a large chunk first. Also bound the number of keys if you group by employee: `groupByKey` defaults to 4096 elements **per key**, with no idle expiry. See [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides).

## Prove framing across arbitrary chunks

Network and file chunks need not line up with UTF-8 characters, JSON tokens or line endings. `Ndjson.decodeSchema` finds CR and LF in the bytes, retains a partial line across pulls, then decodes each line as strict UTF-8 and parses JSON. Schema validation follows parsing.

**Runnable — Node 26+:**

```ts
import { Effect, Schema, Stream } from "effect"
import { Ndjson } from "effect/encoding"

class EmployeeRow extends Schema.Class<EmployeeRow>("EmployeeRow")({
  employeeId: Schema.String,
  salary: Schema.Finite
}) {}

const encoder = new TextEncoder()
const first = encoder.encode('{"employeeId":"é-1","salary":95000}\r')
const second = encoder.encode('\n{"employeeId":"e-2","salary":105000}')
const split = first.indexOf(0xc3) + 1 // inside the two-byte é

// Three distinct pulls: split a character, split CRLF, then end without LF.
const source = Stream.fromArrays([first.slice(0, split)], [first.slice(split)], [second])

const program = source.pipe(
  Stream.pipeThroughChannel(Ndjson.decodeSchema(EmployeeRow)()),
  Stream.runCollect
)

console.log((await Effect.runPromise(program)).map((row) => row.employeeId))
// ["é-1", "e-2"]
```

`Stream.make(a, b, c)` would put all three byte arrays in **one** pull. `fromArrays` makes the decoder carry state between pulls. `runCollect` is appropriate here because the input is intentionally tiny. It is not the production sink.

## Put decoding at the boundary

Decode before business logic so downstream elements are domain values, not `unknown`. Refine numeric and textual domains in the Schema instead of checking them after persistence.

**Contextual — `src/import-domain.ts`:**

```ts
import { Schema } from "effect"

export const EmployeeId = Schema.String.pipe(Schema.brand("EmployeeId"))

export class EmployeeRow extends Schema.Class<EmployeeRow>("EmployeeRow")({
  employeeId: EmployeeId,
  cycleId: Schema.String,
  salary: Schema.Finite.check(Schema.isGreaterThan(0)),
  level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))
}) {}

export class ImportSourceError extends Schema.TaggedError<ImportSourceError>()(
  "ImportSourceError",
  { message: Schema.String }
) {}

export class ImportStoreError extends Schema.TaggedError<ImportStoreError>()(
  "ImportStoreError",
  { message: Schema.String }
) {}
```

`EmployeeId` brands a string; it does not reject an empty string. Add a check if the file format forbids empty IDs. `salary` must be positive and finite, and `level` an integer from 1 through 10. The channel adds `NdjsonError` for line length, UTF-8 or JSON failures and `SchemaError` for parsed values that violate `EmployeeRow`. Source errors remain distinct.

## Batch only at the storage boundary

Batching is useful when the destination has a bulk API. Keep records as individual stream elements through decode and normalization, then group immediately before the bulk write.

**Contextual — `src/employee-import.ts`:**

<!-- effect-example id=streaming.batched-ingestion check=contextual -->
```ts
import { Context, Effect, Stream } from "effect"
import { Ndjson } from "effect/encoding"
import {
  EmployeeRow,
  ImportStoreError
} from "./import-domain.ts"

export class EmployeeBatchStore extends Context.Service<EmployeeBatchStore, {
  readonly upsert: (
    rows: ReadonlyArray<EmployeeRow>
  ) => Effect.Effect<void, ImportStoreError>
}>()("app/EmployeeBatchStore") {}

export interface ImportSummary {
  readonly batches: number
  readonly rows: number
}

export const ingestEmployees = <SourceError, SourceRequirements>(
  source: Stream.Stream<Uint8Array, SourceError, SourceRequirements>
) => Effect.gen(function*() {
  const store = yield* EmployeeBatchStore

  return yield* source.pipe(
    Stream.pipeThroughChannel(
      Ndjson.decodeSchema(EmployeeRow)({ ignoreEmptyLines: true, maxLineBytes: 16 * 1024 })
    ),
    // At most 250 rows per call. A final partial batch can precede a failure.
    Stream.grouped(250),
    // Sequential by default: await one upsert before starting the next.
    Stream.mapEffect((batch) =>
      store.upsert(batch).pipe(
        Effect.as({ batches: 1, rows: batch.length } as const)
      )
    ),
    Stream.runFold(
      (): ImportSummary => ({ batches: 0, rows: 0 }),
      (total, next) => ({
        batches: total.batches + next.batches,
        rows: total.rows + next.rows
      })
    )
  )
})
```

The 16 KiB limit is an example file contract, measured in bytes **excluding** the terminator. A longer line fails with `NdjsonError` (`reason: "LineTooLarge"`) before the rest of the line is needed. At most `250 × 16,384 = 4,096,000` bytes of line payload contribute to a write. That is **not** a heap or SQL request size limit: JavaScript objects, decoded chunks and the database driver have their own costs.

The fold retains two counters and returns them only on success. It counts rows submitted in successful calls, not distinct employees or affected database rows. `Stream.runDrain` would be simpler without a summary; `Stream.runForEach` can also run `upsert` directly on each batch. The store, not `mapEffect`, supplies any transaction.

If bulk writes benefit from overlap, set an explicit finite concurrency and confirm that the database pool, transaction semantics, ordering requirements, and retained batch memory all support it.

**Illustrative.** This operator is incomplete until `writeBatch` is bound to an idempotent application adapter.

<!-- effect-example id=streaming.write-bounded-overlap check=pseudocode -->
```ts
import { Stream } from "effect"

const writeWithBoundedOverlap = Stream.mapEffect(writeBatch, {
  concurrency: 2,
  unordered: true
})

declare const writeBatch: (
  batch: ReadonlyArray<unknown>
) => import("effect").Effect.Effect<void>
```

With concurrency 2, a later write may commit first **even with ordered output**. `unordered: true` lets a finished result through without waiting for its predecessor. Neither mode makes two updates to the same employee commute.

### Batch by size or time when the source is live

`Stream.grouped(250)` suits a finite file: the last partial batch flushes at the end. On a quiet live feed that batch could wait forever. `Stream.groupedWithin(n, duration)` starts a timer when the batch receives its first input and flushes on size, time or normal completion. It does not emit empty batches during idle time. The timer controls accumulation, not time waiting for demand or for a database commit.

**Illustrative:**

```ts
import { Stream } from "effect"

declare const hrisChangeFeed: Stream.Stream<{ readonly employeeId: string }>

// Close the batch at 250 rows or after 2 seconds of accumulation.
const changeBatches = hrisChangeFeed.pipe(Stream.groupedWithin(250, "2 seconds"))
```

**A buffer is not a batcher.** `Stream.buffer({ capacity: 250 })` sets queue depth. `Sink.forEachArray` receives whatever chunk was pulled — a singleton immediately after `mapEffect`. Use `grouped` or `groupedWithin` for arrays as elements, `rechunk` for an array-consuming sink, or a [transduced Sink](../concurrency/streaming-channels#adapting-leftovers-and-repeatable-batching) for a cost threshold. A fold that checks cost after adding the row can overshoot by one row.

Official guide: [Stream operations](https://effect.website/docs/v4/stream/operations) (see its grouping section).

## Connect a real source at the edge

Business ingestion accepts a `Stream<Uint8Array, E, R>`. The entrypoint chooses where those bytes come from.

**Contextual — filesystem source:**

```ts
import { NodeFileSystem, NodeRuntime } from "@effect/platform-node"
import { Effect, FileSystem, Layer } from "effect"
import { ingestEmployees, EmployeeBatchStore } from "./employee-import.ts"

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const bytes = fs.stream("./imports/employees.ndjson", {
    chunkSize: 64 * 1024
  })
  return yield* ingestEmployees(bytes)
})

declare const EmployeeBatchStoreLive: Layer.Layer<EmployeeBatchStore>

const RuntimeLayer = Layer.merge(
  EmployeeBatchStoreLive,
  NodeFileSystem.layer
)

program.pipe(
  Effect.provide(RuntimeLayer),
  NodeRuntime.runMain
)
```

`FileSystem.stream` opens the file lazily and releases it when the run ends, including failure, interruption and early stop. Here one pull returns one `Uint8Array` of at most 64 KiB. The Node adapter can fall back to sequential reads on non-seekable sources such as a FIFO. Don't assume those sources can be rewound on retry.

**Contextual — HTTP response source:**

<!-- effect-example id=streaming.http-source check=contextual -->
```ts
import { Effect } from "effect"
import {
  HttpClient,
  HttpClientResponse
} from "effect/http"
import { ingestEmployees } from "./employee-import.ts"

export const importFromUrl = (url: string) => Effect.gen(function*() {
  const client = yield* HttpClient.HttpClient
  const response = yield* HttpClient.withScope(client).get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk)
  )
  return yield* ingestEmployees(response.stream)
}).pipe(Effect.scoped)
```

Scope the request **and** consumption together. If `filterStatusOk` rejects the response, no one even starts pulling `response.stream`; `HttpClient.withScope` still aborts the open body on scope closure. The transport controls input chunk sizes. Avoid `arrayBuffer`, `text`, `json`, or `schemaBodyJson`: they materialize the body.

### When you write the source adapter yourself

For a vendor SDK cursor, database export or message subscription, **acquire inside the stream and register the release with the same scope**. It must cover completion, failure, interruption and early stop alike.

**Illustrative — self-contained adapter.** `openVendorExport` stands in for the vendor SDK; the error mirrors `ImportSourceError` from `src/import-domain.ts`.

```ts
import { Cause, Effect, Option, Schema, Stream } from "effect"

class ImportSourceError extends Schema.TaggedError<ImportSourceError>()(
  "ImportSourceError",
  { message: Schema.String }
) {}

interface VendorExport {
  // One network read per call; None means the export is exhausted.
  readonly nextChunk: Effect.Effect<Option.Option<Uint8Array>, ImportSourceError>
  readonly close: Effect.Effect<void>
}

declare const openVendorExport: (
  exportId: string
) => Effect.Effect<VendorExport, ImportSourceError>

export const vendorExportBytes = (
  exportId: string
): Stream.Stream<Uint8Array, ImportSourceError> =>
  Stream.unwrap(
    Effect.acquireRelease(openVendorExport(exportId), (handle) => handle.close).pipe(
      Effect.map((handle) =>
        Stream.fromEffectRepeat(
          Effect.flatMap(
            handle.nextChunk,
            Option.match({ onNone: () => Cause.done(), onSome: (chunk) => Effect.succeed(chunk) })
          )
        )
      )
    )
  )
```

`Stream.unwrap` provides the acquisition effect's `Scope` from the stream run. The reader must itself be incremental: downloading the whole export and calling `Stream.fromIterable` merely hides an all-at-once read. If `nextChunk` wraps a Promise, also connect cancellation to the SDK so an interrupted read stops doing work. See [Owning resources inside a stream](../concurrency/streaming-channels#6-owning-resources-inside-a-stream) for scope placement.

## Treat failure policy as part of the import contract

The example fails the import on the first error. **Failure does not mean zero writes.** Assume all upserts succeed, rows 1–250 are valid, and row 251 is bad:

| Input | What reaches the store | Why |
|---|---|---|
| All 251 lines terminated in one pull; the last is invalid JSON | 250 rows, then `NdjsonError` | The byte decoder emits the parsed prefix before reporting the bad line. |
| All 251 lines terminated in one pull; the last is valid JSON with `level: 11` | No rows, then `SchemaError` | The schema step validates the **whole parsed chunk** together. That chunk produces no output. |
| Same bytes except no terminator after row 251 | 250 rows, then `SchemaError` | The decoder waits for EOF to parse the last line, so it is validated separately. |
| Rows 1–250 in one pull, invalid level in the next | 250 rows, then `SchemaError` | The first chunk has already passed validation. |

Even a **partial** batch may be written: if `grouped(250)` has received 20 rows and the next pull fails, it emits those 20 before propagating the failure. `groupedWithin` behaves differently: an upstream failure fails the current aggregation without flushing it. Neither is a transaction boundary.

Choose the policy before choosing a recovery operator:

1. **Fail the import.** For all-or-nothing visibility, write to a staging table and publish it only after successful completion.
2. **Record and continue.** Replace `Ndjson.decodeSchema` with `Ndjson.decode({ maxLineBytes: 16 * 1024, ignoreEmptyLines: true })`, then `Stream.mapEffect((value) => Effect.result(Schema.decodeUnknownEffect(EmployeeRow)(value)))`. Each `SchemaError` is now data. Persist the rejected records and pass successes on to batching. If you split with `Stream.partition`, drain both branches concurrently in one scope. Invalid JSON or UTF-8 still terminates `Ndjson.decode`; continuing past those requires separate bounded line framing and per-line parsing.
3. **Quarantine the file.** Abort, retain source identity and position, and move the entire object to a review path. Quarantine does not undo earlier commits.

`Stream.catch`, `catchTag` and `catchCause` replace the failed region, not the bad row. They cannot resume a terminated decoder. See [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures).

Official guide: [Error handling in streams](https://effect.website/docs/v4/stream/error-handling) (its "timeoutFail"-style headings are stale names; the current API is `Stream.timeoutOrElse`).

## Delivery and transaction semantics

A back-pressured stream provides flow control, not exactly-once persistence.

- If a batch commits and the process dies before its completion is checkpointed, rerunning the import can write it again.
- To retry one transient write, put `Effect.retry` on the idempotent `upsert` inside `mapEffect`. `Stream.retry(schedule)` instead reruns the whole upstream region. It resets the schedule after the first successful pull of a new attempt, so a source that emits one row and fails every time can retry indefinitely even with `Schedule.upTo({ times: 5 })`.
- **Restart at a record boundary.** If a connection fails after `1` and its replacement supplies `2\n`, retrying raw bytes before decoding can yield the valid but wrong number `12`. Recreate the source *and* decoder together from a known offset, or replay from the beginning with deduplication. A previously consumed HTTP body is not a new request.
- Give each row or batch a stable source identity and use an upsert, unique constraint, idempotency key, or transactional staging table.
- Keep checkpoint advancement in the same transaction as the destination write when both live in one database. With parallel writes, advance only over a contiguous committed prefix: batch 2 finishing before batch 1 does not make it safe to resume at batch 3.
- For a durable background job, move the file/import identity through `PersistedQueue` or a `Workflow`; streaming itself does not survive process restart.

Continue with [The Durability and Distribution Ladder](./durability-and-distribution-ladder) when an import must resume after deployment or machine failure.

## Back-pressure across push sources

`Stream.fromQueue` respects the Queue's capacity and strategy. A bounded Queue with the suspending strategy pushes back on Effect producers. Browser callbacks and third-party event emitters may not be able to suspend; the adapter must choose whether to buffer, drop, slide, pause the source, or fail.

`Stream.callback(register, { bufferSize, strategy })` defaults to **unbounded** buffering. A synchronous listener using `Queue.offerUnsafe` cannot wait. On a full positive-capacity queue, `"suspend"` and `"dropping"` return `false` and lose the new value. `"sliding"` evicts the oldest and returns `true`, so counting rejections misses those losses. End the queue on normal close (`Queue.endUnsafe`) or fail it on error (`Queue.failCauseUnsafe`); otherwise a consumer can wait forever. See [Creating streams](../concurrency/streaming-channels#1-creating-streams) and [Queue](../concurrency/concurrency-coordination#queue).

**Never drop or slide arbitrary byte fragments of a file.** Losing part of a line may produce different, still-valid JSON. Pause the producer, await `Queue.offer` from an Effect producer, or fail and restart the import. Forking a waiting offer per callback just moves the backlog into fibers.

`Stream.buffer({ capacity: n })` queues up to `n` elements, not counting the producer's current pull or the consumer's chunk. `Stream.bufferArray` counts chunks and preserves their boundaries. The default finite strategy is `"suspend"`. Both read ahead, so put demand limits such as `take` *upstream* of buffers when reads are expensive.

Official guide: [Stream operations](https://effect.website/docs/v4/stream/operations) (see its buffering section).

## A bounded runtime probe

This test splits two records across three byte arrays in a single pull. It checks the final partial batch and summary without a file or database. To exercise the batch limit, send 501 valid rows and expect write sizes `[250, 250, 1]`.

**Contextual — `test/employee-import.test.ts`:**

```ts
import { assert, it } from "@effect/vitest"
import { Effect, Layer, Ref, Stream } from "effect"
import {
  EmployeeBatchStore,
  ingestEmployees
} from "../src/employee-import.ts"

it.effect("decodes split records and writes one bounded batch", () =>
  Effect.gen(function*() {
    const sizes = yield* Ref.make<ReadonlyArray<number>>([])
    const store = Layer.succeed(
      EmployeeBatchStore,
      EmployeeBatchStore.of({
        upsert: (rows) => Ref.update(sizes, (all) => [...all, rows.length])
      })
    )

    const encoded = new TextEncoder().encode(
      '{"employeeId":"e-1","cycleId":"fy27","salary":95000,"level":4}\n' +
      '{"employeeId":"e-2","cycleId":"fy27","salary":105000,"level":5}\n'
    )

    const summary = yield* ingestEmployees(Stream.make(
      encoded.slice(0, 7),
      encoded.slice(7, 71),
      encoded.slice(71)
    )).pipe(Effect.provide(store))

    assert.deepStrictEqual(summary, { batches: 1, rows: 2 })
    assert.deepStrictEqual(yield* Ref.get(sizes), [2])
  }))
```

### Prove laziness, prefix-sensitivity, and cleanup

The test above would still pass if the source were read completely before the first write. To test the importer itself, offer 250 complete newline-terminated records, then block the next pull on a `Deferred` that only `upsert` can complete. A collect-first implementation cannot reach that write. For the source adapter in isolation, test three separate properties:

| Proof | Assertion | Wrong implementation it rejects |
|---|---|---|
| Laziness | building the pipeline performs **zero** reads | a source that starts reading when it is constructed |
| Prefix-sensitivity | requesting `n` rows from a one-row-per-read source through `map` performs exactly `n` reads | collect-then-slice, or unexpected read-ahead |
| Cleanup | the release counter is exactly `1` after early stop, after a mid-stream failure, and after interruption | a demand-correct pipeline that lost its finalizer |

Use `Stream.unfold` to make one read equal one row. In a real decoder, one read can supply many rows, and one row may need many reads. In `fs.stream(...).pipe(Stream.take(2))` you asked for two **byte arrays**, not two rows. Put `take(2)` after decoding for a two-row preview, and assert read counts only against a known source and operator chain.

**Runnable — `@effect/vitest`, self-contained (`test/stream-demand.test.ts`):**

```ts
import { assert, it } from "@effect/vitest"
import { Data, Deferred, Effect, Exit, Fiber, Ref, Stream } from "effect"

class CursorFailed extends Data.TaggedError("CursorFailed")<{
  readonly row: number
}> {}

// One read yields one row, so `reads` is an exact demand meter. The cursor is
// acquired inside the stream, so `releases` observes every exit path.
const makeProbeSource = (options?: { readonly failAt?: number }) =>
  Effect.gen(function*() {
    const reads = yield* Ref.make(0)
    const releases = yield* Ref.make(0)
    const rows = Stream.unwrap(
      Effect.acquireRelease(
        Effect.void,
        () => Ref.update(releases, (n) => n + 1)
      ).pipe(
        Effect.as(Stream.unfold(
          0,
          Effect.fnUntraced(function*(row: number) {
            yield* Ref.update(reads, (n) => n + 1)
            if (row === options?.failAt) {
              return yield* new CursorFailed({ row })
            }
            return [`emp_${row}`, row + 1] as const
          })
        ))
      )
    )
    return { rows, reads, releases }
  })

it.effect("is lazy, prefix-sensitive, and releases on early stop", () =>
  Effect.gen(function*() {
    const source = yield* makeProbeSource()

    const firstThree = source.rows.pipe(
      Stream.map((id) => id.toUpperCase()),
      Stream.take(3)
    )
    // Building the pipeline performs no reads: nothing runs until a runner pulls.
    assert.strictEqual(yield* Ref.get(source.reads), 0)

    const out = yield* Stream.runCollect(firstThree)
    assert.deepStrictEqual(out, ["EMP_0", "EMP_1", "EMP_2"])
    // Collect-then-slice over this infinite source would never get here.
    assert.strictEqual(yield* Ref.get(source.reads), 3)
    assert.strictEqual(yield* Ref.get(source.releases), 1)
  }))

it.effect("releases the source when a row fails", () =>
  Effect.gen(function*() {
    const source = yield* makeProbeSource({ failAt: 2 })
    const exit = yield* Effect.exit(Stream.runDrain(source.rows))
    assert.isTrue(Exit.isFailure(exit))
    assert.strictEqual(yield* Ref.get(source.reads), 3)
    assert.strictEqual(yield* Ref.get(source.releases), 1)
  }))

it.effect("releases the source when the consumer is interrupted", () =>
  Effect.gen(function*() {
    const source = yield* makeProbeSource()
    const writing = yield* Deferred.make<void>()

    const fiber = yield* source.rows.pipe(
      // The first write signals, then never finishes.
      Stream.mapEffect(() =>
        Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
      ),
      Stream.runDrain,
      Effect.forkChild
    )

    yield* Deferred.await(writing) // handshake, not a sleep
    yield* Fiber.interrupt(fiber)
    assert.strictEqual(yield* Ref.get(source.releases), 1)
  }))
```

The interruption test synchronizes on a `Deferred` handshake instead of a sleep: the fiber is interrupted only after the first write has started. For ordered `mapEffect`, assert the exact output order. With `unordered: true`, compare sorted IDs including duplicates; a set would hide repeated writes.

For load tests, track peak resident memory, destination latency, queue depth, batch duration, retry count, and records per second. A fast happy-path benchmark can hide a catastrophic retry or oversized-record path.

## Capstone design

A production ingestion feature should have these explicit pieces:

- a source adapter that acquires its handle inside the stream and closes it on completion, failure, interruption, and early stop;
- a wire codec that handles arbitrary chunk boundaries;
- a Schema that turns `unknown` into domain values;
- enforced limits on source chunks, individual lines and, for uploads, total input bytes;
- a finite batch size (plus a time bound when the source is live) and finite concurrency;
- an explicit `bufferSize` and loss policy on every callback or event-listener source;
- a destination method with idempotent or transactional semantics;
- a typed decision for malformed records: fail, dead-letter, or quarantine;
- incremental counters and telemetry rather than collected records;
- a durable outer job identity if the import must resume after restart;
- tests that split input at hostile byte positions, count reads for a requested prefix, and assert the release counter after early stop, failure, and interruption.

## Operational checklist

- Never use `runCollect` on an unbounded or externally sized source.
- Avoid `"unbounded"` buffers and concurrency in ingestion paths — including the implicit one: `Stream.callback` without `bufferSize`.
- Limit demand, not the result: `Stream.take(n)` before the runner, and upstream of buffers and concurrent stages.
- Set `maxLineBytes` on the NDJSON byte decoder; bound source chunk size and batch size separately.
- Keep decoding incremental; do not materialize an HTTP or file body first.
- Put `grouped(n)` next to the bulk-write boundary; use `groupedWithin(n, duration)` when the source never ends. A buffer's capacity is not a batch size.
- Acquire source handles inside the stream (`Stream.unwrap` over `Effect.acquireRelease`), never before it.
- Decide whether output order matters before enabling unordered concurrency.
- Make external writes idempotent before adding retry.
- Keep checkpoint and destination updates atomic where possible.
- Observe lag, in-flight work, failures, throughput, and retained memory.
- `Stream.timeout` turns a stalled pull into normal completion, potentially flushing a partial batch as if the file were complete. Use `Stream.timeoutOrElse` with a failing fallback when silence is an error.
- Verify cleanup by interrupting an active source in tests, and assert the release counter rather than the emitted values.

For the lower-level mechanics behind codecs, continue with [Streaming & Channels](../concurrency/streaming-channels). For deterministic tests around delays and interruption, continue with [Testing an Effect Application](./testing-an-effect-application).
