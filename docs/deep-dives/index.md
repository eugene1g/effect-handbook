# Deep Dives

Pick a guide by the decision you face. For example, if a save succeeds but the next read fails, should the editor clear the draft? The Effect UI guide runs that case. If you already have a React app, start with the Atom guide instead.

## Available guides

- [Effect UI: Shared State and Remote Data](effect-ui-shared-state-and-remote-data) pairs a ticket editor with three executable tests. Share a preference, keep two readers on one RPC per account, and protect an edit when the server revision changes.
- [Reactivity — From Atoms to Mastery](reactivity-from-atoms-to-mastery) — follow `Reactivity`, `Atom`, `AtomRegistry`, `AsyncResult` (including combined stale values), `AtomRef`, hydration, and React integration from the dependency graph through a complete Todos feature. It assumes the Effect/Layer basics and is designed for application developers building reactive clients or SSR UI.
- [Adopting Effect in an Existing TypeScript Codebase](adopting-effect-in-an-existing-codebase) — audit a Promise-based service, pin its behavior with characterization tests, migrate leaf-first behind an unchanged contract, and keep exactly one seam where Promise meets Effect.
- [Anatomy of a Real Effect Application](anatomy-of-a-real-effect-application) — compose domain schemas, errors, services, Layers, configuration, resources, observability, an entrypoint, shutdown, and tests into one application.
- [Owning Lifetimes — Startup, Readiness, and Shutdown](owning-lifetimes-startup-readiness-and-shutdown) — give every resource and fiber one owner, treat startup as a transaction, separate liveness from readiness and draining, shut down through one path, and bridge into non-Effect hosts without leaking work.
- [Schema — From External Input to Domain and Back](schema-from-external-input-to-domain-and-back) — follow encoded input through decoding, domain modeling, transformations, HTTP/RPC/SQL/persistence boundaries, evolution, and property tests.
- [Failure, Retry, Fallback, and Interruption](failure-retry-fallback-and-interruption) — connect `E`, `Cause`, retry classification, fallback, interruption, finalizers, and operational policy.
- [Structured Concurrency Through a Bounded Worker](structured-concurrency-through-a-bounded-worker) — build and test a Queue-based worker with backpressure, supervised fibers, resource safety, and graceful shutdown.
- [Testing an Effect Application](testing-an-effect-application) — validate services, Layers, typed failures, virtual time, resources, fibers, HTTP boundaries, and integration seams without global mocks.
- [Streaming Ingestion Without Accidental Buffering](streaming-ingestion-without-accidental-buffering) — preserve bounded memory and backpressure from input framing through decoding, batching, writes, recovery, and shutdown.
- [The Durability and Distribution Ladder](durability-and-distribution-ladder) — choose deliberately among Persistence, EventLog, Workflow, and Cluster, including delayed independent jobs, detached children, and explicit failure recovery.
- [Building a Production AI Capability](building-a-production-ai-capability) — compose provider-neutral models, Schema-backed outputs and tools, strict or deferred validation boundaries, resilience, telemetry, testing, and MCP exposure.
- [Exposing an Effect Application over MCP](exposing-an-effect-application-over-mcp) — serve an existing Toolkit to AI clients over stdio and Streamable HTTP, distinguish long-lived dual-era from request-scoped stateless hosting, shape the catalog, authorize as an OAuth resource server, run human-in-the-loop round trips, and test the server in-process.

For quick lookup rather than a connected walkthrough, use the concise [handbook](../), [primitive chooser](../reference/choosing-effect-primitives), and topic reference pages.

## How deep dives fit the handbook

The concise topics remain the module-by-module lookup surface. Deep dives connect several modules into one mental model, retain the operational gotchas needed by the larger example, and link back to the concise reference for exhaustive API inventory. Authoring instructions live in the repository README.
