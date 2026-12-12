# Troubleshooting

Read `Effect<A, E, R>`, inspect the complete `Exit` and any `Cause`, then check who owns the work and what should stop it.

Reviewing generated or pasted code? Search for [these code patterns](anti-patterns).

## Fast symptom map

Start where the symptom appears. For example, a request that never finishes might be waiting on [cancellation](#symptoms-construction-running-and-cancellation), [a queue](#symptoms-resources-fibers-and-coordination), [a stream](#symptoms-streams-and-buffers), [a UI refresh](#symptoms-effect-ui), or [a test clock](#symptoms-time-retry-and-caching).

### Symptoms: construction, running, and cancellation

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| Nothing happened | An Effect was constructed but never executed, or a branch was never composed into the returned Effect. | Return/yield the Effect; run only the fully provided top-level program. | [“My Effect never ran”](#my-effect-never-ran) |
| Work happened before anything was run; a "lazy" value is stale; every retry reuses the first result | `Effect.succeed(sideEffect())` or `Effect.fail(build())`: arguments are evaluated while the program is being built. | `Effect.sync` / `Effect.try` for run-time work, `Effect.suspend` when choosing the next effect must wait. | [Creating effects](../foundations/core-runtime-execution#1-creating-effects) |
| A timeout or race "won" but the slow request kept running | A zero-arity `tryPromise` thunk gets no controller, or it finished at the headers. | Forward `(signal) => fetch(url, { signal })` and read the body inside the same thunk. | [Cancellable adapters](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks) |
| Work continues after the client disconnected | The host's `AbortSignal` never reached the runner, or the adapter ignores Effect's signal. Cancellation crosses two hops and either one can be dropped. | `runPromise(effect, { signal })` **and** the adapter's own `signal`; check `signal.aborted` before calling the runtime. | [The two broken versions](../recipes/request-cancellation-through-a-host#the-two-broken-versions) |
| An `HttpServer.serve` app keeps running after the client disconnected or the server began shutting down | Server adapters run a bare app uninterruptibly; only `HttpRouter` routes and `HttpApi` handlers opt in to interruption by default. | Wrap the app (or the part that should stop) in `Effect.interruptible`, and keep the work inside the request fiber. | [HttpEffect](../interfaces/http-server#httpeffect) |
| Interrupting the outer fiber does not stop inner work; `TestClock`, the logger, or the current span is missing inside it | An interior `Effect.runPromise(inner)` created a separate root fiber with an empty context, and flattened its typed failure into a rejection. | Return the Effect. If a nested runner is unavoidable, forward `signal` and carry the `Exit` across. | [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge) |
| `Effect.runSync` throws `AsyncFiberError` | The fiber couldn't finish synchronously. Throwing doesn't cancel it. | Use `runPromise` / `runPromiseExit` from the start; don't run the work a second time. | [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge) |
| A process exits with code `130` after it ended itself on purpose | The main fiber was interrupted without a `Runtime.InterruptExitCode` annotation, so teardown reports a signal-style interruption. | Annotate the deliberate interruption with `Runtime.InterruptExitCode` instead of calling `process.exit`. | [Runtime](../foundations/fibers-scopes-runtimes#runtime) |
| `yield* fiber`, `yield* ref`, or `yield* someOption` does not compile, or dies with `Not a valid effect` | `Effect.gen` needs the operation, not a handle or a plain `Option` or `Result`. | `Fiber.join`, `Ref.get`, `Deferred.await`, `Effect.fromOption`, `Effect.fromResult`. | [Moving between Option, Result, and Effect](../foundations/errors-option-result#moving-between-option-result-and-effect) |
| `Effect.if`, `Effect.unless`, `Effect.loop`, `Effect.iterate`, `Effect.zipLeft`, or `Effect.zipRight` is not exported | They do not exist in Effect 4, though generated code still emits them. | Ordinary `if` / `for` inside `Effect.gen`; `Effect.when(conditionEffect)`; `Effect.andThen` / `Effect.tap`. | [Branching and looping](../foundations/core-runtime-execution#9-branching-and-looping) |
| A forked listener misses the first event | `Effect.forkChild` schedules the child by default. | Wait for registration or its failure. `startImmediately: true` suffices only for synchronous registration before the first yield. | [When a forked fiber starts](../foundations/fibers-scopes-runtimes#when-a-forked-fiber-starts) |
| A cancel call blocks the request for seconds | `Fiber.interrupt` completes only after the target's finalizers have run. | Decide between *request cancellation* and *await cleanup*; bound the finalizer. | [Requesting cancellation versus awaiting cleanup](../foundations/fibers-scopes-runtimes#requesting-cancellation-versus-awaiting-cleanup) |
| A helper receives a number where it expected an optional argument | A function was passed by name: `Effect.forEach(ids, loadBand)` calls `loadBand(id, index)`. | Write the lambda: `(id) => loadBand(id)`. | [Generated-code anti-pattern index](anti-patterns) |

### Symptoms: errors and recovery

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| `catch` does not handle a crash | The failure is a defect or interruption, not a typed `E`. | Inspect `Cause`; fix defects rather than silently widening recovery. | [Typed failure versus defect and interruption](#typed-failure-versus-defect-and-interruption) |
| `catchTag` didn't run after a domain failure and a cleanup crash | The defect wins. Both values can already be `Die` reasons. | Inspect the complete `Cause` and fix the cleanup. `catchDefect` sees only the first defect. | [Recovering from a mixed Cause](../foundations/fibers-scopes-runtimes#recovering-from-a-mixed-cause) |
| `tapCause` or `catchCause` never ran on cancellation | An external interrupt can skip ordinary handlers on the target fiber. | Register `onInterrupt` or `onExit`; inspect `Fiber.await` from another fiber. | [Recovery and mixed causes](../foundations/errors-option-result#recovery-and-mixed-causes) |
| `catchTag("B")` never fires although `B` failed | Only the first `Fail` reason is inspected, so `[Fail(A), Fail(B)]` never matches `B`. | Accumulate as data with `Effect.validate` / `Effect.partition` instead of several `Fail` reasons. | [Recovery and mixed causes](../foundations/errors-option-result#recovery-and-mixed-causes) |
| `catchTag("SchemaError")` never fires | A synchronous decoder was wrapped in `Effect.sync`, so bad input is a defect. | `Schema.decodeUnknownEffect(S)(input)`. | [Decoding and encoding — pick your result style](../data/schema#1-decoding-and-encoding-pick-your-result-style) |
| `Effect.ignore` did not swallow a crash | It discards typed failures, not defects. | Fix the defect. `ignoreCause` can hide it. | [Fallback values and ignoring failures](../foundations/errors-option-result#fallback-values-and-ignoring-failures) |
| A new error variant shipped with no handling | A `switch` with `default`, or `Match.orElse`, assigned it to the old fallback. | `Match.exhaustive` / `Match.tagsExhaustive`. | [Classifying an error union](../foundations/errors-option-result#classifying-an-error-union) |
| Retries and alerts fire on a correct "no" | A negative answer every caller treats as ordinary output was modeled in `E`. | Return it in `A` as a tagged value, `Option`, or `Result`. | [Designing the error model](../foundations/errors-option-result#designing-the-error-model) |
| A timeout or permission error is reported as "not found" or `404` | An infrastructure fault was collapsed into absence. | Only a query that succeeded and returned nothing is "not found". | [Status mapping is part of the contract](../interfaces/http-api#status-mapping-is-part-of-the-contract) |
| A client can read a wrapped driver message | A public error declares `cause: Schema.Defect()`, and every declared field is serialized. | Keep diagnostic causes on internal errors; publish stable tags and safe identifiers. | [Designing the error model](../foundations/errors-option-result#designing-the-error-model) |
| The main task failed but the program keeps waiting | A heartbeat was combined with `Effect.race`, which waits for the first *success*. | `Effect.raceFirst`, with the side task made infallible. | [Running a side task for as long as the main task runs](../concurrency/scheduling-time#running-a-side-task-for-as-long-as-the-main-task-runs) |

### Symptoms: services, Layers, and configuration

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| A service remains in `R` | Its Layer was not provided, or it was hidden under the wrong Layer composition. | Trace the missing service tag and provide its live/test Layer at the composition root. | [A service is still present in R](#a-service-is-still-present-in-r) |
| A sibling Layer cannot see a provider | `Layer.merge` does not feed siblings, or a plain `Layer.provide` consumed the output. | `Layer.provide` for a private dependency, `Layer.provideMerge` when it must stay visible. | [Reading and composing the graph](../foundations/services-context-layers#reading-and-composing-the-graph) |
| A pool opens once per call despite memoization | Sibling `Effect.provide(PoolLive)` calls can't share each other's builds. Recreating the Layer, `{ local: true }` or `Layer.fresh` can also force another build. | Build one named Layer at the edge so both calls can reuse it. | [What is shared, and what is rebuilt](../foundations/services-context-layers#what-is-shared-and-what-is-rebuilt) |
| A test reached a live system | A live `Effect.provide` is buried in reusable code, or the fake was declared but never provided. | Remove the deep `provide`; assert on something only the fake can produce. | [Test layers and substitution](../foundations/services-context-layers#test-layers-and-substitution) |
| A test `ConfigProvider`, `Clock`, or logger override is silently ignored | Default services are references that never appear in `R`, and a Layer merged *beside* its consumer does not reach it. | Provide the override beneath the consumer, or outermost at the edge. | [Default services](../foundations/services-context-layers#default-services) |
| Setting `X=0` or `X=false` is ignored | A falsy fallback with the logical-or operator outside `Config`. | `Config.withDefault`, which falls back on absence only. | [Absence is not malformed input](../foundations/configuration-secrets#absence-is-not-malformed-input) |
| `PORT=eighty` silently became the default | `Config.orElse` also catches malformed input. | `Config.withDefault` for absence. For a renamed key use `Config.option` then `Config.flatMap` to try the old key only on `None`. | [Absence is not malformed input](../foundations/configuration-secrets#absence-is-not-malformed-input) |
| A pool opened before the configuration error was reported | Resources are acquired before the whole startup contract has decoded. | One `Config` program, decoded in a Layer that resource Layers depend on. | [Designing the startup contract](../foundations/configuration-secrets#designing-the-startup-contract) |
| A secret appears in a response, queue message, or stored row | `Schema.RedactedFromValue` encodes back to plaintext unless `{ disallowEncode: true }`. | Set the option on every schema whose encoded side leaves the process. | [Secrets that arrive through a schema](../foundations/configuration-secrets#secrets-that-arrive-through-a-schema) |
| Every call through a `ManagedRuntime` fails after one bad start | The Layer build runs once and a failed build is replayed to every later call. | Warm the runtime at boot and treat the failure as fatal. | [Bridge into a host that is not Effect](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#bridge-into-a-host-that-is-not-effect) |
| An inferred Layer type is unreadable | One monolithic inline graph. | Name feature Layers and close them only at the composition root. | [Reading and composing the graph](../foundations/services-context-layers#reading-and-composing-the-graph) |
| Missing `FileSystem`, `HttpClient`, `Path`, or server service | A capability was imported without a platform implementation Layer. | Provide the Node/Bun/Deno/browser/fetch implementation at the outer edge. | [Missing platform Layer](#missing-platform-layer) |
| Structurally incompatible unstable types | `effect` and its integration packages are from different releases. | Align their exact versions and inspect the installed graph. Tools like `@effect/tsgo` have a separate version line. | [Incompatible unstable package versions](#incompatible-unstable-package-versions) |

### Symptoms: resources, fibers, and coordination

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| “Scope closed” or a handle stops working | A scoped value escaped its owning scope. | Move its use inside `Effect.scoped`, or expose it through a scoped Layer/ManagedRuntime. | [Scope closed or resource leaked](#scope-closed-or-resource-leaked) |
| Cleanup ran on success only | Cleanup was attached with `tap` / `andThen`, or written after `yield*`. | `Effect.ensuring`, `Effect.acquireRelease`, or `Effect.onExit`. | [Success-only cleanup](#success-only-cleanup) |
| One handle leaks when acquisition fails halfway | A single `acquireRelease` opened two handles; the release is registered only after the whole acquire succeeds. | One bracket per resource. | [One bracket per resource](../deep-dives/anatomy-of-a-real-effect-application#one-bracket-per-resource) |
| Process never exits | A live server/stream/fiber is intentionally running, or a child is waiting on Queue/Deferred/Latch. | Decide the termination protocol; bound, end, interrupt, or supervise it. | [Fiber, Queue, Deferred, Latch, and TestClock hangs](#fiber-queue-deferred-latch-and-testclock-hangs) |
| A background failure was never reported | A detached or unobserved fiber died and nobody joined it. | Own it (`forkScoped`, `FiberSet`) and observe its `Exit`. | [Choosing a fork by its owner](../foundations/fibers-scopes-runtimes#choosing-a-fork-by-its-owner) |
| A counter or status loses updates under concurrency | `Ref.get` followed by `Ref.set`, with a suspension between them. | One `Ref.update` / `Ref.modify` transition. | [One transition, one call](../concurrency/state-mutable-references#one-transition-one-call) |
| Two reads of related `TxRef`s report a total that never existed | Each `TxRef.get` ran in its own transaction. | Read both inside one `Effect.tx`. | [Failure rolls back; snapshots need one transaction](../concurrency/software-transactional-memory#failure-rolls-back-snapshots-need-one-transaction) |
| Accepted jobs vanish at shutdown | `Queue.shutdown` was used as end-of-input; it discards the buffer. | `Queue.end`, then join the workers. | [Queue lifecycle](../concurrency/concurrency-coordination#queue-lifecycle-who-ends-it-and-what-a-failure-does) |
| `Queue.takeN` returned a short batch | Capacity caps the wait, and a closing queue drains its remainder. | Check length. Use `takeBetween(q, 1, max)` to wait for just one item, `clear` for no wait. | [Consuming](../concurrency/concurrency-coordination#consuming-the-consumer-picks-its-waiting-policy) |
| Consumers hang after the producer died | The producer's failure never reached the queue. | `Queue.fail`, `Queue.end`, or wrap the producer with `Queue.into(q)`. | [Queue lifecycle](../concurrency/concurrency-coordination#queue-lifecycle-who-ends-it-and-what-a-failure-does) |
| Events vanish even though `Queue.offerUnsafe` returns `true` | A sliding buffer can evict the oldest item to admit the new one. | Count evictions, not just rejected offers. If loss is forbidden, let the producer wait on a bounded `Queue.offer`. | [Make loss observable](../concurrency/concurrency-coordination#make-loss-observable) |
| Only one observer saw an event, or every worker did the same job | `Queue` and `PubSub` delivery semantics were swapped. | One taker per value → `Queue`; a copy per subscriber → `PubSub`. | [Delivery semantics: Queue or PubSub](../concurrency/concurrency-coordination#delivery-semantics-queue-or-pubsub) |
| A restarted component reports "ready" instantly | A completed `Deferred` was reused for the next lifecycle generation. | A fresh `Deferred` per generation; fail the retired one. | [Deferred](../foundations/fibers-scopes-runtimes#deferred) |
| Results arrive in the wrong order | Completion order was mistaken for input or commit order. | Name which order the contract promises. | [Five kinds of order](../deep-dives/structured-concurrency-through-a-bounded-worker#five-kinds-of-order) |
| Requests are cut off at shutdown, or shutdown stalls | `ManagedRuntime.dispose()` is not a drain; or waits are cyclic and unbounded. | Stop intake, drain with a bound, interrupt survivors, then release. | [One shutdown operation](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#one-shutdown-operation) |
| A pool churns connections whenever queries fail | `Pool.invalidate` on every failure. | Invalidate only an item you believe is broken. | [TTL is not a health check](../concurrency/concurrency-coordination#ttl-is-not-a-health-check) |

### Symptoms: streams and buffers

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| Heap grows behind a callback stream | `Stream.callback` and `Stream.fromEventListener` buffer without bound by default. | Set `bufferSize`. Only `callback` accepts `strategy`; a full listener buffer drops new events. | [Creating streams](../concurrency/streaming-channels#1-creating-streams) |
| One NDJSON line exhausts memory | Neither `Stream.splitLines` nor a raw NDJSON decoder bounds line length by default. | Use `Ndjson.decode({ maxLineBytes })` on bytes. `Stream.limitBytes` caps the whole input, not each line. | [Ndjson](../concurrency/streaming-channels#ndjson) |
| Memory grows somewhere in a pipeline | An unbounded queue, a lagging subscriber, `runCollect`, or `concurrency: "unbounded"`. | Inventory every stage and bound it. | [Unbounded by default](#unbounded-by-default) |
| A preview of a large source reads everything | `runCollect` then `slice`, or `take` placed *after* a `buffer`, which runs ahead of demand. | `Stream.take(n)` before buffers and before the runner. | [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides) |
| A merged stream never ends | `Stream.merge` waits for `"both"` by default, including an infinite ticker. | Set `haltStrategy` to the finite side (`"left"` or `"right"`) or `"either"`. | [Combining and splitting streams](../concurrency/streaming-channels#4-combining-and-splitting-streams) |
| A stream "finished" when the source merely went quiet | `Stream.timeout` ends the stream with no error; it is an idle timeout per pull. | `Stream.timeoutOrElse` with `Stream.fail(...)`. | [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures) |
| A stream retry repeats writes or joins two partial records | `Stream.retry` restarts everything upstream, but downstream decoder state survives. | Retry transient failures around source **and decoder**. Keep writes downstream and deduplicate replays or resume at a committed offset. | [Delivery and transaction semantics](../deep-dives/streaming-ingestion-without-accidental-buffering#delivery-and-transaction-semantics) |
| `Stream.retry(Schedule.recurs(1))` reconnects repeatedly | The first output after restart resets the schedule. | Bound the whole run separately if the source keeps emitting then failing. | [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures) |
| A handle closes before the first row is read | `Stream.scoped` wrapped only the one-element acquisition stream. | `Stream.unwrap` over the scoped acquisition. | [Owning resources inside a stream](../concurrency/streaming-channels#6-owning-resources-inside-a-stream) |
| The sink receives batches of unpredictable size | Buffer capacity is not batch size; chunks after `mapEffect` have one element. | `Stream.grouped(n)` or `Stream.rechunk(n)` directly before the consumer. | [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides) |
| The last partial batch of a live feed never flushes | `Stream.grouped(n)` waits for `n` elements or the end. | `Stream.groupedWithin(n, duration)`. | [Batch by size or time when the source is live](../deep-dives/streaming-ingestion-without-accidental-buffering#batch-by-size-or-time-when-the-source-is-live) |

### Symptoms: time, retry, and caching

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| TestClock test hangs | The sleeping Effect was joined before virtual time advanced. | Fork work, adjust the TestClock, then join. | [Fiber, Queue, Deferred, Latch, and TestClock hangs](#fiber-queue-deferred-latch-and-testclock-hangs) |
| A clock test passes only with `Effect.yieldNow` sprinkled in, then flakes | Turn counting: the fiber registered its `sleep` after the adjustment. | A handshake per sleep boundary. | [Synchronize on phases, not on turns](../deep-dives/testing-an-effect-application#synchronize-on-phases-not-on-turns) |
| Dates read 1970 in tests | Virtual time starts at `0`. | `TestClock.setTime` whenever a calendar rule is under test. | [TestClock](../tooling/testing-dev-tooling#testclock) |
| Retry never happens | The error was converted to a defect, caught earlier, or rejected by the Schedule. | Keep retryable failures typed until after a bounded, filtered retry. | [Retrying the wrong error channel](#retrying-the-wrong-error-channel) |
| Retry hammers a dependency with no delay | `{ while }` alone has no delay or attempt cap. `times` alone adds no delay. | Set a backoff schedule and a recurrence bound. | [Shorthand options for retry and repeat](../concurrency/scheduling-time#shorthand-options-for-retry-and-repeat) |
| Every retry returns the same settled result | The Promise was created outside the retried Effect. | Create it inside `Effect.tryPromise`. | [Retry policy checklist](../concurrency/scheduling-time#retry-policy-checklist) |
| A retry storm after an outage | Wrong classification, or synchronized callers. | Classify, cap, back off, and add `Schedule.jittered`. | [Retry policy checklist](../concurrency/scheduling-time#retry-policy-checklist) |
| "Identical" cache keys keep missing | Keys compare structurally, so the difference is in the input: `"L4"`, `"l4"`, and `" L4 "` are three keys. | Normalize at ingress; carry the key as a small value class. | [Keys are logical values](../operations/caching-batching#keys-are-logical-values) |
| The cache keeps returning an error after the dependency recovered | `Cache.make` retains typed failures for the same TTL as successes. | Use `Cache.makeWith` with a short failure TTL, or zero to share only the in-flight lookup on failure. | [Failure and freshness policy](../operations/caching-batching#failure-and-freshness-policy) |
| A stale value reappeared after `Cache.invalidate` | A pending refresh of an existing entry finished later. | Serialize writes with refreshes or key by revision. | [Failure and freshness policy](../operations/caching-batching#failure-and-freshness-policy) |
| A request dies with `RequestResolver did not complete request` | The resolver skipped an entry, usually for a missing row. | Iterate the *entries* and settle each one. | [Resolver obligations](../operations/caching-batching#resolver-obligations) |
| Batched callers receive each other's data | Rows were paired to entries by position. | Index rows by id, then iterate the entries. | [Resolver obligations](../operations/caching-batching#resolver-obligations) |
| Duplicate ids reach the backend in one batch | Base batching collects entries; it does not collapse equal requests. | Deduplicate in the resolver, or add `RequestResolver.withCache`. | [Resolver obligations](../operations/caching-batching#resolver-obligations) |

### Symptoms: Schema and boundaries

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| Schema types seem reversed | Application `Type` and external `Encoded` were used at the wrong boundary. | Decode inbound `Encoded` to `Type`; encode `Type` before storage/wire output. | [Schema Type and Encoded mismatch](#schema-type-and-encoded-mismatch) |
| Extra or misspelled keys are silently accepted | The default `onExcessProperty: "ignore"` strips undeclared keys. | Choose the policy per boundary and test it. | [Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy) |
| `{ key: undefined }` fails but `{}` decodes | `Schema.optionalKey(S)` permits omission. A present `undefined` still has to pass `S`. | For a string **or** `undefined`, use `Schema.optional(Schema.String)`. Enable `exactOptionalPropertyTypes`. | [Optional fields, null, and Option](../data/schema-in-depth#6-optional-fields-null-and-option) |
| An omitted key decodes as absent despite a default | `withConstructorDefault` applies to `make` / `new` only. | `withDecodingDefault` / `withDecodingDefaultKey`. | [Default values](../data/schema#8-default-values) |
| Raw JSON fails with `Expected Option` | `Schema.Option(S)` is not a wire codec. | The `OptionFrom*` family. | [Optional fields, null, and Option](../data/schema-in-depth#6-optional-fields-null-and-option) |
| `decodeUnknownSync` throws a plain `Error` wrapping `AsyncFiberError` | The schema does asynchronous work. | An Effect runner (`decodeUnknownEffect`). | [Decoding and encoding — pick your result style](../data/schema#1-decoding-and-encoding-pick-your-result-style) |
| "Malformed JSON" and "wrong shape" produce the same response | The two outcomes were folded together. | Keep them distinct to the boundary. | [Keep "malformed" and "does not match" as different outcomes](../deep-dives/schema-from-external-input-to-domain-and-back#keep-malformed-and-does-not-match-as-different-outcomes) |
| A round-trip property fails for a valid codec | The asserted law is the wrong one. | Assert the law that holds for that codec. | [Assert the law that actually holds](../deep-dives/schema-from-external-input-to-domain-and-back#assert-the-law-that-actually-holds) |

### Symptoms: HTTP, RPC, and SQL

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| A GraphQL call fails despite usable data | A nonempty `errors` array fails the call by default. | Pass `{ partial: true }` as the second argument. `data` must still be non-null and decode. | [GraphQL](../interfaces/graphql) |
| A compressed upload gets `415`, `400` or `413` | Unsupported coding, malformed data or a decompressed body over the limit, respectively. | Use gzip or zlib-format deflate. Set `maxDecompressedSize` separately from the compressed-byte limit. | [Decompressing incoming bodies](../interfaces/http-server#decompressing-incoming-bodies) |
| A peer's `404` is reported as a schema failure | The success schema decoded the error body because the status was never checked. | `filterStatusOk` or `matchStatus` before decoding. | [Three failure classes](../interfaces/http-client#three-failure-classes) |
| A retried `POST` was applied twice | `retryTransient` does not look at the method. | Retry only replay-safe requests; use a server-honored idempotency key. | [Retries, time budgets, and cancellation](../interfaces/http-client#retries-time-budgets-and-cancellation) |
| A large upload exhausts memory | Buffered request bodies, multipart part count and file size default to no limit. | Set `HttpIncomingMessage.MaxBodySize`, `Multipart.MaxParts` and `MaxFileSize`. Limit a raw `request.stream` separately. | [Edge policy checklist](../interfaces/http-server#edge-policy-checklist) |
| `retryTransient({ times: 1 })` sent three requests | A `503` then a transport error spent two different retry budgets. | Put `filterStatusOk` before retry for one error budget. Cap `withRateLimiter`'s separate 429 retries too. | [Retries, time budgets, and cancellation](../interfaces/http-client#retries-time-budgets-and-cancellation) |
| Clients receive a `400` the OpenAPI document never mentions | The implicit decode failure is not in the contract until declared. | Add `HttpApiError.BadRequestNoContent` to the endpoint's errors. | [Status mapping is part of the contract](../interfaces/http-api#status-mapping-is-part-of-the-contract) |
| One RPC crash fails unrelated calls, even on other POSTs | An ordinary handler defect sends a fatal `Defect` by default. The client fails all pending calls. | Fix the defect; `disableFatalDefects: true` confines it to the failing request. | [Operational defaults](../interfaces/rpc#operational-defaults) |
| `concurrency: 1` on `RpcServer`, yet handlers overlap | `Rpc.fork` skips the server-wide semaphore. | Audit every `Rpc.fork`. | [Operational defaults](../interfaces/rpc#operational-defaults) |
| A procedure silently changed after merging groups | A duplicate tag replaces the earlier definition. | Prefix groups, or assert tag uniqueness in a test. | [Evolving a contract](../interfaces/rpc#evolving-a-contract) |
| Old clients fail with defects right after a deploy | A required payload field, tighter check, or new error member reached a peer that cannot decode it. | Evolve additively; add a new procedure for incompatible changes. | [Evolving a contract](../interfaces/rpc#evolving-a-contract) |
| A retried RPC mutation ran twice | A transport error doesn't prove the first write failed. | One idempotency key per intent, recorded with the mutation. | [Retried mutations need a ledger](../interfaces/rpc#retried-mutations-need-a-ledger) |
| Rows are left behind after a failed multi-write | A business rejection was caught **inside** `withTransaction` (so it attempted commit), or the first write ran before it. | Put the whole unit inside; recover outside. | [Transactions](../interfaces/sql#transactions) |
| A query fails with `SqlError` "the transaction has already ended" | It ran from a fiber forked inside a transaction that has since committed or rolled back. | Join or scope forked work inside the transaction, or start a new transaction for work that outlives it. | [Transactions](../interfaces/sql#transactions) |
| A duplicate email or webhook after a retry or rollback | An external effect ran inside a transactional or retried body. | Write an intent row in the transaction; deliver after commit with the event id as idempotency key. | [External effects after commit (outbox)](../interfaces/sql#external-effects-after-commit-outbox) |
| An edited migration never ran | The migrator compares only the latest recorded id. | Append-only migrations with higher ids. | [Operating migrations](../interfaces/sql#operating-migrations) |
| Overload turns into a restart loop | The readiness probe queues behind a saturated pool. | A short probe deadline with its own headroom; liveness independent of the database. | [Pools, reservations, and streaming](../interfaces/sql#pools-reservations-and-streaming) |

### Symptoms: effect/ui

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| `Component.Shared` remains in `R`, or two controls disagree | The readers have no common provider, or a nearer provider shadows it. | Host one provider above both with `Component.provide`. A service Layer alone won't satisfy `reads`. | [Component](../systems/ui#component), [shared preference test](../deep-dives/effect-ui-shared-state-and-remote-data#share-a-preference-without-a-global-variable) |
| Switching accounts shows the old user's record without a new request | The client changed, but the Query name and encoded arguments hit the same cache. | Build `Query.layer()` alongside the client in an account-keyed `Component.provide`. Partition persistent storage too. | [Two-account test](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account) |
| Selecting a different ticket briefly shows the previous title | A reused query binding can retain its last success while waiting for new arguments. | Use `dropPrevious: true` on the binding. Key the editor by ticket ID to reset the draft too. | [Query](../systems/ui#query) |
| A save overwrites someone else's change despite a revision check | The editor sent the refreshed revision with the old draft. | Capture the revision at the first edit and submit that revision. | [Conflict test](../deep-dives/effect-ui-shared-state-and-remote-data#save-the-revision-you-edited) |
| Save succeeded but the screen still shows old data | `Command.afterRefetch` also stops waiting on read failure or budget expiry. | Check the settled query against the receipt before clearing the draft. Retry the **read**, not the write. | [Command](../systems/ui#command), [readback test](../deep-dives/effect-ui-shared-state-and-remote-data#read-the-trace-in-two-columns) |
| A Scene click sends the message but the preference never changes | `HtmlScene` has a snapshot, not a running provider. | Assert `sent` there. Mount both readers and the provider in `HtmlPlay` to test propagation. | [Testing components](../systems/ui#testing-components) |

### Symptoms: observability

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| An "active" gauge never returns to zero | Interruption skipped the decrement or landed before cleanup was installed. | Bracket increment, work and decrement with `Effect.acquireUseRelease`. | [Gauges that follow a lifetime](../operations/observability#gauges-that-follow-a-lifetime) |
| Metric series and backend cost explode | Ids, URLs, or error text used as metric attributes. | Bounded vocabularies; detail goes in logs and span attributes. | [Cardinality: names and attribute sets are bounded](../operations/observability#cardinality-names-and-attribute-sets-are-bounded) |
| Logs stopped appearing as span events after a logger change | `Logger.layer([...])` replaces the whole default set, including `Logger.tracerLogger`. | List `Logger.tracerLogger` again, or pass `{ mergeWithExisting: true }`. | [Installing and swapping loggers](../operations/observability#installing-and-swapping-loggers) |
| Logs from startup fibers and finalizers bypass the installed logger | `Layer.merge(App, ObservabilityLayer)` builds the two side by side. | `App.pipe(Layer.provide(ObservabilityLayer))`. | [Layer order and shutdown](../operations/telemetry-export#layer-order-and-shutdown) |
| Logs and metrics are reported twice, or one trace path is silent | Two export paths installed for the same signal. | Exactly one export path per signal. | [One export path per signal](../operations/telemetry-export#one-export-path-per-signal) |
| The process hangs on exit with a dead collector | A manual flush waits without a deadline. | Set OTLP `shutdownTimeout` per exporter. Bound cancellable manual flushes separately with `Effect.timeoutOption` and handle `None`. | [Layer order and shutdown](../operations/telemetry-export#layer-order-and-shutdown) |
| A secret appears in logs | The value was unwrapped before logging. | Keep it `Redacted`; log only approved fields. | [Keeping secrets masked in log payloads](../operations/observability#keeping-secrets-masked-in-log-payloads) |
| A trace breaks at a queue, worker, or message bus | Fiber context does not cross serialized boundaries. | Carry a trace header and rebuild the parent with `Tracer.externalSpan`. | [Span and correlation rules](../operations/observability#span-and-correlation-rules) |

### Symptoms: durable systems and AI

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| An MCP endpoint on Workers complains about work outside the request | A long-lived MCP server owns fibers beyond the host request. | Use `layerHttpRequestScoped` with a sessionless protocol; do not advertise subscriptions. | [McpServer](../systems/mcp#mcpserver) |
| An activity executed again after a refactor | Replay looks up the recorded result by name and attempt, not source position. | Freeze persisted names; introduce a `V2` identity for incompatible changes. | [Replay, versioning, and rollout](../systems/workflows-durable-execution#replay-versioning-and-rollout) |
| Workflow finalizers or compensation didn't run at runner shutdown | An abandoned cluster attempt leaves those for replay. | Put process-local cleanup in a Scope, not `Workflow.addFinalizer`. Keep activities idempotent. | [Abandoned run attempts](../systems/workflows-durable-execution#abandoned-run-attempts) |
| The same persisted job ran on two workers | A lock is a lease: a stalled worker loses its claim while still running. | Make the sink reject stale owners; derive the idempotency key from the item id. | [Failure windows and honest guarantees](../tooling/persistence#failure-windows-and-honest-guarantees) |
| `MailboxFull` during a cold start | A volatile send hit the runner's resident-entity limit or an entity's mailbox limit. | Pace senders. Persisted messages wait in storage instead. | [Capacity limits and their defaults](../systems/cluster-sharding#capacity-limits-and-their-defaults) |
| One model turn floods a rate-limited dependency | Tool-call resolution runs with `concurrency: "unbounded"` by default. | Set a number. | [Tool-call resolution](../systems/ai-language-models#tool-call-resolution-concurrency-and-manual-dispatch) |
| A mutating tool ran before approval | Generation resolves eligible calls. Even with resolution disabled, prior approval decisions can trigger work. | Start with trusted history free of pending decisions. Set `disableToolCallResolution: true` for **new local** calls; authorize before dispatch. | [Tool-call resolution](../systems/ai-language-models#tool-call-resolution-concurrency-and-manual-dispatch) |
| An MCP toolkit tool returns only a generic internal error | An undeclared failure, defect or encoding failure occurred. | Inspect the logged cause and `_meta["website.effect/toolError"]`. Declare safe domain failures on the tool. | [McpServer](../systems/mcp#mcpserver) |
| `McpServer.elicit` can't reach a `2026-07-28` client | Stateless calls have no reverse requests. | In a Toolkit declare `failure: McpSchema.InputRequired` and **fail** with an instance. `McpServer.toolkit` sends `input_required`. Low-level `addTool` handlers **return** it instead. | [Human input](../systems/mcp#request-context-client-gating-and-human-input) |
| A Toolkit pause gives `-32602` instead of `input_required` | The client is on a session revision. | Use `McpServer.elicit` for a supported session form. Gate the choice by protocol and client capabilities. | [One gate for both eras](../deep-dives/exposing-an-effect-application-over-mcp#one-gate-for-both-eras) |
| `McpClient.callTool` fails with reason `InputRequiredError` | The tool paused for input. | Answer `reason.result.inputRequests`. Repeat the same call with keyed `inputResponses` and unchanged `requestState`. Read them from `McpSchema.McpRequestContext` in the handler. | [McpClient](../systems/mcp#mcpclient) |
| JSON-RPC `-32021` with `requiredCapabilities` | The client didn't advertise support for the requested input. | Advertise supported modes, e.g. `elicitation: { form: {} }`, or hide the tool with `McpSchema.EnabledWhen`. | [Client gating](../systems/mcp#request-context-client-gating-and-human-input) |
| A resumed `tools/call` fails with `InvalidParams` | Invalid arguments or a rejected continuation can produce `-32602`. | Check the echoed state and answers. The server must verify expiry, caller and intent; a seal doesn't authenticate the answer. | [Seal requestState](../deep-dives/exposing-an-effect-application-over-mcp#seal-requeststate) |
| Model retries loop or re-bill the prompt | Permanent failures are retried, or retries continue after output exists. | Check `error.isRetryable`, bound the schedule and stop after output or a side effect. | [Classifying a failure before retrying](../systems/ai-language-models#classifying-a-failure-before-retrying) |

### Symptoms: tests

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| A test is green but never ran | An Effect was returned from plain `it(...)`. | `it.effect`; enable the `floatingEffectInVitest` diagnostic. | [When green means nothing](../deep-dives/testing-an-effect-application#when-green-means-nothing) |
| A cancellation test passes even when cleanup crashes | `Exit.hasInterrupts` also matches interruption plus a defect. | Wait for acquisition, `yield* Fiber.interrupt(fiber)`, then `yield* Fiber.await(fiber)`. Assert `Cause.hasInterruptsOnly` on the failure and check cleanup ran once. | [Test interruption and cleanup](../deep-dives/testing-an-effect-application#test-interruption-and-cleanup) |
| A test passes alone but sees old console lines or a later clock in the suite | A shared `layer` block shares its test services too. | Set `{ buildPerTest: true }` on the outer block or provide the Layer inside a top-level `it.effect`. | [Sharing a layer across tests](../tooling/testing-dev-tooling#sharing-a-layer-across-tests) |
| A property check ends `Exhausted` | Filters discarded too many candidates. | Inspect `diagnostics` for `UnsupportedPattern`. Use constructive bounds like `isBetween` or supply an `arbitraryConstraint`. | [Arbitrary](../tooling/testing-dev-tooling#arbitrary) |
| A `FileSystem.layerNoop` test fails with `NotFound` or dies with `not implemented` | A method the code calls was not overridden. | Supply that method. | [Testing without a disk](../interfaces/platform-runtime-hosts#testing-without-a-disk) |
| `catchTag("InvalidValue")` on `Command.run` never fires | Parse failures arrive wrapped in one `ShowHelp`. | Inspect `ShowHelp.errors`. | [CliError](../tooling/cli-framework#clierror) |
| A test flakes | Real sleeps, polling, shared Layer state, or fixed ports. | Follow the flake protocol before adding a retry. | [When a test flakes](../deep-dives/testing-an-effect-application#when-a-test-flakes) |

### Symptoms: after an upgrade

| Symptom | Likely cause | First correction | Details |
| --- | --- | --- | --- |
| Binary RPC or cluster peers cannot decode each other; old EventLog records are unreadable | Codec or schema mismatch. Changing the transport won't rewrite stored bytes. | Match peer serializers and schemas. Keep a compatible reader for the old journal until migration. | [SchemaBinary](../concurrency/streaming-channels#schemabinary), [RpcSerialization](../interfaces/rpc#rpcserialization) |
| A CLI fails with `MissingOption` for a boolean flag nobody passed | An omitted boolean flag is no longer an implicit `false`. | `Flag.withDefault(false)`, `Flag.optional`, or a fallback. | [Flag](../tooling/cli-framework#flag) |
| `Config.string is not a function`; `Flag.integer` is missing | Constructors are PascalCase. | `Config.String`, `Config.Redacted`, `Flag.Int`, `Prompt.String`, and so on. | [Built-in constructors](../foundations/configuration-secrets#built-in-constructors), [Flag constructors at a glance](../tooling/cli-framework#flag-constructors-at-a-glance) |
| `Schema.toArbitrary` or `effect/testing/FastCheck` is missing; saved seeds no longer reproduce; tests report `Exhausted` | The fast-check bridge was replaced by the native `Arbitrary` engine. | `Arbitrary.schema(S)`, `{ arbitrary: { runs } }`; re-record saved failures. | [Arbitrary](../tooling/testing-dev-tooling#arbitrary) |
| `Stream.partition` branches are swapped, or `bufferSize` is rejected | It returns `[passes, fails]` and the option is `capacity`. Swapped names still type-check. | Reorder the destructuring; rename the option. | [Combining and splitting streams](../concurrency/streaming-channels#4-combining-and-splitting-streams) |
| `Stream.mapBoth` rejects `onSuccess`/`onFailure`; `Stream.scan` rejects a plain seed | The callbacks name stream channels; the seed is lazy. | `{ onElement, onError }`; `Stream.scan(() => seed, f)`. | [Transforming streams](../concurrency/streaming-channels#2-transforming-streams) |
| `"1.5 KiB"` is not assignable to `ByteSize.Input` | `ByteSize.Input` literals must be a whole number and a unit. | Parse text with `ByteSize.fromString`. | [ByteSize](../data/functional-toolkit#bytesize) |
| YAML that used to load now fails, or `yes`/`on`/unquoted values change type | `Yaml.parse` returns a `Result` instead of throwing, resolves scalars with the YAML 1.2 core schema, and rejects unquoted plain scalars containing `: `, unsupported tags and directives, and multi-document input. | Handle the `Result`; quote literal text; use `Yaml.parseAll` for document streams. | [Yaml](../concurrency/streaming-channels#yaml) |
| `getter.compose`, `new SchemaGetter.Getter`, `SchemaGetter.onSome`, or `SchemaTransformation.make` is missing | Getters and transformations are plain data with standalone combinators. | `SchemaGetter.compose` / `map` / `run`, `transformOptionalEffect`, `SchemaTransformation.composeTransformation`, `makeTransformation`. | [SchemaGetter](../data/schema-tooling#schemagetter), [SchemaTransformation](../data/schema-tooling#schematransformation) |
| Saved `Arbitrary` replay tokens no longer reproduce | Replay tokens encode the generator's shrinking and replay paths, which may change between releases while `Arbitrary` is unstable. | Re-run the property, re-record the token, and keep important failing inputs as regression tests. | [Arbitrary](../tooling/testing-dev-tooling#arbitrary) |
| A custom `OpenRouterClient.Service` mock no longer type-checks | The service interface includes `createDecisions`. | Implement it in the mock. | [Provider packages](../systems/ai-language-models#provider-packages) |
| `HttpServerResponse.file` rejects `contentLength` | The option does not exist; lengths come from the file and the requested range. | Delete the option. | [HttpPlatform](../interfaces/http-server#httpplatform) |
| Generated JSON Schema now says `"additionalProperties": true` | `Schema.toJsonSchemaDocument` emits open structs by default, unlike HttpApi's OpenAPI generator. | `{ onExcessProperty: "error" }` for closed structs. | [JsonSchema](../data/schema-tooling#jsonschema) |
| PostgreSQL rows no longer match the schema | Native `@effect/sql-pg` returns `bigint` for `int8`, `Date` for timestamps, text for scalar enums and `Uint8Array` for `bytea`. | Match the row schema or register a codec, especially for enum arrays. | [Native client codecs](../interfaces/sql#native-client-behavior-codecs-json-and-listen) |
| `listen` fails with `SqlError` after a disconnect | The old session's queue is dead and missed notifications aren't replayed. | Re-run `listen` in a fresh scope on reconnect; reread the source of truth after registering. | [PostgreSQL LISTEN](../interfaces/sql#native-client-behavior-codecs-json-and-listen) |
| `onExcessProperty: "preserve"` or `propertyOrder` is rejected | Both parse options were removed. | Model unknown keys with `Schema.Record` / `Schema.StructWithRest`. | [Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy) |
| Logs vanished from traces after installing a custom logger | `Logger.layer` replaces the whole logger set, `tracerLogger` included. | `Logger.layer([Logger.consoleJson, Logger.tracerLogger])`. | [Installing and swapping loggers](../operations/observability#installing-and-swapping-loggers) |
| Code from elsewhere fails with "Cannot find module" or missing exports | An Effect 3 import or a private path. | Use `effect/http`, `effect/http-api`, `effect/rpc`, `effect/sql` and `effect/encoding`; import `Arbitrary` from `"effect"`. | [Rename table](anti-patterns#effect-3-names-that-do-not-exist-in-effect-4), [Migration guide](https://github.com/Effect-TS/effect/blob/effect%404.2.1/MIGRATION.md) |
| `@effect/opentelemetry` cannot find `@opentelemetry/sdk-trace-base`, or `new BatchSpanProcessor(exporter)` no longer type-checks | The bridge requires OpenTelemetry JS SDK 3.x: `@opentelemetry/sdk-trace` replaces the base, node, and web trace packages, processors take an options object, and samplers and span limits are no longer read from `OTEL_*` variables. | Upgrade the OpenTelemetry peers together; `new BatchSpanProcessor({ exporter })`; set `sampler` and `spanLimits` in `tracerConfig`. | [OtelNodeSdk](../operations/telemetry-export#otelnodesdk) |
| `cookies.cookies[name]` is `undefined`, or a cookie does not expire | `Cookies` identifies a cookie by name, domain, and path, and `.cookies` is an array. | `Cookies.get` / `Cookies.getValue` / `Cookies.toRecord`; expire with the same `domain` and `path` that set it. | [Cookies](../interfaces/http-server#cookies) |
| `FileSystem.glob` rejects `exclude` or `dot` | `glob` takes one `PathFilter.Input` plus `{ root }`. | Use `!` patterns for exclusions or `PathFilter.select(pattern, { dot: true })` for dotfiles. | [PathFilter](../interfaces/platform-runtime-hosts#pathfilter) |
| `SchemaRepresentation.toCodeDocument is not a function` | Code generation moved to the experimental `Codegen` module. | `Codegen.Module` with `addSchemas` and `print`. | [Codegen](../data/schema-tooling#codegen) |
| `RpcServer.layerProtocolStdio` is not a Layer | The stdio protocol constructors are functions. | `RpcServer.layerProtocolStdio()`; pass `{ onStdinEnd: "interrupt" }` to stop when stdin closes. | [RpcServer](../interfaces/rpc#rpcserver) |
| A hand-built `Pool.Stats`, `Toolkit.HandlerContext`, `ChildProcessHandle`, `OpenAiClient`, or `MessageStorage` no longer type-checks | New required members: `acquiring`, `modelOutput`, `exitStatus`, `createTranscription`, `requestsForAddress`. | Implement the member. | [Pool](../concurrency/concurrency-coordination#pool), [MessageStorage](../systems/cluster-sharding#messagestorage) |
| Dashboards lost HttpApi client spans named `GET` | `HttpApiClient` spans are named like `GET /users/:id` and record `url.template`. | Update queries, or provide `HttpClient.SpanNameGenerator` to restore method-only names. | [Tracing, span names, and baggage](../interfaces/http-client#tracing-span-names-and-baggage) |
| A `ClusterCron` job that used to retry after a failure now waits for its next run | `ClusterCron` logs a failed run and schedules the next one. | Apply `Effect.retry` inside `execute` with your own stopping policy. | [ClusterCron](../systems/cluster-sharding#clustercron) |
| An MCP client no longer gets `structuredContent` from a tool that returns a string | String-typed success tools omit `outputSchema` and `structuredContent`. | Read `content`, and omit `schema` from `McpClient.callTool`. | [McpServer](../systems/mcp#mcpserver) |
| An MCP session id suddenly receives `404` | `McpServer.layerHttp` evicts the least recently used idle sessions beyond `maxSessions` (10,000 by default). | Reinitialize the session, or raise `maxSessions`. | [McpServer](../systems/mcp#mcpserver) |
| Serialized `Result` values have `success` instead of `value` | `Result.Success` serializes under its `success` property. | Read `success` from serialized results. | [Inspectable](../data/functional-toolkit#inspectable) |
| An environment variable set after startup is now visible, or one removed is gone | `ConfigProvider.fromEnv()` reads the environment at its first lookup, not when created. | Snapshot deliberately with `ConfigProvider.fromEnvRecord({ ...process.env })`. | [ConfigProvider](../foundations/configuration-secrets#configprovider) |
| `xs.map(String.repeat)` fails or produces unexpected values | Extra callback arguments select the data-first overload. | For strings, use `xs.map((n) => String.repeat("*", n))`; for functions, `xs.map((n) => String.repeat(n))`. | [String](../data/functional-toolkit#string) |
| Cluster entity dashboards or alerts go quiet: no spans named `Cart.get` or `Cart.client.get`, nothing matches `rpc.method = get` or `entity.type` | Entity RPC client and server spans are named `<EntityType>/<tag>`, `rpc.method` carries the same qualified name, and the entity attributes are `effect.cluster.entity.type` (client and server) and `effect.cluster.entity.id` (server). | Filter on `Cart/get` and the `effect.cluster.entity.*` attributes. | [ClusterMetrics](../systems/cluster-sharding#clustermetrics) |
| An `effect/ui` component stops compiling on `owner:` in `reads`, `Component.SharedOwner`, or `Component.Shared.Owner`, or after a patch release in general | Shared-state owners are now *providers* (`{ provider: X }`, `Component.SharedProvider`, `Component.Shared.Provider`), and every `effect/ui` module is experimental, so patch releases may break it. | Rename to the provider forms; pin the exact `effect` version and read Release History before each patch upgrade. | [Component](../systems/ui#component) |
| A hand-written `SlackChat` service or test fake no longer type-checks | The service gained `botId` and `findPosts`. | Add `botId: Effect.succeed(undefined)` and a `findPosts` implementation. | [Platform adapters](../systems/chat#platform-adapters) |

## “My Effect never ran”

Check the success type. `Effect<Effect<A, E, R>>` means the outer run returns the inner operation as a value. If a callback builds the operation and returns nothing, even that value is lost.

**Contextual fragment — wrong and corrected composition.**

<!-- effect-example id=troubleshooting.effect-not-run check=contextual -->
```ts
// Wrong: running `wrong` returns the save Effect without executing it.
const wrong = Effect.sync(() => saveEmployee(employee))

// Correct: compose the returned Effect.
const correct = Effect.flatMap(validateEmployee(employee), saveEmployee)

// Also correct inside Effect.gen: yield the operation.
const correctGen = Effect.gen(function*() {
  const valid = yield* validateEmployee(employee)
  return yield* saveEmployee(valid)
})
```

Supply `R`, then run once at the edge that owns the fiber. Calling `Effect.runPromise` inside a service starts another root without the caller's services or automatic cancellation. It turns failure into a rejection. See [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge) for the runners and a bridge when nesting is unavoidable.

The opposite mistake looks the same from the outside: **work that ran too early.** `Effect.succeed(Date.now())` and `Effect.fail(buildError())` evaluate their argument while the program is being built, so every run and every retry replays one captured value. Use `Effect.sync` or `Effect.suspend`, and pin the behavior with a laziness test — build the effect, assert the spy count is `0`, run it, assert `1` ([Prove laziness and the static contract](../tooling/testing-dev-tooling#prove-laziness-and-the-static-contract)).

If a branch appears skipped, inspect the result: `Effect.when(self, condition)` takes an `Effect<boolean>` and returns `Option.none()` on a false condition. For a plain boolean use `if` in `Effect.gen` ([Branching and looping](../foundations/core-runtime-execution#9-branching-and-looping)).

Official guide: [Running Effects](https://effect.website/docs/v4/getting-started/running-effects) (it names the `runFork` result `RuntimeFiber`; it is `Fiber<A, E>`).

## A service is still present in R

In `Effect<User, DbError, Users | SqlClient>` the program needs **both** services. In the fragment below only `Users` is required by `program`; SQL is private to the implementation. If `program` also needs `SqlClient`, switch to `Layer.provideMerge`.

**Contextual fragment — provide dependencies at the edge.**

```ts
const UsersLive = Layer.effect(Users, makeUsers).pipe(
  Layer.provide(SqlLive) // SqlLive is used to build Users and is not re-exposed.
)

const main = program.pipe(
  Effect.provide(UsersLive)
)
```

Use `Layer.provide(dependency)` when the dependency exists only to construct that Layer. Use `Layer.provideMerge(dependency)` when the dependency must also remain in the output for other consumers. `Layer.merge` combines sibling outputs; it does not automatically feed one sibling into another.

Reuse the same named Layer value when several branches must share one pool or scoped resource. Layer memoization is based on object identity inside one build graph; reconstructing equivalent expressions can acquire separate instances. Sharing also needs one enclosing build: two sibling `Effect.provide(PoolLive)` calls — sequential or concurrent — build two pools, because each writes to its own memo map, while the same provides nested under an enclosing build of `PoolLive` reuse it. `{ local: true }` and `Layer.fresh` rebuild on purpose. The measured matrix is in [What is shared, and what is rebuilt](../foundations/services-context-layers#what-is-shared-and-what-is-rebuilt).

A clean `R` is not proof of correct wiring. `Clock`, `ConfigProvider`, `Console`, `Random`, and `Tracer` are references with live defaults, so a forgotten test override compiles and silently uses the real one ([Default services](../foundations/services-context-layers#default-services)); and an `Effect.provide(LiveLayer)` buried inside reusable logic makes `R` look satisfied while hard-wiring production I/O into every test.

If a cast hid the requirement, the lookup can die. Check `Context.isServiceNotFoundError(defect)` and read `.key`. If the **wrong** service arrives instead, check for [two tags using the same string key](../foundations/services-context-layers#context).

## Typed failure versus defect and interruption

`Effect.fail(error)` contributes to `E`. A throw in `Effect.sync`, `map`, or `gen`, a rejected `Effect.promise`, and `Effect.die` produce defects. Interruption records cancellation. All three can appear in one `Cause`.

**Contextual fragment — preserve the intended channel.**

<!-- effect-example id=troubleshooting.failure-vs-defect check=contextual -->
```ts
const request = Effect.tryPromise({
  try: (signal) => fetch(url, { signal }),
  catch: (cause) => new NetworkError({ cause })
})

const recovered = request.pipe(
  Effect.catchTag("NetworkError", () => cachedResponse)
)

// Use at a deliberate boundary only: this removes NetworkError from E by
// turning it into a defect. Effect.catchTag can no longer recover it afterward.
const unrecoverable = request.pipe(Effect.orDie)
```

This adapter treats every rejection before headers as `NetworkError`. A `404` resolves normally. For production, check status, keep the body read inside the cancellable thunk and classify unexpected adapter faults before falling back ([Cancellable adapters](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks)).

Read **all** `cause.reasons` before choosing recovery:

- **A defect wins.** A dying finalizer after a typed failure can already leave `[Die(error), Die(defect)]`. If `[Fail(error), Die(defect)]` reaches typed recovery, `catch`, `catchTag`, `result` and `retry` also promote the failure and propagate both. `mapError` maps each `Fail` in place.
- **A recorded interrupt is not a pending interrupt.** With `[Fail(e), Interrupt]` and no pending cancellation, recovering the first `Fail` replaces the entire cause. An external interrupt of a running fiber can instead skip `catchCause` and even `Effect.exit`. Register cleanup with `onExit` or `onInterrupt`; inspect `Fiber.await` from a different fiber. Ignore only `Cause.hasInterruptsOnly(cause)` for expected cancellation. See [Recovery and mixed causes](../foundations/errors-option-result#recovery-and-mixed-causes).

`Effect.catchDefect` selects the first defect. If it recovers, other recorded reasons disappear too. This plugin boundary handles **one recognized defect only** and preserves every other cause:

```ts
import { Effect, Predicate } from "effect"

declare const runBandImportPlugin: Effect.Effect<string, "BandFileMissing">

const isolated = runBandImportPlugin.pipe(
  Effect.catchCause((cause) => {
    const reason = cause.reasons[0]
    if (cause.reasons.length === 1 && reason?._tag === "Die" &&
      Predicate.isError(reason.defect) && reason.defect.name === "PluginCrash") {
      return Effect.logError("band import plugin crashed").pipe(Effect.as("plugin disabled"))
    }
    return Effect.failCause(cause)
  })
)
```

Official guide: [Unexpected Errors](https://effect.website/docs/v4/error-management/unexpected-errors).

## Scope closed or resource leaked

Find **which scope** owns the finalizer. `Pool.get` ties the borrow to the caller's scope. [`ScopedCache.get`](../operations/caching-batching#scopedcache) does not: eviction can close the entry while a caller is still using it. Use [`RcMap`](../concurrency/concurrency-coordination#rcmap) for a scoped lease by key.

**Contextual fragment — keep acquisition and use under one scope.**

```ts
const query = Effect.scoped(
  Effect.gen(function*() {
    const connection = yield* Pool.get(pool)
    return yield* connection.execute("select 1")
  })
)
```

Returning `connection` from `Effect.scoped` is a bug: its borrow has already ended. Return plain data, move the caller into the same scope, or expose the owned resource through a scoped Layer whose consumers run while that Layer is alive.

Give each request its own scope for borrows, but share the **pool** across requests. Run a long-lived application Layer with `Layer.launch` and a platform `runMain`. For a non-Effect host use one `ManagedRuntime` and call `dispose()` (or use `await using`). Stop admission and drain first: `dispose()` interrupts managed fibers and awaits cleanup before releasing the Layer ([Bridge into a host that is not Effect](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#bridge-into-a-host-that-is-not-effect)).

Check the acquisition site:

- **`Scope` in `R` leaves the choice to the caller.** Use `Effect.scoped` around the work or `Layer.effect` for a service that lives as long as the build ([Write the ownership ledger first](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#write-the-ownership-ledger-first)).
- **One `acquireRelease` per handle.** The release is registered only after the acquire effect succeeds, so an acquire that opens two handles and fails on the second leaks the first ([One bracket per resource](../deep-dives/anatomy-of-a-real-effect-application#one-bracket-per-resource)).
- **Tie per-run resources to the stream.** `Stream.unwrap` over a scoped acquisition lets early `take(n)` or a decode failure release the handle too ([Owning resources inside a stream](../concurrency/streaming-channels#6-owning-resources-inside-a-stream)).

`acquireRelease` requires release with `E = never`; `acquireUseRelease` can report a typed close failure. Both mask interruption during release. A finalizer can still use `Effect.timeoutOption` around a cancellable wait. If the close itself is uninterruptible, use a driver deadline ([When cleanup can fail](../foundations/core-runtime-execution#10-when-cleanup-can-fail)).

Official guide: [Scope](https://effect.website/docs/v4/resource-management/scope).

## Success-only cleanup

Code after `yield* work` runs only on success. Adding `tapError` still misses cancellation. Install cleanup before work starts, without an interruptible gap after acquisition.

| Instance | What goes wrong | Structural fix | Details |
| --- | --- | --- | --- |
| A `Deferred` completed after a fallible step | Waiters hang when the step fails or is interrupted | `Deferred.into(step, d)` publishes the producer's `Exit` | [Deferred](../foundations/fibers-scopes-runtimes#deferred) |
| An "in-flight" gauge decremented after the work | The gauge stays high after a failure or timeout | `Effect.acquireUseRelease` around increment, work and decrement | [Gauges that follow a lifetime](../operations/observability#gauges-that-follow-a-lifetime) |
| A subscription or file closed when the consumer finishes | It leaks on early stop, failure, or interruption | A scoped acquisition; `Stream.unwrap` for streams | [Proving a subscription did not leak](../concurrency/concurrency-coordination#proving-a-subscription-did-not-leak) |
| A resolver entry settled only when a row exists | The caller dies with `RequestResolver did not complete request` | Iterate the entries and settle every one | [Resolver obligations](../operations/caching-batching#resolver-obligations) |
| A span or exporter closed only on clean shutdown | Telemetry from the failing path — the interesting one — is lost | A scoped exporter Layer, provided beneath the application | [Layer order and shutdown](../operations/telemetry-export#layer-order-and-shutdown) |
| Partial multi-step setup left behind on failure | Earlier steps stay created | Exit-aware releases inside one `Effect.scoped` | [Roll back partial work with exit-aware finalizers](../deep-dives/failure-retry-fallback-and-interruption#roll-back-partial-work-with-exit-aware-finalizers) |

After successful acquisition, assert cleanup **once** on success, typed failure, defect and interruption. Also test a failed acquisition: no release of a handle never acquired. See [Test lifetimes, not just values](../deep-dives/testing-an-effect-application#test-lifetimes-not-just-values).

## Fiber, Queue, Deferred, Latch, and TestClock hangs

A hang usually means the program has no event capable of satisfying its wait:

- `Fiber.join` waits for that fiber’s completion. Joining a server, `Effect.never`, or an unbounded stream is intentionally permanent.
- `Queue.take` waits for an element; a bounded `Queue.offer` waits for capacity. Supply a producer/consumer and call `Queue.end` or `Queue.fail` when the protocol finishes.
- `Deferred.await` needs a completion path on every outcome. `Deferred.into(producer, d)` publishes even an interrupted producer's `Exit` once started. If the producer might never start, its owner must settle `d`.
- `Latch.await` waits until open. Decide which supervised fiber owns `Latch.open` and what happens on its failure.
- Bound live subscriptions in tests. [`PubSub.end(bus, last)`](../concurrency/concurrency-coordination#pubsub) repeats `last` on subsequent takes; it does **not** finish `Stream.fromPubSub`. Use `Stream.takeUntil` with a terminal variant or `Stream.fromPubSubTake`.
- `Queue.takeN(q, n)` is `takeBetween(q, n, n)`. Positive capacity caps the wait even before closing; closing can shorten the batch again. `takeAll` waits for at least one; `clear` takes what's ready without waiting ([Consuming](../concurrency/concurrency-coordination#consuming-the-consumer-picks-its-waiting-policy)).
- A consumer blocked in `take` learns nothing from a producer fiber that died. Propagate a terminal signal with `Queue.end`, `Queue.fail`, or `Queue.into(q)` ([Queue lifecycle](../concurrency/concurrency-coordination#queue-lifecycle-who-ends-it-and-what-a-failure-does)).
- `Queue.shutdown` interrupts pending `take` and `Queue.await` callers on an open queue, so their follow-up `andThen` steps never run. Pending single offers instead return `false`, and batch offers return their unaccepted suffix. An existing closing cause is preserved. Attach terminal reactions with `Effect.onExit` and observe consumers with `Fiber.await`.
- A forked subscriber can miss the first events. `{ startImmediately: true }` runs the synchronous prefix only. Wait for registration or its failure before publishing ([When a forked fiber starts](../foundations/fibers-scopes-runtimes#when-a-forked-fiber-starts)).
- `Effect.race` waits for the first *success*. A main task that fails while a never-ending side task is healthy leaves `race` waiting forever; use `Effect.raceFirst` ([Running a side task](../concurrency/scheduling-time#running-a-side-task-for-as-long-as-the-main-task-runs)).

**Contextual fragment — virtual time must be driven from another fiber.**

```ts
const fiber = yield* Effect.sleep("10 seconds").pipe(
  Effect.as("ready"),
  Effect.forkChild
)

yield* TestClock.adjust("10 seconds")
const result = yield* Fiber.join(fiber)
```

Joining first deadlocks: execution never reaches `adjust`. Top-level `it.effect` provides [`TestClock.layer()`](../tooling/testing-dev-tooling#testclock). Unlike standalone `TestClock.make`, the Layer tracks continuations of woken sleepers until suspension or the live `warningDelay` bound. It cannot guarantee initial readiness: if setup is still awaiting a callback, the first sleep may start **after** the advance. [Signal each phase](../deep-dives/testing-an-effect-application#synchronize-on-phases-not-on-turns) instead of counting `yieldNow` turns.

Don't fix a blocked join with `forkDetach`. Transfer work that must outlive a request to a bounded, Layer-owned supervisor ([Choosing a fork by its owner](../foundations/fibers-scopes-runtimes#choosing-a-fork-by-its-owner)).

Official guide: [Fibers](https://effect.website/docs/v4/concurrency/fibers) (its prose calls `Effect.yieldNow()`; `Effect.yieldNow` is a value, and the guide does not mention the `startImmediately` fork option).

## Unbounded by default

Check what can grow at **each** stage. A bound on active calls doesn't bound waiting fibers; a byte limit on one frame doesn't bound a whole response.

| API or setting | What is unbounded | Bound it with | Details |
| --- | --- | --- | --- |
| `Stream.callback`, `Stream.fromEventListener` | pending events | `bufferSize`; `strategy` only on `callback`. Synchronous `offerUnsafe` cannot wait. | [Creating streams](../concurrency/streaming-channels#1-creating-streams) |
| `Queue.unbounded()`, `PubSub.unbounded()` | outstanding jobs or the slowest subscriber's backlog | bounded, dropping or sliding policy | [Queue](../concurrency/concurrency-coordination#queue) |
| `SubscriptionRef.changes` | backlog behind a slow subscriber, even with a bounded stage downstream | limit subscription lifetime; poll `SubscriptionRef.get` for snapshots | [SubscriptionRef](../concurrency/state-mutable-references#subscriptionref) |
| `{ concurrency: "unbounded" }` | in-flight effects | a numeric limit at the producer; a shared semaphore for the dependency | [Write the execution policy first](../deep-dives/structured-concurrency-through-a-bounded-worker#write-the-execution-policy-first) |
| `RpcServer` `concurrency` | concurrently running handlers | a number; note that `Rpc.fork` bypasses it | [Operational defaults](../interfaces/rpc#operational-defaults) |
| AI tool-call resolution `concurrency` | tool handlers started by one model turn | a number on the generation call | [Tool-call resolution](../systems/ai-language-models#tool-call-resolution-concurrency-and-manual-dispatch) |
| HTTP request bodies, multipart part count and file size | bytes collected per request | `HttpIncomingMessage.MaxBodySize`, `Multipart.MaxParts`, `Multipart.MaxFileSize` | [Edge policy checklist](../interfaces/http-server#edge-policy-checklist) |
| Raw `Ndjson`, `Stream.splitLines`, `SchemaBinary` | one incomplete line or frame | `maxLineBytes` on NDJSON **byte** decoders, `maxFrameSize` on binary. `Stream.limitBytes` caps total bytes before text decoding. | [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides) |
| `Stream.groupByKey` | key count and queue of new groups | limit keys, drain groups and expire idle ones. `bufferSize` (4096) is **per key**. | [Transforming streams](../concurrency/streaming-channels#2-transforming-streams) |
| `Stream.runCollect`, `Sink.collect()` | the whole stream | `Stream.take`, a fold, or a bounded `Sink` | [Running streams](../concurrency/streaming-channels#3-running-streams) |
| Retry options with a predicate and no `schedule` or `times` | attempts, with zero delay | `schedule`, `times`, or both | [Shorthand options for retry and repeat](../concurrency/scheduling-time#shorthand-options-for-retry-and-repeat) |

The [RPC serializers](../interfaces/rpc#rpcserialization) have their own defaults: `16 * 1024 * 1024` UTF-16 code units per NDJSON line (`maxBufferSize`), 16 MiB per binary frame (`maxFrameSize`).

## Retrying the wrong error channel

`Effect.retry` reacts to typed failure, not defects, and reruns the entire wrapped Effect. Place it around the smallest idempotent operation, before `orDie`, and filter by retryability.

**Contextual fragment — bounded and classified retry.**

```ts
const retryTransient = Schedule.exponential("200 millis").pipe(
  Schedule.setInputType<HttpError>(),
  Schedule.while(({ input }) => input.retryable),
  Schedule.upTo({ times: 5 })
)

const response = callProvider.pipe(
  Effect.retry(retryTransient),
  Effect.catchTag("HttpError", reportPermanentFailure)
)
```

`times: 5` allows **six calls**: the initial call and five retries. `Schedule.upTo({ duration })` checks elapsed time at a schedule step; it does not shorten a delay or cancel a call. Classify permanent failures before retrying, respect `Retry-After` and add jitter for many clients.

Use a stable idempotency key enforced by the receiver. Even a Workflow Activity can repeat a write after a crash between external commit and recording its `Exit`.

Check four common mistakes:

- **A defect is never retried, and must not be.** Mapping every rejection of a foreign Promise to one retryable error makes a `TypeError` in the adapter look like an outage; recognize the failures the contract allows and `Effect.die` the rest ([Cancellable adapters](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks)).
- **The options form can be a hot loop.** `Effect.retry(effect, { while: isTransient })` with no `schedule` and no `times` retries immediately and without limit ([Shorthand options](../concurrency/scheduling-time#shorthand-options-for-retry-and-repeat)).
- **Reusing a Promise.** `Effect.tryPromise(() => pending)` retries the same rejection; `Effect.tryPromise(() => send())` starts a new call. A rejected `Effect.promise` is a defect and never reaches `retry` ([Retry policy checklist](../concurrency/scheduling-time#retry-policy-checklist)).
- **Timeout placement changes the meaning.** `Effect.timeout` before `retry` bounds each attempt and turns `TimeoutError` into a retry input the policy must classify; after `retry` it bounds the whole operation ([Where the timeout sits relative to retry](../deep-dives/failure-retry-fallback-and-interruption#where-the-timeout-sits-relative-to-retry)).

`HttpClient.retryTransient` replays a `POST` as readily as a `GET` ([HttpClient](../interfaces/http-client#retries-time-budgets-and-cancellation)). A transport failure can leave an [RPC mutation](../interfaces/rpc#retried-mutations-need-a-ledger) with an unknown outcome. Don't retry a [model call](../systems/ai-language-models#classifying-a-failure-before-retrying) after visible output or a side effect.

Official guide: [Retrying](https://effect.website/docs/v4/error-management/retrying).

## Schema Type and Encoded mismatch

For a Schema `S`, `S["Encoded"]` is the boundary representation and `S["Type"]` is the domain value after decoding. A transformation makes the distinction visible—`Schema.NumberFromString` is encoded as a string and decoded as a number.

**Contextual fragment — decode inbound, encode outbound.**

```ts
const EmployeeId = Schema.NumberFromString

const id: Effect.Effect<number, Schema.SchemaError> =
  Schema.decodeUnknownEffect(EmployeeId)("42")

const encoded: Effect.Effect<string, Schema.SchemaError> =
  Schema.encodeEffect(EmployeeId)(42)
```

HttpApi decodes request params/query/payload before the handler and encodes handler successes/errors for the response. `SqlSchema` encodes its request before `execute` and decodes unknown driver rows afterward. Do not decode a value again merely because it crossed an internal function boundary.

This demonstrates direction, not ID validation: `NumberFromString` decodes `"oops"` to `NaN` and a blank to `0`. Check the spelling before conversion and constrain the result to the [allowed numeric range](../data/schema#5-refinements-check-and-refine). For input already typed as `string`, `decodeEffect` checks the encoded type at the call site too.

Three boundary mistakes compile cleanly and fail only at run time:

- **The excess-property policy was never chosen.** The default `onExcessProperty: "ignore"` strips undeclared keys, so `{ id, admin: true }` decodes successfully. That is right for a tolerant reader and wrong for a config file, a signed payload, or a PATCH body; decide per boundary and test it ([Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy)).
- **A synchronous decoder inside `Effect.sync`.** `Effect.sync(() => Schema.decodeUnknownSync(S)(input))` has error type `never`, so bad input is a defect that no `catchTag("SchemaError")` can see; use `Schema.decodeUnknownEffect(S)(input)`. Decoding and then `orElseSucceed(default)` hides malformed input behind a plausible value.
- **Absence, `undefined`, and `null` were treated as one state.** `Schema.optionalKey(S)` permits omission; `S` decides whether a present `undefined` passes. `Schema.optional(S)` also allows `undefined`. For JSON PATCH use `Schema.optionalKey(Schema.NullOr(Schema.String))` to distinguish omission, clearing and replacement ([Optional fields, null, and Option](../data/schema-in-depth#6-optional-fields-null-and-option)).

Official guide: [Introduction to Effect Schema](https://effect.website/docs/v4/schema/introduction).

## Missing platform Layer

Effect separates capabilities from host implementations. Importing `FileSystem`, `Path`, `HttpClient`, or server interfaces gives types and operations, not a Node/Bun/Deno/browser implementation.

Typical outer-edge choices include:

| Requirement | Example implementation Layer |
| --- | --- |
| outbound `HttpClient` | `FetchHttpClient.layer`, `NodeHttpClient.layerUndici` / `layerNodeHttp`, or the host equivalent |
| `FileSystem` | `NodeFileSystem.layer`, Bun/Deno equivalent, or `FileSystem.layerNoop` in a narrow test |
| `Path` | `Path.layer` for POSIX, `NodePath.layer` for host paths on Node |
| Node HTTP server | `NodeHttpServer.layer(createServer, options)` |
| terminal/worker/platform services | the corresponding `@effect/platform-*` Layer |

Keep [platform imports at the edge](../interfaces/platform-runtime-hosts#keep-platform-and-unstable-imports-behind-a-capability). When changing [hosts](../interfaces/platform-runtime-hosts#choosing-a-host), check who runs the fiber, what cancels it and whether shutdown awaits cleanup.

## Incompatible unstable package versions

Keep application `effect` and `@effect/*` integration packages on the same release; compiler tooling such as `@effect/tsgo` has its own version line. Unstable packages share internal symbols, Schema types, Context tags, and peer dependencies; mixing release lines can produce huge structural errors or values that look identical but are not compatible.

Inspect the installed graph rather than only `package.json`:

**Runnable diagnostic command.**

```sh
pnpm list --depth Infinity --json
```

Pin exact versions—no caret or tilde—for `effect` and every `@effect/*` runtime package, update them together, and install with the committed lockfile. Tool-only packages can have separately documented version lines, but their Effect peer must still resolve coherently. Install by exact version ([Getting Started](../foundations/getting-started#install-effect-4)).

Passing a runtime guard is not proof of compatibility. `Option.isOption` checks a string marker (`"~effect/Option"`); `Context` looks up a string key. Two copies can recognize each other's values and still disagree about their shape. A changed key can break lookup entirely.

**Between processes, check the wire format.** Test old and new peers together before a rolling upgrade. A changed binary envelope can break [cluster runners and client-only nodes](../systems/cluster-sharding#transport-options). Keep a compatible reader for existing [EventLog journal entries](../systems/event-log-event-sourcing#eventjournal) until migration; changing transports doesn't rewrite them.

## What to capture in a bug report

Include exact package versions, the inferred `Effect<A, E, R>`, and a minimal reproducer with the same platform Layer. Record the `Exit` and **every** reason tag in order; [remove secrets and personal data](../operations/observability#privacy-allow-list-fields-before-they-are-buffered) before sharing logs, causes or configuration. For hangs, include the last completed phase, which fiber owns the scope, what should wake it, buffer and concurrency limits, schedule and clock.

Then consult [Core Runtime & Execution](../foundations/core-runtime-execution), [Services, Context & Layers](../foundations/services-context-layers), [Errors, Option & Result](../foundations/errors-option-result), [Concurrency & Coordination](../concurrency/concurrency-coordination), [Schema](../data/schema), and [Testing & Dev Tooling](../tooling/testing-dev-tooling) for the full API surface. To choose between plausible primitives, use [Choosing Effect Primitives](../reference/choosing-effect-primitives); to review a change before it ships, use the [Review Checklists](../reference/review-checklists).
