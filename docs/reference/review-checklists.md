# Review Checklists

Pick the sections affected by the change. In a design review, leave undecided questions open. When reviewing a diff or generated code, look for evidence in the implementation and tests. For each applicable question you can't answer **yes**, name a failure case and the smallest check that would expose it.

For example, “the app uses `Layer.effect`” doesn't prove one pool is shared. Send two requests, count acquisitions, then count releases after shutdown. Follow each link for the reasoning or use [Troubleshooting](../troubleshooting/troubleshooting-and-anti-patterns) for symptoms and [Choosing Effect Primitives](choosing-effect-primitives) for alternatives.

## Effect construction and running

- Is every constructor chosen by how the wrapped code fails — `Effect.try` / `Effect.tryPromise` for code that can throw or reject, `Effect.sync` / `Effect.promise` only for code that cannot? [Creating effects](../foundations/core-runtime-execution#1-creating-effects)
- Is every argument to `Effect.succeed` and `Effect.fail` a value that is safe to compute while the program is being built — no clock reads, counters, or side effects? [Creating effects](../foundations/core-runtime-execution#1-creating-effects)
- Do cancellable adapters declare and forward `signal`? If a retry must wait for teardown, does cleanup await settlement instead of just requesting abort? [Cancellable adapters for promises and callbacks](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks)
- Does each adapter's `catch` recognize the failures its contract allows and turn everything else into a defect, instead of mapping every rejection to one retryable error? [Cancellable adapters for promises and callbacks](../foundations/core-runtime-execution#8-cancellable-adapters-for-promises-and-callbacks)
- Is the diff free of runners (`runPromise`, `runSync`, `runFork`, a second `ManagedRuntime`) inside services, handlers, and domain functions? [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge)
- Where a host can represent cancellation, does the edge use `runPromiseExit` (or `runFork`) with `{ signal }` rather than collapsing every outcome into a rejection? [Running effects at an owned edge](../foundations/core-runtime-execution#11-running-effects-at-an-owned-edge)
- Is every Effect that is constructed also returned, yielded, or composed — none built inside a callback and dropped, none nested by `Effect.map`? [“My Effect never ran”](../troubleshooting/troubleshooting-and-anti-patterns#my-effect-never-ran)
- Can the callback accept exactly the arguments the operator passes? For example, does a lambda keep the `Effect.forEach` index out of a function's optional second parameter? [Generated-code anti-pattern index](../troubleshooting/anti-patterns)
- Does branching and looping use ordinary `if` / `for` inside `Effect.gen` (and `Effect.when` with an `Effect<boolean>`), with none of the removed `Effect.if` / `unless` / `loop` / `zipRight` family? [Branching and looping](../foundations/core-runtime-execution#9-branching-and-looping)
- Do operations worth tracing use a stable `Effect.fn("name")` span rather than a different name for each request? [Sequencing with gen & fn](../foundations/core-runtime-execution#2-sequencing-with-gen-fn)
- Is pure, synchronous, dependency-free logic left as plain functions instead of being wrapped in Effect? [Decide what to leave out](../deep-dives/adopting-effect-in-an-existing-codebase#decide-what-to-leave-out)

## Errors and recovery

- Is each new unpleasant outcome placed deliberately: ordinary negative answers in `A`, caller-actionable conditions in `E`, broken invariants as defects, and interruption left alone? [Designing the error model](../foundations/errors-option-result#designing-the-error-model)
- Does every error variant carry the facts its policy needs as fields (`retryable`, ids, limits) rather than a message to parse? [Designing the error model](../foundations/errors-option-result#designing-the-error-model)
- Are missing, conflict, unavailable, timeout, corrupt, and forbidden kept distinct wherever their policies differ — and is "not found" produced only by a query that succeeded and returned nothing? [Designing the error model](../foundations/errors-option-result#designing-the-error-model)
- Does each `catch*` use the narrowest selector that expresses the policy, leaving the undecided variants in `E`? [Selective recovery beyond one tag](../foundations/errors-option-result#selective-recovery-beyond-one-tag)
- Is every handler clearly one of recover, translate, compensate, or observe — with no catch that exists only to empty `E`? [Recover at the narrowest owner](../deep-dives/failure-retry-fallback-and-interruption#recover-at-the-narrowest-owner)
- Does folding (`Effect.match`, `matchEffect`) happen only at the terminal boundary that owns the response? [Folding both channels at a boundary](../foundations/errors-option-result#folding-both-channels-at-a-boundary)
- Is every whole-union classification closed with `Match.exhaustive` or `Match.tagsExhaustive`, with no `default` branch or unexplained `Match.orElse`? [Classifying an error union](../foundations/errors-option-result#classifying-an-error-union)
- Can a typed handler safely replace the **whole** cause? Test `[Fail(A), Fail(B)]` and `[Fail(A), Interrupt]`: the first `Fail` can win. If any companion reason matters, guard `catchCause` and re-fail unrecognized causes intact. [Recovering from a mixed Cause](../foundations/fibers-scopes-runtimes#recovering-from-a-mixed-cause)
- Does a defect beside a typed failure stop typed recovery and retry? Does a cancellation test interrupt a running fiber, verify `onExit` cleanup and inspect its final `Exit` from outside? [Recovery and mixed causes](../foundations/errors-option-result#recovery-and-mixed-causes)
- Is the diff free of `Effect.orDie`, `Effect.ignoreCause`, and `catchCause(() => Effect.void)` used only to tidy types? [Fallback values and ignoring failures](../foundations/errors-option-result#fallback-values-and-ignoring-failures)
- Is every retry classified, bounded in attempts and elapsed time, paced with backoff, and wrapped around the smallest idempotent operation? [Retry policy checklist](../concurrency/scheduling-time#retry-policy-checklist)
- Is it clear whether each timeout bounds one attempt or the whole retried operation? [Where the timeout sits relative to retry](../deep-dives/failure-retry-fallback-and-interruption#where-the-timeout-sits-relative-to-retry)
- Do public error values expose only stable tags and safe identifiers — no `cause`, driver message, SQL text, or `Redacted`? [Designing the error model](../foundations/errors-option-result#designing-the-error-model)
- When several problems must be reported together, are they accumulated as data (`Effect.validate`, `Effect.partition`, `mode: "result"`)? [Accumulating errors instead of failing fast](../foundations/errors-option-result#accumulating-errors-instead-of-failing-fast)

## Services and Layers

- Is each service named for a business capability, with domain-verb methods that return Effects and never throw? [Designing a service contract](../foundations/services-context-layers#designing-a-service-contract)
- Does the constructor capture stable dependencies only? Leave request services and the borrower's `Scope` in method `R` when callers must supply them. Test two principals against one live service. [Designing a service contract](../foundations/services-context-layers#designing-a-service-contract)
- Is the service shape free of implementation details: no SQL client, transaction handle, logger, or concrete class in parameters or fields? [Designing a service contract](../foundations/services-context-layers#designing-a-service-contract)
- Does a new service have a substitution reason (test, tenant, vendor, lifetime) rather than existing to make one helper mockable? [Designing a service contract](../foundations/services-context-layers#designing-a-service-contract)
- Are live implementations provided only at application or module edges, and fakes only at test edges? [Providing one value or building a graph](../foundations/services-context-layers#providing-one-value-or-building-a-graph)
- Is the application graph provided once — one enclosing `Effect.provide`, `Layer.launch`, or `ManagedRuntime` — rather than per request or per call? [What is shared, and what is rebuilt](../foundations/services-context-layers#what-is-shared-and-what-is-rebuilt)
- Do shared consumers use the same Layer object in one live memo map? Is release verified after the last owning scope closes? [What is shared, and what is rebuilt](../foundations/services-context-layers#what-is-shared-and-what-is-rebuilt)
- Do tenants get distinct clients where required? Different input values don't change the memo key. Check what `Layer.fresh` or `{ local: true }` rebuilds, including dependencies. [Providing dependencies by seam](choosing-effect-primitives#providing-dependencies-by-seam)
- Does the Layer bracket each handle it opens? If it shares an existing handle via `Layer.succeed`, is the external owner still alive through its last use? [Resourceful services](../foundations/services-context-layers#resourceful-services)
- Does a Layer that must see another's output receive it through `Layer.provide` / `provideMerge` rather than sitting beside it in `Layer.merge`? [Reading and composing the graph](../foundations/services-context-layers#reading-and-composing-the-graph)
- Do test Layers honor the production contract, including typed failures, and does each test prove that the fake — not a live default — answered? [Test layers and substitution](../foundations/services-context-layers#test-layers-and-substitution)
- Is there exactly one composition root per executable, and does it install configuration and observability before dependents acquire anything? [What the composition root owns](../deep-dives/anatomy-of-a-real-effect-application#what-the-composition-root-owns)

## Configuration and secrets

- Is there one `Config` program that defines a valid deployment, with no `process.env` reads or second hand-written parser elsewhere? [Designing the startup contract](../foundations/configuration-secrets#designing-the-startup-contract)
- Is each setting explicitly required, optional, or defaulted — and do credentials, bind addresses, CORS origins, and destructive modes have no silent default? [Deciding required, optional, and defaulted](../foundations/configuration-secrets#deciding-required-optional-and-defaulted)
- Does a typo still fail startup? Use `Config.withDefault` or `Config.option` for absence; `Config.orElse` can mask malformed input and source errors. Are defaults themselves valid, since they bypass decoding? [Absence is not malformed input](../foundations/configuration-secrets#absence-is-not-malformed-input)
- Are numeric bounds, duration syntax, and URL shape validated in the `Config` itself, not after startup? [Validating more than syntax](../foundations/configuration-secrets#validating-more-than-syntax)
- Is live-versus-fake infrastructure selected by an explicit mode rather than by whether a token is present? [Deciding required, optional, and defaulted](../foundations/configuration-secrets#deciding-required-optional-and-defaulted)
- Is source precedence written down next to the provider composition, and is key mapping done in one place? [Precedence and composition](../foundations/configuration-secrets#precedence-and-composition)
- Is a custom `ConfigProvider` Layer provided *beneath* the Layers that read it, not merged beside them? [Precedence and composition](../foundations/configuration-secrets#precedence-and-composition)
- Does a configuration failure cause zero resource acquisitions — do pool, listener, and exporter Layers depend on the typed config service? [Install configuration before anything that depends on it](../foundations/configuration-secrets#install-configuration-before-anything-that-depends-on-it)
- Are secrets read with `Config.Redacted`, kept wrapped until the single call that needs the bytes, and never logged after `Redacted.value`? [Redacted](../foundations/configuration-secrets#redacted)
- Do schemas that decode a secret set `disallowEncode` / `disallowJsonEncode` wherever their encoded side leaves the process? [Secrets that arrive through a schema](../foundations/configuration-secrets#secrets-that-arrive-through-a-schema)
- Do config tests use an in-memory provider and cover absent, malformed, and boundary values without mutating `process.env`? [Testing the contract](../foundations/configuration-secrets#testing-the-contract)

## Resources, scopes, and fibers

- Can the reviewer name, for every new resource, fiber, and runtime, who closes it, what bounds it, and what runs when it loses? [Three questions for anything that runs](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#three-questions-for-anything-that-runs)
- Is each acquisition bracketed separately so a failed second acquisition releases the first? Use `acquireUseRelease` for one use or `acquireRelease` for a scoped lifetime. [One bracket per resource](../deep-dives/anatomy-of-a-real-effect-application#one-bracket-per-resource)
- Is every `Scope` in a signature discharged by a deliberate choice (`Effect.scoped`, a Layer, a held scope), never by accident at the entrypoint? [`Scope` left in `R` means nobody owns it yet](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#scope-left-in-r-means-nobody-owns-it-yet)
- Do scoped values stay inside their scope — nothing returned from `Effect.scoped` that is still borrowed? [Scope closed or resource leaked](../troubleshooting/troubleshooting-and-anti-patterns#scope-closed-or-resource-leaked)
- Is all cleanup attached structurally (`ensuring`, `onExit`, `acquireRelease`), so it also runs on failure and interruption? [Success-only cleanup](../troubleshooting/troubleshooting-and-anti-patterns#success-only-cleanup)
- Is cleanup failure visible where it matters? Can the operation actually be interrupted at its deadline, including time spent cleaning up the interrupted work? [When cleanup can fail](../foundations/core-runtime-execution#10-when-cleanup-can-fail)
- Is each fork chosen by its owner — `forkChild`, `forkScoped`, `forkIn`, or a `FiberSet` / `FiberMap` — and does every `forkDetach` name who stops it? [Choosing a fork by its owner](../foundations/fibers-scopes-runtimes#choosing-a-fork-by-its-owner)
- Can background work finish after the request scope closes **without** a request-owned handle? A different fork owner doesn't extend that handle's lifetime. [Bridge into a host that is not Effect](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#bridge-into-a-host-that-is-not-effect)
- Is the subscription installed before the first publish? `startImmediately` runs the synchronous prefix only; wait for a handshake if registration can suspend. [When a forked fiber starts](../foundations/fibers-scopes-runtimes#when-a-forked-fiber-starts)
- Do all waiters learn about startup failure or cancellation? To share one result, complete a `Deferred` with the `Exit`; `completeWith` can repeat work per waiter. [Deferred](../foundations/fibers-scopes-runtimes#deferred)
- Does a public cancel operation say whether it requests cancellation or awaits cleanup? [Requesting cancellation versus awaiting cleanup](../foundations/fibers-scopes-runtimes#requesting-cancellation-versus-awaiting-cleanup)

## Concurrency, queues, and streams

- Is the execution policy written down before the code: bound, order, failure mode, and shutdown behavior? [Write the execution policy first](../deep-dives/structured-concurrency-through-a-bounded-worker#write-the-execution-policy-first)
- Is work sequential or bounded per traversal **and** across simultaneous requests? Count waiters separately from active permits, and calls per second separately from both. [Put shared limits around the actual bottleneck](../deep-dives/structured-concurrency-through-a-bounded-worker#put-shared-limits-around-the-actual-bottleneck)
- Does every queue, PubSub, and buffer have a capacity and an overflow strategy chosen as a policy? [Queue](../concurrency/concurrency-coordination#queue)
- Is loss visible even when an offer returns `true`? A full sliding queue silently evicts; use sequence gaps or count rejections with a dropping strategy. [Make loss observable](../concurrency/concurrency-coordination#make-loss-observable)
- Does the last producer end the queue on success and propagate failures on error? Does shutdown join the workers rather than equating `Queue.await` with finished processing? [Queue lifecycle](../concurrency/concurrency-coordination#queue-lifecycle-who-ends-it-and-what-a-failure-does)
- Do producers accept `Queue.Enqueue` and consumers `Queue.Dequeue`, so only wiring code sees the full queue? [Put queue roles in function signatures](../concurrency/concurrency-coordination#put-queue-roles-in-function-signatures)
- Can `takeN` and `takeBetween` consumers process a short batch on close or when capacity is smaller than the requested minimum? [Consuming: the consumer picks its waiting policy](../concurrency/concurrency-coordination#consuming-the-consumer-picks-its-waiting-policy)
- Does a test show who gets a message with two readers, a late reader and nobody listening? [Delivery semantics: Queue or PubSub](../concurrency/concurrency-coordination#delivery-semantics-queue-or-pubsub)
- Is every shared-state transition one `Ref.update` / `modify` call over an immutable value, with `SynchronizedRef` for effectful transitions and `Effect.tx` for multi-cell atomicity? [One transition, one call](../concurrency/state-mutable-references#one-transition-one-call)
- Are `Stream.callback` and `fromEventListener` given a `bufferSize`? If every byte matters, can the producer pause, await offers or fail on overflow? A synchronous listener can't suspend. [Back-pressure across push sources](../deep-dives/streaming-ingestion-without-accidental-buffering#back-pressure-across-push-sources)
- Does a test split a record across pulls and pack good and bad records into one pull? `Ndjson.decodeSchema` rejects a whole parsed chunk on schema failure. For per-row recovery, decode JSON first. [Ndjson](../concurrency/streaming-channels#ndjson)
- Are resources acquired inside the stream (`Stream.unwrap`, `Stream.scoped`) so they close on early stop as well as completion? [Owning resources inside a stream](../concurrency/streaming-channels#6-owning-resources-inside-a-stream)
- Does `Stream.retry` reopen both source and decoder at a record boundary, upstream of writes? Does an overall budget still stop reconnects if output resets the retry schedule? [Handling stream failures](../concurrency/streaming-channels#5-handling-stream-failures)
- Does a checkpoint advance only past contiguous committed rows? Test a disconnect after a partial batch and a restart with duplicate input. [Delivery and transaction semantics](../deep-dives/streaming-ingestion-without-accidental-buffering#delivery-and-transaction-semantics)
- Are queued elements, chunk sizes, batches and concurrent writes bounded separately? Is `runCollect` reserved for small inputs? [Where buffering hides](../concurrency/streaming-channels#7-where-buffering-hides)

## Schema boundaries

- Is untrusted input decoded exactly once, at ingress, with no casts (`as Model`, `as EmployeeId`) standing in for a decode? [The boundary pipeline](../deep-dives/schema-from-external-input-to-domain-and-back#the-boundary-pipeline)
- Were the boundary questions answered before the schema was written: who produces the input, what absence means, which keys are allowed, who reads the errors? [Answer eight questions before writing the schema](../deep-dives/schema-from-external-input-to-domain-and-back#answer-eight-questions-before-writing-the-schema)
- Is the excess-property policy chosen per boundary and covered by a test? [Parse options are boundary policy](../data/schema-in-depth#5-parse-options-are-boundary-policy)
- Is the decode runner chosen by who consumes the failure, with `decodeUnknownEffect` inside Effect code and no synchronous decoder inside `Effect.sync`? [Decoding and encoding — pick your result style](../data/schema#1-decoding-and-encoding-pick-your-result-style)
- Does every optional field state what absent, `undefined`, and `null` mean, using the matching helper? [Optional fields, null, and Option](../data/schema-in-depth#6-optional-fields-null-and-option)
- Are decoding defaults (`withDecodingDefault*`) and constructor defaults (`withConstructorDefault`) used for the side they actually affect? [Default values](../data/schema#8-default-values)
- Do external numbers use `Schema.Finite`, `Schema.Int`, or explicit checks rather than bare `Schema.Number`? [Refinements](../data/schema#5-refinements-check-and-refine)
- Are transport, domain, and stored-row shapes separate schemas, with transformations that are reversible where data is written back? [Treat stored rows as another encoded form](../deep-dives/schema-from-external-input-to-domain-and-back#treat-stored-rows-as-another-encoded-form)
- Are "malformed" and "does not match" kept as different outcomes, and are issue details kept out of user-facing text? [Keep "malformed" and "does not match" as different outcomes](../deep-dives/schema-from-external-input-to-domain-and-back#keep-malformed-and-does-not-match-as-different-outcomes)
- When JSON Schema or OpenAPI is published, does its excess-property setting match the runtime parser's? [JsonSchema](../data/schema-tooling#jsonschema)
- Does a change to a persisted or wire schema keep old encoded values decodable, or introduce a new versioned identity? [Evolve persisted and wire schemas safely](../deep-dives/schema-from-external-input-to-domain-and-back#evolve-persisted-and-wire-schemas-safely)
- Do codec tests use named malformed fixtures as well as generated valid values, and assert the round-trip law that actually holds? [Assert the law that actually holds](../deep-dives/schema-from-external-input-to-domain-and-back#assert-the-law-that-actually-holds)

## HTTP and RPC boundaries

- Does each handler only translate one decoded request into one use-case Effect — no runner, no `SqlClient`, no client construction? [Handlers are lazy adapters](../interfaces/http-api#handlers-are-lazy-adapters)
- Does all request work stay in the request fiber, so a disconnect or shutdown can interrupt it? [Request work stays in the request fiber](../interfaces/http-server#request-work-stays-in-the-request-fiber)
- Is every member of the public error union mapped to a truthful status through an exhaustive matcher, with the implicit `400` declared? [Status mapping is part of the contract](../interfaces/http-api#status-mapping-is-part-of-the-contract)
- Is authentication done in middleware with a narrow decoded principal, and authorization checked per operation against actor, action, tenant, and resource? [Authentication is not authorization](../interfaces/http-api#authentication-is-not-authorization)
- Are body size, multipart limits, CORS origins, redacted headers, proxy trust, and the shutdown window set explicitly? [Edge policy checklist](../interfaces/http-server#edge-policy-checklist)
- Is the listener allocated during Layer acquisition, bound to port `0` in tests, and proven released? [Own the listener](../interfaces/http-server#own-the-listener-acquire-late-bind-port-0-prove-release)
- Do the request scope and time budget cover body consumption, not just headers? If the caller skips the body on error, does `HttpClient.withScope` own cancellation? [Response lifetimes](../interfaces/http-client#response-lifetimes-and-withscope)
- Is the response status checked before the success schema is decoded, and are transport, status, and decode failures kept distinct? [Three failure classes](../interfaces/http-client#three-failure-classes)
- Is every user-supplied URL allow-listed, resolved to a public address, and re-validated on each redirect? [User-controlled destinations](../interfaces/http-client#user-controlled-destinations)
- Is each RPC contract change classified as compatible or not, deployed in the right order, and covered by a version-skew test through a real serializer? [Evolving a contract](../interfaces/rpc#evolving-a-contract)
- Does the RPC server bound handler concurrency and keep work inside the returned Effect or Stream? `Rpc.fork` bypasses the semaphore. Does a test show which pending calls fail on a handler defect? [Operational defaults](../interfaces/rpc#operational-defaults)
- Do retried RPC or HTTP mutations carry one idempotency key per intent that the server records with the mutation? [Retried mutations need a ledger](../interfaces/rpc#retried-mutations-need-a-ledger)
- Is enforcement done at the server edge, with client middleware treated as a convenience only? [Client middleware attaches; only the server edge enforces](../interfaces/rpc#client-middleware-attaches-only-the-server-edge-enforces)
- Are both the request and each record bounded in the right units? Check NDJSON byte limits (`maxLineBytes`, HttpApi `maxElementBytes`) separately from RPC's decoded string limit (`maxBufferSize`). [Wire codec limits](choosing-effect-primitives#wire-codec-json-ndjson-or-schemabinary)

## SQL and persistence

- Do dependencies point one way — transport, use case, domain repository, SQL implementation, `SqlClient` — with the transaction boundary owned by the use case? [Where SQL belongs in an application](../interfaces/sql#where-sql-belongs-in-an-application)
- Is every value interpolated through the `sql` tagged template or its helpers, never concatenated into statement text? [The star: parameterized tagged-template queries](../interfaces/sql#the-star-parameterized-tagged-template-queries)
- Is the whole atomic unit inside `withTransaction`, and does every failure leave the body so that recovery happens outside? [Transactions](../interfaces/sql#transactions)
- Are external effects (email, webhook, HTTP export, model call) kept out of the transaction and delivered after commit from an intent row? [External effects after commit (outbox)](../interfaces/sql#external-effects-after-commit-outbox)
- Does each repository expose one stable storage error, check which constraint fired before reporting a conflict, and leave defects alone? [Normalizing errors at a repository boundary](../interfaces/sql#normalizing-errors-at-a-repository-boundary)
- Are rows decoded through a Schema that matches the driver's actual result types? [Upgrading @effect/sql-pg to the native client](../interfaces/sql#native-client-behavior-codecs-json-and-listen)
- Are migrations append-only with increasing ids, compatible with the release still running, and free of long backfills at startup? [Operating migrations](../interfaces/sql#operating-migrations)
- Is the pool sized from the database-wide budget, and is everything that *holds* a connection (transaction, stream, listener) bounded in time? [Pools, reservations, and streaming](../interfaces/sql#pools-reservations-and-streaming)
- Is there a repository contract suite against a real database, rather than an identity `withTransaction` fake? [Verification levels](../interfaces/sql#verification-levels)
- Does a failed `queue.take` leave a worker available for a later retry? Catch delivery failure **outside** the handler, reuse the same key on redelivery and monitor dead letters. [PersistedQueue](../tooling/persistence#persistedqueue)
- Is each external-write outcome classified as failed-before, known-failed, or unknown, with no blind replay of the unknown case? [Classify every outcome of an external write](../deep-dives/durability-and-distribution-ladder#classify-every-outcome-of-an-external-write)
- Does `ClusterWorkflowEngine.layer` have `Sharding` and durable `MessageStorage`? Test a handover, not just `WorkflowEngine.layerMemory`. Providing `Persistence` won't store these replies. [ClusterWorkflowEngine](../systems/cluster-sharding#clusterworkflowengine)
- Does replay from the start reuse recorded activity results and stable external keys? If a short wait can't start over, is `inMemoryThreshold: 0` set? By default, positive sleeps up to 60 seconds use an in-memory activity. [DurableClock](../systems/workflows-durable-execution#durableclock)
- Under `ClusterSchema.WithTransaction` with `SqlMessageStorage`, does a test inspect rows after a typed activity failure? Its failed `Exit` is reply data, so preceding writes can commit. Use an inner `sql.withTransaction` if they must roll back. [Activity](../systems/workflows-durable-execution#activity)
- Are persisted names — workflow tags, activity names, queue and deferred names — frozen while runs are in flight? [Replay, versioning, and rollout](../systems/workflows-durable-execution#replay-versioning-and-rollout)

## Caching and batching

- Was the waste shape measured first, and does the tool match it: one effect, one repeated key, or many keys at once? [Which problem do you have?](../operations/caching-batching#which-problem-do-you-have)
- Does each key include every fact that changes the answer, including tenant and permission scope? Separating resolver batches doesn't isolate a shared cache. [Keys are logical values](../operations/caching-batching#keys-are-logical-values)
- Are capacity and expiry appropriate for successes and failures? Count backend calls when retrying a cached failure. [Failure and freshness policy](../operations/caching-batching#failure-and-freshness-policy)
- Can a slow refresh safely finish after a newer `set` or invalidation? If not, serialize writes or version the keys. [Failure and freshness policy](../operations/caching-batching#failure-and-freshness-policy)
- Can the caller stop using an entry before eviction closes it? If not, use a scoped borrow such as `RcMap.get` instead of assuming a `ScopedCache.get` is a lease. [ScopedCache](../operations/caching-batching#scopedcache)
- Does every resolver settle every entry exactly once, join rows to entries by identity, and decide what a missing row means? [Resolver obligations](../operations/caching-batching#resolver-obligations)
- Does a batch test include a duplicate id, a missing row and results in a different order? Deduplicating the lookup must not strand a waiting caller. [Resolver obligations](../operations/caching-batching#resolver-obligations)
- Is a memoized single effect (`Effect.cached`, `cachedWithTTL`) constructed once where its owner lives, not per call? [Caching a single Effect](../operations/caching-batching#caching-a-single-effect)
- Are cache and resolver behavior tested with counters and virtual time rather than sleeps? [Testing a cache deterministically](../operations/caching-batching#testing-a-cache-deterministically)

## UI state and remote data

- Does each value have one owner? Avoid mirroring the same state in a framework Atom and an Effect component Model. [Choosing effect/ui](../systems/ui#choosing-effect-ui)
- Is the shared provider above both readers for as long as they need the value? Verify which Model stays mounted when a service key changes. [Shared state and service lifetime](../systems/ui#shared-state-and-service-lifetime)
- Can two accounts open the **same id** and see only their own data? Partition the Query key or replace `Query.layer()` alongside the client. Check [persisted entries](../systems/ui#querypersistence) separately. [Two readers, one RPC per account](../deep-dives/effect-ui-shared-state-and-remote-data#two-readers-one-rpc-per-account)
- After an intervening refresh, does Save still send the draft's original revision? Does a conflict preserve the draft? [Save the revision you edited](../deep-dives/effect-ui-shared-state-and-remote-data#save-the-revision-you-edited)
- If Save succeeds but its refetch fails, can the user retry just the read? `Command.afterRefetch` can stop waiting on failure or budget expiry. [What a mutation changes](../systems/ui#what-a-mutation-changes)
- Does a [mounted test](../systems/ui#testing-components) assert what both readers see and count calls **below** the cache? [Choose a test that can catch the mistake](../deep-dives/effect-ui-shared-state-and-remote-data#choose-a-test-that-can-catch-the-mistake)

## Observability signals and export

- Does each new signal name the question or alert it serves, and is it the right kind — log, span, or metric? [Which signal answers which question](../operations/observability#which-signal-answers-which-question)
- Are span names operation types and metric attributes bounded vocabularies — no ids, raw URLs, SQL text, or error messages? [Cardinality: names and attribute sets are bounded](../operations/observability#cardinality-names-and-attribute-sets-are-bounded)
- Is every logged or attributed field allow-listed and classified, with no whole objects (config, headers, bodies, rows, prompts) passed to a logger? [Privacy: allow-list fields before they are buffered](../operations/observability#privacy-allow-list-fields-before-they-are-buffered)
- Are secrets omitted from logs, including SDK errors and request headers that might echo a value after unwrapping? [Keeping secrets masked in log payloads](../operations/observability#keeping-secrets-masked-in-log-payloads)
- Is a failure logged once, where recovery or translation is decided, with stable event text and variables in fields? [Logging practice](../operations/observability#logging-practice)
- Does a custom `Logger.layer([...])` keep `Logger.tracerLogger` (or use `mergeWithExisting`) when logs should still appear on spans? [Installing and swapping loggers](../operations/observability#installing-and-swapping-loggers)
- Is trace context carried explicitly across queues, workers, and message buses, and is malformed inbound context dropped rather than rejected? [Span and correlation rules](../operations/observability#span-and-correlation-rules)
- Are in-flight gauges decremented in a finalizer? [Gauges that follow a lifetime](../operations/observability#gauges-that-follow-a-lifetime)
- Is each signal exported through exactly one path, installed once at the root and provided *beneath* the application Layers? [One export path per signal](../operations/telemetry-export#one-export-path-per-signal)
- Does every flush have a deadline, and is the collector kept out of readiness checks? [Layer order and shutdown](../operations/telemetry-export#layer-order-and-shutdown)
- Is the sampling owner written down, and are SLIs computed from unsampled metrics? [Sampling has one owner per path](../operations/telemetry-export#sampling-has-one-owner-per-path)
- Is telemetry verified with recording Layers and privacy or cardinality tests, not only by eyeballing a dashboard? [Verifying telemetry](../operations/telemetry-export#verifying-telemetry)

## Tests

- Does each test state its claim, boundary, replaced requirements, and oracle — and would a believable wrong implementation fail it? [Model the proof before writing the test](../deep-dives/testing-an-effect-application#model-the-proof-before-writing-the-test)
- Is every Effect-returning test written with `it.effect` (or `it.live`), never returned from plain `it(...)`? [When green means nothing](../deep-dives/testing-an-effect-application#when-green-means-nothing)
- Does each recovery policy have a typed-failure test, and does resourceful code have an interruption or cleanup case? [Test interruption and cleanup](../deep-dives/testing-an-effect-application#test-interruption-and-cleanup)
- Are failures asserted structurally through `Exit` — tag and fields — rather than by message text or `Cause` snapshots? [Assert typed failures as data](../deep-dives/testing-an-effect-application#assert-typed-failures-as-data)
- Is time driven with `TestClock` in fork–adjust–join order, synchronized on handshakes rather than `yieldNow` counts or real sleeps? [Synchronize on phases, not on turns](../deep-dives/testing-an-effect-application#synchronize-on-phases-not-on-turns)
- Does a retry or TTL test assert the timeline and the non-retryable path, not just the final value? [Testing a policy](../concurrency/scheduling-time#testing-a-policy)
- Do fakes record what they received and choose each scripted answer when the returned Effect runs, so forwarding, call counts, and retries are asserted rather than assumed? [Spy, lazy, and clock-driven fakes](../deep-dives/testing-an-effect-application#spy-lazy-and-clock-driven-fakes)
- Does the test exercise the claimed boundary? `HttpApiTest.groups` exercises HTTP codecs; `RpcTest.makeClient` skips serialization. Neither opens a socket. [In-memory test runtimes](../tooling/testing-dev-tooling#in-memory-test-runtimes-shipped-with-effect)
- Do real fixtures come from scoped Layers, with unique names per worker, a real readiness probe, and loud cleanup failures? [A contract for real fixtures](../deep-dives/testing-an-effect-application#a-contract-for-real-fixtures)
- Do property tests derive generators from Schemas with constructive checks, and keep each shrunk counterexample as a permanent example test? [What a derived generator cannot test](../tooling/testing-dev-tooling#what-a-derived-generator-cannot-test)
- Are laziness and the exact `E` and `R` pinned where they are part of the contract? [Prove laziness and the static contract](../tooling/testing-dev-tooling#prove-laziness-and-the-static-contract)
- Did the CI command collect the tests this change added, and is the built artifact launched somewhere in the pipeline? [The built-artifact lane](../deep-dives/testing-an-effect-application#the-built-artifact-lane)

## Hosts, startup, and shutdown

- Is there a clear owner per application lifetime, such as a platform `runMain`, a warmed `ManagedRuntime` or a Web handler with `ready()` and `dispose()`? [Choosing a host](../interfaces/platform-runtime-hosts#choosing-a-host)
- Is every long-lived thing a row in an ownership ledger with an owner scope, a bounded release, and a proof? [Write the ownership ledger first](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#write-the-ownership-ledger-first)
- Is startup all-or-nothing: closed to traffic, acquire in dependency order, probe through the assembled graph, publish ready last? [Startup is a transaction](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#startup-is-a-transaction)
- Are liveness, readiness, and draining separate answers, with liveness never checking dependencies and readiness false while draining? [Liveness, readiness, and draining are different questions](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#liveness-readiness-and-draining-are-different-questions)
- Is shutdown one operation — closing the root scope — that stops intake, drains within a deadline, interrupts survivors, and releases in reverse order? [One shutdown operation](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#one-shutdown-operation)
- Is ordering that matters expressed as a Layer dependency rather than as a convention between `Layer.mergeAll` peers? [One shutdown operation](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#one-shutdown-operation)
- Does the sum of shutdown bounds fit inside the platform's grace period, and is the code free of `process.exit()`? [Signals, exit codes, and the time budget](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#signals-exit-codes-and-the-time-budget)
- Does a foreign host reject pre-aborted calls, forward later aborts and stop admission before draining? `dispose()` interrupts remaining work rather than waiting for normal completion. [A production-shaped bridge](../recipes/managed-runtime-integration#a-production-shaped-bridge)
- Do platform and unstable `effect/<area>` imports sit behind app-owned capabilities, imported by one module each? [Keep platform and unstable imports behind a capability](../interfaces/platform-runtime-hosts#keep-platform-and-unstable-imports-behind-a-capability)
- Does each cross-cutting policy — time, recurrence, configuration, capacity, execution, export, atomicity — have exactly one owning value? [One owner per policy](../deep-dives/anatomy-of-a-real-effect-application#one-owner-per-policy)
- Do lifetime tests assert live state before close and terminal state after, including a failed startup? [Test the lifetime, not just the behavior](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#test-the-lifetime-not-just-the-behavior)

## MCP servers

- On a request-bound host, does the endpoint use `layerHttpRequestScoped` with sessionless protocols and no subscriptions, rather than depending on long-lived server fibers? [McpServer](../systems/mcp#mcpserver)
- Does every server layer list the protocol revisions it accepts, with at most one stateless revision, and is the Streamable HTTP endpoint deployed with its `allowedOrigins`, content-type, and accept checks intact? [McpServer](../systems/mcp#mcpserver)
- On an OAuth-protected HTTP endpoint, does middleware establish a verified principal and each tool check its permissions? Keep tool arguments out of caller identity. [Exposing an Effect Application over MCP](../deep-dives/exposing-an-effect-application-over-mcp)
- Does each tool declare its failure schema, carry honest `Readonly` / `Destructive` / `Idempotent` annotations, use `Tool.Strict` where unexpected arguments must be rejected, and stay hidden from clients that cannot use it via `McpSchema.EnabledWhen`? [McpServer](../systems/mcp#mcpserver)
- Do writes requiring confirmation fail closed when unavailable? Use `McpServer.elicit` only with capable session clients or `InputRequired` on the stateless protocol. Verify returned state, caller, intent and expiry before acting. [Exposing an Effect Application over MCP](../deep-dives/exposing-an-effect-application-over-mcp)
- Can a retried `tools/call` (a broken stream, a resumed round trip) run twice without a second side effect, and is an `ErrorReporter` wired so undeclared tool failures page someone? [McpServer](../systems/mcp#mcpserver)

## Upgrading Effect versions

- Were experimental APIs and their generated output rechecked even for a patch upgrade? [GraphQL](../interfaces/graphql), [networking](../interfaces/platform-runtime-hosts#host), [effect/ui](../systems/ui)
- Are `effect` and every `@effect/*` package pinned to one exact version, with a single installed copy of `effect`? [Incompatible unstable package versions](../troubleshooting/troubleshooting-and-anti-patterns#incompatible-unstable-package-versions)
- Were the per-package changelogs read for changes that alter bytes on the wire or on disk, and is there a coordinated rollout plan for them? [Stability and support](../#stability-and-support)
- Have old and new peers exchanged real frames, or is a coordinated cutover planned? Check old journal entries and stored cluster messages separately from runner traffic. [Transport options](../systems/cluster-sharding#transport-options)
- For boolean CLI flags that may be omitted, is a default, `Flag.optional` or a fallback supplied? Test omission as well as negation. [Flag](../tooling/cli-framework#flag)
- Were `Config`, `Flag`, and `Prompt` constructors renamed to PascalCase, and `Config.mapOrFail` to `Config.mapEffect`? [Built-in constructors](../foundations/configuration-secrets#built-in-constructors)
- Were property tests moved to `Arbitrary.schema` and `{ arbitrary: { runs } }`, opaque filters replaced with constructive checks, and saved failures re-recorded? [Arbitrary](../tooling/testing-dev-tooling#arbitrary)
- Were PostgreSQL row Schemas re-checked against the native client's result types, JSON parameters wrapped in `sql.json`, and multi-statement strings split? [Upgrading @effect/sql-pg to the native client](../interfaces/sql#native-client-behavior-codecs-json-and-listen)
- Were JSON Schema consumers and snapshots checked against open-by-default output? [JsonSchema](../data/schema-tooling#jsonschema)
- Inside `Effect.gen`, are `Option` and `Result` explicitly converted, and fibers, refs and deferreds accessed through their operations rather than yielded directly? [Moving between Option, Result, and Effect](../foundations/errors-option-result#moving-between-option-result-and-effect)
- Were `PersistedQueue` retry options moved to `make`, and are dead-lettered items monitored? [PersistedQueue](../tooling/persistence#persistedqueue)
- Do Effect diagnostics run in CI so removed APIs and floating Effects fail the build? [Effect diagnostics in the editor and in CI](../foundations/getting-started#effect-diagnostics-in-the-editor-and-in-ci)

## Deeper checklists on other pages

These sections go further than a review question can. Use them when a section above turns up more than one "no".

| Area | Checklist |
| --- | --- |
| Application shape, composition root, policies | [Anatomy — Operational checklist](../deep-dives/anatomy-of-a-real-effect-application#operational-checklist) |
| Lifetimes, startup, readiness, shutdown | [Owning Lifetimes — Operational checklist](../deep-dives/owning-lifetimes-startup-readiness-and-shutdown#operational-checklist) |
| Failure, retry, fallback, interruption | [Failure — Operational checklist](../deep-dives/failure-retry-fallback-and-interruption#operational-checklist), [Retry policy checklist](../concurrency/scheduling-time#retry-policy-checklist) |
| Bounded workers and structured concurrency | [Structured Concurrency — Operational checklist](../deep-dives/structured-concurrency-through-a-bounded-worker#operational-checklist) |
| Streaming ingestion | [Streaming Ingestion — Operational checklist](../deep-dives/streaming-ingestion-without-accidental-buffering#operational-checklist) |
| Schema boundaries | [Schema — Operational checklist](../deep-dives/schema-from-external-input-to-domain-and-back#operational-checklist), [Proving the boundary](../recipes/schema-httpapi-sql-boundary#proving-the-boundary) |
| HTTP edge limits | [Edge policy checklist](../interfaces/http-server#edge-policy-checklist), [What each test ring proves](../interfaces/http-api#what-each-test-ring-proves) |
| Durability, queues, workflows, cluster | [Durability Ladder — Operational checklist](../deep-dives/durability-and-distribution-ladder#operational-checklist), [Recovery testing and operations](../systems/workflows-durable-execution#recovery-testing-and-operations) |
| Observability before production | [Before production](../recipes/production-observability#before-production), [Verifying telemetry](../operations/telemetry-export#verifying-telemetry) |
| Tests | [Testing — Operational checklist](../deep-dives/testing-an-effect-application#operational-checklist), [When green means nothing](../deep-dives/testing-an-effect-application#when-green-means-nothing) |
| Host bridges | [How to test this seam](../recipes/managed-runtime-integration#how-to-test-this-seam) |
| AI capabilities | [Production rules for model calls](../systems/ai-language-models#production-rules-for-model-calls), [AI — Operational checklist](../deep-dives/building-a-production-ai-capability#operational-checklist) |
| UI state and effects | [Atom performance & correctness](../deep-dives/reactivity-from-atoms-to-mastery#performance-correctness-checklist), [effect/ui navigation and lifetime](../deep-dives/effect-ui-shared-state-and-remote-data#decide-what-should-survive-navigation) |
| Brownfield adoption | [How to know you are done](../deep-dives/adopting-effect-in-an-existing-codebase#how-to-know-you-are-done) |
