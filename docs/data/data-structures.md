# Data Structures

Choose by the operation you repeat. An immutable update preserves the old collection; it does **not** freeze its elements or guarantee a fresh copy.

| If you need to… | Start with | Switch when… |
| --- | --- | --- |
| Transform a list in memory | [Array](#array) | [Chunk](#chunk) joins many small batches without copying the whole prefix; [Iterable](#iterable) computes on demand; [Stream](../concurrency/streaming-channels#stream) supports effectful pulls and cleanup |
| Find a value by key | [Record](#record) for a string dictionary | [HashMap](#hashmap) compares object keys by value; [Trie](#trie) searches string prefixes |
| Keep unique values | [HashSet](#hashset) for repeated membership tests | `Array.dedupe` keeps first occurrences in input order for a one-off pass |
| Transform a fixed shape | [Struct](#struct) for named fields, [Tuple](#tuple) for positions | [Optic](./functional-toolkit#optic) reuses a path through nested data |
| Follow relationships or assign work | [Graph](#graph) for dependencies and paths | [HashRing](#hashring) routes a key to a weighted worker and **mutates** its membership in place |

> **Official guides:** [Chunk](https://effect.website/docs/v4/data-types/chunk) (its `unsafeFromArray` heading is a stale name; use `Chunk.fromArrayUnsafe`), [HashSet](https://effect.website/docs/v4/data-types/hash-set), [Equal](https://effect.website/docs/v4/trait/equal). These track Effect's `main` branch rather than this edition's audited release, so where they differ, this page and the tagged source win.

## Array

`effect/Array` — stable

`Array` operates on native JavaScript arrays. `Array.sort(xs, order)` sorts a copy, unlike `xs.sort(order)`. But `Array.fromIterable(xs)` returns `xs` itself if it is already an array, even one typed as readonly. Use `[...xs]` if the recipient will mutate the result.

**Choose by what the callback returns.** `Array.filter` takes a boolean predicate or a type guard. `Array.filterMap` takes a `Result`-producing function and keeps its successes. `Array.partition` uses the same callback shape but returns **`[successes, failures]`** so you can report rejected rows. Both sides keep input order.

Many functions produce `NonEmptyArray<A>` (alias: `[A, ...A[]]`) when the output is guaranteed non-empty — `Array.make(1, 2, 3)`, `Array.sortBy(...)` on a non-empty input, and `Array.groupBy` values all yield the tighter type. The readonly counterpart is `NonEmptyReadonlyArray<A>`. `Array.match` passes a mutable non-empty array to `onNonEmpty` for a mutable input and a readonly one otherwise; an inferred data-last callback defaults to readonly so it can accept either input.

```ts
import { Array, Order, Result, Option, pipe } from "effect"

// --- domain types ---
type Employee = {
  readonly id: string
  readonly name: string
  readonly department: string
  readonly level: number
  readonly baseSalary: number
}

const employees: Employee[] = [
  { id: "e1", name: "Alice",   department: "Engineering", level: 4, baseSalary: 140_000 },
  { id: "e2", name: "Bob",     department: "Design",      level: 3, baseSalary: 110_000 },
  { id: "e3", name: "Carol",   department: "Engineering", level: 5, baseSalary: 165_000 },
  { id: "e4", name: "Dave",    department: "Design",      level: 2, baseSalary: 105_000 },
  { id: "e5", name: "Eve",     department: "Engineering", level: 3, baseSalary: 125_000 },
]

// --- building ---
// makeBy(n, f) — note: n is the first arg, f is second
const levels = Array.makeBy(6, (i) => i + 1)  // [1, 2, 3, 4, 5, 6]

// --- grouping by department ---
const byDept = Array.groupBy(employees, (e) => e.department)
// { Engineering: [Alice, Carol, Eve], Design: [Bob, Dave] } — values are NonEmptyArray

// --- sorting with multiple Orders ---
// Use Order.Number and Order.String (capitalised) for primitive orderings
const sorted = pipe(
  employees,
  Array.sortBy(
    Order.mapInput(Order.Number, (e: Employee) => e.level),
    Order.mapInput(Order.String, (e: Employee) => e.name)
  )
)
// [Dave(l2), Bob(l3), Eve(l3), Alice(l4), Carol(l5)]

// --- partition: split employees by whether salary is in-band ---
// CompBand: level -> { min, max }
const bands: Record<number, { min: number; max: number }> = {
  2: { min:  80_000, max: 100_000 },
  3: { min: 100_000, max: 140_000 },
  4: { min: 130_000, max: 160_000 },
  5: { min: 155_000, max: 200_000 },
}
// partition returns [passes, fails] — matches, then non-matches
const [inBand, outOfBand] = Array.partition(employees, (e) => {
  const band = bands[e.level]
  return band && e.baseSalary >= band.min && e.baseSalary <= band.max
    ? Result.succeed(e)
    : Result.fail({ employee: e, band })
})
// inBand: [Alice, Bob, Carol, Eve]; outOfBand: [{ employee: Dave, band: { min: 80000, max: 100000 } }]

// --- deduplication ---
const deptList = Array.dedupe(employees.map((e) => e.department))
// ["Engineering", "Design"]  — keeps first occurrence

// --- head/tail safely ---
const head: Option.Option<Employee> = Array.head(employees)
const tailOpt = Array.tail(employees)  // Option.some(rest)
```

Key APIs: make / makeBy / range / replicate, map / flatMap / flatten / filter / filterMap, sort / sortBy / sortWith, groupBy / group / groupWith, partition / separate, dedupe / dedupeWith / dedupeAdjacent, zip / unzip / intersperse, take / drop / span / splitAt / chunksOf, head / last / tail / init, reduce / reduceRight / scan / mapAccum, every / some / contains / findFirst / findLast, getSomes / getSuccesses / getFailures, unfold / cartesian / cartesianWith

> **Tip:** Most collection operators are dual: call `Array.map(arr, fn)` data-first, or `pipe(arr, Array.map(fn))` data-last.

**Adjacent or global?** `Array.group` requires a non-empty input and groups adjacent equal values: `[1, 2, 1]` gives `[[1], [2], [1]]`. `Array.groupBy` collects all occurrences of each string or symbol key, even across gaps. With a literal-union selector, each known key is *optional*: a group with no members is absent, not an empty array. An open `string` selector gives a string index signature. `Iterable.groupBy` has the same typing.

```ts
import { Array } from "effect"

type Rating = "exceeds" | "meets" | "below"
interface Review {
  readonly employeeId: string
  readonly rating: Rating
}
const reviews: ReadonlyArray<Review> = [{ employeeId: "e1", rating: "meets" }]

const byRating = Array.groupBy(reviews, (review) => review.rating)
// { readonly exceeds?: NonEmptyArray<Review>; readonly meets?: ...; readonly below?: ... }

const onPlan = byRating.below ?? [] // a rating nobody received has no key
// byRating.outstanding              // type error: the selector can never produce it
```

**Zero is not always empty.** `take` and `drop` in `Array`, `Chunk`, and `Iterable` floor positive fractions and treat `NaN` and non-positive counts as zero. `Array.makeBy(0, f)` still calls `f(0)`, `Array.replicate("x", 0)` returns `["x"]`, and `Array.range(5, 2)` returns `[5]`. `chunksOf` clamps the **batch size** to at least one, but `Array.chunksOf([], 0)` is still `[]`. If zero must mean no work, branch before constructing a non-empty array.

**Reach for it when** you want eager transformations that return plain arrays, with `Option` for a missing `head`, `last`, or indexed `get`.

## Chunk

`effect/Chunk` — stable

An immutable sequence for repeated concatenation. `Array.appendAll` copies the accumulated array each time. `Chunk.appendAll` joins and rebalances a tree without copying its elements; joining with an empty chunk returns the other side. A join can walk part of the tree, so it is not strictly constant-time.

Iteration can materialize and cache a flat backing array. Append all your batches before iterating: flattening the growing prefix after each append defeats the benefit. `Chunk.get` can read one position without flattening the tree.

```ts
import { Chunk, pipe } from "effect"

// Accumulate employee IDs without copying the whole prefix on every append
let acc = Chunk.empty<string>()
for (const empId of ["e1", "e2", "e3", "e4", "e5"]) {
  acc = Chunk.append(acc, empId)   // balanced tree join
}
const ids = Chunk.toArray(acc)     // ["e1", "e2", "e3", "e4", "e5"] — mutable copy

// Concatenation tree — merge two department chunks without copying
const engIds  = Chunk.make("e1", "e3", "e5")
const dsgIds  = Chunk.make("e2", "e4")
const allIds  = Chunk.appendAll(engIds, dsgIds)  // tree join; no element-by-element copy
console.log(Chunk.size(allIds))                   // 5

// Standard combinators work the same as Array
const seniorIds = pipe(
  Chunk.make(1, 2, 3, 4, 5),     // employee levels
  Chunk.filter((level) => level >= 4),
  Chunk.map((level) => `L${level}`)
)  // Chunk("L4", "L5")

// Stream.runCollect returns a plain Array in Effect 4
import { Stream } from "effect"
const program = pipe(
  Stream.make("e1", "e2", "e3"),
  Stream.map((id) => id.toUpperCase()),
  Stream.runCollect              // Effect<Array<string>>
)
```

**Getting data in and out.** Conversion is where accidental copies and accidental sharing happen:

| Direction | Function | Cost and sharing |
| --- | --- | --- |
| In | `Chunk.fromIterable(xs)` | Copies elements from a non-chunk source, including an array; returns a `Chunk` input unchanged |
| In | `Chunk.fromArrayUnsafe(xs)` / `fromNonEmptyArrayUnsafe(xs)` | Reuses arrays of two or more elements; empty and singleton inputs have special representations |
| In | `Chunk.make(...)` / `Chunk.of(a)` | Fresh `NonEmptyChunk` |
| Out | `Chunk.toReadonlyArray(chunk)` | Returns the (cached) backing array; no copy once materialised |
| Out | `Chunk.toArray(chunk)` | A mutable copy you own |

Treat an array handed to an `Unsafe` constructor or received from `toReadonlyArray` as read-only from then on. Copies are shallow. Both `toArray` and `toReadonlyArray` preserve non-emptiness in the type. Chunks compare by value — `Equal.equals(Chunk.make(1, 2), Chunk.make(1, 2))` is `true`. `Chunk.get` floors a fractional index and treats `NaN` or an infinite index as out of bounds (`Option.none()`); `getUnsafe` throws for those.

**Reach for it when** you need to retain immutable intermediate sequences while joining many small batches.

Official guide: [Chunk](https://effect.website/docs/v4/data-types/chunk).

## HashMap

`effect/HashMap` — stable

An immutable key-value map backed by a Hash Array Mapped Trie (HAMT). With well-distributed hashes, lookups and updates take a few trie steps. Hashing a large structural key or scanning many keys with the same hash can cost more. Do not rely on insertion order when iterating.

**What identifies a key?** Native `Map` uses object identity. `HashMap` uses `Hash.hash` and `Equal.equals`: two separately decoded plain records with the same fields are interchangeable keys. A `Data.Class` instance is not interchangeable with a plain literal because prototype keys such as `pipe` also count. If an employee's name can change without changing their identity, key by employee ID, not by the whole record.

```ts
import { HashMap, Data, Option, pipe } from "effect"

// Use an Employee value-object as a HashMap key — two instances with identical
// fields are the same key. `Data.Class` is used here for the constructor and
// `.pipe`; two plain `{ id, name, ... }` literals would dedupe the same way.
class Employee extends Data.Class<{
  readonly id: string
  readonly name: string
  readonly departmentId: string
  readonly level: number
}> {}

const alice1 = new Employee({ id: "e1", name: "Alice", departmentId: "d1", level: 4 })
const alice2 = new Employee({ id: "e1", name: "Alice", departmentId: "d1", level: 4 })
// alice1 !== alice2 by reference, but Equal.equals(alice1, alice2) is true

// Store per-employee comp-band allocations
let allocations = HashMap.empty<Employee, number>()
allocations = HashMap.set(allocations, alice1, 8_000)  // merit raise amount

// alice2 has the same fields → lookup succeeds even though it's a different instance
console.log(HashMap.get(allocations, alice2))  // Option.some(8000)

// Build a department → merit budget map
const meritBudgets: HashMap.HashMap<string, number> = HashMap.make(
  ["Engineering",  250_000],
  ["Design",       120_000],
  ["Product",       80_000]
)

// Map: apply a 5% uplift to every department budget
const uplifted = pipe(
  meritBudgets,
  HashMap.map((budget) => Math.round(budget * 1.05))
)

// Filter to departments with budget > $100k
const largeBudgets = pipe(
  uplifted,
  HashMap.filter((budget) => budget > 100_000)
)
// HashMap { Engineering: 262500, Design: 126000 }

// Fold into a total merit pool
const totalPool = HashMap.reduce(meritBudgets, 0, (acc, budget) => acc + budget)
// 450000

// Bulk update via mutate (scoped local mutation — still returns immutable)
const updated = HashMap.mutate(meritBudgets, (draft) => {
  HashMap.set(draft, "Legal", 50_000)
  HashMap.remove(draft, "Product")
})
```

> **Tip:** Plain objects already work as keys. Implement both `[Equal.symbol]` and `[Hash.symbol]` (see [Equal](./functional-toolkit#equal)) when only some fields define identity, and keep the law: equal values must always produce the same hash.

**Keep the return value.** `HashMap.set` and `remove` normally return the updated map and leave the input unchanged. Inside `HashMap.mutate` they edit the draft in place; use it only in the synchronous callback. The HAMT coerces hashes to signed 32-bit integers for routing. That does not relax the equality law: custom hashes for equal keys must agree *before* coercion. Do not return `NaN` from `[Hash.symbol]`: the hash comparison uses `===`.

> **Warning:** A key's hash can be cached. Mutating a field that contributes to the hash can make a lookup with a fresh, structurally equal key miss. Treat `HashMap` keys and `HashSet` members as frozen.

**Reach for it when** lookups must work with independently constructed value keys or you need to keep old map versions.

## HashSet

`effect/HashSet` — stable

Immutable set backed by the same HAMT internals as `HashMap`. Membership tests and set-algebraic ops (`union`, `intersection`, `difference`, `isSubset`) use structural `Equal`/`Hash`. Two structurally equal items (same fields, different references) count as one member.

**Structural membership needs no wrapper.** Plain object literals — and therefore values decoded from a `Schema.Struct` — dedupe on their own; a native `Set` does not, because it ignores `Equal` and compares references. The flip side: own string and symbol keys participate, including non-enumerable ones, so an incidental field (a request id, a fetched-at timestamp) makes two records of the same entity distinct. When identity is narrower than the shape, project to the identifying fields first or give the class a custom `Equal`/`Hash`.

```ts
import { HashSet } from "effect"

// Native Set compares references; HashSet compares structure
const nativeSize = new Set([{ id: "e1" }, { id: "e1" }]).size             // 2
const hashSetSize = HashSet.size(HashSet.make({ id: "e1" }, { id: "e1" })) // 1

// An incidental field defeats dedupe — hidden own fields also count
const withNoise = HashSet.make(
  { id: "e1", requestId: "r-1" },
  { id: "e1", requestId: "r-2" }
)
const noisySize = HashSet.size(withNoise) // 2
```

```ts
import { HashSet, Data, pipe } from "effect"

// Track which employees are included in the current merit cycle
class EmployeeRef extends Data.Class<{ id: string }> {}

const cycleA = HashSet.make(
  new EmployeeRef({ id: "e1" }),
  new EmployeeRef({ id: "e2" }),
  new EmployeeRef({ id: "e3" })
)
const cycleB = HashSet.make(
  new EmployeeRef({ id: "e2" }),
  new EmployeeRef({ id: "e3" }),
  new EmployeeRef({ id: "e4" })
)

// Employees in both cycles (reviewed twice — flag for audit)
const inBoth  = HashSet.intersection(cycleA, cycleB)
// HashSet { EmployeeRef("e2"), EmployeeRef("e3") }

// All employees touched by either cycle
const allTouched = HashSet.union(cycleA, cycleB)
// HashSet { e1, e2, e3, e4 }

// Employees only in cycle A (e.g., left before cycle B opened)
const onlyA = HashSet.difference(cycleA, cycleB)
// HashSet { EmployeeRef("e1") }

// Adding a structurally-equal element is a no-op
const deduped = pipe(cycleA, HashSet.add(new EmployeeRef({ id: "e1" })))
console.log(HashSet.size(deduped))  // still 3

// Iterate and collect IDs
const ids = pipe(
  allTouched,
  HashSet.map((ref) => ref.id),
  (set) => Array.from(set)
)
```

Key APIs: empty / make / fromIterable, add / remove / has, union / intersection / difference / isSubset, map / filter / some / every / reduce, size / isEmpty

**Immutable or mutable?** Keep the result of `HashSet.add` or `remove`; the old set remains valid. [MutableHashSet](../concurrency/state-mutable-references#mutablehashset) updates in place for local accumulation. In either case keep members immutable. `HashSet.map` deduplicates its outputs, and iteration is not insertion-ordered: sort explicitly before displaying a list.

**Reach for it when** you need repeated membership tests or set operations on values rather than object references.

Official guides: [HashSet](https://effect.website/docs/v4/data-types/hash-set), [Equal](https://effect.website/docs/v4/trait/equal).

## Trie

`effect/Trie` — stable

An immutable prefix tree mapping strings to values. `keysWithPrefix(trie, query)` finds stored keys that **start with** the query; `longestPrefixOf(trie, query)` looks in the opposite direction for the longest stored key the **query starts with**. Iteration uses UTF-16 code unit order, not locale-aware collation.

Prefixes are literal, not path segments: `"eng"` matches `"engineering"` as well as `"eng/backend"`. Include a separator in the keys and query when segment boundaries matter.

```ts
import { Trie, Array as Arr } from "effect"

// Employee-name autocomplete for the HR search box.
// Keys are lowercase full names; values are employee IDs.
const nameTrie = Trie.make(
  ["alice johnson",  "e1"],
  ["alice kim",      "e7"],
  ["bob martin",     "e2"],
  ["carol nguyen",   "e3"],
  ["carlos mendez",  "e9"],
  ["dave patel",     "e4"]
)

// Exact lookup by full name
console.log(Trie.get(nameTrie, "alice johnson"))  // Option.some("e1")

// All names that start with what the user has typed so far
const suggestions = Arr.fromIterable(Trie.keysWithPrefix(nameTrie, "alice"))
// ["alice johnson", "alice kim"]  (alphabetical)

// All entries under "car" — useful for typeahead with result IDs
const carEntries = Arr.fromIterable(Trie.entriesWithPrefix(nameTrie, "car"))
// [["carlos mendez", "e9"], ["carol nguyen", "e3"]]  (alphabetical: "carl" < "caro")

// Longest-prefix match — find an employee whose name is a prefix of a longer query
const matched = Trie.longestPrefixOf(nameTrie, "carol nguyen (engineering)")
// Option.some(["carol nguyen", "e3"])

// Build an approval-path trie: keys are org-path strings, values are approver IDs
const approvalTrie = Trie.make(
  ["eng",           "vp-eng"],
  ["eng/backend",   "mgr-backend"],
  ["eng/frontend",  "mgr-frontend"],
  ["design",        "vp-design"]
)
const engApprovers = Arr.fromIterable(Trie.keysWithPrefix(approvalTrie, "eng"))
// ["eng", "eng/backend", "eng/frontend"]
```

Key APIs: `map`, `filter`, `filterMap`, `reduce`, `forEach`, `modify`, `insert`, `remove`, `insertMany`, `removeMany`.

`keysWithPrefix`, `valuesWithPrefix`, and `entriesWithPrefix` descend to the prefix first and walk only that subtree, so their cost follows the size of the match, not of the whole trie.

The empty string is an ordinary key: `Trie.insert(trie, "", value)` stores it, `get`, `modify`, `remove`, and iteration see it, and `longestPrefixOf` returns it when no longer stored key is a prefix of the query. An iterator obtained from a trie continues from its current position when iterated again rather than restarting.

**Reach for it when** autocomplete, command completion, or longest-prefix routing is more important than exact lookup alone.

## Graph

`effect/Graph` — unstable

Choose a directed graph when `A → B` says something different from `B → A` (dependencies, reporting lines); use an undirected one for symmetric relationships. `Graph.addNode` and `Graph.addEdge` return numeric indexes. Keep those indexes: equal payloads can belong to different nodes, and parallel edges have distinct identities.

`Graph.directed`, `Graph.undirected`, and the more general `Graph.make(kind)` give the builder a mutable draft and return an immutable graph. For later changes use `Graph.mutate(graph, draft => ...)` and keep the result. Finish edits synchronously in the callback; the draft is not a long-lived mutable handle.

```ts
import { Graph, Array as Arr } from "effect"

// Model the org reporting hierarchy as a directed graph.
// Nodes hold employee names; edges point from manager to direct report.
const orgGraph = Graph.directed<string, void>((g) => {
  const ceo     = Graph.addNode(g, "CEO")
  const vpEng   = Graph.addNode(g, "VP Engineering")
  const vpDes   = Graph.addNode(g, "VP Design")
  const mgrBe   = Graph.addNode(g, "Mgr Backend")
  const mgrFe   = Graph.addNode(g, "Mgr Frontend")
  const alice   = Graph.addNode(g, "Alice")
  const carol   = Graph.addNode(g, "Carol")
  const bob     = Graph.addNode(g, "Bob")

  Graph.addEdge(g, ceo,   vpEng, undefined)
  Graph.addEdge(g, ceo,   vpDes, undefined)
  Graph.addEdge(g, vpEng, mgrBe, undefined)
  Graph.addEdge(g, vpEng, mgrFe, undefined)
  Graph.addEdge(g, mgrBe, alice, undefined)
  Graph.addEdge(g, mgrBe, carol, undefined)
  Graph.addEdge(g, vpDes, bob,   undefined)
})

// Topological order — valid top-down traversal for approval-chain evaluation
const topo  = Graph.topo(orgGraph)
const order = Arr.fromIterable(Graph.values(topo))
// ["CEO", "VP Engineering", "VP Design", "Mgr Backend", "Mgr Frontend", ...]

// DFS from the CEO node (index 0) — walk the approval chain depth-first
const dfsWalker = Graph.dfs(orgGraph, { start: [0], direction: "outgoing" })
const visited   = Arr.fromIterable(Graph.values(dfsWalker))

// Shortest approval-chain path between two employees.
// Re-build with numeric edge weights (hierarchy levels) for Dijkstra.
const weightedOrg = Graph.directed<string, number>((g) => {
  const ceo   = Graph.addNode(g, "CEO")
  const vpEng = Graph.addNode(g, "VP Engineering")
  const mgr   = Graph.addNode(g, "Mgr Backend")
  const alice = Graph.addNode(g, "Alice")
  Graph.addEdge(g, ceo,   vpEng, 1)
  Graph.addEdge(g, vpEng, mgr,   1)
  Graph.addEdge(g, mgr,   alice, 1)
})

const result = Graph.dijkstra(weightedOrg, {
  source: 0,   // CEO
  target: 3,   // Alice
  cost: (edgeData) => edgeData
})
// Option.some({ path: [0, 1, 2, 3], edges: [0, 1, 2], distance: 3, costs: [1, 1, 1] })

// Sanity check — no circular reporting relationships
console.log(Graph.isAcyclic(orgGraph))  // true

// Export to Mermaid for HR dashboard visualisation
const diagram = Graph.toMermaid(orgGraph, {
  nodeLabel: (name) => name
})
```

- **Traversal** — `dfs`, `bfs`, and `dfsPostOrder` return lazy `NodeWalker` iterables. Limit `radius` by shortest hop distance (default `Infinity`); set `direction` to `"outgoing"`, `"incoming"`, or `"undirected"`. For dependency order, `topo` requires a directed acyclic graph. Its `initials` prioritizes selected zero-in-degree nodes, not a subset to visit: the walker still covers the whole graph. `externals(graph, { direction })` walks the sources or sinks.

- **Local queries** — `neighbors` / `successors` / `predecessors` for adjacent nodes; `incidentEdges`, `outgoingEdges`, `incomingEdges`, and `edgesBetween(graph, source, target)` for edge indexes (parallel edges are all returned); `degree` for undirected graphs and `inDegree` / `outDegree` for directed ones.

- **Reachability and connectivity** — `hasPath(graph, source, target, { direction })` answers yes/no without building a path; `unweightedDistances(graph, source)` returns a `Map` of hop counts. An empty undirected graph is connected (`isConnected`) but not a tree (`isTree`); an empty directed graph passes both `isWeaklyConnected` and `isStronglyConnected`. For the partitions, use `connectedComponents`, `weaklyConnectedComponents`, or `stronglyConnectedComponents`. `bridges`, `articulationPoints`, and `biconnectedComponents` locate single points of failure in undirected graphs.

- **Cycles** — `isAcyclic` is the boolean check; `findCycle` returns `Option<{ path, edges }>`, a concrete witness whose `path` repeats its first node at the end. Use the witness in an error message instead of reporting "there is a cycle somewhere". `isBipartite` checks two-colorability of an undirected graph.

- **One shortest path** — use `dijkstra` for non-negative costs, `astar` for the same costs with a finite, consistent heuristic, or `bellmanFord` if costs can be negative. An unreachable target yields `Option.none()`. On success `PathResult` contains node indexes (`path`), edge indexes (`edges`), the numeric total (`distance`), and the **original edge data** (`costs`), not the computed weights. Use `floydWarshall` for all pairs; unreachable pairs have `Infinity` distances and `null` paths.

- **Many paths** — `simplePaths(graph, { source, target, limit })` enumerates loop-free routes. `allShortestPaths(graph, { source, target, cost, limit })` enumerates only those tied for minimum cost and requires non-negative weights. Both return a lazy `PathWalker` that yields nothing if unreachable. **Set a limit**: even shortest paths can be exponentially numerous. The limit bounds emitted routes, not the work needed to find them.

- **Optimisation** — `minimumSpanningForest(graph, cost)` (undirected, Kruskal; disconnected inputs give a forest), `transitiveReduction(dag)` (drops every edge implied by a longer route), `maximumBipartiteMatching(graph)` (largest set of disjoint pairs, as `{ left, right, edge }`), and `maximumFlow` / `minimumCut` (`{ source, target, capacity }` on a directed graph; `maximumFlow` reports per-edge flows, `minimumCut` the crossing edges plus the node partition on each side).

- **Composition and sets** — `sum` keeps both graphs disjoint. `compose` merges by identity; use `nodeIdentity` and `edgeIdentity` when only some fields identify a payload. `intersection`, `difference`, `symmetricDifference`, `complement`, and `neighborhood` also build new graphs. Do not assume indexes survive these operations. When you need to join results back to the input, `inducedSubgraph(graph, nodeIndexes)`, `minimumSpanningForest`, and `transitiveReduction` retain surviving node and edge indexes.

- **Bulk mutation** — inside `Graph.mutate`, `removeNodes(draft, indexes)` and `removeEdges(draft, indexes)` delete in one pass; missing and duplicate indexes are ignored, and removing a node removes its incident edges. A callback that is *transforming* a graph (`mapNodes`, `filterEdges`, ...) may not mutate that same graph — doing so throws `GraphError`.

- **Snapshots** — `Graph.toSnapshot(graph)` produces `{ type, nodes: [{ index, data }], edges: [{ index, source, target, data }] }`. It shares the payloads, so this is not a deep copy or necessarily JSON-safe. `Graph.fromSnapshot(snapshot)` restores active indexes and throws `GraphError` for out-of-order indexes or missing endpoints. Use `Schema.Graph(kind, nodeSchema, edgeSchema)` with suitable payload codecs for persistence, not the inspection summary from `toJSON()`.

- **Export** — `toGraphViz` for DOT format, `toMermaid` for Mermaid diagram syntax — great for org-chart docs and debugging.

- **Typing a parameter** — accept any immutable graph as `Graph.Graph<N, E, Graph.Kind>`. There is no separate `Graph.Proto` interface to name.

> **Warning:** A missing endpoint in a path search is different from an unreachable target: it **throws** `Graph.GraphError`. Kind mismatches, negative or `NaN` Dijkstra weights, distance overflow and a negative cycle affecting the `bellmanFord` target also throw (`floydWarshall` rejects any negative cycle). At an Effect boundary use `Effect.try`. For lazy walkers, include iteration in the `try`: `allShortestPaths` evaluates costs on traversal, not construction.

### Witnesses, reductions, and matchings

```ts
import { Array as Arr, Effect, Equal, Graph, Option } from "effect"

// Payroll-run steps; an edge means "must finish before"
const steps = Graph.directed<string, void>((g) => {
  const lock  = Graph.addNode(g, "lock-timesheets") // 0
  const gross = Graph.addNode(g, "compute-gross")   // 1
  const tax   = Graph.addNode(g, "compute-tax")     // 2
  const net   = Graph.addNode(g, "compute-net")     // 3
  Graph.addEdge(g, lock,  gross, undefined) // edge 0
  Graph.addEdge(g, gross, tax,   undefined) // edge 1
  Graph.addEdge(g, tax,   net,   undefined) // edge 2
  Graph.addEdge(g, gross, net,   undefined) // edge 3 — implied by 1 + 2
  Graph.addEdge(g, lock,  net,   undefined) // edge 4 — implied by 0 + 1 + 2
})

// Reachability without building a path
const netNeedsLock = Graph.hasPath(steps, 0, 3)                                  // true
const upstreamOfNet = Graph.hasPath(steps, 3, 0, { direction: "incoming" })      // true
const fanIn = Graph.inDegree(steps, 3)                                           // 3

// Keep only the edges that carry information; surviving edges keep their indexes
const minimal = Graph.transitiveReduction(steps)
const keptEdges = Graph.toSnapshot(minimal).edges.map((edge) => edge.index)      // [0, 1, 2]

// Every loop-free route, lazily — bound it
const routes = Arr.fromIterable(Graph.simplePaths(steps, { source: 0, target: 3, limit: 10 }))
// 3 routes; routes[0] = { path: [0, 1, 2, 3], edges: [0, 1, 2], distance: 3, costs: [...] }

// A cycle comes back as a witness you can print
const broken = Graph.mutate(steps, (g) => {
  Graph.addEdge(g, 3, 0, undefined) // edge 5: compute-net -> lock-timesheets
})
const witness = Graph.findCycle(broken)
// Option.some({ path: [0, 1, 2, 3, 0], edges: [0, 1, 2, 5] })
const describeCycle = Option.map(witness, ({ path }) =>
  path.map((index) => Option.getOrElse(Graph.getNode(broken, index), () => "?")).join(" -> ")
)

// Snapshots round-trip with identical indexes
const restored = Graph.fromSnapshot(Graph.toSnapshot(steps))
const sameGraph = Equal.equals(restored, steps) // true

// Calibration: pair each reviewer with one employee they are allowed to review
const eligibility = Graph.undirected<string, void>((g) => {
  const ana = Graph.addNode(g, "reviewer:ana") // 0
  const ben = Graph.addNode(g, "reviewer:ben") // 1
  const e1  = Graph.addNode(g, "employee:e1")  // 2
  const e2  = Graph.addNode(g, "employee:e2")  // 3
  Graph.addEdge(g, ana, e1, undefined)
  Graph.addEdge(g, ana, e2, undefined)
  Graph.addEdge(g, ben, e1, undefined)
})
const pairs = Graph.maximumBipartiteMatching(eligibility)
// [{ left: 0, right: 3, edge: 1 }, { left: 1, right: 2, edge: 2 }] — everyone is covered

// GraphError is thrown, so give it a typed channel at the Effect boundary
const reduceSafely = (graph: Graph.Graph<string, void, "directed">) =>
  Effect.try({
    try: () => Graph.transitiveReduction(graph),
    catch: (error) =>
      error instanceof Graph.GraphError ? error : new Graph.GraphError({ message: String(error) })
  })
const rejected = reduceSafely(broken) // fails with GraphError: "Cannot transitively reduce cyclic graph"
```

**Reach for it when** you need an order for dependent tasks, a cycle you can explain, or a route between nodes.

## HashRing

`effect/HashRing` — unstable

Weighted consistent-hashing ring. Register nodes (any value implementing `PrimaryKey`), each with an optional weight. Route string keys to nodes via `HashRing.get(ring, key)` (returns `A | undefined`), or precompute a balanced shard distribution with `HashRing.getShards(ring, shardCount)`.

`get` chooses the nearest virtual point on a sorted number line, not necessarily the next clockwise point. `add`, `addMany`, and `remove` mutate and return the same ring. Adding a node with the same `PrimaryKey` replaces its value and sets its weight; it does not register another worker.

**Weight is not a quota.** `baseWeight` defaults to 128 (minimum 1) and `weight` to 1 (minimum 0.1). Each node gets `Math.round(weight * baseWeight)` points after those minimums apply. Use finite values and check that this rounds to at least one: with `baseWeight: 1` and `weight: 0.1`, `has` is true but the worker has no points. Use `remove`, not weight zero, to stop routing to a worker.

```ts
import { HashRing, PrimaryKey } from "effect"

// Payroll workers — each one processes a shard of the employee population.
// Nodes must implement PrimaryKey (a string identity protocol).
class PayrollWorker implements PrimaryKey.PrimaryKey {
  readonly workerId: string
  readonly region: string
  constructor(workerId: string, region: string) {
    this.workerId = workerId
    this.region = region
  }
  [PrimaryKey.symbol](): string { return this.workerId }
}

const w1 = new PayrollWorker("worker-1", "us-east")
const w2 = new PayrollWorker("worker-2", "us-west")
const w3 = new PayrollWorker("worker-3", "eu-west")

// Create ring with default baseWeight=128 virtual nodes per unit weight
const ring = HashRing.make<PayrollWorker>()
HashRing.addMany(ring, [w1, w2, w3])

// Route any employee ID to the responsible payroll worker
const owner1 = HashRing.get(ring, "employee:e1")  // PayrollWorker | undefined
const owner2 = HashRing.get(ring, "employee:e42") // PayrollWorker | undefined

// Double w1's relative weight, not a guarantee of twice the traffic
HashRing.addMany(ring, [w1], { weight: 2 })

// Precompute shard ownership for 256 shards (e.g. for a Cluster entity map)
const shards = HashRing.getShards(ring, 256)
// Array<PayrollWorker> | undefined — shards[i] is the owner of shard i

// Remove a worker (employee keys remap minimally)
HashRing.remove(ring, w3)
```

`getShards` balances a **table** of owners. It initially caps each node at its floored weight share of `count` (minimum cap one), then distributes leftovers without those caps. `shards[i]` can differ from `get(ring, "shard-" + i)`. Given the same base weight, node keys and weights, insertion order does not affect the assignments. Recompute the table after a membership change.

Both lookups return `undefined` if there are no virtual points. Otherwise `getShards` floors positive fractional counts and returns `[]` for a non-positive count or `NaN`.

**Reach for it when** worker membership changes and you want to limit key remapping, not enforce an exact load split.

## Record

`effect/Record` — stable

Use `Record` for dictionaries of similar values. `map`, `filter`, `filterMap`, `partition`, `reduce`, and `collect` visit own enumerable **string** keys. Watch the callback order: `map` takes `(value, key)` and returns a record; `collect` takes `(key, value)` and returns an array.

`get`, `has`, and `set` support symbol keys, but the bulk operations above aren't symbol-aware. For example, `map` copies enumerable symbol properties without transforming them, whereas `filter` omits them. Use [Struct](#struct) to transform known symbol fields.

For string dictionaries, set operations compare **keys**. `union` keeps all keys and `intersection` keeps shared keys; both use your combiner for collisions. `Record.difference` is **symmetric**: `difference({ a: 1, b: 2 }, { b: 2, c: 3 })` gives `{ a: 1, c: 3 }`, unlike the left-only `HashSet.difference`.

```ts
import { Record, Result, pipe } from "effect"

// Department merit budgets — a plain Record<string, number>
const budgets: Record<string, number> = {
  Engineering: 250_000,
  Design:      120_000,
  Product:      80_000,
  Legal:        40_000,
}

// Map: compute the per-headcount allocation given headcounts
const headcounts: Record<string, number> = {
  Engineering: 25,
  Design:      12,
  Product:      8,
  Legal:        4,
}
const perHead = Record.map(budgets, (budget, dept) =>
  Math.round(budget / (headcounts[dept] ?? 1))
)
// { Engineering: 10000, Design: 10000, Product: 10000, Legal: 10000 }

// Filter to departments with budgets above $100k
const largeDepts = Record.filter(budgets, (b) => b > 100_000)
// { Engineering: 250000, Design: 120000 }

// Collect to a summary array for a report
const summary = Record.collect(budgets, (dept, budget) =>
  `${dept}: $${budget.toLocaleString("en-US")}`
)
// ["Engineering: $250,000", "Design: $120,000", ...]

// Partition: split into under-budget and over-budget departments
// (budget ceiling = $150k). partition returns [passes, fails].
const [withinCeiling, overBudget] = Record.partition(budgets, (b) =>
  b <= 150_000 ? Result.succeed(b) : Result.fail(b)
)

// Add approved supplements to existing budgets on matching keys
const supplemental: Record<string, number> = { Engineering: 30_000, Sales: 60_000 }
const merged = Record.union(budgets, supplemental, (base, extra) => base + extra)
// { Engineering: 280000, Design: 120000, Product: 80000, Legal: 40000, Sales: 60000 }

// Keys are typed when possible
const depts: Array<string> = Record.keys(budgets)
```

`Record.fromIterableBy(items, keyOf)` indexes values by a derived string or symbol key. The **last** item for each key wins; use [Array.groupBy](#array) to keep every item. `Record.assignProperty(target, key, value)` mutates its target and returns `void`; it defines `"__proto__"` as an ordinary own property instead of invoking the legacy prototype setter.

**Reach for it when** the keys are dynamic but one operation applies to all values. For different operations per field use [Struct](#struct).

## Tuple

`effect/Tuple` — stable

Use `Tuple` for fixed positions with distinct types. `Tuple.pick` follows the requested index order, including repeats: `Tuple.pick(["A", 2], [1, 0, 1])` gives `[2, "A", 2]`. `omit` preserves the order of the remaining slots. `evolve`, `map`, and `renameIndices` derive new slot types; `makeEquivalence` and `makeOrder` return comparators, not tuples.

```ts
import { Tuple, Order } from "effect"

// A comp-band snapshot as a tuple: [level, minSalary, maxSalary]
const band = Tuple.make(4, 130_000, 160_000)
// inferred type: [4, 130000, 160000]; annotate explicitly to widen the literals

// Pick or omit positions — extract just the salary range (positions 1 & 2)
const range     = Tuple.pick(band, [1, 2])   // [130000, 160000]
const noLevel   = Tuple.omit(band, [0])       // [130000, 160000]

// Append an element (non-mutating) — attach a currency code
const withCcy = Tuple.appendElement(band, "USD")  // [4, 130000, 160000, "USD"]

// Structural Order — compare bands lexicographically: level first, then min salary
// Use Order.Number (capitalised) for numeric orderings
const BandOrder = Tuple.makeOrder([Order.Number, Order.Number, Order.Number])
console.log(BandOrder([3, 100_000, 130_000], [4, 130_000, 160_000]))  // -1 (level 3 < 4)

// Evolve individual slots with typed transforms
const adjusted = Tuple.evolve(band, [
  undefined,                            // index 0 (level) unchanged
  (min) => Math.round(min * 1.03),      // 3% min uplift
  (max) => Math.round(max * 1.03)       // 3% max uplift
])
// [4, 133900, 164800]
```

`Tuple.evolve` types each slot from its transform: a slot whose transform is `undefined` keeps its element type, and a slot whose transform *may* be `undefined` at the type level (an optional function) is typed as the union of the transformed and the original element, matching what happens at runtime.

**Reach for it when** a position carries meaning, as in a compound key, a zipped pair, or a fixed-width row.

## Struct

`effect/Struct` — stable

`Struct` transforms known fields of plain objects. `pick`, `omit`, `assign`, `renameKeys`, and `evolve` produce shallow copies using own enumerable string and symbol keys. `Struct.keys` lists only own enumerable string keys. Prefer `pick` for a public response: adding a private field later won't silently expose it, as `omit` would.

`evolve` changes selected values, `evolveKeys` computes new keys, and `evolveEntries` changes a key and its value together. `makeEquivalence` and `makeOrder` return comparators: they discover fields on the **comparator map**, then read those fields on each input, even if non-enumerable. See the [field map typing note](./functional-toolkit#order).

```ts
import { Struct, Order, Equivalence, pipe } from "effect"

type Employee = {
  readonly id: string
  readonly name: string
  readonly departmentId: string
  readonly level: number
  readonly baseSalary: number
}

const alice: Employee = {
  id: "e1",
  name: "Alice",
  departmentId: "d-eng",
  level: 4,
  baseSalary: 140_000
}

// Pick specific fields — useful when sending to a public API or UI
const publicProfile = Struct.pick(alice, ["id", "name", "level"])
// { id: "e1", name: "Alice", level: 4 }

// Omit salary for a non-confidential export
const nonConfidential = Struct.omit(alice, ["baseSalary"])
// { id: "e1", name: "Alice", departmentId: "d-eng", level: 4 }

// Evolve specific fields — apply a merit increase and a promotion
const promoted = pipe(
  alice,
  Struct.evolve({
    level:      (l) => l + 1,                       // L4 → L5
    baseSalary: (s) => Math.round(s * 1.12)         // 12% raise
  })
)
// { id: "e1", name: "Alice", departmentId: "d-eng", level: 5, baseSalary: 156800 }

// Assign additional fields (like Object.assign but typed and immutable)
const withCycle = Struct.assign(alice, { meritCycle: "2026-Q1" as const })
// { ...alice, meritCycle: "2026-Q1" }

// Rename keys for an external system (e.g. HRIS field names)
const hrisPayload = Struct.renameKeys(alice, {
  id:   "employeeId",
  name: "fullName"
})
// { employeeId: "e1", fullName: "Alice", departmentId: "d-eng", ... }

// Derive structural Equivalence using Equivalence.String and Equivalence.Number
// (capitalised — Equivalence.string does not exist)
const EmployeeEq = Struct.makeEquivalence({
  id:           Equivalence.String,
  name:         Equivalence.String,
  departmentId: Equivalence.String,
  level:        Equivalence.Number,
  baseSalary:   Equivalence.Number,
})
console.log(EmployeeEq(alice, { ...alice }))  // true — same field values

// Derive lexicographic Order: sort employees by level, then by name (both ascending;
// wrap a field's Order in Order.flip for descending).
// Use Order.Number and Order.String (capitalised).
const EmployeeOrder = Struct.makeOrder({
  level:      Order.Number,
  name:       Order.String,
})
```

**Reach for it when** each field has its own transformation or comparison rule.

## Iterable

`effect/Iterable` — stable

Combinators for any value implementing `[Symbol.iterator]` — arrays, strings, generators, sets, custom sequences. Transformations such as `map`, `filter`, and `take` return lazy iterables with no materialization until traversal. Terminal and aggregating operations such as `reduce`, `size`, `groupBy`, and `forEach` traverse eagerly and may allocate their complete result.

```ts
import { Iterable, Option, pipe, Array as Arr } from "effect"

// Generate all salary levels from 1 to infinity, lazily
// Iterable.makeBy(f, options?) — f receives the index; a supplied length is at least 1
const allLevels = Iterable.makeBy((n) => n + 1)           // 1, 2, 3, ...
const seniorLevels = Iterable.filter(allLevels, (l) => l >= 4)
const firstThree   = Iterable.take(seniorLevels, 3)
console.log(Arr.fromIterable(firstThree))  // [4, 5, 6]

// Build a vesting schedule: (month, vestedShares) pairs
// Unfold: return Some([output, nextSeed]) or None to stop
const vestingSchedule = Iterable.unfold(1, (month: number) =>
  month <= 48
    ? Option.some([[month, Math.round(10_000 * month / 48)] as const, month + 1] as const)
    : Option.none()
)
const first4Months = Arr.fromIterable(Iterable.take(vestingSchedule, 4))
// [[1, 208], [2, 417], [3, 625], [4, 833]]

// Group employees by department (eager — returns a materialized record of NonEmptyArray)
const employees = [
  { name: "Alice", dept: "Engineering" },
  { name: "Bob",   dept: "Design" },
  { name: "Carol", dept: "Engineering" },
]
const byDept = Iterable.groupBy(employees, (e) => e.dept)
// { Engineering: [Alice, Carol], Design: [Bob] }

// Cartesian product of levels × rating labels — enumerate all comp scenarios
const levels  = [3, 4, 5]
const ratings = ["exceeds", "meets", "below"] as const
const scenarios = Arr.fromIterable(Iterable.cartesian(levels, ratings))
// [[3,"exceeds"],[3,"meets"],[3,"below"],[4,"exceeds"],...]
```

Key APIs: makeBy / range / replicate / repeat / forever, map / flatMap / filter / filterMap, take / takeWhile / drop, zip / zipWith / intersperse, groupBy / group / groupWith, unfold / cartesian / cartesianWith, dedupeAdjacent / dedupeAdjacentWith, getSomes / getSuccesses / getFailures, head / isEmpty / size / forEach / reduce

`Iterable.groupBy` shares `Array.groupBy`'s typing: a literal-union key selector yields a record whose known keys are optional (see [Array](#array)), and count arguments such as `take(n)` and `drop(n)` are normalised the same way.

**Lazy does not mean replayable or constant-space.** `Iterable.head` and `isEmpty` each advance an iterator once. On an array they get a fresh iterator; on a generator object they consume the next element. Call the generator function again for a new pass. `Iterable.cartesian` caches values from the right side as it reads them so it can replay them for subsequent left values. Keep the right side finite.

`Iterable.makeBy(f, { length: 0 })` and `Iterable.replicate(x, 0)` still yield one element. `Iterable.repeat(xs, 0)` still traverses `xs` once. To take no elements, use `Iterable.take(xs, 0)`.

**Reach for it when** you can stop a synchronous traversal early. Bound an infinite source before calling `size`, `groupBy`, or `Array.fromIterable`.

## NonEmptyIterable

`effect/NonEmptyIterable` — stable

Type-level brand: `NonEmptyIterable<A>` extends `Iterable<A>` and carries `readonly [nonEmpty]: A` as a phantom field. Non-emptiness is visible at the type level with zero runtime cost — purely a TypeScript narrowing mechanism.

`Chunk.NonEmptyChunk<A>` carries that brand. `Array.NonEmptyArray<A>` is a tuple and **does not**: destructure it directly with `[first, ...rest]`. For a possibly empty chunk, narrow with `Chunk.isNonEmpty` first. `NonEmptyIterable.unprepend` consumes one item and returns the **remaining iterator**, not a reusable collection. It throws if an assertion or an exhausted iterator breaks the non-empty promise.

```ts
import { NonEmptyIterable, Chunk } from "effect"

// A confirmed non-empty list of employees in a merit cycle
// NonEmptyChunk satisfies NonEmptyIterable
const cycle: Chunk.NonEmptyChunk<string> = Chunk.make("e1", "e2", "e3")

// Safely extract the first employee and the rest — no Option needed
const [firstId, rest]: [string, Iterator<string>] =
  NonEmptyIterable.unprepend(cycle)

console.log(firstId)                                              // "e1"
console.log([...{ [Symbol.iterator]: () => rest }])               // ["e2", "e3"]

// Write a function that requires at least one employee in the cycle
function processLeadEmployee(
  employees: NonEmptyIterable.NonEmptyIterable<string>
): string {
  const [lead] = NonEmptyIterable.unprepend(employees)
  return lead
}
```

**Reach for it when** a caller can prove a branded iterable has a first element. For an arbitrary iterable, `Iterable.head` returns `Option` instead.
